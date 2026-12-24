'use client'

// 2D 配体-蛋白互作图（LigPlot+ 风格）交互面板：
// - 支持金属配位、氢键、盐桥、卤键、π-π 与疏水接触
// - 支持直接拖拽残基徽章微调 2D 排版（导出 SVG/2×PNG 保留拖拽结果）、点击残基双向联动 3D 聚焦、一键钉入 3D 评审便签
import { useEffect, useMemo, useRef, useState } from 'react'
import { Download, Focus, Image as ImageIcon, MapPin, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { useAnnotationStore } from '@/lib/molecular/annotations'
import { computeLigand2DPlot } from '@/lib/molecular/ligand-2d'
import { downloadSvg } from '@/lib/molecular/svg-export'
import { downloadDataUrl } from '@/lib/molecular/image-export'
import { useI18n, tt } from '@/i18n'
import { SectionTitle } from '../LeftPanel'
import { Slider } from '@/components/ui/slider'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'

interface LigandOption {
  key: string
  label: string
  resName: string
  resSeq: number
  chainId: string
  atomIndices: number[]
}

export function Ligand2DSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const structures = useMolStore(s => s.structures)
  const addRep = useMolStore(s => s.addRep)
  const updateRep = useMolStore(s => s.updateRep)

  const entry = structures.find(s => s.id === activeId) ?? null
  const data = activeId ? dataRegistry.get(activeId) : null

  // 枚举活动结构中的非水配体残基
  const ligands = useMemo<LigandOption[]>(() => {
    if (!data) return []
    const out: LigandOption[] = []
    for (const r of data.residues) {
      if (!r.hetero || r.water || r.polymer) continue
      const atoms: number[] = []
      for (let i = r.start; i < r.end; i++) {
        if (data.atoms.elements[i] !== 'H' && data.atoms.elements[i] !== 'D') atoms.push(i)
      }
      if (atoms.length < 2) continue
      const ch = r.chainId.trim()
      out.push({
        key: `${r.resName}:${r.resSeq}:${ch}`,
        label: `${r.resName} ${r.resSeq}${ch ? `:${ch}` : ''} (${atoms.length} at)`,
        resName: r.resName,
        resSeq: r.resSeq,
        chainId: ch,
        atomIndices: atoms,
      })
    }
    return out
  }, [data])

  const [selectedKey, setSelectedKey] = useState<string>('')
  const [cutoff, setCutoff] = useState<number>(4.2)
  const [customPositions, setCustomPositions] = useState<Record<number, [number, number]>>({})
  const [hoveredResIdx, setHoveredResIdx] = useState<number | null>(null)
  const overlayRef = useRef<SVGSVGElement>(null)
  const dragState = useRef<{ resIdx: number; moved: boolean; startX: number; startY: number } | null>(null)

  const activeLig = useMemo(() => {
    if (!ligands.length) return null
    return ligands.find(l => l.key === selectedKey) ?? ligands[0]
  }, [ligands, selectedKey])

  // 切换结构或配体时清空自定义拖拽坐标
  const ligResetKey = `${activeId ?? ''}:${activeLig?.key ?? ''}`
  const [prevLigResetKey, setPrevLigResetKey] = useState(ligResetKey)
  if (ligResetKey !== prevLigResetKey) {
    setPrevLigResetKey(ligResetKey)
    setCustomPositions({})
    setHoveredResIdx(null)
  }

  const plot = useMemo(() => {
    if (!data || !activeLig) return null
    const polymerIndices: number[] = []
    for (const r of data.residues) {
      if (!r.polymer) continue
      for (let i = r.start; i < r.end; i++) polymerIndices.push(i)
    }
    if (!polymerIndices.length) return null
    return computeLigand2DPlot(data, activeLig.atomIndices, polymerIndices, {
      cutoff,
      ligandLabel: `${activeLig.resName}${activeLig.resSeq}${activeLig.chainId ? `:${activeLig.chainId}` : ''}`,
      residuePositions: Object.keys(customPositions).length ? customPositions : undefined,
    })
  }, [data, activeLig, cutoff, customPositions])

  if (!entry || !data || !ligands.length || !plot) return null

  const [vbW, vbH] = plot.viewBox
  const hasCustomLayout = Object.keys(customPositions).length > 0

  const toSvgCoords = (clientX: number, clientY: number): [number, number] | null => {
    const svgEl = overlayRef.current
    if (!svgEl) return null
    const rect = svgEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return [
      ((clientX - rect.left) / rect.width) * vbW,
      ((clientY - rect.top) / rect.height) * vbH,
    ]
  }

  const focusResidueIn3D = (resIdx: number) => {
    const r = data.residues[resIdx]
    if (!r || !activeLig) return
    const resAtoms: number[] = []
    for (let i = r.start; i < r.end; i++) resAtoms.push(i)
    const merged = [...activeLig.atomIndices, ...resAtoms]
    const store = useMolStore.getState()
    store.setActive(entry.id)
    store.setSelection(entry.id, resAtoms)
    engineRef.current?.fitView([{ structureId: entry.id, indices: merged }], { buffer: 3.5 })
    toast.success(tt({
      zh: `已在 3D 视口高亮并聚焦 ${r.resName}${r.resSeq}:${r.chainId} ↔ ${activeLig.resName}`,
      en: `Highlighted and focused ${r.resName}${r.resSeq}:${r.chainId} ↔ ${activeLig.resName} in 3D`,
    }))
  }

  const exportPng2x = () => {
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = 1360
      canvas.height = 920
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      downloadDataUrl(canvas.toDataURL('image/png'), `${entry.name}-${activeLig?.resName ?? 'ligand'}-2d.png`)
      toast.success(tt({ zh: '已导出高清 2D 互作图 (PNG 2×)', en: 'Exported HD 2D interaction plot (PNG 2×)' }))
    }
    img.src = plot.dataUrl
  }

  const focusPocketIn3D = () => {
    if (!activeLig) return
    const ligSel = activeLig.chainId
      ? `(resn ${activeLig.resName} and resi ${activeLig.resSeq} and chain ${activeLig.chainId})`
      : `(resn ${activeLig.resName} and resi ${activeLig.resSeq})`
    const sidechainSel = `byres (within ${cutoff.toFixed(1)} of ${ligSel}) and polymer and (sidechain or name CA)`
    const cur = useMolStore.getState().structures.find(s => s.id === entry.id)
    const existing = cur?.reps.find(r => r.type === 'sticks' && r.selection === sidechainSel)
    if (existing) {
      if (!existing.visible) updateRep(entry.id, existing.id, { visible: true })
    } else {
      addRep(entry.id, { type: 'sticks', selection: sidechainSel, colorScheme: 'element' })
    }
    engineRef.current?.fitView([{ structureId: entry.id, indices: activeLig.atomIndices }], { buffer: 4.5 })
    toast.success(tt({ zh: `已聚焦 ${activeLig.resName}${activeLig.resSeq} 口袋并显示互作侧链`, en: `Focused ${activeLig.resName}${activeLig.resSeq} pocket with interacting sidechains` }))
  }

  const pinPocketToReview = () => {
    if (!activeLig) return
    useMolStore.getState().setActive(entry.id)
    useMolStore.getState().setSelection(entry.id, activeLig.atomIndices)
    engineRef.current?.fitView([{ structureId: entry.id, indices: activeLig.atomIndices }], { buffer: 4.5 })
    const c = plot.counts
    const summary = `H-bond=${c.hbond}, Salt=${c.salt_bridge}, Halogen=${c.halogen}, π-π=${c.pi_stack}, Metal=${c.metal}, Hydro=${c.hydrophobic} (${plot.residues.length} res @ ${cutoff.toFixed(1)}Å)`
    const pin = useAnnotationStore.getState().addPinFromCurrent({
      title: `LigPlot ${plot.ligandLabel} (${plot.totalInteractions} hits)`,
      body: summary,
      category: 'hotspot',
      severity: 'info',
    })
    if (pin) {
      toast.success(tt({ zh: `已将 ${plot.ligandLabel} 互作图谱钉入 3D 评审`, en: `Pinned ${plot.ligandLabel} LigPlot to 3D Review` }))
    }
  }

  return (
    <div className="mt-2">
      <SectionTitle right={<span className="font-mono text-[10px] text-muted-foreground">{plot.totalInteractions} {t({ zh: '条互作', en: 'hits' })}</span>}>
        {t({ zh: '2D 配体互作图 (LigPlot)', en: '2D ligand interactions' })}
      </SectionTitle>
      <div className="space-y-2 px-3">
        <div className="flex items-center gap-1.5">
          <Select value={activeLig?.key} onValueChange={setSelectedKey}>
            <SelectTrigger className="h-7 min-w-0 flex-1 border-border bg-background font-mono text-[10.5px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ligands.map(l => (
                <SelectItem key={l.key} value={l.key} className="font-mono text-[10.5px]">
                  {l.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <button
            type="button"
            onClick={focusPocketIn3D}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/20"
            title={t({ zh: '在 3D 视口聚焦此配体并显示互作蛋白侧链', en: 'Focus ligand in 3D and show interacting sidechains' })}
          >
            <Focus className="h-3 w-3" /> {t({ zh: '3D 侧链', en: '3D Pocket' })}
          </button>
          <button
            type="button"
            onClick={pinPocketToReview}
            className="flex h-7 shrink-0 items-center justify-center rounded-md border border-rose-500/35 bg-rose-500/10 px-1.5 text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-300"
            title={t({ zh: '将此配体互作摘要钉入 3D 评审便签', en: 'Pin this ligand interaction summary to 3D Review' })}
          >
            <MapPin className="h-3 w-3" />
          </button>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
            <span>{t({ zh: '接触截断距离', en: 'Contact cutoff' })}</span>
            <span className="font-mono tabular-nums">{cutoff.toFixed(1)} Å</span>
          </div>
          <Slider
            value={[cutoff]}
            min={3.2}
            max={5.5}
            step={0.1}
            aria-label={t({ zh: '接触截断距离', en: 'Contact cutoff' })}
            onValueChange={v => setCutoff(v[0])}
          />
        </div>

        {/* 交互式 2D SVG 画布：支持拖拽残基标签防重叠 + 点击残基 3D 联动 */}
        <div className="relative overflow-hidden rounded-lg border border-border bg-white shadow-xs">
          <img
            src={plot.dataUrl}
            alt={`${entry.name} ${plot.ligandLabel} 2D interaction diagram`}
            className="block h-auto w-full select-none"
            draggable={false}
          />
          <svg
            ref={overlayRef}
            viewBox={`0 0 ${vbW} ${vbH}`}
            className="absolute inset-0 h-full w-full touch-none"
            onPointerMove={e => {
              const st = dragState.current
              if (!st) return
              const pt = toSvgCoords(e.clientX, e.clientY)
              if (!pt) return
              if (Math.hypot(e.clientX - st.startX, e.clientY - st.startY) > 3) st.moved = true
              setCustomPositions(prev => ({ ...prev, [st.resIdx]: pt }))
            }}
            onPointerUp={() => {
              const st = dragState.current
              dragState.current = null
              if (st && !st.moved) focusResidueIn3D(st.resIdx)
            }}
            onPointerCancel={() => { dragState.current = null }}
          >
            {plot.residues.map(r => {
              const xy = plot.residueCoords[r.resIdx]
              if (!xy) return null
              const isHov = hoveredResIdx === r.resIdx
              return (
                <rect
                  key={r.resIdx}
                  x={xy[0] - 42}
                  y={xy[1] - 16}
                  width={84}
                  height={32}
                  rx={8}
                  fill={isHov ? 'rgba(14,165,233,0.14)' : 'transparent'}
                  stroke={isHov ? '#0284c7' : 'transparent'}
                  strokeWidth={2}
                  className="cursor-grab active:cursor-grabbing"
                  onPointerEnter={() => setHoveredResIdx(r.resIdx)}
                  onPointerLeave={() => setHoveredResIdx(prev => (prev === r.resIdx ? null : prev))}
                  onPointerDown={e => {
                    if (e.button !== 0) return
                    e.stopPropagation()
                    try { overlayRef.current?.setPointerCapture(e.pointerId) } catch { /* ignore */ }
                    dragState.current = { resIdx: r.resIdx, moved: false, startX: e.clientX, startY: e.clientY }
                  }}
                >
                  <title>{`${r.residue} (${r.minDistance.toFixed(1)}Å) — ${t({ zh: '点击聚焦 3D / 拖拽调整排版', en: 'Click to focus 3D / drag to reposition' })}`}</title>
                </rect>
              )
            })}
          </svg>
        </div>

        <div className="flex items-center justify-between text-[9px] text-muted-foreground">
          <span>{t({ zh: '点击残基聚焦 3D · 拖拽微调防重叠', en: 'Click residue to focus 3D · drag to reposition' })}</span>
          {hasCustomLayout && (
            <button
              type="button"
              onClick={() => setCustomPositions({})}
              className="flex items-center gap-0.5 font-medium text-primary hover:underline"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              {t({ zh: '重置排版', en: 'Reset' })}
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => {
              downloadSvg(plot.svg, `${entry.name}-${activeLig?.resName ?? 'ligand'}-2d`)
              toast.success(tt({ zh: '已导出 2D 矢量图 (SVG)', en: 'Exported 2D vector diagram (SVG)' }))
            }}
            className="flex h-7 items-center justify-center gap-1 rounded-md border border-border bg-background/60 px-2 text-[10.5px] font-medium text-foreground/85 transition hover:border-primary/40 hover:text-primary"
          >
            <Download className="h-3 w-3" /> {t({ zh: '导出 SVG', en: 'Export SVG' })}
          </button>
          <button
            type="button"
            onClick={exportPng2x}
            className="flex h-7 items-center justify-center gap-1 rounded-md border border-border bg-background/60 px-2 text-[10.5px] font-medium text-foreground/85 transition hover:border-primary/40 hover:text-primary"
          >
            <ImageIcon className="h-3 w-3" /> {t({ zh: '高清 PNG (2×)', en: 'HD PNG (2×)' })}
          </button>
        </div>
      </div>
    </div>
  )
}

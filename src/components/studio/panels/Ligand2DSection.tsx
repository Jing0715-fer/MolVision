'use client'

// 2D 配体-蛋白互作图（LigPlot+ 风格）面板区：自动枚举活动结构配体、实时预览 SVG、一键下载 SVG/2×PNG、3D 口袋联动聚焦
import { useMemo, useState } from 'react'
import { Download, Focus, Image as ImageIcon } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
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

  const activeLig = useMemo(() => {
    if (!ligands.length) return null
    return ligands.find(l => l.key === selectedKey) ?? ligands[0]
  }, [ligands, selectedKey])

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
    })
  }, [data, activeLig, cutoff])

  if (!entry || !data || !ligands.length || !plot) return null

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

        {/* 实时 2D SVG 预览卡片 */}
        <div className="overflow-hidden rounded-lg border border-border bg-white shadow-xs">
          <img
            src={plot.dataUrl}
            alt={`${entry.name} ${plot.ligandLabel} 2D interaction diagram`}
            className="block h-auto w-full"
          />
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

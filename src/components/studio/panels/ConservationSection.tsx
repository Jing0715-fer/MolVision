'use client'

// 序列保守性（ConSurf 风格）MSA 上传/粘贴/演示、HiDPI 柱状图、拖拽选中与 3D color conservation 联动面板
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Upload, Sparkles, Palette, Download, FileText, Trash2, FileImage } from 'lucide-react'
import { toast } from 'sonner'
import { useMolStore, dataRegistry, engineRef } from '@/lib/molecular/store'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { conservationCssColor } from '@/lib/molecular/colors'
import {
  computeConservationReport,
  writeConservationToStructure,
  exportConservationCsv,
  generateDemoHomologMsa,
  useConservationStore,
  type ConservationMetric,
} from '@/lib/molecular/conservation'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

export function ConservationSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const applyColor = useMolStore(s => s.applyColor)
  const setSelection = useMolStore(s => s.setSelection)
  const focusSelection = useMolStore(s => s.focusSelection)
  const appendLog = useMolStore(s => s.appendLog)

  const consStore = useConservationStore()
  const [open, setOpen] = useState(false)
  const [chainId, setChainId] = useState('')
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [dragRange, setDragRange] = useState<[number, number] | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const draggingRef = useRef<number | null>(null)

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  const proteinChains = useMemo(
    () => (data ? data.chains.filter(c => c.type === 'protein').map(c => c.id) : []),
    [data],
  )

  useEffect(() => {
    if (!proteinChains.length) return
    if (!chainId || !proteinChains.includes(chainId)) setChainId(proteinChains[0])
  }, [proteinChains, chainId])

  const runOnMsa = useCallback((msaText: string, sourceName: string, overrideMetric?: ConservationMetric, overrideHomologs?: boolean) => {
    if (!data || !activeId) return
    try {
      const report = computeConservationReport(data, msaText, {
        structureId: activeId,
        chainId: chainId || proteinChains[0],
        metric: overrideMetric ?? consStore.metric,
        applyToHomologs: overrideHomologs ?? consStore.applyToHomologs,
        sourceName,
      })
      writeConservationToStructure(data, report)
      consStore.setResult(activeId, report)
      applyColor('conservation')
      appendLog('out', tt({
        zh: `序列保守性（${sourceName}，${report.msaCount} 条序列，${report.metric.toUpperCase()}）：链 ${report.appliedChains.join(',')}，平均 ConSurf ${report.meanGrade.toFixed(1)}，高保守(≥8) ${report.conservedCount} 残基，已应用 color conservation`,
        en: `Conservation (${sourceName}, ${report.msaCount} seqs, ${report.metric.toUpperCase()}): chain(s) ${report.appliedChains.join(',')}, mean ConSurf ${report.meanGrade.toFixed(1)}, conserved(≥8) ${report.conservedCount} res, applied color conservation`,
      }))
      toast.success(tt({
        zh: `已映射 ${report.msaCount} 条序列保守性并着色`,
        en: `Mapped conservation from ${report.msaCount} sequences`,
      }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [data, activeId, chainId, proteinChains, consStore, applyColor, appendLog])

  const handleFile = useCallback((file: File | undefined) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      if (text.trim()) {
        setPasteText(text)
        runOnMsa(text, file.name)
      }
    }
    reader.readAsText(file)
  }, [runOnMsa])

  const handleDemo = useCallback(() => {
    if (!data) return
    const cid = chainId || proteinChains[0]
    const demo = generateDemoHomologMsa(data, cid)
    if (!demo) return
    setPasteText(demo)
    runOnMsa(demo, tt({ zh: '合成同源演示 MSA', en: 'Synthetic Demo MSA' }))
  }, [data, chainId, proteinChains, runOnMsa])

  const hasReport = consStore.structureId === activeId && consStore.report !== null
  const report = hasReport ? consStore.report! : null

  const chainResidues = useMemo(
    () => (report ? report.residues.filter(r => r.chain === report.chainId) : []),
    [report],
  )

  // 绘制 HiDPI ConSurf 1–9 保守性柱状图
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !chainResidues.length) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const W = canvas.clientWidth || 240
    const H = 84
    canvas.width = Math.round(W * dpr)
    canvas.height = Math.round(H * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, W, H)

    const padL = 18, padR = 4, padT = 6, padB = 14
    const plotW = Math.max(10, W - padL - padR)
    const plotH = Math.max(10, H - padT - padB)

    // 水平参考线（grade 9, 5, 1）
    ctx.strokeStyle = 'rgba(148,163,184,0.22)'
    ctx.lineWidth = 1
    ctx.font = '8px monospace'
    ctx.fillStyle = 'rgba(148,163,184,0.85)'
    for (const g of [9, 5, 1]) {
      const y = padT + plotH * (1 - (g - 1) / 8)
      ctx.beginPath()
      ctx.moveTo(padL, y)
      ctx.lineTo(W - padR, y)
      ctx.stroke()
      ctx.fillText(String(g), 4, y + 3)
    }

    const n = chainResidues.length
    const barW = Math.max(1, plotW / n)

    // 拖拽区间高亮
    if (dragRange) {
      const lo = Math.min(dragRange[0], dragRange[1])
      const hi = Math.max(dragRange[0], dragRange[1])
      const x0 = padL + (lo / n) * plotW
      const x1 = padL + ((hi + 1) / n) * plotW
      ctx.fillStyle = 'rgba(236,72,153,0.16)'
      ctx.fillRect(x0, padT, x1 - x0, plotH)
    }

    for (let i = 0; i < n; i++) {
      const r = chainResidues[i]
      const h = ((r.grade / 9) * plotH)
      const x = padL + (i / n) * plotW
      const y = padT + plotH - h
      ctx.fillStyle = conservationCssColor(r.grade)
      ctx.fillRect(x, y, Math.max(1, barW - (barW > 3 ? 0.6 : 0)), h)
    }

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < n) {
      const x = padL + ((hoverIdx + 0.5) / n) * plotW
      ctx.strokeStyle = 'rgba(236,72,153,0.9)'
      ctx.lineWidth = 1.2
      ctx.beginPath()
      ctx.moveTo(x, padT)
      ctx.lineTo(x, padT + plotH)
      ctx.stroke()
    }

    // X 轴首尾残基号
    ctx.fillStyle = 'rgba(148,163,184,0.85)'
    ctx.fillText(String(chainResidues[0].resSeq), padL, H - 3)
    const lastLabel = String(chainResidues[n - 1].resSeq)
    ctx.fillText(lastLabel, W - padR - lastLabel.length * 5, H - 3)
  }, [chainResidues, hoverIdx, dragRange])

  const idxFromEvent = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas || !chainResidues.length) return -1
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left - 18
    const plotW = Math.max(10, rect.width - 22)
    const frac = Math.max(0, Math.min(0.9999, x / plotW))
    return Math.floor(frac * chainResidues.length)
  }, [chainResidues.length])

  const selectRange = useCallback((lo: number, hi: number, zoom = true) => {
    if (!data || !activeId || !chainResidues.length) return
    const a = Math.max(0, Math.min(lo, hi))
    const b = Math.min(chainResidues.length - 1, Math.max(lo, hi))
    const atoms: number[] = []
    for (let i = a; i <= b; i++) {
      const r = data.residues[chainResidues[i].resIndex]
      if (!r) continue
      for (let k = r.atomStart; k < r.atomEnd; k++) atoms.push(k)
    }
    if (atoms.length) {
      setSelection(activeId, atoms)
      if (zoom) focusSelection()
    }
  }, [data, activeId, chainResidues, setSelection, focusSelection])

  const selectByGrade = useCallback((mode: 'conserved' | 'variable') => {
    if (!data || !activeId || !report) return
    const atoms: number[] = []
    let count = 0
    for (const r of report.residues) {
      const ok = mode === 'conserved' ? r.grade >= 8 : r.grade <= 2
      if (!ok) continue
      count++
      const res = data.residues[r.resIndex]
      if (!res) continue
      for (let k = res.atomStart; k < res.atomEnd; k++) atoms.push(k)
    }
    if (!atoms.length) {
      toast.info(tt({ zh: '未找到符合阈值的残基', en: 'No residues match this threshold' }))
      return
    }
    setSelection(activeId, atoms)
    focusSelection()
    toast.success(tt({
      zh: mode === 'conserved' ? `已选中 ${count} 个高保守残基 (≥8)` : `已选中 ${count} 个高可变残基 (≤2)`,
      en: mode === 'conserved' ? `Selected ${count} conserved residues (≥8)` : `Selected ${count} variable residues (≤2)`,
    }))
  }, [data, activeId, report, setSelection, focusSelection])

  const handleExportCsv = useCallback(() => {
    if (!report || !data) return
    const csv = exportConservationCsv(report)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${data.name.replace(/\.[^.]+$/, '')}_conservation_${report.chainId}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }, [report, data])

  if (!data || !proteinChains.length) return null

  const hovered = hoverIdx !== null && chainResidues[hoverIdx] ? chainResidues[hoverIdx] : null

  return (
    <div className="mx-2 mt-2 rounded-lg border border-border bg-card/60">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center justify-between px-2.5 py-2 text-left transition hover:bg-accent/50"
      >
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <Palette className="h-3.5 w-3.5 text-[#8c1d40] dark:text-[#d97296]" />
          {t({ zh: '序列保守性 (ConSurf)', en: 'Sequence Conservation (ConSurf)' })}
        </span>
        {report && (
          <span className="rounded bg-[#8c1d40]/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#8c1d40] dark:text-[#e28ca7]">
            {report.msaCount} seqs
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-border/70 px-2.5 py-2.5">
          {/* 链、打分指标与同源链同步 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={chainId}
              onChange={e => setChainId(e.target.value)}
              aria-label={t({ zh: '目标蛋白链', en: 'Target chain' })}
              className="h-7 rounded-md border border-border bg-background px-1.5 font-mono text-[10.5px] text-foreground"
            >
              {proteinChains.map(c => (
                <option key={c} value={c}>{t({ zh: `链 ${c}`, en: `Chain ${c}` })}</option>
              ))}
            </select>
            <div className="flex rounded-md border border-border bg-background p-0.5 text-[10px]">
              {(['jsd', 'shannon'] as ConservationMetric[]).map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    consStore.setMetric(m)
                    if (pasteText.trim()) runOnMsa(pasteText, report?.sourceName ?? 'MSA', m)
                  }}
                  className={cn(
                    'rounded px-1.5 py-0.5 font-mono uppercase transition',
                    consStore.metric === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {m}
                </button>
              ))}
            </div>
            <label className="ml-auto flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground">
              <input
                type="checkbox"
                checked={consStore.applyToHomologs}
                onChange={e => consStore.setApplyToHomologs(e.target.checked)}
                className="h-3 w-3 accent-primary"
              />
              {t({ zh: '同步同源链', en: 'Homologs' })}
            </label>
          </div>

          {/* 上传 MSA / 粘贴 / 一键演示 */}
          <input
            ref={fileRef}
            type="file"
            accept=".fasta,.fa,.faa,.aln,.clustal,.sto,.stockholm,.msa,.txt"
            className="hidden"
            onChange={e => { handleFile(e.target.files?.[0]); e.target.value = '' }}
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="flex flex-1 items-center justify-center gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-[10.5px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
            >
              <Upload className="h-3 w-3" />
              {t({ zh: '上传 MSA', en: 'Upload MSA' })}
            </button>
            <button
              type="button"
              onClick={() => setShowPaste(v => !v)}
              className="flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-[10.5px] text-muted-foreground transition hover:border-primary/50 hover:text-foreground"
            >
              <FileText className="h-3 w-3" />
              {t({ zh: '粘贴', en: 'Paste' })}
            </button>
            <button
              type="button"
              onClick={handleDemo}
              title={t({ zh: '基于当前结构包埋度生成 16 条演示同源 MSA，立即体验 ConSurf 着色', en: 'Generate a 16-seq synthetic demo MSA to preview ConSurf coloring' })}
              className="flex items-center gap-1 rounded-md border border-[#8c1d40]/40 bg-[#8c1d40]/10 px-2 py-1.5 text-[10.5px] font-medium text-[#8c1d40] transition hover:bg-[#8c1d40]/20 dark:text-[#e28ca7]"
            >
              <Sparkles className="h-3 w-3" />
              {t({ zh: '演示', en: 'Demo' })}
            </button>
          </div>

          {showPaste && (
            <div className="space-y-1.5">
              <textarea
                rows={4}
                value={pasteText}
                onChange={e => setPasteText(e.target.value)}
                placeholder={t({ zh: '粘贴 FASTA / Clustal / Stockholm 多序列比对文本...', en: 'Paste FASTA / Clustal / Stockholm MSA text...' })}
                className="w-full rounded-md border border-border bg-background p-1.5 font-mono text-[10px] text-foreground"
              />
              <button
                type="button"
                onClick={() => { if (pasteText.trim()) runOnMsa(pasteText, tt({ zh: '粘贴 MSA', en: 'Pasted MSA' })) }}
                className="w-full rounded-md bg-primary py-1 text-[10.5px] font-semibold text-primary-foreground hover:opacity-90"
              >
                {t({ zh: '计算保守性并着色', en: 'Compute & Color' })}
              </button>
            </div>
          )}

          {/* 统计 KPI + HiDPI ConSurf 柱状图 + 快捷操作 */}
          {report && (
            <div className="space-y-2 rounded-md border border-border/80 bg-background/70 p-2">
              <div className="flex items-center justify-between text-[9.5px] text-muted-foreground">
                <span className="truncate">{report.sourceName} · {report.matchedSeqId} ({report.identityPct}%)</span>
                <button
                  type="button"
                  onClick={() => { consStore.clear(); setDragRange(null) }}
                  title={t({ zh: '清除保守性结果', en: 'Clear conservation' })}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1 text-center font-mono text-[10px]">
                <div className="rounded bg-muted/60 px-1.5 py-1">
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '平均等级', en: 'Mean' })}</div>
                  <div className="font-semibold">{report.meanGrade.toFixed(1)} / 9</div>
                </div>
                <div className="rounded bg-[#8c1d40]/10 px-1.5 py-1">
                  <div className="text-[8.5px] text-[#8c1d40] dark:text-[#e28ca7]">{t({ zh: '高保守 ≥8', en: 'Cons ≥8' })}</div>
                  <div className="font-semibold text-[#8c1d40] dark:text-[#e28ca7]">{report.conservedCount}</div>
                </div>
                <div className="rounded bg-[#10c8d1]/10 px-1.5 py-1">
                  <div className="text-[8.5px] text-cyan-700 dark:text-cyan-300">{t({ zh: '高可变 ≤2', en: 'Var ≤2' })}</div>
                  <div className="font-semibold text-cyan-700 dark:text-cyan-300">{report.variableCount}</div>
                </div>
              </div>

              <div className="relative">
                <canvas
                  ref={canvasRef}
                  className="h-[84px] w-full cursor-crosshair rounded border border-border/60 bg-card/80"
                  onMouseMove={e => {
                    const idx = idxFromEvent(e)
                    setHoverIdx(idx >= 0 ? idx : null)
                    if (draggingRef.current !== null && idx >= 0) {
                      setDragRange([draggingRef.current, idx])
                    }
                  }}
                  onMouseDown={e => {
                    const idx = idxFromEvent(e)
                    if (idx >= 0) {
                      draggingRef.current = idx
                      setDragRange([idx, idx])
                    }
                  }}
                  onMouseUp={e => {
                    const idx = idxFromEvent(e)
                    if (draggingRef.current !== null && idx >= 0) {
                      selectRange(draggingRef.current, idx, true)
                    }
                    draggingRef.current = null
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null)
                    draggingRef.current = null
                  }}
                />
                {hovered && (
                  <div className="mt-1 flex items-center justify-between font-mono text-[9.5px] text-muted-foreground">
                    <span className="font-semibold text-foreground">
                      {hovered.chain}:{hovered.resName}{hovered.resSeq} ({hovered.aa1})
                    </span>
                    <span>
                      G={hovered.grade} · {hovered.consensusAa} ({Math.round(hovered.consensusFreq * 100)}%) · H={hovered.entropy.toFixed(2)}
                    </span>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  onClick={() => applyColor('conservation')}
                  className="flex items-center justify-center gap-1 rounded border border-border bg-card px-2 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                >
                  <Palette className="h-3 w-3" />
                  {t({ zh: '3D 保守性着色', en: 'Color 3D' })}
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="flex items-center justify-center gap-1 rounded border border-border bg-card px-2 py-1 text-[10px] text-muted-foreground transition hover:border-primary/50 hover:text-foreground"
                >
                  <Download className="h-3 w-3" />
                  {t({ zh: '导出 CSV', en: 'Export CSV' })}
                </button>
                <button
                  type="button"
                  onClick={() => selectByGrade('conserved')}
                  className="rounded border border-[#8c1d40]/30 bg-[#8c1d40]/10 px-2 py-1 text-[10px] font-medium text-[#8c1d40] transition hover:bg-[#8c1d40]/20 dark:text-[#e28ca7]"
                >
                  {t({ zh: '选高保守 ≥8', en: 'Select ≥8' })}
                </button>
                <button
                  type="button"
                  onClick={() => selectByGrade('variable')}
                  className="rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[10px] font-medium text-cyan-700 transition hover:bg-cyan-500/20 dark:text-cyan-300"
                >
                  {t({ zh: '选高可变 ≤2', en: 'Select ≤2' })}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? null
                    const fig = buildCompositeFigureSvg(data, {
                      title: `${data.name} — ConSurf Conservation`,
                      viewportImage,
                      conservation: report,
                    })
                    const blob = new Blob([fig.svg], { type: 'image/svg+xml;charset=utf-8' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = `${data.name.replace(/\.[^.]+$/, '')}-consurf-figure.svg`
                    a.click()
                    setTimeout(() => URL.revokeObjectURL(url), 5000)
                    toast.success(tt({ zh: '已导出 4 面板序列保守性出版级 SVG', en: 'Exported 4-panel ConSurf SVG figure' }))
                  }}
                  className="col-span-2 flex items-center justify-center gap-1 rounded border border-[#8c1d40]/35 bg-[#8c1d40]/10 px-2 py-1 text-[10px] font-medium text-[#8c1d40] transition hover:bg-[#8c1d40]/20 dark:text-[#e28ca7]"
                >
                  <FileImage className="h-3 w-3" />
                  {t({ zh: '4 面板出版级 SVG', en: '4-Panel SVG Figure' })}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

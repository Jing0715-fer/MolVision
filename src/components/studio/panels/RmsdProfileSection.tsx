'use client'

// 双结构逐残基 ΔCα 位移 & 多结构/系综 Cα RMSF 交互式构象变化曲线与 3D 映射面板
import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Crosshair, Download, FileImage, GitCompare, Layers, Palette, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { rmsdCssColor } from '@/lib/molecular/colors'
import { residuesToAtomIndices } from '@/lib/molecular/bfactor-profile'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { useClashStore } from '@/lib/molecular/clash-store'
import {
  computeEnsembleRmsf, computeMultiStructureRmsf, computePairwiseDca,
  exportRmsdCsv, useRmsdStore, writeRmsdToStructure,
} from '@/lib/molecular/rmsd-profile'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'
import { Slider } from '@/components/ui/slider'
import { SectionTitle } from '../LeftPanel'

const PLOT_W = 276
const PLOT_H = 114
const PAD_L = 30
const PAD_R = 8
const PAD_T = 10
const PAD_B = 18

export function RmsdProfileSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const structures = useMolStore(s => s.structures)
  const setSelection = useMolStore(s => s.setSelection)
  const applyColor = useMolStore(s => s.applyColor)

  const report = useRmsdStore(s => s.report)
  const setReport = useRmsdStore(s => s.setReport)
  const clearReport = useRmsdStore(s => s.clear)

  const [mobId, setMobId] = useState<string>('')
  const [thresholdOverride, setThresholdOverride] = useState<number | null>(null)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [dragRange, setDragRange] = useState<[number, number] | null>(null)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragStartRef = useRef<number | null>(null)

  const activeData = activeId ? dataRegistry.get(activeId) ?? null : null
  const others = useMemo(
    () => structures.filter(s => s.id !== activeId),
    [structures, activeId],
  )
  const hasEnsemble = Boolean(activeData?.ensemble && activeData.ensemble.frames.length >= 2)

  // 自动选择对比结构
  const effectiveMobId = others.some(o => o.id === mobId) ? mobId : (others[0]?.id ?? '')

  const activeReport = report && report.refStructureId === activeId ? report : null

  // 应用阈值后的实时派生视图（拖拽阈值滑块无需重跑序列比对）
  const viewReport = useMemo(() => {
    if (!activeReport) return null
    const th = thresholdOverride ?? activeReport.threshold
    let flaggedCount = 0
    const points = activeReport.points.map(p => {
      const flagged = p.value >= th
      if (flagged) flaggedCount++
      return { ...p, flagged }
    })
    const segments: typeof activeReport.segments = []
    let cur: typeof points = []
    const flush = () => {
      if (cur.length === 0) return
      const first = cur[0], last = cur[cur.length - 1]
      const meanValue = cur.reduce((s, x) => s + x.value, 0) / cur.length
      const maxValue = Math.max(...cur.map(x => x.value))
      const seqPart = first.resSeq === last.resSeq ? `resi ${first.resSeq}` : `resi ${first.resSeq}-${last.resSeq}`
      segments.push({
        chainId: first.chainId,
        startSeq: first.resSeq,
        endSeq: last.resSeq,
        count: cur.length,
        meanValue,
        maxValue,
        resIndices: cur.map(x => x.resIdx),
        selectExpr: `chain ${first.chainId} and ${seqPart}`,
      })
      cur = []
    }
    for (const p of points) {
      if (!p.flagged) { flush(); continue }
      const prev = cur[cur.length - 1]
      if (prev && (prev.chainId !== p.chainId || p.resSeq - prev.resSeq > 2)) flush()
      cur.push(p)
    }
    flush()
    segments.sort((a, b) => b.maxValue - a.maxValue || b.count - a.count)
    return {
      ...activeReport,
      threshold: th,
      points,
      flaggedCount,
      flaggedPercent: points.length > 0 ? Number(((flaggedCount / points.length) * 100).toFixed(1)) : 0,
      segments,
    }
  }, [activeReport, thresholdOverride])

  // 渲染 HiDPI 交互式 ΔCα / RMSF 曲线
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv || !viewReport) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    cv.width = PLOT_W * dpr
    cv.height = PLOT_H * dpr
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, PLOT_W, PLOT_H)

    const isDark = document.documentElement.classList.contains('dark')
    const iw = PLOT_W - PAD_L - PAD_R
    const ih = PLOT_H - PAD_T - PAD_B
    const pts = viewReport.points
    const yMax = Math.max(2, Math.ceil(viewReport.max * 1.08))
    const toX = (i: number) => PAD_L + (pts.length > 1 ? (i / (pts.length - 1)) * iw : iw / 2)
    const toY = (v: number) => PAD_T + ih - (Math.max(0, Math.min(yMax, v)) / Math.max(1e-6, yMax)) * ih

    ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.55)' : 'rgba(248, 250, 252, 0.9)'
    ctx.fillRect(PAD_L, PAD_T, iw, ih)

    // 超过阈值的高位移警示区
    const thY = toY(viewReport.threshold)
    ctx.fillStyle = isDark ? 'rgba(239, 68, 68, 0.13)' : 'rgba(239, 68, 68, 0.08)'
    ctx.fillRect(PAD_L, PAD_T, iw, Math.max(0, thY - PAD_T))

    // 框选高亮区
    if (dragRange && pts.length > 0) {
      const lo = Math.min(dragRange[0], dragRange[1])
      const hi = Math.max(dragRange[0], dragRange[1])
      ctx.fillStyle = isDark ? 'rgba(56, 189, 248, 0.25)' : 'rgba(14, 165, 233, 0.18)'
      ctx.fillRect(toX(lo), PAD_T, Math.max(2, toX(hi) - toX(lo)), ih)
    }

    // Y 轴刻度
    ctx.font = '9px ui-monospace, SFMono-Regular, monospace'
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    for (const tv of [0, Number((yMax / 2).toFixed(1)), yMax]) {
      const y = toY(tv)
      ctx.strokeStyle = isDark ? 'rgba(148,163,184,0.16)' : 'rgba(148,163,184,0.28)'
      ctx.lineWidth = 0.75
      ctx.beginPath()
      ctx.moveTo(PAD_L, y)
      ctx.lineTo(PAD_L + iw, y)
      ctx.stroke()
      ctx.fillText(String(tv), PAD_L - 4, y)
    }

    // 逐段按位移色阶绘线
    if (pts.length >= 2) {
      const stride = pts.length > 520 ? Math.ceil(pts.length / 520) : 1
      ctx.lineWidth = 1.6
      for (let i = stride; i < pts.length; i += stride) {
        const p0 = pts[i - stride], p1 = pts[i]
        if (p0.chainId !== p1.chainId) continue
        ctx.strokeStyle = rmsdCssColor(p1.value, viewReport.colorMax)
        ctx.beginPath()
        ctx.moveTo(toX(i - stride), toY(p0.value))
        ctx.lineTo(toX(i), toY(p1.value))
        ctx.stroke()
      }
    }

    // 阈值虚线
    ctx.strokeStyle = '#ef4444'
    ctx.lineWidth = 1.1
    ctx.setLineDash([4, 3])
    ctx.beginPath()
    ctx.moveTo(PAD_L, thY)
    ctx.lineTo(PAD_L + iw, thY)
    ctx.stroke()
    ctx.setLineDash([])

    ctx.strokeStyle = isDark ? 'rgba(148,163,184,0.32)' : 'rgba(148,163,184,0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(PAD_L, PAD_T, iw, ih)

    if (pts.length > 0) {
      ctx.fillStyle = isDark ? '#94a3b8' : '#64748b'
      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      ctx.fillText(`${pts[0].chainId}:${pts[0].resSeq}`, PAD_L, PAD_T + ih + 4)
      ctx.textAlign = 'right'
      const last = pts[pts.length - 1]
      ctx.fillText(`${last.chainId}:${last.resSeq}`, PAD_L + iw, PAD_T + ih + 4)
    }

    if (hoverIdx !== null && pts[hoverIdx]) {
      const hp = pts[hoverIdx]
      const hx = toX(hoverIdx), hy = toY(hp.value)
      ctx.strokeStyle = isDark ? 'rgba(226,232,240,0.45)' : 'rgba(15,23,42,0.35)'
      ctx.lineWidth = 0.9
      ctx.beginPath()
      ctx.moveTo(hx, PAD_T)
      ctx.lineTo(hx, PAD_T + ih)
      ctx.stroke()
      ctx.fillStyle = rmsdCssColor(hp.value, viewReport.colorMax)
      ctx.beginPath()
      ctx.arc(hx, hy, 3.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 1
      ctx.stroke()
    }
  }, [viewReport, hoverIdx, dragRange])

  // 仅在多结构（≥2）或单结构多构象系综（NMR/Morph）时展示
  if (!activeId || !activeData || (others.length === 0 && !hasEnsemble)) return null

  const runPairwise = (alsoAlign3D = false) => {
    const mobData = effectiveMobId ? dataRegistry.get(effectiveMobId) : null
    if (!mobData) return
    const res = computePairwiseDca(activeData, mobData)
    if (!res.ok) {
      toast.error(res.error)
      return
    }
    writeRmsdToStructure(activeData, res.report)
    setReport(res.report)
    setThresholdOverride(null)
    setDragRange(null)
    if (alsoAlign3D) {
      engineRef.current?.superpose(effectiveMobId, activeId)
    }
    applyColor(activeId, 'rmsd')
    toast.success(tt({
      zh: `ΔCα 位移分析完成：全局 RMSD ${res.report.globalRmsd.toFixed(2)} Å · 最大位移 ${res.report.max.toFixed(2)} Å`,
      en: `ΔCα shift computed: global RMSD ${res.report.globalRmsd.toFixed(2)} Å · max shift ${res.report.max.toFixed(2)} Å`,
    }))
  }

  const runMultiRmsf = () => {
    const otherDatas = others.map(o => dataRegistry.get(o.id)).filter((d): d is NonNullable<typeof d> => Boolean(d))
    const res = computeMultiStructureRmsf(activeData, otherDatas)
    if (!res.ok) {
      toast.error(res.error)
      return
    }
    writeRmsdToStructure(activeData, res.report)
    setReport(res.report)
    setThresholdOverride(null)
    setDragRange(null)
    applyColor(activeId, 'rmsd')
    toast.success(tt({
      zh: `多结构 RMSF 完成（${res.report.stateCount} 态）：均值 ${res.report.mean.toFixed(2)} Å · 最大 ${res.report.max.toFixed(2)} Å`,
      en: `Multi-structure RMSF (${res.report.stateCount} states): mean ${res.report.mean.toFixed(2)} Å · max ${res.report.max.toFixed(2)} Å`,
    }))
  }

  const runEnsembleRmsf = () => {
    const res = computeEnsembleRmsf(activeData)
    if (!res.ok) {
      toast.error(res.error)
      return
    }
    writeRmsdToStructure(activeData, res.report)
    setReport(res.report)
    setThresholdOverride(null)
    setDragRange(null)
    applyColor(activeId, 'rmsd')
    toast.success(tt({
      zh: `系综 RMSF 完成（${res.report.stateCount} 帧）：均值 ${res.report.mean.toFixed(2)} Å · 最大 ${res.report.max.toFixed(2)} Å`,
      en: `Ensemble RMSF (${res.report.stateCount} frames): mean ${res.report.mean.toFixed(2)} Å · max ${res.report.max.toFixed(2)} Å`,
    }))
  }

  const indexFromClientX = (clientX: number): number => {
    const cv = canvasRef.current
    if (!cv || !viewReport) return 0
    const rect = cv.getBoundingClientRect()
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * PLOT_W
    const iw = PLOT_W - PAD_L - PAD_R
    const frac = Math.max(0, Math.min(1, (x - PAD_L) / iw))
    return Math.round(frac * Math.max(0, viewReport.points.length - 1))
  }

  const focusResidues = (resIndices: number[]) => {
    const idxs = residuesToAtomIndices(activeData, resIndices)
    if (!idxs.length) return
    setSelection(activeId, idxs)
    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }], { buffer: 6 })
  }

  const hoverPt = viewReport && hoverIdx !== null ? viewReport.points[hoverIdx] ?? null : null

  return (
    <div className="pt-1">
      <SectionTitle>{t({ zh: '构象变化分析 (ΔCα / RMSF)', en: 'Conformational shift (ΔCα / RMSF)' })}</SectionTitle>
      <div className="space-y-2 px-3">
        {/* 对比模式操作区 */}
        {others.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 text-[10px] text-muted-foreground">{t({ zh: '对比目标', en: 'Compare' })}</span>
              <select
                value={effectiveMobId}
                onChange={e => setMobId(e.target.value)}
                className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-1.5 font-mono text-[10px] text-foreground"
              >
                {others.map(o => (
                  <option key={o.id} value={o.id}>{o.name}</option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => runPairwise(true)}
                className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/20"
              >
                <GitCompare className="h-3 w-3" />
                {t({ zh: '叠合并计算 ΔCα', en: 'Align & ΔCα' })}
              </button>
              {others.length >= 2 && (
                <button
                  type="button"
                  onClick={runMultiRmsf}
                  className="flex h-7 items-center justify-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium text-foreground transition hover:border-primary/40 hover:text-primary"
                  title={t({ zh: `计算全部 ${others.length + 1} 个已加载结构的逐残基 Cα RMSF`, en: `Compute Cα RMSF across all ${others.length + 1} loaded structures` })}
                >
                  <Layers className="h-3 w-3" />
                  {t({ zh: `全态 RMSF (${others.length + 1})`, en: `RMSF (${others.length + 1})` })}
                </button>
              )}
            </div>
          </div>
        )}

        {hasEnsemble && (
          <button
            type="button"
            onClick={runEnsembleRmsf}
            className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/20"
          >
            <Activity className="h-3.5 w-3.5" />
            {t({
              zh: `计算当前系综 Cα RMSF（${activeData.ensemble?.frames.length ?? 0} 帧）`,
              en: `Compute ensemble Cα RMSF (${activeData.ensemble?.frames.length ?? 0} frames)`,
            })}
          </button>
        )}

        {viewReport && (
          <div className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-2">
            <div className="flex items-center justify-between gap-1 text-[9.5px]">
              <span className="truncate font-mono font-semibold text-foreground">{viewReport.compareLabel}</span>
              <button
                type="button"
                onClick={() => {
                  clearReport()
                  setThresholdOverride(null)
                }}
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                title={t({ zh: '清除结果', en: 'Clear' })}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>

            {/* 4 格 KPI */}
            <div className="grid grid-cols-4 gap-1 rounded border border-border/60 bg-background/80 p-1.5 text-center">
              <div>
                <div className="text-[8.5px] text-muted-foreground">{viewReport.mode === 'dca' ? 'RMSD' : 'Mean'}</div>
                <div className="font-mono text-[10.5px] font-bold text-foreground">
                  {(viewReport.mode === 'dca' ? viewReport.globalRmsd : viewReport.mean).toFixed(2)}Å
                </div>
              </div>
              <div>
                <div className="text-[8.5px] text-muted-foreground">Max</div>
                <div className="font-mono text-[10.5px] font-bold text-rose-600 dark:text-rose-400">
                  {viewReport.max.toFixed(2)}Å
                </div>
              </div>
              <div>
                <div className="text-[8.5px] text-muted-foreground">Med</div>
                <div className="font-mono text-[10.5px] font-bold text-foreground">
                  {viewReport.median.toFixed(2)}Å
                </div>
              </div>
              <div>
                <div className="text-[8.5px] text-muted-foreground">≥{viewReport.threshold.toFixed(1)}Å</div>
                <div className="font-mono text-[10.5px] font-bold text-amber-600 dark:text-amber-400">
                  {viewReport.flaggedCount}
                </div>
              </div>
            </div>

            {/* 交互式 1D 位移曲线 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[9px] text-muted-foreground">
                <span>
                  {hoverPt
                    ? `${hoverPt.chainId}:${hoverPt.resName}${hoverPt.resSeq} · ${viewReport.mode === 'dca' ? 'ΔCα' : 'RMSF'} ${hoverPt.value.toFixed(2)} Å`
                    : t({ zh: '点击残基聚焦 · 拖拽框选区间', en: 'Click to focus · Drag to select' })}
                </span>
                <span className="font-mono">{viewReport.points.length} res</span>
              </div>
              <canvas
                ref={canvasRef}
                style={{ width: PLOT_W, height: PLOT_H }}
                className="w-full cursor-crosshair rounded border border-border/60 bg-background"
                onMouseMove={e => {
                  const idx = indexFromClientX(e.clientX)
                  setHoverIdx(idx)
                  if (dragStartRef.current !== null) setDragRange([dragStartRef.current, idx])
                }}
                onMouseDown={e => {
                  const idx = indexFromClientX(e.clientX)
                  dragStartRef.current = idx
                  setDragRange([idx, idx])
                }}
                onMouseUp={e => {
                  const endIdx = indexFromClientX(e.clientX)
                  const startIdx = dragStartRef.current
                  dragStartRef.current = null
                  if (startIdx === null) return
                  const lo = Math.min(startIdx, endIdx)
                  const hi = Math.max(startIdx, endIdx)
                  focusResidues(viewReport.points.slice(lo, hi + 1).map(p => p.resIdx))
                  if (hi === lo) setDragRange(null)
                }}
                onMouseLeave={() => {
                  setHoverIdx(null)
                  dragStartRef.current = null
                }}
              />
            </div>

            {/* 阈值滑块 + 预设 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[9.5px]">
                <span className="text-muted-foreground">
                  {t({ zh: `高位移阈值 (≥ ${viewReport.threshold.toFixed(1)} Å)`, en: `Shift cutoff (≥ ${viewReport.threshold.toFixed(1)} Å)` })}
                </span>
                <div className="flex items-center gap-1">
                  {[
                    { label: '1.5Å', v: 1.5 },
                    { label: '2.5Å', v: 2.5 },
                    { label: '4.0Å', v: 4.0 },
                    { label: 'P90', v: Number(viewReport.p90.toFixed(1)) },
                  ].map(p => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setThresholdOverride(p.v)}
                      className={cn(
                        'rounded border px-1 font-mono text-[8.5px] transition',
                        Math.abs(viewReport.threshold - p.v) < 0.08
                          ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <Slider
                min={0.5}
                max={Math.max(5, Math.ceil(viewReport.max))}
                step={0.1}
                value={[Math.min(Math.max(0.5, viewReport.threshold), Math.max(5, Math.ceil(viewReport.max)))]}
                onValueChange={([v]) => setThresholdOverride(v)}
              />
            </div>

            {/* 联动操作按钮 */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={viewReport.flaggedCount === 0}
                onClick={() => {
                  const resIdxs = viewReport.points.filter(p => p.flagged).map(p => p.resIdx)
                  focusResidues(resIdxs)
                  toast.success(tt({
                    zh: `已选中并聚焦 ${resIdxs.length} 个高位移残基（≥ ${viewReport.threshold.toFixed(1)} Å）`,
                    en: `Selected & focused ${resIdxs.length} high-shift residues (≥ ${viewReport.threshold.toFixed(1)} Å)`,
                  }))
                }}
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 text-[9.5px] font-medium text-primary transition hover:bg-primary/20 disabled:opacity-40"
              >
                <Crosshair className="h-3 w-3" />
                {t({ zh: `选中热点 (${viewReport.flaggedCount})`, en: `Select (${viewReport.flaggedCount})` })}
              </button>
              <button
                type="button"
                onClick={() => {
                  writeRmsdToStructure(activeData, viewReport)
                  applyColor(activeId, 'rmsd')
                  toast.success(tt({ zh: '已按构象位移（color rmsd）给 3D 结构着色', en: 'Colored 3D structure by conformational shift (color rmsd)' }))
                }}
                className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
              >
                <Palette className="h-3 w-3" />
                3D
              </button>
              <button
                type="button"
                onClick={() => {
                  const exp = exportRmsdCsv(viewReport)
                  toast.success(tt({
                    zh: `已导出 ${exp.rows} 个残基位移数据：${exp.filename}`,
                    en: `Exported ${exp.rows} residue shifts: ${exp.filename}`,
                  }))
                }}
                className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
              >
                <Download className="h-3 w-3" />
                CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? null
                  const clashState = useClashStore.getState()
                  const cachedClash = clashState.report?.structureId === activeId ? clashState.report : null
                  const fig = buildCompositeFigureSvg(activeData, {
                    title: `${activeData.name} — ${viewReport.mode === 'dca' ? 'ΔCα Conformational Shift' : 'Cα RMSF Flexibility'} (${viewReport.compareLabel})`,
                    viewportImage,
                    rmsdReport: viewReport,
                    clashReport: cachedClash,
                  })
                  const safeName = (activeData.name || 'structure').replace(/[^a-zA-Z0-9._-]+/g, '_')
                  const filename = `${safeName}_fig1_${viewReport.mode}.svg`
                  const blob = new Blob([fig.svg], { type: 'image/svg+xml;charset=utf-8' })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  a.href = url
                  a.download = filename
                  a.click()
                  setTimeout(() => URL.revokeObjectURL(url), 1000)
                  toast.success(tt({
                    zh: `已导出 4 面板出版级矢量图：${filename}`,
                    en: `Exported 4-panel publication SVG: ${filename}`,
                  }))
                }}
                className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                title={t({ zh: '导出含 3D 视口、ΔCα/RMSF 曲线、拉氏图+MolProbity 的 4 面板出版级 SVG', en: 'Export 4-panel publication SVG with 3D view, ΔCα/RMSF curve & Ramachandran/MolProbity' })}
              >
                <FileImage className="h-3 w-3" />
                SVG
              </button>
            </div>

            {/* 高位移开关环区段列表 */}
            {viewReport.segments.length > 0 && (
              <div className="space-y-1">
                <div className="text-[9px] font-medium text-muted-foreground">
                  {t({ zh: `高位移开关区段 (${viewReport.segments.length})`, en: `High-shift segments (${viewReport.segments.length})` })}
                </div>
                <div className="max-h-28 space-y-1 overflow-y-auto pr-0.5">
                  {viewReport.segments.slice(0, 12).map(seg => (
                    <button
                      key={seg.selectExpr}
                      type="button"
                      onClick={() => focusResidues(seg.resIndices)}
                      className="flex w-full items-center justify-between gap-1 rounded border border-border/60 bg-background/80 px-2 py-1 text-left text-[9.5px] transition hover:border-primary/40"
                    >
                      <span className="font-mono font-semibold text-foreground">
                        {seg.chainId}:{seg.startSeq}{seg.endSeq !== seg.startSeq ? `-${seg.endSeq}` : ''}
                      </span>
                      <span className="font-mono text-[9px] text-rose-600 dark:text-rose-400">
                        max {seg.maxValue.toFixed(1)}Å · {seg.count} res
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

'use client'

// 残基级 B-factor / AlphaFold pLDDT 交互式柔性分布曲线、阈值筛选、3D/SequenceBar 联动高亮与一键隐藏无序区面板
import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, Crosshair, Download, Eye, EyeOff, Palette, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import {
  bfactorColor, computeBfactorProfile, detectPlddtMode, exportBfactorCsv,
  plddtColor, residuesToAtomIndices, type ProfileMode,
} from '@/lib/molecular/bfactor-profile'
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

const POLYMER_REP_TYPES = new Set(['cartoon', 'putty', 'ballstick', 'sticks', 'lines', 'surface', 'spacefill'])

export function BfactorProfileSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const structures = useMolStore(s => s.structures)
  const setSelection = useMolStore(s => s.setSelection)
  const applyColor = useMolStore(s => s.applyColor)
  const updateRep = useMolStore(s => s.updateRep)
  const addRep = useMolStore(s => s.addRep)

  const entry = structures.find(s => s.id === activeId) ?? null
  const data = activeId ? dataRegistry.get(activeId) ?? null : null

  const [modeOverride, setModeOverride] = useState<{ id: string; mode: ProfileMode } | null>(null)
  const [chainFilter, setChainFilter] = useState<string>('all')
  const [thresholdOverride, setThresholdOverride] = useState<{ key: string; value: number } | null>(null)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const [dragRange, setDragRange] = useState<[number, number] | null>(null)
  const [hiddenExprs, setHiddenExprs] = useState<string[]>([])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragStartRef = useRef<number | null>(null)

  const autoMode: ProfileMode = useMemo(() => (data ? detectPlddtMode(data) : 'bfactor'), [data])
  const mode: ProfileMode = modeOverride && modeOverride.id === activeId ? modeOverride.mode : autoMode

  // 切换结构时重置链筛选与隐藏记录
  const [prevActiveId, setPrevActiveId] = useState(activeId)
  if (activeId !== prevActiveId) {
    setPrevActiveId(activeId)
    setChainFilter('all')
    setHoverIdx(null)
    setDragRange(null)
    setHiddenExprs([])
  }

  const stateKey = `${activeId ?? ''}:${mode}:${chainFilter}`
  const baseProfile = useMemo(
    () => (data ? computeBfactorProfile(data, { mode, chainId: chainFilter }) : null),
    [data, mode, chainFilter],
  )

  const threshold = thresholdOverride && thresholdOverride.key === stateKey
    ? thresholdOverride.value
    : (baseProfile?.threshold ?? (mode === 'plddt' ? 70 : 50))

  const profile = useMemo(
    () => (data ? computeBfactorProfile(data, { mode, chainId: chainFilter, threshold }) : null),
    [data, mode, chainFilter, threshold],
  )

  // 绘制 HiDPI 交互式折线图
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv || !profile) return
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

    const pts = profile.points
    const yMin = profile.mode === 'plddt' ? 0 : Math.max(0, Math.floor(profile.min * 0.9))
    const yMax = profile.mode === 'plddt' ? 100 : Math.max(yMin + 10, Math.ceil(profile.max * 1.05))
    const toX = (i: number) => PAD_L + (pts.length > 1 ? (i / (pts.length - 1)) * iw : iw / 2)
    const toY = (v: number) => PAD_T + ih - ((Math.max(yMin, Math.min(yMax, v)) - yMin) / Math.max(1e-6, yMax - yMin)) * ih

    // 背景
    ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.55)' : 'rgba(248, 250, 252, 0.9)'
    ctx.fillRect(PAD_L, PAD_T, iw, ih)

    // pLDDT 4 档背景色带
    if (profile.mode === 'plddt') {
      const bands: [number, number, string][] = [
        [90, 100, isDark ? 'rgba(0, 83, 214, 0.14)' : 'rgba(0, 83, 214, 0.08)'],
        [70, 90, isDark ? 'rgba(101, 203, 243, 0.12)' : 'rgba(101, 203, 243, 0.10)'],
        [50, 70, isDark ? 'rgba(255, 219, 19, 0.11)' : 'rgba(255, 219, 19, 0.10)'],
        [0, 50, isDark ? 'rgba(255, 125, 69, 0.13)' : 'rgba(255, 125, 69, 0.10)'],
      ]
      for (const [lo, hi, fill] of bands) {
        const y1 = toY(hi)
        const y2 = toY(lo)
        ctx.fillStyle = fill
        ctx.fillRect(PAD_L, y1, iw, y2 - y1)
      }
    } else {
      // B-factor 超过阈值的高柔性警示区
      const ty = toY(profile.threshold)
      ctx.fillStyle = isDark ? 'rgba(239, 68, 68, 0.13)' : 'rgba(239, 68, 68, 0.08)'
      ctx.fillRect(PAD_L, PAD_T, iw, Math.max(0, ty - PAD_T))
    }

    // 框选高亮区
    if (dragRange && pts.length > 0) {
      const lo = Math.min(dragRange[0], dragRange[1])
      const hi = Math.max(dragRange[0], dragRange[1])
      const x1 = toX(lo)
      const x2 = toX(hi)
      ctx.fillStyle = isDark ? 'rgba(56, 189, 248, 0.25)' : 'rgba(14, 165, 233, 0.18)'
      ctx.fillRect(x1, PAD_T, Math.max(2, x2 - x1), ih)
    }

    // Y 轴刻度
    ctx.font = '9px ui-monospace, SFMono-Regular, monospace'
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    const yTicks = profile.mode === 'plddt' ? [0, 50, 70, 90, 100] : [yMin, Math.round((yMin + yMax) / 2), yMax]
    for (const tv of yTicks) {
      const y = toY(tv)
      ctx.strokeStyle = isDark ? 'rgba(148,163,184,0.16)' : 'rgba(148,163,184,0.28)'
      ctx.lineWidth = 0.75
      ctx.beginPath()
      ctx.moveTo(PAD_L, y)
      ctx.lineTo(PAD_L + iw, y)
      ctx.stroke()
      ctx.fillText(String(Math.round(tv)), PAD_L - 4, y)
    }

    // 链边界分割线（多链 All 模式）
    if (profile.chainFilter === 'all' && profile.chains.length > 1 && pts.length > 1) {
      ctx.strokeStyle = isDark ? 'rgba(148,163,184,0.3)' : 'rgba(100,116,139,0.28)'
      ctx.setLineDash([2, 2])
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].chainId !== pts[i - 1].chainId) {
          const x = toX(i)
          ctx.beginPath()
          ctx.moveTo(x, PAD_T)
          ctx.lineTo(x, PAD_T + ih)
          ctx.stroke()
        }
      }
      ctx.setLineDash([])
    }

    // 主曲线（按残基值逐段着色）
    if (pts.length >= 2) {
      const stride = pts.length > 520 ? Math.ceil(pts.length / 520) : 1
      ctx.lineWidth = 1.5
      for (let i = stride; i < pts.length; i += stride) {
        const p0 = pts[i - stride]
        const p1 = pts[i]
        if (p0.chainId !== p1.chainId) continue
        ctx.strokeStyle = profile.mode === 'plddt'
          ? plddtColor(p1.value)
          : bfactorColor(p1.value, profile.min, profile.max)
        ctx.beginPath()
        ctx.moveTo(toX(i - stride), toY(p0.value))
        ctx.lineTo(toX(i), toY(p1.value))
        ctx.stroke()
      }
    }

    // 阈值虚线
    const thY = toY(profile.threshold)
    ctx.strokeStyle = '#ef4444'
    ctx.lineWidth = 1.1
    ctx.setLineDash([4, 3])
    ctx.beginPath()
    ctx.moveTo(PAD_L, thY)
    ctx.lineTo(PAD_L + iw, thY)
    ctx.stroke()
    ctx.setLineDash([])

    // 边框
    ctx.strokeStyle = isDark ? 'rgba(148,163,184,0.32)' : 'rgba(148,163,184,0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(PAD_L, PAD_T, iw, ih)

    // X 轴首尾残基编号
    if (pts.length > 0) {
      ctx.fillStyle = isDark ? '#94a3b8' : '#64748b'
      ctx.textBaseline = 'top'
      ctx.textAlign = 'left'
      ctx.fillText(`${pts[0].chainId}:${pts[0].resSeq}`, PAD_L, PAD_T + ih + 4)
      ctx.textAlign = 'right'
      const last = pts[pts.length - 1]
      ctx.fillText(`${last.chainId}:${last.resSeq}`, PAD_L + iw, PAD_T + ih + 4)
    }

    // 悬浮十字准星与圆点
    if (hoverIdx !== null && pts[hoverIdx]) {
      const hp = pts[hoverIdx]
      const hx = toX(hoverIdx)
      const hy = toY(hp.value)
      ctx.strokeStyle = isDark ? 'rgba(226,232,240,0.45)' : 'rgba(15,23,42,0.35)'
      ctx.lineWidth = 0.9
      ctx.beginPath()
      ctx.moveTo(hx, PAD_T)
      ctx.lineTo(hx, PAD_T + ih)
      ctx.stroke()
      ctx.fillStyle = profile.mode === 'plddt'
        ? plddtColor(hp.value)
        : bfactorColor(hp.value, profile.min, profile.max)
      ctx.beginPath()
      ctx.arc(hx, hy, 3.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 1
      ctx.stroke()
    }
  }, [profile, hoverIdx, dragRange])

  if (!activeId || !data || !entry || !profile || profile.points.length === 0) return null

  const indexFromClientX = (clientX: number): number => {
    const cv = canvasRef.current
    if (!cv) return 0
    const rect = cv.getBoundingClientRect()
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * PLOT_W
    const iw = PLOT_W - PAD_L - PAD_R
    const frac = Math.max(0, Math.min(1, (x - PAD_L) / iw))
    return Math.round(frac * Math.max(0, profile.points.length - 1))
  }

  const focusResidues = (resIndices: number[]) => {
    const idxs = residuesToAtomIndices(data, resIndices)
    if (!idxs.length) return
    setSelection(activeId, idxs)
    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }], { buffer: 6 })
  }

  const hideExprInReps = (expr: string, label: string) => {
    let touched = 0
    for (const r of entry.reps) {
      if (!POLYMER_REP_TYPES.has(r.type)) continue
      const nextEx = Array.from(new Set([...(r.excludeSelections ?? []), expr]))
      updateRep(activeId, r.id, { excludeSelections: nextEx })
      touched++
    }
    if (touched === 0) {
      toast.error(tt({ zh: '当前没有可隐藏的聚合物表示法', en: 'No polymer representations to hide' }))
      return
    }
    setHiddenExprs(prev => Array.from(new Set([...prev, expr])))
    toast.success(tt({ zh: `已隐藏 ${label}（可随时一键恢复）`, en: `Hidden ${label} (click Restore anytime)` }))
  }

  const restoreAllHidden = () => {
    if (hiddenExprs.length === 0) return
    const toRemove = new Set(hiddenExprs)
    for (const r of entry.reps) {
      if (!r.excludeSelections?.length) continue
      const nextEx = r.excludeSelections.filter(e => !toRemove.has(e))
      updateRep(activeId, r.id, { excludeSelections: nextEx.length ? nextEx : undefined })
    }
    setHiddenExprs([])
    toast.success(tt({ zh: '已恢复全部隐藏的无序/高柔性区段', en: 'Restored all hidden disordered/flexible regions' }))
  }

  const isCurrentFlaggedHidden = hiddenExprs.includes(profile.flaggedExpr)
  const hoverPt = hoverIdx !== null ? profile.points[hoverIdx] ?? null : null

  const sliderMin = mode === 'plddt' ? 30 : Math.floor(profile.min)
  const sliderMax = mode === 'plddt' ? 95 : Math.max(Math.floor(profile.min) + 5, Math.ceil(profile.max))
  const sliderStep = mode === 'plddt' ? 1 : Math.max(0.5, Number(((sliderMax - sliderMin) / 80).toFixed(1)))

  const presets = mode === 'plddt'
    ? [
        { label: '<50', value: 50 },
        { label: '<70', value: 70 },
        { label: '<80', value: 80 },
        { label: '<90', value: 90 },
      ]
    : [
        { label: `P75`, value: Number(profile.p75.toFixed(1)) },
        { label: `P90`, value: Number(profile.p90.toFixed(1)) },
        { label: '>50', value: 50 },
        { label: '>80', value: 80 },
      ]

  const confidentPct = profile.points.length > 0
    ? (((profile.bands.veryHigh + profile.bands.confident) / profile.points.length) * 100).toFixed(0)
    : '0'

  return (
    <div className="pt-1">
      <SectionTitle>
        {mode === 'plddt'
          ? t({ zh: 'AlphaFold pLDDT 置信度与无序区', en: 'AlphaFold pLDDT & disordered regions' })
          : t({ zh: 'B-factor 柔性分布与高柔性区', en: 'B-factor flexibility profile' })}
      </SectionTitle>
      <div className="space-y-2 px-3">
        {/* 模式切换 + 链过滤 */}
        <div className="flex items-center justify-between gap-1.5">
          <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5 text-[9.5px]">
            <button
              type="button"
              onClick={() => setModeOverride({ id: activeId, mode: 'plddt' })}
              className={cn(
                'rounded px-1.5 py-0.5 font-medium transition',
                mode === 'plddt' ? 'bg-background text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              pLDDT
            </button>
            <button
              type="button"
              onClick={() => setModeOverride({ id: activeId, mode: 'bfactor' })}
              className={cn(
                'rounded px-1.5 py-0.5 font-medium transition',
                mode === 'bfactor' ? 'bg-background text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              B-factor
            </button>
          </div>
          {profile.chains.length > 1 && (
            <div className="flex max-w-[140px] items-center gap-0.5 overflow-x-auto">
              <button
                type="button"
                onClick={() => setChainFilter('all')}
                className={cn(
                  'rounded border px-1.5 py-0.5 font-mono text-[9px] transition',
                  chainFilter === 'all'
                    ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
              >
                All
              </button>
              {profile.chains.slice(0, 6).map(cid => (
                <button
                  key={cid}
                  type="button"
                  onClick={() => setChainFilter(cid)}
                  className={cn(
                    'rounded border px-1.5 py-0.5 font-mono text-[9px] transition',
                    chainFilter === cid
                      ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground',
                  )}
                >
                  {cid}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 4 格 KPI 指标条 */}
        <div className="grid grid-cols-4 gap-1 rounded-md border border-border/70 bg-muted/25 p-1.5 text-center">
          <div>
            <div className="text-[9px] text-muted-foreground">{mode === 'plddt' ? 'Mean' : 'Mean B'}</div>
            <div className="font-mono text-[11px] font-bold text-foreground">{profile.mean.toFixed(1)}</div>
          </div>
          <div>
            <div className="text-[9px] text-muted-foreground">{mode === 'plddt' ? '≥70%' : 'Median'}</div>
            <div className="font-mono text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
              {mode === 'plddt' ? `${confidentPct}%` : profile.median.toFixed(1)}
            </div>
          </div>
          <div>
            <div className="text-[9px] text-muted-foreground">{mode === 'plddt' ? `<${threshold}` : `>${threshold.toFixed(0)}`}</div>
            <div className={cn(
              'font-mono text-[11px] font-bold',
              profile.flaggedCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400',
            )}>
              {profile.flaggedCount}
            </div>
          </div>
          <div>
            <div className="text-[9px] text-muted-foreground">{mode === 'plddt' ? '<50 IDR' : 'Max B'}</div>
            <div className={cn(
              'font-mono text-[11px] font-bold',
              mode === 'plddt' && profile.bands.veryLow > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-foreground',
            )}>
              {mode === 'plddt' ? profile.bands.veryLow : profile.max.toFixed(0)}
            </div>
          </div>
        </div>

        {/* 交互式 1D 折线图（点击单残基聚焦 · 拖拽框选区间） */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[9.5px] text-muted-foreground">
            <span>
              {hoverPt
                ? `${hoverPt.chainId}:${hoverPt.resName}${hoverPt.resSeq} · ${mode === 'plddt' ? 'pLDDT' : 'B'} ${hoverPt.value.toFixed(1)}`
                : t({ zh: '点击残基聚焦 · 拖拽框选区间', en: 'Click to focus · Drag to select range' })}
            </span>
            <span className="font-mono text-[9px]">{profile.points.length} res</span>
          </div>
          <canvas
            ref={canvasRef}
            style={{ width: PLOT_W, height: PLOT_H }}
            className="w-full cursor-crosshair rounded border border-border/60 bg-background"
            onMouseMove={e => {
              const idx = indexFromClientX(e.clientX)
              setHoverIdx(idx)
              if (dragStartRef.current !== null) {
                setDragRange([dragStartRef.current, idx])
              }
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
              const slice = profile.points.slice(lo, hi + 1)
              focusResidues(slice.map(p => p.resIdx))
              if (hi === lo) {
                setDragRange(null)
              }
            }}
            onMouseLeave={() => {
              setHoverIdx(null)
              dragStartRef.current = null
            }}
          />
        </div>

        {/* 阈值滑块 + 快捷预设 */}
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-1 text-[10px]">
            <span className="text-muted-foreground">
              {mode === 'plddt'
                ? t({ zh: `筛选低置信 (< ${threshold.toFixed(0)})`, en: `Filter low pLDDT (< ${threshold.toFixed(0)})` })
                : t({ zh: `筛选高柔性 (> ${threshold.toFixed(1)} Å²)`, en: `Filter high B (> ${threshold.toFixed(1)} Å²)` })}
            </span>
            <div className="flex items-center gap-1">
              {presets.map(p => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setThresholdOverride({ key: stateKey, value: p.value })}
                  className={cn(
                    'rounded border px-1 py-0.2 font-mono text-[9px] transition',
                    Math.abs(threshold - p.value) < 0.2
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
            min={sliderMin}
            max={sliderMax}
            step={sliderStep}
            value={[Math.max(sliderMin, Math.min(sliderMax, threshold))]}
            onValueChange={([v]) => setThresholdOverride({ key: stateKey, value: v })}
          />
        </div>

        {/* 联动操作按钮组：选中 / 一键隐藏无序区 / 3D B-factor着色 / Putty / CSV */}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={profile.flaggedCount === 0}
            onClick={() => {
              const flaggedRes = profile.points.filter(p => p.flagged).map(p => p.resIdx)
              focusResidues(flaggedRes)
              toast.success(tt({
                zh: `已选中并聚焦 ${flaggedRes.length} 个${mode === 'plddt' ? '低置信' : '高柔性'}残基`,
                en: `Selected & focused ${flaggedRes.length} ${mode === 'plddt' ? 'low-pLDDT' : 'high-B'} residues`,
              }))
            }}
            className="flex h-7 items-center justify-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/20 disabled:opacity-40"
          >
            <Crosshair className="h-3 w-3" />
            {t({ zh: `选中 (${profile.flaggedCount})`, en: `Select (${profile.flaggedCount})` })}
          </button>

          {hiddenExprs.length > 0 && isCurrentFlaggedHidden ? (
            <button
              type="button"
              onClick={restoreAllHidden}
              className="flex h-7 items-center justify-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              <Eye className="h-3 w-3" />
              {t({ zh: '恢复显示全部', en: 'Restore hidden' })}
            </button>
          ) : (
            <button
              type="button"
              disabled={profile.flaggedCount === 0}
              onClick={() => hideExprInReps(
                profile.flaggedExpr,
                mode === 'plddt' ? `pLDDT < ${threshold.toFixed(0)}` : `B > ${threshold.toFixed(1)}`,
              )}
              className="flex h-7 items-center justify-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 text-[10px] font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
            >
              <EyeOff className="h-3 w-3" />
              {mode === 'plddt'
                ? t({ zh: '隐藏无序区', en: 'Hide disordered' })
                : t({ zh: '隐藏高柔性区', en: 'Hide flexible' })}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              applyColor('bfactor')
              toast.success(tt({ zh: '3D 视口已切换为 B-factor / pLDDT 着色', en: '3D viewport colored by B-factor / pLDDT' }))
            }}
            className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-border bg-background px-1.5 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
          >
            <Palette className="h-3 w-3" />
            {t({ zh: '3D 着色', en: 'Color 3D' })}
          </button>
          <button
            type="button"
            onClick={() => {
              const hasPutty = entry.reps.some(r => r.type === 'putty' && r.visible)
              if (!hasPutty) {
                addRep(activeId, { type: 'putty', selection: 'polymer' })
              }
              applyColor('bfactor')
              toast.success(tt({ zh: '已启用 Putty B-factor 柔性管径视图', en: 'Enabled Putty B-factor tube view' }))
            }}
            className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-border bg-background px-1.5 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
            title={t({ zh: '以 Putty 管径粗细映射 B-factor / pLDDT 柔性', en: 'Map flexibility to Putty tube radius' })}
          >
            <Sparkles className="h-3 w-3" />
            Putty
          </button>
          {hiddenExprs.length > 0 && !isCurrentFlaggedHidden && (
            <button
              type="button"
              onClick={restoreAllHidden}
              className="flex h-6 items-center justify-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[9.5px] font-medium text-emerald-700 dark:text-emerald-300"
              title={t({ zh: '恢复全部已隐藏区段', en: 'Restore all hidden regions' })}
            >
              <Eye className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              const exp = exportBfactorCsv(profile)
              toast.success(tt({
                zh: `已导出 ${exp.rows} 个残基数据：${exp.filename}`,
                en: `Exported ${exp.rows} residues: ${exp.filename}`,
              }))
            }}
            className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
            title={t({ zh: '导出残基级 B-factor / pLDDT CSV 表', en: 'Export residue-level B-factor / pLDDT CSV' })}
          >
            <Download className="h-3 w-3" />
            CSV
          </button>
        </div>

        {/* 连续无序 / 高柔性区段清单 */}
        {profile.segments.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[9.5px] font-medium text-muted-foreground">
              <span className="flex items-center gap-1">
                <Activity className="h-3 w-3 text-amber-500" />
                {mode === 'plddt'
                  ? t({ zh: `连续低置信/无序区 (${profile.segments.length})`, en: `Disordered segments (${profile.segments.length})` })
                  : t({ zh: `连续高柔性区段 (${profile.segments.length})`, en: `High-flexibility segments (${profile.segments.length})` })}
              </span>
            </div>
            <div className="max-h-32 space-y-1 overflow-y-auto pr-0.5">
              {profile.segments.slice(0, 12).map(seg => {
                const segHidden = hiddenExprs.includes(seg.selectExpr)
                return (
                  <div
                    key={seg.selectExpr}
                    className="flex items-center justify-between gap-1 rounded border border-border/60 bg-background/80 px-2 py-1 text-[9.5px]"
                  >
                    <button
                      type="button"
                      onClick={() => focusResidues(seg.resIndices)}
                      className="flex flex-1 items-center justify-between gap-1 text-left hover:text-primary"
                    >
                      <span className="font-mono font-semibold text-foreground">
                        {seg.chainId}:{seg.startSeq}{seg.endSeq !== seg.startSeq ? `-${seg.endSeq}` : ''}
                      </span>
                      <span className="font-mono text-[9px] text-muted-foreground">
                        {seg.count} res · μ={seg.meanValue.toFixed(1)}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (segHidden) {
                          const nextSet = new Set(hiddenExprs.filter(x => x !== seg.selectExpr))
                          for (const r of entry.reps) {
                            if (!r.excludeSelections?.length) continue
                            const nextEx = r.excludeSelections.filter(e => e !== seg.selectExpr)
                            updateRep(activeId, r.id, { excludeSelections: nextEx.length ? nextEx : undefined })
                          }
                          setHiddenExprs(Array.from(nextSet))
                        } else {
                          hideExprInReps(seg.selectExpr, `${seg.chainId}:${seg.startSeq}-${seg.endSeq}`)
                        }
                      }}
                      className={cn(
                        'rounded p-0.5 transition',
                        segHidden
                          ? 'text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400'
                          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                      title={segHidden
                        ? t({ zh: '恢复显示该区段', en: 'Restore segment' })
                        : t({ zh: '隐藏该区段', en: 'Hide segment' })}
                    >
                      {segHidden ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

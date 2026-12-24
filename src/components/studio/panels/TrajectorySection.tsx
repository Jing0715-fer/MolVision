'use client'

// MolVision v6.5-A 3DVA / 构象系综时间序列工作台面板
// 支持逐帧 Cα RMSD / Rg、自动门控残基对距离、跨链界面接触数曲线与 3D 视口双向联动（点击/拖动曲线实时切帧）
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Download,
  LayoutGrid,
  Pin,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { dataRegistry, useMolStore } from '@/lib/molecular/store'
import { useEnsembleStore } from '@/lib/molecular/ensemble-store'
import {
  buildTrajectoryCsv,
  buildTrajectorySvg,
  useTrajectoryStore,
  type TrajectoryChartMode,
} from '@/lib/molecular/trajectory-analysis'
import { svgToDataUrl, useFigureGridStore } from '@/lib/molecular/figure-grid'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

const CURVE_PALETTE = ['#10b981', '#6366f1', '#f43f5e', '#f59e0b', '#0ea5e9']

export function TrajectorySection() {
  const { t } = useI18n()
  const structures = useMolStore((s) => s.structures)
  const activeId = useMolStore((s) => s.activeId)
  const ensFrame = useEnsembleStore((s) => s.frame)
  const ensSid = useEnsembleStore((s) => s.structureId)

  const report = useTrajectoryStore((s) => s.report)
  const chartMode = useTrajectoryStore((s) => s.chartMode)
  const activeMonitorId = useTrajectoryStore((s) => s.activeMonitorId)
  const contactThresholdA = useTrajectoryStore((s) => s.contactThresholdA)
  const analyze = useTrajectoryStore((s) => s.analyze)
  const setChartMode = useTrajectoryStore((s) => s.setChartMode)
  const setActiveMonitorId = useTrajectoryStore((s) => s.setActiveMonitorId)
  const setContactThreshold = useTrajectoryStore((s) => s.setContactThreshold)
  const addDistanceMonitor = useTrajectoryStore((s) => s.addDistanceMonitor)
  const removeDistanceMonitor = useTrajectoryStore((s) => s.removeDistanceMonitor)
  const jumpToFrame = useTrajectoryStore((s) => s.jumpToFrame)
  const pinFrame = useTrajectoryStore((s) => s.pinFrame)

  const [open, setOpen] = useState(false)
  const [resA, setResA] = useState('')
  const [resB, setResB] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const scrubbingRef = useRef(false)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const ensembleStructure = useMemo(() => {
    const candidates = [
      ensSid ? structures.find((s) => s.id === ensSid) : undefined,
      activeId ? structures.find((s) => s.id === activeId) : undefined,
      ...structures,
    ]
    for (const s of candidates) {
      if (!s) continue
      const d = dataRegistry.get(s.id)
      if (d?.ensemble && d.ensemble.frames.length >= 2) return s
    }
    return null
  }, [structures, activeId, ensSid])

  // 当检测到新的多构象结构且面板打开或尚未分析时自动刷新
  useEffect(() => {
    if (!ensembleStructure) return
    if (!report || report.structureId !== ensembleStructure.id) {
      analyze(ensembleStructure.id)
    }
  }, [ensembleStructure, report, analyze])

  const allMonitors = useMemo(
    () => (report ? [...report.customMonitors, ...report.autoMonitors] : []),
    [report],
  )

  const currentFrame =
    report && ensSid === report.structureId
      ? Math.max(0, Math.min(ensFrame, report.frameCount - 1))
      : 0

  const handleRun = () => {
    const rep = analyze(ensembleStructure?.id)
    if (!rep) {
      setMsg(
        t({
          zh: '请先加载多构象 PDB/mmCIF（如 3DVA / NMR）或运行 morph 生成轨迹',
          en: 'Load a multi-model PDB/mmCIF (3DVA / NMR) or run morph first',
        }),
      )
      return
    }
    setOpen(true)
    setMsg(
      t({
        zh: `已分析 ${rep.frameCount} 帧（${rep.computedMs} ms）：峰值 RMSD ${rep.maxRmsd.toFixed(2)} Å`,
        en: `Analyzed ${rep.frameCount} frames (${rep.computedMs} ms): Peak RMSD ${rep.maxRmsd.toFixed(2)} Å`,
      }),
    )
  }

  const handleAddMonitor = () => {
    if (!resA.trim() || !resB.trim()) return
    const res = addDistanceMonitor(resA, resB)
    if (!res.ok) {
      setMsg(res.error ?? t({ zh: '添加监控失败', en: 'Failed to add monitor' }))
      return
    }
    setResA('')
    setResB('')
    setMsg(t({ zh: '已添加自定义距离监控', en: 'Custom distance monitor added' }))
  }

  // 曲线绘图参数（响应式 320×132 viewBox）
  const W = 320
  const H = 132
  const padL = 32
  const padR = 10
  const padT = 12
  const padB = 20
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const chartData = useMemo(() => {
    if (!report) return null
    const curves: Array<{ id: string; label: string; color: string; values: number[]; dashed?: boolean }> = []
    if (chartMode === 'rmsd') {
      curves.push({ id: 'rmsd', label: 'RMSD', color: '#0ea5e9', values: report.rmsdSeries })
      curves.push({ id: 'rg', label: 'Rg', color: '#f59e0b', values: report.rgSeries, dashed: true })
    } else if (chartMode === 'distance') {
      allMonitors.slice(0, 5).forEach((m, i) => {
        curves.push({
          id: m.id,
          label: m.label,
          color: CURVE_PALETTE[i % CURVE_PALETTE.length],
          values: m.values,
        })
      })
    } else {
      curves.push({ id: 'contacts', label: 'Contacts', color: '#8b5cf6', values: report.contactSeries })
    }

    let yMin = Infinity
    let yMax = -Infinity
    for (const c of curves) {
      for (const v of c.values) {
        if (v < yMin) yMin = v
        if (v > yMax) yMax = v
      }
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
      yMin = 0
      yMax = 1
    }
    if (Math.abs(yMax - yMin) < 1e-6) {
      yMin = Math.max(0, yMin - 1)
      yMax = yMax + 1
    }
    return { curves, yMin, yMax }
  }, [report, chartMode, allMonitors])

  const seekFromPointer = (clientX: number) => {
    if (!report || !svgRef.current) return
    const rect = svgRef.current.getBoundingClientRect()
    if (rect.width <= 0) return
    const relX = ((clientX - rect.left) / rect.width) * W
    const frac = Math.max(0, Math.min(1, (relX - padL) / plotW))
    const targetFrame = Math.round(frac * (report.frameCount - 1))
    jumpToFrame(targetFrame)
  }

  const handleExportSvg = () => {
    if (!report) return
    const isDark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
    const svg = buildTrajectorySvg(report, {
      mode: chartMode,
      theme: isDark ? 'dark' : 'light',
      activeFrame: currentFrame,
    })
    downloadTextFile(`${report.structureName}-trajectory-${chartMode}.svg`, svg, 'image/svg+xml;charset=utf-8')
    setMsg(t({ zh: '已导出时间序列 SVG 矢量图', en: 'Exported trajectory SVG chart' }))
  }

  const handleExportCsv = () => {
    if (!report) return
    const csv = buildTrajectoryCsv(report)
    downloadTextFile(`${report.structureName}-trajectory.csv`, csv, 'text/csv;charset=utf-8')
    setMsg(t({ zh: '已导出逐帧 CSV 数据表', en: 'Exported per-frame CSV table' }))
  }

  const modes: Array<{ id: TrajectoryChartMode; zh: string; en: string }> = [
    { id: 'rmsd', zh: 'RMSD / Rg', en: 'RMSD / Rg' },
    { id: 'distance', zh: '门控距离', en: 'Gate Dist' },
    { id: 'contacts', zh: '跨链接触', en: 'Contacts' },
  ]

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
          )}
          <Activity className="h-3.5 w-3.5 text-emerald-500" />
          <span>{t({ zh: '3DVA 构象时间序列', en: '3DVA Trajectory' })}</span>
          {report && (
            <span className="rounded bg-emerald-500/15 px-1 py-0.5 font-mono text-[9px] text-emerald-700 dark:text-emerald-300">
              {report.frameCount}F
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={handleRun}
          title={t({ zh: '重新计算构象时间序列', en: 'Recompute trajectory analytics' })}
          className="flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
        >
          <RefreshCw className="h-2.5 w-2.5" />
          <span>{t({ zh: '分析', en: 'Analyze' })}</span>
        </button>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2.5">
          {!report ? (
            <div className="rounded-md border border-dashed border-border/70 bg-muted/30 p-2.5 text-[10.5px] leading-relaxed text-muted-foreground">
              {t({
                zh: '当前未检测到多构象轨迹。请加载含多个 MODEL 的 Cryo-EM 3DVA / NMR / MD 文件，或在命令行执行 morph 生成双态/多态插值轨迹。',
                en: 'No multi-frame ensemble detected. Load a multi-MODEL 3DVA/NMR/MD file or run morph between loaded states.',
              })}
            </div>
          ) : (
            <>
              {/* 顶部摘要指标 */}
              <div className="grid grid-cols-3 gap-1.5 text-center">
                <div className="rounded border border-border/60 bg-background/60 px-1.5 py-1">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '峰值 RMSD', en: 'Peak RMSD' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                    {report.maxRmsd.toFixed(2)} Å
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-background/60 px-1.5 py-1">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: 'ΔRg 振幅', en: 'ΔRg Span' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                    {report.rgDelta.toFixed(2)} Å
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-background/60 px-1.5 py-1">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '当前帧', en: 'Frame' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-foreground">
                    {currentFrame + 1}/{report.frameCount}
                  </div>
                </div>
              </div>

              {/* 曲线视图切换 */}
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-0.5 rounded bg-muted/60 p-0.5">
                  {modes.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setChartMode(m.id)}
                      className={cn(
                        'rounded px-1.5 py-0.5 text-[9.5px] font-medium transition',
                        chartMode === m.id
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {t({ zh: m.zh, en: m.en })}
                    </button>
                  ))}
                </div>
                {chartMode === 'contacts' && (
                  <button
                    type="button"
                    onClick={() => setContactThreshold(contactThresholdA === 8.0 ? 4.5 : 8.0)}
                    className="rounded border border-border/70 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground hover:text-foreground"
                    title={t({ zh: '切换接触距离阈值', en: 'Toggle contact cutoff' })}
                  >
                    ≤ {contactThresholdA.toFixed(1)} Å
                  </button>
                )}
              </div>

              {/* 交互式 SVG 曲线画布：点击/拖动实时切换 3D 构象 */}
              {chartData && (
                <div className="rounded-md border border-border/60 bg-background/70 p-1.5">
                  <svg
                    ref={svgRef}
                    viewBox={`0 0 ${W} ${H}`}
                    className="h-32 w-full cursor-ew-resize select-none touch-none"
                    onPointerDown={(e) => {
                      scrubbingRef.current = true
                      e.currentTarget.setPointerCapture(e.pointerId)
                      seekFromPointer(e.clientX)
                    }}
                    onPointerMove={(e) => {
                      if (!scrubbingRef.current) return
                      seekFromPointer(e.clientX)
                    }}
                    onPointerUp={(e) => {
                      scrubbingRef.current = false
                      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                        e.currentTarget.releasePointerCapture(e.pointerId)
                      }
                    }}
                  >
                    {[0, 0.5, 1].map((frac) => {
                      const y = padT + frac * plotH
                      const v = chartData.yMax - frac * (chartData.yMax - chartData.yMin)
                      return (
                        <g key={frac}>
                          <line
                            x1={padL}
                            y1={y}
                            x2={W - padR}
                            y2={y}
                            className="stroke-border/60"
                            strokeWidth={0.8}
                          />
                          <text
                            x={padL - 4}
                            y={y + 3}
                            textAnchor="end"
                            className="fill-muted-foreground font-mono text-[8.5px]"
                          >
                            {v.toFixed(chartMode === 'contacts' ? 0 : 1)}
                          </text>
                        </g>
                      )
                    })}

                    {/* 曲线 */}
                    {chartData.curves.map((c) => {
                      const pts = c.values
                        .map((v, f) => {
                          const x =
                            report.frameCount <= 1
                              ? padL
                              : padL + (f / (report.frameCount - 1)) * plotW
                          const y =
                            padT +
                            plotH -
                            ((v - chartData.yMin) / (chartData.yMax - chartData.yMin)) * plotH
                          return `${x.toFixed(1)},${y.toFixed(1)}`
                        })
                        .join(' ')
                      const isPrimary = !activeMonitorId || activeMonitorId === c.id || chartMode !== 'distance'
                      return (
                        <polyline
                          key={c.id}
                          fill="none"
                          stroke={c.color}
                          strokeWidth={isPrimary ? 2 : 1.2}
                          strokeOpacity={isPrimary ? 1 : 0.45}
                          strokeDasharray={c.dashed ? '4 2.5' : undefined}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          points={pts}
                        />
                      )
                    })}

                    {/* 实时同步播放指针 */}
                    {(() => {
                      const cx =
                        report.frameCount <= 1
                          ? padL
                          : padL + (currentFrame / (report.frameCount - 1)) * plotW
                      return (
                        <line
                          x1={cx}
                          y1={padT}
                          x2={cx}
                          y2={padT + plotH}
                          stroke="#ef4444"
                          strokeWidth={1.3}
                          strokeDasharray="2.5 2"
                        />
                      )
                    })()}

                    <text x={padL} y={H - 5} className="fill-muted-foreground font-mono text-[8.5px]">
                      F1
                    </text>
                    <text
                      x={padL + plotW / 2}
                      y={H - 5}
                      textAnchor="middle"
                      className="fill-muted-foreground text-[8.5px]"
                    >
                      {t({ zh: '拖动曲线切换 3D 构象', en: 'Drag curve to scrub 3D frame' })}
                    </text>
                    <text x={W - padR} y={H - 5} textAnchor="end" className="fill-muted-foreground font-mono text-[8.5px]">
                      F{report.frameCount}
                    </text>
                  </svg>

                  {/* 当帧瞬时读数 */}
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1 border-t border-border/40 pt-1 font-mono text-[9.5px] text-muted-foreground">
                    <span>
                      F{currentFrame + 1}: RMSD {report.rmsdSeries[currentFrame].toFixed(2)} Å · Rg{' '}
                      {report.rgSeries[currentFrame].toFixed(2)} Å
                    </span>
                    {report.hasInterChainContacts && (
                      <span>Nc {report.contactSeries[currentFrame]}</span>
                    )}
                  </div>
                </div>
              )}

              {/* 门控距离监控（自动 Top-3 + 自定义） */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10px] font-medium text-muted-foreground">
                  <span>{t({ zh: '门控/距离监控（点击跳转最大张开帧）', en: 'Gate / Distance Monitors' })}</span>
                  <span className="font-mono text-[9px]">{allMonitors.length}</span>
                </div>

                {allMonitors.length > 0 && (
                  <div className="space-y-1">
                    {allMonitors.map((m, idx) => {
                      const color = CURVE_PALETTE[idx % CURVE_PALETTE.length]
                      const selected = activeMonitorId === m.id
                      const customIdx = m.auto ? -1 : report.customMonitors.findIndex((cm) => cm.id === m.id)
                      return (
                        <div
                          key={m.id}
                          className={cn(
                            'flex items-center justify-between gap-1.5 rounded border px-2 py-1 text-[10px] transition',
                            selected
                              ? 'border-emerald-500/45 bg-emerald-500/10'
                              : 'border-border/50 bg-background/50 hover:border-border',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setActiveMonitorId(m.id)
                              setChartMode('distance')
                              jumpToFrame(m.maxFrame)
                            }}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: color }}
                            />
                            <span className="truncate font-medium text-foreground/90">{m.label}</span>
                            {m.auto && (
                              <span className="rounded bg-muted px-1 text-[8.5px] text-muted-foreground">
                                Auto
                              </span>
                            )}
                          </button>
                          <span className="shrink-0 font-mono text-[9.5px] text-muted-foreground">
                            {m.values[currentFrame].toFixed(1)}Å (Δ{m.amplitude.toFixed(1)})
                          </span>
                          {!m.auto && customIdx >= 0 && (
                            <button
                              type="button"
                              onClick={() => removeDistanceMonitor(customIdx)}
                              aria-label={t({ zh: '移除监控', en: 'Remove monitor' })}
                              className="text-muted-foreground hover:text-rose-500"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 新增自定义残基对 */}
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={resA}
                    onChange={(e) => setResA(e.target.value)}
                    placeholder="A:142"
                    className="w-20 rounded border border-border/70 bg-background px-1.5 py-1 font-mono text-[10px] outline-none focus:border-emerald-500"
                  />
                  <span className="text-[10px] text-muted-foreground">–</span>
                  <input
                    type="text"
                    value={resB}
                    onChange={(e) => setResB(e.target.value)}
                    placeholder="B:85"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleAddMonitor()
                    }}
                    className="w-20 rounded border border-border/70 bg-background px-1.5 py-1 font-mono text-[10px] outline-none focus:border-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={handleAddMonitor}
                    className="flex flex-1 items-center justify-center gap-1 rounded border border-border/70 bg-muted/50 px-1.5 py-1 text-[10px] font-medium hover:bg-muted"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t({ zh: '监控', en: 'Track' })}</span>
                  </button>
                </div>
              </div>

              {/* 自动关键帧 + 一键 Review Pin */}
              <div className="space-y-1">
                <div className="text-[10px] font-medium text-muted-foreground">
                  {t({ zh: '自动关键帧（跳帧 / 写入 3D Review Pin）', en: 'Keyframes (Jump / Pin to 3D Review)' })}
                </div>
                <div className="space-y-1">
                  {report.keyframes.map((kf) => (
                    <div
                      key={kf.id}
                      className="flex items-center justify-between gap-1.5 rounded border border-border/50 bg-background/50 px-2 py-1 text-[10px]"
                    >
                      <button
                        type="button"
                        onClick={() => jumpToFrame(kf.frame)}
                        className="min-w-0 flex-1 truncate text-left hover:text-emerald-600 dark:hover:text-emerald-400"
                        title={kf.summary}
                      >
                        <span className="font-semibold">{t({ zh: kf.labelZh, en: kf.labelEn })}</span>
                        <span className="ml-1.5 font-mono text-[9.5px] text-muted-foreground">
                          F{kf.frame + 1}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (pinFrame(kf.frame, `${kf.labelEn} (${kf.summary})`)) {
                            setMsg(
                              t({
                                zh: `已将 Frame ${kf.frame + 1} 写入 3D 评审批注`,
                                en: `Pinned Frame ${kf.frame + 1} to 3D Review`,
                              }),
                            )
                          }
                        }}
                        className="flex items-center gap-0.5 rounded border border-border/60 px-1.5 py-0.5 text-[9.5px] text-muted-foreground hover:border-emerald-500/50 hover:text-emerald-600 dark:hover:text-emerald-400"
                      >
                        <Pin className="h-2.5 w-2.5" />
                        <span>Pin</span>
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              {/* 导出与推入组图器按钮 */}
              <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={handleExportSvg}
                  className="flex items-center justify-center gap-1 rounded border border-border/70 bg-background/70 px-1.5 py-1 text-[10px] font-medium hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-400"
                >
                  <Download className="h-3 w-3" />
                  <span>SVG</span>
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="flex items-center justify-center gap-1 rounded border border-border/70 bg-background/70 px-1.5 py-1 text-[10px] font-medium hover:border-emerald-500/40 hover:text-emerald-600 dark:hover:text-emerald-400"
                >
                  <Download className="h-3 w-3" />
                  <span>CSV</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const figTheme = useFigureGridStore.getState().theme
                    const svg = buildTrajectorySvg(report, { mode: chartMode, theme: figTheme, activeFrame: currentFrame })
                    const pushed = useFigureGridStore.getState().pushDataUrlToNextSlot({
                      kind: 'chart',
                      sourceKind: 'traj',
                      title: `3DVA ${chartMode.toUpperCase()} (${report.frameCount}F)`,
                      subtitle: `Peak RMSD ${report.maxRmsd.toFixed(2)} Å`,
                      dataUrl: svgToDataUrl(svg),
                    })
                    setMsg(
                      t({
                        zh: `已将 3DVA 曲线推入组图器面板 ${pushed.slotId ?? ''}`,
                        en: `Sent 3DVA chart to Figure Composer Panel ${pushed.slotId ?? ''}`,
                      }),
                    )
                  }}
                  className="flex items-center justify-center gap-1 rounded border border-violet-500/40 bg-violet-500/10 px-1.5 py-1 text-[10px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                >
                  <LayoutGrid className="h-3 w-3" />
                  <span>{t({ zh: '入组图', en: 'To Fig' })}</span>
                </button>
              </div>
            </>
          )}

          {msg && <div className="text-[10px] text-emerald-600 dark:text-emerald-400">{msg}</div>}
        </div>
      )}
    </div>
  )
}

'use client'

// 全模型空间碰撞（Clashscore）、主链断链与顺式肽键 3D 诊断面板
// 与 RamaSection（Ramachandran φ/ψ）及 Map-to-Model RSCC 联动交叉定位高危残基
import { useEffect, useMemo } from 'react'
import { AlertTriangle, Crosshair, Download, Eye, EyeOff, LayoutGrid, Scissors, ShieldAlert } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { useMapStore } from '@/lib/molecular/map-store'
import { setMapZoneFromIndices } from '@/lib/molecular/map-load'
import { computeClashReport, exportClashCsv } from '@/lib/molecular/clash'
import { useClashStore } from '@/lib/molecular/clash-store'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { downloadSvg } from '@/lib/molecular/svg-export'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'
import { SectionTitle } from '../LeftPanel'

const CUTOFF_PRESETS = [
  { v: 0.4, label: '0.4Å' },
  { v: 0.5, label: '0.5Å' },
  { v: 0.6, label: '0.6Å' },
]

export function ClashValidationSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const setSelection = useMolStore(s => s.setSelection)
  const appendLog = useMolStore(s => s.appendLog)
  const mapInfo = useMapStore(s => s.info)
  const fitReport = useMapStore(s => s.fitReport)

  const report = useClashStore(s => s.report)
  const visible3D = useClashStore(s => s.visible3D)
  const cutoff = useClashStore(s => s.cutoff)
  const setReport = useClashStore(s => s.setReport)
  const setVisible3D = useClashStore(s => s.setVisible3D)
  const setCutoff = useClashStore(s => s.setCutoff)
  const clear = useClashStore(s => s.clear)

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  const activeReport = report && report.structureId === activeId ? report : null

  // 切换结构或关闭 3D 显示时同步清理/更新引擎碰撞层
  useEffect(() => {
    if (!activeReport || !visible3D) {
      engineRef.current?.setClashOverlay(null)
    } else {
      engineRef.current?.setClashOverlay(activeReport.clashes)
    }
  }, [activeReport, visible3D])

  // 与 Cryo-EM Map-to-Model RSCC 交叉诊断：找出同时存在空间碰撞且 RSCC < 0.6 的双重高危残基
  const dualIssueResidues = useMemo(() => {
    if (!activeReport || !fitReport || fitReport.structureId !== activeId) return []
    return fitReport.residues
      .filter(r => !r.outOfMap && Number.isFinite(r.rscc) && r.rscc < 0.6 && activeReport.clashingResidues[r.resIdx] !== undefined)
      .sort((a, b) => a.rscc - b.rscc)
  }, [activeReport, fitReport, activeId])

  if (!data || !activeId) return null

  const runScan = (nextCutoff = cutoff) => {
    const res = computeClashReport(data, { overlapCutoff: nextCutoff })
    setReport(res, true)
    engineRef.current?.setClashOverlay(res.clashes)
    const msg = tt({
      zh: `几何质检完成（${res.ms}ms）：Clashscore ${res.clashscore.toFixed(1)} · 碰撞 ${res.clashes.length} 对（严重 ${res.severeCount}）· 断链 ${res.chainBreaks.length} · 顺式非Pro ${res.cisNonProCount}`,
      en: `Geometry audit (${res.ms}ms): Clashscore ${res.clashscore.toFixed(1)} · ${res.clashes.length} clashes (${res.severeCount} severe) · ${res.chainBreaks.length} breaks · ${res.cisNonProCount} cis-nonPro`,
    })
    appendLog('out', msg)
    toast.success(msg)
  }

  const focusResidues = (resIndices: number[], withZoneLabel?: string) => {
    const idxs: number[] = []
    for (const ri of resIndices) {
      const r = data.residues[ri]
      if (!r) continue
      for (let ai = r.start; ai < r.end; ai++) idxs.push(ai)
    }
    if (!idxs.length) return
    setSelection(activeId, idxs)
    if (withZoneLabel && mapInfo) {
      const z = setMapZoneFromIndices(activeId, idxs, 3.5, withZoneLabel)
      if (z.ok) {
        toast.success(tt({
          zh: `已聚焦并裁剪 ${withZoneLabel} 周围 ${z.radius.toFixed(1)} Å 密度`,
          en: `Focused & carved ${z.radius.toFixed(1)} Å density around ${withZoneLabel}`,
        }))
      }
    }
    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }], { buffer: 6 })
  }

  return (
    <div className="pt-1">
      <SectionTitle>{t({ zh: '空间碰撞与几何质检 (Clashscore)', en: 'Steric clashes & geometry (Clashscore)' })}</SectionTitle>
      <div className="space-y-2 px-3">
        {/* 重叠阈值选择 + 运行质检 */}
        <div className="flex items-center justify-between gap-1.5">
          <span className="text-[10px] text-muted-foreground">
            {t({ zh: '重叠阈值', en: 'Overlap cutoff' })}
          </span>
          <div className="flex items-center gap-1">
            {CUTOFF_PRESETS.map(p => (
              <button
                key={p.v}
                type="button"
                onClick={() => {
                  setCutoff(p.v)
                  if (activeReport) runScan(p.v)
                }}
                className={cn(
                  'rounded border px-1.5 py-0.5 font-mono text-[9.5px] transition',
                  Math.abs(cutoff - p.v) < 0.01
                    ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                    : 'border-border bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground',
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => runScan(cutoff)}
            className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10.5px] font-medium text-primary transition hover:bg-primary/20"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            {activeReport
              ? t({ zh: '重新扫描碰撞与几何', en: 'Re-scan clashes & geometry' })
              : t({ zh: '扫描空间碰撞 (Clashscore)', en: 'Scan steric clashes (Clashscore)' })}
          </button>
          {activeReport && (
            <>
              <button
                type="button"
                onClick={() => setVisible3D(!visible3D)}
                className={cn(
                  'flex h-7 items-center justify-center rounded-md border px-2 text-[10px] transition',
                  visible3D
                    ? 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
                title={t({ zh: visible3D ? '隐藏 3D 碰撞标示' : '显示 3D 碰撞标示', en: visible3D ? 'Hide 3D clash markers' : 'Show 3D clash markers' })}
              >
                {visible3D ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!data) return
                  const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? undefined
                  const matchedFit = fitReport?.structureId === activeId ? fitReport : undefined
                  const fig = buildCompositeFigureSvg(data, {
                    title: `${data.name} — MolProbity & Structural Validation`,
                    viewportImage,
                    clashReport: activeReport,
                    mapFit: matchedFit,
                  })
                  downloadSvg(fig.svg, `${data.name}-4panel-validation`)
                  toast.success(tt({
                    zh: '已导出 4 面板 MolProbity 出版级矢量图（SVG）',
                    en: 'Exported 4-panel MolProbity publication SVG',
                  }))
                }}
                className="flex h-7 items-center justify-center rounded-md border border-border bg-background px-2 text-[10px] text-muted-foreground transition hover:border-primary/40 hover:text-primary"
                title={t({ zh: '导出 4 面板出版级矢量图（含 3D 视口、RSCC/互作、拉氏图 + Clashscore/断链/cis-nonPro 汇总）', en: 'Export 4-panel publication SVG (3D view, RSCC/interactions, Ramachandran + Clashscore/breaks/cis-nonPro)' })}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const exp = exportClashCsv(activeReport)
                  toast.success(tt({
                    zh: `已导出 ${exp.rows} 对空间碰撞表：${exp.filename}`,
                    en: `Exported ${exp.rows} steric clashes: ${exp.filename}`,
                  }))
                }}
                className="flex h-7 items-center justify-center rounded-md border border-border bg-background px-1.5 text-[10px] text-foreground transition hover:border-primary/50 hover:text-primary"
                title={t({ zh: '导出碰撞 CSV 报告', en: 'Export clashes CSV' })}
              >
                <Download className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  clear()
                  engineRef.current?.setClashOverlay(null)
                }}
                className="h-7 rounded-md px-1.5 text-[9.5px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {t({ zh: '清除', en: 'Clear' })}
              </button>
            </>
          )}
        </div>

        {activeReport && (
          <div className="space-y-2">
            {/* 4 格 MolProbity 核心指标 */}
            <div className="grid grid-cols-2 gap-1 text-center">
              <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                <div className="text-[9px] text-muted-foreground">Clashscore</div>
                <div className={cn(
                  'font-mono text-[11px] font-semibold tabular-nums',
                  activeReport.clashscore < 5
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : activeReport.clashscore < 15
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-rose-600 dark:text-rose-400',
                )}>
                  {activeReport.clashscore.toFixed(1)}
                </div>
              </div>
              <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                <div className="text-[9px] text-muted-foreground">{t({ zh: '严重 / 总碰撞', en: 'Severe / Total' })}</div>
                <div className={cn(
                  'font-mono text-[11px] font-semibold tabular-nums',
                  activeReport.severeCount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-foreground',
                )}>
                  {activeReport.severeCount} / {activeReport.clashes.length}
                </div>
              </div>
              <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                <div className="text-[9px] text-muted-foreground">{t({ zh: '主链断链', en: 'Chain breaks' })}</div>
                <div className={cn(
                  'font-mono text-[11px] font-semibold tabular-nums',
                  activeReport.chainBreaks.length > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400',
                )}>
                  {activeReport.chainBreaks.length}
                </div>
              </div>
              <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                <div className="text-[9px] text-muted-foreground">{t({ zh: '顺式非Pro', en: 'cis-nonPro' })}</div>
                <div className={cn(
                  'font-mono text-[11px] font-semibold tabular-nums',
                  activeReport.cisNonProCount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400',
                )}>
                  {activeReport.cisNonProCount}
                </div>
              </div>
            </div>

            {/* 与 Cryo-EM RSCC 交叉诊断高危提示 */}
            {dualIssueResidues.length > 0 && (
              <div className="flex items-center justify-between gap-1.5 rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-[10px] text-rose-700 dark:text-rose-300">
                <span className="flex items-center gap-1 font-medium">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  {t({
                    zh: `交叉高危：${dualIssueResidues.length} 个残基同时存在碰撞与低 RSCC`,
                    en: `Dual-issue: ${dualIssueResidues.length} residues have both clash & low RSCC`,
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => focusResidues(dualIssueResidues.map(r => r.resIdx))}
                  className="shrink-0 rounded bg-rose-600 px-1.5 py-0.5 text-[9px] font-semibold text-white hover:bg-rose-700"
                >
                  {t({ zh: '聚焦', en: 'Focus' })}
                </button>
              </div>
            )}

            {/* Top 碰撞原子对列表 */}
            {activeReport.clashes.length > 0 ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[9.5px] text-muted-foreground">
                  <span>{t({ zh: '严重碰撞原子对（点击聚焦）', en: 'Top steric clashes (click to focus)' })}</span>
                  <span className="font-mono">{t({ zh: '重叠 / 距离', en: 'Overlap / Dist' })}</span>
                </div>
                <div className="max-h-40 space-y-0.5 overflow-y-auto pr-0.5">
                  {activeReport.clashes.slice(0, 25).map((cl, idx) => (
                    <div
                      key={`${cl.atomA}-${cl.atomB}-${idx}`}
                      className="group flex items-center justify-between gap-1 rounded border border-transparent px-1.5 py-1 text-[9.5px] transition hover:border-border/80 hover:bg-background/80"
                    >
                      <button
                        type="button"
                        onClick={() => focusResidues([cl.resIdxA, cl.resIdxB])}
                        className="flex min-w-0 flex-1 items-center gap-1 text-left"
                        title={t({
                          zh: `点击选中并聚焦碰撞对：${cl.chainA}:${cl.resNameA}${cl.resSeqA} ${cl.atomNameA} ↔ ${cl.chainB}:${cl.resNameB}${cl.resSeqB} ${cl.atomNameB}（距离 ${cl.dist.toFixed(2)} Å，净重叠 ${cl.overlap.toFixed(2)} Å）`,
                          en: `Click to focus clash pair: ${cl.chainA}:${cl.resNameA}${cl.resSeqA} ${cl.atomNameA} ↔ ${cl.chainB}:${cl.resNameB}${cl.resSeqB} ${cl.atomNameB} (dist ${cl.dist.toFixed(2)} Å, overlap ${cl.overlap.toFixed(2)} Å)`,
                        })}
                      >
                        <span className={cn(
                          'h-2 w-2 shrink-0 rounded-full',
                          cl.severe ? 'bg-rose-500' : 'bg-amber-500',
                        )} />
                        <span className="truncate font-mono text-foreground">
                          {cl.chainA}:{cl.resNameA}{cl.resSeqA}.{cl.atomNameA} ↔ {cl.chainB}:{cl.resNameB}{cl.resSeqB}.{cl.atomNameB}
                        </span>
                      </button>
                      <div className="flex shrink-0 items-center gap-1 font-mono text-[9px] tabular-nums">
                        <span className={cl.severe ? 'font-semibold text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'}>
                          +{cl.overlap.toFixed(2)}Å
                        </span>
                        {mapInfo && (
                          <button
                            type="button"
                            onClick={() => focusResidues([cl.resIdxA, cl.resIdxB], `${cl.chainA}:${cl.resSeqA}-${cl.chainB}:${cl.resSeqB}`)}
                            className="rounded p-0.5 text-muted-foreground opacity-60 transition hover:bg-primary/15 hover:text-primary group-hover:opacity-100"
                            title={t({ zh: '聚焦并裁剪该碰撞对周围密度', en: 'Focus & carve local density around clash' })}
                          >
                            <Scissors className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                {t({ zh: `在 ≥${activeReport.overlapCutoff.toFixed(1)} Å 阈值下未检出严重空间碰撞，立体化学质量良好。`, en: `No serious steric clashes found at ≥${activeReport.overlapCutoff.toFixed(1)} Å cutoff.` })}
              </p>
            )}

            {/* 主链断链 / 顺式非Pro 快捷定位 */}
            {(activeReport.chainBreaks.length > 0 || activeReport.cisNonProCount > 0) && (
              <div className="space-y-1 rounded border border-border/70 bg-background/60 p-1.5">
                <div className="text-[9px] font-medium text-muted-foreground">
                  {t({ zh: '主链断链与顺式非Pro（点击定位）', en: 'Chain breaks & cis-nonPro (click to focus)' })}
                </div>
                <div className="max-h-24 space-y-0.5 overflow-y-auto">
                  {activeReport.chainBreaks.slice(0, 10).map((b, i) => (
                    <button
                      key={`brk-${i}`}
                      type="button"
                      onClick={() => focusResidues([b.resIdxA, b.resIdxB])}
                      className="flex w-full items-center justify-between rounded px-1 py-0.5 font-mono text-[9px] text-amber-700 transition hover:bg-muted dark:text-amber-300"
                    >
                      <span className="flex items-center gap-1">
                        <Crosshair className="h-2.5 w-2.5" />
                        {t({ zh: '断链', en: 'Break' })} {b.chainId}:{b.resSeqA}→{b.resSeqB}
                      </span>
                      <span>{b.dist.toFixed(1)}Å</span>
                    </button>
                  ))}
                  {activeReport.cisPeptides.filter(c => !c.isPro).slice(0, 10).map((c, i) => (
                    <button
                      key={`cis-${i}`}
                      type="button"
                      onClick={() => focusResidues([c.resIdxA, c.resIdxB])}
                      className="flex w-full items-center justify-between rounded px-1 py-0.5 font-mono text-[9px] text-rose-600 transition hover:bg-muted dark:text-rose-400"
                    >
                      <span className="flex items-center gap-1">
                        <Crosshair className="h-2.5 w-2.5" />
                        cis {c.chainId}:{c.resNameA}{c.resSeqA}-{c.resNameB}{c.resSeqB}
                      </span>
                      <span>ω={c.omega.toFixed(0)}°</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <p className="text-[9px] leading-relaxed text-muted-foreground/70">
          {t({ zh: '按 MolProbity Probe 规则排除 1–4 键连、金属配位与极性氢键容差，红/橙 3D 环标示碰撞点（命令 ', en: 'MolProbity Probe rules excluding 1–4 bonded pairs, metal coordination & polar H-bond allowance; red/orange 3D rings mark clashes (command ' })}
          <code className="rounded bg-muted px-1">clash</code>
          {t({ zh: ' / ', en: ' / ' })}
          <code className="rounded bg-muted px-1">validate</code>
          {t({ zh: '）。', en: ').' })}
        </p>
      </div>
    </div>
  )
}

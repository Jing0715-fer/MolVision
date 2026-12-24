'use client'

// MolVision v6.0-C 药化多配体同口袋 SAR 交互指纹对比矩阵面板（支持活性 CSV、Activity Cliff 差分、保守水置换与 3D 联动）
import { useState } from 'react'
import { ChevronDown, ChevronRight, Download, FlaskConical, Loader2, Pin, Play, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  buildSarCsv, computeSarCliffDiff, decodeIfpMask,
  IFP_COVALENT, IFP_HALOGEN, IFP_HBOND, IFP_SALT,
  useSarWorkbenchStore,
} from '@/lib/molecular/sar-workbench'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import { emitSarExportToHost } from '@/lib/molecular/bridge'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

function cellTone(mask: number): string {
  if (mask === 0) return 'bg-muted/20 text-muted-foreground/30'
  if (mask & IFP_COVALENT) return 'bg-fuchsia-500/20 text-fuchsia-700 dark:text-fuchsia-300 font-bold'
  if (mask & IFP_HALOGEN) return 'bg-violet-500/20 text-violet-700 dark:text-violet-300 font-semibold'
  if (mask & IFP_HBOND) return 'bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 font-semibold'
  if (mask & IFP_SALT) return 'bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold'
  return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
}

export function SarWorkbenchSection() {
  const { t } = useI18n()
  const report = useSarWorkbenchStore((s) => s.report)
  const computing = useSarWorkbenchStore((s) => s.computing)
  const activityCsv = useSarWorkbenchStore((s) => s.activityCsv)
  const refIndex = useSarWorkbenchStore((s) => s.refIndex)
  const cmpIndex = useSarWorkbenchStore((s) => s.cmpIndex)
  const setActivityCsv = useSarWorkbenchStore((s) => s.setActivityCsv)
  const setRefIndex = useSarWorkbenchStore((s) => s.setRefIndex)
  const setCmpIndex = useSarWorkbenchStore((s) => s.setCmpIndex)
  const run = useSarWorkbenchStore((s) => s.run)
  const focusCell = useSarWorkbenchStore((s) => s.focusCell)
  const pinDiffToReview = useSarWorkbenchStore((s) => s.pinDiffToReview)
  const clear = useSarWorkbenchStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [showCsvInput, setShowCsvInput] = useState(false)

  const handleRun = async () => {
    const res = await run()
    if (!res) {
      toast.info(t({
        zh: '未检测到可对比的配体（请先在 Docking 中载入多构象 SDF，或同屏加载含配体结构）',
        en: 'No comparable ligands found (load docking poses or ligand-bound structures first)',
      }))
      return
    }
    setOpen(true)
  }

  const cliff = report && report.ligands.length > 1 ? computeSarCliffDiff(report, refIndex, cmpIndex) : null

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <FlaskConical className="h-3.5 w-3.5 text-teal-500" />
          <span>{t({ zh: '多配体 SAR 对比工作台', en: 'Multi-Ligand SAR Workbench' })}</span>
          {report && (
            <span className="rounded bg-teal-500/15 px-1 py-0.5 font-mono text-[9px] text-teal-700 dark:text-teal-300">
              {report.ligands.length}×{report.residues.length}
            </span>
          )}
        </button>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={computing}
            onClick={() => void handleRun()}
            className="flex cursor-pointer items-center gap-1 rounded border border-teal-500/40 bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 transition hover:bg-teal-500/20 disabled:opacity-50 dark:text-teal-300"
          >
            {computing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            {t({ zh: '计算 SAR', en: 'Run SAR' })}
          </button>
          {report && (
            <button
              type="button"
              onClick={clear}
              aria-label={t({ zh: '清空 SAR 矩阵', en: 'Clear SAR matrix' })}
              className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {open && (
        <div className="mt-2 space-y-2 text-[10px]">
          {/* 活性 CSV 折叠录入区 */}
          <div className="rounded border border-border/60 bg-muted/20 p-1.5">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowCsvInput((v) => !v)}
                className="cursor-pointer text-[10px] font-medium text-muted-foreground hover:text-foreground"
              >
                {showCsvInput ? '▾ ' : '▸ '}{t({ zh: '粘贴活性表 CSV（Name,IC50_nM）', en: 'Paste activity CSV (Name,IC50_nM)' })}
              </button>
              {report && (
                <span className="font-mono text-[9px] text-muted-foreground">
                  {report.ms}ms · {report.inWorker ? 'Worker' : 'Main'}
                </span>
              )}
            </div>
            {showCsvInput && (
              <textarea
                rows={3}
                value={activityCsv}
                onChange={(e) => setActivityCsv(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder={'Pose_1,12.5\nPose_2,180'}
                className="mt-1.5 w-full rounded border border-border bg-background px-1.5 py-1 font-mono text-[9.5px] text-foreground outline-none focus:border-primary"
              />
            )}
          </div>

          {!report ? (
            <p className="text-muted-foreground">
              {t({
                zh: '点击「计算 SAR」批量提取多构象对接或同屏多配体的氢键(H)/卤键(X)/盐桥(S)/疏水(Φ)/共价(Cov)指纹与保守水置换。',
                en: 'Click Run SAR to compute H-bond (H), halogen (X), salt (S), hydrophobic (Φ), covalent (Cov) IFP and conserved water displacement.',
              })}
            </p>
          ) : (
            <>
              {/* Activity Cliff 对比与 3D 批注闭环 */}
              {report.ligands.length > 1 && (
                <div className="space-y-1.5 rounded border border-border/70 bg-card/60 p-2">
                  <div className="grid grid-cols-2 gap-1.5">
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[9px] text-muted-foreground">{t({ zh: '参比化合物 (Ref)', en: 'Reference' })}</span>
                      <select
                        value={refIndex}
                        onChange={(e) => setRefIndex(Number(e.target.value))}
                        className="rounded border border-border bg-background px-1 py-0.5 text-[10px]"
                      >
                        {report.ligands.map((l, idx) => (
                          <option key={l.id} value={idx}>{l.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-0.5">
                      <span className="text-[9px] text-muted-foreground">{t({ zh: '对比化合物 (Cmp)', en: 'Compare' })}</span>
                      <select
                        value={cmpIndex}
                        onChange={(e) => setCmpIndex(Number(e.target.value))}
                        className="rounded border border-border bg-background px-1 py-0.5 text-[10px]"
                      >
                        {report.ligands.map((l, idx) => (
                          <option key={l.id} value={idx}>{l.name}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {cliff && (
                    <div className="space-y-1 border-t border-border/50 pt-1.5">
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[9.5px]">
                        {cliff.deltaPic50 !== null && (
                          <span className={cn('rounded px-1 py-0.5', cliff.deltaPic50 >= 0 ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/15 text-rose-700 dark:text-rose-300')}>
                            ΔpIC50 {cliff.deltaPic50 >= 0 ? '+' : ''}{cliff.deltaPic50}
                          </span>
                        )}
                        <span className="text-emerald-600 dark:text-emerald-400">+{cliff.gained.length} {t({ zh: '新增', en: 'gained' })}</span>
                        <span className="text-rose-600 dark:text-rose-400">-{cliff.lost.length} {t({ zh: '丢失', en: 'lost' })}</span>
                        {cliff.newlyDisplacedWaters.length > 0 && (
                          <span className="text-sky-600 dark:text-sky-400">💧{cliff.newlyDisplacedWaters.join(',')}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const ok = pinDiffToReview()
                            if (ok) toast.success(t({ zh: '已将 SAR Cliff 差分写入 3D 评审批注并同步宿主', en: 'Pinned SAR Cliff to 3D Review & emitted to host' }))
                          }}
                          className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-1 text-[9.5px] font-medium text-primary hover:bg-primary/20"
                        >
                          <Pin className="h-3 w-3" />
                          {t({ zh: 'Pin 到 3D 评审', en: 'Pin SAR Cliff' })}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const csv = buildSarCsv(report)
                            downloadTextFile(`molvision-sar-${report.receptorName.replace(/\.[^.]+$/, '')}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8')
                            emitSarExportToHost({ receptor: report.receptorName, csv, ligandCount: report.ligands.length })
                          }}
                          className="flex cursor-pointer items-center gap-1 rounded border border-border bg-muted/40 px-2 py-1 text-[9.5px] text-foreground/85 hover:bg-muted"
                        >
                          <Download className="h-3 w-3" />
                          CSV
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* IFP 交互指纹热图矩阵 */}
              <div className="mol-scroll max-h-56 overflow-auto rounded border border-border/60">
                <table className="w-full border-collapse font-mono text-[9px]">
                  <thead className="sticky top-0 z-10 bg-muted/95 text-muted-foreground backdrop-blur-xs">
                    <tr>
                      <th className="sticky left-0 z-20 bg-muted/95 px-1.5 py-1 text-left font-medium">{t({ zh: '配体', en: 'Ligand' })}</th>
                      <th className="px-1 py-1 text-right font-medium">pIC50</th>
                      {report.residues.map((r) => (
                        <th key={r.resIdx} className="px-1 py-1 text-center font-medium whitespace-nowrap" title={r.label}>
                          {r.resName}{r.resSeq}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.ligands.map((lig, li) => (
                      <tr key={lig.id} className={cn('border-t border-border/40', li === refIndex && 'bg-primary/[0.04]')}>
                        <td className="sticky left-0 z-10 max-w-[84px] truncate bg-card/95 px-1.5 py-1 font-medium text-foreground" title={lig.name}>
                          {lig.name}
                        </td>
                        <td className="px-1 py-1 text-right tabular-nums text-muted-foreground">
                          {lig.pIC50 !== null ? lig.pIC50.toFixed(1) : lig.affinityKcal !== null ? lig.affinityKcal.toFixed(1) : '—'}
                        </td>
                        {report.residues.map((res, ci) => {
                          const mask = report.masks[li * report.residues.length + ci]
                          const tags = decodeIfpMask(mask)
                          const refMask = report.masks[refIndex * report.residues.length + ci]
                          const isGained = li !== refIndex && (mask & ~refMask) !== 0
                          return (
                            <td key={res.resIdx} className="p-0.5 text-center">
                              <button
                                type="button"
                                onClick={() => focusCell(li, ci)}
                                title={`${lig.name} ↔ ${res.label}: ${tags.join('+') || '—'}`}
                                className={cn(
                                  'w-full min-w-[26px] cursor-pointer rounded px-0.5 py-0.5 transition hover:ring-1 hover:ring-primary',
                                  cellTone(mask),
                                  isGained && 'ring-1 ring-emerald-500/70',
                                )}
                              >
                                {tags.length ? tags.slice(0, 2).join('') : '·'}
                              </button>
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

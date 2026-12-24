'use client'

// 抗体 VH/VL 与 CDR-H1/H2/H3、CDR-L1/L2/L3 自动注释与抗原-抗体界面报告面板（AnalysisPanel 子区块）
import { useState } from 'react'
import { ChevronDown, ChevronRight, Shield, Crosshair, Sparkles, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, useMolStore } from '@/lib/molecular/store'
import { annotateAntibody, useAntibodyStore } from '@/lib/molecular/antibody'
import { runHeavyTask } from '@/lib/molecular/heavy-scheduler'
import { useI18n, tt } from '@/i18n'

export function AntibodySection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const setSelection = useMolStore(s => s.setSelection)
  const focusSelection = useMolStore(s => s.focusSelection)
  const appendLog = useMolStore(s => s.appendLog)

  const report = useAntibodyStore(s => s.report)
  const clearReport = useAntibodyStore(s => s.clear)
  const [open, setOpen] = useState(false)

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  if (!data) return null
  const activeReport = report && report.structureId === activeId ? report : null

  const runAnnotate = async () => {
    if (!activeId || !data) return
    const res = await runHeavyTask(() => annotateAntibody(activeId, data))
    if (!res.ok) {
      toast.info(res.error)
      return
    }
    const r = res.report
    const summary = r.chains.map(c => `${c.chainId}(${c.kind})`).join(', ')
    appendLog('out', tt({
      zh: `抗体 CDR 注释完成（${r.ms}ms）：检出 ${summary} · 抗原链 ${r.antigenChains.join(',') || '无'} · 互补位 ${r.paratopeResCount} / 表位 ${r.epitopeResCount} 残基（估算 ΔBSA ≈ ${r.estimatedInterfaceBsaA2} Å²）`,
      en: `Antibody CDR annotation (${r.ms}ms): ${summary} · Ag chains ${r.antigenChains.join(',') || 'none'} · Paratope ${r.paratopeResCount} / Epitope ${r.epitopeResCount} res (est. ΔBSA ≈ ${r.estimatedInterfaceBsaA2} Å²)`,
    }))
    toast.success(tt({
      zh: `已识别 ${r.chains.length} 条抗体可变区链（${summary}）`,
      en: `Annotated ${r.chains.length} antibody V-domain chain(s): ${summary}`,
    }))
  }

  const selectAtoms = (indices: number[]) => {
    if (!activeId || !indices.length) return
    setSelection(activeId, indices)
    focusSelection()
  }

  return (
    <div className="mx-2 mt-2 rounded-lg border border-border bg-card/60">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center justify-between px-2.5 py-2 text-left transition hover:bg-accent/50"
      >
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <Shield className="h-3.5 w-3.5 text-indigo-500" />
          {t({ zh: '抗体 CDR 自动注释与界面', en: 'Antibody CDR & Paratope' })}
        </span>
        {activeReport && (
          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-indigo-600 dark:text-indigo-400">
            {activeReport.chains.map(c => c.kind).join('+')}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 border-t border-border/70 px-2.5 py-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={runAnnotate}
              className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 text-[10.5px] font-medium text-indigo-700 transition hover:bg-indigo-500/20 dark:text-indigo-300"
            >
              <Sparkles className="h-3 w-3" />
              {activeReport
                ? t({ zh: '重新识别 VH/VL 与 CDR', en: 'Re-annotate VH/VL & CDRs' })
                : t({ zh: '识别 VH/VL 与 CDR-H/L 1–3', en: 'Detect VH/VL & CDR-H/L 1–3' })}
            </button>
            {activeReport && (
              <button
                type="button"
                onClick={clearReport}
                className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:text-destructive"
                title={t({ zh: '清除注释结果', en: 'Clear annotation' })}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>

          {activeReport && (
            <div className="space-y-2">
              {/* 抗原-抗体界面 3 联 KPI */}
              <div className="grid grid-cols-3 gap-1 text-center font-mono text-[9.5px]">
                <button
                  type="button"
                  onClick={() => selectAtoms(activeReport.paratopeAtomIndices)}
                  className="rounded border border-border/70 bg-background/80 py-1 transition hover:border-indigo-500/50"
                >
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '互补位', en: 'Paratope' })}</div>
                  <div className="font-semibold text-indigo-600 dark:text-indigo-400">{activeReport.paratopeResCount} res</div>
                </button>
                <button
                  type="button"
                  onClick={() => selectAtoms(activeReport.epitopeAtomIndices)}
                  className="rounded border border-border/70 bg-background/80 py-1 transition hover:border-indigo-500/50"
                >
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '表位', en: 'Epitope' })}</div>
                  <div className="font-semibold text-emerald-600 dark:text-emerald-400">{activeReport.epitopeResCount} res</div>
                </button>
                <div className="rounded border border-border/70 bg-background/80 py-1">
                  <div className="text-[8.5px] text-muted-foreground">~ΔBSA</div>
                  <div className="font-semibold text-foreground">{activeReport.estimatedInterfaceBsaA2} Å²</div>
                </div>
              </div>

              {/* 一键高亮全部 CDR */}
              <button
                type="button"
                onClick={() => selectAtoms(activeReport.chains.flatMap(c => c.allCdrAtomIndices))}
                className="flex h-6 w-full items-center justify-center gap-1 rounded border border-border bg-background text-[10px] font-medium text-foreground transition hover:border-indigo-500/50 hover:text-indigo-600 dark:hover:text-indigo-400"
              >
                <Crosshair className="h-3 w-3" />
                {t({ zh: '一键选中并聚焦全部 CDR 环', en: 'Select & focus all CDR loops' })}
              </button>

              {/* 各链 CDR 列表 */}
              {activeReport.chains.map(ch => (
                <div key={ch.chainId} className="space-y-1 rounded border border-border/70 bg-background/70 p-1.5">
                  <div className="flex items-center justify-between text-[10px] font-semibold">
                    <span className="font-mono text-foreground">
                      {t({ zh: `链 ${ch.chainId}`, en: `Chain ${ch.chainId}` })} · {ch.kind}
                    </span>
                    <span className="font-mono text-[9px] text-muted-foreground">{ch.length} aa</span>
                  </div>
                  <div className="space-y-0.5">
                    {ch.cdrs.map(cdr => (
                      <button
                        key={cdr.name}
                        type="button"
                        onClick={() => selectAtoms(cdr.atomIndices)}
                        className="flex w-full items-center justify-between gap-1.5 rounded px-1.5 py-0.5 text-left font-mono text-[9.5px] transition hover:bg-accent"
                      >
                        <span className="flex items-center gap-1.5 shrink-0">
                          <span className="h-2 w-2 rounded-full" style={{ background: cdr.color }} />
                          <span className="font-semibold text-foreground">{cdr.name}</span>
                          <span className="text-[8.5px] text-muted-foreground">
                            {cdr.startResSeq}–{cdr.endResSeq}
                          </span>
                        </span>
                        <span className="truncate text-[9px] text-muted-foreground" title={cdr.sequence}>
                          {cdr.sequence}
                        </span>
                        {cdr.antigenContacts > 0 && (
                          <span className="shrink-0 rounded bg-indigo-500/15 px-1 text-[8.5px] font-semibold text-indigo-600 dark:text-indigo-400">
                            {cdr.antigenContacts}c
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ))}

              {/* 高频互补位-表位接触对 */}
              {activeReport.topContacts.length > 0 && (
                <div className="max-h-24 space-y-0.5 overflow-y-auto rounded border border-border/60 bg-background/60 p-1.5 font-mono text-[9px]">
                  <div className="mb-0.5 font-sans text-[9px] font-semibold text-muted-foreground">
                    {t({ zh: '核心互补位–表位接触 (≤ 4.5 Å)', en: 'Top Paratope–Epitope Contacts (≤ 4.5 Å)' })}
                  </div>
                  {activeReport.topContacts.slice(0, 8).map((c, idx) => (
                    <div key={idx} className="flex items-center justify-between text-foreground">
                      <span>{c.cdr} · {c.abRes} ↔ {c.agRes}</span>
                      <span className="text-muted-foreground">{c.distance} Å</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

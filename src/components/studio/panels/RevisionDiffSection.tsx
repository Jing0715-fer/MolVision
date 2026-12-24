'use client'

// MolVision v6.2-A 3D Revision Diff（双版本结构 PR 风格审阅面板）
import { useEffect, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Code2, Download, GitCompareArrows, LayoutGrid, Pin, Play, RotateCcw } from 'lucide-react'
import { engineRef, useMolStore } from '@/lib/molecular/store'
import { useRevisionDiffStore, type DiffHunkKind } from '@/lib/molecular/revision-diff'
import { buildEmbedCardUrl, buildEmbedIframeSnippet } from '@/lib/molecular/bridge-client'
import { useFigureGridStore } from '@/lib/molecular/figure-grid'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

const KIND_STYLE: Record<DiffHunkKind, { zh: string; en: string; cls: string }> = {
  regressed: { zh: '退化', en: 'Regressed', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30' },
  fixed: { zh: '修复', en: 'Fixed', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30' },
  moved: { zh: '位移', en: 'Moved', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30' },
}

export function RevisionDiffSection() {
  const { t } = useI18n()
  const structures = useMolStore((s) => s.structures)
  const baseId = useRevisionDiffStore((s) => s.baseId)
  const headId = useRevisionDiffStore((s) => s.headId)
  const blinkMode = useRevisionDiffStore((s) => s.blinkMode)
  const swipeActive = useRevisionDiffStore((s) => s.swipeActive)
  const report = useRevisionDiffStore((s) => s.report)
  const approvedIds = useRevisionDiffStore((s) => s.approvedIds)
  const setPair = useRevisionDiffStore((s) => s.setPair)
  const run = useRevisionDiffStore((s) => s.run)
  const setBlinkMode = useRevisionDiffStore((s) => s.setBlinkMode)
  const setSwipeActive = useRevisionDiffStore((s) => s.setSwipeActive)
  const focusHunk = useRevisionDiffStore((s) => s.focusHunk)
  const toggleApprove = useRevisionDiffStore((s) => s.toggleApprove)
  const pinHunkToDraft = useRevisionDiffStore((s) => s.pinHunkToDraft)
  const clear = useRevisionDiffStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<'all' | DiffHunkKind>('all')
  const [msg, setMsg] = useState<string | null>(null)

  useEffect(() => {
    if (structures.length >= 2 && (!baseId || !headId || baseId === headId)) {
      setPair(structures[0].id, structures[1].id)
    }
  }, [structures, baseId, headId, setPair])

  const filteredHunks = (report?.hunks ?? []).filter((h) => (filter === 'all' ? true : h.kind === filter))

  const handleRun = () => {
    const rep = run()
    if (!rep) {
      setMsg(t({ zh: '请先加载至少 2 个不同结构（Base 与 Head）', en: 'Load at least 2 distinct structures (Base & Head) first' }))
      return
    }
    setOpen(true)
    setMsg(
      t({
        zh: `Diff 完成（${rep.ms} ms）：退化 ${rep.regressedCount} · 修复 ${rep.fixedCount} · 位移 ${rep.movedCount}`,
        en: `Diff ready (${rep.ms} ms): ${rep.regressedCount} regressed · ${rep.fixedCount} fixed · ${rep.movedCount} moved`,
      }),
    )
  }

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <GitCompareArrows className="h-3.5 w-3.5 text-indigo-500" />
          <span>{t({ zh: '3D 版本差异 (PR Diff)', en: '3D Revision Diff (PR)' })}</span>
          {report && (
            <span className="rounded bg-indigo-500/15 px-1 py-0.5 font-mono text-[9px] text-indigo-700 dark:text-indigo-300">
              {report.hunks.length}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          {report && (
            <>
              <button
                type="button"
                onClick={() => {
                  const dataUrl = engineRef.current?.capture({ scale: 2 })
                  if (!dataUrl) {
                    setMsg(t({ zh: '3D 视口尚未就绪，无法抓取', en: '3D viewport not ready for snapshot' }))
                    return
                  }
                  const pushed = useFigureGridStore.getState().pushDataUrlToNextSlot({
                    kind: 'viewport',
                    sourceKind: 'viewport',
                    title: `Diff: ${report.baseName} → ${report.headName}`,
                    subtitle: `RMSD ${report.globalCaRmsd.toFixed(2)} Å`,
                    dataUrl,
                  })
                  setMsg(
                    t({
                      zh: `已将当前 Diff 3D 视口抓入组图器面板 ${pushed.slotId ?? ''}`,
                      en: `Captured Diff 3D view into Figure Composer Panel ${pushed.slotId ?? ''}`,
                    }),
                  )
                }}
                title={t({ zh: '抓取当前 Diff 3D 视口到多面板组图器', en: 'Send Diff 3D snapshot to Figure Composer' })}
                className="rounded border border-violet-500/35 bg-violet-500/10 p-1 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
              >
                <LayoutGrid className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={async () => {
                  const origin = typeof window !== 'undefined' ? `${window.location.origin}/` : '/'
                  const url = buildEmbedCardUrl(origin, {
                    pdb: report.baseName.slice(0, 4),
                    head: report.headName.slice(0, 4),
                    swipe: true,
                    caption: `${report.baseName} → ${report.headName}`,
                  })
                  const snippet = buildEmbedIframeSnippet(url, { title: `${report.baseName} vs ${report.headName} 3D Diff` })
                  try {
                    await navigator.clipboard.writeText(snippet)
                    setMsg(t({ zh: '已复制 3D 卷帘嵌入卡片 <iframe> 代码', en: 'Copied 3D Swipe embed <iframe> snippet' }))
                  } catch {
                    setMsg(snippet)
                  }
                }}
                title={t({ zh: '复制 3D 卷帘嵌入卡片 <iframe> 代码', en: 'Copy 3D Swipe embed <iframe> snippet' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Code2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() =>
                  downloadTextFile(
                    `molvision-diff-${new Date().toISOString().slice(0, 10)}.json`,
                    JSON.stringify(report, null, 2),
                    'application/json;charset=utf-8',
                  )
                }
                title={t({ zh: '导出 Revision Diff JSON', en: 'Export Revision Diff JSON' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Download className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  clear()
                  setMsg(null)
                }}
                title={t({ zh: '清除 Diff', en: 'Clear Diff' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            </>
          )}
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2">
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="grid grid-cols-2 gap-1.5">
              <label className="space-y-0.5 text-[9px] text-muted-foreground">
                <span>Base (A)</span>
                <select
                  value={baseId}
                  onChange={(e) => setPair(e.target.value, headId)}
                  className="w-full rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] text-foreground"
                >
                  {structures.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
              <label className="space-y-0.5 text-[9px] text-muted-foreground">
                <span>Head (B)</span>
                <select
                  value={headId}
                  onChange={(e) => setPair(baseId, e.target.value)}
                  className="w-full rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] text-foreground"
                >
                  {structures.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            </div>
            <button
              type="button"
              disabled={structures.length < 2 || !baseId || !headId || baseId === headId}
              onClick={handleRun}
              className="flex w-full items-center justify-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/10 px-2 py-1 text-[10px] font-medium text-indigo-700 transition hover:bg-indigo-500/20 disabled:opacity-40 dark:text-indigo-300"
            >
              <Play className="h-3 w-3" />
              {t({ zh: '计算双版本 3D PR Diff', en: 'Compute 3D Revision Diff' })}
            </button>
          </div>

          {msg && (
            <div className="rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[9.5px] text-indigo-700 dark:text-indigo-300">
              {msg}
            </div>
          )}

          {report && (
            <>
              {/* 4 格增量 KPI */}
              <div className="grid grid-cols-2 gap-1 text-[9.5px]">
                <div className="rounded border border-border/60 bg-background/70 px-2 py-1">
                  <div className="text-[8.5px] text-muted-foreground">Cα RMSD</div>
                  <div className="font-mono font-semibold">{report.globalCaRmsd.toFixed(2)} Å</div>
                </div>
                <div className="rounded border border-border/60 bg-background/70 px-2 py-1">
                  <div className="text-[8.5px] text-muted-foreground">Clashscore</div>
                  <div className="font-mono font-semibold">
                    {report.clashscoreBase} → {report.clashscoreHead}{' '}
                    <span className={report.clashscoreDelta <= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                      ({report.clashscoreDelta > 0 ? '+' : ''}{report.clashscoreDelta})
                    </span>
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-background/70 px-2 py-1">
                  <div className="text-[8.5px] text-muted-foreground">Rama Outliers</div>
                  <div className="font-mono font-semibold">
                    {report.ramaOutlierBase} → {report.ramaOutlierHead}
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-background/70 px-2 py-1">
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '核销进度', en: 'Approved' })}</div>
                  <div className="font-mono font-semibold">{approvedIds.length}/{report.hunks.length}</div>
                </div>
              </div>

              {/* A/B 瞬切 Blink + 3D 卷帘 Swipe 控件 */}
              <div className="flex items-center gap-1 rounded border border-border/60 bg-muted/30 p-0.5 text-[9.5px]">
                {(['both', 'base', 'head'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setBlinkMode(m)}
                    className={cn(
                      'flex-1 rounded py-0.5 font-medium transition',
                      !swipeActive && blinkMode === m ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {m === 'both' ? t({ zh: '叠加 A+B', en: 'Overlay' }) : m === 'base' ? 'Base (A)' : 'Head (B)'}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setSwipeActive(!swipeActive)}
                  className={cn(
                    'flex-1 rounded py-0.5 font-medium transition',
                    swipeActive ? 'bg-indigo-600 text-white shadow-xs' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t({ zh: '卷帘 A|B', en: 'Swipe A|B' })}
                </button>
              </div>

              {/* Hunk 分组筛选 */}
              <div className="flex gap-1 text-[9px]">
                {(['all', 'regressed', 'fixed', 'moved'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFilter(f)}
                    className={cn(
                      'flex-1 rounded border px-1 py-0.5 font-medium transition',
                      filter === f ? 'border-primary/50 bg-primary/10 text-primary' : 'border-border/60 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {f === 'all'
                      ? `${t({ zh: '全部', en: 'All' })} (${report.hunks.length})`
                      : `${t(KIND_STYLE[f])} (${f === 'regressed' ? report.regressedCount : f === 'fixed' ? report.fixedCount : report.movedCount})`}
                  </button>
                ))}
              </div>

              {/* Hunk 列表 */}
              <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
                {filteredHunks.length === 0 && (
                  <p className="py-2 text-center text-[10px] text-muted-foreground">
                    {t({ zh: '该分类下无差异区段', en: 'No diff hunks in this category' })}
                  </p>
                )}
                {filteredHunks.map((h) => {
                  const approved = approvedIds.includes(h.id)
                  return (
                    <div
                      key={h.id}
                      className={cn(
                        'rounded border bg-background/70 p-1.5 transition',
                        approved ? 'border-emerald-500/40 opacity-65' : 'border-border/60',
                      )}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <button
                          type="button"
                          onClick={() => focusHunk(h.id)}
                          className="min-w-0 flex-1 text-left"
                          title={t({ zh: '点击飞入该变更区段的 3D 残基', en: 'Click to focus 3D residues' })}
                        >
                          <div className="flex items-center gap-1">
                            <span className={cn('rounded border px-1 py-0.2 text-[8.5px] font-medium', KIND_STYLE[h.kind].cls)}>
                              {t(KIND_STYLE[h.kind])}
                            </span>
                            <span className="truncate font-mono text-[10px] font-semibold text-foreground">{h.label}</span>
                          </div>
                          <div className="mt-0.5 text-[9px] text-muted-foreground">{h.summary}</div>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => toggleApprove(h.id)}
                            title={t({ zh: '标为已核销', en: 'Approve hunk' })}
                            className={cn(
                              'rounded p-0.5 transition',
                              approved ? 'bg-emerald-500/15 text-emerald-600' : 'text-muted-foreground hover:bg-muted hover:text-emerald-600',
                            )}
                          >
                            <Check className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (pinHunkToDraft(h.id)) {
                                setMsg(t({ zh: `已将 ${h.label} 写入 Draft 评审批注`, en: `Pinned ${h.label} as Draft review pin` }))
                              }
                            }}
                            title={t({ zh: '写入 3D Draft 批注', en: 'Pin as 3D Draft' })}
                            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-rose-500"
                          >
                            <Pin className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

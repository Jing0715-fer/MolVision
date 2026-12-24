'use client'

// N/O-糖基化 SNFG 3D 符号渲染与糖链位点分析面板
import { useEffect, useState } from 'react'
import { Boxes, ChevronDown, ChevronRight, Eye, EyeOff, Play, Trash2 } from 'lucide-react'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { analyzeGlycans, useGlycanStore, type GlycanReport } from '@/lib/molecular/glycans'
import { runHeavyTask } from '@/lib/molecular/heavy-scheduler'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

function syncGlycanOverlay(report: GlycanReport | null, show: boolean) {
  if (!report || !show || report.nodes.length === 0) {
    engineRef.current?.setGlycanOverlay(null)
    return
  }
  engineRef.current?.setGlycanOverlay({
    nodes: report.nodes.map((n) => ({
      center: n.center,
      shape: n.shape,
      color: n.color,
    })),
    links: report.links,
  })
}

export function GlycanSection() {
  const { t } = useI18n()
  const activeId = useMolStore((s) => s.activeId)
  const setSelection = useMolStore((s) => s.setSelection)

  const report = useGlycanStore((s) => s.report)
  const showSnfg = useGlycanStore((s) => s.showSnfg)
  const setReport = useGlycanStore((s) => s.setReport)
  const setShowSnfg = useGlycanStore((s) => s.setShowSnfg)
  const clear = useGlycanStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    syncGlycanOverlay(report, showSnfg)
  }, [report, showSnfg])

  const handleAnalyze = async () => {
    if (!activeId || busy) return
    const data = dataRegistry.get(activeId)
    if (!data) return
    setBusy(true)
    try {
      const rep = await runHeavyTask(() => analyzeGlycans(activeId, data))
      setReport(rep)
      setShowSnfg(true)
      setOpen(true)
    } finally {
      setBusy(false)
    }
  }

  const handleClear = () => {
    clear()
    engineRef.current?.setGlycanOverlay(null)
  }

  const handleFocusAtoms = (indices: number[]) => {
    if (!activeId || indices.length === 0) return
    setSelection(activeId, indices)
    engineRef.current?.zoomTo(activeId, indices)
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
          <Boxes className="h-3.5 w-3.5 text-blue-500" />
          <span>{t({ zh: 'N/O-糖基化 SNFG 3D', en: 'Glycan SNFG 3D Symbols' })}</span>
          {report && report.nodes.length > 0 && (
            <span className="rounded bg-blue-500/15 px-1 py-0.5 font-mono text-[9px] text-blue-700 dark:text-blue-300">
              {report.nodes.length}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          {report && (
            <>
              <button
                type="button"
                onClick={() => setShowSnfg(!showSnfg)}
                title={t({ zh: '切换 3D SNFG 符号显示', en: 'Toggle 3D SNFG symbols' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {showSnfg ? <Eye className="h-3 w-3 text-blue-500" /> : <EyeOff className="h-3 w-3" />}
              </button>
              <button
                type="button"
                onClick={handleClear}
                title={t({ zh: '清除糖链显示', en: 'Clear glycans' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            disabled={!activeId || busy}
            onClick={() => void handleAnalyze()}
            className={cn(
              'flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium transition-colors',
              activeId && !busy
                ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 hover:bg-blue-500/20 dark:text-blue-300'
                : 'cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/60',
            )}
          >
            <Play className="h-2.5 w-2.5" />
            {busy ? t({ zh: '检测中…', en: 'Scanning…' }) : t({ zh: '检测糖链', en: 'Detect' })}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2">
          {!report ? (
            <div className="rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-2 text-[10px] text-muted-foreground">
              {t({
                zh: '自动识别 NAG / MAN / BMA / FUC / GAL / SIA 等单糖与 N/O-糖基化位点，在 3D 视口以标准 SNFG 几何符号（蓝立方体/绿球/红锥/紫八面体）叠绘。',
                en: 'Detects NAG/MAN/BMA/FUC/GAL/SIA monosaccharides and N/O-linked sites, rendering standard 3D SNFG geometric symbols.',
              })}
            </div>
          ) : report.nodes.length === 0 ? (
            <div className="rounded border border-border/60 bg-muted/20 px-2.5 py-2 text-center text-[10px] text-muted-foreground">
              {t({ zh: '当前结构未检出标准糖基化残基（如 NAG / MAN / FUC）', en: 'No standard glycan residues detected (NAG/MAN/FUC/etc.)' })}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => handleFocusAtoms(report.allGlycanAtomIndices)}
                  className="rounded border border-border/60 bg-muted/25 px-2 py-1 text-center hover:border-blue-500/50"
                >
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '单糖残基', en: 'Monosaccharides' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                    {report.nodes.length}
                  </div>
                </button>
                <div className="rounded border border-border/60 bg-muted/25 px-2 py-1 text-center">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '糖链树 / 位点', en: 'Glycan Trees' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-foreground">
                    {report.trees.length}
                  </div>
                </div>
              </div>

              <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
                {report.trees.map((tr) => (
                  <button
                    key={tr.id}
                    type="button"
                    onClick={() => handleFocusAtoms(tr.allAtomIndices)}
                    className="w-full rounded border border-border/50 bg-background/60 px-2 py-1 text-left hover:border-blue-500/50 hover:bg-muted/30"
                  >
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="font-mono font-semibold text-foreground">{tr.id}</span>
                      <span
                        className={cn(
                          'rounded px-1 py-0.2 text-[8.5px] font-medium',
                          tr.linkageType === 'N-linked'
                            ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                            : tr.linkageType === 'O-linked'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {tr.linkageType} ({tr.nodes.length})
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[9px] text-muted-foreground">
                      {tr.composition}
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

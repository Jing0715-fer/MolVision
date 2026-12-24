'use client'

// 膜蛋白自动膜平面拟合 & 三区选区面板（AnalysisPanel 子区块）
import { useState } from 'react'
import { ChevronDown, ChevronRight, Layers, Sparkles, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { fitMembranePlane, useMembraneFitStore } from '@/lib/molecular/membrane-fit'
import { runHeavyTask } from '@/lib/molecular/heavy-scheduler'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

export function MembraneSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const setSelection = useMolStore(s => s.setSelection)
  const focusSelection = useMolStore(s => s.focusSelection)
  const updateSettings = useMolStore(s => s.updateSettings)
  const appendLog = useMolStore(s => s.appendLog)

  const fit = useMembraneFitStore(s => s.fit)
  const clearFit = useMembraneFitStore(s => s.clear)
  const [open, setOpen] = useState(false)

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  if (!data) return null
  const activeFit = fit && fit.structureId === activeId ? fit : null

  const runFit = async () => {
    if (!activeId || !data) return
    const res = await runHeavyTask(() => fitMembranePlane(activeId, data))
    if (!res.ok) {
      toast.error(res.error)
      return
    }
    updateSettings({ showMembrane: true, membraneThickness: res.fit.thickness })
    engineRef.current?.refreshMembrane()
    appendLog('out', tt({
      zh: `膜平面自动拟合完成（${res.fit.ms}ms）：厚度 ${res.fit.thickness} Å · 跨膜 ${res.fit.tmResidues} / 胞外 ${res.fit.extraResidues} / 胞内 ${res.fit.intraResidues} 残基 · Trp/Tyr 锚定环 ${res.fit.aromaticBeltCount} 个`,
      en: `Membrane plane fitted (${res.fit.ms}ms): ${res.fit.thickness} Å thick · TM ${res.fit.tmResidues} / Extra ${res.fit.extraResidues} / Intra ${res.fit.intraResidues} res · ${res.fit.aromaticBeltCount} Trp/Tyr belt`,
    }))
    toast.success(tt({
      zh: `已拟合最优脂双层平面（${res.fit.thickness} Å · 置信度 ${res.fit.confidence}%）`,
      en: `Fitted optimal lipid bilayer (${res.fit.thickness} Å · ${res.fit.confidence}% conf.)`,
    }))
  }

  const selectZone = (indices: number[], label: string) => {
    if (!activeId || !indices.length) {
      toast.info(tt({ zh: `${label}无残基`, en: `No residues in ${label}` }))
      return
    }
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
          <Layers className="h-3.5 w-3.5 text-amber-500" />
          {t({ zh: '膜蛋白自动膜平面拟合', en: 'Membrane Plane Auto-Fit' })}
        </span>
        {activeFit && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-600 dark:text-amber-400">
            {activeFit.thickness} Å
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 border-t border-border/70 px-2.5 py-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={runFit}
              className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 text-[10.5px] font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
            >
              <Sparkles className="h-3 w-3" />
              {activeFit
                ? t({ zh: '重新拟合脂双层', en: 'Re-fit bilayer' })
                : t({ zh: '自动拟合最优膜平面', en: 'Auto-fit membrane plane' })}
            </button>
            {activeFit && (
              <button
                type="button"
                onClick={() => {
                  clearFit()
                  engineRef.current?.refreshMembrane()
                }}
                title={t({ zh: '恢复默认示意膜平面', en: 'Reset to default membrane plane' })}
                className="flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
            )}
          </div>

          {activeFit && (
            <div className="space-y-2 rounded-md border border-border/70 bg-background/70 p-2 text-[10px]">
              <div className="grid grid-cols-3 gap-1 text-center font-mono">
                <div className="rounded bg-muted/60 py-1">
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '拟合厚度', en: 'Thickness' })}</div>
                  <div className="font-semibold text-foreground">{activeFit.thickness} Å</div>
                </div>
                <div className="rounded bg-muted/60 py-1">
                  <div className="text-[8.5px] text-muted-foreground">Trp/Tyr</div>
                  <div className="font-semibold text-amber-600 dark:text-amber-400">{activeFit.aromaticBeltCount}</div>
                </div>
                <div className="rounded bg-muted/60 py-1">
                  <div className="text-[8.5px] text-muted-foreground">{t({ zh: '置信度', en: 'Conf.' })}</div>
                  <div className={cn('font-semibold', activeFit.confidence >= 70 ? 'text-emerald-600 dark:text-emerald-400' : 'text-foreground')}>
                    {activeFit.confidence}%
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-1">
                <button
                  type="button"
                  onClick={() => selectZone(activeFit.extraAtomIndices, t({ zh: '胞外区', en: 'Extracellular' }))}
                  className="rounded border border-sky-500/35 bg-sky-500/10 py-1 text-center text-[9.5px] font-medium text-sky-700 transition hover:bg-sky-500/20 dark:text-sky-300"
                >
                  {t({ zh: `胞外 (${activeFit.extraResidues})`, en: `Extra (${activeFit.extraResidues})` })}
                </button>
                <button
                  type="button"
                  onClick={() => selectZone(activeFit.tmAtomIndices, t({ zh: '跨膜区', en: 'Transmembrane' }))}
                  className="rounded border border-amber-500/35 bg-amber-500/10 py-1 text-center text-[9.5px] font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
                >
                  {t({ zh: `跨膜 (${activeFit.tmResidues})`, en: `TM (${activeFit.tmResidues})` })}
                </button>
                <button
                  type="button"
                  onClick={() => selectZone(activeFit.intraAtomIndices, t({ zh: '胞内区', en: 'Intracellular' }))}
                  className="rounded border border-violet-500/35 bg-violet-500/10 py-1 text-center text-[9.5px] font-medium text-violet-700 transition hover:bg-violet-500/20 dark:text-violet-300"
                >
                  {t({ zh: `胞内 (${activeFit.intraResidues})`, en: `Intra (${activeFit.intraResidues})` })}
                </button>
              </div>
              <p className="font-mono text-[9px] text-muted-foreground">
                n = ({activeFit.normal.join(', ')}) · TM KD = {activeFit.tmMeanHydropathy}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

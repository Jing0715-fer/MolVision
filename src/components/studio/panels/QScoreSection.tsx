'use client'

// Cryo-EM 逐残基 Q-score（悬空侧链假阳性识别）与未建模正残差密度峰面板
import { useState } from 'react'
import { Activity, ChevronDown, ChevronRight, Download, Eye, EyeOff, Loader2, MapPin, Palette, Sparkles, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { useMapStore } from '@/lib/molecular/map-store'
import { useAnnotationStore } from '@/lib/molecular/annotations'
import { buildQScoreChecklistText, useQScoreStore, type ResidueQScore, type UnmodeledDensityPeak } from '@/lib/molecular/qscore'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

export function QScoreSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const mapInfo = useMapStore(s => s.info)
  const report = useQScoreStore(s => s.report)
  const computing = useQScoreStore(s => s.computing)
  const overlayVisible = useQScoreStore(s => s.overlayVisible)
  const compute = useQScoreStore(s => s.compute)
  const setOverlayVisible = useQScoreStore(s => s.setOverlayVisible)
  const colorByQScore = useQScoreStore(s => s.colorByQScore)
  const clear = useQScoreStore(s => s.clear)

  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'residues' | 'peaks'>('residues')

  if (!mapInfo || !activeId) return null

  const handleCompute = async () => {
    setOpen(true)
    const rep = await compute()
    if (!rep) {
      toast.error(tt({ zh: '计算 Q-score 失败：请确认已加载结构与密度图', en: 'Q-score failed: ensure structure & map are loaded' }))
      return
    }
    toast.success(tt({
      zh: `Q-score 完成：均值 ${rep.meanQ.toFixed(2)} · 悬空侧链 ${rep.danglingCount} · 未建模峰 ${rep.peaks.length}（${rep.ms}ms）`,
      en: `Q-score done: mean ${rep.meanQ.toFixed(2)} · dangling SC ${rep.danglingCount} · peaks ${rep.peaks.length} (${rep.ms}ms)`,
    }))
  }

  const focusResidue = (r: ResidueQScore) => {
    const data = dataRegistry.get(activeId)
    if (!data) return
    const res = data.residues[r.resIdx]
    if (!res) return
    const indices: number[] = []
    for (let i = res.start; i < res.end; i++) indices.push(i)
    useMolStore.getState().setActive(activeId)
    useMolStore.getState().setSelection(activeId, indices)
    engineRef.current?.fitView([{ structureId: activeId, indices }], { buffer: 4.0 })
  }

  const pinResidue = (r: ResidueQScore) => {
    focusResidue(r)
    const pin = useAnnotationStore.getState().addPinFromCurrent({
      title: `${r.danglingSidechain ? 'Dangling SC' : 'Low Q-score'} ${r.label} (Q=${r.qScore.toFixed(2)})`,
      body: `Total Q=${r.qScore.toFixed(3)} · Backbone=${r.backboneQ?.toFixed(3) ?? '—'} · Sidechain=${r.sidechainQ?.toFixed(3) ?? '—'}`,
      category: r.danglingSidechain ? 'refine' : 'issue',
      severity: r.danglingSidechain || r.qScore < 0.2 ? 'P0' : 'P1',
    })
    if (pin) {
      toast.success(tt({ zh: `已将 ${r.label} 钉入 3D 评审便签`, en: `Pinned ${r.label} to 3D Review` }))
    }
  }

  const focusPeak = (p: UnmodeledDensityPeak) => {
    const cam = engineRef.current?.getCameraState()
    if (!cam) return
    const dir = [cam.position[0] - cam.target[0], cam.position[1] - cam.target[1], cam.position[2] - cam.target[2]]
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1
    const dist = 14
    engineRef.current?.animateCameraTo({
      ...cam,
      target: [p.x, p.y, p.z],
      position: [p.x + (dir[0] / len) * dist, p.y + (dir[1] / len) * dist, p.z + (dir[2] / len) * dist],
    })
  }

  const exportChecklist = () => {
    if (!report) return
    const text = buildQScoreChecklistText(report)
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${report.structureName}-qscore-checklist.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
    toast.success(tt({ zh: '已导出 Coot / Phenix / ChimeraX 待修残基清单', en: 'Exported Coot / Phenix / ChimeraX refinement checklist' }))
  }

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <Activity className="h-3.5 w-3.5 text-emerald-500" />
          <span>{t({ zh: 'Q-score 与残差密度峰', en: 'Q-score & Density Peaks' })}</span>
          {report && (
            <span className="rounded bg-emerald-500/15 px-1 py-0.5 font-mono text-[9px] text-emerald-700 dark:text-emerald-300">
              Q {report.meanQ.toFixed(2)}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          {report && (
            <>
              <button
                type="button"
                onClick={() => setOverlayVisible(!overlayVisible)}
                title={t({ zh: '切换 3D 异常球与残差峰叠加层', en: 'Toggle 3D outlier & peak overlay' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {overlayVisible ? <Eye className="h-3 w-3 text-emerald-500" /> : <EyeOff className="h-3 w-3" />}
              </button>
              <button
                type="button"
                onClick={clear}
                title={t({ zh: '清除 Q-score 结果与叠加层', en: 'Clear Q-score overlay' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-rose-500"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            disabled={computing}
            onClick={() => void handleCompute()}
            className="flex h-6 items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
          >
            {computing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
            {t({ zh: '计算', en: 'Run' })}
          </button>
        </div>
      </div>

      {open && report && (
        <div className="mt-2 space-y-2">
          <div className="grid grid-cols-4 gap-1 text-center">
            <div className="rounded border border-border/60 bg-muted/30 px-1 py-1">
              <div className="text-[8px] text-muted-foreground">Mean Q</div>
              <div className="font-mono text-[10.5px] font-bold text-foreground">{report.meanQ.toFixed(2)}</div>
            </div>
            <div className="rounded border border-border/60 bg-muted/30 px-1 py-1">
              <div className="text-[8px] text-muted-foreground">BB / SC</div>
              <div className="font-mono text-[9.5px] font-semibold text-foreground">
                {report.meanBackboneQ.toFixed(2)}/{report.meanSidechainQ.toFixed(2)}
              </div>
            </div>
            <div className="rounded border border-border/60 bg-rose-500/10 px-1 py-1">
              <div className="text-[8px] text-rose-700 dark:text-rose-300">{t({ zh: '悬空侧链', en: 'Dangling' })}</div>
              <div className="font-mono text-[10.5px] font-bold text-rose-600 dark:text-rose-300">{report.danglingCount}</div>
            </div>
            <div className="rounded border border-border/60 bg-emerald-500/10 px-1 py-1">
              <div className="text-[8px] text-emerald-700 dark:text-emerald-300">{t({ zh: '残差峰', en: 'Peaks' })}</div>
              <div className="font-mono text-[10.5px] font-bold text-emerald-600 dark:text-emerald-300">{report.peaks.length}</div>
            </div>
          </div>

          {report.expectedQ !== null && (
            <div className="rounded border border-border/50 bg-muted/20 px-2 py-1 text-[9px] text-muted-foreground">
              {t({
                zh: `Pintilie 参考期望（${report.resolutionA} Å）：~${report.expectedQ.toFixed(2)} · 球壳高斯相关 σ=0.6Å`,
                en: `Pintilie expected @ ${report.resolutionA} Å: ~${report.expectedQ.toFixed(2)} · shell Gaussian σ=0.6Å`,
              })}
            </div>
          )}

          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => {
                if (colorByQScore()) toast.success(tt({ zh: '已按 Q-score 为 3D 模型着色（青≥0.65 / 蓝≥0.45 / 橙≥0.25 / 红<0.25）', en: 'Colored 3D model by Q-score' }))
              }}
              className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-border bg-background text-[10px] font-medium hover:bg-accent"
            >
              <Palette className="h-3 w-3 text-teal-500" />
              {t({ zh: '3D Q-score 着色', en: 'Color 3D' })}
            </button>
            <button
              type="button"
              onClick={exportChecklist}
              className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-border bg-background text-[10px] font-medium hover:bg-accent"
            >
              <Download className="h-3 w-3" />
              {t({ zh: 'Coot/Phenix 清单', en: 'Coot Checklist' })}
            </button>
          </div>

          <div className="flex gap-1 rounded border border-border/60 bg-muted/30 p-0.5 text-[9.5px]">
            <button
              type="button"
              onClick={() => setTab('residues')}
              className={cn('flex-1 rounded py-0.5 font-medium', tab === 'residues' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground')}
            >
              {t({ zh: `异常残基 (${report.worstResidues.length})`, en: `Outliers (${report.worstResidues.length})` })}
            </button>
            <button
              type="button"
              onClick={() => setTab('peaks')}
              className={cn('flex-1 rounded py-0.5 font-medium', tab === 'peaks' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground')}
            >
              {t({ zh: `未建模峰 (${report.peaks.length})`, en: `Peaks (${report.peaks.length})` })}
            </button>
          </div>

          {tab === 'residues' ? (
            <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
              {report.worstResidues.map(r => (
                <div key={r.resIdx} className="flex items-center justify-between gap-1 rounded border border-border/60 bg-background/70 px-1.5 py-1 text-[9.5px]">
                  <button type="button" onClick={() => focusResidue(r)} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                    <span className="font-mono font-semibold text-foreground">{r.label}</span>
                    <span className={cn('rounded px-1 font-mono text-[8.5px] font-bold', r.danglingSidechain ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300' : 'bg-amber-500/15 text-amber-700 dark:text-amber-300')}>
                      Q {r.qScore.toFixed(2)}
                    </span>
                    {r.danglingSidechain && (
                      <span className="truncate text-[8px] text-rose-600 dark:text-rose-300">
                        {t({ zh: '悬空侧链', en: 'Dangling SC' })}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => pinResidue(r)}
                    title={t({ zh: '钉入 3D 评审便签', en: 'Pin to 3D Review' })}
                    className="rounded border border-rose-500/35 bg-rose-500/10 p-0.5 text-rose-600 hover:bg-rose-500/20 dark:text-rose-300"
                  >
                    <MapPin className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
              {report.peaks.length === 0 ? (
                <p className="py-2 text-center text-[9.5px] text-muted-foreground">
                  {t({ zh: '未检测到显著未建模正残差密度峰', en: 'No significant unmodeled positive density peaks' })}
                </p>
              ) : report.peaks.map(p => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => focusPeak(p)}
                  className="flex w-full items-center justify-between gap-1 rounded border border-border/60 bg-background/70 px-1.5 py-1 text-left text-[9.5px] hover:border-emerald-500/50"
                >
                  <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-300">P{p.id} · +{p.sigma.toFixed(1)}σ</span>
                  <span className="truncate font-mono text-[8.5px] text-muted-foreground">
                    {p.nearestResidue} ({p.nearestDistA}Å)
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

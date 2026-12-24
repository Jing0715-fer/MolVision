'use client'

// 口袋水分子桥连网络与金属配位几何诊断面板
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Download, Droplet, Eye, EyeOff, Play, Sparkles, Trash2 } from 'lucide-react'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { analyzeWaterAndMetals, exportWaterMetalCsv, useWaterMetalStore, type WaterMetalReport } from '@/lib/molecular/water-metal'
import { runHeavyTask } from '@/lib/molecular/heavy-scheduler'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

function syncOverlay(report: WaterMetalReport | null, show: boolean) {
  if (!report || !show) {
    engineRef.current?.setWaterMetalOverlay(null)
    return
  }
  const segments: Array<{ from: [number, number, number]; to: [number, number, number]; color: string }> = []
  const markers: Array<{ pos: [number, number, number]; color: string; radius?: number }> = []

  for (const w of report.bridgingWaters.slice(0, 30)) {
    markers.push({ pos: w.pos, color: w.kind === 'ligand-bridge' ? '#0ea5e9' : '#38bdf8', radius: 0.34 })
    for (const p of w.proteinPartners) segments.push({ from: w.pos, to: p.pos, color: '#38bdf8' })
    for (const l of w.ligandPartners) segments.push({ from: w.pos, to: l.pos, color: '#06b6d4' })
  }
  for (const m of report.metalSites) {
    const col = m.status === 'ok' ? '#10b981' : m.status === 'warn' ? '#f59e0b' : '#ef4444'
    markers.push({ pos: m.pos, color: col, radius: 0.44 })
    for (const d of m.donors) segments.push({ from: m.pos, to: d.pos, color: col })
  }
  engineRef.current?.setWaterMetalOverlay({ segments, markers })
}

export function WaterMetalSection() {
  const { t } = useI18n()
  const activeId = useMolStore((s) => s.activeId)
  const setSelection = useMolStore((s) => s.setSelection)

  const report = useWaterMetalStore((s) => s.report)
  const showOverlay = useWaterMetalStore((s) => s.showOverlay)
  const setReport = useWaterMetalStore((s) => s.setReport)
  const setShowOverlay = useWaterMetalStore((s) => s.setShowOverlay)
  const clear = useWaterMetalStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'water' | 'metal'>('water')

  useEffect(() => {
    syncOverlay(report, showOverlay)
  }, [report, showOverlay])

  const handleAnalyze = async () => {
    if (!activeId) return
    const data = dataRegistry.get(activeId)
    if (!data) return
    const rep = await runHeavyTask(() => analyzeWaterAndMetals(activeId, data))
    setReport(rep)
    setShowOverlay(true)
    setOpen(true)
    if (rep.bridgingWaters.length === 0 && rep.metalSites.length > 0) setTab('metal')
  }

  const handleClear = () => {
    clear()
    engineRef.current?.setWaterMetalOverlay(null)
  }

  const handleFocusAtoms = (indices: number[]) => {
    if (!activeId || indices.length === 0) return
    setSelection(activeId, indices)
    engineRef.current?.zoomTo(activeId, indices)
  }

  const handleExportCsv = () => {
    if (!report) return
    const csv = exportWaterMetalCsv(report)
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${report.structureName}-water-metal.csv`
    a.click()
    URL.revokeObjectURL(url)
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
          <Droplet className="h-3.5 w-3.5 text-sky-500" />
          <span>{t({ zh: '水分子网络与金属配位', en: 'Water Network & Metal Sites' })}</span>
        </button>

        <div className="flex items-center gap-1">
          {report && (
            <>
              <button
                type="button"
                onClick={() => setShowOverlay(!showOverlay)}
                title={t({ zh: '切换 3D 连线显示', en: 'Toggle 3D overlay' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {showOverlay ? <Eye className="h-3 w-3 text-sky-500" /> : <EyeOff className="h-3 w-3" />}
              </button>
              <button
                type="button"
                onClick={handleExportCsv}
                title={t({ zh: '导出 CSV', en: 'Export CSV' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Download className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={handleClear}
                title={t({ zh: '清除结果', en: 'Clear' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            disabled={!activeId}
            onClick={handleAnalyze}
            className={cn(
              'flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium transition-colors',
              activeId
                ? 'border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300'
                : 'cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/60',
            )}
          >
            <Play className="h-2.5 w-2.5" />
            {t({ zh: '诊断', en: 'Analyze' })}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2">
          {!report ? (
            <div className="rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-2 text-[10px] text-muted-foreground">
              {t({
                zh: '自动识别蛋白-水-配体桥连氢键、低 B-factor 保守口袋水，以及 Zn²⁺/Mg²⁺/Ca²⁺/Fe²⁺ 等金属离子的配位键长与几何偏差。',
                en: 'Detects protein-water-ligand bridging H-bonds, low-B conserved pocket waters, and Zn/Mg/Ca/Fe metal coordination geometry.',
              })}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => handleFocusAtoms(report.allBridgeAtomIndices)}
                  className="rounded border border-border/60 bg-muted/25 px-1.5 py-1 text-center hover:border-sky-500/50"
                >
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '桥连水', en: 'Bridging' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-sky-600 dark:text-sky-400">
                    {report.bridgingWaters.length}
                  </div>
                </button>
                <div className="rounded border border-border/60 bg-muted/25 px-1.5 py-1 text-center">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '有序口袋水', en: 'Ordered' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-foreground">
                    {report.orderedPocketWaters.length}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleFocusAtoms(report.allMetalShellAtomIndices)}
                  className="rounded border border-border/60 bg-muted/25 px-1.5 py-1 text-center hover:border-emerald-500/50"
                >
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '金属位点', en: 'Metals' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                    {report.metalSites.length}
                  </div>
                </button>
              </div>

              <div className="flex gap-1 rounded border border-border/60 bg-muted/30 p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setTab('water')}
                  className={cn(
                    'flex-1 rounded py-0.5 font-medium transition-colors',
                    tab === 'water' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t({ zh: `水分子 (${report.bridgingWaters.length})`, en: `Waters (${report.bridgingWaters.length})` })}
                </button>
                <button
                  type="button"
                  onClick={() => setTab('metal')}
                  className={cn(
                    'flex-1 rounded py-0.5 font-medium transition-colors',
                    tab === 'metal' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <span className="inline-flex items-center gap-1">
                    <Sparkles className="h-2.5 w-2.5" />
                    {t({ zh: `金属配位 (${report.metalSites.length})`, en: `Metals (${report.metalSites.length})` })}
                  </span>
                </button>
              </div>

              {tab === 'water' && (
                <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                  {report.bridgingWaters.length === 0 && report.orderedPocketWaters.length === 0 ? (
                    <div className="py-2 text-center text-[10px] text-muted-foreground">
                      {t({ zh: `共 ${report.totalWaters} 个水分子，未检出桥连或高保守口袋水`, en: `${report.totalWaters} waters total; no bridging/ordered pocket waters detected` })}
                    </div>
                  ) : (
                    [...report.bridgingWaters, ...report.orderedPocketWaters.slice(0, 10)].slice(0, 20).map((w) => (
                      <button
                        key={w.waterAtomIndex}
                        type="button"
                        onClick={() =>
                          handleFocusAtoms([
                            w.waterAtomIndex,
                            ...w.proteinPartners.map((p) => p.atomIndex),
                            ...w.ligandPartners.map((l) => l.atomIndex),
                          ])
                        }
                        className="w-full rounded border border-border/50 bg-background/60 px-2 py-1 text-left hover:border-sky-500/50 hover:bg-muted/30"
                      >
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="font-mono font-semibold text-foreground">{w.waterLabel}</span>
                          <span className="flex items-center gap-1">
                            <span
                              className={cn(
                                'rounded px-1 py-0.2 text-[8.5px] font-medium',
                                w.kind === 'ligand-bridge'
                                  ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                  : w.kind === 'chain-bridge'
                                    ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                    : 'bg-muted text-muted-foreground',
                              )}
                            >
                              {w.kind === 'ligand-bridge' ? t({ zh: '配体桥连', en: 'Lig-Bridge' }) : w.kind === 'chain-bridge' ? t({ zh: '链间桥连', en: 'Chain-Bridge' }) : t({ zh: '有序水', en: 'Ordered' })}
                            </span>
                            <span className="font-mono text-[9px] text-muted-foreground">B={w.bfactor}</span>
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[9px] text-muted-foreground">
                          {[...w.ligandPartners.map((l) => l.label), ...w.proteinPartners.map((p) => p.label)].join(' · ')}
                        </div>
                      </button>
                    ))
                  )}
                </div>
              )}

              {tab === 'metal' && (
                <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5">
                  {report.metalSites.length === 0 ? (
                    <div className="py-2 text-center text-[10px] text-muted-foreground">
                      {t({ zh: '当前结构未检出常见金属配位中心', en: 'No metal coordination sites detected' })}
                    </div>
                  ) : (
                    report.metalSites.map((m) => (
                      <button
                        key={m.metalAtomIndex}
                        type="button"
                        onClick={() => handleFocusAtoms(m.shellAtomIndices)}
                        className="w-full rounded border border-border/50 bg-background/60 px-2 py-1.5 text-left hover:border-emerald-500/50 hover:bg-muted/30"
                      >
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="font-mono font-semibold text-foreground">
                            {m.label} <span className="text-muted-foreground">CN={m.coordinationNumber}</span>
                          </span>
                          <span
                            className={cn(
                              'rounded px-1.5 py-0.2 text-[8.5px] font-semibold',
                              m.status === 'ok'
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : m.status === 'warn'
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
                            )}
                          >
                            {m.geometry} · {m.meanDistance.toFixed(2)} Å
                          </span>
                        </div>
                        <div className="mt-0.5 text-[9px] text-muted-foreground">
                          {t({ zh: '理想', en: 'Ideal' })} {m.idealDistance.toFixed(2)} Å · Δd {m.rmsdDistance.toFixed(2)} Å · Δ∠ {m.meanAngleErrorDeg.toFixed(1)}°
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[8.5px] text-muted-foreground">
                          {m.donors.map((d) => `${d.label}(${d.distance}Å)`).join(' · ')}
                        </div>
                      </button>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

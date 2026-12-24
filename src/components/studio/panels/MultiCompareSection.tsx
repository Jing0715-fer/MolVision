'use client'

// 多结构两两 Cα RMSD 热图与结合口袋 / 配体接触对比矩阵
import { useState } from 'react'
import { ChevronDown, ChevronRight, Download, Grid3x3, Layers, Play, Trash2 } from 'lucide-react'
import { dataRegistry, engineRef, useMolStore, buildNamedMasks } from '@/lib/molecular/store'
import { evaluateSelection } from '@/lib/molecular/selection'
import { exportMultiCompareCsv, useMultiCompareStore } from '@/lib/molecular/multi-compare'
import { runHeavyTask } from '@/lib/molecular/heavy-scheduler'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

function rmsdCellStyle(val: number | null, isDiag: boolean, maxVal: number): { bg: string; text: string } {
  if (isDiag) return { bg: 'rgba(148,163,184,0.14)', text: 'text-muted-foreground' }
  if (val === null) return { bg: 'rgba(148,163,184,0.08)', text: 'text-muted-foreground/60' }
  const norm = Math.max(0, Math.min(1, val / Math.max(3.5, maxVal)))
  if (norm < 0.35) {
    const a = 0.18 + (1 - norm / 0.35) * 0.25
    return { bg: `rgba(16,185,129,${a.toFixed(2)})`, text: 'text-emerald-700 dark:text-emerald-300' }
  }
  if (norm < 0.7) {
    const a = 0.22 + ((norm - 0.35) / 0.35) * 0.22
    return { bg: `rgba(245,158,11,${a.toFixed(2)})`, text: 'text-amber-700 dark:text-amber-300' }
  }
  const a = 0.24 + ((norm - 0.7) / 0.3) * 0.32
  return { bg: `rgba(244,63,94,${a.toFixed(2)})`, text: 'text-rose-700 dark:text-rose-300' }
}

function shortLabel(name: string): string {
  const clean = name.replace(/\.(pdb|cif|mmcif|ent|mol2|sdf)$/i, '')
  return clean.length > 8 ? `${clean.slice(0, 7)}…` : clean
}

export function MultiCompareSection() {
  const { t } = useI18n()
  const structures = useMolStore((s) => s.structures)
  const setActive = useMolStore((s) => s.setActive)
  const setSelection = useMolStore((s) => s.setSelection)
  const namedSelections = useMolStore((s) => s.namedSelections)

  const result = useMultiCompareStore((s) => s.result)
  const computing = useMultiCompareStore((s) => s.computing)
  const error = useMultiCompareStore((s) => s.error)
  const run = useMultiCompareStore((s) => s.run)
  const clear = useMultiCompareStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [hoveredPair, setHoveredPair] = useState<{ i: number; j: number } | null>(null)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)

  const loadedCount = structures.length

  const handleRun = async () => {
    setStatusMsg(null)
    const res = await runHeavyTask(() => run())
    if (res) setOpen(true)
  }

  const handleSuperposePair = (i: number, j: number) => {
    if (!result || i === j) return
    const mobId = result.ids[i]
    const refId = result.ids[j]
    const eng = engineRef.current
    if (!eng) return
    const out = eng.superpose(mobId, refId)
    if (out.ok) {
      setStatusMsg(
        t({
          zh: `已叠合 ${shortLabel(result.names[i])} → ${shortLabel(result.names[j])}（RMSD ${out.rmsd.toFixed(2)} Å）`,
          en: `Superposed ${shortLabel(result.names[i])} → ${shortLabel(result.names[j])} (RMSD ${out.rmsd.toFixed(2)} Å)`,
        }),
      )
    }
  }

  const handleFocusPocket = (structureId: string, expr: string | null) => {
    setActive(structureId)
    if (!expr) return
    const data = dataRegistry.get(structureId)
    if (!data) return
    try {
      const masks = buildNamedMasks(structureId, namedSelections)
      const mask = evaluateSelection(expr, data, masks)
      const indices: number[] = []
      for (let i = 0; i < mask.length; i++) if (mask[i]) indices.push(i)
      if (indices.length > 0) {
        setSelection(structureId, indices)
        engineRef.current?.zoomTo(structureId, indices)
      }
    } catch {
      // 忽略无效表达式
    }
  }

  const handleExportCsv = () => {
    if (!result) return
    const csv = exportMultiCompareCsv(result)
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `molvision-multi-compare-${result.ids.length}struct.csv`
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
          <Grid3x3 className="h-3.5 w-3.5 text-violet-500" />
          <span>{t({ zh: '多结构 RMSD 热图与口袋矩阵', en: 'Multi-Structure RMSD & Pocket Matrix' })}</span>
          <span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
            {loadedCount}
          </span>
        </button>

        <div className="flex items-center gap-1">
          {result && (
            <>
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
                onClick={() => { clear(); setStatusMsg(null) }}
                title={t({ zh: '清除结果', en: 'Clear results' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            disabled={computing || loadedCount < 2}
            onClick={handleRun}
            className={cn(
              'flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium transition-colors',
              loadedCount >= 2
                ? 'border-violet-500/40 bg-violet-500/10 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300'
                : 'cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/60',
            )}
          >
            <Play className="h-2.5 w-2.5" />
            {computing ? t({ zh: '计算中…', en: 'Running…' }) : t({ zh: '计算矩阵', en: 'Compute' })}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2.5">
          {loadedCount < 2 && (
            <div className="rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-2 text-[10px] text-muted-foreground">
              {t({
                zh: '同屏加载 2 个及以上同源结构或配体复合物后，可自动计算全两两 Cα RMSD 热图与结合口袋体积/接触差异表。',
                en: 'Load 2 or more homologous structures or ligand complexes to compute an all-vs-all Cα RMSD heatmap and binding pocket comparison table.',
              })}
            </div>
          )}

          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-600 dark:text-rose-300">
              {error}
            </div>
          )}

          {result && (
            <>
              {/* 顶部摘要 KPI */}
              <div className="grid grid-cols-3 gap-1.5">
                <div className="rounded border border-border/60 bg-muted/25 px-2 py-1 text-center">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '最小 RMSD', en: 'Min RMSD' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                    {result.minRmsd.toFixed(2)} Å
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-muted/25 px-2 py-1 text-center">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '均值 RMSD', en: 'Mean RMSD' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-foreground">
                    {result.meanRmsd.toFixed(2)} Å
                  </div>
                </div>
                <div className="rounded border border-border/60 bg-muted/25 px-2 py-1 text-center">
                  <div className="text-[9px] text-muted-foreground">{t({ zh: '最大 RMSD', en: 'Max RMSD' })}</div>
                  <div className="font-mono text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                    {result.maxRmsd.toFixed(2)} Å
                  </div>
                </div>
              </div>

              {/* N × N 两两 RMSD 热图 */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>{t({ zh: '两两 Cα RMSD 热图（点击单元格实时叠合）', en: 'Pairwise Cα RMSD Heatmap (click cell to superpose)' })}</span>
                  <span className="font-mono text-[9px]">{result.computeMs} ms</span>
                </div>

                <div className="overflow-x-auto rounded border border-border/60 bg-background/60 p-1.5">
                  <table className="w-full border-collapse text-center font-mono text-[9px]">
                    <thead>
                      <tr>
                        <th className="px-1 py-0.5 text-left text-[9px] font-normal text-muted-foreground">Å</th>
                        {result.names.map((name, j) => (
                          <th
                            key={result.ids[j]}
                            title={name}
                            className="px-1 py-0.5 font-medium text-muted-foreground"
                          >
                            {shortLabel(name)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.names.map((rowName, i) => (
                        <tr key={result.ids[i]}>
                          <td
                            title={rowName}
                            className="whitespace-nowrap px-1 py-0.5 text-left font-medium text-muted-foreground"
                          >
                            {shortLabel(rowName)}
                          </td>
                          {result.rmsdMatrix[i].map((val, j) => {
                            const isDiag = i === j
                            const style = rmsdCellStyle(val, isDiag, result.maxRmsd)
                            const isHovered = hoveredPair?.i === i && hoveredPair?.j === j
                            return (
                              <td key={`${i}-${j}`} className="p-0.5">
                                <button
                                  type="button"
                                  disabled={isDiag || val === null}
                                  onMouseEnter={() => setHoveredPair({ i, j })}
                                  onMouseLeave={() => setHoveredPair(null)}
                                  onClick={() => handleSuperposePair(i, j)}
                                  style={{ backgroundColor: style.bg }}
                                  className={cn(
                                    'w-full min-w-[34px] rounded px-1 py-1 font-mono text-[9.5px] transition-all',
                                    style.text,
                                    !isDiag && val !== null && 'cursor-pointer hover:ring-1 hover:ring-violet-500',
                                    isHovered && !isDiag && 'ring-1 ring-violet-500',
                                  )}
                                >
                                  {isDiag ? '—' : val !== null ? val.toFixed(2) : 'N/A'}
                                </button>
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {hoveredPair && hoveredPair.i !== hoveredPair.j && (
                  <div className="text-[9.5px] text-muted-foreground">
                    {result.names[hoveredPair.i]} ↔ {result.names[hoveredPair.j]}:{' '}
                    <span className="font-mono font-medium text-foreground">
                      {result.rmsdMatrix[hoveredPair.i][hoveredPair.j]?.toFixed(2) ?? 'N/A'} Å
                    </span>{' '}
                    ({result.matchedMatrix[hoveredPair.i][hoveredPair.j]} Cα)
                  </div>
                )}

                {statusMsg && (
                  <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-700 dark:text-emerald-300">
                    {statusMsg}
                  </div>
                )}
              </div>

              {/* 结合口袋体积与配体接触差异表 */}
              <div className="space-y-1">
                <div className="flex items-center gap-1 text-[10px] font-medium text-foreground/80">
                  <Layers className="h-3 w-3 text-violet-500" />
                  <span>{t({ zh: '结合口袋与配体接触对比', en: 'Binding Pocket & Ligand Contact Comparison' })}</span>
                </div>
                <div className="overflow-x-auto rounded border border-border/60">
                  <table className="w-full border-collapse text-[10px]">
                    <thead>
                      <tr className="border-b border-border/50 bg-muted/40 text-left text-[9px] text-muted-foreground">
                        <th className="px-1.5 py-1 font-medium">{t({ zh: '结构', en: 'Struct' })}</th>
                        <th className="px-1.5 py-1 font-medium">{t({ zh: '配体 / 接触', en: 'Lig / Cont' })}</th>
                        <th className="px-1.5 py-1 font-medium">{t({ zh: '主口袋 Å³', en: 'Pocket Å³' })}</th>
                        <th className="px-1.5 py-1 font-medium">{t({ zh: '疏水', en: 'Hydro' })}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {result.pockets.map((p) => (
                        <tr
                          key={p.structureId}
                          onClick={() => handleFocusPocket(p.structureId, p.topPocketSelectExpr)}
                          className="cursor-pointer hover:bg-muted/40"
                          title={t({ zh: '点击激活结构并聚焦主口袋', en: 'Click to activate & zoom top pocket' })}
                        >
                          <td className="px-1.5 py-1 font-medium text-foreground">
                            <div>{shortLabel(p.name)}</div>
                            <div className="font-mono text-[8.5px] text-muted-foreground">{p.residueCount} res</div>
                          </td>
                          <td className="px-1.5 py-1 font-mono text-[9.5px]">
                            {p.ligandCount > 0 ? (
                              <>
                                <span className="text-foreground">{p.ligandNames.join(',')}</span>
                                <span className="ml-1 text-muted-foreground">({p.ligandContactCount})</span>
                              </>
                            ) : (
                              <span className="text-muted-foreground">Apo (0)</span>
                            )}
                          </td>
                          <td className="px-1.5 py-1 font-mono text-[9.5px]">
                            {p.topPocketVolume > 0 ? (
                              <span
                                className={cn(
                                  p.topPocketDruggability === 'high'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : p.topPocketDruggability === 'moderate'
                                      ? 'text-amber-600 dark:text-amber-400'
                                      : 'text-foreground',
                                )}
                              >
                                {p.topPocketVolume}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="px-1.5 py-1 font-mono text-[9.5px] text-muted-foreground">
                            {p.topPocketVolume > 0 ? `${Math.round(p.topPocketHydrophobic * 100)}%` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

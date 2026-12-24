'use client'

// 全蛋白分子内/界面二硫键、盐桥与 π-π 堆积网络 3D 可视化与一键筛选统计面板
import { useEffect, useMemo } from 'react'
import { Crosshair, Download, Eye, EyeOff, FileImage, Link2, Sparkles, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { useClashStore } from '@/lib/molecular/clash-store'
import {
  computeStabilizingNetwork,
  exportStabilizingNetCsv,
  filterStabilizingInteractions,
  getInteractionAtomIndices,
  useStabilizingNetStore,
  type StabilizingScope,
  type StabilizingType,
} from '@/lib/molecular/stabilizing-net'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'
import { SectionTitle } from '../LeftPanel'

const TYPE_META: Record<StabilizingType, { zh: string; en: string; dot: string; activeCls: string }> = {
  disulfide: {
    zh: '二硫键',
    en: 'S–S',
    dot: 'bg-yellow-500',
    activeCls: 'border-yellow-500/60 bg-yellow-500/12 text-yellow-700 dark:text-yellow-300',
  },
  salt_bridge: {
    zh: '盐桥',
    en: 'Salt',
    dot: 'bg-purple-500',
    activeCls: 'border-purple-500/60 bg-purple-500/12 text-purple-700 dark:text-purple-300',
  },
  pi_stack: {
    zh: 'π-π',
    en: 'π-π',
    dot: 'bg-cyan-500',
    activeCls: 'border-cyan-500/60 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
  },
}

const SCOPE_OPTIONS: Array<{ id: StabilizingScope; zh: string; en: string }> = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'intra', zh: '链内', en: 'Intra' },
  { id: 'inter', zh: '界面', en: 'Inter' },
]

export function StabilizingNetSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const setSelection = useMolStore(s => s.setSelection)
  const appendLog = useMolStore(s => s.appendLog)
  const addRep = useMolStore(s => s.addRep)
  const applyColor = useMolStore(s => s.applyColor)

  const report = useStabilizingNetStore(s => s.report)
  const visible3D = useStabilizingNetStore(s => s.visible3D)
  const typeFilter = useStabilizingNetStore(s => s.typeFilter)
  const scopeFilter = useStabilizingNetStore(s => s.scopeFilter)
  const setReport = useStabilizingNetStore(s => s.setReport)
  const setVisible3D = useStabilizingNetStore(s => s.setVisible3D)
  const toggleType = useStabilizingNetStore(s => s.toggleType)
  const setScopeFilter = useStabilizingNetStore(s => s.setScopeFilter)
  const clear = useStabilizingNetStore(s => s.clear)

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  const activeReport = report && report.structureId === activeId ? report : null

  const filtered = useMemo(() => {
    if (!activeReport) return []
    return filterStabilizingInteractions(activeReport, typeFilter, scopeFilter)
  }, [activeReport, typeFilter, scopeFilter])

  // 同步 3D 引擎叠加层
  useEffect(() => {
    if (!activeReport || !visible3D || filtered.length === 0) {
      engineRef.current?.setInteractionNetOverlay(null)
    } else {
      engineRef.current?.setInteractionNetOverlay(filtered)
    }
  }, [activeReport, visible3D, filtered])

  if (!data || !activeId) return null

  const runScan = () => {
    const res = computeStabilizingNetwork(data)
    setReport(res, true)
    const msg = tt({
      zh: `稳定化网络扫描完成（${res.ms}ms）：共 ${res.counts.total} 组（S–S ${res.counts.disulfide} · 盐桥 ${res.counts.salt_bridge} · π-π ${res.counts.pi_stack} · 界面 ${res.counts.inter}）`,
      en: `Stabilizing network (${res.ms}ms): ${res.counts.total} total (S–S ${res.counts.disulfide} · Salt ${res.counts.salt_bridge} · π-π ${res.counts.pi_stack} · Inter ${res.counts.inter})`,
    })
    appendLog('out', msg)
    toast.success(msg)
  }

  const focusResidues = (resIndices: number[]) => {
    const idxs: number[] = []
    for (const ri of resIndices) {
      const r = data.residues[ri]
      if (!r) continue
      for (let i = r.start; i < r.end; i++) idxs.push(i)
    }
    if (!idxs.length) return
    setSelection(activeId, idxs)
    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }], { buffer: 5.5 })
  }

  const showSticksForFiltered = () => {
    const idxs = getInteractionAtomIndices(data, filtered)
    if (!idxs.length) return
    setSelection(activeId, idxs)
    addRep(activeId, { type: 'sticks', selection: 'sele' })
    applyColor('element')
    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }], { buffer: 6 })
    toast.success(tt({
      zh: `已为筛选的 ${filtered.length} 组相互作用显示棍状侧链`,
      en: `Displayed sticks for ${filtered.length} filtered interactions`,
    }))
  }

  return (
    <div className="pt-1">
      <SectionTitle>{t({ zh: '稳定化相互作用网络 (S–S / 盐桥 / π-π)', en: 'Stabilizing network (S–S / Salt / π-π)' })}</SectionTitle>
      <div className="space-y-2 px-3">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={runScan}
            className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/20"
          >
            <Link2 className="h-3.5 w-3.5" />
            {activeReport
              ? t({ zh: '重新扫描网络', en: 'Rescan network' })
              : t({ zh: '扫描二硫键 / 盐桥 / π-π', en: 'Scan S–S / Salt / π-π' })}
          </button>
          {activeReport && (
            <>
              <button
                type="button"
                onClick={() => setVisible3D(!visible3D)}
                className={cn(
                  'flex h-7 w-7 items-center justify-center rounded-md border transition',
                  visible3D
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:text-foreground',
                )}
                title={t({ zh: visible3D ? '隐藏 3D 连线' : '显示 3D 连线', en: visible3D ? 'Hide 3D overlay' : 'Show 3D overlay' })}
              >
                {visible3D ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  clear()
                  engineRef.current?.setInteractionNetOverlay(null)
                }}
                className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition hover:bg-accent hover:text-foreground"
                title={t({ zh: '清除结果', en: 'Clear' })}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>

        {activeReport && (
          <div className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-2">
            {/* 类型筛选 KPI 卡片（点击切换显隐） */}
            <div className="grid grid-cols-3 gap-1">
              {(['disulfide', 'salt_bridge', 'pi_stack'] as StabilizingType[]).map(tp => {
                const meta = TYPE_META[tp]
                const on = typeFilter[tp]
                const cnt = activeReport.counts[tp]
                return (
                  <button
                    key={tp}
                    type="button"
                    onClick={() => toggleType(tp)}
                    className={cn(
                      'flex flex-col items-center rounded border px-1 py-1 text-center transition',
                      on ? meta.activeCls : 'border-border/60 bg-background/50 text-muted-foreground opacity-55',
                    )}
                  >
                    <span className="flex items-center gap-1 text-[9px] font-medium">
                      <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} />
                      {t({ zh: meta.zh, en: meta.en })}
                    </span>
                    <span className="font-mono text-[11px] font-bold tabular-nums">{cnt}</span>
                  </button>
                )
              })}
            </div>

            {/* 范围筛选：全部 / 链内 / 界面 */}
            <div className="flex items-center gap-1">
              {SCOPE_OPTIONS.map(opt => {
                const cnt = opt.id === 'all' ? activeReport.counts.total : activeReport.counts[opt.id]
                const active = scopeFilter === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setScopeFilter(opt.id)}
                    className={cn(
                      'flex h-5 flex-1 items-center justify-center rounded border text-[9px] font-medium transition',
                      active
                        ? 'border-primary/50 bg-primary/12 text-primary'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t({ zh: opt.zh, en: opt.en })} ({cnt})
                  </button>
                )
              })}
            </div>

            {/* 联动操作栏 */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={showSticksForFiltered}
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 text-[9.5px] font-medium text-primary transition hover:bg-primary/20 disabled:opacity-40"
              >
                <Sparkles className="h-3 w-3" />
                {t({ zh: `显示侧链 (${filtered.length})`, en: `Show sticks (${filtered.length})` })}
              </button>
              <button
                type="button"
                disabled={filtered.length === 0}
                onClick={() => {
                  const exp = exportStabilizingNetCsv(activeReport, filtered)
                  toast.success(tt({
                    zh: `已导出 ${exp.rows} 组相互作用：${exp.filename}`,
                    en: `Exported ${exp.rows} interactions: ${exp.filename}`,
                  }))
                }}
                className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground disabled:opacity-40"
              >
                <Download className="h-3 w-3" />
                CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? null
                  const clashState = useClashStore.getState()
                  const cachedClash = clashState.report?.structureId === activeId ? clashState.report : null
                  const fig = buildCompositeFigureSvg(data, {
                    title: `${data.name} — Stabilizing Interaction Network`,
                    viewportImage,
                    stabilizingNet: activeReport,
                    clashReport: cachedClash,
                  })
                  const safeName = (data.name || 'structure').replace(/[^a-zA-Z0-9._-]+/g, '_')
                  const filename = `${safeName}_fig1_stabilizing_net.svg`
                  const blob = new Blob([fig.svg], { type: 'image/svg+xml;charset=utf-8' })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  a.href = url
                  a.download = filename
                  a.click()
                  setTimeout(() => URL.revokeObjectURL(url), 1000)
                  toast.success(tt({
                    zh: `已导出 4 面板出版级矢量图：${filename}`,
                    en: `Exported 4-panel publication SVG: ${filename}`,
                  }))
                }}
                className="flex h-6 items-center justify-center gap-1 rounded border border-border bg-background px-2 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                title={t({ zh: '导出含 3D 视口、稳定化网络分布、拉氏图+MolProbity 的 4 面板出版级 SVG', en: 'Export 4-panel publication SVG with 3D view, stabilizing network & Ramachandran/MolProbity' })}
              >
                <FileImage className="h-3 w-3" />
                SVG
              </button>
            </div>

            {/* 相互作用明细列表（最多显示前 50 条） */}
            {filtered.length === 0 ? (
              <div className="py-2 text-center text-[9.5px] text-muted-foreground">
                {t({ zh: '当前筛选条件下无匹配相互作用', en: 'No interactions match current filter' })}
              </div>
            ) : (
              <div className="max-h-40 space-y-0.5 overflow-y-auto pr-0.5">
                {filtered.slice(0, 50).map(it => {
                  const meta = TYPE_META[it.type]
                  return (
                    <button
                      key={it.id}
                      type="button"
                      onClick={() => focusResidues([it.resA, it.resB])}
                      className="flex w-full items-center justify-between gap-1.5 rounded border border-transparent bg-background/70 px-1.5 py-1 text-left text-[9.5px] transition hover:border-primary/40 hover:bg-primary/5"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', meta.dot)} />
                        <span className="truncate font-mono font-medium text-foreground">
                          {it.resLabelA} ↔ {it.resLabelB}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1 font-mono text-[8.5px] text-muted-foreground">
                        {it.scope === 'inter' && (
                          <span className="rounded bg-amber-500/15 px-1 text-amber-700 dark:text-amber-300">
                            {t({ zh: '界面', en: 'int' })}
                          </span>
                        )}
                        {it.piMode && (
                          <span>{it.piMode === 'parallel' ? '∥' : '⊥'}{it.angle !== undefined ? `${Math.round(it.angle)}°` : ''}</span>
                        )}
                        <span className="font-semibold text-foreground">{it.distance.toFixed(2)}Å</span>
                        <Crosshair className="h-2.5 w-2.5 opacity-60" />
                      </span>
                    </button>
                  )
                })}
                {filtered.length > 50 && (
                  <div className="pt-1 text-center text-[8.5px] text-muted-foreground">
                    {t({ zh: `仅显示前 50 / ${filtered.length} 条，导出 CSV 查看全部`, en: `Showing top 50 of ${filtered.length}; export CSV for full list` })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

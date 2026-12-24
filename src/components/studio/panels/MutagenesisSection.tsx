'use client'

// 交互式点突变与 χ1 Rotamer Clash 预检面板（AnalysisPanel 子区块）
// 支持选中残基一键填入、20 种氨基酸快速切换、全部 χ1 旋转异构体实时 3D 预览与碰撞/氢键得失对比、突变体 PDB 导出
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Crosshair, Download, Dna, AlertTriangle, CheckCircle2, Trash2, Sparkles, Plus, Layers, X } from 'lucide-react'
import { toast } from 'sonner'
import { useMolStore, dataRegistry, engineRef } from '@/lib/molecular/store'
import {
  computeMutantOverlayGeometry,
  buildMutantPdbText,
  useMutationStore,
} from '@/lib/molecular/mutation'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

const AA_LIST: Array<{ code1: string; code3: string; group: 'hydro' | 'arom' | 'polar' | 'pos' | 'neg' | 'spec' }> = [
  { code1: 'A', code3: 'ALA', group: 'hydro' },
  { code1: 'V', code3: 'VAL', group: 'hydro' },
  { code1: 'I', code3: 'ILE', group: 'hydro' },
  { code1: 'L', code3: 'LEU', group: 'hydro' },
  { code1: 'M', code3: 'MET', group: 'hydro' },
  { code1: 'F', code3: 'PHE', group: 'arom' },
  { code1: 'Y', code3: 'TYR', group: 'arom' },
  { code1: 'W', code3: 'TRP', group: 'arom' },
  { code1: 'S', code3: 'SER', group: 'polar' },
  { code1: 'T', code3: 'THR', group: 'polar' },
  { code1: 'N', code3: 'ASN', group: 'polar' },
  { code1: 'Q', code3: 'GLN', group: 'polar' },
  { code1: 'K', code3: 'LYS', group: 'pos' },
  { code1: 'R', code3: 'ARG', group: 'pos' },
  { code1: 'H', code3: 'HIS', group: 'pos' },
  { code1: 'D', code3: 'ASP', group: 'neg' },
  { code1: 'E', code3: 'GLU', group: 'neg' },
  { code1: 'G', code3: 'GLY', group: 'spec' },
  { code1: 'P', code3: 'PRO', group: 'spec' },
  { code1: 'C', code3: 'CYS', group: 'spec' },
]

const GROUP_DOT: Record<string, string> = {
  hydro: 'bg-amber-400',
  arom: 'bg-violet-400',
  polar: 'bg-emerald-400',
  pos: 'bg-sky-500',
  neg: 'bg-rose-500',
  spec: 'bg-slate-400',
}

export function MutagenesisSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const selection = useMolStore(s => s.selection)
  const setSelection = useMolStore(s => s.setSelection)
  const focusSelection = useMolStore(s => s.focusSelection)
  const appendLog = useMolStore(s => s.appendLog)

  const mutStore = useMutationStore()
  const [open, setOpen] = useState(false)
  const [chain, setChain] = useState('')
  const [resSeqStr, setResSeqStr] = useState('')
  const [targetAa, setTargetAa] = useState('ALA')

  const data = activeId ? dataRegistry.get(activeId) ?? null : null
  const proteinChains = useMemo(
    () => (data ? data.chains.filter(c => c.type === 'protein').map(c => c.id) : []),
    [data],
  )

  // 默认填入第一条蛋白链的第一个残基
  useEffect(() => {
    if (!data || !proteinChains.length) return
    if (!chain || !proteinChains.includes(chain)) {
      const c0 = proteinChains[0]
      setChain(c0)
      const firstRes = data.residues.find(r => r.polymer && r.chain === c0)
      if (firstRes) setResSeqStr(String(firstRes.seq))
    }
  }, [data, proteinChains, chain])

  const currentWt = useMemo(() => {
    if (!data || !chain) return null
    const num = Number(resSeqStr)
    if (!Number.isFinite(num)) return null
    return data.residues.find(r => r.polymer && r.chain === chain && r.seq === num) ?? null
  }, [data, chain, resSeqStr])

  const pickFromSelection = useCallback(() => {
    if (!data || selection.structureId !== activeId || !selection.indices.length) {
      toast.info(tt({ zh: '请先在 3D 视口或序列栏点击选中一个残基', en: 'Select a residue in 3D or sequence bar first' }))
      return
    }
    const ri = data.atomResidue[selection.indices[0]]
    const r = data.residues[ri]
    if (!r || !r.polymer) {
      toast.info(tt({ zh: '所选原子不属于蛋白残基', en: 'Selected atom is not a protein residue' }))
      return
    }
    setChain(r.chain)
    setResSeqStr(String(r.seq))
    toast.success(tt({ zh: `已填入 ${r.chain}:${r.name}${r.seq}`, en: `Loaded ${r.chain}:${r.name}${r.seq}` }))
  }, [data, activeId, selection])

  const runMutation = useCallback((toRes3: string, shouldFocus = false) => {
    if (!data || !activeId) return
    const num = Number(resSeqStr)
    if (!chain || !Number.isFinite(num)) {
      toast.error(tt({ zh: '请输入有效的链与残基编号', en: 'Enter a valid chain and residue number' }))
      return
    }
    setTargetAa(toRes3)
    const out = computeMutantOverlayGeometry(data, { chain, resSeq: num, toRes: toRes3 })
    if ('error' in out) {
      toast.error(out.error)
      return
    }
    mutStore.setMutation(activeId, out.result, out.rotamers, 0)
    const comboOverlays = (mutStore.structureId === activeId ? mutStore.combo : [])
      .filter(e => e.siteKey !== `${out.result.chain.toUpperCase()}:${out.result.resSeq}`)
      .map(e => e.rotamer.overlay)
    engineRef.current?.setMutantOverlay([...comboOverlays, out.overlay])
    const chiStr = out.result.bestRotamerChi2Deg !== null
      ? `χ1=${out.result.bestRotamerChi1Deg ?? '—'}°/χ2=${out.result.bestRotamerChi2Deg}°`
      : `χ1=${out.result.bestRotamerChi1Deg ?? '—'}°`
    appendLog('out', tt({
      zh: `点突变 ${out.result.mutationLabel}：评估 ${out.result.rotamersEvaluated} 个构象，最优 ${chiStr}，经验 ΔΔG=${out.result.estimatedDdG >= 0 ? '+' : ''}${out.result.estimatedDdG} kcal/mol，碰撞 ${out.result.clashCount}`,
      en: `Mutation ${out.result.mutationLabel}: evaluated ${out.result.rotamersEvaluated} rotamers, best ${chiStr}, est. ΔΔG=${out.result.estimatedDdG >= 0 ? '+' : ''}${out.result.estimatedDdG} kcal/mol, clashes ${out.result.clashCount}`,
    }))
    if (shouldFocus) {
      const targetRes = data.residues.find(r => r.polymer && r.chain === chain && r.seq === num)
      if (targetRes) {
        const idx: number[] = []
        for (let a = targetRes.atomStart; a < targetRes.atomEnd; a++) idx.push(a)
        setSelection(activeId, idx)
        focusSelection()
      }
    }
  }, [data, activeId, chain, resSeqStr, mutStore, appendLog, setSelection, focusSelection])

  const handleSelectRotamer = useCallback((idx: number) => {
    const rot = mutStore.rotamers[idx]
    if (!rot) return
    mutStore.selectRotamer(idx)
    const activeSite = mutStore.result ? `${mutStore.result.chain.toUpperCase()}:${mutStore.result.resSeq}` : ''
    const others = mutStore.combo.filter(e => e.siteKey !== activeSite).map(e => e.rotamer.overlay)
    engineRef.current?.setMutantOverlay([...others, rot.overlay])
  }, [mutStore])

  const handleAddToCombo = useCallback(() => {
    if (!activeId || !mutStore.result || !mutStore.rotamers.length) return
    const activeRot = mutStore.rotamers[mutStore.activeRotamerIdx] ?? mutStore.rotamers[0]
    mutStore.addToCombo(activeId, mutStore.result, activeRot)
    const nextCombo = useMutationStore.getState().combo
    engineRef.current?.setMutantOverlay(nextCombo.map(e => e.rotamer.overlay))
    toast.success(tt({
      zh: `已将 ${mutStore.result.mutationLabel} 加入组合（共 ${nextCombo.length} 位点）`,
      en: `Added ${mutStore.result.mutationLabel} to combo (${nextCombo.length} sites)`,
    }))
  }, [activeId, mutStore])

  const handleRemoveFromCombo = useCallback((siteKey: string) => {
    mutStore.removeFromCombo(siteKey)
    const nextCombo = useMutationStore.getState().combo
    engineRef.current?.setMutantOverlay(nextCombo.length ? nextCombo.map(e => e.rotamer.overlay) : null)
  }, [mutStore])

  const handleDownloadComboPdb = useCallback(() => {
    if (!data || !mutStore.combo.length) return
    const pdbText = buildMutantPdbText(data, mutStore.combo.map(e => e.rotamer.overlay))
    const blob = new Blob([pdbText], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${data.name.replace(/\.[^.]+$/, '')}_combo_${mutStore.combo.length}mut.pdb`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(tt({ zh: `已导出 ${mutStore.combo.length} 位点组合突变体 PDB`, en: `Exported ${mutStore.combo.length}-site combo mutant PDB` }))
  }, [data, mutStore])

  const handleClear = useCallback(() => {
    mutStore.clear()
    engineRef.current?.setMutantOverlay(null)
  }, [mutStore])

  const handleDownloadPdb = useCallback(() => {
    if (!data || !mutStore.result || !mutStore.rotamers.length) return
    const activeRot = mutStore.rotamers[mutStore.activeRotamerIdx] ?? mutStore.rotamers[0]
    const pdbText = buildMutantPdbText(data, [activeRot.overlay])
    const blob = new Blob([pdbText], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${data.name.replace(/\.[^.]+$/, '')}_${mutStore.result.mutationLabel.replace(/:/g, '_')}_rot${activeRot.rank}.pdb`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(tt({ zh: '已导出突变体 PDB 文件', en: 'Exported mutant PDB file' }))
  }, [data, mutStore])

  if (!data || !proteinChains.length) return null

  const hasResult = mutStore.structureId === activeId && mutStore.result !== null && mutStore.rotamers.length > 0
  const res = hasResult ? mutStore.result! : null
  const activeRot = hasResult ? (mutStore.rotamers[mutStore.activeRotamerIdx] ?? mutStore.rotamers[0]) : null

  return (
    <div className="mx-2 mt-2 rounded-lg border border-border bg-card/60">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center justify-between px-2.5 py-2 text-left transition hover:bg-accent/50"
      >
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <Dna className="h-3.5 w-3.5 text-pink-500" />
          {t({ zh: '点突变与 Rotamer Clash 预检', en: 'Mutagenesis & Rotamer Explorer' })}
        </span>
        {res && (
          <span className="rounded bg-pink-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-pink-600 dark:text-pink-400">
            {res.mutationLabel}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2.5 border-t border-border/70 px-2.5 py-2.5">
          {/* 位点输入 + 从选中填入 */}
          <div className="flex items-center gap-1.5">
            <select
              value={chain}
              onChange={e => setChain(e.target.value)}
              aria-label={t({ zh: '选择链', en: 'Chain' })}
              className="h-7 w-14 rounded-md border border-border bg-background px-1.5 font-mono text-[11px] text-foreground"
            >
              {proteinChains.map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <input
              type="number"
              value={resSeqStr}
              onChange={e => setResSeqStr(e.target.value)}
              placeholder={t({ zh: '残基号', en: 'ResSeq' })}
              className="h-7 w-20 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground"
            />
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
              {currentWt ? `WT: ${currentWt.name}` : t({ zh: '未找到', en: 'N/A' })}
            </span>
            <button
              type="button"
              onClick={pickFromSelection}
              title={t({ zh: '填入当前 3D 选中的残基', en: 'Use currently selected residue' })}
              className="flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
            >
              <Crosshair className="h-3 w-3" />
              {t({ zh: '取选中', en: 'Pick' })}
            </button>
          </div>

          {/* 20 种氨基酸快速突变网格 */}
          <div>
            <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
              <span>{t({ zh: '点击目标氨基酸即时预览 3D 侧链与碰撞', en: 'Click target AA for live 3D rotamer & clash preview' })}</span>
            </div>
            <div className="grid grid-cols-5 gap-1">
              {AA_LIST.map(aa => {
                const isWt = currentWt?.name.toUpperCase() === aa.code3
                const isActive = hasResult && res?.mutResName === aa.code3 && res?.chain === chain && String(res?.resSeq) === resSeqStr
                return (
                  <button
                    key={aa.code3}
                    type="button"
                    onClick={() => runMutation(aa.code3, !hasResult)}
                    title={`${aa.code3} (${aa.code1})`}
                    className={cn(
                      'flex h-7 items-center justify-center gap-1 rounded border font-mono text-[10px] transition',
                      isActive
                        ? 'border-pink-500 bg-pink-500/15 font-bold text-pink-600 dark:text-pink-300'
                        : isWt
                          ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-background/80 text-foreground hover:border-primary/50 hover:bg-accent',
                    )}
                  >
                    <span className={cn('h-1.5 w-1.5 rounded-full', GROUP_DOT[aa.group])} />
                    <span>{aa.code1}</span>
                    <span className="text-[8.5px] opacity-60">{aa.code3.slice(0, 1) + aa.code3.slice(1).toLowerCase()}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 突变评估结果 + χ1 Rotamer 切换器 */}
          {res && activeRot && (
            <div className="space-y-2 rounded-md border border-border/80 bg-background/70 p-2">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  {activeRot.severeClashCount > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  ) : activeRot.clashCount > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  )}
                  <span className="font-mono text-xs font-bold text-foreground">{res.mutationLabel}</span>
                  <span className="rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">
                    {res.burialState === 'buried'
                      ? t({ zh: '深埋', en: 'Buried' })
                      : res.burialState === 'partially_buried'
                        ? t({ zh: '半埋', en: 'Partial' })
                        : t({ zh: '暴露', en: 'Exposed' })}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      const targetRes = data.residues.find(r => r.polymer && r.chain === res.chain && r.seq === res.resSeq)
                      if (targetRes) {
                        const idx: number[] = []
                        for (let a = targetRes.atomStart; a < targetRes.atomEnd; a++) idx.push(a)
                        setSelection(activeId!, idx)
                        focusSelection()
                      }
                    }}
                    title={t({ zh: '聚焦突变位点', en: 'Focus mutation site' })}
                    className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:border-primary/50 hover:text-primary"
                  >
                    <Crosshair className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={handleAddToCombo}
                    title={t({ zh: '加入多点组合突变叠层', en: 'Add site to multi-mutant combo' })}
                    className="flex h-6 items-center gap-0.5 rounded border border-pink-500/40 bg-pink-500/10 px-1.5 text-[9.5px] font-medium text-pink-600 transition hover:bg-pink-500/20 dark:text-pink-300"
                  >
                    <Plus className="h-2.5 w-2.5" />
                    {t({ zh: '组合', en: 'Combo' })}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPdb}
                    title={t({ zh: '导出当前 Rotamer 突变体 PDB', en: 'Export mutant PDB with active rotamer' })}
                    className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:border-primary/50 hover:text-primary"
                  >
                    <Download className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={handleClear}
                    title={t({ zh: '清除 3D 突变侧链叠加', en: 'Clear 3D mutant overlay' })}
                    className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground hover:border-destructive/50 hover:text-destructive"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>

              {/* 理化变化 4 联 KPI（含经验 ΔΔG 估算） */}
              <div className="grid grid-cols-4 gap-1 text-center font-mono text-[9.5px]">
                <div className="rounded bg-muted/60 px-1 py-1">
                  <div className="text-[8px] text-muted-foreground">ΔΔG</div>
                  <div className={cn(
                    'font-bold',
                    activeRot.estimatedDdG > 2.0 ? 'text-rose-500' : activeRot.estimatedDdG > 0.8 ? 'text-amber-500' : activeRot.estimatedDdG < -0.3 ? 'text-emerald-500' : 'text-foreground',
                  )}>
                    {activeRot.estimatedDdG >= 0 ? `+${activeRot.estimatedDdG}` : activeRot.estimatedDdG}
                  </div>
                </div>
                <div className="rounded bg-muted/60 px-1 py-1">
                  <div className="text-[8px] text-muted-foreground">ΔVol</div>
                  <div className="font-semibold">{res.deltaVolumeA3 > 0 ? `+${res.deltaVolumeA3}` : res.deltaVolumeA3}</div>
                </div>
                <div className="rounded bg-muted/60 px-1 py-1">
                  <div className="text-[8px] text-muted-foreground">ΔQ</div>
                  <div className="font-semibold">{res.deltaCharge > 0 ? `+${res.deltaCharge}` : res.deltaCharge}</div>
                </div>
                <div className="rounded bg-muted/60 px-1 py-1">
                  <div className="text-[8px] text-muted-foreground">ΔKD</div>
                  <div className="font-semibold">{res.deltaHydropathy > 0 ? `+${res.deltaHydropathy}` : res.deltaHydropathy}</div>
                </div>
              </div>

              {/* χ1 / χ2 双二面角 Rotamer 切换列表 */}
              <div>
                <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Sparkles className="h-3 w-3 text-pink-500" />
                    {t({
                      zh: `χ1${activeRot.chi2Deg !== null ? '/χ2' : ''} 旋转异构体 (Top ${mutStore.rotamers.length}/${res.rotamersEvaluated})`,
                      en: `χ1${activeRot.chi2Deg !== null ? '/χ2' : ''} Rotamers (Top ${mutStore.rotamers.length}/${res.rotamersEvaluated})`,
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {mutStore.rotamers.map((rot, i) => {
                    const selected = i === mutStore.activeRotamerIdx
                    const badgeTone = rot.severeClashCount > 0
                      ? 'bg-rose-500/20 text-rose-600 dark:text-rose-400'
                      : rot.clashCount > 0
                        ? 'bg-amber-500/20 text-amber-600 dark:text-amber-400'
                        : 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                    return (
                      <button
                        key={rot.rank}
                        type="button"
                        onClick={() => handleSelectRotamer(i)}
                        className={cn(
                          'flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9.5px] transition',
                          selected
                            ? 'border-pink-500 bg-pink-500/15 font-semibold text-foreground'
                            : 'border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground',
                        )}
                      >
                        <span>#{rot.rank}</span>
                        <span>
                          {rot.chi1Deg != null ? `${rot.chi1Deg}°` : '0°'}
                          {rot.chi2Deg != null ? `/${rot.chi2Deg}°` : ''}
                        </span>
                        <span className={cn('rounded px-1 text-[8.5px] font-semibold', badgeTone)}>
                          {rot.clashCount === 0 ? 'OK' : `${rot.clashCount}c`}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 当前 Rotamer 碰撞与氢键/盐桥得失 */}
              <div className="space-y-1 text-[10px]">
                <div className="flex items-center justify-between text-muted-foreground">
                  <span>{t({ zh: '当前构象碰撞', en: 'Active clashes' })}</span>
                  <span className={cn(
                    'font-mono font-semibold',
                    activeRot.severeClashCount > 0 ? 'text-rose-500' : activeRot.clashCount > 0 ? 'text-amber-500' : 'text-emerald-500',
                  )}>
                    {activeRot.clashCount} ({t({ zh: `严重 ${activeRot.severeClashCount}`, en: `severe ${activeRot.severeClashCount}` })})
                    {activeRot.worstOverlapAngstrom > 0 ? ` · max ${activeRot.worstOverlapAngstrom} Å` : ''}
                  </span>
                </div>

                {activeRot.clashes.length > 0 && (
                  <div className="max-h-24 space-y-0.5 overflow-y-auto rounded border border-border/60 bg-card/80 p-1.5 font-mono text-[9.5px]">
                    {activeRot.clashes.slice(0, 6).map((c, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-1">
                        <span className="truncate text-foreground">{c.selfAtom} ↔ {c.partnerResidue}:{c.partnerAtom}</span>
                        <span className={cn('shrink-0', c.severe ? 'font-semibold text-rose-500' : 'text-amber-500')}>
                          {c.distance} Å (−{c.overlap})
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {(activeRot.lostInteractions.length > 0 || activeRot.gainedInteractions.length > 0) && (
                  <div className="space-y-0.5 pt-0.5 font-mono text-[9.5px]">
                    {activeRot.lostInteractions.slice(0, 4).map((x, idx) => (
                      <div key={`l-${idx}`} className="text-rose-600 dark:text-rose-400">
                        − {t({ zh: '丢失', en: 'Lost' })} {x.kind} · {x.partnerResidue}:{x.partnerAtom} ({x.distance} Å)
                      </div>
                    ))}
                    {activeRot.gainedInteractions.slice(0, 4).map((x, idx) => (
                      <div key={`g-${idx}`} className="text-emerald-600 dark:text-emerald-400">
                        + {t({ zh: '新增', en: 'Gained' })} {x.kind} · {x.partnerResidue}:{x.partnerAtom} ({x.distance} Å)
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 多点组合突变叠加面板 */}
          {mutStore.structureId === activeId && mutStore.combo.length > 0 && (() => {
            const totalDdG = Number(mutStore.combo.reduce((s, e) => s + e.rotamer.estimatedDdG, 0).toFixed(2))
            const totalVol = mutStore.combo.reduce((s, e) => s + e.result.deltaVolumeA3, 0)
            const totalQ = Number(mutStore.combo.reduce((s, e) => s + e.result.deltaCharge, 0).toFixed(1))
            return (
              <div className="space-y-1.5 rounded-md border border-pink-500/35 bg-pink-500/5 p-2">
                <div className="flex items-center justify-between gap-1">
                  <span className="flex items-center gap-1 text-[10.5px] font-semibold text-foreground">
                    <Layers className="h-3 w-3 text-pink-500" />
                    {t({ zh: `多点组合突变 (${mutStore.combo.length} 位点)`, en: `Multi-Site Combo (${mutStore.combo.length})` })}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={handleDownloadComboPdb}
                      className="flex items-center gap-0.5 rounded border border-pink-500/40 bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-pink-600 transition hover:bg-pink-500/10 dark:text-pink-300"
                    >
                      <Download className="h-2.5 w-2.5" />
                      PDB
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        mutStore.clearCombo()
                        engineRef.current?.setMutantOverlay(activeRot ? activeRot.overlay : null)
                      }}
                      className="rounded px-1 py-0.5 text-[9px] text-muted-foreground hover:text-destructive"
                    >
                      {t({ zh: '清空', en: 'Clear' })}
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {mutStore.combo.map(entry => (
                    <span
                      key={entry.siteKey}
                      className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[9.5px] text-foreground"
                    >
                      <span>{entry.result.mutationLabel}</span>
                      <span className="text-[8.5px] text-muted-foreground">
                        ({entry.rotamer.estimatedDdG >= 0 ? '+' : ''}{entry.rotamer.estimatedDdG})
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRemoveFromCombo(entry.siteKey)}
                        className="text-muted-foreground hover:text-destructive"
                        aria-label="remove"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex items-center justify-between font-mono text-[9.5px] text-muted-foreground">
                  <span>
                    ΣΔΔG:{' '}
                    <strong className={cn(totalDdG > 2.5 ? 'text-rose-500' : totalDdG < -0.3 ? 'text-emerald-500' : 'text-foreground')}>
                      {totalDdG >= 0 ? `+${totalDdG}` : totalDdG} kcal/mol
                    </strong>
                  </span>
                  <span>ΣΔVol {totalVol >= 0 ? `+${totalVol}` : totalVol}Å³ · ΣΔQ {totalQ >= 0 ? `+${totalQ}` : totalQ}</span>
                </div>
              </div>
            )
          })()}
        </div>
      )}
    </div>
  )
}

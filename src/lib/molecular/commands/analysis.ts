// 结构分析命令域：pae / plddt / bfactor / dca / rmsf / net / disulfide / saltbridge / pipi
import { useMolStore, engineRef, dataRegistry } from '../store'
import type { StructureData } from '../parser'
import { computeBfactorProfile, exportBfactorCsv, residuesToAtomIndices } from '../bfactor-profile'
import { computeEnsembleRmsf, computeMultiStructureRmsf, computePairwiseDca, exportRmsdCsv, useRmsdStore, writeRmsdToStructure } from '../rmsd-profile'
import { computeStabilizingNetwork, exportStabilizingNetCsv, filterStabilizingInteractions, getInteractionAtomIndices, useStabilizingNetStore } from '../stabilizing-net'
import { computeChainInterfacePae, computeInterDomainPae, detectAlphaFoldAccession, detectPaeDomains, extractPaeChains, fetchPaeForAccession, getCachedPae, PAE_DOMAIN_PALETTE, setCachedPae, type PaeMatrix } from '../pae'
import { toast } from 'sonner'
import { tt } from '@/i18n'
import { clampNum, type CommandContext } from './types'

const ANALYSIS_CMDS = new Set(['pae', 'plddt', 'bfactor', 'flexibility', 'dca', 'rmsf', 'net', 'stabilize', 'disulfide', 'saltbridge', 'pipi'])

export function tryRunAnalysisCommand(ctx: CommandContext): boolean {
  if (!ANALYSIS_CMDS.has(ctx.cmd)) return false
  const { parts, cmd, ok, err } = ctx
  const run = (): void => {
  if (cmd === 'pae') {
    // AlphaFold PAE 自动结构域划分、域分色、选区与视角聚焦
    const s = useMolStore.getState()
    const sub = (parts[1] ?? 'color').toLowerCase()

    if (sub === 'reset' || sub === 'off' || sub === 'clear') {
      if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
      s.resetColors('structure')
      return ok(tt({ zh: '已重置 PAE 结构域着色', en: 'PAE domain coloring reset' }))
    }

    if (!s.activeId) return err(tt({ zh: '没有加载结构（可先 load AF-<UniProt编号>）', en: 'No structure loaded (try load AF-<UniProt> first)' }))
    const activeId = s.activeId
    const entry = s.structures.find(st => st.id === activeId)
    const data = dataRegistry.get(activeId)
    if (!entry || !data) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))

    const polymerResidues: number[] = []
    for (let ri = 0; ri < data.residues.length; ri++) {
      if (data.residues[ri].polymer) polymerResidues.push(ri)
    }
    if (!polymerResidues.length) {
      return err(tt({ zh: '当前结构不含蛋白/核酸聚合物残基，无法映射 PAE', en: 'Active structure has no polymer residues to map PAE' }))
    }

    const indicesForRange = (lo: number, hi: number): number[] => {
      const a = Math.max(0, Math.min(lo, hi))
      const b = Math.min(polymerResidues.length - 1, Math.max(lo, hi))
      const out: number[] = []
      for (let k = a; k <= b; k++) {
        const res = data.residues[polymerResidues[k]]
        if (!res) continue
        for (let i = res.start; i < res.end; i++) out.push(i)
      }
      return out
    }

    const formatRange = (lo: number, hi: number): string => {
      const rStart = data.residues[polymerResidues[Math.max(0, lo)]]
      const rEnd = data.residues[polymerResidues[Math.min(polymerResidues.length - 1, hi)]]
      if (!rStart || !rEnd) return `${lo + 1}-${hi + 1}`
      return rStart.chainId === rEnd.chainId
        ? `${rStart.chainId}:${rStart.resSeq}-${rEnd.resSeq}`
        : `${rStart.chainId}:${rStart.resSeq}-${rEnd.chainId}:${rEnd.resSeq}`
    }

    // 解析参数：支持可选 UniProt 编号、阈值（Å）、最小域长，或 interface 模式的链对
    let mode: 'color' | 'list' | 'fetch' | 'select' | 'zoom' | 'interface' = 'color'
    let argTokens = parts.slice(1)
    if (sub === 'color' || sub === 'domains' || sub === 'split' || sub === 'auto') {
      mode = 'color'
      argTokens = parts.slice(2)
    } else if (sub === 'list' || sub === 'info') {
      mode = 'list'
      argTokens = parts.slice(2)
    } else if (sub === 'fetch' || sub === 'load') {
      mode = 'fetch'
      argTokens = parts.slice(2)
    } else if (sub === 'select' || sub === 'sel') {
      mode = 'select'
      argTokens = parts.slice(2)
    } else if (sub === 'zoom' || sub === 'focus') {
      mode = 'zoom'
      argTokens = parts.slice(2)
    } else if (sub === 'interface' || sub === 'iface' || sub === 'ipae') {
      mode = 'interface'
      argTokens = parts.slice(2)
    }

    // 解析 interface 链对参数（支持 "A B"、"A-B"、"A:B"、"A/B"、"A↔B"）
    let ifaceChainA: string | null = null
    let ifaceChainB: string | null = null
    if (mode === 'interface' && argTokens.length > 0) {
      if (argTokens.length >= 2) {
        ifaceChainA = argTokens[0].trim().toUpperCase()
        ifaceChainB = argTokens[1].trim().toUpperCase()
      } else {
        const pairParts = argTokens[0].trim().split(/[-:/↔,+]+/).filter(Boolean)
        if (pairParts.length >= 2) {
          ifaceChainA = pairParts[0].toUpperCase()
          ifaceChainB = pairParts[1].toUpperCase()
        }
      }
    }

    let accOverride: string | null = null
    const nums: number[] = []
    if (mode !== 'interface') {
      for (const tok of argTokens) {
        const n = Number(tok)
        if (!Number.isNaN(n) && tok.trim() !== '') {
          nums.push(n)
        } else if (!accOverride) {
          accOverride = tok
        }
      }
    }

    const threshold = (mode === 'select' || mode === 'zoom')
      ? clampNum(nums[1] ?? 6.5, 2, 20, 6.5)
      : clampNum(nums[0] ?? 6.5, 2, 20, 6.5)
    const minLen = Math.round(
      (mode === 'select' || mode === 'zoom')
        ? clampNum(nums[2] ?? 22, 8, 200, 22)
        : clampNum(nums[1] ?? 22, 8, 200, 22),
    )
    const targetDomainIdx = (mode === 'select' || mode === 'zoom')
      ? Math.round(nums[0] ?? 1)
      : 0

    const runOnMatrix = (mat: PaeMatrix) => {
      if (mode === 'fetch') {
        const msg = tt({
          zh: `已加载 ${mat.source} PAE 矩阵（${mat.length}×${mat.length}，已同步到右侧分析面板）；运行 pae color 可自动划域着色`,
          en: `Loaded ${mat.source} PAE matrix (${mat.length}×${mat.length}, synced to Analysis panel); run "pae color" to segment and color domains`,
        })
        useMolStore.getState().appendLog('out', msg)
        toast.success(tt({ zh: `PAE 已加载：${mat.source}`, en: `PAE loaded: ${mat.source}` }))
        return
      }

      if (mode === 'interface') {
        const structureChainIds = polymerResidues.map(ri => data.residues[ri]?.chainId || 'A')
        const chains = extractPaeChains(mat, structureChainIds)
        if (chains.length < 2) {
          useMolStore.getState().appendLog('err', tt({
            zh: `当前结构仅检出 ${chains.length} 条聚合物链，无多链界面可评估（仅适用于 Multimer / AF3 多链复合物）`,
            en: `Only ${chains.length} polymer chain detected; inter-chain PAE requires a multi-chain complex (Multimer / AF3)`,
          }))
          return
        }
        const stats = computeChainInterfacePae(mat, chains)
        const confText = (c: 'high' | 'medium' | 'low') =>
          c === 'high' ? tt({ zh: '高置信', en: 'High' })
            : c === 'medium' ? tt({ zh: '中等', en: 'Med' })
              : tt({ zh: '低置信', en: 'Low' })

        if (ifaceChainA && ifaceChainB) {
          const hit = stats.find(st =>
            (st.chainA.toUpperCase() === ifaceChainA && st.chainB.toUpperCase() === ifaceChainB)
            || (st.chainA.toUpperCase() === ifaceChainB && st.chainB.toUpperCase() === ifaceChainA),
          )
          if (!hit) {
            const avail = stats.map(st => `${st.chainA}↔${st.chainB}`).join('、')
            useMolStore.getState().appendLog('err', tt({
              zh: `未找到链对 ${ifaceChainA}↔${ifaceChainB}（可用链对：${avail}）`,
              en: `Chain pair ${ifaceChainA}↔${ifaceChainB} not found (available: ${avail})`,
            }))
            return
          }
          const store = useMolStore.getState()
          store.setActive(activeId)
          const idxA = indicesForRange(hit.spanA.start, hit.spanA.end)
          const idxB = indicesForRange(hit.spanB.start, hit.spanB.end)
          if (idxA.length) {
            store.setSelection(activeId, idxA)
            store.applyColor('#38bdf8')
          }
          if (idxB.length) {
            store.setSelection(activeId, idxB)
            store.applyColor('#fb923c')
          }
          const merged = [...idxA, ...idxB]
          if (merged.length) {
            store.setSelection(activeId, merged)
            store.saveNamedSelection(`pae_iface_${hit.chainA}_${hit.chainB}`, merged, activeId)
            engineRef.current?.fitView([{ structureId: activeId, indices: merged }])
          }
          useMolStore.getState().appendLog('out', tt({
            zh: `已双色高亮并聚焦链对 ${hit.chainA}（蓝）↔ ${hit.chainB}（橙）：ipAE ${hit.interfacePae.toFixed(1)} Å · min ${hit.minPae.toFixed(1)} Å · mean ${hit.meanPae.toFixed(1)} Å · <10Å 占比 ${hit.lowErrorPct}% [${confText(hit.confidence)}]`,
            en: `Highlighted & focused ${hit.chainA} (sky-blue) ↔ ${hit.chainB} (amber): ipAE ${hit.interfacePae.toFixed(1)} Å · min ${hit.minPae.toFixed(1)} Å · mean ${hit.meanPae.toFixed(1)} Å · <10Å ${hit.lowErrorPct}% [${confText(hit.confidence)}]`,
          }))
          toast.success(tt({ zh: `已聚焦多链界面 ${hit.chainA}↔${hit.chainB}`, en: `Focused interface ${hit.chainA}↔${hit.chainB}` }))
          return
        }

        const lines = stats.map(st =>
          `  ${st.chainA}↔${st.chainB}  ipAE ${st.interfacePae.toFixed(1)} Å | min ${st.minPae.toFixed(1)} Å | mean ${st.meanPae.toFixed(1)} Å | <10Å ${st.lowErrorPct}% [${confText(st.confidence)}]`,
        )
        const top = stats[0]
        const header = tt({
          zh: `多链界面 PAE 评分表（${mat.source}，${chains.length} 链 · ${stats.length} 界面，按 ipAE 排序）：`,
          en: `Inter-chain PAE table (${mat.source}, ${chains.length} chains · ${stats.length} pairs, sorted by ipAE):`,
        })
        const tip = top
          ? tt({
            zh: `提示：运行 pae interface ${top.chainA} ${top.chainB} 可双色高亮并聚焦该链对`,
            en: `Tip: run "pae interface ${top.chainA} ${top.chainB}" to highlight and focus that pair`,
          })
          : ''
        useMolStore.getState().appendLog('out', [header, ...lines, tip].filter(Boolean).join('\n'))
        return
      }

      const domains = detectPaeDomains(mat, threshold, minLen)
      if (!domains.length) {
        useMolStore.getState().appendLog('err', tt({
          zh: `在阈值 ${threshold} Å、最小长度 ${minLen} aa 下未检出稳定 PAE 结构域（可调大阈值如 pae color 9 15）`,
          en: `No stable PAE domains found at threshold ${threshold} Å, minLen ${minLen} aa (try relaxing, e.g. pae color 9 15)`,
        }))
        return
      }

      if (mode === 'select' || mode === 'zoom') {
        if (targetDomainIdx < 1 || targetDomainIdx > domains.length) {
          useMolStore.getState().appendLog('err', tt({
            zh: `域序号超出范围（共检出 ${domains.length} 个域，请输入 1–${domains.length}）`,
            en: `Domain index out of range (${domains.length} domains found; use 1–${domains.length})`,
          }))
          return
        }
        const d = domains[targetDomainIdx - 1]
        const indices = indicesForRange(d.start, d.end)
        if (!indices.length) {
          useMolStore.getState().appendLog('err', tt({ zh: '该域未映射到有效原子', en: 'Domain mapped to no atoms' }))
          return
        }
        useMolStore.getState().setSelection(activeId, indices)
        if (mode === 'zoom') {
          engineRef.current?.fitView([{ structureId: activeId, indices }])
        }
        const rangeStr = formatRange(d.start, d.end)
        useMolStore.getState().appendLog('out', tt({
          zh: `${mode === 'zoom' ? '已聚焦' : '已选中'} PAE 域 D${targetDomainIdx}（${rangeStr}，${d.end - d.start + 1} aa，域内平均 PAE ${d.meanPae.toFixed(1)} Å）`,
          en: `${mode === 'zoom' ? 'Focused' : 'Selected'} PAE domain D${targetDomainIdx} (${rangeStr}, ${d.end - d.start + 1} aa, mean PAE ${d.meanPae.toFixed(1)} Å)`,
        }))
        return
      }

      const store = useMolStore.getState()
      if (mode === 'color') {
        for (let i = 0; i < domains.length; i++) {
          const d = domains[i]
          const indices = indicesForRange(d.start, d.end)
          if (!indices.length) continue
          const hex = PAE_DOMAIN_PALETTE[i % PAE_DOMAIN_PALETTE.length]
          store.setSelection(activeId, indices)
          store.applyColor(hex)
          store.saveNamedSelection(`pae_d${i + 1}`, indices, activeId)
        }
        useMolStore.setState(st => ({ selection: { structureId: null, indices: [], rev: st.selection.rev + 1 }, visualRev: st.visualRev + 1 }))
      }

      const inter = computeInterDomainPae(mat, domains)
      const domainSummary = domains.map((d, i) => {
        const hex = PAE_DOMAIN_PALETTE[i % PAE_DOMAIN_PALETTE.length]
        const rangeStr = formatRange(d.start, d.end)
        return `D${i + 1} (${rangeStr}, ${d.end - d.start + 1} aa, PAE ${d.meanPae.toFixed(1)} Å${mode === 'color' ? `, ${hex}` : ''})`
      }).join(' · ')

      const interSummary = inter.length
        ? ' | ' + tt({ zh: '域间 PAE：', en: 'Inter-domain PAE: ' }) + inter.map(p => {
          const tag = p.relation === 'rigid'
            ? tt({ zh: '刚性', en: 'rigid' })
            : p.relation === 'moderate'
              ? tt({ zh: '中等', en: 'moderate' })
              : tt({ zh: '柔性', en: 'flexible' })
          return `D${p.from}↔D${p.to} ${p.meanPae.toFixed(1)} Å (${tag})`
        }).join('，')
        : ''

      const header = mode === 'color'
        ? tt({
          zh: `PAE 自动划域并分色完成（${mat.source}，阈值 ${threshold} Å，共 ${domains.length} 个域，已存选区 pae_d1–pae_d${domains.length}）：`,
          en: `PAE domains segmented and colored (${mat.source}, cutoff ${threshold} Å, ${domains.length} domains, saved pae_d1–pae_d${domains.length}): `,
        })
        : tt({
          zh: `PAE 结构域划分（${mat.source}，阈值 ${threshold} Å，共 ${domains.length} 个域）：`,
          en: `PAE domain segmentation (${mat.source}, cutoff ${threshold} Å, ${domains.length} domains): `,
        })

      useMolStore.getState().appendLog('out', `${header}${domainSummary}${interSummary}`)
      if (mode === 'color') {
        toast.success(tt({ zh: `PAE 已拆分并着色 ${domains.length} 个结构域`, en: `Colored ${domains.length} PAE domains` }))
      }
    }

    const cached = mode === 'fetch' ? null : getCachedPae(activeId)
    if (cached && !accOverride) {
      runOnMatrix(cached)
      return
    }

    const acc = accOverride ?? detectAlphaFoldAccession(entry.name, entry.meta.pdbId ?? undefined)
    if (!acc) {
      return err(tt({
        zh: '未从当前结构名识别到 AlphaFold UniProt 编号；请运行 pae fetch <UniProt编号> 或在左侧「分析 → PAE」上传本地 JSON',
        en: 'Could not detect an AlphaFold UniProt accession from this structure; run "pae fetch <UniProt>" or upload a local PAE JSON in Analysis → PAE',
      }))
    }

    useMolStore.getState().appendLog('out', tt({
      zh: `PAE 计算中：正在获取 ${acc.toUpperCase()} PAE 矩阵…`,
      en: `Computing PAE: fetching ${acc.toUpperCase()} PAE matrix…`,
    }))
    void fetchPaeForAccession(acc)
      .then(mat => {
        setCachedPae(activeId, mat)
        runOnMatrix(mat)
      })
      .catch(e => {
        const msg = e instanceof Error ? e.message : String(e)
        useMolStore.getState().appendLog('err', tt({ zh: `PAE 获取失败：${msg}`, en: `PAE fetch failed: ${msg}` }))
      })
    return
  }

  if (cmd === 'plddt' || cmd === 'bfactor' || cmd === 'flexibility') {
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const entry = s.structures.find(x => x.id === s.activeId)
    const data = dataRegistry.get(s.activeId)
    if (!entry || !data) return err(tt({ zh: '结构数据未就绪', en: 'Structure data not ready' }))
    const sub = (parts[1] ?? '').toLowerCase()
    const mode = cmd === 'plddt' ? 'plddt' : cmd === 'bfactor' ? 'bfactor' : undefined
    const numRaw = (sub === 'select' || sub === 'hide' || sub === 'putty') ? parseFloat(parts[2] ?? '') : parseFloat(parts[1] ?? '')
    const prof = computeBfactorProfile(data, { mode, threshold: !isNaN(numRaw) ? numRaw : undefined })
    if (sub === 'show' || sub === 'restore' || sub === 'unhide') {
      let restored = 0
      for (const r of entry.reps) {
        if (!r.excludeSelections?.length) continue
        const nextEx = r.excludeSelections.filter(e => !/\bb\s*[<>]\s*/i.test(e))
        if (nextEx.length !== r.excludeSelections.length) {
          s.updateRep(entry.id, r.id, { excludeSelections: nextEx.length ? nextEx : undefined })
          restored++
        }
      }
      return ok(tt({ zh: restored > 0 ? `已恢复 ${restored} 个表示法中按 B-factor / pLDDT 隐藏的区段` : '当前没有按 B-factor / pLDDT 隐藏的区段', en: restored > 0 ? `Restored B-factor / pLDDT hidden regions on ${restored} rep(s)` : 'No B-factor / pLDDT hidden regions found' }))
    }
    if (sub === 'csv' || sub === 'export') {
      const out = exportBfactorCsv(prof)
      return ok(tt({ zh: `已导出残基 ${prof.mode === 'plddt' ? 'pLDDT' : 'B-factor'} 表：${out.filename}（${out.rows} 残基）`, en: `Exported ${prof.mode} CSV: ${out.filename} (${out.rows} residues)` }))
    }
    if (sub === 'putty') {
      const hasPutty = entry.reps.some(r => r.type === 'putty' && r.visible)
      if (!hasPutty) s.addRep(entry.id, { type: 'putty', selection: 'polymer' })
      s.applyColor('bfactor')
      return ok(tt({ zh: '已启用 Putty 柔性管径并按 B-factor / pLDDT 着色', en: 'Enabled Putty tube view colored by B-factor / pLDDT' }))
    }
    if (sub === 'hide') {
      if (prof.flaggedCount === 0) {
        return ok(tt({ zh: `没有命中 ${prof.flaggedExpr} 的残基`, en: `No residues matched ${prof.flaggedExpr}` }))
      }
      const polyTypes = new Set(['cartoon', 'putty', 'ballstick', 'sticks', 'lines', 'surface', 'spacefill'])
      let touched = 0
      for (const r of entry.reps) {
        if (!polyTypes.has(r.type)) continue
        const nextEx = Array.from(new Set([...(r.excludeSelections ?? []), prof.flaggedExpr]))
        s.updateRep(entry.id, r.id, { excludeSelections: nextEx })
        touched++
      }
      return ok(tt({
        zh: `已在 ${touched} 个表示法中隐藏 ${prof.flaggedCount} 个${prof.mode === 'plddt' ? '低置信无序' : '高柔性'}残基（${prof.flaggedExpr}）；运行 ${prof.mode} show 可随时恢复`,
        en: `Hidden ${prof.flaggedCount} ${prof.mode === 'plddt' ? 'low-pLDDT disordered' : 'high-B flexible'} residues (${prof.flaggedExpr}) on ${touched} rep(s); run "${prof.mode} show" to restore`,
      }))
    }
    if (sub === 'select' || !isNaN(numRaw)) {
      const flaggedRes = prof.points.filter(p => p.flagged).map(p => p.resIdx)
      if (flaggedRes.length === 0) {
        return ok(tt({ zh: `没有命中 ${prof.flaggedExpr} 的残基`, en: `No residues matched ${prof.flaggedExpr}` }))
      }
      const atomIdxs = residuesToAtomIndices(data, flaggedRes)
      s.setSelection(entry.id, atomIdxs)
      engineRef.current?.fitView([{ structureId: entry.id, indices: atomIdxs }], { buffer: 6 })
      return ok(tt({
        zh: `已选中并聚焦 ${flaggedRes.length} 个残基（${prof.flaggedExpr}，占比 ${prof.flaggedPercent}%，共 ${prof.segments.length} 个连续区段）`,
        en: `Selected & focused ${flaggedRes.length} residues (${prof.flaggedExpr}, ${prof.flaggedPercent}%, ${prof.segments.length} contiguous segments)`,
      }))
    }
    const segSummary = prof.segments.slice(0, 4).map(seg => `${seg.chainId}:${seg.startSeq}-${seg.endSeq}(${seg.count}res, μ=${seg.meanValue.toFixed(1)})`).join(' · ')
    ok(tt({
      zh: prof.mode === 'plddt'
        ? `AlphaFold pLDDT 分布（${prof.points.length} 残基）：均值 ${prof.mean.toFixed(1)} · 中位 ${prof.median.toFixed(1)} · ≥90(${prof.bands.veryHigh}) / 70-90(${prof.bands.confident}) / 50-70(${prof.bands.low}) / <50 IDR(${prof.bands.veryLow}) · 低于 ${prof.threshold.toFixed(0)} 共 ${prof.flaggedCount}（${prof.flaggedPercent}%）`
        : `B-factor 分布（${prof.points.length} 残基）：均值 ${prof.mean.toFixed(1)} Å² · 中位 ${prof.median.toFixed(1)} · 范围 ${prof.min.toFixed(1)}–${prof.max.toFixed(1)} · 高于 ${prof.threshold.toFixed(1)} 共 ${prof.flaggedCount}（${prof.flaggedPercent}%）`,
      en: prof.mode === 'plddt'
        ? `AlphaFold pLDDT (${prof.points.length} res): mean ${prof.mean.toFixed(1)} · median ${prof.median.toFixed(1)} · ≥90(${prof.bands.veryHigh}) / 70-90(${prof.bands.confident}) / 50-70(${prof.bands.low}) / <50 IDR(${prof.bands.veryLow}) · <${prof.threshold.toFixed(0)}: ${prof.flaggedCount} (${prof.flaggedPercent}%)`
        : `B-factor (${prof.points.length} res): mean ${prof.mean.toFixed(1)} Å² · median ${prof.median.toFixed(1)} · range ${prof.min.toFixed(1)}–${prof.max.toFixed(1)} · >${prof.threshold.toFixed(1)}: ${prof.flaggedCount} (${prof.flaggedPercent}%)`,
    }))
    if (segSummary) ok(tt({ zh: `主要连续区段：${segSummary}`, en: `Top contiguous segments: ${segSummary}` }))
    return
  }

  if (cmd === 'dca' || cmd === 'rmsf') {
    const s = useMolStore.getState()
    const rStore = useRmsdStore.getState()
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'clear' || sub === 'off') {
      rStore.clear()
      return ok(tt({ zh: '构象位移 ΔCα / RMSF 分析结果已清除', en: 'Conformational shift ΔCα / RMSF results cleared' }))
    }
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const refData = dataRegistry.get(s.activeId)
    if (!refData) return err(tt({ zh: '结构数据未就绪', en: 'Structure data not ready' }))
    if (sub === 'csv' || sub === 'export') {
      if (!rStore.report || rStore.report.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before exporting CSV' }))
      }
      const out = exportRmsdCsv(rStore.report)
      return ok(tt({ zh: `已导出构象位移表：${out.filename}（${out.rows} 残基）`, en: `Exported shift CSV: ${out.filename} (${out.rows} residues)` }))
    }
    if (sub === 'select') {
      const rep = rStore.report
      if (!rep || rep.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before selecting hotspots' }))
      }
      const th = parseFloat(parts[2] ?? '')
      const cutoff = !isNaN(th) ? th : rep.threshold
      const resIdxs = rep.points.filter(p => p.value >= cutoff).map(p => p.resIdx)
      if (resIdxs.length === 0) return ok(tt({ zh: `没有位移 ≥ ${cutoff.toFixed(1)} Å 的残基`, en: `No residues with shift ≥ ${cutoff.toFixed(1)} Å` }))
      const atomIdxs = residuesToAtomIndices(refData, resIdxs)
      s.setSelection(s.activeId, atomIdxs)
      engineRef.current?.fitView([{ structureId: s.activeId, indices: atomIdxs }], { buffer: 6 })
      return ok(tt({ zh: `已选中并聚焦 ${resIdxs.length} 个高位移残基（≥ ${cutoff.toFixed(1)} Å）`, en: `Selected & focused ${resIdxs.length} high-shift residues (≥ ${cutoff.toFixed(1)} Å)` }))
    }
    if (sub === 'color') {
      if (!rStore.report || rStore.report.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before coloring' }))
      }
      writeRmsdToStructure(refData, rStore.report)
      s.applyColor('rmsd')
      return ok(tt({ zh: '已按构象位移（color rmsd）给活动结构着色', en: 'Colored active structure by conformational shift (color rmsd)' }))
    }
    const others = s.structures.filter(x => x.id !== s.activeId)
    let res: ReturnType<typeof computePairwiseDca>
    if (cmd === 'dca') {
      if (others.length === 0) return err(tt({ zh: 'ΔCα 位移需要至少加载 2 个结构', en: 'ΔCα shift requires at least 2 loaded structures' }))
      const targetArg = parts[1]?.trim()
      const targetNum = parseFloat(targetArg ?? '')
      const mobEntry = (targetArg && isNaN(targetNum))
        ? others.find(o => o.name.toLowerCase() === targetArg.toLowerCase() || o.name.toLowerCase().includes(targetArg.toLowerCase())) ?? others[0]
        : others[0]
      const mobData = dataRegistry.get(mobEntry.id)
      if (!mobData) return err(tt({ zh: '对比结构数据未就绪', en: 'Comparison structure data not ready' }))
      const thArg = parseFloat(parts[2] ?? parts[1] ?? '')
      res = computePairwiseDca(refData, mobData, { threshold: !isNaN(thArg) ? thArg : undefined })
      if (res.ok) engineRef.current?.superpose(mobEntry.id, s.activeId)
    } else {
      const thArg = parseFloat(parts[1] ?? '')
      if (refData.ensemble && refData.ensemble.frames.length >= 2) {
        res = computeEnsembleRmsf(refData, { threshold: !isNaN(thArg) ? thArg : undefined })
      } else if (others.length > 0) {
        const otherDatas = others.map(o => dataRegistry.get(o.id)).filter((d): d is StructureData => Boolean(d))
        res = computeMultiStructureRmsf(refData, otherDatas, { threshold: !isNaN(thArg) ? thArg : undefined })
      } else {
        return err(tt({ zh: 'RMSF 需要多构象系综（NMR/Morph）或至少加载 2 个结构', en: 'RMSF requires a multi-model ensemble (NMR/Morph) or at least 2 loaded structures' }))
      }
    }
    if (!res.ok) return err(res.error)
    writeRmsdToStructure(refData, res.report)
    rStore.setReport(res.report)
    s.applyColor('rmsd')
    const topSegs = res.report.segments.slice(0, 4).map(seg => `${seg.chainId}:${seg.startSeq}-${seg.endSeq}(max ${seg.maxValue.toFixed(1)}Å)`).join(' · ')
    ok(tt({
      zh: `${res.report.mode === 'dca' ? 'ΔCα 位移' : 'Cα RMSF'}分析完成（${res.report.compareLabel}）：全局 RMSD ${res.report.globalRmsd.toFixed(2)} Å · 均值 ${res.report.mean.toFixed(2)} Å · 最大 ${res.report.max.toFixed(2)} Å · ≥${res.report.threshold.toFixed(1)}Å 共 ${res.report.flaggedCount} 残基（已自动应用 color rmsd）`,
      en: `${res.report.mode === 'dca' ? 'ΔCα shift' : 'Cα RMSF'} (${res.report.compareLabel}): global RMSD ${res.report.globalRmsd.toFixed(2)} Å · mean ${res.report.mean.toFixed(2)} Å · max ${res.report.max.toFixed(2)} Å · ≥${res.report.threshold.toFixed(1)}Å: ${res.report.flaggedCount} res (color rmsd applied)`,
    }))
    if (topSegs) ok(tt({ zh: `主要高位移开关区段：${topSegs}`, en: `Top high-shift segments: ${topSegs}` }))
    return
  }

  if (cmd === 'net' || cmd === 'stabilize' || cmd === 'disulfide' || cmd === 'saltbridge' || cmd === 'pipi') {
    const s = useMolStore.getState()
    const netStore = useStabilizingNetStore.getState()
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'off' || sub === 'clear') {
      netStore.clear()
      engineRef.current?.setInteractionNetOverlay(null)
      return ok(tt({ zh: '稳定化相互作用网络已清除', en: 'Stabilizing interaction network cleared' }))
    }
    if (!s.activeId) return err(tt({ zh: '请先加载结构', en: 'Load a structure first' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '当前结构数据不可用', en: 'Structure data unavailable' }))

    if (sub === 'csv') {
      const rep = netStore.report?.structureId === s.activeId ? netStore.report : computeStabilizingNetwork(data)
      if (!rep) return err(tt({ zh: '无法计算稳定化相互作用网络', en: 'Failed to compute stabilizing network' }))
      if (!netStore.report || netStore.report.structureId !== s.activeId) netStore.setReport(rep, true)
      const items = filterStabilizingInteractions(rep, netStore.typeFilter, netStore.scopeFilter)
      const exp = exportStabilizingNetCsv(rep, items)
      return ok(tt({ zh: `已导出 ${exp.rows} 组相互作用：${exp.filename}`, en: `Exported ${exp.rows} interactions: ${exp.filename}` }))
    }

    if (sub === 'sticks') {
      const rep = netStore.report?.structureId === s.activeId ? netStore.report : computeStabilizingNetwork(data)
      if (!rep) return err(tt({ zh: '无法计算稳定化相互作用网络', en: 'Failed to compute stabilizing network' }))
      if (!netStore.report || netStore.report.structureId !== s.activeId) netStore.setReport(rep, true)
      const items = filterStabilizingInteractions(rep, netStore.typeFilter, netStore.scopeFilter)
      const idxs = getInteractionAtomIndices(data, items)
      if (!idxs.length) return err(tt({ zh: '当前筛选无匹配相互作用', en: 'No interactions match current filter' }))
      s.setSelection(s.activeId, idxs)
      s.addRep(s.activeId, { type: 'sticks', selection: 'sele' })
      s.applyColor('element')
      engineRef.current?.fitView([{ structureId: s.activeId, indices: idxs }], { buffer: 6 })
      return ok(tt({ zh: `已为筛选的 ${items.length} 组相互作用显示棍状侧链`, en: `Displayed sticks for ${items.length} filtered interactions` }))
    }

    const rep = netStore.report?.structureId === s.activeId && sub !== 'scan' && sub !== 'rescan'
      ? netStore.report
      : computeStabilizingNetwork(data)
    if (!rep) return err(tt({ zh: '无法计算稳定化相互作用网络', en: 'Failed to compute stabilizing network' }))
    let nextType = netStore.typeFilter
    let nextScope = netStore.scopeFilter

    if (cmd === 'disulfide' || sub === 'ss' || sub === 'disulfide') {
      nextType = { disulfide: true, salt_bridge: false, pi_stack: false }
    } else if (cmd === 'saltbridge' || sub === 'salt' || sub === 'sb' || sub === 'saltbridge') {
      nextType = { disulfide: false, salt_bridge: true, pi_stack: false }
    } else if (cmd === 'pipi' || sub === 'pi' || sub === 'pipi') {
      nextType = { disulfide: false, salt_bridge: false, pi_stack: true }
    } else if (sub === 'all') {
      nextType = { disulfide: true, salt_bridge: true, pi_stack: true }
      nextScope = 'all'
    } else if (sub === 'intra') {
      nextScope = 'intra'
    } else if (sub === 'inter' || sub === 'interface') {
      nextScope = 'inter'
    } else if (cmd === 'net' && (!sub || sub === 'scan' || sub === 'rescan')) {
      nextType = { disulfide: true, salt_bridge: true, pi_stack: true }
      nextScope = 'all'
    }

    useStabilizingNetStore.setState({ report: rep, visible3D: true, typeFilter: nextType, scopeFilter: nextScope })
    const items = filterStabilizingInteractions(rep, nextType, nextScope)
    engineRef.current?.setInteractionNetOverlay(items)
    return ok(tt({
      zh: `稳定化网络（${rep.ms}ms）：总计 ${rep.counts.total}（S–S ${rep.counts.disulfide} · 盐桥 ${rep.counts.salt_bridge} · π-π ${rep.counts.pi_stack} · 链内 ${rep.counts.intra} · 界面 ${rep.counts.inter}），当前显示 ${items.length} 组`,
      en: `Stabilizing network (${rep.ms}ms): total ${rep.counts.total} (S–S ${rep.counts.disulfide} · Salt ${rep.counts.salt_bridge} · π-π ${rep.counts.pi_stack} · Intra ${rep.counts.intra} · Inter ${rep.counts.inter}), showing ${items.length}`,
    }))
  }
  }
  run()
  return true
}

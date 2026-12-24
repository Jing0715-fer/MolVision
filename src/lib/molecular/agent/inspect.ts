// 只读结构探查工具（浏览器端执行，零副作用）：
// 为多轮 Tool-Calling（ReAct）Agent 提供按需查询能力，替代把全部结构细节塞进 3600 字符静态上下文。
import { useMolStore, dataRegistry, engineRef, buildNamedMasks } from '../store'
import { evaluateSelection, maskToIndices } from '../selection'
import { REP_LABELS } from '../types'
import { useHBondStore } from '../hbond-store'
import { detectContacts } from '../contacts'
import { computeBuriedSasa } from '../sasa'
import { computeRama } from '../rama'
import { computePoreProfile, HOLE_NARROW, HOLE_MAX_GREEN } from '../pore'
import { useMapStore } from '../map-store'
import { computeLigand2DPlot } from '../ligand-2d'
import { detectProteinPockets } from '../pockets'
import { superposeStructures, quatToMatrix } from '../superpose'
import { simulatePointMutation } from '../mutation'
import { buildCompositeFigureSvg } from '../figure-composer'
import { runAlanineScan } from '../alanine-scan'
import { runSiteSaturationScan } from '../saturation-scan'
import type { StructureData } from '../parser'

const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P',
  SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
  MSE: 'M', SEC: 'U', PYL: 'O',
}

function resolveTargetStructure(modelName?: string): { id: string; name: string; data: StructureData } | { error: string } {
  const s = useMolStore.getState()
  if (!s.structures.length) {
    return { error: 'No structure is currently loaded. Use run_mol_command("load <PDB_ID>") first.' }
  }
  const entry = modelName?.trim()
    ? s.structures.find(x => x.name.toLowerCase() === modelName.trim().toLowerCase() || x.id === modelName.trim())
    : s.structures.find(x => x.id === s.activeId) ?? s.structures[0]
  if (!entry) {
    return { error: `Structure "${modelName}" not found. Loaded: ${s.structures.map(x => x.name).join(', ')}` }
  }
  const data = dataRegistry.get(entry.id)
  if (!data) {
    return { error: `Structure data for "${entry.name}" is unavailable in registry.` }
  }
  return { id: entry.id, name: entry.name, data }
}

export interface InspectStructureArgs {
  /** 可选结构名（省略则查看活动结构及全部已加载结构概览） */
  modelName?: string
  /** 可选链 ID（如 "A"），指定时返回该链残基范围与序列片段 */
  chain?: string
  /** 是否包含非水配体的原子名与实例明细（默认 true） */
  includeLigands?: boolean
  /** 序列预览最大残基数（默认 120，最大 400） */
  maxSequenceLength?: number
}

/** 按需探查当前场景与目标结构的详细元数据（链、残基范围、配体原子名、表示法、相机与氢键统计） */
export function inspectStructure(args: InspectStructureArgs = {}): Record<string, unknown> {
  const s = useMolStore.getState()
  const loaded = s.structures.map(st => ({
    name: st.name,
    active: st.id === s.activeId,
    visible: st.visible,
    format: st.format,
    atoms: st.summary.atoms,
    residues: st.summary.residues,
    waters: st.summary.waters,
    chains: st.chains.map(c => ({ id: c.id, type: c.type, residues: c.residues })),
    ligands: st.ligands.slice(0, 12).map(l => ({ resName: l.resName, count: l.count, chains: l.chainIds })),
    hiddenChainsCount: st.hiddenChains?.length ?? 0,
    reps: st.reps.map(r => `${REP_LABELS[r.type]}(${r.selection},${r.colorScheme}${r.visible ? '' : ',hidden'})`),
  }))

  if (!s.structures.length) {
    return { loadedCount: 0, loaded: [], hint: 'No structure loaded yet.' }
  }

  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) {
    return { loadedCount: loaded.length, loaded, error: target.error }
  }

  const { data } = target
  const maxSeq = Math.max(20, Math.min(400, Number(args.maxSequenceLength) || 120))
  const chainFilter = args.chain?.trim().toUpperCase()

  const chainDetails = data.chains
    .filter(c => !chainFilter || c.id.trim().toUpperCase() === chainFilter)
    .slice(0, 16)
    .map(c => {
      const firstRes = c.residueIdx.length ? data.residues[c.residueIdx[0]] : undefined
      const lastRes = c.residueIdx.length ? data.residues[c.residueIdx[c.residueIdx.length - 1]] : undefined
      let sequence: string | undefined
      if (chainFilter || c.type === 'protein' || c.type === 'nucleic') {
        const letters: string[] = []
        const limit = Math.min(c.residueIdx.length, maxSeq)
        for (let i = 0; i < limit; i++) {
          const r = data.residues[c.residueIdx[i]]
          letters.push(AA3_TO_1[r.resName.toUpperCase()] ?? (r.resName.length === 1 ? r.resName : 'X'))
        }
        sequence = letters.join('') + (c.residueIdx.length > limit ? `...(+${c.residueIdx.length - limit})` : '')
      }
      return {
        id: c.id,
        type: c.type,
        residueCount: c.residueIdx.length,
        atomCount: c.end - c.start,
        resSeqRange: firstRes && lastRes ? `${firstRes.resSeq}-${lastRes.resSeq}` : null,
        ...(sequence ? { sequence } : {}),
      }
    })

  const includeLigands = args.includeLigands !== false
  const ligandInstances: Array<{
    resName: string
    chain: string
    resSeq: number
    atomCount: number
    atomNames: string[]
  }> = []

  if (includeLigands) {
    for (const r of data.residues) {
      if (r.water || r.polymer || !r.hetero) continue
      if (chainFilter && r.chainId.trim().toUpperCase() !== chainFilter) continue
      const names: string[] = []
      const atomEnd = Math.min(r.end, r.start + 32)
      for (let i = r.start; i < atomEnd; i++) names.push(data.atoms.names[i])
      ligandInstances.push({
        resName: r.resName,
        chain: r.chainId,
        resSeq: r.resSeq,
        atomCount: r.end - r.start,
        atomNames: names,
      })
      if (ligandInstances.length >= 20) break
    }
  }

  let camera: { distance: number; mode: string } | null = null
  try {
    const cam = engineRef.current?.getCameraState()
    if (cam) {
      const dist = Math.hypot(cam.pos[0] - cam.target[0], cam.pos[1] - cam.target[1], cam.pos[2] - cam.target[2])
      camera = {
        distance: Number(dist.toFixed(1)),
        mode: dist < 45 ? 'close-up' : dist > 140 ? 'overview' : 'medium',
      }
    }
  } catch { /* ignore when engine not mounted */ }

  const hb = useHBondStore.getState()
  return {
    loadedCount: loaded.length,
    activeStructure: target.name,
    meta: data.meta,
    chains: chainDetails,
    ...(includeLigands ? { ligandInstances } : {}),
    selectionAtoms: s.selection.indices.length,
    namedSelections: s.namedSelections.map(n => ({ name: n.name, count: n.count })),
    hbondState: { visible: hb.visible, computing: hb.computing, count: hb.count, waterCount: hb.waterCount },
    camera,
    loaded,
  }
}

export interface GetLigandContactsArgs {
  /** 配体或源选择表达式（默认 "ligand"） */
  ligandExpr?: string
  /** 目标环境选择表达式（默认 "polymer"） */
  targetExpr?: string
  /** 距离阈值（Å，默认 4.5，范围 2.0-8.0） */
  cutoff?: number
  /** 可选结构名（省略取活动结构） */
  modelName?: string
  /** 返回最多多少个接触残基（默认 20，最大 40） */
  maxResidues?: number
}

/** 计算配体/源选区与周围聚合物残基的精确几何接触（按最短原子距离升序返回） */
export function getLigandContacts(args: GetLigandContactsArgs = {}): Record<string, unknown> {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }

  const { data } = target
  const cutoff = Math.max(2.0, Math.min(8.0, Number(args.cutoff) || 4.5))
  const cutoffSq = cutoff * cutoff
  const maxResidues = Math.max(1, Math.min(40, Number(args.maxResidues) || 20))
  const ligExpr = (args.ligandExpr?.trim() || 'ligand')
  const envExpr = (args.targetExpr?.trim() || 'polymer')

  const named = buildNamedMasks(target.id, data)

  const ligRes = evaluateSelection(ligExpr, { structure: data, named })
  if (ligRes.error) return { error: `Invalid ligandExpr "${ligExpr}": ${ligRes.error}` }
  // 与 contacts 命令（detectContacts）口径对齐：只统计重原子（排除 H/D）
  const elements = data.atoms.elements
  const ligIndices = maskToIndices(ligRes.mask).filter(i => elements[i] !== 'H' && elements[i] !== 'D')
  if (!ligIndices.length) {
    return { structure: target.name, ligandExpr: ligExpr, contactResidues: [], note: 'No atoms matched ligandExpr.' }
  }

  const envRes = evaluateSelection(envExpr, { structure: data, named })
  if (envRes.error) return { error: `Invalid targetExpr "${envExpr}": ${envRes.error}` }
  const envIndices = maskToIndices(envRes.mask)
  if (!envIndices.length) {
    return { structure: target.name, targetExpr: envExpr, contactResidues: [], note: 'No atoms matched targetExpr.' }
  }

  // 排除直接成键原子对（与 detectContacts 口径一致）：例如 4HHB 的 PDB CONECT 把
  // HEM FE—HIS87 NE2 配位键标注为键，contacts 命令不计入接触；本工具保持同口径，
  // 避免同一轮里 get_ligand_contacts 与 contacts 回执的「最近接触」互相矛盾
  const nAtoms = data.atoms.count
  const bonded = new Set<number>()
  for (let b = 0; b < data.bonds.count; b++) {
    const a1 = data.bonds.a[b], b1 = data.bonds.b[b]
    bonded.add(a1 * nAtoms + b1)
    bonded.add(b1 * nAtoms + a1)
  }

  // 计算配体包围盒快速预筛环境原子（避免大结构 O(N*M) 扫描）
  const pos = data.atoms.positions
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  const ligSet = new Set<number>(ligIndices)
  for (const i of ligIndices) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  minX -= cutoff; minY -= cutoff; minZ -= cutoff
  maxX += cutoff; maxY += cutoff; maxZ += cutoff

  const nearEnv: number[] = []
  for (const j of envIndices) {
    if (ligSet.has(j)) continue
    const ej = elements[j]
    if (ej === 'H' || ej === 'D') continue
    const x = pos[j * 3], y = pos[j * 3 + 1], z = pos[j * 3 + 2]
    if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) {
      nearEnv.push(j)
    }
  }

  // 按目标残基聚合最短接触对
  const byRes = new Map<number, {
    minDistSq: number
    pairCount: number
    ligAtom: string
    ligRes: string
    envAtom: string
  }>()
  let totalPairs = 0

  for (const j of nearEnv) {
    const x2 = pos[j * 3], y2 = pos[j * 3 + 1], z2 = pos[j * 3 + 2]
    const ri = data.atomResidue[j]
    for (const i of ligIndices) {
      if (data.atomResidue[i] === ri) continue
      if (bonded.has(j * nAtoms + i)) continue
      const dx = pos[i * 3] - x2
      const dy = pos[i * 3 + 1] - y2
      const dz = pos[i * 3 + 2] - z2
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= cutoffSq) {
        totalPairs++
        const prev = byRes.get(ri)
        if (!prev) {
          const lr = data.residues[data.atomResidue[i]]
          byRes.set(ri, {
            minDistSq: d2,
            pairCount: 1,
            ligAtom: data.atoms.names[i],
            ligRes: `${lr.resName}${lr.resSeq}:${lr.chainId}`,
            envAtom: data.atoms.names[j],
          })
        } else {
          prev.pairCount++
          if (d2 < prev.minDistSq) {
            const lr = data.residues[data.atomResidue[i]]
            prev.minDistSq = d2
            prev.ligAtom = data.atoms.names[i]
            prev.ligRes = `${lr.resName}${lr.resSeq}:${lr.chainId}`
            prev.envAtom = data.atoms.names[j]
          }
        }
      }
    }
  }

  const ranked = [...byRes.entries()]
    .sort((a, b) => a[1].minDistSq - b[1].minDistSq)
    .slice(0, maxResidues)
    .map(([ri, info]) => {
      const r = data.residues[ri]
      return {
        residue: `${r.resName}${r.resSeq}`,
        chain: r.chainId,
        minDistAngstrom: Number(Math.sqrt(info.minDistSq).toFixed(2)),
        closestPair: `${info.ligRes}.${info.ligAtom} — ${r.resName}${r.resSeq}:${r.chainId}.${info.envAtom}`,
        atomPairs: info.pairCount,
      }
    })

  // 按链组装参与互作的蛋白残基侧链选择表达式（含 CA 使侧链棍与卡通主链无缝衔接）
  const chainResNums = new Map<string, number[]>()
  for (const [ri] of byRes.entries()) {
    const r = data.residues[ri]
    if (!r.polymer) continue
    const ch = (r.chainId || '').trim()
    let list = chainResNums.get(ch)
    if (!list) { list = []; chainResNums.set(ch, list) }
    list.push(r.resSeq)
  }
  const chainClauses: string[] = []
  for (const [ch, nums] of chainResNums.entries()) {
    const uniq = [...new Set(nums)].sort((a, b) => a - b)
    if (!uniq.length) continue
    const resiExpr = `resi ${uniq.join('+')}`
    chainClauses.push(ch ? `(chain ${ch} and ${resiExpr})` : `(${resiExpr})`)
  }
  const sidechainSelector = chainClauses.length
    ? `(${chainClauses.join(' or ')}) and (sidechain or name CA)`
    : null

  return {
    structure: target.name,
    ligandExpr: ligExpr,
    ligandAtoms: ligIndices.length,
    targetExpr: envExpr,
    cutoffAngstrom: cutoff,
    totalContactResidues: byRes.size,
    totalContactPairs: totalPairs,
    contactResidues: ranked,
    ...(sidechainSelector ? {
      sidechainSelector,
      recommendedShowSidechainCommands: [
        `show sticks, ${sidechainSelector}`,
        `color element, ${sidechainSelector}`,
      ],
      visualHint: 'When visualizing ligand-protein interactions or measuring ligand-residue distances, run recommendedShowSidechainCommands so interacting protein sidechains are visibly rendered as sticks instead of bare cartoon.',
    } : {}),
  }
}

export interface QuerySelectionStatsArgs {
  /** PyMOL 或 ChimeraX 风格选择表达式 */
  expr: string
}

/** 无副作用求值选择表达式并返回原子数、残基数、链分布、B-factor 统计与质心 */
export function querySelectionStats(args: QuerySelectionStatsArgs): Record<string, unknown> {
  const expr = args.expr?.trim()
  if (!expr) return { error: 'expr is required.' }
  const res = useMolStore.getState().previewExpr(expr)
  if (res.error) return { expr, error: res.error }
  if (!res.structureId || !res.indices.length) {
    return { expr, atomCount: 0, residueCount: 0, chains: [], note: 'Selection matched 0 atoms.' }
  }
  const data = dataRegistry.get(res.structureId)
  if (!data) return { expr, atomCount: res.indices.length, note: 'Structure data unavailable.' }

  const chainSet = new Set<string>()
  const resSet = new Set<number>()
  const elemCount = new Map<string, number>()
  let cx = 0, cy = 0, cz = 0
  let bMin = Infinity, bMax = -Infinity, bSum = 0

  for (const idx of res.indices) {
    chainSet.add(data.atoms.chainIds[idx])
    resSet.add(data.atomResidue[idx])
    const el = data.atoms.elements[idx] || '?'
    elemCount.set(el, (elemCount.get(el) ?? 0) + 1)
    cx += data.atoms.positions[idx * 3]
    cy += data.atoms.positions[idx * 3 + 1]
    cz += data.atoms.positions[idx * 3 + 2]
    const b = data.atoms.bfactors[idx]
    if (b < bMin) bMin = b
    if (b > bMax) bMax = b
    bSum += b
  }

  const n = res.indices.length
  const sampleResidues = [...resSet].slice(0, 15).map(ri => {
    const r = data.residues[ri]
    return `${r.resName}${r.resSeq}:${r.chainId}`
  })

  return {
    expr,
    structure: data.name,
    atomCount: n,
    residueCount: resSet.size,
    chains: [...chainSet],
    sampleResidues,
    elements: Object.fromEntries([...elemCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)),
    bfactor: {
      min: Number(bMin.toFixed(2)),
      mean: Number((bSum / n).toFixed(2)),
      max: Number(bMax.toFixed(2)),
    },
    centroid: [Number((cx / n).toFixed(2)), Number((cy / n).toFixed(2)), Number((cz / n).toFixed(2))],
  }
}

export interface AnalyzeInterfaceArgs {
  /** 界面 A 侧选择表达式（如 "chain A"） */
  exprA: string
  /** 界面 B 侧选择表达式（如 "chain B"） */
  exprB: string
  /** 接触截断距离（Å，默认 4.5，范围 2.0-8.0） */
  cutoff?: number
  /** 是否计算埋藏表面积 ΔSASA（默认 true） */
  computeSasa?: boolean
  /** 可选结构名（省略默认活动结构） */
  modelName?: string
  /** 每侧最多返回热点残基数（默认 15，最大 30） */
  maxResidues?: number
}

/** 只读链间/域间界面分析：接触对统计 + ΔSASA 埋藏面积 + 热点残基排序（复用 contacts.ts / sasa.ts） */
export function analyzeInterface(args: AnalyzeInterfaceArgs): Record<string, unknown> {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }
  const exprA = args.exprA?.trim()
  const exprB = args.exprB?.trim()
  if (!exprA || !exprB) return { error: 'Both exprA and exprB are required (e.g. "chain A" and "chain B").' }

  const { data } = target
  const cutoff = Math.max(2.0, Math.min(8.0, Number(args.cutoff) || 4.5))
  const maxRes = Math.max(1, Math.min(30, Number(args.maxResidues) || 15))
  const named = buildNamedMasks(target.id, data)

  const resA = evaluateSelection(exprA, { structure: data, named })
  if (resA.error) return { error: `Invalid exprA "${exprA}": ${resA.error}` }
  const resB = evaluateSelection(exprB, { structure: data, named })
  if (resB.error) return { error: `Invalid exprB "${exprB}": ${resB.error}` }

  const contacts = detectContacts(data, resA.mask, resB.mask, { cutoff })
  const fmtRes = (ri: number) => {
    const r = data.residues[ri]
    return `${r.resName}${r.resSeq}:${r.chainId}`
  }
  const closestPairs = [...contacts.pairs]
    .sort((a, b) => a.minDist - b.minDist)
    .slice(0, 12)
    .map(p => ({
      resA: fmtRes(p.resA),
      resB: fmtRes(p.resB),
      minDistAngstrom: Number(p.minDist.toFixed(2)),
      atomPair: `${data.atoms.names[p.atomA]}—${data.atoms.names[p.atomB]}`,
      atomContacts: p.count,
    }))

  let buriedSasa: Record<string, unknown> | undefined
  if (args.computeSasa !== false && contacts.atomsA > 0 && contacts.atomsB > 0) {
    const bsa = computeBuriedSasa(data, resA.mask, resB.mask, { nPoints: 92 })
    const rankHotspots = (indices: number[]) =>
      [...indices]
        .sort((a, b) => bsa.perResidue[b] - bsa.perResidue[a])
        .slice(0, maxRes)
        .map(ri => ({
          residue: fmtRes(ri),
          deltaSasaA2: Number(bsa.perResidue[ri].toFixed(1)),
        }))
    buriedSasa = {
      buriedAA2: Number(bsa.buriedA.toFixed(1)),
      buriedBA2: Number(bsa.buriedB.toFixed(1)),
      totalBuriedA2: Number((bsa.buriedA + bsa.buriedB).toFixed(1)),
      interfaceAreaHalfSumA2: Number(((bsa.buriedA + bsa.buriedB) / 2).toFixed(1)),
      coreResiduesACount: bsa.coreA.length,
      coreResiduesBCount: bsa.coreB.length,
      topHotspotsA: rankHotspots(bsa.coreA),
      topHotspotsB: rankHotspots(bsa.coreB),
      computeMs: Math.round(bsa.ms),
    }
  }

  // 按链组装参与界面互作的蛋白残基侧链选择表达式（含 CA 使侧链棍与卡通主链无缝衔接）
  const buildSidechainSelector = (resIndices: number[]): string | null => {
    const byChain = new Map<string, number[]>()
    for (const ri of resIndices) {
      const r = data.residues[ri]
      if (!r || !r.polymer) continue
      const ch = (r.chainId || '').trim()
      let list = byChain.get(ch)
      if (!list) { list = []; byChain.set(ch, list) }
      list.push(r.resSeq)
    }
    const clauses: string[] = []
    for (const [ch, nums] of byChain.entries()) {
      const uniq = [...new Set(nums)].sort((a, b) => a - b)
      if (!uniq.length) continue
      const resiExpr = `resi ${uniq.join('+')}`
      clauses.push(ch ? `(chain ${ch} and ${resiExpr})` : `(${resiExpr})`)
    }
    return clauses.length ? `(${clauses.join(' or ')}) and (sidechain or name CA)` : null
  }
  const interfaceSidechainSelector = buildSidechainSelector([...contacts.residuesA, ...contacts.residuesB])

  return {
    structure: target.name,
    exprA,
    exprB,
    cutoffAngstrom: cutoff,
    contactResiduePairs: contacts.pairs.length,
    interfaceResiduesACount: contacts.residuesA.length,
    interfaceResiduesBCount: contacts.residuesB.length,
    interfaceResiduesA: contacts.residuesA.slice(0, maxRes).map(fmtRes),
    interfaceResiduesB: contacts.residuesB.slice(0, maxRes).map(fmtRes),
    closestPairs,
    ...(buriedSasa ? { buriedSasa } : {}),
    ...(interfaceSidechainSelector ? {
      interfaceSidechainSelector,
      recommendedShowSidechainCommands: [
        `show sticks, ${interfaceSidechainSelector}`,
        `color element, ${interfaceSidechainSelector}`,
      ],
      visualHint: 'When visualizing protein-protein interface interactions, run recommendedShowSidechainCommands together with contacts/hbonds so interacting interface sidechains are visibly rendered as sticks.',
    } : {}),
  }
}

export interface CheckGeometryArgs {
  modelName?: string
  chain?: string
  maxOutliers?: number
}

/** 只读拉氏图几何质量评估（复用 rama.ts：favored / allowed / outlier 比例与离群残基明细） */
export function checkGeometry(args: CheckGeometryArgs = {}): Record<string, unknown> {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }
  const { data } = target
  const rama = computeRama(data)
  const chainFilter = args.chain?.trim().toUpperCase()
  const maxOutliers = Math.max(1, Math.min(50, Number(args.maxOutliers) || 25))

  const pts = chainFilter
    ? rama.points.filter(p => data.residues[p.resIdx].chainId.trim().toUpperCase() === chainFilter)
    : rama.points

  let favored = 0, allowed = 0, outlier = 0
  const outlierList: Array<{ chain: string; resName: string; resSeq: number; phi: number; psi: number }> = []
  for (const p of pts) {
    if (p.cls === 0) favored++
    else if (p.cls === 1) allowed++
    else {
      outlier++
      if (outlierList.length < maxOutliers) {
        const r = data.residues[p.resIdx]
        outlierList.push({
          chain: r.chainId,
          resName: r.resName,
          resSeq: r.resSeq,
          phi: Number(p.phi.toFixed(1)),
          psi: Number(p.psi.toFixed(1)),
        })
      }
    }
  }
  const total = pts.length
  const pct = (v: number) => total > 0 ? Number(((v / total) * 100).toFixed(2)) : 0

  return {
    structure: target.name,
    ...(chainFilter ? { chain: chainFilter } : {}),
    evaluatedResidues: total,
    skippedResidues: chainFilter ? undefined : rama.skipped,
    favored: { count: favored, percent: pct(favored) },
    allowed: { count: allowed, percent: pct(allowed) },
    outliers: { count: outlier, percent: pct(outlier), residues: outlierList },
    computeMs: Math.round(rama.ms),
  }
}

export interface InspectPoreArgs {
  modelName?: string
  maxR?: number
  samples?: number
}

/** 只读 HOLE 式通道孔径剖面分析（复用 pore.ts：收缩瓶颈半径、区域分级与瓶颈衬里残基） */
export function inspectPore(args: InspectPoreArgs = {}): Record<string, unknown> {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }
  const { data } = target
  const maxR = Math.max(3, Math.min(20, Number(args.maxR) || 8))
  const samples = Math.max(24, Math.min(240, Number(args.samples) || 96))
  const pore = computePoreProfile(data, { maxR, samples })
  const cr = pore.constriction.r
  const ct = pore.constriction.t
  const zoneClass = cr < HOLE_NARROW
    ? 'narrow (<1.15 Å, hydrated ions occluded)'
    : cr <= HOLE_MAX_GREEN
      ? 'single-water (1.15-2.30 Å, single hydrated ion passable)'
      : 'wide (>2.30 Å, open vestibule)'

  const cx = pore.origin[0] + ct * pore.dir[0]
  const cy = pore.origin[1] + ct * pore.dir[1]
  const cz = pore.origin[2] + ct * pore.dir[2]
  const pos = data.atoms.positions
  const elements = data.atoms.elements
  const bestByRes = new Map<number, { dist: number; atomName: string }>()
  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer || r.water) continue
    let minD = Infinity
    let minAtom = ''
    for (let i = r.start; i < r.end; i++) {
      if (elements[i] === 'H' || elements[i] === 'D') continue
      const d = Math.hypot(pos[i * 3] - cx, pos[i * 3 + 1] - cy, pos[i * 3 + 2] - cz)
      if (d < minD) { minD = d; minAtom = data.atoms.names[i] }
    }
    if (minD < cr + 5.0) bestByRes.set(ri, { dist: minD, atomName: minAtom })
  }
  const liningResidues = [...bestByRes.entries()]
    .sort((a, b) => a[1].dist - b[1].dist)
    .slice(0, 8)
    .map(([ri, info]) => {
      const r = data.residues[ri]
      return {
        residue: `${r.resName}${r.resSeq}:${r.chainId}`,
        atom: info.atomName,
        distToAxisAngstrom: Number(info.dist.toFixed(2)),
      }
    })

  return {
    structure: target.name,
    axisMethod: pore.method ?? 'pca',
    channelSpanAngstrom: Number(pore.span.toFixed(1)),
    constrictionRadiusAngstrom: Number(cr.toFixed(2)),
    constrictionAxisPosAngstrom: Number(ct.toFixed(1)),
    constrictionClass: zoneClass,
    transmembraneZone: pore.zone
      ? { centerT: Number(pore.zone.center.toFixed(1)), halfWidth: Number(pore.zone.halfWidth.toFixed(1)) }
      : null,
    constrictionLiningResidues: liningResidues,
    computeMs: Math.round(pore.ms),
  }
}

/** 只读电子密度图 / 冷冻电镜图当前状态（复用 map-store.ts） */
export function inspectDensityMap(): Record<string, unknown> {
  const { info, computing, computeMsg } = useMapStore.getState()
  if (computing) return { loaded: false, computing: true, statusMessage: computeMsg || 'Computing density map...' }
  if (!info) return { loaded: false, note: 'No density map is currently loaded. Use run_mol_command("map 2fofc <PDB_ID>") or "map fofc <PDB_ID>" to load one.' }
  return {
    loaded: true,
    name: info.name,
    source: info.source,
    pdbId: info.pdbId ?? null,
    kind: info.kind ?? (info.difference ? 'fofc' : 'density'),
    visible: info.visible,
    mode: info.mode,
    isoSigma: Number(info.iso.toFixed(2)),
    ...(info.difference ? { isoNegSigma: Number(info.isoNeg.toFixed(2)) } : {}),
    opacity: Number(info.opacity.toFixed(2)),
    dims: info.dims,
    voxelAngstrom: info.voxel.map(v => Number(v.toFixed(2))),
    stats: {
      mean: Number(info.mean.toFixed(3)),
      rms: Number(info.rms.toFixed(3)),
      min: Number(info.min.toFixed(3)),
      max: Number(info.max.toFixed(3)),
    },
    triangles: info.triangles,
    truncated: info.truncated,
  }
}

export interface GenerateLigand2DArgs {
  ligandExpr?: string
  targetExpr?: string
  cutoff?: number
  maxResidues?: number
  modelName?: string
}

/** 只读 2D 配体-蛋白互作分析与 LigPlot 风格 SVG 生成（金属配位/盐桥/氢键/π-π/疏水） */
export function generateLigand2DPlot(args: GenerateLigand2DArgs = {}): Record<string, unknown> & { dataUrl?: string } {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }
  const { id, data } = target
  const ligExpr = args.ligandExpr?.trim() || 'ligand'
  const tgtExpr = args.targetExpr?.trim() || 'polymer'
  const named = buildNamedMasks(id, data)
  const ligEval = evaluateSelection(ligExpr, { structure: data, named })
  if (ligEval.error) return { error: `Invalid ligandExpr "${ligExpr}": ${ligEval.error}` }
  const tgtEval = evaluateSelection(tgtExpr, { structure: data, named })
  if (tgtEval.error) return { error: `Invalid targetExpr "${tgtExpr}": ${tgtEval.error}` }

  const ligIdx = maskToIndices(ligEval.mask)
  const tgtIdx = maskToIndices(tgtEval.mask)
  if (!ligIdx.length) return { error: `Ligand selection "${ligExpr}" matched 0 atoms.` }
  if (!tgtIdx.length) return { error: `Target selection "${tgtExpr}" matched 0 atoms.` }

  const plot = computeLigand2DPlot(data, ligIdx, tgtIdx, {
    cutoff: args.cutoff,
    maxResidues: args.maxResidues,
    ligandLabel: ligExpr === 'ligand' ? undefined : ligExpr,
  })
  return {
    structure: plot.structure,
    ligandLabel: plot.ligandLabel,
    ligandAtomCount: plot.ligandAtomCount,
    cutoffAngstrom: plot.cutoffAngstrom,
    counts: plot.counts,
    totalInteractions: plot.totalInteractions,
    residues: plot.residues.map(r => ({
      residue: r.residue,
      primaryKind: r.primaryKind,
      kinds: r.kinds,
      minDistanceAngstrom: r.minDistance,
      closestLigandAtom: r.closestLigandAtom,
      closestProteinAtom: r.closestProteinAtom,
    })),
    topInteractions: plot.interactions.slice(0, 20).map(it => ({
      kind: it.kind,
      ligandAtom: it.ligandAtom,
      residue: it.residue,
      proteinAtom: it.proteinAtom,
      distanceAngstrom: it.distance,
    })),
    dataUrl: plot.dataUrl,
  }
}

export interface InspectPocketsArgs {
  modelName?: string
  chain?: string
  spacing?: number
  minVolume?: number
  maxPockets?: number
}

/** 只读 Apo/无配体表面结合口袋与空腔探测（14 射线包埋度 + 6 连通聚类） */
export function inspectPockets(args: InspectPocketsArgs = {}): Record<string, unknown> {
  const target = resolveTargetStructure(args.modelName)
  if ('error' in target) return { error: target.error }
  const res = detectProteinPockets(target.data, {
    chain: args.chain,
    spacing: args.spacing,
    minVolume: args.minVolume,
    maxPockets: args.maxPockets,
  })
  return {
    structure: res.structure,
    ...(args.chain?.trim() ? { chain: args.chain.trim().toUpperCase() } : {}),
    gridSpacingAngstrom: res.gridSpacingAngstrom,
    polymerHeavyAtoms: res.polymerHeavyAtoms,
    totalPocketsFound: res.totalPocketsFound,
    pockets: res.pockets,
    computeMs: res.computeMs,
  }
}

export interface CompareStructuresArgs {
  mobileModel?: string
  refModel?: string
  mobileChain?: string
  refChain?: string
  maxDiffResidues?: number
}

/** 只读多结构叠合对比：计算 Cα RMSD、TM-score 近似值、序列一致率、突变位点及构象偏移热点残基 */
export function compareStructures(args: CompareStructuresArgs = {}): Record<string, unknown> {
  const s = useMolStore.getState()
  if (s.structures.length < 2) {
    return { error: `Need at least 2 loaded structures to compare (currently ${s.structures.length}). Load a second structure first.` }
  }
  const findEntry = (name?: string, fallbackIdx = 0) => {
    if (name?.trim()) {
      const q = name.trim().toLowerCase()
      return s.structures.find(x => x.name.toLowerCase() === q || x.id === name.trim())
    }
    return s.structures[fallbackIdx]
  }
  const refEntry = args.refModel?.trim()
    ? findEntry(args.refModel, 0)
    : (s.structures.find(x => x.id === s.activeId) ?? s.structures[0])
  const mobileEntry = args.mobileModel?.trim()
    ? findEntry(args.mobileModel, 1)
    : (s.structures.find(x => x.id !== refEntry?.id) ?? s.structures[1])

  if (!refEntry || !mobileEntry || refEntry.id === mobileEntry.id) {
    return { error: `Could not resolve two distinct structures. Loaded: ${s.structures.map(x => x.name).join(', ')}` }
  }
  const refData = dataRegistry.get(refEntry.id)
  const mobData = dataRegistry.get(mobileEntry.id)
  if (!refData || !mobData) return { error: 'Structure data unavailable in registry.' }

  const sup = superposeStructures(mobData, refData, args.mobileChain, args.refChain)
  if (!sup.ok) return { error: sup.error || 'Superposition failed.' }

  const R = quatToMatrix(sup.quat)
  const t = sup.translation
  const mp = mobData.atoms.positions
  const rp = refData.atoms.positions
  const maxDiff = Math.max(5, Math.min(30, Number(args.maxDiffResidues) || 15))

  const findCA = (data: StructureData, resIdx: number) => {
    const r = data.residues[resIdx]
    for (let i = r.start; i < r.end; i++) {
      if (data.atoms.names[i] === 'CA') return i
    }
    return -1
  }

  const Lref = Math.max(sup.matched, 1)
  const d0 = Math.max(0.5, 1.24 * Math.cbrt(Math.max(1, Lref - 15)) - 1.8)
  let tmSum = 0
  let identical = 0
  let ssChanged = 0

  const shifts: Array<{
    mobileResidue: string
    refResidue: string
    mobileResSeq: number
    caShiftAngstrom: number
    isMutation: boolean
    ssChange?: string
  }> = []
  const mutations: Array<{
    position: string
    change: string
    caShiftAngstrom: number
  }> = []

  for (const [mRi, rRi] of sup.pairs) {
    const mCa = findCA(mobData, mRi)
    const rCa = findCA(refData, rRi)
    if (mCa < 0 || rCa < 0) continue
    const mx = mp[mCa * 3], my = mp[mCa * 3 + 1], mz = mp[mCa * 3 + 2]
    const tx = R[0][0] * mx + R[0][1] * my + R[0][2] * mz + t[0]
    const ty = R[1][0] * mx + R[1][1] * my + R[1][2] * mz + t[1]
    const tz = R[2][0] * mx + R[2][1] * my + R[2][2] * mz + t[2]
    const dist = Math.hypot(tx - rp[rCa * 3], ty - rp[rCa * 3 + 1], tz - rp[rCa * 3 + 2])
    tmSum += 1 / (1 + (dist / d0) ** 2)

    const mRes = mobData.residues[mRi]
    const rRes = refData.residues[rRi]
    const isMut = mRes.resName.toUpperCase() !== rRes.resName.toUpperCase()
    if (!isMut) identical++
    const ssDiff = mRes.ss !== rRes.ss ? `${rRes.ss}->${mRes.ss}` : undefined
    if (ssDiff) ssChanged++

    const item = {
      mobileResidue: `${mRes.resName}${mRes.resSeq}:${mRes.chainId}`,
      refResidue: `${rRes.resName}${rRes.resSeq}:${rRes.chainId}`,
      mobileResSeq: mRes.resSeq,
      caShiftAngstrom: Number(dist.toFixed(2)),
      isMutation: isMut,
      ...(ssDiff ? { ssChange: ssDiff } : {}),
    }
    shifts.push(item)
    if (isMut && mutations.length < 30) {
      mutations.push({
        position: `${rRes.chainId}:${rRes.resSeq} / ${mRes.chainId}:${mRes.resSeq}`,
        change: `${rRes.resName}->${mRes.resName}`,
        caShiftAngstrom: item.caShiftAngstrom,
      })
    }
  }

  const topShifted = [...shifts]
    .sort((a, b) => b.caShiftAngstrom - a.caShiftAngstrom)
    .slice(0, maxDiff)

  const highShiftSeqs = topShifted
    .filter(x => x.caShiftAngstrom >= 1.5)
    .map(x => x.mobileResSeq)
    .sort((a, b) => a - b)
  const relFallbackSeqs = !highShiftSeqs.length
    ? topShifted
        .filter(x => x.caShiftAngstrom >= 0.2)
        .slice(0, 5)
        .map(x => x.mobileResSeq)
        .sort((a, b) => a - b)
    : []
  const hotspotSeqs = highShiftSeqs.length ? highShiftSeqs : relFallbackSeqs
  const hotspotMode = highShiftSeqs.length ? 'absolute (>=1.5 Å)' : (relFallbackSeqs.length ? 'relative (top 5)' : undefined)
  const hotspotSelectExpr = hotspotSeqs.length
    ? `(chain ${sup.mobileChain} and resi ${[...new Set(hotspotSeqs)].join('+')})`
    : undefined

  return {
    mobileStructure: mobileEntry.name,
    refStructure: refEntry.name,
    mobileChain: sup.mobileChain,
    refChain: sup.refChain,
    alignedResidues: sup.matched,
    sequenceIdentityPercent: Number(((identical / Math.max(1, shifts.length)) * 100).toFixed(1)),
    caRmsdAngstrom: Number(sup.rmsd.toFixed(2)),
    tmScoreApprox: Number((tmSum / Math.max(1, shifts.length)).toFixed(3)),
    mutationCount: shifts.filter(x => x.isMutation).length,
    secondaryStructureChangedCount: ssChanged,
    maxCaShiftAngstrom: topShifted[0]?.caShiftAngstrom ?? 0,
    mutations: mutations.slice(0, 20),
    topDivergentResidues: topShifted.map(({ mobileResSeq: _s, ...rest }) => rest),
    ...(hotspotSelectExpr ? { hotspotSelectExpr, hotspotMode } : {}),
    superposeCommand: `superpose ${mobileEntry.name} onto ${refEntry.name} chain ${sup.mobileChain} to ${sup.refChain}`,
  }
}

/** V3-A：点突变结构影响模拟（只读，零副作用，不修改场景原子） */
export function simulateMutation(args: {
  model?: string
  chain?: string
  resSeq?: number
  toRes?: string
  mutation?: string
}): Record<string, unknown> {
  const resolved = resolveTargetStructure(args.model)
  if ('error' in resolved) return resolved
  const { name, data } = resolved

  let chain = args.chain?.trim() || ''
  let resSeq = typeof args.resSeq === 'number' && Number.isFinite(args.resSeq) ? Math.round(args.resSeq) : NaN
  let toRes = args.toRes?.trim() || ''

  // 支持简写突变字符串：如 "A:H58A"、"H58A"、"A:HIS58ALA"
  if (args.mutation && (!chain || !Number.isFinite(resSeq) || !toRes)) {
    const raw = args.mutation.trim()
    const m = raw.match(/^(?:([A-Za-z0-9])\s*:\s*)?([A-Za-z]{1,3})?\s*(-?\d+)\s*([A-Za-z]{1,3})$/)
    if (m) {
      if (!chain && m[1]) chain = m[1].toUpperCase()
      if (!Number.isFinite(resSeq)) resSeq = Number(m[3])
      if (!toRes) toRes = m[4]
    }
  }
  if (!chain) {
    // 默认取第一条蛋白链
    const firstChain = data.chains.find(c => c.type === 'protein')
    chain = firstChain?.id ?? data.chains[0]?.id ?? 'A'
  }
  if (!Number.isFinite(resSeq) || !toRes) {
    return {
      error: 'Please provide either mutation shorthand (e.g. "A:H58A" or "H58A") or explicit chain, resSeq, and toRes.',
    }
  }

  const res = simulatePointMutation(data, { chain, resSeq, toRes })
  if ('error' in res) return res
  return {
    ...res,
    structure: name,
  }
}

/** V3-B / v5：出版级多面板复合图表合成（A: 3D视口 / B: 稳定化网络或 ΔCα/RMSF 曲线或 Cryo-EM RSCC 或 PAE 热图或 2D 配体互作或 Apo 口袋 / C: 拉氏图 + MolProbity / D: 量化摘要） */
export function composeFigure(args: {
  model?: string
  title?: string
  subtitle?: string
  viewportImage?: string
  ligandExpr?: string
  targetExpr?: string
  includeLigand2D?: boolean
  conservation?: import('../conservation').ConservationReport | null
  locRes?: { map: import('../locres').LocResMapData; minA: number; maxA: number; palette: import('../locres').LocResPalette } | null
  stabilizingNet?: import('../stabilizing-net').StabilizingNetworkReport | null
  rmsdReport?: import('../rmsd-profile').RmsdProfileReport | null
  mapFit?: import('../map-store').MapFitReport | null
  clashReport?: import('../clash').ClashReport | null
  pae?: import('../pae').PaeMatrix | null
  paeImage?: string
  paeThreshold?: number
  footnote?: string
}): { summary: Record<string, unknown>; dataUrl?: string; error?: string } {
  const resolved = resolveTargetStructure(args.model)
  if ('error' in resolved) return { summary: resolved, error: resolved.error }
  const { id, name, data } = resolved

  let ligandIndices: number[] | undefined
  let targetIndices: number[] | undefined
  let ligandLabel: string | undefined

  if (!args.conservation && !args.locRes && !args.stabilizingNet && !args.rmsdReport && !args.mapFit && !args.pae && args.includeLigand2D !== false) {
    const named = buildNamedMasks(id, data)
    const ligExpr = args.ligandExpr?.trim()
    if (ligExpr) {
      const ligMask = evaluateSelection(ligExpr, { structure: data, named })
      const idxs = maskToIndices(ligMask.mask)
      if (idxs.length > 0) {
        ligandIndices = idxs
        ligandLabel = ligExpr
        // 若未显式传 targetExpr，自动以该配体所在链的聚合物为受体
        if (!args.targetExpr?.trim()) {
          const ligRes = data.residues.find(r => idxs[0] >= r.start && idxs[0] < r.end)
          const tgtExpr = ligRes?.chainId ? `chain ${ligRes.chainId} and polymer` : 'polymer'
          const tgtMask = evaluateSelection(tgtExpr, { structure: data, named })
          const tIdxs = maskToIndices(tgtMask.mask)
          if (tIdxs.length > 0) targetIndices = tIdxs
        }
      }
    } else {
      // 自动探测第一个非水小分子配体（至少 4 个原子）
      for (const r of data.residues) {
        if (r.water || r.polymer || !r.hetero || (r.end - r.start) < 4) continue
        const idxs: number[] = []
        for (let i = r.start; i < r.end; i++) idxs.push(i)
        ligandIndices = idxs
        ligandLabel = `${r.resName}${r.resSeq} (Chain ${r.chainId})`
        const tgtMask = evaluateSelection(`chain ${r.chainId} and polymer`, { structure: data, named })
        const tIdxs = maskToIndices(tgtMask.mask)
        if (tIdxs.length > 0) targetIndices = tIdxs
        break
      }
    }
    if (args.targetExpr?.trim()) {
      const tgtMask = evaluateSelection(args.targetExpr.trim(), { structure: data, named })
      const tIdxs = maskToIndices(tgtMask.mask)
      if (tIdxs.length > 0) targetIndices = tIdxs
    }
  }

  const fig = buildCompositeFigureSvg(data, {
    title: args.title?.trim() || `${name} — Structural Analysis`,
    subtitle: args.subtitle?.trim(),
    viewportImage: args.viewportImage,
    ligandIndices,
    targetIndices,
    ligandLabel,
    conservation: args.conservation,
    locRes: args.locRes,
    stabilizingNet: args.stabilizingNet,
    rmsdReport: args.rmsdReport,
    mapFit: args.mapFit,
    clashReport: args.clashReport,
    pae: args.pae,
    paeImage: args.paeImage,
    paeThreshold: args.paeThreshold,
    footnote: args.footnote?.trim(),
  })

  return {
    dataUrl: fig.dataUrl,
    summary: {
      structure: name,
      title: fig.title,
      panels: fig.panels,
      ramaFavoredPercent: fig.ramaFavoredPercent,
      ramaOutlierCount: fig.ramaOutlierCount,
      clashscore: fig.clashscore,
      clashCount: fig.clashCount,
      severeClashCount: fig.severeClashCount,
      chainBreakCount: fig.chainBreakCount,
      cisNonProCount: fig.cisNonProCount,
      ...(fig.netTotal !== undefined ? { netTotal: fig.netTotal } : {}),
      ...(fig.netDisulfide !== undefined ? { netDisulfide: fig.netDisulfide } : {}),
      ...(fig.netSaltBridge !== undefined ? { netSaltBridge: fig.netSaltBridge } : {}),
      ...(fig.netPiStack !== undefined ? { netPiStack: fig.netPiStack } : {}),
      ...(fig.netInter !== undefined ? { netInter: fig.netInter } : {}),
      ...(fig.rmsdMode !== undefined ? { rmsdMode: fig.rmsdMode } : {}),
      ...(fig.rmsdGlobal !== undefined ? { rmsdGlobal: fig.rmsdGlobal } : {}),
      ...(fig.rmsdMean !== undefined ? { rmsdMean: fig.rmsdMean } : {}),
      ...(fig.rmsdMax !== undefined ? { rmsdMax: fig.rmsdMax } : {}),
      ...(fig.rmsdFlaggedCount !== undefined ? { rmsdFlaggedCount: fig.rmsdFlaggedCount } : {}),
      ...(fig.mapMeanRscc !== undefined ? { mapMeanRscc: fig.mapMeanRscc } : {}),
      ...(fig.mapMeanSigma !== undefined ? { mapMeanSigma: fig.mapMeanSigma } : {}),
      ...(fig.mapLowRsccCount !== undefined ? { mapLowRsccCount: fig.mapLowRsccCount } : {}),
      ...(fig.paeDomainCount !== undefined ? { paeDomainCount: fig.paeDomainCount } : {}),
      ...(fig.paeChainCount !== undefined ? { paeChainCount: fig.paeChainCount } : {}),
      ...(fig.conservationMeanGrade !== undefined ? { conservationMeanGrade: fig.conservationMeanGrade } : {}),
      ...(fig.conservationConservedCount !== undefined ? { conservationConservedCount: fig.conservationConservedCount } : {}),
      ...(fig.locResMeanA !== undefined ? { locResMeanA: fig.locResMeanA } : {}),
      ...(fig.locResP5A !== undefined ? { locResP5A: fig.locResP5A } : {}),
      ...(fig.locResP95A !== undefined ? { locResP95A: fig.locResP95A } : {}),
      svgBytes: fig.svg.length,
      note: 'Publication-grade 4-panel composite SVG generated and attached inline with download link.',
    },
  }
}

/** V4-A：批量丙氨酸扫描（只读，按选择表达式或自动口袋/界面残基批量评估 X→ALA 热点并生成热图 SVG） */
export function scanAlanineHotspots(args: {
  selection?: string
  model?: string
  title?: string
  maxResidues?: number
}): { summary: Record<string, unknown>; dataUrl?: string; error?: string } {
  const resolved = resolveTargetStructure(args.model)
  if ('error' in resolved) return { summary: resolved, error: resolved.error }
  const { id, name, data } = resolved

  const named = buildNamedMasks(id, data)
  let selExpr = args.selection?.trim() || ''
  if (!selExpr) {
    const firstLig = data.residues.find(r => !r.water && !r.polymer && r.hetero && (r.end - r.start) >= 4)
    if (firstLig) {
      selExpr = `byres(within 4.5 of (resn ${firstLig.resName} and chain ${firstLig.chainId})) and chain ${firstLig.chainId} and polymer`
    } else {
      const firstProt = data.chains.find(c => c.type === 'protein')
      selExpr = firstProt ? `chain ${firstProt.id} and polymer` : 'polymer'
    }
  }

  const evalRes = evaluateSelection(selExpr, { structure: data, named })
  const atomIndices = maskToIndices(evalRes.mask)
  if (!atomIndices.length) {
    const error = `Selection "${selExpr}" matched 0 atoms in "${name}".`
    return { summary: { error, selection: selExpr }, error }
  }

  const resSet = new Set<number>()
  for (const ai of atomIndices) {
    const ri = data.atomResidue[ai]
    if (ri !== undefined) resSet.add(ri)
  }

  const scan = runAlanineScan(data, [...resSet], {
    title: args.title?.trim(),
    maxResidues: args.maxResidues,
  })
  if ('error' in scan) return { summary: scan, error: scan.error }

  return {
    dataUrl: scan.dataUrl,
    summary: {
      structure: name,
      selection: selExpr,
      scannedCount: scan.scannedCount,
      skippedAlaGlyCount: scan.skippedAlaGlyCount,
      truncatedCount: scan.truncatedCount,
      criticalCount: scan.criticalCount,
      moderateCount: scan.moderateCount,
      neutralCount: scan.neutralCount,
      topHotspots: scan.hotspots.slice(0, 15),
      ...(scan.hotspotSelectExpr ? { hotspotSelectExpr: scan.hotspotSelectExpr } : {}),
      svgBytes: scan.svg.length,
      note: 'Alanine scanning hotspot chart SVG generated and attached inline with download link.',
    },
  }
}

/** V5-B：单点 19-AA 饱和突变扫描（只读，评估目标残基全部 19 种替换并生成排序柱状图 SVG） */
export function scanSiteSaturation(args: {
  site?: string
  chain?: string
  resSeq?: number
  title?: string
  model?: string
}): { summary: Record<string, unknown>; dataUrl?: string; error?: string } {
  const resolved = resolveTargetStructure(args.model)
  if ('error' in resolved) return { summary: resolved, error: resolved.error }
  const { name, data } = resolved

  let chain = args.chain?.trim().toUpperCase()
  let resSeq = typeof args.resSeq === 'number' && Number.isFinite(args.resSeq) ? Math.round(args.resSeq) : NaN
  if ((!Number.isFinite(resSeq) || !chain) && typeof args.site === 'string' && args.site.trim()) {
    const raw = args.site.trim().replace(/\s+/g, '')
    // 支持 A:H87 / A:87 / A87 / H87 / HIS87
    const m = raw.match(/^(?:([A-Za-z0-9]):)?(?:[A-Za-z]{1,3})?(-?\d+)$/)
    if (m) {
      if (!chain && m[1]) chain = m[1].toUpperCase()
      if (!Number.isFinite(resSeq)) resSeq = parseInt(m[2], 10)
    }
  }
  if (!Number.isFinite(resSeq)) {
    const error = 'Missing residue number. Provide site (e.g. "A:H87" or "A:58") or explicit chain + resSeq.'
    return { summary: { error }, error }
  }

  const scan = runSiteSaturationScan(data, {
    chain,
    resSeq,
    title: args.title?.trim(),
  })
  if ('error' in scan) return { summary: scan, error: scan.error }

  return {
    dataUrl: scan.dataUrl,
    summary: {
      structure: name,
      site: scan.siteLabel,
      chain: scan.chain,
      resSeq: scan.resSeq,
      wtResName: scan.wtResName,
      burialState: scan.burialState,
      wtInteractionCount: scan.wtInteractionCount,
      toleratedCount: scan.toleratedCount,
      mildCount: scan.mildCount,
      destabilizingClashCount: scan.destabilizingClashCount,
      destabilizingHBondCavityCount: scan.destabilizingHBondCavityCount,
      bestTolerated: scan.bestTolerated,
      mostDestabilizing: scan.mostDestabilizing,
      mutations: scan.mutations,
      selectExpr: scan.selectExpr,
      focusCommand: scan.focusCommand,
      svgBytes: scan.svg.length,
      note: '19-AA site-saturation mutagenesis chart SVG generated and attached inline with download link.',
    },
  }
}

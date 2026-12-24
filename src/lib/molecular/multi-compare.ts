// 多结构全两两 Cα RMSD 矩阵与结合口袋 / 配体接触对比引擎（支持 WebWorker 批量 Kabsch RMSD 卸载）
import { create } from 'zustand'
import { dataRegistry, useMolStore } from './store'
import { alignSequences, extractAllSequences, superposeStructures } from './superpose'
import { detectProteinPockets } from './pockets'
import { runWorkerKernel } from './worker-pool'
import type { StructureData } from './parser'

export interface PairwiseRmsdCell {
  i: number
  j: number
  rmsd: number | null
  matched: number
  mobileChain: string
  refChain: string
}

export interface StructurePocketSummary {
  structureId: string
  name: string
  atomCount: number
  residueCount: number
  ligandCount: number
  ligandNames: string[]
  ligandContactCount: number
  pocketCount: number
  topPocketVolume: number
  topPocketHydrophobic: number
  topPocketDruggability: 'high' | 'moderate' | 'low' | 'none'
  topPocketSelectExpr: string | null
}

export interface MultiCompareResult {
  ids: string[]
  names: string[]
  rmsdMatrix: (number | null)[][]
  matchedMatrix: number[][]
  pairDetails: PairwiseRmsdCell[]
  minRmsd: number
  maxRmsd: number
  meanRmsd: number
  pockets: StructurePocketSummary[]
  computeMs: number
  inWorker?: boolean
}

/** 统计单结构蛋白-配体 4.0 Å 内重原子接触数与配体名称列表 */
function summarizeLigandContacts(data: StructureData): {
  ligandCount: number
  ligandNames: string[]
  contactCount: number
} {
  const { atoms, residues } = data
  const pos = atoms.positions
  const els = atoms.elements
  const ligResIndices: number[] = []
  const ligNamesSet = new Set<string>()
  const ligAtoms: number[] = []

  for (let ri = 0; ri < residues.length; ri++) {
    const r = residues[ri]
    if (!r || r.polymer || r.water) continue
    // 排除单原子常见离子，仅保留 >= 4 原子的有机配体/辅因子
    let heavy = 0
    for (let ai = r.start; ai < r.end; ai++) {
      if (els[ai] !== 'H') heavy++
    }
    if (heavy < 4) continue
    ligResIndices.push(ri)
    ligNamesSet.add(r.resName)
    for (let ai = r.start; ai < r.end; ai++) {
      if (els[ai] !== 'H') ligAtoms.push(ai)
    }
  }

  if (ligAtoms.length === 0) {
    return { ligandCount: 0, ligandNames: [], contactCount: 0 }
  }

  // 配体包围盒 + 4.1 Å 边距快速预筛
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (const ai of ligAtoms) {
    const o = ai * 3
    const x = pos[o], y = pos[o + 1], z = pos[o + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  const pad = 4.1
  minX -= pad; minY -= pad; minZ -= pad
  maxX += pad; maxY += pad; maxZ += pad

  const cutoff2 = 4.0 * 4.0
  let contactCount = 0
  for (let ri = 0; ri < residues.length; ri++) {
    const r = residues[ri]
    if (!r || !r.polymer) continue
    for (let ai = r.start; ai < r.end; ai++) {
      if (els[ai] === 'H') continue
      const o = ai * 3
      const x = pos[o], y = pos[o + 1], z = pos[o + 2]
      if (x < minX || x > maxX || y < minY || y > maxY || z < minZ || z > maxZ) continue
      for (let k = 0; k < ligAtoms.length; k++) {
        const bo = ligAtoms[k] * 3
        const dx = x - pos[bo]
        const dy = y - pos[bo + 1]
        const dz = z - pos[bo + 2]
        if (dx * dx + dy * dy + dz * dz <= cutoff2) {
          contactCount++
          break
        }
      }
    }
  }

  return {
    ligandCount: ligResIndices.length,
    ligandNames: Array.from(ligNamesSet).slice(0, 4),
    contactCount,
  }
}


/** 导出两两 RMSD 矩阵与口袋对比表为 CSV */
export function exportMultiCompareCsv(result: MultiCompareResult): string {
  const lines: string[] = []
  lines.push('# Pairwise CA RMSD Matrix (Angstrom)')
  lines.push(['Structure', ...result.names.map((n) => `"${n.replace(/"/g, '""')}"`)].join(','))
  for (let i = 0; i < result.names.length; i++) {
    const row = [
      `"${result.names[i].replace(/"/g, '""')}"`,
      ...result.rmsdMatrix[i].map((v) => (v === null ? '' : v.toFixed(2))),
    ]
    lines.push(row.join(','))
  }
  lines.push('')
  lines.push('# Pocket & Ligand Comparison')
  lines.push('Structure,PolymerResidues,LigandCount,Ligands,LigandContacts_4A,PocketsFound,TopPocketVol_A3,TopPocketHydrophobic,Druggability')
  for (const p of result.pockets) {
    lines.push([
      `"${p.name.replace(/"/g, '""')}"`,
      p.residueCount,
      p.ligandCount,
      `"${p.ligandNames.join(';')}"`,
      p.ligandContactCount,
      p.pocketCount,
      p.topPocketVolume,
      `${Math.round(p.topPocketHydrophobic * 100)}%`,
      p.topPocketDruggability,
    ].join(','))
  }
  return lines.join('\n')
}

/** 异步版多结构矩阵计算：将两两匹配 Cα 坐标的 Horn-Kabsch RMSD 批量卸载至 WebWorker 池，失败时自动降级主线程 */
export async function computeMultiStructureMatrixAsync(structureIds?: string[]): Promise<MultiCompareResult | null> {
  const t0 = performance.now()
  const store = useMolStore.getState()
  const candidates = (structureIds && structureIds.length > 0
    ? store.structures.filter((s) => structureIds.includes(s.id))
    : store.structures
  ).filter((s) => dataRegistry.has(s.id))

  if (candidates.length < 2) return null

  const n = candidates.length
  const ids = candidates.map((s) => s.id)
  const names = candidates.map((s) => s.name)
  const datas = ids.map((id) => dataRegistry.get(id)!)
  const primarySeqs = datas.map((d) => extractAllSequences(d)[0] ?? null)

  interface PairJobMeta {
    i: number
    j: number
    matched: number
    mobileChain: string
    refChain: string
    a: Float32Array
    b: Float32Array
  }
  const pairMetas: PairJobMeta[] = []
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const si = primarySeqs[i]
      const sj = primarySeqs[j]
      if (!si || !sj) {
        pairMetas.push({ i, j, matched: 0, mobileChain: si?.chainId ?? '', refChain: sj?.chainId ?? '', a: new Float32Array(0), b: new Float32Array(0) })
        continue
      }
      const aligned = alignSequences(si.sequence, sj.sequence).pairs
      const posI = datas[i].atoms.positions
      const posJ = datas[j].atoms.positions
      const aCoords: number[] = []
      const bCoords: number[] = []
      for (const [pi, pj] of aligned) {
        const ai = si.caAtoms[pi]
        const aj = sj.caAtoms[pj]
        if (ai < 0 || aj < 0) continue
        aCoords.push(posI[ai * 3], posI[ai * 3 + 1], posI[ai * 3 + 2])
        bCoords.push(posJ[aj * 3], posJ[aj * 3 + 1], posJ[aj * 3 + 2])
      }
      pairMetas.push({
        i,
        j,
        matched: aCoords.length / 3,
        mobileChain: si.chainId,
        refChain: sj.chainId,
        a: new Float32Array(aCoords),
        b: new Float32Array(bCoords),
      })
    }
  }

  const workerRes = await runWorkerKernel<{ rmsds: Float32Array }>(
    'rmsd-pairwise',
    { pairs: pairMetas.map((p) => ({ a: p.a, b: p.b })) },
    () => {
      const rmsds = new Float32Array(pairMetas.length)
      for (let k = 0; k < pairMetas.length; k++) {
        const { i, j } = pairMetas[k]
        const res = superposeStructures(datas[i], datas[j])
        rmsds[k] = res.ok && Number.isFinite(res.rmsd) ? res.rmsd : NaN
      }
      return { rmsds }
    },
  )

  const rmsdMatrix: (number | null)[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0 : null)),
  )
  const matchedMatrix: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? datas[i].residues.filter((r) => r.polymer).length : 0)),
  )
  const pairDetails: PairwiseRmsdCell[] = []
  let minRmsd = Infinity
  let maxRmsd = 0
  let sumRmsd = 0
  let validPairs = 0

  for (let k = 0; k < pairMetas.length; k++) {
    const meta = pairMetas[k]
    const raw = workerRes.data.rmsds[k]
    const val = Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null
    rmsdMatrix[meta.i][meta.j] = val
    rmsdMatrix[meta.j][meta.i] = val
    matchedMatrix[meta.i][meta.j] = meta.matched
    matchedMatrix[meta.j][meta.i] = meta.matched
    pairDetails.push({
      i: meta.i,
      j: meta.j,
      rmsd: val,
      matched: meta.matched,
      mobileChain: meta.mobileChain,
      refChain: meta.refChain,
    })
    if (val !== null) {
      if (val < minRmsd) minRmsd = val
      if (val > maxRmsd) maxRmsd = val
      sumRmsd += val
      validPairs++
    }
  }

  const pockets: StructurePocketSummary[] = candidates.map((s, idx) => {
    const data = datas[idx]
    const lig = summarizeLigandContacts(data)
    let pocketCount = 0
    let topPocketVolume = 0
    let topPocketHydrophobic = 0
    let topPocketDruggability: 'high' | 'moderate' | 'low' | 'none' = 'none'
    let topPocketSelectExpr: string | null = null

    try {
      const det = detectProteinPockets(data, { spacing: 1.5, minVolume: 80, maxPockets: 3 })
      pocketCount = det.totalPocketsFound
      if (det.pockets.length > 0) {
        const top = det.pockets[0]
        topPocketVolume = Math.round(top.volumeAngstrom3)
        topPocketHydrophobic = Math.round(top.hydrophobicFraction * 100) / 100
        topPocketDruggability = top.druggabilityHint
        topPocketSelectExpr = top.selectExpr
      }
    } catch {
      // 非蛋白或过小结构跳过口袋探测
    }

    return {
      structureId: s.id,
      name: s.name,
      atomCount: data.atoms.count,
      residueCount: data.residues.filter((r) => r.polymer).length,
      ligandCount: lig.ligandCount,
      ligandNames: lig.ligandNames,
      ligandContactCount: lig.contactCount,
      pocketCount,
      topPocketVolume,
      topPocketHydrophobic,
      topPocketDruggability,
      topPocketSelectExpr,
    }
  })

  return {
    ids,
    names,
    rmsdMatrix,
    matchedMatrix,
    pairDetails,
    minRmsd: validPairs > 0 ? minRmsd : 0,
    maxRmsd: validPairs > 0 ? maxRmsd : 0,
    meanRmsd: validPairs > 0 ? Math.round((sumRmsd / validPairs) * 100) / 100 : 0,
    pockets,
    computeMs: Math.round(performance.now() - t0),
    inWorker: workerRes.inWorker,
  }
}

interface MultiCompareState {
  result: MultiCompareResult | null
  computing: boolean
  error: string | null
  runAsync: (structureIds?: string[]) => Promise<MultiCompareResult | null>
  clear: () => void
}

export const useMultiCompareStore = create<MultiCompareState>((set) => ({
  result: null,
  computing: false,
  error: null,
  runAsync: async (structureIds) => {
    set({ computing: true, error: null })
    try {
      const res = await computeMultiStructureMatrixAsync(structureIds)
      if (!res) {
        set({ computing: false, error: 'Need at least 2 loaded structures' })
        return null
      }
      set({ result: res, computing: false, error: null })
      return res
    } catch (e) {
      set({ computing: false, error: e instanceof Error ? e.message : String(e) })
      return null
    }
  },
  clear: () => set({ result: null, error: null }),
}))

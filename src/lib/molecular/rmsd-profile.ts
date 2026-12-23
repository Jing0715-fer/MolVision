// 双结构逐残基 ΔCα 位移 & 多结构 / NMR·Morph 系综 Cα RMSF 构象变化分析引擎
// 复用 superpose.ts 的 Needleman-Wunsch 全局序列比对与 Horn 四元数最优刚体拟合，零外部依赖。
import { create } from 'zustand'
import type { StructureData } from './parser'
import { quatToMatrix, rigidFit, superposeStructures } from './superpose'
import { RMSD_DEFAULT_MAX } from './colors'

export type RmsdMode = 'dca' | 'rmsf'

export interface ResidueShiftPoint {
  /** 参考结构中的 data.residues 下标 */
  resIdx: number
  chainId: string
  resName: string
  resSeq: number
  iCode: string
  /** 位移量（Å）：双结构模式为 ΔCα，多结构/系综模式为 Cα RMSF */
  value: number
  /** 参与统计的构象/结构数 */
  sampleCount: number
  /** 是否超过当前高位移阈值 */
  flagged: boolean
  atomStart: number
  atomEnd: number
}

export interface ShiftSegment {
  chainId: string
  startSeq: number
  endSeq: number
  count: number
  meanValue: number
  maxValue: number
  resIndices: number[]
  selectExpr: string
}

export interface RmsdProfileReport {
  refStructureId: string
  refStructureName: string
  /** 对比来源描述（如 "vs 2HHB"、"4 structures" 或 "NMR ensemble (20 frames)"） */
  compareLabel: string
  mode: RmsdMode
  /** 参与对比的结构/帧总数 */
  stateCount: number
  /** 全局对齐 CA RMSD（双结构为精确刚体 RMSD；多态为平均各态 RMSD） */
  globalRmsd: number
  threshold: number
  /** 建议色阶上限（Å） */
  colorMax: number
  points: ResidueShiftPoint[]
  flaggedCount: number
  flaggedPercent: number
  min: number
  max: number
  mean: number
  median: number
  p75: number
  p90: number
  /** 连续高位移构象开关区段（按最大位移/长度排序） */
  segments: ShiftSegment[]
  ms: number
}

interface RmsdState {
  report: RmsdProfileReport | null
  setReport: (report: RmsdProfileReport | null) => void
  clear: () => void
}

export const useRmsdStore = create<RmsdState>()(set => ({
  report: null,
  setReport: report => set({ report }),
  clear: () => set({ report: null }),
}))

function findCaAtom(data: StructureData, resIdx: number): number {
  const r = data.residues[resIdx]
  if (!r) return -1
  for (let i = r.start; i < r.end; i++) {
    if (data.atoms.names[i] === 'CA') return i
  }
  return -1
}

function finalizeReport(
  refData: StructureData,
  mode: RmsdMode,
  compareLabel: string,
  stateCount: number,
  globalRmsd: number,
  rawPoints: Omit<ResidueShiftPoint, 'flagged'>[],
  thresholdOpt: number | undefined,
  t0: number,
): RmsdProfileReport {
  const vals = rawPoints.map(p => p.value)
  const sorted = [...vals].sort((a, b) => a - b)
  const n = sorted.length
  const pct = (q: number) => (n > 0 ? sorted[Math.min(n - 1, Math.max(0, Math.floor((n - 1) * q)))] : 0)
  const min = n > 0 ? sorted[0] : 0
  const max = n > 0 ? sorted[n - 1] : 0
  const mean = n > 0 ? vals.reduce((a, b) => a + b, 0) / n : 0
  const median = pct(0.5)
  const p75 = pct(0.75)
  const p90 = pct(0.9)
  const p95 = pct(0.95)

  const defaultTh = Math.max(1.0, Number(Math.min(Math.max(p75, 1.5), 4.0).toFixed(1)))
  const threshold = thresholdOpt !== undefined && Number.isFinite(thresholdOpt) ? thresholdOpt : defaultTh
  const colorMax = Math.max(2.0, Math.min(12.0, Number(Math.max(p95, RMSD_DEFAULT_MAX * 0.6).toFixed(1))))

  let flaggedCount = 0
  const points: ResidueShiftPoint[] = rawPoints.map(p => {
    const flagged = p.value >= threshold
    if (flagged) flaggedCount++
    return { ...p, flagged }
  })

  // 提取连续高位移区段（同链且残基号差 ≤ 2）
  const segments: ShiftSegment[] = []
  let cur: ResidueShiftPoint[] = []
  const flush = () => {
    if (cur.length === 0) return
    const first = cur[0]
    const last = cur[cur.length - 1]
    const segMean = cur.reduce((s, x) => s + x.value, 0) / cur.length
    const segMax = Math.max(...cur.map(x => x.value))
    const seqPart = first.resSeq === last.resSeq ? `resi ${first.resSeq}` : `resi ${first.resSeq}-${last.resSeq}`
    segments.push({
      chainId: first.chainId,
      startSeq: first.resSeq,
      endSeq: last.resSeq,
      count: cur.length,
      meanValue: segMean,
      maxValue: segMax,
      resIndices: cur.map(x => x.resIdx),
      selectExpr: `chain ${first.chainId} and ${seqPart}`,
    })
    cur = []
  }
  for (const p of points) {
    if (!p.flagged) {
      flush()
      continue
    }
    const prev = cur[cur.length - 1]
    if (prev && (prev.chainId !== p.chainId || p.resSeq - prev.resSeq > 2)) flush()
    cur.push(p)
  }
  flush()
  segments.sort((a, b) => b.maxValue - a.maxValue || b.count - a.count)

  return {
    refStructureId: refData.id,
    refStructureName: refData.name,
    compareLabel,
    mode,
    stateCount,
    globalRmsd,
    threshold,
    colorMax,
    points,
    flaggedCount,
    flaggedPercent: n > 0 ? Number(((flaggedCount / n) * 100).toFixed(1)) : 0,
    min,
    max,
    mean,
    median,
    p75,
    p90,
    segments,
    ms: performance.now() - t0,
  }
}

/** 双结构内存刚体叠合并计算逐残基 ΔCα 位移（Å） */
export function computePairwiseDca(
  refData: StructureData,
  mobData: StructureData,
  opts?: { refChain?: string; mobChain?: string; threshold?: number },
): { ok: true; report: RmsdProfileReport } | { ok: false; error: string } {
  const t0 = performance.now()
  const sup = superposeStructures(mobData, refData, opts?.mobChain, opts?.refChain)
  if (!sup.ok) return { ok: false, error: sup.error || 'Superposition failed' }

  const R = quatToMatrix(sup.quat)
  const [tx, ty, tz] = sup.translation
  const refPos = refData.atoms.positions
  const mobPos = mobData.atoms.positions

  const rawPoints: Omit<ResidueShiftPoint, 'flagged'>[] = []
  for (const [mobRi, refRi] of sup.pairs) {
    const rRef = refData.residues[refRi]
    const caRef = findCaAtom(refData, refRi)
    const caMob = findCaAtom(mobData, mobRi)
    if (!rRef || caRef < 0 || caMob < 0) continue
    const mx = mobPos[caMob * 3], my = mobPos[caMob * 3 + 1], mz = mobPos[caMob * 3 + 2]
    const txX = R[0][0] * mx + R[0][1] * my + R[0][2] * mz + tx
    const txY = R[1][0] * mx + R[1][1] * my + R[1][2] * mz + ty
    const txZ = R[2][0] * mx + R[2][1] * my + R[2][2] * mz + tz
    const d = Math.hypot(
      txX - refPos[caRef * 3],
      txY - refPos[caRef * 3 + 1],
      txZ - refPos[caRef * 3 + 2],
    )
    rawPoints.push({
      resIdx: refRi,
      chainId: rRef.chainId || 'A',
      resName: rRef.resName,
      resSeq: rRef.resSeq,
      iCode: rRef.iCode,
      value: d,
      sampleCount: 2,
      atomStart: rRef.start,
      atomEnd: rRef.end,
    })
  }
  rawPoints.sort((a, b) => a.resIdx - b.resIdx)
  if (rawPoints.length === 0) return { ok: false, error: 'No aligned CA residue pairs found' }

  const report = finalizeReport(
    refData,
    'dca',
    `${refData.name}(${sup.refChain}) vs ${mobData.name}(${sup.mobileChain})`,
    2,
    sup.rmsd,
    rawPoints,
    opts?.threshold,
    t0,
  )
  return { ok: true, report }
}

/** 多结构叠合到参考结构后计算逐残基 Cα RMSF（Å） */
export function computeMultiStructureRmsf(
  refData: StructureData,
  otherDatas: StructureData[],
  opts?: { threshold?: number },
): { ok: true; report: RmsdProfileReport } | { ok: false; error: string } {
  const t0 = performance.now()
  if (otherDatas.length === 0) return { ok: false, error: 'Need at least 2 structures for multi-structure RMSF' }

  const refPos = refData.atoms.positions
  const coordsByRefRes = new Map<number, [number, number, number][]>()
  let rmsdSum = 0
  let alignedStructs = 0

  for (const mob of otherDatas) {
    const sup = superposeStructures(mob, refData)
    if (!sup.ok) continue
    alignedStructs++
    rmsdSum += sup.rmsd
    const R = quatToMatrix(sup.quat)
    const [tx, ty, tz] = sup.translation
    const mobPos = mob.atoms.positions
    for (const [mobRi, refRi] of sup.pairs) {
      const caRef = findCaAtom(refData, refRi)
      const caMob = findCaAtom(mob, mobRi)
      if (caRef < 0 || caMob < 0) continue
      let arr = coordsByRefRes.get(refRi)
      if (!arr) {
        arr = [[refPos[caRef * 3], refPos[caRef * 3 + 1], refPos[caRef * 3 + 2]]]
        coordsByRefRes.set(refRi, arr)
      }
      const mx = mobPos[caMob * 3], my = mobPos[caMob * 3 + 1], mz = mobPos[caMob * 3 + 2]
      arr.push([
        R[0][0] * mx + R[0][1] * my + R[0][2] * mz + tx,
        R[1][0] * mx + R[1][1] * my + R[1][2] * mz + ty,
        R[2][0] * mx + R[2][1] * my + R[2][2] * mz + tz,
      ])
    }
  }

  if (alignedStructs === 0) return { ok: false, error: 'None of the loaded structures could be aligned onto the reference' }

  const rawPoints: Omit<ResidueShiftPoint, 'flagged'>[] = []
  for (const [refRi, pts] of coordsByRefRes.entries()) {
    if (pts.length < 2) continue
    const rRef = refData.residues[refRi]
    if (!rRef) continue
    let mx = 0, my = 0, mz = 0
    for (const p of pts) { mx += p[0]; my += p[1]; mz += p[2] }
    mx /= pts.length; my /= pts.length; mz /= pts.length
    let sq = 0
    for (const p of pts) {
      sq += (p[0] - mx) ** 2 + (p[1] - my) ** 2 + (p[2] - mz) ** 2
    }
    rawPoints.push({
      resIdx: refRi,
      chainId: rRef.chainId || 'A',
      resName: rRef.resName,
      resSeq: rRef.resSeq,
      iCode: rRef.iCode,
      value: Math.sqrt(sq / pts.length),
      sampleCount: pts.length,
      atomStart: rRef.start,
      atomEnd: rRef.end,
    })
  }
  rawPoints.sort((a, b) => a.resIdx - b.resIdx)
  if (rawPoints.length === 0) return { ok: false, error: 'No consensus aligned residues found' }

  const totalStates = alignedStructs + 1
  const report = finalizeReport(
    refData,
    'rmsf',
    `${totalStates} structures → ${refData.name}`,
    totalStates,
    rmsdSum / alignedStructs,
    rawPoints,
    opts?.threshold,
    t0,
  )
  return { ok: true, report }
}

/** 单结构多构象系综（NMR / Morph）逐帧刚体对齐并计算 Cα RMSF（Å） */
export function computeEnsembleRmsf(
  data: StructureData,
  opts?: { threshold?: number },
): { ok: true; report: RmsdProfileReport } | { ok: false; error: string } {
  const t0 = performance.now()
  const frames = data.ensemble?.frames
  if (!frames || frames.length < 2) {
    return { ok: false, error: 'Structure has fewer than 2 ensemble frames' }
  }

  // 提取全部聚合物 CA 残基
  const caList: { resIdx: number; atomIdx: number }[] = []
  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer) continue
    const ca = findCaAtom(data, ri)
    if (ca >= 0) caList.push({ resIdx: ri, atomIdx: ca })
  }
  if (caList.length < 4) return { ok: false, error: 'Too few CA atoms in ensemble' }

  const nRes = caList.length
  const nFrames = frames.length
  const f0 = frames[0]
  const refQ: number[][] = caList.map(c => [f0[c.atomIdx * 3], f0[c.atomIdx * 3 + 1], f0[c.atomIdx * 3 + 2]])

  // 逐帧对齐到 Frame 0 并存储对齐后的坐标
  const alignedX = new Float64Array(nFrames * nRes)
  const alignedY = new Float64Array(nFrames * nRes)
  const alignedZ = new Float64Array(nFrames * nRes)
  for (let i = 0; i < nRes; i++) {
    alignedX[i] = refQ[i][0]
    alignedY[i] = refQ[i][1]
    alignedZ[i] = refQ[i][2]
  }

  let rmsdSum = 0
  for (let fi = 1; fi < nFrames; fi++) {
    const fr = frames[fi]
    const P: number[][] = caList.map(c => [fr[c.atomIdx * 3], fr[c.atomIdx * 3 + 1], fr[c.atomIdx * 3 + 2]])
    const fit = rigidFit(P, refQ)
    if (fit) {
      rmsdSum += fit.rmsd
      const R = quatToMatrix(fit.quat)
      const [tx, ty, tz] = fit.translation
      for (let i = 0; i < nRes; i++) {
        const [px, py, pz] = P[i]
        alignedX[fi * nRes + i] = R[0][0] * px + R[0][1] * py + R[0][2] * pz + tx
        alignedY[fi * nRes + i] = R[1][0] * px + R[1][1] * py + R[1][2] * pz + ty
        alignedZ[fi * nRes + i] = R[2][0] * px + R[2][1] * py + R[2][2] * pz + tz
      }
    } else {
      for (let i = 0; i < nRes; i++) {
        alignedX[fi * nRes + i] = P[i][0]
        alignedY[fi * nRes + i] = P[i][1]
        alignedZ[fi * nRes + i] = P[i][2]
      }
    }
  }

  const rawPoints: Omit<ResidueShiftPoint, 'flagged'>[] = []
  for (let i = 0; i < nRes; i++) {
    let mx = 0, my = 0, mz = 0
    for (let fi = 0; fi < nFrames; fi++) {
      mx += alignedX[fi * nRes + i]
      my += alignedY[fi * nRes + i]
      mz += alignedZ[fi * nRes + i]
    }
    mx /= nFrames; my /= nFrames; mz /= nFrames
    let sq = 0
    for (let fi = 0; fi < nFrames; fi++) {
      sq += (alignedX[fi * nRes + i] - mx) ** 2
        + (alignedY[fi * nRes + i] - my) ** 2
        + (alignedZ[fi * nRes + i] - mz) ** 2
    }
    const ri = caList[i].resIdx
    const r = data.residues[ri]
    rawPoints.push({
      resIdx: ri,
      chainId: r.chainId || 'A',
      resName: r.resName,
      resSeq: r.resSeq,
      iCode: r.iCode,
      value: Math.sqrt(sq / nFrames),
      sampleCount: nFrames,
      atomStart: r.start,
      atomEnd: r.end,
    })
  }

  const kindLabel = data.ensembleKind === 'morph' || data.ensembleKind === 'multimorph' ? 'Morph' : 'NMR'
  const report = finalizeReport(
    data,
    'rmsf',
    `${kindLabel} ensemble (${nFrames} frames)`,
    nFrames,
    rmsdSum / Math.max(1, nFrames - 1),
    rawPoints,
    opts?.threshold,
    t0,
  )
  return { ok: true, report }
}

/** 将报告的逐残基位移写入 StructureData.rmsdValues（非破坏性，供 color rmsd 使用） */
export function writeRmsdToStructure(data: StructureData, report: RmsdProfileReport): void {
  const arr = new Float32Array(data.atoms.count)
  arr.fill(Number.NaN)
  for (const p of report.points) {
    for (let ai = p.atomStart; ai < p.atomEnd; ai++) {
      arr[ai] = p.value
    }
  }
  data.rmsdValues = arr
  data.rmsdMode = report.mode
  data.rmsdMax = report.colorMax
}

/** 导出 UTF-8 BOM CSV 表 */
export function exportRmsdCsv(report: RmsdProfileReport): { filename: string; rows: number } {
  const colName = report.mode === 'dca' ? 'Delta_CA_A' : 'CA_RMSF_A'
  const lines = [`Chain,ResName,ResSeq,Mode,${colName},States,Flagged`]
  for (const p of report.points) {
    lines.push([
      p.chainId,
      p.resName,
      String(p.resSeq),
      report.mode,
      p.value.toFixed(3),
      String(p.sampleCount),
      p.flagged ? 'YES' : 'NO',
    ].join(','))
  }
  const safeName = report.refStructureName.replace(/[^a-zA-Z0-9._-]+/g, '_')
  const filename = `${safeName}_${report.mode}.csv`
  if (typeof document !== 'undefined') {
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }
  return { filename, rows: report.points.length }
}

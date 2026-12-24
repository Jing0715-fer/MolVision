// Cryo-EM 刚体 Fit-in-Map 自动对齐精修引擎（零外部依赖）：
// 多尺度 6-DOF（3 平移 + 3 绕质心旋转）坐标上升搜索，最大化重原子在当前电子密度图上的平均 σ 密度。
// 直接复用 engine.sampleMapSigmaAtPoints（三线性插值）与 engine.applyRigidTransformToStructure（可 resetTransform 撤销）。
import * as THREE from 'three'
import { create } from 'zustand'
import { dataRegistry, engineRef } from './store'
import { evaluateMapModelFit } from './map-load'
import { useMapStore } from './map-store'

export interface FitInMapResult {
  structureId: string
  structureName: string
  mapName: string
  beforeMeanSigma: number
  afterMeanSigma: number
  beforeInContourPct: number
  afterInContourPct: number
  beforeInMapPct: number
  afterInMapPct: number
  deltaTranslation: number
  deltaAngleDeg: number
  centeredFirst: boolean
  iterations: number
  sampledAtoms: number
  ms: number
}

interface FitInMapState {
  lastResult: FitInMapResult | null
  running: boolean
  setLastResult: (r: FitInMapResult | null) => void
  setRunning: (running: boolean) => void
}

export const useFitInMapStore = create<FitInMapState>()(set => ({
  lastResult: null,
  running: false,
  setLastResult: lastResult => set({ lastResult }),
  setRunning: running => set({ running }),
}))

export interface FitInMapOptions {
  /** 是否在初始重合率过低（< 25%）或强制指定时先将模型质心移至密度图正密度加权质心 */
  centerFirst?: boolean
  /** 仅精修部分原子索引（缺省为全结构重原子） */
  atomIndices?: number[]
  /** 精修完成后是否自动重新运行 Map-to-Model RSCC/σ 拟合打分（默认 true） */
  refreshFitReport?: boolean
  /** 精修最大采样代表原子数（默认 600，兼顾速度与精度） */
  maxSampleAtoms?: number
}

function eulerToQuat(rx: number, ry: number, rz: number): THREE.Quaternion {
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'))
}

function transformPoints(
  base: Float32Array,
  out: Float32Array,
  center: THREE.Vector3,
  quat: THREE.Quaternion,
  tx: number,
  ty: number,
  tz: number,
): void {
  const m = new THREE.Matrix4().makeRotationFromQuaternion(quat).elements
  const r00 = m[0], r01 = m[4], r02 = m[8]
  const r10 = m[1], r11 = m[5], r12 = m[9]
  const r20 = m[2], r21 = m[6], r22 = m[10]
  const cx = center.x, cy = center.y, cz = center.z
  const n = base.length / 3
  for (let i = 0; i < n; i++) {
    const idx = i * 3
    const dx = base[idx] - cx
    const dy = base[idx + 1] - cy
    const dz = base[idx + 2] - cz
    out[idx] = r00 * dx + r01 * dy + r02 * dz + cx + tx
    out[idx + 1] = r10 * dx + r11 * dy + r12 * dz + cy + ty
    out[idx + 2] = r20 * dx + r21 * dy + r22 * dz + cz + tz
  }
}

function scoreSigmas(sigmas: Float32Array, isoRef: number): { meanSigma: number; inMapFrac: number; inContourFrac: number } {
  const n = sigmas.length
  if (n === 0) return { meanSigma: 0, inMapFrac: 0, inContourFrac: 0 }
  let sum = 0
  let inMap = 0
  let inContour = 0
  for (let i = 0; i < n; i++) {
    const v = sigmas[i]
    if (!Number.isFinite(v)) continue
    inMap++
    sum += v
    if (v >= isoRef) inContour++
  }
  // 对图外原子施加轻微惩罚，避免优化器把模型推出边界
  const meanSigma = (sum + (n - inMap) * (-0.5)) / n
  return {
    meanSigma,
    inMapFrac: inMap / n,
    inContourFrac: inContour / n,
  }
}

/**
 * 执行刚体 Fit-in-Map 自动对齐精修：
 * - 采样最多 600 个重原子（排除水与氢）
 * - 多尺度 6-DOF（tx,ty,tz,rx,ry,rz）模式搜索最大化平均 σ 密度
 * - 将最优四元数 + 平移应用到结构（可用 engine.resetTransform 一键撤销）
 */
export function runFitInMap(
  structureId: string,
  opts: FitInMapOptions = {},
): { ok: true; result: FitInMapResult } | { ok: false; error: string } {
  const eng = engineRef.current
  const mapInfo = eng?.getMapInfo()
  if (!eng || !mapInfo) {
    return { ok: false, error: 'No density map loaded' }
  }
  const data = dataRegistry.get(structureId)
  if (!data) {
    return { ok: false, error: 'Structure data not found' }
  }
  const t0 = performance.now()
  const maxSample = opts.maxSampleAtoms ?? 600
  const isoRef = Math.max(0.5, mapInfo.iso)

  // 收集候选重原子（排除水与氢）
  const candidate: number[] = []
  if (opts.atomIndices && opts.atomIndices.length > 0) {
    for (const ai of opts.atomIndices) {
      if (data.atoms.elements[ai] !== 'H') candidate.push(ai)
    }
  } else {
    for (const r of data.residues) {
      if (r.water) continue
      for (let i = r.start; i < r.end; i++) {
        if (data.atoms.elements[i] !== 'H') candidate.push(i)
      }
    }
  }
  if (candidate.length < 4) {
    return { ok: false, error: 'Not enough heavy atoms for Fit-in-Map' }
  }

  const stride = candidate.length > maxSample ? Math.ceil(candidate.length / maxSample) : 1
  const sampledIdx: number[] = []
  for (let i = 0; i < candidate.length; i += stride) sampledIdx.push(candidate[i])
  const nPts = sampledIdx.length
  const base = new Float32Array(nPts * 3)
  const buf = new Float32Array(nPts * 3)
  const pos = data.atoms.positions

  let cx = 0, cy = 0, cz = 0
  for (let i = 0; i < nPts; i++) {
    const ai = sampledIdx[i]
    const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
    base[i * 3] = x
    base[i * 3 + 1] = y
    base[i * 3 + 2] = z
    cx += x; cy += y; cz += z
  }
  const center = new THREE.Vector3(cx / nPts, cy / nPts, cz / nPts)

  // 评估初始位姿
  const initSigmas = eng.sampleMapSigmaAtPoints(base)
  if (!initSigmas) return { ok: false, error: 'Density map grid unavailable' }
  const before = scoreSigmas(initSigmas, isoRef)

  // 若初始几乎不在密度图内或用户显式请求居中，先平移至密度图正密度加权质心
  let pTx = 0, pTy = 0, pTz = 0
  let pRx = 0, pRy = 0, pRz = 0
  let centeredFirst = false
  if (opts.centerFirst || before.inMapFrac < 0.25) {
    const mapCenter = eng.getMapPositiveCentroid(isoRef)
    if (mapCenter) {
      pTx = mapCenter[0] - center.x
      pTy = mapCenter[1] - center.y
      pTz = mapCenter[2] - center.z
      centeredFirst = true
    }
  }

  const evalPose = (tx: number, ty: number, tz: number, rx: number, ry: number, rz: number) => {
    const q = eulerToQuat(rx, ry, rz)
    transformPoints(base, buf, center, q, tx, ty, tz)
    const sig = eng.sampleMapSigmaAtPoints(buf)
    if (!sig) return { meanSigma: -999, inMapFrac: 0, inContourFrac: 0 }
    return scoreSigmas(sig, isoRef)
  }

  let bestScore = evalPose(pTx, pTy, pTz, pRx, pRy, pRz)
  let iterations = 0

  // 4 个逐渐收敛的 6-DOF 尺度
  const scales: Array<{ tStep: number; rStep: number; maxSweeps: number }> = [
    { tStep: 2.0, rStep: 0.12, maxSweeps: 5 },
    { tStep: 1.0, rStep: 0.06, maxSweeps: 5 },
    { tStep: 0.4, rStep: 0.025, maxSweeps: 5 },
    { tStep: 0.15, rStep: 0.01, maxSweeps: 4 },
  ]

  for (const sc of scales) {
    for (let sw = 0; sw < sc.maxSweeps; sw++) {
      let improved = false
      const params: Array<() => number> = [
        () => {
          let hit = false
          for (const d of [sc.tStep, -sc.tStep]) {
            iterations++
            const s = evalPose(pTx + d, pTy, pTz, pRx, pRy, pRz)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pTx += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
        () => {
          let hit = false
          for (const d of [sc.tStep, -sc.tStep]) {
            iterations++
            const s = evalPose(pTx, pTy + d, pTz, pRx, pRy, pRz)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pTy += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
        () => {
          let hit = false
          for (const d of [sc.tStep, -sc.tStep]) {
            iterations++
            const s = evalPose(pTx, pTy, pTz + d, pRx, pRy, pRz)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pTz += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
        () => {
          let hit = false
          for (const d of [sc.rStep, -sc.rStep]) {
            iterations++
            const s = evalPose(pTx, pTy, pTz, pRx + d, pRy, pRz)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pRx += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
        () => {
          let hit = false
          for (const d of [sc.rStep, -sc.rStep]) {
            iterations++
            const s = evalPose(pTx, pTy, pTz, pRx, pRy + d, pRz)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pRy += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
        () => {
          let hit = false
          for (const d of [sc.rStep, -sc.rStep]) {
            iterations++
            const s = evalPose(pTx, pTy, pTz, pRx, pRy, pRz + d)
            if (s.meanSigma > bestScore.meanSigma + 0.0015) {
              pRz += d; bestScore = s; hit = true; break
            }
          }
          return hit ? 1 : 0
        },
      ]
      for (const stepFn of params) {
        if (stepFn()) improved = true
      }
      if (!improved) break
    }
  }

  // 将绕质心旋转 + 平移转换为 p' = R·p + t_world 形式（与 superpose.ts quat 约定 (w,x,y,z) 一致）
  const qFinal = eulerToQuat(pRx, pRy, pRz)
  const rotatedCenter = center.clone().applyQuaternion(qFinal)
  const tWorld: [number, number, number] = [
    center.x + pTx - rotatedCenter.x,
    center.y + pTy - rotatedCenter.y,
    center.z + pTz - rotatedCenter.z,
  ]
  const quatWxyz: [number, number, number, number] = [qFinal.w, qFinal.x, qFinal.y, qFinal.z]

  const deltaTranslation = Math.sqrt(pTx * pTx + pTy * pTy + pTz * pTz)
  const deltaAngleDeg = 2 * Math.acos(Math.min(1, Math.abs(qFinal.w))) * (180 / Math.PI)

  const applied = eng.applyRigidTransformToStructure(structureId, quatWxyz, tWorld)
  if (!applied) return { ok: false, error: 'Failed to apply rigid transform' }

  // 若已有当前结构的拟合打分报告且未关闭刷新，自动重算 RSCC / σ
  const existingFit = useMapStore.getState().fitReport
  if (opts.refreshFitReport !== false && existingFit?.structureId === structureId) {
    evaluateMapModelFit(structureId, { applyColor: false })
  }

  const result: FitInMapResult = {
    structureId,
    structureName: data.name,
    mapName: mapInfo.name,
    beforeMeanSigma: Number(before.meanSigma.toFixed(3)),
    afterMeanSigma: Number(bestScore.meanSigma.toFixed(3)),
    beforeInContourPct: Number((before.inContourFrac * 100).toFixed(1)),
    afterInContourPct: Number((bestScore.inContourFrac * 100).toFixed(1)),
    beforeInMapPct: Number((before.inMapFrac * 100).toFixed(1)),
    afterInMapPct: Number((bestScore.inMapFrac * 100).toFixed(1)),
    deltaTranslation: Number(deltaTranslation.toFixed(2)),
    deltaAngleDeg: Number(deltaAngleDeg.toFixed(2)),
    centeredFirst,
    iterations,
    sampledAtoms: nPts,
    ms: Math.round(performance.now() - t0),
  }
  useFitInMapStore.getState().setLastResult(result)
  return { ok: true, result }
}

// ============================================================================
// 配体 / 单残基局部实空间拟合（Local Real-Space Fit）
// - 单残基侧链模式：自动识别 CA-CB（χ1）与 CB-CG（χ2）键，固定主链仅旋转侧链优化 σ 密度 − 周围 Clash 惩罚
// - 配体 / 多残基模式：局部 6-DOF 刚体微调（平移 + 旋转）优化 σ 密度 − 周围受体 Clash 惩罚
// - 自动记录拟合前坐标快照，支持一键撤销（revertLocalRealSpaceFit）
// ============================================================================

export interface LocalFitResult {
  structureId: string
  mode: 'sidechain' | 'ligand'
  targetLabel: string
  atomCount: number
  beforeMeanSigma: number
  afterMeanSigma: number
  beforeRscc: number
  afterRscc: number
  beforeClashes: number
  afterClashes: number
  deltaChi1Deg?: number
  deltaChi2Deg?: number
  deltaTranslation?: number
  deltaAngleDeg?: number
  ms: number
}

interface LocalFitSnapshot {
  structureId: string
  atomIndices: number[]
  originalCoords: Float32Array
}

interface LocalFitState {
  lastResult: LocalFitResult | null
  snapshot: LocalFitSnapshot | null
  setResult: (result: LocalFitResult | null, snapshot?: LocalFitSnapshot | null) => void
  clear: () => void
}

export const useLocalFitStore = create<LocalFitState>()(set => ({
  lastResult: null,
  snapshot: null,
  setResult: (lastResult, snapshot) => set(s => ({
    lastResult,
    snapshot: snapshot !== undefined ? snapshot : s.snapshot,
  })),
  clear: () => set({ lastResult: null, snapshot: null }),
}))

const BACKBONE_NAMES = new Set(['N', 'CA', 'C', 'O', 'OXT', 'H', 'HA', 'CB'])

function rotatePointsAroundAxis(
  src: Float32Array,
  dst: Float32Array,
  origin: THREE.Vector3,
  axisUnit: THREE.Vector3,
  angleRad: number,
): void {
  const q = new THREE.Quaternion().setFromAxisAngle(axisUnit, angleRad)
  const v = new THREE.Vector3()
  const n = src.length / 3
  for (let i = 0; i < n; i++) {
    v.set(src[i * 3] - origin.x, src[i * 3 + 1] - origin.y, src[i * 3 + 2] - origin.z)
    v.applyQuaternion(q)
    dst[i * 3] = v.x + origin.x
    dst[i * 3 + 1] = v.y + origin.y
    dst[i * 3 + 2] = v.z + origin.z
  }
}

function countLocalClashes(
  movingCoords: Float32Array,
  envCoords: Float32Array,
): { severe: number; mild: number } {
  let severe = 0
  let mild = 0
  const nM = movingCoords.length / 3
  const nE = envCoords.length / 3
  for (let i = 0; i < nM; i++) {
    const mx = movingCoords[i * 3], my = movingCoords[i * 3 + 1], mz = movingCoords[i * 3 + 2]
    for (let j = 0; j < nE; j++) {
      const dx = mx - envCoords[j * 3]
      const dy = my - envCoords[j * 3 + 1]
      const dz = mz - envCoords[j * 3 + 2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 < 4.84) severe++ // < 2.2 Å
      else if (d2 < 6.76) mild++ // < 2.6 Å
    }
  }
  return { severe, mild }
}

/** 局部 RSCC 近似：在每个目标重原子中心与 6 个 ±1.35 Å 壳层探测点上计算模型高斯密度与观测 σ 的 Pearson 相关 */
function estimateLocalRscc(
  coords: Float32Array,
  sampleFn: (pts: Float32Array) => Float32Array | null,
): number {
  const n = coords.length / 3
  if (n === 0) return Number.NaN
  const stride = n > 40 ? Math.ceil(n / 40) : 1
  const probes: number[] = []
  const calcVals: number[] = []
  const offsets: [number, number, number, number][] = [
    [0, 0, 0, 1.0],
    [1.35, 0, 0, 0.36], [-1.35, 0, 0, 0.36],
    [0, 1.35, 0, 0.36], [0, -1.35, 0, 0.36],
    [0, 0, 1.35, 0.36], [0, 0, -1.35, 0.36],
  ]
  for (let i = 0; i < n; i += stride) {
    const x = coords[i * 3], y = coords[i * 3 + 1], z = coords[i * 3 + 2]
    for (const [dx, dy, dz, w] of offsets) {
      probes.push(x + dx, y + dy, z + dz)
      calcVals.push(w)
    }
  }
  const obs = sampleFn(new Float32Array(probes))
  if (!obs) return Number.NaN
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, cnt = 0
  for (let i = 0; i < obs.length; i++) {
    const y = obs[i]
    if (!Number.isFinite(y)) continue
    const x = calcVals[i]
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; cnt++
  }
  if (cnt < 6) return Number.NaN
  const mx = sx / cnt, my = sy / cnt
  const vx = sxx / cnt - mx * mx
  const vy = syy / cnt - my * my
  const denom = Math.sqrt(Math.max(0, vx * vy))
  if (denom < 1e-8) return Number.NaN
  return Math.max(-1, Math.min(1, (sxy / cnt - mx * my) / denom))
}

export function runLocalRealSpaceFit(
  structureId: string,
  rawAtomIndices?: number[],
): { ok: true; result: LocalFitResult } | { ok: false; error: string } {
  const eng = engineRef.current
  const mapInfo = eng?.getMapInfo()
  if (!eng || !mapInfo) return { ok: false, error: 'No density map loaded' }
  const data = dataRegistry.get(structureId)
  if (!data) return { ok: false, error: 'Structure data not found' }
  const t0 = performance.now()
  const isoRef = Math.max(0.5, mapInfo.iso)
  const pos = data.atoms.positions

  // 解析目标原子：若未传入选区则自动选取第一个小分子配体
  let targetIndices: number[] = []
  let targetLabel = ''
  if (rawAtomIndices && rawAtomIndices.length > 0) {
    targetIndices = rawAtomIndices.filter(ai => ai >= 0 && ai < data.atoms.count)
  } else {
    const lig = data.residues.find(r => !r.water && !r.polymer && r.hetero && (r.end - r.start) >= 4)
    if (!lig) return { ok: false, error: 'Select a ligand or single residue first' }
    for (let i = lig.start; i < lig.end; i++) targetIndices.push(i)
    targetLabel = `${lig.resName}${lig.resSeq} (${lig.chainId})`
  }
  if (targetIndices.length === 0) return { ok: false, error: 'No valid atoms selected' }

  // 判断是否为单残基侧链模式
  const touchedResidues = new Set<number>()
  for (const ai of targetIndices) {
    const ri = data.atoms.residueIndex[ai]
    if (ri >= 0) touchedResidues.add(ri)
  }

  let mode: 'sidechain' | 'ligand' = 'ligand'
  let singleRes = touchedResidues.size === 1 ? data.residues[[...touchedResidues][0]] : null
  if (singleRes && singleRes.polymer) {
    // 扩展到该残基的全部原子
    const fullResIdx: number[] = []
    for (let i = singleRes.start; i < singleRes.end; i++) fullResIdx.push(i)
    const caIdx = fullResIdx.find(i => data.atoms.names[i] === 'CA')
    const cbIdx = fullResIdx.find(i => data.atoms.names[i] === 'CB')
    const distalHeavy = fullResIdx.filter(i => !BACKBONE_NAMES.has(data.atoms.names[i]) && data.atoms.elements[i] !== 'H')
    if (caIdx !== undefined && cbIdx !== undefined && distalHeavy.length >= 1) {
      mode = 'sidechain'
      targetIndices = fullResIdx
      targetLabel = `${singleRes.resName}${singleRes.resSeq} (${singleRes.chainId})`
    } else {
      singleRes = null
    }
  } else {
    singleRes = null
  }
  if (!targetLabel) {
    const r0 = data.residues[data.atoms.residueIndex[targetIndices[0]]]
    targetLabel = r0 ? `${r0.resName}${r0.resSeq} (${r0.chainId})` : `${targetIndices.length} atoms`
  }

  // 收集目标重原子包围盒与周围 6.5 Å 受体环境重原子（排除目标本身）
  const targetSet = new Set(targetIndices)
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (const ai of targetIndices) {
    const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  const pad = 6.5
  const envList: number[] = []
  for (const r of data.residues) {
    if (r.water) continue
    for (let i = r.start; i < r.end; i++) {
      if (targetSet.has(i) || data.atoms.elements[i] === 'H') continue
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
      if (x >= minX - pad && x <= maxX + pad && y >= minY - pad && y <= maxY + pad && z >= minZ - pad && z <= maxZ + pad) {
        envList.push(x, y, z)
      }
    }
  }
  const envCoords = new Float32Array(envList)

  // 保存完整目标原子快照用于一键撤销
  const snapshotCoords = new Float32Array(targetIndices.length * 3)
  for (let i = 0; i < targetIndices.length; i++) {
    const ai = targetIndices[i]
    snapshotCoords[i * 3] = pos[ai * 3]
    snapshotCoords[i * 3 + 1] = pos[ai * 3 + 1]
    snapshotCoords[i * 3 + 2] = pos[ai * 3 + 2]
  }

  if (mode === 'sidechain' && singleRes) {
    const caIdx = targetIndices.find(i => data.atoms.names[i] === 'CA')!
    const cbIdx = targetIndices.find(i => data.atoms.names[i] === 'CB')!
    const movingIdx = targetIndices.filter(i => !BACKBONE_NAMES.has(data.atoms.names[i]))
    const heavyMask = movingIdx.map(i => data.atoms.elements[i] !== 'H')
    const base = new Float32Array(movingIdx.length * 3)
    const buf = new Float32Array(movingIdx.length * 3)
    for (let i = 0; i < movingIdx.length; i++) {
      const ai = movingIdx[i]
      base[i * 3] = pos[ai * 3]; base[i * 3 + 1] = pos[ai * 3 + 1]; base[i * 3 + 2] = pos[ai * 3 + 2]
    }
    const extractHeavy = (arr: Float32Array) => {
      const out: number[] = []
      for (let i = 0; i < movingIdx.length; i++) {
        if (heavyMask[i]) out.push(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2])
      }
      return new Float32Array(out)
    }

    const caPos = new THREE.Vector3(pos[caIdx * 3], pos[caIdx * 3 + 1], pos[caIdx * 3 + 2])
    const cbPos = new THREE.Vector3(pos[cbIdx * 3], pos[cbIdx * 3 + 1], pos[cbIdx * 3 + 2])
    const chi1Axis = cbPos.clone().sub(caPos).normalize()

    // 尝试寻找 χ2 远端原子（CG / CG1 / SG / OG 之后的原子）
    const cgPosLocal = movingIdx.findIndex(i => data.atoms.names[i] === 'CG' || data.atoms.names[i] === 'CG1' || data.atoms.names[i] === 'SD')
    const chi2DistalLocal = cgPosLocal >= 0
      ? movingIdx.map((ai, k) => (k !== cgPosLocal && !data.atoms.names[ai].startsWith('HB') && !data.atoms.names[ai].startsWith('HG')) ? k : -1).filter(k => k >= 0)
      : []

    const heavyBefore = extractHeavy(base)
    const sigBefore = eng.sampleMapSigmaAtPoints(heavyBefore)
    if (!sigBefore) return { ok: false, error: 'Density map grid unavailable' }
    const scoreBefore = scoreSigmas(sigBefore, isoRef)
    const clashBefore = countLocalClashes(heavyBefore, envCoords)
    const rsccBefore = estimateLocalRscc(heavyBefore, pts => eng.sampleMapSigmaAtPoints(pts))

    const evalCoords = (arr: Float32Array) => {
      const h = extractHeavy(arr)
      const sig = eng.sampleMapSigmaAtPoints(h)
      if (!sig) return { obj: -999, meanSigma: -999, clashes: 999 }
      const sc = scoreSigmas(sig, isoRef)
      const cl = countLocalClashes(h, envCoords)
      const obj = sc.meanSigma - 0.65 * cl.severe - 0.15 * cl.mild
      return { obj, meanSigma: sc.meanSigma, clashes: cl.severe + cl.mild }
    }

    let bestChi1Deg = 0
    let bestChi2Deg = 0
    let bestEval = evalCoords(base)
    const bestCoords = new Float32Array(base)
    const tmp2 = new Float32Array(base.length)

    // 粗扫 χ1（每 15°）× χ2（若有远端原子每 45°）
    const chi2Steps = chi2DistalLocal.length >= 1 ? [0, 45, 90, 135, 180, -135, -90, -45] : [0]
    for (let d1 = 0; d1 < 360; d1 += 15) {
      const deg1 = d1 > 180 ? d1 - 360 : d1
      rotatePointsAroundAxis(base, buf, cbPos, chi1Axis, (deg1 * Math.PI) / 180)
      for (const deg2 of chi2Steps) {
        tmp2.set(buf)
        if (deg2 !== 0 && cgPosLocal >= 0) {
          const cgV = new THREE.Vector3(buf[cgPosLocal * 3], buf[cgPosLocal * 3 + 1], buf[cgPosLocal * 3 + 2])
          const ax2 = cgV.clone().sub(cbPos).normalize()
          const q2 = new THREE.Quaternion().setFromAxisAngle(ax2, (deg2 * Math.PI) / 180)
          const v = new THREE.Vector3()
          for (const k of chi2DistalLocal) {
            v.set(buf[k * 3] - cgV.x, buf[k * 3 + 1] - cgV.y, buf[k * 3 + 2] - cgV.z).applyQuaternion(q2)
            tmp2[k * 3] = v.x + cgV.x; tmp2[k * 3 + 1] = v.y + cgV.y; tmp2[k * 3 + 2] = v.z + cgV.z
          }
        }
        const ev = evalCoords(tmp2)
        if (ev.obj > bestEval.obj + 0.002) {
          bestEval = ev
          bestChi1Deg = deg1
          bestChi2Deg = deg2
          bestCoords.set(tmp2)
        }
      }
    }

    // 精扫 ±12°（步长 3°）
    for (const step1 of [-12, -9, -6, -3, 0, 3, 6, 9, 12]) {
      const deg1 = bestChi1Deg + step1
      rotatePointsAroundAxis(base, buf, cbPos, chi1Axis, (deg1 * Math.PI) / 180)
      const fine2 = chi2DistalLocal.length >= 1 ? [-15, -7.5, 0, 7.5, 15] : [0]
      for (const step2 of fine2) {
        const deg2 = bestChi2Deg + step2
        tmp2.set(buf)
        if (deg2 !== 0 && cgPosLocal >= 0) {
          const cgV = new THREE.Vector3(buf[cgPosLocal * 3], buf[cgPosLocal * 3 + 1], buf[cgPosLocal * 3 + 2])
          const ax2 = cgV.clone().sub(cbPos).normalize()
          const q2 = new THREE.Quaternion().setFromAxisAngle(ax2, (deg2 * Math.PI) / 180)
          const v = new THREE.Vector3()
          for (const k of chi2DistalLocal) {
            v.set(buf[k * 3] - cgV.x, buf[k * 3 + 1] - cgV.y, buf[k * 3 + 2] - cgV.z).applyQuaternion(q2)
            tmp2[k * 3] = v.x + cgV.x; tmp2[k * 3 + 1] = v.y + cgV.y; tmp2[k * 3 + 2] = v.z + cgV.z
          }
        }
        const ev = evalCoords(tmp2)
        if (ev.obj > bestEval.obj + 0.001) {
          bestEval = ev
          bestChi1Deg = deg1
          bestChi2Deg = deg2
          bestCoords.set(tmp2)
        }
      }
    }

    // 写回坐标并刷新 3D 渲染
    for (let i = 0; i < movingIdx.length; i++) {
      const ai = movingIdx[i]
      pos[ai * 3] = bestCoords[i * 3]
      pos[ai * 3 + 1] = bestCoords[i * 3 + 1]
      pos[ai * 3 + 2] = bestCoords[i * 3 + 2]
    }
    eng.refreshStructureGeometry(structureId)
    const rsccAfter = estimateLocalRscc(extractHeavy(bestCoords), pts => eng.sampleMapSigmaAtPoints(pts))

    const result: LocalFitResult = {
      structureId,
      mode: 'sidechain',
      targetLabel,
      atomCount: movingIdx.length,
      beforeMeanSigma: Number(scoreBefore.meanSigma.toFixed(3)),
      afterMeanSigma: Number(bestEval.meanSigma.toFixed(3)),
      beforeRscc: Number.isFinite(rsccBefore) ? Number(rsccBefore.toFixed(2)) : Number.NaN,
      afterRscc: Number.isFinite(rsccAfter) ? Number(rsccAfter.toFixed(2)) : Number.NaN,
      beforeClashes: clashBefore.severe + clashBefore.mild,
      afterClashes: bestEval.clashes,
      deltaChi1Deg: Math.round(bestChi1Deg),
      deltaChi2Deg: chi2DistalLocal.length >= 1 ? Math.round(bestChi2Deg) : undefined,
      ms: Math.round(performance.now() - t0),
    }
    useLocalFitStore.getState().setResult(result, {
      structureId,
      atomIndices: targetIndices,
      originalCoords: snapshotCoords,
    })
    return { ok: true, result }
  }

  // 配体 / 多残基局部 6-DOF 刚体精修模式
  const heavyIdx = targetIndices.filter(i => data.atoms.elements[i] !== 'H')
  if (heavyIdx.length === 0) return { ok: false, error: 'No heavy atoms in selection' }
  const baseAll = new Float32Array(targetIndices.length * 3)
  const bufAll = new Float32Array(targetIndices.length * 3)
  const baseHeavy = new Float32Array(heavyIdx.length * 3)
  const bufHeavy = new Float32Array(heavyIdx.length * 3)

  let cx = 0, cy = 0, cz = 0
  for (let i = 0; i < targetIndices.length; i++) {
    const ai = targetIndices[i]
    baseAll[i * 3] = pos[ai * 3]; baseAll[i * 3 + 1] = pos[ai * 3 + 1]; baseAll[i * 3 + 2] = pos[ai * 3 + 2]
  }
  for (let i = 0; i < heavyIdx.length; i++) {
    const ai = heavyIdx[i]
    const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
    baseHeavy[i * 3] = x; baseHeavy[i * 3 + 1] = y; baseHeavy[i * 3 + 2] = z
    cx += x; cy += y; cz += z
  }
  const center = new THREE.Vector3(cx / heavyIdx.length, cy / heavyIdx.length, cz / heavyIdx.length)

  const sigBefore = eng.sampleMapSigmaAtPoints(baseHeavy)
  if (!sigBefore) return { ok: false, error: 'Density map grid unavailable' }
  const scoreBefore = scoreSigmas(sigBefore, isoRef)
  const clashBefore = countLocalClashes(baseHeavy, envCoords)
  const rsccBefore = estimateLocalRscc(baseHeavy, pts => eng.sampleMapSigmaAtPoints(pts))

  const evalPose = (tx: number, ty: number, tz: number, rx: number, ry: number, rz: number) => {
    const q = eulerToQuat(rx, ry, rz)
    transformPoints(baseHeavy, bufHeavy, center, q, tx, ty, tz)
    const sig = eng.sampleMapSigmaAtPoints(bufHeavy)
    if (!sig) return { obj: -999, meanSigma: -999, clashes: 999 }
    const sc = scoreSigmas(sig, isoRef)
    const cl = countLocalClashes(bufHeavy, envCoords)
    return {
      obj: sc.meanSigma - 0.65 * cl.severe - 0.15 * cl.mild,
      meanSigma: sc.meanSigma,
      clashes: cl.severe + cl.mild,
    }
  }

  let pTx = 0, pTy = 0, pTz = 0, pRx = 0, pRy = 0, pRz = 0
  let best = evalPose(0, 0, 0, 0, 0, 0)
  const scales = [
    { tStep: 0.8, rStep: 0.10, maxSweeps: 4 },
    { tStep: 0.35, rStep: 0.045, maxSweeps: 4 },
    { tStep: 0.12, rStep: 0.015, maxSweeps: 3 },
  ]
  for (const sc of scales) {
    for (let sw = 0; sw < sc.maxSweeps; sw++) {
      let improved = false
      const axes: Array<() => boolean> = [
        () => { for (const d of [sc.tStep, -sc.tStep]) { const e = evalPose(pTx + d, pTy, pTz, pRx, pRy, pRz); if (e.obj > best.obj + 0.002) { pTx += d; best = e; return true } } return false },
        () => { for (const d of [sc.tStep, -sc.tStep]) { const e = evalPose(pTx, pTy + d, pTz, pRx, pRy, pRz); if (e.obj > best.obj + 0.002) { pTy += d; best = e; return true } } return false },
        () => { for (const d of [sc.tStep, -sc.tStep]) { const e = evalPose(pTx, pTy, pTz + d, pRx, pRy, pRz); if (e.obj > best.obj + 0.002) { pTz += d; best = e; return true } } return false },
        () => { for (const d of [sc.rStep, -sc.rStep]) { const e = evalPose(pTx, pTy, pTz, pRx + d, pRy, pRz); if (e.obj > best.obj + 0.002) { pRx += d; best = e; return true } } return false },
        () => { for (const d of [sc.rStep, -sc.rStep]) { const e = evalPose(pTx, pTy, pTz, pRx, pRy + d, pRz); if (e.obj > best.obj + 0.002) { pRy += d; best = e; return true } } return false },
        () => { for (const d of [sc.rStep, -sc.rStep]) { const e = evalPose(pTx, pTy, pTz, pRx, pRy, pRz + d); if (e.obj > best.obj + 0.002) { pRz += d; best = e; return true } } return false },
      ]
      for (const fn of axes) if (fn()) improved = true
      if (!improved) break
    }
  }

  const qFinal = eulerToQuat(pRx, pRy, pRz)
  transformPoints(baseAll, bufAll, center, qFinal, pTx, pTy, pTz)
  for (let i = 0; i < targetIndices.length; i++) {
    const ai = targetIndices[i]
    pos[ai * 3] = bufAll[i * 3]
    pos[ai * 3 + 1] = bufAll[i * 3 + 1]
    pos[ai * 3 + 2] = bufAll[i * 3 + 2]
  }
  eng.refreshStructureGeometry(structureId)

  transformPoints(baseHeavy, bufHeavy, center, qFinal, pTx, pTy, pTz)
  const rsccAfter = estimateLocalRscc(bufHeavy, pts => eng.sampleMapSigmaAtPoints(pts))

  const result: LocalFitResult = {
    structureId,
    mode: 'ligand',
    targetLabel,
    atomCount: heavyIdx.length,
    beforeMeanSigma: Number(scoreBefore.meanSigma.toFixed(3)),
    afterMeanSigma: Number(best.meanSigma.toFixed(3)),
    beforeRscc: Number.isFinite(rsccBefore) ? Number(rsccBefore.toFixed(2)) : Number.NaN,
    afterRscc: Number.isFinite(rsccAfter) ? Number(rsccAfter.toFixed(2)) : Number.NaN,
    beforeClashes: clashBefore.severe + clashBefore.mild,
    afterClashes: best.clashes,
    deltaTranslation: Number(Math.sqrt(pTx * pTx + pTy * pTy + pTz * pTz).toFixed(2)),
    deltaAngleDeg: Number((2 * Math.acos(Math.min(1, Math.abs(qFinal.w))) * (180 / Math.PI)).toFixed(1)),
    ms: Math.round(performance.now() - t0),
  }
  useLocalFitStore.getState().setResult(result, {
    structureId,
    atomIndices: targetIndices,
    originalCoords: snapshotCoords,
  })
  return { ok: true, result }
}

export function revertLocalRealSpaceFit(): boolean {
  const snap = useLocalFitStore.getState().snapshot
  if (!snap) return false
  const data = dataRegistry.get(snap.structureId)
  if (!data) return false
  const pos = data.atoms.positions
  for (let i = 0; i < snap.atomIndices.length; i++) {
    const ai = snap.atomIndices[i]
    pos[ai * 3] = snap.originalCoords[i * 3]
    pos[ai * 3 + 1] = snap.originalCoords[i * 3 + 1]
    pos[ai * 3 + 2] = snap.originalCoords[i * 3 + 2]
  }
  engineRef.current?.refreshStructureGeometry(snap.structureId)
  useLocalFitStore.getState().clear()
  return true
}

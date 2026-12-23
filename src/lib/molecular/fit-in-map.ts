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

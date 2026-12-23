// 双 MRC/CCP4 电子密度图局部差分引擎（Map Diff = Map A − Map B，零外部依赖）：
// - 支持同网格极速逐体素相减与异网格世界坐标（Å）三线性插值重采样；
// - 默认采用 Z-score（(A-μA)/σA - (B-μB)/σB）归一化抵消不同地图缩放/曝光差异，亦支持 Raw 原始数值相减；
// - 输出标准差图统计供 engine.setDensityMap({ difference: true }) 渲染正绿/负红双等值面。
import { create } from 'zustand'
import { orthoMatrix, type CrystalCell } from './symmetry'

export type MapDiffNormMode = 'zscore' | 'raw'

export interface DensityGridSnapshot {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number
  rms: number
  min: number
  max: number
  iso: number
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  difference: boolean
  color: string
  negColor: string
  opacity: number
  visible: boolean
}

export interface MapDiffResult {
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number
  rms: number
  min: number
  max: number
  normMode: MapDiffNormMode
  resampled: boolean
  overlapPct: number
  posPeakVoxels: number
  negPeakVoxels: number
  ms: number
}

export interface MapDiffMeta {
  baseName: string
  otherName: string
  normMode: MapDiffNormMode
  resampled: boolean
  overlapPct: number
  posPeakVoxels: number
  negPeakVoxels: number
  ms: number
}

interface MapDiffState {
  activeDiff: MapDiffMeta | null
  normMode: MapDiffNormMode
  setActiveDiff: (meta: MapDiffMeta | null) => void
  setNormMode: (mode: MapDiffNormMode) => void
}

export const useMapDiffStore = create<MapDiffState>()(set => ({
  activeDiff: null,
  normMode: 'zscore',
  setActiveDiff: activeDiff => set({ activeDiff }),
  setNormMode: normMode => set({ normMode }),
}))

function gridsAligned(a: DensityGridSnapshot, b: Omit<DensityGridSnapshot, 'iso' | 'isoNeg' | 'mode' | 'difference' | 'color' | 'negColor' | 'opacity' | 'visible'>): boolean {
  if (a.dims[0] !== b.dims[0] || a.dims[1] !== b.dims[1] || a.dims[2] !== b.dims[2]) return false
  const eps = 1e-4
  if (
    Math.abs(a.fracOrigin[0] - b.fracOrigin[0]) > eps ||
    Math.abs(a.fracOrigin[1] - b.fracOrigin[1]) > eps ||
    Math.abs(a.fracOrigin[2] - b.fracOrigin[2]) > eps
  ) return false
  if (
    Math.abs(a.fracStep[0] - b.fracStep[0]) > eps ||
    Math.abs(a.fracStep[1] - b.fracStep[1]) > eps ||
    Math.abs(a.fracStep[2] - b.fracStep[2]) > eps
  ) return false
  if (
    Math.abs(a.cell.a - b.cell.a) > 0.05 ||
    Math.abs(a.cell.b - b.cell.b) > 0.05 ||
    Math.abs(a.cell.c - b.cell.c) > 0.05 ||
    Math.abs(a.cell.alpha - b.cell.alpha) > 0.05 ||
    Math.abs(a.cell.beta - b.cell.beta) > 0.05 ||
    Math.abs(a.cell.gamma - b.cell.gamma) > 0.05
  ) return false
  return true
}

/** 计算双密度图差分：Map A − Map B（自动在同网格直接相减，异网格按世界坐标 Å 三线性重采样） */
export function computeDifferenceMap(
  mapA: DensityGridSnapshot,
  mapB: {
    name: string
    grid: Float32Array
    dims: [number, number, number]
    fracOrigin: [number, number, number]
    fracStep: [number, number, number]
    cell: CrystalCell
    mean: number
    rms: number
  },
  opts?: { normMode?: MapDiffNormMode },
): MapDiffResult {
  const t0 = performance.now()
  const normMode: MapDiffNormMode = opts?.normMode ?? 'zscore'
  const [nx, ny, nz] = mapA.dims
  const total = nx * ny * nz
  const out = new Float32Array(total)

  const invRmsA = mapA.rms > 1e-12 ? 1 / mapA.rms : 1
  const invRmsB = mapB.rms > 1e-12 ? 1 / mapB.rms : 1
  const meanA = mapA.mean
  const meanB = mapB.mean

  const aligned = gridsAligned(mapA, { ...mapB, min: 0, max: 0 })
  let overlapCount = 0

  if (aligned) {
    overlapCount = total
    const gA = mapA.grid
    const gB = mapB.grid
    if (normMode === 'zscore') {
      for (let i = 0; i < total; i++) {
        out[i] = (gA[i] - meanA) * invRmsA - (gB[i] - meanB) * invRmsB
      }
    } else {
      for (let i = 0; i < total; i++) {
        out[i] = gA[i] - gB[i]
      }
    }
  } else {
    // 异网格：将 Map A 每个体素中心转到世界 Å，再变换至 Map B 网格坐标做三线性插值
    const [bx, by, bz] = mapB.dims
    const maxBx = bx - 1
    const maxBy = by - 1
    const maxBz = bz - 1
    const [fx0A, fy0A, fz0A] = mapA.fracOrigin
    const [sxA, syA, szA] = mapA.fracStep
    const [fx0B, fy0B, fz0B] = mapB.fracOrigin
    const [sxB, syB, szB] = mapB.fracStep
    const oA = orthoMatrix(mapA.cell).o
    const oiB = orthoMatrix(mapB.cell).oi
    const gA = mapA.grid
    const gB = mapB.grid

    // 预计算线性映射：gB = M * (i, j, k) + T
    const iSxB = sxB > 1e-12 ? 1 / sxB : 0
    const iSyB = syB > 1e-12 ? 1 / syB : 0
    const iSzB = szB > 1e-12 ? 1 / szB : 0

    const m00 = (oiB[0] * oA[0] + oiB[1] * oA[3] + oiB[2] * oA[6]) * sxA * iSxB
    const m01 = (oiB[0] * oA[1] + oiB[1] * oA[4] + oiB[2] * oA[7]) * syA * iSxB
    const m02 = (oiB[0] * oA[2] + oiB[1] * oA[5] + oiB[2] * oA[8]) * szA * iSxB
    const m10 = (oiB[3] * oA[0] + oiB[4] * oA[3] + oiB[5] * oA[6]) * sxA * iSyB
    const m11 = (oiB[3] * oA[1] + oiB[4] * oA[4] + oiB[5] * oA[7]) * syA * iSyB
    const m12 = (oiB[3] * oA[2] + oiB[4] * oA[5] + oiB[5] * oA[8]) * szA * iSyB
    const m20 = (oiB[6] * oA[0] + oiB[7] * oA[3] + oiB[8] * oA[6]) * sxA * iSzB
    const m21 = (oiB[6] * oA[1] + oiB[7] * oA[4] + oiB[8] * oA[7]) * syA * iSzB
    const m22 = (oiB[6] * oA[2] + oiB[7] * oA[5] + oiB[8] * oA[8]) * szA * iSzB

    const wx0 = oA[0] * fx0A + oA[1] * fy0A + oA[2] * fz0A
    const wy0 = oA[3] * fx0A + oA[4] * fy0A + oA[5] * fz0A
    const wz0 = oA[6] * fx0A + oA[7] * fy0A + oA[8] * fz0A

    const t0x = ((oiB[0] * wx0 + oiB[1] * wy0 + oiB[2] * wz0) - fx0B) * iSxB
    const t0y = ((oiB[3] * wx0 + oiB[4] * wy0 + oiB[5] * wz0) - fy0B) * iSyB
    const t0z = ((oiB[6] * wx0 + oiB[7] * wy0 + oiB[8] * wz0) - fz0B) * iSzB

    for (let k = 0; k < nz; k++) {
      const kOff = k * ny * nx
      const bxK = m02 * k + t0x
      const byK = m12 * k + t0y
      const bzK = m22 * k + t0z
      for (let j = 0; j < ny; j++) {
        const jOff = kOff + j * nx
        const bxJ = m01 * j + bxK
        const byJ = m11 * j + byK
        const bzJ = m21 * j + bzK
        for (let i = 0; i < nx; i++) {
          const idx = jOff + i
          const valA = normMode === 'zscore' ? (gA[idx] - meanA) * invRmsA : gA[idx]
          const gx = m00 * i + bxJ
          const gy = m10 * i + byJ
          const gz = m20 * i + bzJ
          if (gx < 0 || gx > maxBx || gy < 0 || gy > maxBy || gz < 0 || gz > maxBz) {
            out[idx] = normMode === 'zscore' ? 0 : 0
            continue
          }
          overlapCount++
          const x0 = Math.min(maxBx - 1, Math.floor(gx))
          const y0 = Math.min(maxBy - 1, Math.floor(gy))
          const z0 = Math.min(maxBz - 1, Math.floor(gz))
          const x1 = Math.min(maxBx, x0 + 1)
          const y1 = Math.min(maxBy, y0 + 1)
          const z1 = Math.min(maxBz, z0 + 1)
          const tx = gx - x0
          const ty = gy - y0
          const tz = gz - z0
          const r00 = (z0 * by + y0) * bx
          const r10 = (z0 * by + y1) * bx
          const r01 = (z1 * by + y0) * bx
          const r11 = (z1 * by + y1) * bx
          const c00 = gB[r00 + x0] + (gB[r00 + x1] - gB[r00 + x0]) * tx
          const c10 = gB[r10 + x0] + (gB[r10 + x1] - gB[r10 + x0]) * tx
          const c01 = gB[r01 + x0] + (gB[r01 + x1] - gB[r01 + x0]) * tx
          const c11 = gB[r11 + x0] + (gB[r11 + x1] - gB[r11 + x0]) * tx
          const rawB = (c00 + (c10 - c00) * ty) + ((c01 + (c11 - c01) * ty) - (c00 + (c10 - c00) * ty)) * tz
          const valB = normMode === 'zscore' ? (rawB - meanB) * invRmsB : rawB
          out[idx] = valA - valB
        }
      }
    }
  }

  // 计算差图统计（mean, rms, min, max）
  let sum = 0
  let sumSq = 0
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < total; i++) {
    const v = out[i]
    sum += v
    sumSq += v * v
    if (v < min) min = v
    if (v > max) max = v
  }
  const mean = total > 0 ? sum / total : 0
  const variance = total > 0 ? Math.max(0, sumSq / total - mean * mean) : 0
  const rms = Math.sqrt(variance) || 1e-6

  // 统计 ±3σ 显著正/负峰体素数
  const posCut = mean + 3 * rms
  const negCut = mean - 3 * rms
  let posPeakVoxels = 0
  let negPeakVoxels = 0
  for (let i = 0; i < total; i++) {
    const v = out[i]
    if (v >= posCut) posPeakVoxels++
    else if (v <= negCut) negPeakVoxels++
  }

  return {
    grid: out,
    dims: [...mapA.dims] as [number, number, number],
    fracOrigin: [...mapA.fracOrigin] as [number, number, number],
    fracStep: [...mapA.fracStep] as [number, number, number],
    cell: { ...mapA.cell },
    mean,
    rms,
    min: Number.isFinite(min) ? min : 0,
    max: Number.isFinite(max) ? max : 0,
    normMode,
    resampled: !aligned,
    overlapPct: total > 0 ? Number(((overlapCount / total) * 100).toFixed(1)) : 0,
    posPeakVoxels,
    negPeakVoxels,
    ms: Math.round(performance.now() - t0),
  }
}

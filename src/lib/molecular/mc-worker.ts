// MolVision v7.0-C 渐进式异步分块 Marching Cubes 调度器（零外部依赖）
// 拖动等值面滑块时执行双阶段渲染：
// 1) Coarse 阶段（stride=2）快速返回粗网格实时跟手；
// 2) Fine 阶段（stride=1）让出主线程后异步计算精网格无缝替换；
// 若中途有新任务到达，通过单调递增 jobId 自动取消并丢弃过期阶段，杜绝主线程卡死与乱序覆盖。
import type { McResult } from './marching-cubes'
import { LOD_MAP_VOXEL_THRESHOLD, marchingCubesLod } from './perf-lod'

export interface AsyncMcInput {
  data: Float32Array
  nx: number
  ny: number
  nz: number
  iso: number
  maxTriangles?: number
  forceProgressive?: boolean
  yieldDelayMs?: number
}

export interface AsyncMcResult extends McResult {
  lodStride: number
  pass: 'coarse' | 'fine'
  ms: number
  jobId: number
  superseded: boolean
}

export interface IsosurfaceBenchResult {
  gridDim: number
  totalVoxels: number
  coarseMs: number
  coarseTriangles: number
  fineMs: number
  fineTriangles: number
  speedup: number
}

let activeMcJobId = 0

export function cancelPendingMcJobs(): number {
  activeMcJobId++
  return activeMcJobId
}

export function getActiveMcJobId(): number {
  return activeMcJobId
}

function yieldTick(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)))
}

export async function runProgressiveMarchingCubes(
  input: AsyncMcInput,
  callbacks?: {
    onCoarse?: (res: AsyncMcResult) => void
    onFine?: (res: AsyncMcResult) => void
  },
): Promise<AsyncMcResult> {
  const jobId = ++activeMcJobId
  const maxTri = input.maxTriangles ?? 500_000
  const voxels = input.nx * input.ny * input.nz
  const useProgressive = Boolean(input.forceProgressive || voxels > LOD_MAP_VOXEL_THRESHOLD)
  const yieldMs = input.yieldDelayMs ?? 16

  if (useProgressive) {
    const t0 = performance.now()
    const coarseRaw = marchingCubesLod(input.data, input.nx, input.ny, input.nz, input.iso, maxTri, {
      interactive: true,
    })
    const coarseRes: AsyncMcResult = {
      ...coarseRaw,
      pass: 'coarse',
      ms: Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10),
      jobId,
      superseded: jobId !== activeMcJobId,
    }
    if (!coarseRes.superseded) {
      callbacks?.onCoarse?.(coarseRes)
    }

    await yieldTick(yieldMs)
    if (jobId !== activeMcJobId) {
      return { ...coarseRes, superseded: true }
    }
  }

  const t1 = performance.now()
  const fineRaw = marchingCubesLod(input.data, input.nx, input.ny, input.nz, input.iso, maxTri, {
    interactive: false,
  })
  const superseded = jobId !== activeMcJobId
  const fineRes: AsyncMcResult = {
    ...fineRaw,
    pass: 'fine',
    ms: Math.max(0.1, Math.round((performance.now() - t1) * 10) / 10),
    jobId,
    superseded,
  }
  if (!superseded) {
    callbacks?.onFine?.(fineRes)
  }
  return fineRes
}

export interface AsyncMcBatchResult {
  results: AsyncMcResult[]
  pass: 'coarse' | 'fine'
  jobId: number
  superseded: boolean
}

/**
 * 多等值面批处理渐进式 Marching Cubes（差图 ±σ 双面或 Cryo-EM 双层核心+外包络）：
 * 共享同一个单调递增 jobId，确保双面同步先出 Coarse 粗预览、再无缝整体切换 Fine 精网格，不会互相抢占取消。
 */
export async function runProgressiveMarchingCubesBatch(
  inputs: AsyncMcInput[],
  callbacks?: {
    onCoarse?: (results: AsyncMcResult[]) => void
    onFine?: (results: AsyncMcResult[]) => void
  },
): Promise<AsyncMcBatchResult> {
  const jobId = ++activeMcJobId
  if (!inputs.length) {
    return { results: [], pass: 'fine', jobId, superseded: false }
  }
  const useProgressive = inputs.some(
    (inp) => Boolean(inp.forceProgressive || inp.nx * inp.ny * inp.nz > LOD_MAP_VOXEL_THRESHOLD),
  )
  const yieldMs = inputs[0].yieldDelayMs ?? 16

  if (useProgressive) {
    const coarseList: AsyncMcResult[] = []
    for (const inp of inputs) {
      const t0 = performance.now()
      const raw = marchingCubesLod(inp.data, inp.nx, inp.ny, inp.nz, inp.iso, inp.maxTriangles ?? 500_000, {
        interactive: true,
      })
      coarseList.push({
        ...raw,
        pass: 'coarse',
        ms: Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10),
        jobId,
        superseded: jobId !== activeMcJobId,
      })
    }
    if (jobId === activeMcJobId) {
      callbacks?.onCoarse?.(coarseList)
    }

    await yieldTick(yieldMs)
    if (jobId !== activeMcJobId) {
      return {
        results: coarseList.map((r) => ({ ...r, superseded: true })),
        pass: 'coarse',
        jobId,
        superseded: true,
      }
    }
  }

  const fineList: AsyncMcResult[] = []
  for (const inp of inputs) {
    const t1 = performance.now()
    const raw = marchingCubesLod(inp.data, inp.nx, inp.ny, inp.nz, inp.iso, inp.maxTriangles ?? 500_000, {
      interactive: false,
    })
    fineList.push({
      ...raw,
      pass: 'fine',
      ms: Math.max(0.1, Math.round((performance.now() - t1) * 10) / 10),
      jobId,
      superseded: jobId !== activeMcJobId,
    })
  }
  const superseded = jobId !== activeMcJobId
  if (!superseded) {
    callbacks?.onFine?.(fineList)
  }
  return { results: fineList, pass: 'fine', jobId, superseded }
}

export function benchmarkSyntheticMarchingCubes(gridDim = 48, iso = 0.45): IsosurfaceBenchResult {
  const n = Math.max(16, Math.min(128, Math.floor(gridDim)))
  const totalVoxels = n * n * n
  const data = new Float32Array(totalVoxels)
  const half = (n - 1) / 2
  const invR2 = 1 / (Math.max(4, n * 0.22) ** 2)

  const c1x = half - n * 0.16
  const c2x = half + n * 0.16
  let idx = 0
  for (let k = 0; k < n; k++) {
    const dz = k - half
    const dz2 = dz * dz
    for (let j = 0; j < n; j++) {
      const dy = j - half
      const dy2 = dy * dy
      for (let i = 0; i < n; i++) {
        const dx1 = i - c1x
        const dx2 = i - c2x
        const v1 = Math.exp(-(dx1 * dx1 + dy2 + dz2) * invR2)
        const v2 = Math.exp(-(dx2 * dx2 + dy2 + dz2) * invR2)
        data[idx++] = v1 + v2
      }
    }
  }

  const tC0 = performance.now()
  const coarseRes = marchingCubesLod(
    data,
    n,
    n,
    n,
    iso,
    500_000,
    { interactive: totalVoxels > LOD_MAP_VOXEL_THRESHOLD },
  )
  let coarseMs = Math.max(0.1, Math.round((performance.now() - tC0) * 10) / 10)
  let coarseTriangles = Math.floor(coarseRes.count / 3)
  if (coarseRes.lodStride === 1) {
    const on = Math.max(2, Math.ceil(n / 2))
    const sub = new Float32Array(on * on * on)
    const tS0 = performance.now()
    for (let ok = 0; ok < on; ok++) {
      const k = Math.min(n - 1, ok * 2)
      for (let oj = 0; oj < on; oj++) {
        const j = Math.min(n - 1, oj * 2)
        for (let oi = 0; oi < on; oi++) {
          const i = Math.min(n - 1, oi * 2)
          sub[(ok * on + oj) * on + oi] = data[(k * n + j) * n + i]
        }
      }
    }
    const subRes = marchingCubesLod(sub, on, on, on, iso, 500_000, { interactive: false })
    coarseMs = Math.max(0.1, Math.round((performance.now() - tS0) * 10) / 10)
    coarseTriangles = Math.floor(subRes.count / 3)
  }

  const tF0 = performance.now()
  const fineRes = marchingCubesLod(data, n, n, n, iso, 500_000, { interactive: false })
  const fineMs = Math.max(0.1, Math.round((performance.now() - tF0) * 10) / 10)
  const fineTriangles = Math.floor(fineRes.count / 3)

  return {
    gridDim: n,
    totalVoxels,
    coarseMs,
    coarseTriangles,
    fineMs,
    fineTriangles,
    speedup: Math.round((fineMs / Math.max(0.1, coarseMs)) * 100) / 100,
  }
}

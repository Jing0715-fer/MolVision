// MolVision v7.0-C / v7.1 渐进式异步 Marching Cubes 调度器（真后台 Web Worker + 主线程无缝回退，零外部依赖）
// 架构特性：
// 1) 浏览器环境下懒建 mc-isosurface.worker.ts，载图时同步一次体数据副本到 Worker（主线程 l.grid 绝不被 detach）；
// 2) 拖动 σ 滑块仅发送轻量 extract 指令，Coarse（stride=2）与 Fine（stride=1）均通过 Transferable ArrayBuffer 零拷贝回传；
// 3) 单调递增 jobId 抢占取消过期阶段，杜绝主线程卡死与乱序覆盖；
// 4) SSR / Node / 测试或 Worker 受限环境下自动回退至主线程渐进式分片调度。
import type { McResult } from './marching-cubes'
import type { McWorkerExtractItem, McWorkerRequest, McWorkerResponse } from './mc-isosurface.worker'
import { LOD_MAP_VOXEL_THRESHOLD, marchingCubesLod } from './perf-lod'

export interface AsyncMcInput {
  data: Float32Array
  nx: number
  ny: number
  nz: number
  iso: number
  maxTriangles?: number
  retryMaxTriangles?: number
  volumeKey?: string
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

export interface AsyncMcBatchResult {
  results: AsyncMcResult[]
  pass: 'coarse' | 'fine'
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

export interface McWorkerLike {
  postMessage(message: McWorkerRequest, transfer: Transferable[]): void
  postMessage(message: McWorkerRequest): void
  onmessage: ((event: MessageEvent<McWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  terminate: () => void
}

export interface McWorkerRuntimeStats {
  backend: 'worker' | 'main-thread'
  residentVolumeKey: string | null
  residentVoxels: number
  volumeUploads: number
  jobsCompleted: number
}

interface PendingJob {
  jobId: number
  onCoarse?: (results: AsyncMcResult[]) => void
  onFine?: (results: AsyncMcResult[]) => void
  resolve: (batch: AsyncMcBatchResult) => void
  fallback: () => Promise<AsyncMcBatchResult>
}

let activeMcJobId = 0
let mcWorker: McWorkerLike | null = null
let mcWorkerFailed = false
let injectedTestWorker: McWorkerLike | null = null
let residentVolumeKey: string | null = null
let residentVoxels = 0
let volumeUploads = 0
let jobsCompleted = 0
const pendingJobs = new Map<number, PendingJob>()

function handleWorkerMessage(event: MessageEvent<McWorkerResponse>): void {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  const pending = pendingJobs.get(msg.jobId)
  if (!pending) return

  if (msg.type === 'missing-volume' || msg.type === 'error') {
    pendingJobs.delete(msg.jobId)
    residentVolumeKey = null
    residentVoxels = 0
    if (msg.jobId !== activeMcJobId) {
      pending.resolve({ results: [], pass: 'coarse', jobId: msg.jobId, superseded: true })
      return
    }
    void pending.fallback().then(pending.resolve)
    return
  }

  if (msg.type === 'pass') {
    const superseded = msg.jobId !== activeMcJobId
    const mapped: AsyncMcResult[] = msg.results.map((r) => ({
      positions: r.positions,
      normals: r.normals,
      count: r.count,
      truncated: r.truncated,
      lodStride: r.lodStride,
      pass: msg.pass,
      ms: r.ms,
      jobId: msg.jobId,
      superseded,
    }))
    if (msg.pass === 'coarse') {
      if (!superseded) pending.onCoarse?.(mapped)
      return
    }
    pendingJobs.delete(msg.jobId)
    if (!superseded) {
      jobsCompleted++
      pending.onFine?.(mapped)
    }
    pending.resolve({ results: mapped, pass: 'fine', jobId: msg.jobId, superseded })
  }
}

function failAllPendingToFallback(): void {
  const entries = [...pendingJobs.values()]
  pendingJobs.clear()
  for (const job of entries) {
    if (job.jobId !== activeMcJobId) {
      job.resolve({ results: [], pass: 'coarse', jobId: job.jobId, superseded: true })
    } else {
      void job.fallback().then(job.resolve)
    }
  }
}

function ensureMcWorker(): McWorkerLike | null {
  if (injectedTestWorker) {
    if (injectedTestWorker.onmessage !== handleWorkerMessage) {
      injectedTestWorker.onmessage = handleWorkerMessage
    }
    return injectedTestWorker
  }
  if (mcWorkerFailed) return null
  if (mcWorker) return mcWorker
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null
  try {
    const w = new Worker(new URL('./mc-isosurface.worker.ts', import.meta.url))
    w.onmessage = handleWorkerMessage
    w.onerror = () => {
      try { w.terminate() } catch { /* ignore */ }
      mcWorkerFailed = true
      mcWorker = null
      residentVolumeKey = null
      residentVoxels = 0
      failAllPendingToFallback()
    }
    mcWorker = w
    return w
  } catch {
    mcWorkerFailed = true
    return null
  }
}

/** 仅供单元测试注入内存 Mock Worker，验证常驻体数据缓存、Transferable 与抢占逻辑 */
export function setMcWorkerInstanceForTest(worker: McWorkerLike | null): void {
  injectedTestWorker = worker
  residentVolumeKey = null
  residentVoxels = 0
  volumeUploads = 0
  jobsCompleted = 0
  pendingJobs.clear()
  if (worker) {
    worker.onmessage = handleWorkerMessage
  }
}

export function getMcWorkerStats(): McWorkerRuntimeStats {
  const hasWorker = Boolean(injectedTestWorker || (mcWorker && !mcWorkerFailed))
  return {
    backend: hasWorker ? 'worker' : 'main-thread',
    residentVolumeKey,
    residentVoxels,
    volumeUploads,
    jobsCompleted,
  }
}

/** 将体数据副本同步至后台 Worker（按 volumeKey 去重，绝不 detach 主线程原始 Float32Array） */
export function syncMcWorkerVolume(
  data: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  volumeKey: string,
): boolean {
  const w = ensureMcWorker()
  if (!w) return false
  if (residentVolumeKey === volumeKey && residentVoxels === nx * ny * nz) {
    return true
  }
  const copy = data.slice()
  w.postMessage(
    { type: 'set-volume', volumeKey, data: copy, nx, ny, nz },
    [copy.buffer],
  )
  residentVolumeKey = volumeKey
  residentVoxels = nx * ny * nz
  volumeUploads++
  return true
}

/** 密度图移除时释放 Worker 常驻体数据副本 */
export function clearMcWorkerVolume(): void {
  const w = injectedTestWorker ?? mcWorker
  residentVolumeKey = null
  residentVoxels = 0
  if (w) {
    try { w.postMessage({ type: 'clear-volume' }) } catch { /* ignore */ }
  }
}

/** 引擎销毁时终止后台 Marching Cubes Worker */
export function terminateMcWorker(): void {
  cancelPendingMcJobs()
  residentVolumeKey = null
  residentVoxels = 0
  if (mcWorker) {
    try { mcWorker.terminate() } catch { /* ignore */ }
    mcWorker = null
  }
}

export function cancelPendingMcJobs(): number {
  activeMcJobId++
  const w = injectedTestWorker ?? mcWorker
  if (w) {
    try { w.postMessage({ type: 'cancel', jobId: activeMcJobId }) } catch { /* ignore */ }
  }
  for (const [id, pending] of [...pendingJobs.entries()]) {
    if (id < activeMcJobId) {
      pendingJobs.delete(id)
      pending.resolve({ results: [], pass: 'coarse', jobId: id, superseded: true })
    }
  }
  return activeMcJobId
}

export function getActiveMcJobId(): number {
  return activeMcJobId
}

function yieldTick(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)))
}

async function runMainThreadBatch(
  jobId: number,
  inputs: AsyncMcInput[],
  callbacks?: {
    onCoarse?: (results: AsyncMcResult[]) => void
    onFine?: (results: AsyncMcResult[]) => void
  },
): Promise<AsyncMcBatchResult> {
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
    const maxTri = inp.maxTriangles ?? 500_000
    let raw = marchingCubesLod(inp.data, inp.nx, inp.ny, inp.nz, inp.iso, maxTri, {
      interactive: false,
    })
    if (raw.truncated && inp.retryMaxTriangles && inp.retryMaxTriangles > maxTri) {
      raw = marchingCubesLod(inp.data, inp.nx, inp.ny, inp.nz, inp.iso, inp.retryMaxTriangles, {
        interactive: false,
      })
    }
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
    jobsCompleted++
    callbacks?.onFine?.(fineList)
  }
  return { results: fineList, pass: 'fine', jobId, superseded }
}

/**
 * 多等值面批处理渐进式 Marching Cubes（单面、差图 ±σ 双面或 Cryo-EM 双层核心+外包络）：
 * 优先投递至真后台 Web Worker（常驻体数据副本 + Transferable ArrayBuffer 零拷贝回传）；
 * 若 Worker 不可用（SSR/Node/受限环境）则无缝回退至主线程渐进式调度。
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

  const first = inputs[0]
  const volumeKey = first.volumeKey ?? `vol:${first.nx}x${first.ny}x${first.nz}:${first.data.length}`
  const w = ensureMcWorker()
  if (w && syncMcWorkerVolume(first.data, first.nx, first.ny, first.nz, volumeKey)) {
    for (const [oldId, oldJob] of [...pendingJobs.entries()]) {
      if (oldId < jobId) {
        pendingJobs.delete(oldId)
        oldJob.resolve({ results: [], pass: 'coarse', jobId: oldId, superseded: true })
      }
    }
    const items: McWorkerExtractItem[] = inputs.map((inp) => ({
      iso: inp.iso,
      maxTriangles: inp.maxTriangles ?? 500_000,
      retryMaxTriangles: inp.retryMaxTriangles,
    }))
    const forceProgressive = inputs.some((inp) => Boolean(inp.forceProgressive))
    return new Promise<AsyncMcBatchResult>((resolve) => {
      pendingJobs.set(jobId, {
        jobId,
        onCoarse: callbacks?.onCoarse,
        onFine: callbacks?.onFine,
        resolve,
        fallback: () => runMainThreadBatch(jobId, inputs, callbacks),
      })
      w.postMessage({ type: 'extract', jobId, volumeKey, items, forceProgressive })
    })
  }

  return runMainThreadBatch(jobId, inputs, callbacks)
}

export async function runProgressiveMarchingCubes(
  input: AsyncMcInput,
  callbacks?: {
    onCoarse?: (res: AsyncMcResult) => void
    onFine?: (res: AsyncMcResult) => void
  },
): Promise<AsyncMcResult> {
  const batch = await runProgressiveMarchingCubesBatch([input], {
    onCoarse: callbacks?.onCoarse ? (list) => { if (list[0]) callbacks.onCoarse!(list[0]) } : undefined,
    onFine: callbacks?.onFine ? (list) => { if (list[0]) callbacks.onFine!(list[0]) } : undefined,
  })
  return (
    batch.results[0] ?? {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      count: 0,
      truncated: false,
      lodStride: 1,
      pass: batch.pass,
      ms: 0.1,
      jobId: batch.jobId,
      superseded: batch.superseded,
    }
  )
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

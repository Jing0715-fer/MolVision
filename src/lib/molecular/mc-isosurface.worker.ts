// MolVision v7.1 真后台 Marching Cubes Web Worker（零外部依赖）
// 架构要点：
// 1) 载图或 Zone Carve 变化时通过 set-volume 接收一次体数据副本（主线程 l.grid 不被 detach，Q-score/RSCC 照常读取）；
// 2) 拖动 σ 滑块仅发送轻量化 extract 指令（iso / maxTriangles），零体数据拷贝；
// 3) Coarse（stride=2）与 Fine（stride=1）阶段均以 Transferable ArrayBuffer 零拷贝回传 positions/normals；
// 4) Coarse 与 Fine 之间让出宏任务队列，随时响应 cancel 或新 jobId 抢占，杜绝队列堆积。

import { LOD_MAP_VOXEL_THRESHOLD, marchingCubesLod } from './perf-lod'

export interface McWorkerExtractItem {
  iso: number
  maxTriangles: number
  retryMaxTriangles?: number
}

export type McWorkerRequest =
  | { type: 'set-volume'; volumeKey: string; data: Float32Array; nx: number; ny: number; nz: number }
  | { type: 'clear-volume' }
  | { type: 'cancel'; jobId: number }
  | { type: 'extract'; jobId: number; volumeKey: string; items: McWorkerExtractItem[]; forceProgressive?: boolean }

export interface McWorkerPassItem {
  positions: Float32Array
  normals: Float32Array
  count: number
  truncated: boolean
  lodStride: number
  ms: number
}

export type McWorkerResponse =
  | { type: 'pass'; jobId: number; pass: 'coarse' | 'fine'; results: McWorkerPassItem[] }
  | { type: 'missing-volume'; jobId: number; volumeKey: string }
  | { type: 'error'; jobId: number; message: string }

const ctx = globalThis as unknown as {
  postMessage: (message: McWorkerResponse, transfer?: Transferable[]) => void
  onmessage: ((event: MessageEvent<McWorkerRequest>) => void) | null
}

let residentKey = ''
let residentData: Float32Array | null = null
let residentNx = 0
let residentNy = 0
let residentNz = 0
let latestJobId = 0

function collectTransfers(items: McWorkerPassItem[]): Transferable[] {
  const transfers: Transferable[] = []
  const seen = new Set<ArrayBufferLike>()
  for (const item of items) {
    if (item.positions.buffer && item.positions.buffer.byteLength > 0 && !seen.has(item.positions.buffer)) {
      seen.add(item.positions.buffer)
      transfers.push(item.positions.buffer)
    }
    if (item.normals.buffer && item.normals.buffer.byteLength > 0 && !seen.has(item.normals.buffer)) {
      seen.add(item.normals.buffer)
      transfers.push(item.normals.buffer)
    }
  }
  return transfers
}

function runPass(
  data: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  items: McWorkerExtractItem[],
  interactive: boolean,
): McWorkerPassItem[] {
  const out: McWorkerPassItem[] = []
  for (const item of items) {
    const t0 = performance.now()
    let raw = marchingCubesLod(data, nx, ny, nz, item.iso, item.maxTriangles, { interactive })
    if (!interactive && raw.truncated && item.retryMaxTriangles && item.retryMaxTriangles > item.maxTriangles) {
      raw = marchingCubesLod(data, nx, ny, nz, item.iso, item.retryMaxTriangles, { interactive: false })
    }
    out.push({
      positions: raw.positions,
      normals: raw.normals,
      count: raw.count,
      truncated: raw.truncated,
      lodStride: raw.lodStride,
      ms: Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10),
    })
  }
  return out
}

ctx.onmessage = (event: MessageEvent<McWorkerRequest>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'set-volume') {
    residentKey = msg.volumeKey
    residentData = msg.data
    residentNx = msg.nx
    residentNy = msg.ny
    residentNz = msg.nz
    return
  }

  if (msg.type === 'clear-volume') {
    residentKey = ''
    residentData = null
    residentNx = 0
    residentNy = 0
    residentNz = 0
    return
  }

  if (msg.type === 'cancel') {
    if (msg.jobId > latestJobId) latestJobId = msg.jobId
    return
  }

  if (msg.type === 'extract') {
    const { jobId, volumeKey, items, forceProgressive } = msg
    latestJobId = Math.max(latestJobId, jobId)
    if (!residentData || residentKey !== volumeKey) {
      ctx.postMessage({ type: 'missing-volume', jobId, volumeKey })
      return
    }
    const data = residentData
    const nx = residentNx
    const ny = residentNy
    const nz = residentNz
    const useProgressive = Boolean(forceProgressive || nx * ny * nz > LOD_MAP_VOXEL_THRESHOLD)

    try {
      if (useProgressive) {
        const coarseResults = runPass(data, nx, ny, nz, items, true)
        if (jobId !== latestJobId) return
        ctx.postMessage({ type: 'pass', jobId, pass: 'coarse', results: coarseResults }, collectTransfers(coarseResults))

        // 让出宏任务队列，优先消化新到达的 cancel / extract 滑块消息
        setTimeout(() => {
          if (jobId !== latestJobId || !residentData || residentKey !== volumeKey) return
          try {
            const fineResults = runPass(residentData, residentNx, residentNy, residentNz, items, false)
            if (jobId !== latestJobId) return
            ctx.postMessage({ type: 'pass', jobId, pass: 'fine', results: fineResults }, collectTransfers(fineResults))
          } catch (err) {
            ctx.postMessage({ type: 'error', jobId, message: err instanceof Error ? err.message : String(err) })
          }
        }, 0)
        return
      }

      const fineResults = runPass(data, nx, ny, nz, items, false)
      if (jobId !== latestJobId) return
      ctx.postMessage({ type: 'pass', jobId, pass: 'fine', results: fineResults }, collectTransfers(fineResults))
    } catch (err) {
      ctx.postMessage({ type: 'error', jobId, message: err instanceof Error ? err.message : String(err) })
    }
  }
}

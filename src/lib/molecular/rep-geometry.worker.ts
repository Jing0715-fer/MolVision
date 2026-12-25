// MolVision v7.3-Phase1 真后台表示法几何构建 Web Worker（零外部依赖）
// 职责：
// 1) 将高耗时高斯分子表面（surface）与大复合物飘带/Putty（cartoon/putty）构网迁出主线程；
// 2) 结果顶点/法线/颜色/残基索引/三角形索引均以 Transferable ArrayBuffer 零拷贝回传；
// 3) 按 repKey（structureId:repId）独立维护单调递增 jobId，抢占取消过期构建，互不干扰其他表示法。

import * as THREE from 'three'
import type { StructureData } from './parser'
import { buildCartoon, computeSurfaceBuffers, type BuildOptions, type SurfaceMeshPayload } from './representations'

export interface CartoonMeshPayload {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  aResIndex: Float32Array
  indices: Uint32Array | Uint16Array | null
}

export interface CartoonWorkerStructure {
  atoms: {
    positions: Float32Array
    names: string[]
    bfactors: Float32Array
  }
  chains: Array<{
    type: string
    residueIdx: number[]
  }>
  residues: Array<{
    start: number
    end: number
    ss: string
  }>
}

export type RepWorkerRequest =
  | {
      type: 'build-surface'
      jobId: number
      repKey: string
      positions: Float32Array
      radii: Float32Array
      colors: Float32Array
      resolution?: number
    }
  | {
      type: 'build-cartoon'
      jobId: number
      repKey: string
      structure: CartoonWorkerStructure
      atomMask: Uint8Array
      colors: Float32Array
      widthScale: number
      quality: BuildOptions['quality']
      putty: boolean
      puttyRange?: number
    }
  | {
      type: 'cancel'
      repKey: string
      jobId: number
    }
  | {
      type: 'cancel-prefix'
      prefix: string
      jobId: number
    }

export type RepWorkerResponse =
  | {
      type: 'surface-result'
      jobId: number
      repKey: string
      payload: SurfaceMeshPayload
      ms: number
    }
  | {
      type: 'cartoon-result'
      jobId: number
      repKey: string
      meshes: CartoonMeshPayload[]
      ms: number
    }
  | {
      type: 'error'
      jobId: number
      repKey: string
      message: string
    }

const ctx = globalThis as unknown as {
  postMessage: (message: RepWorkerResponse, transfer?: Transferable[]) => void
  onmessage: ((event: MessageEvent<RepWorkerRequest>) => void) | null
}

const latestJobByKey = new Map<string, number>()

function isSuperseded(repKey: string, jobId: number): boolean {
  return (latestJobByKey.get(repKey) ?? 0) > jobId
}

function collectSurfaceTransfers(p: SurfaceMeshPayload): Transferable[] {
  const out: Transferable[] = []
  const seen = new Set<ArrayBufferLike>()
  for (const arr of [p.positions, p.normals, p.colors]) {
    if (arr.buffer && arr.buffer.byteLength > 0 && !seen.has(arr.buffer)) {
      seen.add(arr.buffer)
      out.push(arr.buffer)
    }
  }
  return out
}

function collectCartoonTransfers(meshes: CartoonMeshPayload[]): Transferable[] {
  const out: Transferable[] = []
  const seen = new Set<ArrayBufferLike>()
  for (const m of meshes) {
    for (const arr of [m.positions, m.normals, m.colors, m.aResIndex, m.indices]) {
      if (arr && arr.buffer && arr.buffer.byteLength > 0 && !seen.has(arr.buffer)) {
        seen.add(arr.buffer)
        out.push(arr.buffer)
      }
    }
  }
  return out
}

ctx.onmessage = (event: MessageEvent<RepWorkerRequest>) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'cancel') {
    const prev = latestJobByKey.get(msg.repKey) ?? 0
    if (msg.jobId > prev) latestJobByKey.set(msg.repKey, msg.jobId)
    return
  }

  if (msg.type === 'cancel-prefix') {
    for (const [k, prev] of latestJobByKey.entries()) {
      if (k.startsWith(msg.prefix) && msg.jobId > prev) {
        latestJobByKey.set(k, msg.jobId)
      }
    }
    return
  }

  if (msg.type === 'build-surface') {
    const { jobId, repKey, positions, radii, colors, resolution } = msg
    const prev = latestJobByKey.get(repKey) ?? 0
    if (jobId < prev) return
    latestJobByKey.set(repKey, jobId)
    try {
      const t0 = performance.now()
      const payload = computeSurfaceBuffers(positions, radii, colors, resolution)
      if (isSuperseded(repKey, jobId)) return
      const ms = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10)
      ctx.postMessage(
        { type: 'surface-result', jobId, repKey, payload, ms },
        collectSurfaceTransfers(payload),
      )
    } catch (err) {
      ctx.postMessage({
        type: 'error',
        jobId,
        repKey,
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }

  if (msg.type === 'build-cartoon') {
    const { jobId, repKey, structure, atomMask, colors, widthScale, quality, putty, puttyRange } = msg
    const prev = latestJobByKey.get(repKey) ?? 0
    if (jobId < prev) return
    latestJobByKey.set(repKey, jobId)
    try {
      const t0 = performance.now()
      const built = buildCartoon(
        structure as unknown as StructureData,
        atomMask,
        colors,
        widthScale,
        { quality },
        { putty, puttyRange },
      )
      const meshes: CartoonMeshPayload[] = []
      built.group.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (!mesh.isMesh || !mesh.geometry) return
        const geo = mesh.geometry as THREE.BufferGeometry
        const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
        const normAttr = geo.getAttribute('normal') as THREE.BufferAttribute | undefined
        const colAttr = geo.getAttribute('color') as THREE.BufferAttribute | undefined
        const resAttr = geo.getAttribute('aResIndex') as THREE.BufferAttribute | undefined
        if (!posAttr || !normAttr || !colAttr || !resAttr) return
        const idxAttr = geo.getIndex()
        const idxCopy = idxAttr
          ? idxAttr.array instanceof Uint32Array
            ? new Uint32Array(idxAttr.array)
            : new Uint16Array(idxAttr.array as Uint16Array)
          : null
        meshes.push({
          positions: new Float32Array(posAttr.array as Float32Array),
          normals: new Float32Array(normAttr.array as Float32Array),
          colors: new Float32Array(colAttr.array as Float32Array),
          aResIndex: new Float32Array(resAttr.array as Float32Array),
          indices: idxCopy,
        })
      })
      built.dispose()
      if (isSuperseded(repKey, jobId)) return
      const ms = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10)
      ctx.postMessage(
        { type: 'cartoon-result', jobId, repKey, meshes, ms },
        collectCartoonTransfers(meshes),
      )
    } catch (err) {
      ctx.postMessage({
        type: 'error',
        jobId,
        repKey,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

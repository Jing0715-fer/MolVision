// MolVision v7.3-Phase1 表示法几何异步构建调度器（真后台 Web Worker + 主线程无缝回退，零外部依赖）
// 架构特性：
// 1) 浏览器环境下懒建 rep-geometry.worker.ts，将高耗时 surface 与大结构 cartoon/putty 构网迁出主线程；
// 2) 输入数组统一 slice 拷贝后以 Transferable 发出，绝不 detach 主线程 StructureData；
// 3) 回传的 positions/normals/colors/aResIndex/indices 均为 Transferable ArrayBuffer 零拷贝，主线程 <1ms 装配为 THREE.Mesh；
// 4) 按 repKey（structureId:repId）独立维护单调递增 jobId，过期任务自动丢弃，SSR/Node/受限环境无缝回退主线程。

import * as THREE from 'three'
import { create } from 'zustand'
import { elementInfo } from './chemistry'
import { createSphereImpostorMesh } from './impostor-shader'
import type { StructureData } from './parser'
import {
  buildCartoon,
  computeSurfaceBuffers,
  type BuildOptions,
  type Pickable,
  type RepBuild,
  type SurfaceMeshPayload,
} from './representations'
import type {
  CartoonMeshPayload,
  CartoonWorkerStructure,
  RepWorkerRequest,
  RepWorkerResponse,
} from './rep-geometry.worker'

/** 高斯分子表面自动启用后台 Worker 的最小原子阈值 */
export const SURFACE_WORKER_ATOM_THRESHOLD = 400
/** Cartoon / Putty 飘带自动启用后台 Worker 的最小原子阈值 */
export const CARTOON_WORKER_ATOM_THRESHOLD = 6000

export interface RepWorkerLike {
  postMessage(message: RepWorkerRequest, transfer: Transferable[]): void
  postMessage(message: RepWorkerRequest): void
  onmessage: ((event: MessageEvent<RepWorkerResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  terminate: () => void
}

export interface SurfaceWorkerOutcome {
  payload: SurfaceMeshPayload
  ms: number
  jobId: number
  superseded: boolean
  backend: 'worker' | 'main-thread'
}

export interface CartoonWorkerOutcome {
  meshes: CartoonMeshPayload[]
  ms: number
  jobId: number
  superseded: boolean
  backend: 'worker' | 'main-thread'
}

export interface RepWorkerRuntimeStats {
  backend: 'worker' | 'main-thread'
  pendingJobs: number
  surfaceJobsCompleted: number
  cartoonJobsCompleted: number
}

export interface RepWorkerStoreState {
  pendingCount: number
  surfacePending: number
  cartoonPending: number
  lastBuildMs: number
}

export const useRepWorkerStore = create<RepWorkerStoreState>()(() => ({
  pendingCount: 0,
  surfacePending: 0,
  cartoonPending: 0,
  lastBuildMs: 0,
}))

interface PendingSurfaceJob {
  kind: 'surface'
  jobId: number
  repKey: string
  resolve: (outcome: SurfaceWorkerOutcome) => void
  fallback: () => SurfaceWorkerOutcome
}

interface PendingCartoonJob {
  kind: 'cartoon'
  jobId: number
  repKey: string
  resolve: (outcome: CartoonWorkerOutcome) => void
  fallback: () => CartoonWorkerOutcome
}

type PendingRepJob = PendingSurfaceJob | PendingCartoonJob

let nextJobId = 0
const activeJobByKey = new Map<string, number>()
const pendingJobs = new Map<number, PendingRepJob>()
let repWorker: RepWorkerLike | null = null
let repWorkerFailed = false
let injectedTestWorker: RepWorkerLike | null = null
let surfaceJobsCompleted = 0
let cartoonJobsCompleted = 0

function syncRepWorkerStore(lastBuildMs?: number): void {
  let surfacePending = 0
  let cartoonPending = 0
  for (const job of pendingJobs.values()) {
    if (job.kind === 'surface') surfacePending++
    else cartoonPending++
  }
  const pendingCount = surfacePending + cartoonPending
  const prev = useRepWorkerStore.getState()
  const nextMs = lastBuildMs ?? prev.lastBuildMs
  if (
    prev.pendingCount === pendingCount &&
    prev.surfacePending === surfacePending &&
    prev.cartoonPending === cartoonPending &&
    prev.lastBuildMs === nextMs
  ) {
    return
  }
  useRepWorkerStore.setState({ pendingCount, surfacePending, cartoonPending, lastBuildMs: nextMs })
}

export function shouldUseSurfaceWorker(atomCount: number): boolean {
  return atomCount >= SURFACE_WORKER_ATOM_THRESHOLD
}

export function shouldUseCartoonWorker(atomCount: number): boolean {
  return atomCount >= CARTOON_WORKER_ATOM_THRESHOLD
}

export function canUseRepWorker(): boolean {
  if (injectedTestWorker) return true
  if (repWorkerFailed) return false
  return typeof window !== 'undefined' && typeof Worker !== 'undefined'
}

function handleWorkerMessage(event: MessageEvent<RepWorkerResponse>): void {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  const pending = pendingJobs.get(msg.jobId)
  if (!pending) return
  pendingJobs.delete(msg.jobId)
  syncRepWorkerStore(msg.type === 'surface-result' || msg.type === 'cartoon-result' ? msg.ms : undefined)

  const superseded = (activeJobByKey.get(pending.repKey) ?? 0) !== msg.jobId
  if (superseded) {
    if (pending.kind === 'surface') {
      pending.resolve({
        payload: {
          positions: new Float32Array(0),
          normals: new Float32Array(0),
          colors: new Float32Array(0),
          vertexCount: 0,
          scale: [1, 1, 1],
          offset: [0, 0, 0],
          resolution: 0,
        },
        ms: 0,
        jobId: msg.jobId,
        superseded: true,
        backend: 'worker',
      })
    } else {
      pending.resolve({
        meshes: [],
        ms: 0,
        jobId: msg.jobId,
        superseded: true,
        backend: 'worker',
      })
    }
    return
  }

  if (msg.type === 'error') {
    if (pending.kind === 'surface') pending.resolve(pending.fallback())
    else pending.resolve(pending.fallback())
    return
  }

  if (msg.type === 'surface-result' && pending.kind === 'surface') {
    surfaceJobsCompleted++
    pending.resolve({
      payload: msg.payload,
      ms: msg.ms,
      jobId: msg.jobId,
      superseded: false,
      backend: 'worker',
    })
    return
  }

  if (msg.type === 'cartoon-result' && pending.kind === 'cartoon') {
    cartoonJobsCompleted++
    pending.resolve({
      meshes: msg.meshes,
      ms: msg.ms,
      jobId: msg.jobId,
      superseded: false,
      backend: 'worker',
    })
  }
}

function failAllPendingToFallback(): void {
  const entries = [...pendingJobs.values()]
  pendingJobs.clear()
  syncRepWorkerStore()
  for (const job of entries) {
    const superseded = (activeJobByKey.get(job.repKey) ?? 0) !== job.jobId
    if (job.kind === 'surface') {
      if (superseded) {
        job.resolve({
          payload: {
            positions: new Float32Array(0),
            normals: new Float32Array(0),
            colors: new Float32Array(0),
            vertexCount: 0,
            scale: [1, 1, 1],
            offset: [0, 0, 0],
            resolution: 0,
          },
          ms: 0,
          jobId: job.jobId,
          superseded: true,
          backend: 'main-thread',
        })
      } else {
        job.resolve(job.fallback())
      }
    } else {
      if (superseded) {
        job.resolve({ meshes: [], ms: 0, jobId: job.jobId, superseded: true, backend: 'main-thread' })
      } else {
        job.resolve(job.fallback())
      }
    }
  }
}

function ensureRepWorker(): RepWorkerLike | null {
  if (injectedTestWorker) {
    if (injectedTestWorker.onmessage !== handleWorkerMessage) {
      injectedTestWorker.onmessage = handleWorkerMessage
    }
    return injectedTestWorker
  }
  if (repWorkerFailed) return null
  if (repWorker) return repWorker
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null
  try {
    const w = new Worker(new URL('./rep-geometry.worker.ts', import.meta.url))
    w.onmessage = handleWorkerMessage
    w.onerror = () => {
      try { w.terminate() } catch { /* ignore */ }
      repWorkerFailed = true
      repWorker = null
      failAllPendingToFallback()
    }
    repWorker = w
    return w
  } catch {
    repWorkerFailed = true
    return null
  }
}

/** 仅供单元测试注入内存 Mock Worker，验证零拷贝 Transferable 与按 key 抢占取消逻辑 */
export function setRepWorkerInstanceForTest(worker: RepWorkerLike | null): void {
  injectedTestWorker = worker
  pendingJobs.clear()
  activeJobByKey.clear()
  surfaceJobsCompleted = 0
  cartoonJobsCompleted = 0
  syncRepWorkerStore(0)
  if (worker) {
    worker.onmessage = handleWorkerMessage
  }
}

export function getRepWorkerStats(): RepWorkerRuntimeStats {
  const hasWorker = Boolean(injectedTestWorker || (repWorker && !repWorkerFailed))
  return {
    backend: hasWorker ? 'worker' : 'main-thread',
    pendingJobs: pendingJobs.size,
    surfaceJobsCompleted,
    cartoonJobsCompleted,
  }
}

/** 取消指定表示法（structureId:repId）的在途后台构网任务 */
export function cancelRepWorkerKey(repKey: string): number {
  const jobId = ++nextJobId
  activeJobByKey.set(repKey, jobId)
  const w = injectedTestWorker ?? repWorker
  if (w) {
    try { w.postMessage({ type: 'cancel', repKey, jobId }) } catch { /* ignore */ }
  }
  for (const [id, pending] of [...pendingJobs.entries()]) {
    if (pending.repKey === repKey && id < jobId) {
      pendingJobs.delete(id)
      if (pending.kind === 'surface') {
        pending.resolve({
          payload: {
            positions: new Float32Array(0),
            normals: new Float32Array(0),
            colors: new Float32Array(0),
            vertexCount: 0,
            scale: [1, 1, 1],
            offset: [0, 0, 0],
            resolution: 0,
          },
          ms: 0,
          jobId: id,
          superseded: true,
          backend: 'worker',
        })
      } else {
        pending.resolve({ meshes: [], ms: 0, jobId: id, superseded: true, backend: 'worker' })
      }
    }
  }
  syncRepWorkerStore()
  return jobId
}

/** 结构移除时取消该结构下全部在途后台构网任务 */
export function cancelRepWorkerStructure(structureId: string): void {
  const prefix = `${structureId}:`
  const jobId = ++nextJobId
  for (const k of [...activeJobByKey.keys()]) {
    if (k.startsWith(prefix)) activeJobByKey.set(k, jobId)
  }
  const w = injectedTestWorker ?? repWorker
  if (w) {
    try { w.postMessage({ type: 'cancel-prefix', prefix, jobId }) } catch { /* ignore */ }
  }
  for (const [id, pending] of [...pendingJobs.entries()]) {
    if (pending.repKey.startsWith(prefix) && id < jobId) {
      pendingJobs.delete(id)
      if (pending.kind === 'surface') {
        pending.resolve({
          payload: {
            positions: new Float32Array(0),
            normals: new Float32Array(0),
            colors: new Float32Array(0),
            vertexCount: 0,
            scale: [1, 1, 1],
            offset: [0, 0, 0],
            resolution: 0,
          },
          ms: 0,
          jobId: id,
          superseded: true,
          backend: 'worker',
        })
      } else {
        pending.resolve({ meshes: [], ms: 0, jobId: id, superseded: true, backend: 'worker' })
      }
    }
  }
  syncRepWorkerStore()
}

/** 引擎销毁时终止后台表示法构网 Worker */
export function terminateRepWorker(): void {
  const jobId = ++nextJobId
  for (const k of [...activeJobByKey.keys()]) activeJobByKey.set(k, jobId)
  for (const [id, pending] of [...pendingJobs.entries()]) {
    pendingJobs.delete(id)
    if (pending.kind === 'surface') {
      pending.resolve({
        payload: {
          positions: new Float32Array(0),
          normals: new Float32Array(0),
          colors: new Float32Array(0),
          vertexCount: 0,
          scale: [1, 1, 1],
          offset: [0, 0, 0],
          resolution: 0,
        },
        ms: 0,
        jobId: id,
        superseded: true,
        backend: 'worker',
      })
    } else {
      pending.resolve({ meshes: [], ms: 0, jobId: id, superseded: true, backend: 'worker' })
    }
  }
  activeJobByKey.clear()
  syncRepWorkerStore()
  if (repWorker) {
    try { repWorker.terminate() } catch { /* ignore */ }
    repWorker = null
  }
}

function packSurfaceInputs(
  structure: StructureData,
  atomIdx: number[],
  colors: Float32Array,
  probe: number,
): { positions: Float32Array; radii: Float32Array; colors: Float32Array } {
  const n = atomIdx.length
  const pos = structure.atoms.positions
  const outPos = new Float32Array(n * 3)
  const outRad = new Float32Array(n)
  const outCol = new Float32Array(n * 3)
  for (let k = 0; k < n; k++) {
    const i = atomIdx[k]
    const i3 = i * 3, k3 = k * 3
    outPos[k3] = pos[i3]
    outPos[k3 + 1] = pos[i3 + 1]
    outPos[k3 + 2] = pos[i3 + 2]
    outRad[k] = elementInfo(structure.atoms.elements[i]).vdw + probe
    outCol[k3] = colors[i3]
    outCol[k3 + 1] = colors[i3 + 1]
    outCol[k3 + 2] = colors[i3 + 2]
  }
  return { positions: outPos, radii: outRad, colors: outCol }
}

function packCartoonStructure(structure: StructureData): CartoonWorkerStructure {
  return {
    atoms: {
      positions: structure.atoms.positions.slice(),
      names: structure.atoms.names,
      bfactors: structure.atoms.bfactors.slice(),
    },
    chains: structure.chains.map((c) => ({ type: c.type, residueIdx: c.residueIdx })),
    residues: structure.residues.map((r) => ({ start: r.start, end: r.end, ss: r.ss })),
  }
}

function extractCartoonMeshesSync(
  structure: StructureData,
  atomMask: Uint8Array,
  colors: Float32Array,
  widthScale: number,
  quality: BuildOptions['quality'],
  putty: boolean,
  puttyRange?: number,
): CartoonMeshPayload[] {
  const built = buildCartoon(structure, atomMask, colors, widthScale, { quality }, { putty, puttyRange })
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
  return meshes
}

/** 异步请求后台 Worker 构建高斯分子表面（无 Worker 时自动回退主线程同步计算） */
export function requestSurfaceGeometryAsync(
  repKey: string,
  structure: StructureData,
  atomIdx: number[],
  colors: Float32Array,
  probe: number,
  opts?: { resolution?: number },
): Promise<SurfaceWorkerOutcome> {
  const jobId = ++nextJobId
  activeJobByKey.set(repKey, jobId)

  const runSyncFallback = (): SurfaceWorkerOutcome => {
    const t0 = performance.now()
    const packed = packSurfaceInputs(structure, atomIdx, colors, probe)
    const payload = computeSurfaceBuffers(packed.positions, packed.radii, packed.colors, opts?.resolution)
    const ms = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10)
    surfaceJobsCompleted++
    return { payload, ms, jobId, superseded: (activeJobByKey.get(repKey) ?? 0) !== jobId, backend: 'main-thread' }
  }

  const w = ensureRepWorker()
  if (!w) {
    return Promise.resolve(runSyncFallback())
  }

  const packed = packSurfaceInputs(structure, atomIdx, colors, probe)
  return new Promise<SurfaceWorkerOutcome>((resolve) => {
    pendingJobs.set(jobId, {
      kind: 'surface',
      jobId,
      repKey,
      resolve,
      fallback: runSyncFallback,
    })
    syncRepWorkerStore()
    try {
      w.postMessage(
        {
          type: 'build-surface',
          jobId,
          repKey,
          positions: packed.positions,
          radii: packed.radii,
          colors: packed.colors,
          resolution: opts?.resolution,
        },
        [packed.positions.buffer, packed.radii.buffer, packed.colors.buffer],
      )
    } catch {
      pendingJobs.delete(jobId)
      syncRepWorkerStore()
      resolve(runSyncFallback())
    }
  })
}

/** 异步请求后台 Worker 构建 Cartoon / Putty 飘带网格（无 Worker 时自动回退主线程同步计算） */
export function requestCartoonGeometryAsync(
  repKey: string,
  structure: StructureData,
  atomMask: Uint8Array,
  colors: Float32Array,
  widthScale: number,
  quality: BuildOptions['quality'],
  extras: { putty?: boolean; puttyRange?: number } = {},
): Promise<CartoonWorkerOutcome> {
  const jobId = ++nextJobId
  activeJobByKey.set(repKey, jobId)
  const putty = extras.putty === true
  const puttyRange = extras.puttyRange

  const runSyncFallback = (): CartoonWorkerOutcome => {
    const t0 = performance.now()
    const meshes = extractCartoonMeshesSync(structure, atomMask, colors, widthScale, quality, putty, puttyRange)
    const ms = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10)
    cartoonJobsCompleted++
    return { meshes, ms, jobId, superseded: (activeJobByKey.get(repKey) ?? 0) !== jobId, backend: 'main-thread' }
  }

  const w = ensureRepWorker()
  if (!w) {
    return Promise.resolve(runSyncFallback())
  }

  const packedStruct = packCartoonStructure(structure)
  const maskCopy = atomMask.slice()
  const colorCopy = colors.slice()

  return new Promise<CartoonWorkerOutcome>((resolve) => {
    pendingJobs.set(jobId, {
      kind: 'cartoon',
      jobId,
      repKey,
      resolve,
      fallback: runSyncFallback,
    })
    syncRepWorkerStore()
    try {
      w.postMessage(
        {
          type: 'build-cartoon',
          jobId,
          repKey,
          structure: packedStruct,
          atomMask: maskCopy,
          colors: colorCopy,
          widthScale,
          quality,
          putty,
          puttyRange,
        },
        [
          packedStruct.atoms.positions.buffer,
          packedStruct.atoms.bfactors.buffer,
          maskCopy.buffer,
          colorCopy.buffer,
        ],
      )
    } catch {
      pendingJobs.delete(jobId)
      syncRepWorkerStore()
      resolve(runSyncFallback())
    }
  })
}

/**
 * v7.3-Phase2 零等待首帧预览：为大结构 Cartoon / Putty 构建极速 Cα/P 主链骨架线（单 DrawCall，<2ms），
 * 让用户立即可旋转/缩放并定位大分子结构，后台 Worker 构网完成后无缝热替换并释放。
 */
export function buildBackboneTracePreview(
  structure: StructureData,
  atomMask: Uint8Array,
  colors: Float32Array,
): RepBuild {
  const group = new THREE.Group()
  group.userData.isFirstFramePreview = true
  group.userData.previewKind = 'backbone-trace'
  const atoms = structure.atoms
  const pos = atoms.positions
  const segPos: number[] = []
  const segCol: number[] = []

  for (const chain of structure.chains) {
    if (chain.type !== 'protein' && chain.type !== 'nucleic') continue
    const guideName = chain.type === 'protein' ? 'CA' : 'P'
    const maxDist = chain.type === 'protein' ? 4.7 : 8.5
    let prevIdx = -1
    for (const ri of chain.residueIdx) {
      const r = structure.residues[ri]
      let curIdx = -1
      for (let i = r.start; i < r.end; i++) {
        if (atomMask[i] && atoms.names[i] === guideName) {
          curIdx = i
          break
        }
      }
      if (curIdx < 0) {
        prevIdx = -1
        continue
      }
      if (prevIdx >= 0) {
        const a3 = prevIdx * 3
        const b3 = curIdx * 3
        const d = Math.hypot(pos[a3] - pos[b3], pos[a3 + 1] - pos[b3 + 1], pos[a3 + 2] - pos[b3 + 2])
        if (d <= maxDist) {
          segPos.push(pos[a3], pos[a3 + 1], pos[a3 + 2], pos[b3], pos[b3 + 1], pos[b3 + 2])
          segCol.push(colors[a3], colors[a3 + 1], colors[a3 + 2], colors[b3], colors[b3 + 1], colors[b3 + 2])
        }
      }
      prevIdx = curIdx
    }
  }

  if (segPos.length === 0) {
    return { group, pickables: [], dispose: () => {} }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(segPos, 3))
  geo.setAttribute('color', new THREE.Float32BufferAttribute(segCol, 3))
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.88 })
  const lines = new THREE.LineSegments(geo, mat)
  group.add(lines)
  return {
    group,
    pickables: [],
    dispose: () => {
      geo.dispose()
      mat.dispose()
    },
  }
}

/**
 * v7.3-Phase2 零等待首帧预览：为分子表面（Surface）构建降采样包络预览（WebGL2 下使用单 DrawCall
 * Sphere Impostor，回退环境使用 Points），首帧即现体积与配色，后台高斯表面就绪后热替换并释放。
 */
export function buildSurfacePointPreview(
  structure: StructureData,
  atomIdx: number[],
  colors: Float32Array,
  opacity: number,
  isWebGL2: boolean,
  maxPoints = 6000,
): RepBuild {
  const group = new THREE.Group()
  group.userData.isFirstFramePreview = true
  group.userData.previewKind = isWebGL2 ? 'impostor-envelope' : 'point-envelope'
  const n = atomIdx.length
  if (n === 0) return { group, pickables: [], dispose: () => {} }
  const stride = Math.max(1, Math.ceil(n / Math.max(1, maxPoints)))
  const count = Math.ceil(n / stride)
  const pos = structure.atoms.positions
  const centers = new Float32Array(count * 3)
  const colArr = new Float32Array(count * 3)
  const radii = new Float32Array(count)
  let out = 0
  for (let k = 0; k < n; k += stride) {
    const i = atomIdx[k]
    const i3 = i * 3
    const o3 = out * 3
    centers[o3] = pos[i3]
    centers[o3 + 1] = pos[i3 + 1]
    centers[o3 + 2] = pos[i3 + 2]
    colArr[o3] = colors[i3]
    colArr[o3 + 1] = colors[i3 + 1]
    colArr[o3 + 2] = colors[i3 + 2]
    radii[out] = elementInfo(structure.atoms.elements[i]).vdw * 0.85
    out++
  }

  if (isWebGL2) {
    const mesh = createSphereImpostorMesh(centers, radii, colArr, { radiusScale: 1.0, specular: 0.1 })
    group.add(mesh)
    return {
      group,
      pickables: [],
      dispose: () => {
        mesh.geometry.dispose()
        ;(mesh.material as THREE.Material).dispose()
      },
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(centers, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(colArr, 3))
  const mat = new THREE.PointsMaterial({
    size: 2.8,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: Math.min(0.75, opacity),
  })
  const pts = new THREE.Points(geo, mat)
  group.add(pts)
  return {
    group,
    pickables: [],
    dispose: () => {
      geo.dispose()
      mat.dispose()
    },
  }
}

/** 主线程极速装配 Worker 回传的 Surface 缓冲为 RepBuild */
export function assembleSurfaceRepBuild(payload: SurfaceMeshPayload, opacity: number): RepBuild {
  const group = new THREE.Group()
  if (payload.vertexCount === 0) {
    return { group, pickables: [], dispose: () => {} }
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(payload.positions, 3))
  geo.setAttribute('normal', new THREE.BufferAttribute(payload.normals, 3))
  geo.setAttribute('color', new THREE.BufferAttribute(payload.colors, 3))
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.55,
    metalness: 0.0,
    envMapIntensity: 0.8,
    transparent: opacity < 0.999,
    opacity,
    depthWrite: opacity >= 0.999,
    side: THREE.DoubleSide,
  })
  const mesh = new THREE.Mesh(geo, material)
  mesh.scale.set(payload.scale[0], payload.scale[1], payload.scale[2])
  mesh.position.set(payload.offset[0], payload.offset[1], payload.offset[2])
  group.add(mesh)
  return {
    group,
    pickables: [{ mesh, kind: 'surface' }],
    dispose: () => {
      material.dispose()
      geo.dispose()
    },
  }
}

/** 主线程极速装配 Worker 回传的 Cartoon/Putty 缓冲为 RepBuild */
export function assembleCartoonRepBuild(meshes: CartoonMeshPayload[]): RepBuild {
  const group = new THREE.Group()
  const pickables: Pickable[] = []
  const disposables: (THREE.BufferGeometry | THREE.Material)[] = []
  for (const m of meshes) {
    if (m.positions.length === 0) continue
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(m.positions, 3))
    geo.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(m.colors, 3))
    geo.setAttribute('aResIndex', new THREE.BufferAttribute(m.aResIndex, 1))
    if (m.indices) {
      geo.setIndex(new THREE.BufferAttribute(m.indices, 1))
    }
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.5,
      metalness: 0.02,
      envMapIntensity: 0.7,
      side: THREE.DoubleSide,
    })
    const mesh = new THREE.Mesh(geo, mat)
    group.add(mesh)
    disposables.push(geo, mat)
    pickables.push({ mesh, kind: 'cartoon', resAttr: 'aResIndex' })
  }
  return {
    group,
    pickables,
    dispose: () => { for (const d of disposables) d.dispose() },
  }
}

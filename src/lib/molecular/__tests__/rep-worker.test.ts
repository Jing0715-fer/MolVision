// MolVision v7.3-Phase1 表示法几何异步 Worker 单元测试（Mock Worker 零拷贝 + 抢占取消 + 主线程回退）
import { describe, expect, test } from 'bun:test'
import type { StructureData } from '../parser'
import type { RepWorkerRequest, RepWorkerResponse } from '../rep-geometry.worker'
import {
  assembleCartoonRepBuild,
  assembleSurfaceRepBuild,
  buildBackboneTracePreview,
  buildSurfacePointPreview,
  cancelRepWorkerKey,
  cancelRepWorkerStructure,
  CARTOON_WORKER_ATOM_THRESHOLD,
  getRepWorkerStats,
  requestCartoonGeometryAsync,
  requestSurfaceGeometryAsync,
  setRepWorkerInstanceForTest,
  shouldUseCartoonWorker,
  shouldUseSurfaceWorker,
  SURFACE_WORKER_ATOM_THRESHOLD,
  useRepWorkerStore,
  type RepWorkerLike,
} from '../rep-worker'

function makeMiniHelixStructure(): StructureData {
  // 构造 6 个连续蛋白残基（每残基含 CA、C、O），足够触发 buildCartoon 样条构建与 buildSurface 网格
  const resCount = 6
  const atomsPerRes = 3
  const count = resCount * atomsPerRes
  const positions = new Float32Array(count * 3)
  const bfactors = new Float32Array(count)
  const names: string[] = []
  const elements: string[] = []
  const residues: StructureData['residues'] = []

  for (let r = 0; r < resCount; r++) {
    const start = r * atomsPerRes
    const x = r * 3.2
    const y = Math.sin(r * 1.1) * 1.2
    const z = Math.cos(r * 1.1) * 1.2
    // CA
    positions[start * 3] = x
    positions[start * 3 + 1] = y
    positions[start * 3 + 2] = z
    bfactors[start] = 20 + r * 5
    names.push('CA')
    elements.push('C')
    // C
    positions[(start + 1) * 3] = x + 1.2
    positions[(start + 1) * 3 + 1] = y + 0.4
    positions[(start + 1) * 3 + 2] = z
    bfactors[start + 1] = 22 + r * 5
    names.push('C')
    elements.push('C')
    // O
    positions[(start + 2) * 3] = x + 1.2
    positions[(start + 2) * 3 + 1] = y + 1.5
    positions[(start + 2) * 3 + 2] = z
    bfactors[start + 2] = 25 + r * 5
    names.push('O')
    elements.push('O')

    residues.push({
      chainId: 'A',
      resSeq: r + 1,
      iCode: '',
      resName: 'ALA',
      start,
      end: start + atomsPerRes,
      ss: 'H',
      polymer: true,
      water: false,
      hetero: false,
    })
  }

  return {
    name: 'mini-helix',
    atoms: {
      count,
      positions,
      names,
      elements,
      bfactors,
    },
    residues,
    chains: [{ id: 'A', type: 'protein', residueIdx: [0, 1, 2, 3, 4, 5] }],
    bonds: { count: 0, a: new Int32Array(0), b: new Int32Array(0) },
  } as unknown as StructureData
}

describe('MolVision v7.3-Phase1 rep-worker (surface & cartoon background geometry)', () => {
  test('worker thresholds activate cleanly for large surface and cartoon builds', () => {
    expect(shouldUseSurfaceWorker(SURFACE_WORKER_ATOM_THRESHOLD - 1)).toBe(false)
    expect(shouldUseSurfaceWorker(SURFACE_WORKER_ATOM_THRESHOLD)).toBe(true)
    expect(shouldUseCartoonWorker(CARTOON_WORKER_ATOM_THRESHOLD - 1)).toBe(false)
    expect(shouldUseCartoonWorker(CARTOON_WORKER_ATOM_THRESHOLD)).toBe(true)
  })

  test('main-thread fallback builds valid Surface & Cartoon RepBuild in Node/SSR without Worker', async () => {
    setRepWorkerInstanceForTest(null)
    const struct = makeMiniHelixStructure()
    const atomIdx = Array.from({ length: struct.atoms.count }, (_, i) => i)
    const mask = new Uint8Array(struct.atoms.count).fill(1)
    const colors = new Float32Array(struct.atoms.count * 3).fill(0.6)

    const surfOut = await requestSurfaceGeometryAsync('s1:surf', struct, atomIdx, colors, 1.4, { resolution: 24 })
    expect(surfOut.backend).toBe('main-thread')
    expect(surfOut.superseded).toBe(false)
    expect(surfOut.payload.vertexCount).toBeGreaterThan(0)
    const surfBuild = assembleSurfaceRepBuild(surfOut.payload, 0.85)
    expect(surfBuild.pickables.length).toBe(1)
    expect(surfBuild.pickables[0].kind).toBe('surface')
    surfBuild.dispose()

    const cartOut = await requestCartoonGeometryAsync('s1:cart', struct, mask, colors, 1.0, 'medium')
    expect(cartOut.backend).toBe('main-thread')
    expect(cartOut.superseded).toBe(false)
    expect(cartOut.meshes.length).toBeGreaterThan(0)
    const cartBuild = assembleCartoonRepBuild(cartOut.meshes)
    expect(cartBuild.pickables.length).toBeGreaterThan(0)
    expect(cartBuild.pickables[0].kind).toBe('cartoon')
    cartBuild.dispose()
  })

  test('Mock Worker uses Transferable copies without detaching StructureData and supports per-key & structure cancellation', async () => {
    const struct = makeMiniHelixStructure()
    const atomIdx = Array.from({ length: struct.atoms.count }, (_, i) => i)
    const mask = new Uint8Array(struct.atoms.count).fill(1)
    const colors = new Float32Array(struct.atoms.count * 3).fill(0.5)
    const received: Array<{ msg: RepWorkerRequest; transfer?: Transferable[] }> = []

    const mockWorker: RepWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: () => {},
      postMessage(msg, transfer?: Transferable[]) {
        received.push({ msg, transfer })
        const emit = (payload: RepWorkerResponse) => {
          mockWorker.onmessage?.({ data: payload } as MessageEvent<RepWorkerResponse>)
        }
        if (msg.type === 'build-surface') {
          queueMicrotask(() => {
            emit({
              type: 'surface-result',
              jobId: msg.jobId,
              repKey: msg.repKey,
              ms: 4.2,
              payload: {
                positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                colors: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
                vertexCount: 3,
                scale: [2, 2, 2],
                offset: [1, 1, 1],
                resolution: 64,
              },
            })
          })
        } else if (msg.type === 'build-cartoon') {
          queueMicrotask(() => {
            emit({
              type: 'cartoon-result',
              jobId: msg.jobId,
              repKey: msg.repKey,
              ms: 3.1,
              meshes: [
                {
                  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                  colors: new Float32Array([0.2, 0.6, 0.9, 0.2, 0.6, 0.9, 0.2, 0.6, 0.9]),
                  aResIndex: new Float32Array([0, 0, 1]),
                  indices: new Uint16Array([0, 1, 2]),
                },
              ],
            })
          })
        }
      },
    }

    setRepWorkerInstanceForTest(mockWorker)
    try {
      const surfOutcome = await requestSurfaceGeometryAsync('s1:surf1', struct, atomIdx, colors, 1.4)
      expect(surfOutcome.backend).toBe('worker')
      expect(surfOutcome.superseded).toBe(false)
      expect(surfOutcome.payload.vertexCount).toBe(3)

      const cartOutcome = await requestCartoonGeometryAsync('s1:cart1', struct, mask, colors, 1.0, 'high', { putty: true })
      expect(cartOutcome.backend).toBe('worker')
      expect(cartOutcome.superseded).toBe(false)
      expect(cartOutcome.meshes.length).toBe(1)

      // 确认主线程原始数组未被 detach
      expect(struct.atoms.positions.byteLength).toBe(struct.atoms.count * 3 * 4)
      expect(struct.atoms.bfactors.byteLength).toBe(struct.atoms.count * 4)
      expect(mask.byteLength).toBe(struct.atoms.count)
      expect(colors.byteLength).toBe(struct.atoms.count * 3 * 4)

      // 确认发送了 Transferable 缓冲且均为独立副本
      const cartMsg = received.find((r) => r.msg.type === 'build-cartoon')
      expect(cartMsg?.transfer?.length).toBe(4)
      expect(cartMsg?.transfer?.includes(struct.atoms.positions.buffer)).toBe(false)

      // 并发提交同一 repKey 时，取消前序任务
      const pStale = requestSurfaceGeometryAsync('s2:surf', struct, atomIdx, colors, 1.4)
      cancelRepWorkerKey('s2:surf')
      const staleRes = await pStale
      expect(staleRes.superseded).toBe(true)

      // 按结构前缀取消
      const pStruct = requestCartoonGeometryAsync('s3:cart', struct, mask, colors, 1.0, 'medium')
      cancelRepWorkerStructure('s3')
      const structRes = await pStruct
      expect(structRes.superseded).toBe(true)

      const stats = getRepWorkerStats()
      expect(stats.backend).toBe('worker')
      expect(stats.surfaceJobsCompleted).toBe(1)
      expect(stats.cartoonJobsCompleted).toBe(1)
      expect(stats.pendingJobs).toBe(0)
      expect(useRepWorkerStore.getState().pendingCount).toBe(0)
    } finally {
      setRepWorkerInstanceForTest(null)
    }
  })

  test('v7.3-Phase2 first-frame previews (backbone trace & strided surface envelope) build and dispose cleanly', () => {
    const struct = makeMiniHelixStructure()
    const atomIdx = Array.from({ length: struct.atoms.count }, (_, i) => i)
    const mask = new Uint8Array(struct.atoms.count).fill(1)
    const colors = new Float32Array(struct.atoms.count * 3).fill(0.7)

    const trace = buildBackboneTracePreview(struct, mask, colors)
    expect(trace.group.userData.isFirstFramePreview).toBe(true)
    expect(trace.group.userData.previewKind).toBe('backbone-trace')
    expect(trace.group.children.length).toBe(1)
    trace.dispose()

    const surfPts = buildSurfacePointPreview(struct, atomIdx, colors, 0.8, false, 6)
    expect(surfPts.group.userData.isFirstFramePreview).toBe(true)
    expect(surfPts.group.userData.previewKind).toBe('point-envelope')
    expect(surfPts.group.children.length).toBe(1)
    surfPts.dispose()

    const surfImp = buildSurfacePointPreview(struct, atomIdx, colors, 0.8, true, 6)
    expect(surfImp.group.userData.isFirstFramePreview).toBe(true)
    expect(surfImp.group.userData.previewKind).toBe('impostor-envelope')
    expect(surfImp.group.children.length).toBe(1)
    surfImp.dispose()
  })
})

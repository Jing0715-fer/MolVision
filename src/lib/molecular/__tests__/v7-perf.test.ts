// MolVision v7.0-C WebGL2 Instanced Sphere Impostor 与渐进式异步 Marching Cubes 单元测试
import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import {
  createCylinderImpostorMesh,
  createSphereImpostorMesh,
  CYLINDER_IMPOSTOR_FRAGMENT_SHADER,
  estimateCylinderImpostorTriangleSavings,
  estimateImpostorTriangleSavings,
  IMPOSTOR_AUTO_ATOM_THRESHOLD,
  IMPOSTOR_AUTO_BOND_THRESHOLD,
  IMPOSTOR_FRAGMENT_SHADER,
  pickCylinderImpostorRay,
  pickSphereImpostorRay,
  shouldUseCylinderImpostor,
  shouldUseSphereImpostor,
  useImpostorStore,
} from '../impostor-shader'
import {
  benchmarkSyntheticMarchingCubes,
  cancelPendingMcJobs,
  clearMcWorkerVolume,
  getMcWorkerStats,
  runProgressiveMarchingCubes,
  runProgressiveMarchingCubesBatch,
  setMcWorkerInstanceForTest,
  type AsyncMcResult,
  type McWorkerLike,
} from '../mc-worker'
import type { McWorkerRequest, McWorkerResponse } from '../mc-isosurface.worker'
import { collectVisiblePickables, pickAtomAtNdc } from '../engine-picking'
import { buildBenchmarkMarkdown, evaluateBenchmarkGate, summarizeFrameSamples, type PerfBenchmarkReport } from '../perf-benchmark'

describe('v7.0-C WebGL2 Instanced Sphere Impostor', () => {
  test('shouldUseSphereImpostor respects auto threshold (25k) and explicit on/off modes', () => {
    expect(shouldUseSphereImpostor(10_000, 'auto')).toBe(false)
    expect(shouldUseSphereImpostor(IMPOSTOR_AUTO_ATOM_THRESHOLD, 'auto')).toBe(true)
    expect(shouldUseSphereImpostor(100, 'on')).toBe(true)
    expect(shouldUseSphereImpostor(100_000, 'off')).toBe(false)
  })

  test('estimateImpostorTriangleSavings demonstrates >98% triangle reduction on 100k-atom complex', () => {
    const est = estimateImpostorTriangleSavings(100_000)
    expect(est.impostorTriangles).toBe(200_000)
    expect(est.meshTriangles).toBeGreaterThan(35_000_000)
    expect(est.reductionPct).toBeGreaterThan(98.5)
    expect(est.estimatedVramSavedMB).toBeGreaterThan(500)
  })

  test('createSphereImpostorMesh builds valid GLSL3 InstancedBufferGeometry with gl_FragDepth & clip uniforms', () => {
    const centers = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0])
    const radii = new Float32Array([1.7, 1.5, 1.4])
    const colors = new Float32Array([0.5, 0.5, 0.5, 0.2, 0.4, 0.9, 0.9, 0.2, 0.2])
    const mesh = createSphereImpostorMesh(centers, radii, colors)

    expect(mesh.name).toBe('MolVisionSphereImpostor')
    expect((mesh.geometry as { instanceCount?: number }).instanceCount).toBe(3)
    expect(mesh.geometry.getAttribute('aCenter')).toBeTruthy()
    expect(mesh.geometry.getAttribute('aRadius')).toBeTruthy()
    expect(mesh.geometry.getAttribute('aColor')).toBeTruthy()
    expect(IMPOSTOR_FRAGMENT_SHADER).toContain('gl_FragDepth')
    expect(IMPOSTOR_FRAGMENT_SHADER).toContain('uClipPlaneView')

    mesh.geometry.dispose()
    ;(mesh.material as { dispose: () => void }).dispose()
  })

  test('pickSphereImpostorRay returns nearest intersected atom and ignores misses', () => {
    const centers = new Float32Array([0, 0, -10, 0, 0, -5, 5, 5, -5])
    const radii = new Float32Array([1.5, 1.5, 1.5])
    const atomMap = new Int32Array([101, 202, 303])
    const hit = pickSphereImpostorRay(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1), centers, radii, atomMap)
    expect(hit).not.toBeNull()
    expect(hit!.atomIdx).toBe(202)
    expect(hit!.distance).toBeCloseTo(3.5, 4)

    const miss = pickSphereImpostorRay(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1, 0), centers, radii, atomMap)
    expect(miss).toBeNull()
  })

  test('useImpostorStore tracks mode and live active runtime atom count', () => {
    const st = useImpostorStore.getState()
    st.setMode('on')
    st.setRuntime(true, 42_000)
    expect(useImpostorStore.getState().mode).toBe('on')
    expect(useImpostorStore.getState().active).toBe(true)
    expect(useImpostorStore.getState().activeAtoms).toBe(42_000)
    st.setRuntime(false, 0)
    st.setMode('auto')
  })

  test('engine-picking pickAtomAtNdc resolves nearer Sphere Impostor hit and filters hidden reps', () => {
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    cam.position.set(0, 0, 10)
    cam.lookAt(0, 0, 0)
    cam.updateMatrixWorld()

    const impObj = new THREE.Object3D()
    impObj.updateMatrixWorld()
    impObj.userData.impostorPick = {
      centers: new Float32Array([0, 0, 2]),
      radii: new Float32Array([1.5]),
      atomMap: new Int32Array([4]),
    }
    const hiddenObj = new THREE.Object3D()
    const views = new Map([
      [
        's1',
        {
          group: { visible: true },
          reps: new Map([
            ['r1', { build: { group: { visible: true }, pickables: [{ kind: 'spheres' as const, mesh: impObj }] } }],
            ['r2', { build: { group: { visible: false }, pickables: [{ kind: 'spheres' as const, mesh: hiddenObj }] } }],
          ]),
        },
      ],
    ])
    const pickables = collectVisiblePickables(views as unknown as Parameters<typeof collectVisiblePickables>[0])
    expect(pickables.length).toBe(1)

    const fakeStruct = { atomResidue: new Int32Array([0, 0, 1, 1, 2]) }
    const hit = pickAtomAtNdc(
      pickables,
      new THREE.Raycaster(),
      cam,
      new THREE.Vector2(0, 0),
      () => fakeStruct as unknown as ReturnType<Parameters<typeof pickAtomAtNdc>[4]>,
    )
    expect(hit).toEqual({ structureId: 's1', atomIdx: 4, residueIdx: 2 })
  })

  test('shouldUseCylinderImpostor & estimateCylinderImpostorTriangleSavings achieve 95%+ reduction on 100k bonds', () => {
    expect(shouldUseCylinderImpostor(5_000, 'auto')).toBe(false)
    expect(shouldUseCylinderImpostor(IMPOSTOR_AUTO_BOND_THRESHOLD, 'auto')).toBe(true)
    expect(shouldUseCylinderImpostor(50, 'on')).toBe(true)
    expect(shouldUseCylinderImpostor(100_000, 'off')).toBe(false)

    const est = estimateCylinderImpostorTriangleSavings(100_000, 10)
    expect(est.meshTriangles).toBe(4_000_000)
    expect(est.impostorTriangles).toBe(200_000)
    expect(est.reductionPct).toBe(95)
    expect(est.estimatedVramSavedMB).toBeGreaterThan(9)
  })

  test('createCylinderImpostorMesh builds GLSL3 InstancedBufferGeometry with half-bond colors & gl_FragDepth', () => {
    const posA = new Float32Array([0, 0, 0, 2, 0, 0])
    const posB = new Float32Array([0, 2, 0, 2, 2, 0])
    const radii = new Float32Array([0.16, 0.16])
    const colorA = new Float32Array([0.5, 0.5, 0.5, 0.1, 0.2, 0.9])
    const colorB = new Float32Array([0.9, 0.1, 0.1, 0.1, 0.8, 0.2])
    const mesh = createCylinderImpostorMesh(posA, posB, radii, colorA, colorB)

    expect(mesh.name).toBe('MolVisionCylinderImpostor')
    expect((mesh.geometry as { instanceCount?: number }).instanceCount).toBe(2)
    expect(mesh.geometry.getAttribute('aPosA')).toBeTruthy()
    expect(mesh.geometry.getAttribute('aPosB')).toBeTruthy()
    expect(mesh.geometry.getAttribute('aColorA')).toBeTruthy()
    expect(mesh.geometry.getAttribute('aColorB')).toBeTruthy()
    expect(CYLINDER_IMPOSTOR_FRAGMENT_SHADER).toContain('gl_FragDepth')
    expect(CYLINDER_IMPOSTOR_FRAGMENT_SHADER).toContain('uClipPlaneView')

    mesh.geometry.dispose()
    ;(mesh.material as { dispose: () => void }).dispose()
  })

  test('pickCylinderImpostorRay splits half-bond picking between atomA and atomB and integrates with engine-picking', () => {
    const posA = new Float32Array([0, -2, 0])
    const posB = new Float32Array([0, 2, 0])
    const radii = new Float32Array([0.25])
    const atomMapA = new Int32Array([10])
    const atomMapB = new Int32Array([20])

    // 命中下半段（y = -1）应返回 atomMapA[0] = 10
    const hitA = pickCylinderImpostorRay(new THREE.Vector3(0, -1, 5), new THREE.Vector3(0, 0, -1), posA, posB, radii, atomMapA, atomMapB)
    expect(hitA).not.toBeNull()
    expect(hitA!.atomIdx).toBe(10)
    expect(hitA!.distance).toBeCloseTo(4.75, 4)

    // 命中上半段（y = +1）应返回 atomMapB[0] = 20
    const hitB = pickCylinderImpostorRay(new THREE.Vector3(0, 1, 5), new THREE.Vector3(0, 0, -1), posA, posB, radii, atomMapA, atomMapB)
    expect(hitB).not.toBeNull()
    expect(hitB!.atomIdx).toBe(20)

    // 射线偏离圆柱应返回 null
    const miss = pickCylinderImpostorRay(new THREE.Vector3(2, 0, 5), new THREE.Vector3(0, 0, -1), posA, posB, radii, atomMapA, atomMapB)
    expect(miss).toBeNull()

    // 通过 engine-picking pickAtomAtNdc 端到端拾取
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 100)
    cam.position.set(0, 1, 10)
    cam.lookAt(0, 1, 0)
    cam.updateMatrixWorld()

    const cylObj = new THREE.Object3D()
    cylObj.updateMatrixWorld()
    cylObj.userData.cylinderImpostorPick = { posA, posB, radii, atomMapA, atomMapB }
    const views = new Map([
      ['s1', { group: { visible: true }, reps: new Map([['r1', { build: { group: { visible: true }, pickables: [{ kind: 'cylinders' as const, mesh: cylObj }] } }]]) }],
    ])
    const pickables = collectVisiblePickables(views as unknown as Parameters<typeof collectVisiblePickables>[0])
    const atomResidue = new Int32Array(25)
    atomResidue[20] = 7
    const ndcHit = pickAtomAtNdc(
      pickables,
      new THREE.Raycaster(),
      cam,
      new THREE.Vector2(0, 0),
      () => ({ atomResidue } as unknown as ReturnType<Parameters<typeof pickAtomAtNdc>[4]>),
    )
    expect(ndcHit).toEqual({ structureId: 's1', atomIdx: 20, residueIdx: 7 })
  })
})

describe('v7.0-C Progressive Async Marching Cubes', () => {
  function makeGaussianVolume(n: number): Float32Array {
    const data = new Float32Array(n * n * n)
    const half = (n - 1) / 2
    const invR2 = 1 / ((n * 0.25) ** 2)
    let idx = 0
    for (let k = 0; k < n; k++) {
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const dx = i - half
          const dy = j - half
          const dz = k - half
          data[idx++] = Math.exp(-(dx * dx + dy * dy + dz * dz) * invR2)
        }
      }
    }
    return data
  }

  test('runs two-pass progressive extraction (onCoarse -> fine) and supports stale job cancellation', async () => {
    const n = 20
    const vol = makeGaussianVolume(n)
    const coarseSeen: AsyncMcResult[] = []

    const fine = await runProgressiveMarchingCubes(
      { data: vol, nx: n, ny: n, nz: n, iso: 0.5, forceProgressive: true, yieldDelayMs: 5 },
      { onCoarse: (c) => coarseSeen.push(c) },
    )
    expect(coarseSeen.length).toBe(1)
    expect(coarseSeen[0].pass).toBe('coarse')
    expect(fine.pass).toBe('fine')
    expect(fine.superseded).toBe(false)
    expect(fine.count).toBeGreaterThan(0)

    const pending = runProgressiveMarchingCubes({
      data: vol,
      nx: n,
      ny: n,
      nz: n,
      iso: 0.5,
      forceProgressive: true,
      yieldDelayMs: 25,
    })
    cancelPendingMcJobs()
    const cancelled = await pending
    expect(cancelled.superseded).toBe(true)
  })

  test('runProgressiveMarchingCubesBatch runs dual-contour/difference maps under one shared jobId', async () => {
    const n = 18
    const vol = makeGaussianVolume(n)
    const coarseBatches: AsyncMcResult[][] = []
    const fineBatches: AsyncMcResult[][] = []

    const res = await runProgressiveMarchingCubesBatch(
      [
        { data: vol, nx: n, ny: n, nz: n, iso: 0.65, forceProgressive: true, yieldDelayMs: 5 },
        { data: vol, nx: n, ny: n, nz: n, iso: 0.35, forceProgressive: true, yieldDelayMs: 5 },
      ],
      {
        onCoarse: (list) => coarseBatches.push(list),
        onFine: (list) => fineBatches.push(list),
      },
    )
    expect(res.superseded).toBe(false)
    expect(coarseBatches.length).toBe(1)
    expect(coarseBatches[0].length).toBe(2)
    expect(fineBatches.length).toBe(1)
    expect(fineBatches[0].length).toBe(2)
    expect(fineBatches[0][0].jobId).toBe(fineBatches[0][1].jobId)
    expect(fineBatches[0][0].count).toBeGreaterThan(0)
    expect(fineBatches[0][1].count).toBeGreaterThan(0)
  })

  test('true Web Worker backend caches resident volume once with Transferable copy without detaching main-thread grid', async () => {
    const n = 12
    const vol = makeGaussianVolume(n)
    const received: Array<{ msg: McWorkerRequest; transfer?: Transferable[] }> = []
    let residentLen = 0

    const mockWorker: McWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: () => {},
      postMessage(msg, transfer?: Transferable[]) {
        received.push({ msg, transfer })
        if (msg.type === 'set-volume') {
          residentLen = msg.data.length
        } else if (msg.type === 'clear-volume') {
          residentLen = 0
        } else if (msg.type === 'extract') {
          const emit = (payload: McWorkerResponse) => {
            mockWorker.onmessage?.({ data: payload } as MessageEvent<McWorkerResponse>)
          }
          queueMicrotask(() => {
            emit({
              type: 'pass',
              jobId: msg.jobId,
              pass: 'coarse',
              results: msg.items.map(() => ({
                positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                count: 1,
                truncated: false,
                lodStride: 2,
                ms: 1.2,
              })),
            })
            emit({
              type: 'pass',
              jobId: msg.jobId,
              pass: 'fine',
              results: msg.items.map(() => ({
                positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1]),
                normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
                count: 2,
                truncated: false,
                lodStride: 1,
                ms: 2.5,
              })),
            })
          })
        }
      },
    }

    setMcWorkerInstanceForTest(mockWorker)
    try {
      const coarseSeen: AsyncMcResult[] = []
      const fine1 = await runProgressiveMarchingCubes(
        { data: vol, nx: n, ny: n, nz: n, iso: 0.5, volumeKey: 'emd_test|12x12x12', forceProgressive: true },
        { onCoarse: (c) => coarseSeen.push(c) },
      )
      expect(coarseSeen.length).toBe(1)
      expect(coarseSeen[0].lodStride).toBe(2)
      expect(fine1.pass).toBe('fine')
      expect(fine1.count).toBe(2)
      expect(residentLen).toBe(n * n * n)
      expect(vol.byteLength).toBe(n * n * n * 4)

      const setVolCalls = received.filter((r) => r.msg.type === 'set-volume')
      expect(setVolCalls.length).toBe(1)
      expect(setVolCalls[0].transfer?.length).toBe(1)
      expect(setVolCalls[0].transfer?.[0]).not.toBe(vol.buffer)

      const fine2 = await runProgressiveMarchingCubes({
        data: vol,
        nx: n,
        ny: n,
        nz: n,
        iso: 0.35,
        volumeKey: 'emd_test|12x12x12',
        forceProgressive: true,
      })
      expect(fine2.pass).toBe('fine')
      expect(received.filter((r) => r.msg.type === 'set-volume').length).toBe(1)

      const stats = getMcWorkerStats()
      expect(stats.backend).toBe('worker')
      expect(stats.residentVolumeKey).toBe('emd_test|12x12x12')
      expect(stats.residentVoxels).toBe(n * n * n)
      expect(stats.volumeUploads).toBe(1)
      expect(stats.jobsCompleted).toBe(2)

      clearMcWorkerVolume()
      expect(received.some((r) => r.msg.type === 'clear-volume')).toBe(true)
      expect(getMcWorkerStats().residentVolumeKey).toBeNull()
    } finally {
      setMcWorkerInstanceForTest(null)
    }
  })

  test('benchmarkSyntheticMarchingCubes & buildBenchmarkMarkdown report v7.0-C acceleration metrics', () => {
    const isoBench = benchmarkSyntheticMarchingCubes(32, 0.45)
    expect(isoBench.gridDim).toBe(32)
    expect(isoBench.fineTriangles).toBeGreaterThan(isoBench.coarseTriangles)
    expect(isoBench.coarseTriangles).toBeGreaterThan(0)

    const lodOn = summarizeFrameSamples(
      [18, 18, 20, 20],
      { drawCalls: 8, triangles: 200_000, geometries: 12, textures: 2, pressure: 'ok' },
      true,
      1000,
    )
    const report: PerfBenchmarkReport = {
      tier: '100k',
      targetAtoms: 100_000,
      actualAtoms: 100_000,
      chainCount: 100,
      generateMs: 42,
      mountMs: 110,
      lodOn,
      gate: evaluateBenchmarkGate('100k', lodOn),
      impostorEstimate: estimateImpostorTriangleSavings(100_000),
      isosurfaceBench: isoBench,
      timestamp: '2026-12-24T14:35:00.000Z',
    }
    const md = buildBenchmarkMarkdown(report)
    expect(md).toContain('WebGL2 Sphere Impostor')
    expect(md).toContain('Progressive Marching Cubes')
  })
})

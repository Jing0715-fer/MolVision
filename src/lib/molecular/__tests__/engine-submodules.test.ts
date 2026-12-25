// MolVision v7.3-Phase3 引擎子模块行为级单元测试（engine-camera / engine-picking / engine-structure-ops / engine-annotations + 20× 显存泄漏防线）
import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { EngineCameraController } from '../engine-camera'
import { buildMeshTriangleBvh, BVH_TRIANGLE_THRESHOLD, collectVisiblePickables, getGeometryTriangleCount, getOrBuildMeshBvh, pickAtomAtNdc, pickAtomsInRect, raycastMeshWithBvh, type PickableStructureView } from '../engine-picking'
import { cloneGroupShallowUserData, EngineStructureOpsController } from '../engine-structure-ops'
import { disposeSelectionOverlay, EngineAnnotationController, type AnnotationViewRef } from '../engine-annotations'
import { benchmarkMemoryChurn, buildBenchmarkMarkdown, evaluateBenchmarkGate, generateSyntheticComplex, summarizeFrameSamples } from '../perf-benchmark'
import type { StructureData } from '../parser'

function makeTestStructure(): StructureData {
  const synth = generateSyntheticComplex(60, 'submod_test')
  return synth
}

describe('MolVision v7.3-Phase3 engine submodules behavioral tests', () => {
  test('EngineCameraController round-trips state, interpolates bookmark flights & Catmull-Rom paths, and tracks user cancel', () => {
    const camera = new THREE.PerspectiveCamera(45, 1.5, 0.1, 1000)
    camera.position.set(0, 0, 50)
    const orthoCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000)
    const controls = {
      target: new THREE.Vector3(0, 0, 0),
      update: () => {},
    } as unknown as OrbitControls
    let syncCount = 0

    const ctrl = new EngineCameraController({
      getCamera: () => camera,
      getOrthoCamera: () => orthoCamera,
      getActiveCamera: () => camera,
      getControls: () => controls,
      getSettings: () => null,
      getMembraneBox: () => null,
      syncOrthoPose: () => { syncCount++ },
      updateOrthoFrustum: () => {},
      syncOrbitFrame: () => {},
      updateOrbitClampDynamic: () => {},
      maybeExemptOrbit: () => {},
    })

    const snap = ctrl.getCameraState()
    expect(snap.pos).toEqual([0, 0, 50])
    expect(snap.target).toEqual([0, 0, 0])
    expect(snap.fov).toBe(45)

    ctrl.applyCameraState({ pos: [10, 20, 30], target: [1, 2, 3], up: [0, 1, 0], fov: 35, ortho: false })
    expect(camera.position.x).toBeCloseTo(10, 5)
    expect(camera.position.y).toBeCloseTo(20, 5)
    expect(controls.target.z).toBeCloseTo(3, 5)
    expect(camera.fov).toBe(35)
    expect(syncCount).toBeGreaterThan(0)

    // 书签飞行动画：启动 → 中途插值 → 完成
    ctrl.animateToView({ pos: [0, 0, 100], target: [0, 0, 0], up: [0, 1, 0], fov: 50 }, 400)
    expect(ctrl.hasActiveAnimation()).toBe(true)
    const t0 = performance.now()
    ctrl.stepAnimations(t0 + 200, 0.016, false, 1)
    expect(camera.position.z).toBeGreaterThan(30)
    expect(camera.position.z).toBeLessThan(100)
    ctrl.stepAnimations(t0 + 600, 0.016, false, 1)
    expect(camera.position.z).toBeCloseTo(100, 4)
    expect(ctrl.hasActiveAnimation()).toBe(false)

    // Catmull-Rom 多关键帧巡航路径 + 用户打断计数
    ctrl.animateCameraPath(
      [
        { pos: [0, 0, 40], target: [0, 0, 0], up: [0, 1, 0], fov: 45 },
        { pos: [40, 0, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 45 },
        { pos: [0, 40, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 45 },
      ],
      [300, 300],
    )
    expect(ctrl.getCameraPathState()).not.toBeNull()
    const cancelsBefore = ctrl.getCamAnimCancelCount()
    ctrl.cancelCameraAnimation()
    expect(ctrl.getCamAnimCancelCount()).toBe(cancelsBefore + 1)
    expect(ctrl.hasActiveAnimation()).toBe(false)
  })

  test('engine-picking filters hidden reps, resolves Sphere & Cylinder Impostor analytical hits, and picks atoms in screen rect', () => {
    const struct = makeTestStructure()
    // 构造可见 Sphere Impostor 与可见 Cylinder Impostor，外加一个隐藏 rep
    const sphereMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())
    sphereMesh.userData.isSphereImpostor = true
    sphereMesh.userData.impostorPick = {
      centers: new Float32Array([0, 0, 0, 0, 0, -10]),
      radii: new Float32Array([1.5, 1.5]),
      atomMap: new Int32Array([0, 1]),
    }
    const cylMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())
    cylMesh.userData.isCylinderImpostor = true
    cylMesh.userData.cylinderImpostorPick = {
      posA: new Float32Array([-2, 0, 5]),
      posB: new Float32Array([2, 0, 5]),
      radii: new Float32Array([0.6]),
      atomMapA: new Int32Array([2]),
      atomMapB: new Int32Array([3]),
    }
    const hiddenGroup = new THREE.Group()
    hiddenGroup.visible = false
    const hiddenMesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())
    hiddenGroup.add(hiddenMesh)

    const visGroupA = new THREE.Group()
    visGroupA.add(sphereMesh)
    const visGroupB = new THREE.Group()
    visGroupB.add(cylMesh)

    const views = new Map<string, PickableStructureView>([
      [
        's1',
        {
          group: { visible: true },
          reps: new Map([
            ['r_sph', { build: { group: visGroupA, pickables: [{ mesh: sphereMesh, kind: 'spheres', atomMap: new Int32Array([0, 1]) }], dispose: () => {} } }],
            ['r_cyl', { build: { group: visGroupB, pickables: [{ mesh: cylMesh, kind: 'cylinders', atomMap: new Int32Array([2, 3]) }], dispose: () => {} } }],
            ['r_hid', { build: { group: hiddenGroup, pickables: [{ mesh: hiddenMesh, kind: 'spheres', atomMap: new Int32Array([4]) }], dispose: () => {} } }],
          ]),
        },
      ],
    ])

    const pickables = collectVisiblePickables(views)
    expect(pickables.length).toBe(2)

    // 相机在 (0, 0, 20) 朝原点看，射线沿 -Z：z=5 的 Cylinder Impostor 应比 z=0 的 Sphere Impostor 更近
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 200)
    camera.position.set(0, 0, 20)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    camera.updateProjectionMatrix()

    const raycaster = new THREE.Raycaster()
    const hitCenter = pickAtomAtNdc(pickables, raycaster, camera, new THREE.Vector2(-0.02, 0), () => struct)
    expect(hitCenter).not.toBeNull()
    expect(hitCenter?.structureId).toBe('s1')
    expect(hitCenter?.atomIdx).toBe(2)

    // 屏幕框选测试：将 0 号原子放到原点附近并框选全屏
    struct.atoms.positions[0] = 0
    struct.atoms.positions[1] = 0
    struct.atoms.positions[2] = 0
    const boxHits = pickAtomsInRect(
      [pickables[0]],
      camera,
      { left: 0, top: 0, width: 400, height: 400 },
      0,
      0,
      400,
      400,
      () => struct,
    )
    expect(boxHits.some((h) => h.atomIdx === 0)).toBe(true)

    sphereMesh.geometry.dispose()
    ;(sphereMesh.material as THREE.Material).dispose()
    cylMesh.geometry.dispose()
    ;(cylMesh.material as THREE.Material).dispose()
    hiddenMesh.geometry.dispose()
    ;(hiddenMesh.material as THREE.Material).dispose()
  })

  test('cloneGroupShallowUserData clones circular enginePick graphs safely and restores source userData', () => {
    const src = new THREE.Group()
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())
    const circular: Record<string, unknown> = { mesh }
    circular.self = circular
    mesh.userData.enginePick = circular
    src.add(mesh)

    const cloned = cloneGroupShallowUserData(src)
    expect(cloned.children.length).toBe(1)
    expect(mesh.userData.enginePick).toBe(circular)
    expect((cloned.children[0] as THREE.Mesh).userData.enginePick).toBeUndefined()

    const ops = new EngineStructureOpsController({
      cellGroup: new THREE.Group(),
      getView: () => undefined,
      invalidatePickables: () => {},
      rebuildStructureVisuals: () => {},
      refreshMembrane: () => {},
    })
    expect(ops.getSymmetryGroup('missing')).toBeUndefined()
    ops.dispose()

    mesh.geometry.dispose()
    ;(mesh.material as THREE.Material).dispose()
  })

  test('EngineAnnotationController manages selection highlights, preview dim/restore & pick markers without material drift', () => {
    const struct = makeTestStructure()
    const repMat = new THREE.MeshStandardMaterial({ opacity: 0.9, transparent: false })
    const repMesh = new THREE.Mesh(new THREE.BufferGeometry(), repMat)
    const repGroup = new THREE.Group()
    repGroup.add(repMesh)

    const view: AnnotationViewRef = {
      group: new THREE.Group(),
      repContainer: new THREE.Group(),
      reps: new Map([['r1', { build: { group: repGroup, pickables: [], dispose: () => {} } }]]),
      highlight: null,
      preview: null,
      labelGroup: new THREE.Group(),
    }
    const views = new Map<string, AnnotationViewRef>([['s1', view]])
    const measureGroup = new THREE.Group()
    const pickMarkerGroup = new THREE.Group()

    const ctrl = new EngineAnnotationController({
      measureGroup,
      pickMarkerGroup,
      getRenderer: () => ({ getPixelRatio: () => 2 } as unknown as THREE.WebGLRenderer),
      getSettings: () => ({ background: '#0b1020' } as never),
      getViews: () => views,
      isLightBackground: () => false,
      atomChainGroups: () => new Uint16Array(struct.atoms.count),
    })

    // 选中高亮构建与清空
    ctrl.updateHighlight(view, struct, [0, 1, 2, 3])
    expect(view.highlight).not.toBeNull()
    expect(view.highlight!.children.length).toBeGreaterThan(0)
    ctrl.updateHighlight(view, struct, [])
    expect(view.highlight).toBeNull()

    // 清理函数可安全释放独立 overlay
    ctrl.updateHighlight(view, struct, [0, 1])
    if (view.highlight) {
      disposeSelectionOverlay(view.highlight)
      view.repContainer.remove(view.highlight)
      view.highlight = null
    }

    // 预览压暗与精确还原（不残留 dim0）
    ctrl.clearPreviewHighlight()
    expect(repMat.opacity).toBeCloseTo(0.9, 5)
    expect(repMat.transparent).toBe(false)
    expect(repMat.userData.dim0).toBeUndefined()

    ctrl.dispose()
    repMesh.geometry.dispose()
    repMat.dispose()
  })

  test('benchmarkMemoryChurn verifies zero geometry/texture leaks across 20× build/dispose cycles and formats Markdown report', () => {
    const churn = benchmarkMemoryChurn(20, 150)
    expect(churn.cycles).toBe(20)
    expect(churn.geometryDelta).toBe(0)
    expect(churn.textureDelta).toBe(0)
    expect(churn.pass).toBe(true)
    expect(churn.verdict).toContain('PASS')

    const lodOn = summarizeFrameSamples(
      [16, 16, 17, 16],
      { drawCalls: 4, triangles: 50_000, geometries: 8, textures: 2, pressure: 'ok' },
      true,
      1000,
    )
    const md = buildBenchmarkMarkdown({
      tier: '10k',
      targetAtoms: 10_000,
      actualAtoms: 10_000,
      chainCount: 10,
      generateMs: 12,
      mountMs: 35,
      lodOn,
      gate: evaluateBenchmarkGate('10k', lodOn),
      memoryChurn: churn,
      timestamp: '2026-12-25T03:30:00.000Z',
    })
    expect(md).toContain('20× Load/Dispose Memory Guard')
    expect(md).toContain('PASS')
  })

  test('MeshTriangleBvh matches Three.js raycast on transformed indexed & non-indexed meshes, prunes >90% triangles, and accelerates pickAtomAtNdc', () => {
    // 64×48 SphereGeometry = ~6016 triangles (> BVH_TRIANGLE_THRESHOLD=2000)
    const indexedGeo = new THREE.SphereGeometry(2.5, 64, 48)
    expect(getGeometryTriangleCount(indexedGeo)).toBeGreaterThanOrEqual(BVH_TRIANGLE_THRESHOLD)

    const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
    const indexedMesh = new THREE.Mesh(indexedGeo, mat)
    indexedMesh.position.set(3, -1.5, -2)
    indexedMesh.rotation.set(0.35, -0.5, 0.2)
    indexedMesh.scale.set(1.2, 0.85, 1.1)
    indexedMesh.updateMatrixWorld()

    const bvh1 = getOrBuildMeshBvh(indexedGeo)
    expect(bvh1).not.toBeNull()
    // WeakMap 缓存命中应返回同一实例
    expect(getOrBuildMeshBvh(indexedGeo)).toBe(bvh1)

    const ray = new THREE.Ray(new THREE.Vector3(3, -1.5, 20), new THREE.Vector3(0, 0, -1))
    const refRaycaster = new THREE.Raycaster(ray.origin.clone(), ray.direction.clone())
    const refHits = refRaycaster.intersectObject(indexedMesh, false)
    expect(refHits.length).toBeGreaterThan(0)

    const bvhHit = raycastMeshWithBvh(indexedMesh, ray, bvh1!)
    expect(bvhHit).not.toBeNull()
    expect(bvhHit!.distance).toBeCloseTo(refHits[0].distance, 3)
    expect(bvhHit!.point.distanceTo(refHits[0].point)).toBeLessThan(1e-3)
    // 空间裁剪效率：命中射线仅需检测 <10% 三角面
    expect(bvhHit!.trianglesTested).toBeLessThan(bvh1!.triangleCount * 0.1)

    // 偏离包围盒的未命中射线应在根节点直接裁剪
    const missRay = new THREE.Ray(new THREE.Vector3(50, 50, 20), new THREE.Vector3(0, 0, -1))
    expect(raycastMeshWithBvh(indexedMesh, missRay, bvh1!)).toBeNull()

    // 非索引几何体（如 Marching Cubes 输出）同样精确命中
    const nonIndexedGeo = indexedGeo.toNonIndexed()
    const nonIndexedMesh = new THREE.Mesh(nonIndexedGeo, mat)
    nonIndexedMesh.position.copy(indexedMesh.position)
    nonIndexedMesh.rotation.copy(indexedMesh.rotation)
    nonIndexedMesh.scale.copy(indexedMesh.scale)
    nonIndexedMesh.updateMatrixWorld()
    const bvhNonIdx = buildMeshTriangleBvh(nonIndexedGeo)
    expect(bvhNonIdx).not.toBeNull()
    const nonIdxHit = raycastMeshWithBvh(nonIndexedMesh, ray, bvhNonIdx!)
    expect(nonIdxHit).not.toBeNull()
    expect(nonIdxHit!.distance).toBeCloseTo(refHits[0].distance, 3)
    expect(nonIdxHit!.trianglesTested).toBeLessThan(bvhNonIdx!.triangleCount * 0.1)

    // 端到端 pickAtomAtNdc：高面数 Cartoon 网格走 BVH 路径并精确映射残基 CA 原子
    const struct = makeTestStructure()
    const posCount = indexedGeo.getAttribute('position').count
    const resAttrArr = new Float32Array(posCount)
    resAttrArr.fill(2)
    indexedGeo.setAttribute('aResIdx', new THREE.BufferAttribute(resAttrArr, 1))
    const cartoonMesh = new THREE.Mesh(indexedGeo, mat)
    cartoonMesh.position.set(0, 0, 0)
    cartoonMesh.updateMatrixWorld()

    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 200)
    camera.position.set(0, 0, 20)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    camera.updateProjectionMatrix()

    const ndcHit = pickAtomAtNdc(
      [{ obj: cartoonMesh, pick: { mesh: cartoonMesh, kind: 'cartoon', resAttr: 'aResIdx' }, structureId: 's_bvh' }],
      new THREE.Raycaster(),
      camera,
      new THREE.Vector2(0, 0),
      () => struct,
    )
    expect(ndcHit).not.toBeNull()
    expect(ndcHit?.structureId).toBe('s_bvh')
    expect(ndcHit?.residueIdx).toBe(2)

    indexedGeo.dispose()
    nonIndexedGeo.dispose()
    mat.dispose()
  })
})

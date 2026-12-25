// MolVision 3D 射线拾取与框选子模块（从 engine.ts 抽离：统一收敛常规 Mesh/Line/Cartoon/Surface 拾取与 WebGL2 Sphere/Cylinder Impostor 解析射线拾取）
import * as THREE from 'three'
import { pickCylinderImpostorRay, pickSphereImpostorRay } from './impostor-shader'
import type { Pickable, RepBuild } from './representations'
import type { StructureData } from './parser'

export interface PickableEntry {
  obj: THREE.Object3D
  pick: Pickable
  structureId: string
}

export interface ImpostorPickPayload {
  centers: Float32Array
  radii: Float32Array
  atomMap: Int32Array
}

export interface CylinderImpostorPickPayload {
  posA: Float32Array
  posB: Float32Array
  radii: Float32Array
  atomMapA: Int32Array
  atomMapB: Int32Array
}

export interface AtomPickHit {
  structureId: string
  atomIdx: number
  residueIdx: number
}

export interface PickableStructureView {
  group: { visible: boolean }
  reps: Map<string, { build: RepBuild }>
}

/** 收集当前所有可见结构、可见表征下的可拾取对象列表（rep 级可见性参与过滤） */
export function collectVisiblePickables(
  views: Iterable<[string, PickableStructureView]>,
): PickableEntry[] {
  const out: PickableEntry[] = []
  for (const [id, view] of views) {
    if (!view.group.visible) continue
    for (const rv of view.reps.values()) {
      // three Raycaster.intersect 不检查 visible，隐藏 rep 必须从拾取列表中排除
      if (!rv.build.group.visible) continue
      for (const p of rv.build.pickables) {
        if (p.mesh.visible !== false) out.push({ obj: p.mesh, pick: p, structureId: id })
      }
    }
  }
  return out
}

/** 矩形框选拾取：将各表征可见原子投影到屏幕像素坐标系判定命中 */
export function pickAtomsInRect(
  list: readonly PickableEntry[],
  camera: THREE.Camera,
  rect: { left: number; top: number; width: number; height: number },
  px0: number,
  py0: number,
  px1: number,
  py1: number,
  getStructure: (id: string) => StructureData | undefined,
): { structureId: string; atomIdx: number }[] {
  const out: { structureId: string; atomIdx: number }[] = []
  if (!list.length) return out
  camera.updateMatrixWorld()
  const projScreen = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const v = new THREE.Vector3()
  for (const entry of list) {
    const data = getStructure(entry.structureId)
    if (!data) continue
    const { pick } = entry
    const pos = data.atoms.positions
    let atomIdxs: Iterable<number>
    if (pick.kind === 'spheres' || pick.kind === 'cylinders') {
      atomIdxs = pick.atomMap ? Array.from(new Set(Array.from(pick.atomMap))) : []
    } else if (pick.kind === 'lines') {
      atomIdxs = pick.lineAtomMap ? Array.from(new Set(Array.from(pick.lineAtomMap))) : []
    } else {
      const resSet = new Set<number>()
      const reps: number[] = []
      if (pick.kind === 'cartoon' && pick.resAttr) {
        const geo = (pick.mesh as THREE.Mesh).geometry
        const attr = geo.getAttribute(pick.resAttr)
        if (attr) for (let i = 0; i < attr.count; i++) resSet.add(Math.round(attr.getX(i)))
      }
      for (const ri of resSet) {
        const r = data.residues[ri]
        if (!r) continue
        let rep = r.start
        for (let i = r.start; i < r.end; i++) if (data.atoms.names[i] === 'CA') { rep = i; break }
        reps.push(rep)
      }
      atomIdxs = reps
    }
    for (const ai of atomIdxs) {
      v.set(pos[ai * 3], pos[ai * 3 + 1], pos[ai * 3 + 2])
      v.applyMatrix4(projScreen)
      if (v.z < -0.05 || v.z > 1) continue
      const sx = (v.x * 0.5 + 0.5) * rect.width
      const sy = (-v.y * 0.5 + 0.5) * rect.height
      if (sx >= px0 - rect.left && sx <= px1 - rect.left && sy >= py0 - rect.top && sy <= py1 - rect.top) {
        out.push({ structureId: entry.structureId, atomIdx: ai })
      }
    }
  }
  return out
}

/** 统一 NDC 射线拾取：同时对 Sphere Impostor 解析求交与常规 Three.js 几何求交，取最近命中原子 */
export function pickAtomAtNdc(
  list: readonly PickableEntry[],
  raycaster: THREE.Raycaster,
  camera: THREE.Camera,
  ndc: THREE.Vector2,
  getStructure: (id: string) => StructureData | undefined,
): AtomPickHit | null {
  if (!list.length) return null
  raycaster.setFromCamera(ndc, camera)
  raycaster.params.Line = { threshold: 0.35 }

  const regularObjs: THREE.Object3D[] = []
  let bestImpostor: (AtomPickHit & { distance: number }) | null = null

  for (const item of list) {
    const impPick = item.obj.userData?.impostorPick as ImpostorPickPayload | undefined
    const cylPick = item.obj.userData?.cylinderImpostorPick as CylinderImpostorPickPayload | undefined
    if (impPick || cylPick) {
      const data = getStructure(item.structureId)
      if (!data) continue
      const invMat = new THREE.Matrix4().copy(item.obj.matrixWorld).invert()
      const localRay = raycaster.ray.clone().applyMatrix4(invMat)
      const ih = impPick
        ? pickSphereImpostorRay(localRay.origin, localRay.direction, impPick.centers, impPick.radii, impPick.atomMap)
        : pickCylinderImpostorRay(localRay.origin, localRay.direction, cylPick!.posA, cylPick!.posB, cylPick!.radii, cylPick!.atomMapA, cylPick!.atomMapB)
      if (ih && (!bestImpostor || ih.distance < bestImpostor.distance)) {
        bestImpostor = {
          structureId: item.structureId,
          atomIdx: ih.atomIdx,
          residueIdx: data.atomResidue[ih.atomIdx],
          distance: ih.distance,
        }
      }
    } else {
      regularObjs.push(item.obj)
    }
  }

  const hits = regularObjs.length ? raycaster.intersectObjects(regularObjs, false) : []
  for (const hit of hits) {
    if (bestImpostor && bestImpostor.distance <= hit.distance) {
      return {
        structureId: bestImpostor.structureId,
        atomIdx: bestImpostor.atomIdx,
        residueIdx: bestImpostor.residueIdx,
      }
    }
    const entry = list.find((l) => l.obj === hit.object)
    if (!entry) continue
    const data = getStructure(entry.structureId)
    if (!data) continue
    const { pick } = entry
    if (pick.kind === 'spheres' || pick.kind === 'cylinders') {
      const iid = hit.instanceId
      if (iid === undefined || !pick.atomMap) continue
      const atomIdx = pick.atomMap[iid]
      if (atomIdx === undefined) continue
      return { structureId: entry.structureId, atomIdx, residueIdx: data.atomResidue[atomIdx] }
    }
    if (pick.kind === 'lines') {
      const vi = hit.index
      if (vi === undefined || !pick.lineAtomMap) continue
      const atomIdx = pick.lineAtomMap[vi]
      if (atomIdx === undefined) continue
      return { structureId: entry.structureId, atomIdx, residueIdx: data.atomResidue[atomIdx] }
    }
    if (pick.kind === 'cartoon') {
      const face = hit.face
      if (!face || !pick.resAttr) continue
      const geo = (hit.object as THREE.Mesh).geometry
      const attr = geo.getAttribute(pick.resAttr)
      if (!attr) continue
      const resIdx = Math.round(attr.getX(face.a))
      const r = data.residues[resIdx]
      if (!r) continue
      let rep = r.start
      for (let i = r.start; i < r.end; i++) if (data.atoms.names[i] === 'CA') { rep = i; break }
      return { structureId: entry.structureId, atomIdx: rep, residueIdx: resIdx }
    }
    if (pick.kind === 'surface') {
      const pt = hit.point
      const cand = data.grid.queryRadius(pt.x, pt.y, pt.z, 4.5, data.atoms.positions)
      if (!cand.length) continue
      let best = cand[0]
      let bd = Infinity
      for (const c of cand) {
        const d =
          (data.atoms.positions[c * 3] - pt.x) ** 2 +
          (data.atoms.positions[c * 3 + 1] - pt.y) ** 2 +
          (data.atoms.positions[c * 3 + 2] - pt.z) ** 2
        if (d < bd) {
          bd = d
          best = c
        }
      }
      return { structureId: entry.structureId, atomIdx: best, residueIdx: data.atomResidue[best] }
    }
  }

  if (bestImpostor) {
    return {
      structureId: bestImpostor.structureId,
      atomIdx: bestImpostor.atomIdx,
      residueIdx: bestImpostor.residueIdx,
    }
  }
  return null
}

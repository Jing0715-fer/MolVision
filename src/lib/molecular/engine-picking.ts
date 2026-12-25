// MolVision 3D 射线拾取与框选子模块（从 engine.ts 抽离：统一收敛常规 Mesh/Line/Cartoon/Surface 拾取、高面数 Surface/Cartoon 轻量 BVH 加速与 WebGL2 Sphere/Cylinder Impostor 解析射线拾取）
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

/** 超过该三角面数阈值的 Surface / Cartoon 网格启用零依赖扁平 TypedArray BVH 拾取加速 */
export const BVH_TRIANGLE_THRESHOLD = 2000
export const BVH_LEAF_MAX_TRIS = 16
export const BVH_MAX_DEPTH = 28

/** 零依赖扁平数组三角形 BVH（按 BufferGeometry 弱引用缓存，几何体 dispose 后自动 GC） */
export interface MeshTriangleBvh {
  triangleCount: number
  nodeCount: number
  /** 每节点 6 个 float：[minX, minY, minZ, maxX, maxY, maxZ] */
  bounds: Float32Array
  /** 内部节点：左子节点索引；叶节点：triOrder 起始下标 */
  leftOrStart: Int32Array
  /** 内部节点：右子节点索引；叶节点：-1 */
  rightChild: Int32Array
  /** 内部节点：0；叶节点：包含的三角形数量 */
  leafCount: Int32Array
  /** 重排后的原始三角形索引 */
  triOrder: Uint32Array
}

export interface BvhRayHit {
  distance: number
  point: THREE.Vector3
  vertexA: number
  trianglesTested: number
}

const bvhCache = new WeakMap<THREE.BufferGeometry, MeshTriangleBvh>()

/** 获取 BufferGeometry 的三角形数量（兼容索引与非索引几何体） */
export function getGeometryTriangleCount(geo: THREE.BufferGeometry): number {
  const posAttr = geo.getAttribute('position')
  if (!posAttr || posAttr.count < 3) return 0
  return geo.index ? Math.floor(geo.index.count / 3) : Math.floor(posAttr.count / 3)
}

/** 构建扁平 TypedArray 中点划分 BVH（无递归对象分配，适用于高面数 Surface/Cartoon 网格） */
export function buildMeshTriangleBvh(geo: THREE.BufferGeometry): MeshTriangleBvh | null {
  const triCount = getGeometryTriangleCount(geo)
  if (triCount <= 0) return null

  const posAttr = geo.getAttribute('position')
  const indexAttr = geo.index

  const triBounds = new Float32Array(triCount * 6)
  const centroids = new Float32Array(triCount * 3)
  const triOrder = new Uint32Array(triCount)

  for (let t = 0; t < triCount; t++) {
    triOrder[t] = t
    const i0 = indexAttr ? indexAttr.getX(t * 3) : t * 3
    const i1 = indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1
    const i2 = indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2

    const ax = posAttr.getX(i0), ay = posAttr.getY(i0), az = posAttr.getZ(i0)
    const bx = posAttr.getX(i1), by = posAttr.getY(i1), bz = posAttr.getZ(i1)
    const cx = posAttr.getX(i2), cy = posAttr.getY(i2), cz = posAttr.getZ(i2)

    const bOff = t * 6
    triBounds[bOff] = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx)
    triBounds[bOff + 1] = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy)
    triBounds[bOff + 2] = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz)
    triBounds[bOff + 3] = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx)
    triBounds[bOff + 4] = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy)
    triBounds[bOff + 5] = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz)

    const cOff = t * 3
    centroids[cOff] = (ax + bx + cx) * (1 / 3)
    centroids[cOff + 1] = (ay + by + cy) * (1 / 3)
    centroids[cOff + 2] = (az + bz + cz) * (1 / 3)
  }

  let cap = Math.max(64, Math.min(triCount * 2, Math.ceil((triCount * 2) / Math.max(1, BVH_LEAF_MAX_TRIS / 4)) + 64))
  let bounds = new Float32Array(cap * 6)
  let leftOrStart = new Int32Array(cap)
  let rightChild = new Int32Array(cap)
  let leafCount = new Int32Array(cap)
  let nodeCount = 0

  const allocNode = (): number => {
    if (nodeCount >= cap) {
      const nextCap = cap * 2
      const nextBounds = new Float32Array(nextCap * 6)
      nextBounds.set(bounds)
      bounds = nextBounds

      const nextLeft = new Int32Array(nextCap)
      nextLeft.set(leftOrStart)
      leftOrStart = nextLeft

      const nextRight = new Int32Array(nextCap)
      nextRight.set(rightChild)
      rightChild = nextRight

      const nextLeaf = new Int32Array(nextCap)
      nextLeaf.set(leafCount)
      leafCount = nextLeaf

      cap = nextCap
    }
    return nodeCount++
  }

  const buildNode = (nodeIdx: number, start: number, end: number, depth: number): void => {
    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity
    let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity

    for (let i = start; i < end; i++) {
      const t = triOrder[i]
      const bOff = t * 6
      if (triBounds[bOff] < minX) minX = triBounds[bOff]
      if (triBounds[bOff + 1] < minY) minY = triBounds[bOff + 1]
      if (triBounds[bOff + 2] < minZ) minZ = triBounds[bOff + 2]
      if (triBounds[bOff + 3] > maxX) maxX = triBounds[bOff + 3]
      if (triBounds[bOff + 4] > maxY) maxY = triBounds[bOff + 4]
      if (triBounds[bOff + 5] > maxZ) maxZ = triBounds[bOff + 5]

      const cOff = t * 3
      const cx = centroids[cOff], cy = centroids[cOff + 1], cz = centroids[cOff + 2]
      if (cx < cMinX) cMinX = cx
      if (cy < cMinY) cMinY = cy
      if (cz < cMinZ) cMinZ = cz
      if (cx > cMaxX) cMaxX = cx
      if (cy > cMaxY) cMaxY = cy
      if (cz > cMaxZ) cMaxZ = cz
    }

    const nOff = nodeIdx * 6
    bounds[nOff] = minX
    bounds[nOff + 1] = minY
    bounds[nOff + 2] = minZ
    bounds[nOff + 3] = maxX
    bounds[nOff + 4] = maxY
    bounds[nOff + 5] = maxZ

    const count = end - start
    if (count <= BVH_LEAF_MAX_TRIS || depth >= BVH_MAX_DEPTH) {
      leftOrStart[nodeIdx] = start
      rightChild[nodeIdx] = -1
      leafCount[nodeIdx] = count
      return
    }

    const extX = cMaxX - cMinX
    const extY = cMaxY - cMinY
    const extZ = cMaxZ - cMinZ
    let axis = 0
    let maxExt = extX
    if (extY > maxExt) { axis = 1; maxExt = extY }
    if (extZ > maxExt) { axis = 2; maxExt = extZ }

    if (maxExt < 1e-7) {
      leftOrStart[nodeIdx] = start
      rightChild[nodeIdx] = -1
      leafCount[nodeIdx] = count
      return
    }

    const mid = axis === 0 ? (cMinX + cMaxX) * 0.5 : axis === 1 ? (cMinY + cMaxY) * 0.5 : (cMinZ + cMaxZ) * 0.5
    let i = start
    let j = end - 1
    while (i <= j) {
      if (centroids[triOrder[i] * 3 + axis] < mid) {
        i++
      } else {
        const tmp = triOrder[i]
        triOrder[i] = triOrder[j]
        triOrder[j] = tmp
        j--
      }
    }

    const split = i === start || i === end ? start + (count >> 1) : i
    const leftIdx = allocNode()
    const rightIdx = allocNode()
    leftOrStart[nodeIdx] = leftIdx
    rightChild[nodeIdx] = rightIdx
    leafCount[nodeIdx] = 0

    buildNode(leftIdx, start, split, depth + 1)
    buildNode(rightIdx, split, end, depth + 1)
  }

  const root = allocNode()
  buildNode(root, 0, triCount, 0)

  return {
    triangleCount: triCount,
    nodeCount,
    bounds: bounds.subarray(0, nodeCount * 6),
    leftOrStart: leftOrStart.subarray(0, nodeCount),
    rightChild: rightChild.subarray(0, nodeCount),
    leafCount: leafCount.subarray(0, nodeCount),
    triOrder,
  }
}

/** 按 BufferGeometry 惰性构建并弱引用缓存 BVH */
export function getOrBuildMeshBvh(geo: THREE.BufferGeometry): MeshTriangleBvh | null {
  const cached = bvhCache.get(geo)
  if (cached) return cached
  const built = buildMeshTriangleBvh(geo)
  if (built) bvhCache.set(geo, built)
  return built
}

/** Kay–Kajiya Slab AABB 射线求交，未命中或超出 maxT 返回 -1 */
function intersectRayAabb(
  ox: number,
  oy: number,
  oz: number,
  invDx: number,
  invDy: number,
  invDz: number,
  bounds: Float32Array,
  offset: number,
  maxT: number,
): number {
  const tx1 = (bounds[offset] - ox) * invDx
  const tx2 = (bounds[offset + 3] - ox) * invDx
  let tmin = tx1 < tx2 ? tx1 : tx2
  let tmax = tx1 > tx2 ? tx1 : tx2

  const ty1 = (bounds[offset + 1] - oy) * invDy
  const ty2 = (bounds[offset + 4] - oy) * invDy
  const tyMin = ty1 < ty2 ? ty1 : ty2
  const tyMax = ty1 > ty2 ? ty1 : ty2
  if (tyMin > tmin) tmin = tyMin
  if (tyMax < tmax) tmax = tyMax

  const tz1 = (bounds[offset + 2] - oz) * invDz
  const tz2 = (bounds[offset + 5] - oz) * invDz
  const tzMin = tz1 < tz2 ? tz1 : tz2
  const tzMax = tz1 > tz2 ? tz1 : tz2
  if (tzMin > tmin) tmin = tzMin
  if (tzMax < tmax) tmax = tzMax

  if (tmax < 0 || tmin > tmax || tmin > maxT) return -1
  return tmin >= 0 ? tmin : 0
}

/** 使用扁平 BVH 对网格进行最近子包围盒优先的双面 Möller–Trumbore 射线求交 */
export function raycastMeshWithBvh(
  mesh: THREE.Mesh,
  worldRay: THREE.Ray,
  bvh: MeshTriangleBvh,
  maxWorldDist = Infinity,
): BvhRayHit | null {
  if (bvh.nodeCount <= 0) return null
  const geo = mesh.geometry
  const posAttr = geo.getAttribute('position')
  if (!posAttr) return null
  const indexAttr = geo.index

  const invMat = new THREE.Matrix4().copy(mesh.matrixWorld)
  if (Math.abs(invMat.determinant()) < 1e-12) return null
  invMat.invert()

  const localRay = worldRay.clone().applyMatrix4(invMat)
  const ox = localRay.origin.x, oy = localRay.origin.y, oz = localRay.origin.z
  const dx = localRay.direction.x, dy = localRay.direction.y, dz = localRay.direction.z

  // 计算沿局部单位射线方向步进 1 单位对应的世界空间长度（精确支持任意非均匀缩放）
  const pStepWorld = new THREE.Vector3(ox + dx, oy + dy, oz + dz).applyMatrix4(mesh.matrixWorld)
  const worldScaleAlongRay = pStepWorld.distanceTo(worldRay.origin)
  if (worldScaleAlongRay < 1e-12) return null

  let bestT = maxWorldDist === Infinity ? Infinity : maxWorldDist / worldScaleAlongRay
  const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : (dx >= 0 ? 1e30 : -1e30)
  const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy >= 0 ? 1e30 : -1e30)
  const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz >= 0 ? 1e30 : -1e30)

  const { bounds, leftOrStart, rightChild, leafCount, triOrder } = bvh
  if (intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, bounds, 0, bestT) < 0) {
    return null
  }

  const stack = new Int32Array(64)
  let sp = 0
  stack[sp++] = 0

  let bestVertexA = -1
  let trianglesTested = 0

  while (sp > 0) {
    const nodeIdx = stack[--sp]
    const count = leafCount[nodeIdx]
    if (count > 0) {
      const start = leftOrStart[nodeIdx]
      const end = start + count
      for (let i = start; i < end; i++) {
        trianglesTested++
        const tIdx = triOrder[i]
        const i0 = indexAttr ? indexAttr.getX(tIdx * 3) : tIdx * 3
        const i1 = indexAttr ? indexAttr.getX(tIdx * 3 + 1) : tIdx * 3 + 1
        const i2 = indexAttr ? indexAttr.getX(tIdx * 3 + 2) : tIdx * 3 + 2

        const ax = posAttr.getX(i0), ay = posAttr.getY(i0), az = posAttr.getZ(i0)
        const e1x = posAttr.getX(i1) - ax, e1y = posAttr.getY(i1) - ay, e1z = posAttr.getZ(i1) - az
        const e2x = posAttr.getX(i2) - ax, e2y = posAttr.getY(i2) - ay, e2z = posAttr.getZ(i2) - az

        // 双面 Möller–Trumbore
        const px = dy * e2z - dz * e2y
        const py = dz * e2x - dx * e2z
        const pz = dx * e2y - dy * e2x
        const det = e1x * px + e1y * py + e1z * pz
        if (det > -1e-9 && det < 1e-9) continue

        const invDet = 1 / det
        const tx = ox - ax, ty = oy - ay, tz = oz - az
        const u = (tx * px + ty * py + tz * pz) * invDet
        if (u < 0 || u > 1) continue

        const qx = ty * e1z - tz * e1y
        const qy = tz * e1x - tx * e1z
        const qz = tx * e1y - ty * e1x
        const v = (dx * qx + dy * qy + dz * qz) * invDet
        if (v < 0 || u + v > 1) continue

        const t = (e2x * qx + e2y * qy + e2z * qz) * invDet
        if (t > 1e-7 && t < bestT) {
          bestT = t
          bestVertexA = i0
        }
      }
    } else {
      const left = leftOrStart[nodeIdx]
      const right = rightChild[nodeIdx]
      const tLeft = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, bounds, left * 6, bestT)
      const tRight = intersectRayAabb(ox, oy, oz, invDx, invDy, invDz, bounds, right * 6, bestT)
      if (tLeft >= 0 && tRight >= 0) {
        if (sp + 2 <= stack.length) {
          if (tLeft <= tRight) {
            stack[sp++] = right
            stack[sp++] = left
          } else {
            stack[sp++] = left
            stack[sp++] = right
          }
        }
      } else if (tLeft >= 0) {
        if (sp < stack.length) stack[sp++] = left
      } else if (tRight >= 0) {
        if (sp < stack.length) stack[sp++] = right
      }
    }
  }

  if (bestVertexA < 0) return null
  const worldPoint = new THREE.Vector3(ox + dx * bestT, oy + dy * bestT, oz + dz * bestT).applyMatrix4(mesh.matrixWorld)
  return {
    distance: bestT * worldScaleAlongRay,
    point: worldPoint,
    vertexA: bestVertexA,
    trianglesTested,
  }
}

function resolveCartoonHitAtom(
  data: StructureData,
  mesh: THREE.Mesh,
  resAttr: string | undefined,
  vertexA: number,
): { atomIdx: number; residueIdx: number } | null {
  if (!resAttr) return null
  const attr = mesh.geometry.getAttribute(resAttr)
  if (!attr || vertexA < 0 || vertexA >= attr.count) return null
  const resIdx = Math.round(attr.getX(vertexA))
  const r = data.residues[resIdx]
  if (!r) return null
  let rep = r.start
  for (let i = r.start; i < r.end; i++) if (data.atoms.names[i] === 'CA') { rep = i; break }
  return { atomIdx: rep, residueIdx: resIdx }
}

function resolveSurfaceHitAtom(
  data: StructureData,
  pt: THREE.Vector3,
): { atomIdx: number; residueIdx: number } | null {
  const cand = data.grid.queryRadius(pt.x, pt.y, pt.z, 4.5, data.atoms.positions)
  if (!cand.length) return null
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
  return { atomIdx: best, residueIdx: data.atomResidue[best] }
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

/** 统一 NDC 射线拾取：整合 Sphere/Cylinder Impostor 解析求交、高面数 Surface/Cartoon BVH 求交与常规几何求交，取最近命中原子 */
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
  let bestFastHit: (AtomPickHit & { distance: number }) | null = null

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
      if (ih && (!bestFastHit || ih.distance < bestFastHit.distance)) {
        bestFastHit = {
          structureId: item.structureId,
          atomIdx: ih.atomIdx,
          residueIdx: data.atomResidue[ih.atomIdx],
          distance: ih.distance,
        }
      }
      continue
    }

    if ((item.pick.kind === 'surface' || item.pick.kind === 'cartoon') && (item.obj as THREE.Mesh).isMesh) {
      const mesh = item.obj as THREE.Mesh
      if (getGeometryTriangleCount(mesh.geometry) >= BVH_TRIANGLE_THRESHOLD) {
        const data = getStructure(item.structureId)
        if (!data) continue
        const bvh = getOrBuildMeshBvh(mesh.geometry)
        if (bvh) {
          const maxDist = bestFastHit ? bestFastHit.distance : Infinity
          const bh = raycastMeshWithBvh(mesh, raycaster.ray, bvh, maxDist)
          if (bh) {
            const resolved =
              item.pick.kind === 'cartoon'
                ? resolveCartoonHitAtom(data, mesh, item.pick.resAttr, bh.vertexA)
                : resolveSurfaceHitAtom(data, bh.point)
            if (resolved && (!bestFastHit || bh.distance < bestFastHit.distance)) {
              bestFastHit = {
                structureId: item.structureId,
                atomIdx: resolved.atomIdx,
                residueIdx: resolved.residueIdx,
                distance: bh.distance,
              }
            }
          }
          continue
        }
      }
    }

    regularObjs.push(item.obj)
  }

  const hits = regularObjs.length ? raycaster.intersectObjects(regularObjs, false) : []
  for (const hit of hits) {
    if (bestFastHit && bestFastHit.distance <= hit.distance) {
      return {
        structureId: bestFastHit.structureId,
        atomIdx: bestFastHit.atomIdx,
        residueIdx: bestFastHit.residueIdx,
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
      if (!face) continue
      const resolved = resolveCartoonHitAtom(data, hit.object as THREE.Mesh, pick.resAttr, face.a)
      if (!resolved) continue
      return { structureId: entry.structureId, atomIdx: resolved.atomIdx, residueIdx: resolved.residueIdx }
    }
    if (pick.kind === 'surface') {
      const resolved = resolveSurfaceHitAtom(data, hit.point)
      if (!resolved) continue
      return { structureId: entry.structureId, atomIdx: resolved.atomIdx, residueIdx: resolved.residueIdx }
    }
  }

  if (bestFastHit) {
    return {
      structureId: bestFastHit.structureId,
      atomIdx: bestFastHit.atomIdx,
      residueIdx: bestFastHit.residueIdx,
    }
  }
  return null
}

// MolVision 晶体对称伴侣、晶胞盒与结构叠合/刚体变换控制器（从 engine.ts 抽离）
import * as THREE from 'three'
import { mateTransforms, orthoMatrix, symOpsFor } from './symmetry'
import { superposeStructures, applyRigidTransform, type SuperposeResult } from './superpose'
import type { StructureData } from './parser'
import type { RepBuild } from './representations'
import { useMolStore, dataRegistry } from './store'
import { tt } from '@/i18n'
import type { Settings, StructureEntry } from './types'

/** superpose 空结果常量（失败时展开用） */
const NULL_RESULT: SuperposeResult = {
  ok: false,
  error: '',
  mobileChain: '?',
  refChain: '?',
  matched: 0,
  rmsd: NaN,
  quat: [1, 0, 0, 0],
  translation: [0, 0, 0],
  pairs: [],
}

/**
 * 克隆 rep 组（几何/材质共享）：THREE 的 Object3D.copy 会 JSON 深拷贝 userData，
 * 而 enginePick 存在循环引用（pick.object → mesh）会抛异常——克隆前暂存清空、克隆后恢复。
 */
export function cloneGroupShallowUserData(src: THREE.Object3D): THREE.Object3D {
  const stash: { obj: THREE.Object3D; data: Record<string, unknown> }[] = []
  src.traverse(o => {
    if (o.userData && Object.keys(o.userData).length > 0) {
      stash.push({ obj: o, data: o.userData })
      o.userData = {}
    }
  })
  let clone: THREE.Object3D
  try {
    clone = src.clone(true)
  } finally {
    for (const { obj, data } of stash) obj.userData = data
  }
  return clone
}

/** 复合累计刚体变换：p' = R(q2)·(R(q1)·p + t1) + t2（quat 约定 (w,x,y,z)） */
function composeRigidTransform(
  prev: { quat: [number, number, number, number]; translation: [number, number, number] } | undefined,
  quat: [number, number, number, number],
  translation: [number, number, number],
): { quat: [number, number, number, number]; translation: [number, number, number] } {
  if (!prev) {
    return {
      quat: [...quat] as [number, number, number, number],
      translation: [...translation] as [number, number, number],
    }
  }
  const toThree = (q: [number, number, number, number]) => new THREE.Quaternion(q[1], q[2], q[3], q[0])
  const q1 = toThree(prev.quat)
  const q2 = toThree(quat)
  const t1 = new THREE.Vector3(prev.translation[0], prev.translation[1], prev.translation[2])
  const t2 = new THREE.Vector3(translation[0], translation[1], translation[2])
  const qTotal = q2.clone().multiply(q1)
  const tTotal = t1.clone().applyQuaternion(q2).add(t2)
  const [tx, ty, tz, tw] = qTotal.toArray()
  return {
    quat: [tw, tx, ty, tz],
    translation: tTotal.toArray() as [number, number, number],
  }
}

export interface SymmetryViewRef {
  group: THREE.Group
  reps: Map<string, { build: RepBuild }>
  buildSeq: number
  symLastRebuild?: number
}

export interface StructureOpsHostContext {
  cellGroup: THREE.Group
  getView: (structureId: string) => SymmetryViewRef | undefined
  invalidatePickables: () => void
  rebuildStructureVisuals: (data: StructureData, opts?: { hbondThrottle?: boolean }) => void
  refreshMembrane: () => void
}

export class EngineStructureOpsController {
  // 对称伴侣克隆组（structureId → 克隆容器；几何/材质与原 rep 共享）
  private symmetryGroups = new Map<string, THREE.Group>()
  private cellKey = ''

  constructor(private readonly host: StructureOpsHostContext) {}

  getSymmetryGroup(structureId: string): THREE.Group | undefined {
    return this.symmetryGroups.get(structureId)
  }

  clearStructure(structureId: string): void {
    this.symmetryGroups.delete(structureId)
  }

  dispose(): void {
    this.symmetryGroups.clear()
    for (const child of [...this.host.cellGroup.children]) {
      this.host.cellGroup.remove(child)
      const line = child as THREE.LineSegments
      line.geometry?.dispose()
      const mat = line.material
      if (Array.isArray(mat)) mat.forEach(m => m.dispose())
      else mat?.dispose()
    }
    this.cellKey = ''
  }

  /** sync() 路径：检查并按需重建或移除指定结构的对称伴侣 */
  syncSymmetryForEntry(entry: StructureEntry, data: StructureData, view: SymmetryViewRef, filtersKey: string): void {
    const symRadius = entry.symmetry?.radius ?? 0
    const symGroup = this.symmetryGroups.get(entry.id)
    if (symRadius > 0) {
      const wantKey = `${view.buildSeq}|${entry.reps.map(r => r.id + (r.visible ? '1' : '0')).join(',')}|${symRadius}|${filtersKey}`
      if (!symGroup || symGroup.userData.symKey !== wantKey) {
        this.rebuildSymmetry(entry, data, view, wantKey, symRadius)
      }
    } else if (symGroup) {
      view.group.remove(symGroup)
      this.symmetryGroups.delete(entry.id)
      this.host.invalidatePickables()
    }
  }

  /** 设置/更新对称伴侣；radius ≤ 0 清除。返回 { ok, count, message } */
  updateSymmetry(structureId: string, radius: number): { ok: boolean; count: number; message: string } {
    const data = dataRegistry.get(structureId)
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === structureId)
    if (!data || !entry) return { ok: false, count: 0, message: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (radius <= 0) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === structureId ? { ...x, symmetry: undefined } : x),
        visualRev: s.visualRev + 1,
      }))
      const g = this.symmetryGroups.get(structureId)
      const view = this.host.getView(structureId)
      if (g && view) view.group.remove(g)
      this.symmetryGroups.delete(structureId)
      this.host.invalidatePickables()
      return { ok: true, count: 0, message: tt({ zh: `已关闭 ${entry.name} 的对称伴侣`, en: `Symmetry mates disabled for ${entry.name}` }) }
    }
    if (!data.crystal) {
      return { ok: false, count: 0, message: tt({ zh: `${entry.name} 无晶胞信息（CRYST1 缺失）——无法生成对称伴侣`, en: `${entry.name} has no unit cell info (CRYST1 missing) — cannot generate symmetry mates` }) }
    }
    const ops = symOpsFor(data.crystal.spaceGroup)
    if (!ops) {
      return { ok: false, count: 0, message: tt({ zh: `空间群 "${data.crystal.spaceGroup.trim()}" 不在支持列表（65 个手性群）内`, en: `Space group "${data.crystal.spaceGroup.trim()}" is not in the supported list (65 chiral groups)` }) }
    }
    const mates = mateTransforms(data.crystal, data.crystal.spaceGroup, data.bbox.center, radius, data.bbox.radius)
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId ? { ...x, symmetry: { radius, count: mates.length } } : x),
      visualRev: s.visualRev + 1,
    }))
    const view = this.host.getView(structureId)
    if (view) {
      const symKey = `${view.buildSeq}|${entry.reps.map(r => r.id + (r.visible ? '1' : '0')).join(',')}|${radius}|${store.settings.hideHydrogens}|${store.settings.hideWater}|${store.settings.quality}`
      this.rebuildSymmetry(entry, data, view, symKey, radius)
    }
    return {
      ok: true,
      count: mates.length,
      message: tt({
        zh: `${entry.name}：已生成 ${mates.length} 个对称伴侣（空间群 ${data.crystal.spaceGroup.trim()} · 半径 ${radius} Å · ${ops.length} 个对称操作）`,
        en: `${entry.name}: ${mates.length} symmetry mates generated (space group ${data.crystal.spaceGroup.trim()} · radius ${radius} Å · ${ops.length} symmetry operations)`,
      }),
    }
  }

  /** 晶胞盒（show cell）：CRYST1 单胞平行六面体线框——a 红 / b 绿 / c 蓝（PyMOL cell 惯例） */
  updateCellBox(state: { structures: StructureEntry[]; activeId: string | null; settings: Settings }): void {
    const on = !!state.settings.showCell
    const active = state.structures.find(s => s.id === state.activeId) ?? state.structures.find(s => s.visible)
    const crystal = active ? dataRegistry.get(active.id)?.crystal : undefined
    const key = on && crystal
      ? `${active!.id}|${crystal.a.toFixed(3)}|${crystal.b.toFixed(3)}|${crystal.c.toFixed(3)}|${crystal.alpha.toFixed(2)}|${crystal.beta.toFixed(2)}|${crystal.gamma.toFixed(2)}`
      : ''
    if (key === this.cellKey) return
    this.cellKey = key
    for (const child of [...this.host.cellGroup.children]) {
      this.host.cellGroup.remove(child)
      const line = child as THREE.LineSegments
      line.geometry?.dispose()
      const mat = line.material
      if (Array.isArray(mat)) mat.forEach(m => m.dispose())
      else mat?.dispose()
    }
    if (!on || !crystal) return
    const { o, oi } = orthoMatrix(crystal)
    const av: [number, number, number] = [o[0], o[3], o[6]]
    const bv: [number, number, number] = [o[1], o[4], o[7]]
    const cv: [number, number, number] = [o[2], o[5], o[8]]
    const data = dataRegistry.get(active!.id)!
    const center = data.bbox.center
    const fx = oi[0] * center[0] + oi[1] * center[1] + oi[2] * center[2]
    const fy = oi[3] * center[0] + oi[4] * center[1] + oi[5] * center[2]
    const fz = oi[6] * center[0] + oi[7] * center[1] + oi[8] * center[2]
    const origin: [number, number, number] = [
      Math.floor(fx) * av[0] + Math.floor(fy) * bv[0] + Math.floor(fz) * cv[0],
      Math.floor(fx) * av[1] + Math.floor(fy) * bv[1] + Math.floor(fz) * cv[1],
      Math.floor(fx) * av[2] + Math.floor(fy) * bv[2] + Math.floor(fz) * cv[2],
    ]
    const edges: { from: [number, number, number]; to: [number, number, number]; color: string }[] = []
    const add = (i0: number, j0: number, k0: number, i1: number, j1: number, k1: number, color: string) => {
      const p = (i: number, j: number, k: number): [number, number, number] => [
        origin[0] + i * av[0] + j * bv[0] + k * cv[0],
        origin[1] + i * av[1] + j * bv[1] + k * cv[1],
        origin[2] + i * av[2] + j * bv[2] + k * cv[2],
      ]
      edges.push({ from: p(i0, j0, k0), to: p(i1, j1, k1), color })
    }
    for (let k = 0; k <= 1; k++) for (let j = 0; j <= 1; j++) {
      add(0, j, k, 1, j, k, '#e05252')
      add(j, 0, k, j, 1, k, '#4fae5c')
    }
    for (let j = 0; j <= 1; j++) for (let i = 0; i <= 1; i++) {
      add(i, j, 0, i, j, 1, '#5a8fd8')
    }
    const positions = new Float32Array(edges.length * 6)
    const colors = new Float32Array(edges.length * 6)
    const col = new THREE.Color()
    edges.forEach((e, idx) => {
      positions.set(e.from, idx * 6)
      positions.set(e.to, idx * 6 + 3)
      col.set(e.color)
      colors.set([col.r, col.g, col.b, col.r, col.g, col.b], idx * 6)
    })
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85 })
    const lines = new THREE.LineSegments(geo, mat)
    lines.renderOrder = 4
    this.host.cellGroup.add(lines)
  }

  /** 重建对称克隆组：克隆各 rep 的 group（共享几何/材质），挂刚体矩阵（不参与拾取） */
  rebuildSymmetry(entry: StructureEntry, data: StructureData, view: SymmetryViewRef, symKey: string, radius: number): void {
    let symGroup = this.symmetryGroups.get(entry.id)
    if (!symGroup) {
      symGroup = new THREE.Group()
      symGroup.name = 'symmetry'
      this.symmetryGroups.set(entry.id, symGroup)
      view.group.add(symGroup)
    }
    for (const child of [...symGroup.children]) symGroup.remove(child)
    view.symLastRebuild = performance.now()
    const crystal = data.crystal
    if (!crystal || radius <= 0 || view.reps.size === 0) return
    const mates = mateTransforms(crystal, crystal.spaceGroup, data.bbox.center, radius, data.bbox.radius)
    const m4 = new THREE.Matrix4()
    for (const mt of mates) {
      m4.set(
        mt.rot[0], mt.rot[1], mt.rot[2], mt.trans[0],
        mt.rot[3], mt.rot[4], mt.rot[5], mt.trans[1],
        mt.rot[6], mt.rot[7], mt.rot[8], mt.trans[2],
        0, 0, 0, 1,
      )
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        const clone = cloneGroupShallowUserData(rv.build.group)
        clone.matrix.copy(m4)
        clone.matrixAutoUpdate = false
        clone.matrixWorldNeedsUpdate = true
        symGroup.add(clone)
      }
    }
    symGroup.userData.symKey = symKey
    const cur = useMolStore.getState().structures.find(x => x.id === entry.id)
    if (cur?.symmetry && cur.symmetry.count !== mates.length) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === entry.id && x.symmetry
          ? { ...x, symmetry: { ...x.symmetry, count: mates.length } } : x),
      }))
    }
  }

  /** 将 mobile 结构叠合到 ref 结构：序列比对 + Horn 四元数刚体拟合 + 变换应用 */
  superpose(mobileId: string, refId: string, mobileChain?: string, refChain?: string): SuperposeResult {
    const mobile = dataRegistry.get(mobileId)
    const ref = dataRegistry.get(refId)
    if (!mobile || !ref) return { ...NULL_RESULT, error: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (mobileId === refId) return { ...NULL_RESULT, error: tt({ zh: '移动与参考结构相同', en: 'Mobile and reference structures are the same' }) }
    const result = superposeStructures(mobile, ref, mobileChain, refChain)
    if (!result.ok) return result
    applyRigidTransform(mobile, result.quat, result.translation)
    const entry = useMolStore.getState().structures.find(s => s.id === mobileId)
    const nextTransform = composeRigidTransform(entry?.transform, result.quat, result.translation)
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === mobileId ? { ...x, transform: nextTransform } : x),
    }))
    this.host.rebuildStructureVisuals(mobile)
    if (useMolStore.getState().activeId === mobileId) {
      this.host.refreshMembrane()
    }
    return result
  }

  /** 对指定结构应用任意刚体变换（quat 约定 (w,x,y,z)，p' = R(q)·p + t），并累计至 entry.transform 供 resetTransform 撤销 */
  applyRigidTransformToStructure(
    structureId: string,
    quat: [number, number, number, number],
    translation: [number, number, number],
  ): boolean {
    const data = dataRegistry.get(structureId)
    if (!data) return false
    applyRigidTransform(data, quat, translation)
    const entry = useMolStore.getState().structures.find(s => s.id === structureId)
    const nextTransform = composeRigidTransform(entry?.transform, quat, translation)
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId ? { ...x, transform: nextTransform } : x),
    }))
    this.host.rebuildStructureVisuals(data)
    if (useMolStore.getState().activeId === structureId) {
      this.host.refreshMembrane()
    }
    return true
  }

  /** 撤销叠合：用累计变换的逆变换把结构放回原始位姿（ensemble 帧/网格/包围盒同步） */
  resetTransform(structureId: string): { ok: boolean; message: string } {
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === structureId)
    const data = dataRegistry.get(structureId)
    if (!entry || !data) return { ok: false, message: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (!entry.transform) return { ok: false, message: tt({ zh: '该结构未应用叠合变换', en: 'No superposition transform applied to this structure' }) }
    const t = entry.transform
    const q = new THREE.Quaternion(t.quat[1], t.quat[2], t.quat[3], t.quat[0])
    const tr = new THREE.Vector3(t.translation[0], t.translation[1], t.translation[2])
    const qInv = q.clone().invert()
    const tInv = tr.clone().negate().applyQuaternion(qInv)
    const [qx, qy, qz, qw] = qInv.toArray()
    applyRigidTransform(data, [qw, qx, qy, qz], tInv.toArray() as [number, number, number])
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId
        ? { ...x, transform: undefined, rev: x.rev + 1 }
        : x),
      visualRev: s.visualRev + 1,
    }))
    this.host.rebuildStructureVisuals(data)
    return { ok: true, message: tt({ zh: `已重置 ${entry.name} 到原始位姿`, en: `${entry.name} reset to its original pose` }) }
  }
}

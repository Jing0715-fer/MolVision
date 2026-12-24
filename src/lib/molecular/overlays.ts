// 从 engine.ts 抽离的 v5 科学分析 3D 叠加层构建器（零外部依赖，仅依赖 three）
// 涵盖：原位突变侧链/碰撞、口袋水分子与金属配位、分子对接位姿、SNFG 3D 糖链、Cryo-EM Q-score 异常与未建模残差峰
import * as THREE from 'three'

export interface MutantOverlayItem {
  mutationLabel: string
  chain: string
  resSeq: number
  mutResName: string
  caPos: [number, number, number]
  atoms: Array<{ name: string; el: string; pos: [number, number, number] }>
  bonds: Array<[[number, number, number], [number, number, number]]>
  clashes: Array<{ a: [number, number, number]; b: [number, number, number]; severe: boolean; distance: number }>
}

export interface WaterMetalOverlayData {
  segments: Array<{ from: [number, number, number]; to: [number, number, number]; color: string }>
  markers: Array<{ pos: [number, number, number]; color: string; radius?: number }>
}

export interface DockingPoseOverlayData {
  atoms: Array<{ x: number; y: number; z: number; element: string }>
  bonds: Array<[number, number]>
  hbonds?: Array<{ from: [number, number, number]; to: [number, number, number] }>
  clashes?: Array<{ from: [number, number, number]; to: [number, number, number] }>
}

export interface GlycanOverlayData {
  nodes: Array<{ center: [number, number, number]; shape: 'cube' | 'sphere' | 'cone' | 'diamond'; color: string }>
  links: Array<{ from: [number, number, number]; to: [number, number, number]; kind: 'glycosidic' | 'protein-link' }>
}

export interface QScoreOverlayData {
  outliers: Array<{ x: number; y: number; z: number; q: number; dangling?: boolean }>
  peaks: Array<{ x: number; y: number; z: number; sigma: number }>
}

const UP_VEC = new THREE.Vector3(0, 1, 0)

function mutantElColor(el: string): number {
  const u = el.toUpperCase()
  if (u === 'N') return 0x2563eb
  if (u === 'O') return 0xef4444
  if (u === 'S') return 0xeab308
  return 0xec4899 // 亮品红碳原子以区别野生型侧链
}

function dockingElColor(el: string): number {
  const u = el.toUpperCase()
  if (u === 'N') return 0x2563eb
  if (u === 'O') return 0xef4444
  if (u === 'S') return 0xeab308
  if (u === 'P') return 0xf97316
  if (u === 'F' || u === 'CL') return 0x22c55e
  if (u === 'BR') return 0x991b1b
  if (u === 'H') return 0xe2e8f0
  return 0x14b8a6 // 亮青色碳骨架以区别原配体
}

function addBondCylinder(
  group: THREE.Group,
  p0: [number, number, number],
  p1: [number, number, number],
  radius: number,
  color: number,
  opts?: { roughness?: number; metalness?: number; transparent?: boolean; opacity?: number },
): void {
  const v0 = new THREE.Vector3(p0[0], p0[1], p0[2])
  const v1 = new THREE.Vector3(p1[0], p1[1], p1[2])
  const diff = new THREE.Vector3().subVectors(v1, v0)
  const len = diff.length()
  if (len < 1e-4) return
  const geo = new THREE.CylinderGeometry(radius, radius, len, 12)
  const mat = new THREE.MeshStandardMaterial({
    color,
    roughness: opts?.roughness ?? 0.35,
    metalness: opts?.metalness ?? 0.05,
    transparent: opts?.transparent ?? false,
    opacity: opts?.opacity ?? 1,
  })
  const cyl = new THREE.Mesh(geo, mat)
  cyl.position.addVectors(v0, v1).multiplyScalar(0.5)
  cyl.quaternion.setFromUnitVectors(UP_VEC, diff.normalize())
  group.add(cyl)
}

function addDashedSegment(
  group: THREE.Group,
  from: [number, number, number],
  to: [number, number, number],
  color: THREE.ColorRepresentation,
  dashSize: number,
  gapSize: number,
  renderOrder: number,
  opacity = 1,
): void {
  const geo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(from[0], from[1], from[2]),
    new THREE.Vector3(to[0], to[1], to[2]),
  ])
  const mat = new THREE.LineDashedMaterial({
    color,
    dashSize,
    gapSize,
    transparent: opacity < 1,
    opacity,
    depthTest: false,
  })
  const line = new THREE.Line(geo, mat)
  line.computeLineDistances()
  line.renderOrder = renderOrder
  group.add(line)
}

/** 填充原位单点或多点组合突变侧链及碰撞虚线 */
export function populateMutantOverlay(group: THREE.Group, overlays: MutantOverlayItem[]): void {
  for (const overlay of overlays) {
    for (const a of overlay.atoms) {
      const geo = new THREE.SphereGeometry(0.24, 16, 12)
      const mat = new THREE.MeshStandardMaterial({
        color: mutantElColor(a.el),
        roughness: 0.35,
        metalness: 0.08,
        transparent: true,
        opacity: 0.92,
      })
      const mesh = new THREE.Mesh(geo, mat)
      mesh.position.set(a.pos[0], a.pos[1], a.pos[2])
      group.add(mesh)
    }
    for (const [p0, p1] of overlay.bonds) {
      addBondCylinder(group, p0, p1, 0.13, 0xec4899, { transparent: true, opacity: 0.88 })
    }
    for (const cl of overlay.clashes) {
      addDashedSegment(group, cl.a, cl.b, cl.severe ? 0xdc2626 : 0xf59e0b, 0.22, 0.14, 9, cl.severe ? 0.96 : 0.8)
    }
  }
}

/** 填充口袋水分子桥连氢键与金属配位几何叠加层 */
export function populateWaterMetalOverlay(group: THREE.Group, overlay: WaterMetalOverlayData): void {
  for (const m of overlay.markers) {
    const geo = new THREE.SphereGeometry(m.radius ?? 0.32, 16, 12)
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(m.color),
      roughness: 0.3,
      metalness: 0.15,
      transparent: true,
      opacity: 0.85,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.set(m.pos[0], m.pos[1], m.pos[2])
    group.add(mesh)
  }
  for (const seg of overlay.segments) {
    addDashedSegment(group, seg.from, seg.to, new THREE.Color(seg.color), 0.24, 0.14, 8, 0.92)
  }
}

/** 填充分子对接当前位姿的球棍模型、氢键与碰撞虚线 */
export function populateDockingPoseOverlay(group: THREE.Group, pose: DockingPoseOverlayData): void {
  for (const a of pose.atoms) {
    if (a.element.toUpperCase() === 'H') continue
    const geo = new THREE.SphereGeometry(0.24, 16, 12)
    const mat = new THREE.MeshStandardMaterial({
      color: dockingElColor(a.element),
      roughness: 0.32,
      metalness: 0.08,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.set(a.x, a.y, a.z)
    group.add(mesh)
  }
  for (const [i, j] of pose.bonds) {
    const a = pose.atoms[i]
    const b = pose.atoms[j]
    if (!a || !b || a.element.toUpperCase() === 'H' || b.element.toUpperCase() === 'H') continue
    addBondCylinder(group, [a.x, a.y, a.z], [b.x, b.y, b.z], 0.13, 0x0d9488)
  }
  for (const hb of pose.hbonds ?? []) {
    addDashedSegment(group, hb.from, hb.to, 0x06b6d4, 0.22, 0.14, 9)
  }
  for (const cl of pose.clashes ?? []) {
    addDashedSegment(group, cl.from, cl.to, 0xef4444, 0.18, 0.12, 10)
  }
}

/** 填充 N/O-糖基化标准 SNFG 3D 几何符号与糖苷键连接柱 */
export function populateGlycanOverlay(group: THREE.Group, overlay: GlycanOverlayData): void {
  for (const nd of overlay.nodes) {
    let geo: THREE.BufferGeometry
    if (nd.shape === 'cube') geo = new THREE.BoxGeometry(1.85, 1.85, 1.85)
    else if (nd.shape === 'cone') geo = new THREE.ConeGeometry(1.15, 2.0, 16)
    else if (nd.shape === 'diamond') geo = new THREE.OctahedronGeometry(1.25)
    else geo = new THREE.SphereGeometry(1.08, 20, 16)
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(nd.color),
      roughness: 0.3,
      metalness: 0.08,
      transparent: true,
      opacity: 0.92,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.set(nd.center[0], nd.center[1], nd.center[2])
    group.add(mesh)
  }
  for (const lk of overlay.links) {
    addBondCylinder(group, lk.from, lk.to, 0.24, lk.kind === 'protein-link' ? 0x64748b : 0x94a3b8, { roughness: 0.45 })
  }
}

/** 填充 Cryo-EM 逐残基 Q-score 悬空侧链/低拟合异常球与未建模正残差密度峰提示球 */
export function populateQScoreOverlay(group: THREE.Group, overlay: QScoreOverlayData): void {
  for (const o of overlay.outliers) {
    const geo = new THREE.SphereGeometry(o.dangling ? 1.15 : 0.9, 16, 12)
    const mat = new THREE.MeshStandardMaterial({
      color: o.dangling ? 0xe11d48 : 0xf59e0b,
      roughness: 0.35,
      transparent: true,
      opacity: 0.52,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.set(o.x, o.y, o.z)
    group.add(mesh)
  }
  for (const p of overlay.peaks) {
    const geo = new THREE.OctahedronGeometry(0.95)
    const mat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      roughness: 0.25,
      transparent: true,
      opacity: 0.78,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.position.set(p.x, p.y, p.z)
    group.add(mesh)
  }
}

// MolVision 3D 分析覆盖层控制器（从 engine.ts 抽离：孔道剖面、脂双层膜板、原位突变、水/金属、对接位姿、糖链 SNFG、Q-score、空间碰撞与互作网络）
import * as THREE from 'three'
import { usePoreStore } from './pore-store'
import { poreZoneColor, poreAxis, membraneWaist, membraneBeltCenter } from './pore'
import { useMembraneFitStore } from './membrane-fit'
import { useMolStore, dataRegistry } from './store'
import {
  populateMutantOverlay, populateWaterMetalOverlay, populateDockingPoseOverlay,
  populateGlycanOverlay, populateQScoreOverlay,
  type MutantOverlayItem, type WaterMetalOverlayData, type DockingPoseOverlayData,
  type GlycanOverlayData, type QScoreOverlayData,
} from './overlays'
import type { Settings, StructureEntry } from './types'

export interface ClashOverlayItem {
  a: [number, number, number]
  b: [number, number, number]
  severe: boolean
  overlap?: number
}

export interface InteractionNetOverlayItem {
  type: 'disulfide' | 'salt_bridge' | 'pi_stack'
  scope: 'intra' | 'inter'
  posA: [number, number, number]
  posB: [number, number, number]
}

/** 清空 Three.js Group 并逐一释放子节点几何体与材质 */
export function clearGroupChildren(group: THREE.Group): void {
  for (const child of [...group.children]) {
    group.remove(child)
    const any = child as THREE.LineSegments & THREE.Mesh
    any.geometry?.dispose()
    const mat = any.material as THREE.Material | THREE.Material[] | undefined
    if (mat) (Array.isArray(mat) ? mat : [mat]).forEach(m => m.dispose())
  }
}

export class EngineOverlayController {
  readonly poreGroup = new THREE.Group()
  readonly mutantGroup = new THREE.Group()
  readonly waterMetalGroup = new THREE.Group()
  readonly dockingGroup = new THREE.Group()
  readonly glycanGroup = new THREE.Group()
  readonly qscoreGroup = new THREE.Group()
  readonly clashGroup = new THREE.Group()
  readonly interactionNetGroup = new THREE.Group()
  readonly membraneGroup = new THREE.Group()

  private currentMutantOverlays: MutantOverlayItem[] = []
  private _membraneBox: THREE.Box3 | null = null
  private membraneKey = ''

  /** 膜板世界 AABB（供全景取景并入 fitView/orient；膜关或无活动结构时为 null） */
  get membraneBox(): THREE.Box3 | null {
    return this._membraneBox
  }

  /** 将全部 9 个分析覆盖层组挂载到主场景 */
  attachToScene(scene: THREE.Scene): void {
    scene.add(
      this.poreGroup,
      this.mutantGroup,
      this.waterMetalGroup,
      this.dockingGroup,
      this.glycanGroup,
      this.qscoreGroup,
      this.clashGroup,
      this.interactionNetGroup,
      this.membraneGroup,
    )
  }

  /**
   * 孔道剖面环带（HOLE 式）：3D 半透明管面 + 采样环带 + 轴向虚线 + 收缩点红环。
   * 环带与收缩环采用 X 光叠加语义（depthTest=false），确保大四聚体通道清晰可见。
   */
  updatePore(): void {
    clearGroupChildren(this.poreGroup)
    const ps = usePoreStore.getState()
    if (!ps.result || !ps.visible) return
    const { origin, dir, samples, maxR, constriction, tMin, tMax } = ps.result
    const style = ps.style ?? 'both'
    const d = new THREE.Vector3(dir[0], dir[1], dir[2])
    const up = Math.abs(d.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const u = new THREE.Vector3().crossVectors(d, up).normalize()
    const v = new THREE.Vector3().crossVectors(d, u).normalize()
    const SEG = 48
    const tmp = new THREE.Color()

    // 1. 3D 半透明三维孔道管面
    if ((style === 'surface' || style === 'both') && samples.length >= 2) {
      const nS = samples.length
      const stride = SEG + 1
      const positions = new Float32Array(nS * stride * 3)
      const colors = new Float32Array(nS * stride * 3)
      const indices: number[] = []
      for (let i = 0; i < nS; i++) {
        const s = samples[i]
        const rr = Math.max(0.08, Math.min(s.r, maxR))
        tmp.set(poreZoneColor(s.r))
        const cx = origin[0] + dir[0] * s.t
        const cy = origin[1] + dir[1] * s.t
        const cz = origin[2] + dir[2] * s.t
        for (let k = 0; k <= SEG; k++) {
          const ang = (k / SEG) * Math.PI * 2
          const ca = Math.cos(ang), sa = Math.sin(ang)
          const idx = (i * stride + k) * 3
          positions[idx] = cx + (u.x * ca + v.x * sa) * rr
          positions[idx + 1] = cy + (u.y * ca + v.y * sa) * rr
          positions[idx + 2] = cz + (u.z * ca + v.z * sa) * rr
          colors[idx] = tmp.r
          colors[idx + 1] = tmp.g
          colors[idx + 2] = tmp.b
        }
      }
      for (let i = 0; i < nS - 1; i++) {
        for (let k = 0; k < SEG; k++) {
          const a = i * stride + k
          const b = a + 1
          const c = (i + 1) * stride + k
          const e = c + 1
          indices.push(a, c, b, b, c, e)
        }
      }
      const tubeGeo = new THREE.BufferGeometry()
      tubeGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
      tubeGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
      tubeGeo.setIndex(indices)
      tubeGeo.computeVertexNormals()
      const tubeMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        transparent: true,
        opacity: style === 'both' ? 0.42 : 0.62,
        roughness: 0.32,
        metalness: 0.05,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
      const tube = new THREE.Mesh(tubeGeo, tubeMat)
      tube.renderOrder = 7
      this.poreGroup.add(tube)
    }

    // 2. 经典 HOLE 剖面环带
    if (style === 'rings' || style === 'both') {
      const verts: number[] = []
      const cols: number[] = []
      for (const s of samples) {
        const rr = Math.max(0.05, Math.min(s.r, maxR))
        tmp.set(poreZoneColor(s.r))
        const cx = origin[0] + dir[0] * s.t
        const cy = origin[1] + dir[1] * s.t
        const cz = origin[2] + dir[2] * s.t
        for (let k = 0; k < SEG; k++) {
          const a0 = (k / SEG) * Math.PI * 2
          const a1 = ((k + 1) / SEG) * Math.PI * 2
          verts.push(
            cx + (u.x * Math.cos(a0) + v.x * Math.sin(a0)) * rr,
            cy + (u.y * Math.cos(a0) + v.y * Math.sin(a0)) * rr,
            cz + (u.z * Math.cos(a0) + v.z * Math.sin(a0)) * rr,
            cx + (u.x * Math.cos(a1) + v.x * Math.sin(a1)) * rr,
            cy + (u.y * Math.cos(a1) + v.y * Math.sin(a1)) * rr,
            cz + (u.z * Math.cos(a1) + v.z * Math.sin(a1)) * rr,
          )
          cols.push(tmp.r, tmp.g, tmp.b, tmp.r, tmp.g, tmp.b)
        }
      }
      const ringGeo = new THREE.BufferGeometry()
      ringGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3))
      ringGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3))
      const ringMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: style === 'both' ? 0.65 : 0.92,
        depthWrite: false,
        depthTest: style === 'both',
      })
      const rings = new THREE.LineSegments(ringGeo, ringMat)
      rings.renderOrder = 8
      this.poreGroup.add(rings)
    }

    // 3. 通道主轴虚线（两端外延 6Å）
    const axGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(origin[0] + dir[0] * (tMin - 6), origin[1] + dir[1] * (tMin - 6), origin[2] + dir[2] * (tMin - 6)),
      new THREE.Vector3(origin[0] + dir[0] * (tMax + 6), origin[1] + dir[1] * (tMax + 6), origin[2] + dir[2] * (tMax + 6)),
    ])
    const axMat = new THREE.LineDashedMaterial({ color: 0x64748b, transparent: true, opacity: 0.6, dashSize: 1.2, gapSize: 0.8, depthTest: false })
    const axis = new THREE.Line(axGeo, axMat)
    axis.computeLineDistances()
    axis.renderOrder = 8
    this.poreGroup.add(axis)

    // 4. 收缩点细环面
    const rc = Math.max(constriction.r, 0.4)
    const torGeo = new THREE.TorusGeometry(rc, 0.16, 12, 64)
    const torMat = new THREE.MeshBasicMaterial({ color: 0xdc2626, side: THREE.DoubleSide, transparent: true, opacity: 0.95, depthTest: false })
    const torus = new THREE.Mesh(torGeo, torMat)
    torus.position.set(origin[0] + dir[0] * constriction.t, origin[1] + dir[1] * constriction.t, origin[2] + dir[2] * constriction.t)
    torus.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), d)
    torus.renderOrder = 9
    this.poreGroup.add(torus)
  }

  getMutantOverlays(): MutantOverlayItem[] {
    return this.currentMutantOverlays
  }

  setMutantOverlay(overlayInput: MutantOverlayItem | MutantOverlayItem[] | null): void {
    clearGroupChildren(this.mutantGroup)
    if (!overlayInput) {
      this.currentMutantOverlays = []
      return
    }
    const overlays = Array.isArray(overlayInput) ? overlayInput : [overlayInput]
    this.currentMutantOverlays = overlays
    if (overlays.length > 0) populateMutantOverlay(this.mutantGroup, overlays)
  }

  setWaterMetalOverlay(overlay: WaterMetalOverlayData | null): void {
    clearGroupChildren(this.waterMetalGroup)
    if (overlay) populateWaterMetalOverlay(this.waterMetalGroup, overlay)
  }

  setDockingPoseOverlay(pose: DockingPoseOverlayData | null): void {
    clearGroupChildren(this.dockingGroup)
    if (pose && pose.atoms.length > 0) populateDockingPoseOverlay(this.dockingGroup, pose)
  }

  setGlycanOverlay(overlay: GlycanOverlayData | null): void {
    clearGroupChildren(this.glycanGroup)
    if (overlay && overlay.nodes.length > 0) populateGlycanOverlay(this.glycanGroup, overlay)
  }

  setQScoreOverlay(overlay: QScoreOverlayData | null): void {
    clearGroupChildren(this.qscoreGroup)
    if (overlay && (overlay.outliers.length > 0 || overlay.peaks.length > 0)) {
      populateQScoreOverlay(this.qscoreGroup, overlay)
    }
  }

  /** 渲染全模型空间碰撞 3D 标示（MolProbity 风格虚线 + 红/橙重叠环，上限前 150 对） */
  setClashOverlay(clashes: ClashOverlayItem[] | null): void {
    clearGroupChildren(this.clashGroup)
    if (!clashes || clashes.length === 0) return
    const cap = Math.min(clashes.length, 150)
    const zAxis = new THREE.Vector3(0, 0, 1)
    for (let i = 0; i < cap; i++) {
      const cl = clashes[i]
      const va = new THREE.Vector3(cl.a[0], cl.a[1], cl.a[2])
      const vb = new THREE.Vector3(cl.b[0], cl.b[1], cl.b[2])
      const color = cl.severe ? 0xef4444 : 0xf97316

      const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
      const lineMat = new THREE.LineDashedMaterial({
        color,
        transparent: true,
        opacity: cl.severe ? 0.95 : 0.78,
        dashSize: 0.2,
        gapSize: 0.12,
        depthTest: false,
      })
      const line = new THREE.Line(lineGeo, lineMat)
      line.computeLineDistances()
      line.renderOrder = 9
      this.clashGroup.add(line)

      const dir = new THREE.Vector3().subVectors(vb, va)
      const len = dir.length()
      if (len > 1e-4) {
        const ov = cl.overlap ?? (cl.severe ? 0.65 : 0.45)
        const ringR = Math.max(0.28, Math.min(0.75, 0.25 + ov * 0.55))
        const torusGeo = new THREE.TorusGeometry(ringR, cl.severe ? 0.065 : 0.048, 8, 18)
        const torusMat = new THREE.MeshStandardMaterial({
          color,
          emissive: color,
          emissiveIntensity: cl.severe ? 0.45 : 0.25,
          roughness: 0.35,
          metalness: 0.05,
          transparent: true,
          opacity: cl.severe ? 0.88 : 0.72,
        })
        const ring = new THREE.Mesh(torusGeo, torusMat)
        ring.position.addVectors(va, vb).multiplyScalar(0.5)
        ring.quaternion.setFromUnitVectors(zAxis, dir.normalize())
        ring.renderOrder = 9
        this.clashGroup.add(ring)
      }
    }
  }

  /** 渲染全蛋白稳定化相互作用网络（二硫键/盐桥/π-π 堆积，上限前 300 条） */
  setInteractionNetOverlay(items: InteractionNetOverlayItem[] | null): void {
    clearGroupChildren(this.interactionNetGroup)
    if (!items || items.length === 0) return
    const cap = Math.min(items.length, 300)
    const yAxis = new THREE.Vector3(0, 1, 0)
    for (let i = 0; i < cap; i++) {
      const it = items[i]
      const va = new THREE.Vector3(it.posA[0], it.posA[1], it.posA[2])
      const vb = new THREE.Vector3(it.posB[0], it.posB[1], it.posB[2])
      const dir = new THREE.Vector3().subVectors(vb, va)
      const len = dir.length()
      if (len < 1e-4) continue
      const isInter = it.scope === 'inter'

      if (it.type === 'disulfide') {
        const col = 0xeab308
        const cylGeo = new THREE.CylinderGeometry(isInter ? 0.14 : 0.11, isInter ? 0.14 : 0.11, len, 10, 1)
        const cylMat = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: isInter ? 0.35 : 0.2,
          roughness: 0.32,
          metalness: 0.12,
        })
        const cyl = new THREE.Mesh(cylGeo, cylMat)
        cyl.position.addVectors(va, vb).multiplyScalar(0.5)
        cyl.quaternion.setFromUnitVectors(yAxis, dir.clone().normalize())
        cyl.renderOrder = 8
        this.interactionNetGroup.add(cyl)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.18 : 0.14, 10, 8)
        const spMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35, metalness: 0.1 })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      } else if (it.type === 'salt_bridge') {
        const col = isInter ? 0xc026d3 : 0xa855f7
        const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
        const lineMat = new THREE.LineDashedMaterial({
          color: col,
          transparent: true,
          opacity: isInter ? 0.96 : 0.82,
          dashSize: 0.24,
          gapSize: 0.14,
          depthTest: false,
        })
        const line = new THREE.Line(lineGeo, lineMat)
        line.computeLineDistances()
        line.renderOrder = 8
        this.interactionNetGroup.add(line)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.16 : 0.12, 8, 6)
        const spMat = new THREE.MeshStandardMaterial({ color: col, transparent: true, opacity: isInter ? 0.92 : 0.78, roughness: 0.4 })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      } else {
        const col = isInter ? 0x0891b2 : 0x06b6d4
        const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
        const lineMat = new THREE.LineDashedMaterial({
          color: col,
          transparent: true,
          opacity: isInter ? 0.94 : 0.78,
          dashSize: 0.18,
          gapSize: 0.15,
          depthTest: false,
        })
        const line = new THREE.Line(lineGeo, lineMat)
        line.computeLineDistances()
        line.renderOrder = 8
        this.interactionNetGroup.add(line)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.24 : 0.2, 10, 8)
        const spMat = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: 0.25,
          transparent: true,
          opacity: isInter ? 0.88 : 0.7,
          roughness: 0.3,
        })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      }
    }
  }

  /** 外部（如膜平面自动拟合）触发脂双层重建 */
  refreshMembrane(): void {
    this.membraneKey = ''
    this.updateMembrane(useMolStore.getState())
  }

  /** 脂双层示意板（磷脂头基双橙板 + 疏水核心灰板，键控重建） */
  updateMembrane(state: { structures: StructureEntry[]; activeId: string | null; settings: Settings }): void {
    const active = state.structures.find(x => x.id === state.activeId)
    const customFit = useMembraneFitStore.getState().fit
    const fitOverride = customFit && active && customFit.structureId === active.id ? customFit : null
    const key = state.settings.showMembrane && active
      ? `on|${state.settings.membraneThickness}|${state.activeId}|${active.rev}|${fitOverride ? fitOverride.version : 0}`
      : 'off'
    if (key === this.membraneKey) return
    this.membraneKey = key
    clearGroupChildren(this.membraneGroup)
    if (!state.settings.showMembrane || !active) { this._membraneBox = null; return }
    const data = dataRegistry.get(state.activeId!)
    if (!data) { this.membraneKey = 'off'; this._membraneBox = null; return }

    const baseAxis = fitOverride ? { origin: fitOverride.center, dir: fitOverride.normal } : poreAxis(data)
    const { origin, dir } = baseAxis
    const waist = fitOverride ? null : membraneWaist(data, origin, dir)
    const belt = fitOverride || waist ? null : membraneBeltCenter(data, origin, dir)
    const n = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize()
    const up = Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const u = new THREE.Vector3().crossVectors(n, up).normalize()
    const v = new THREE.Vector3().crossVectors(n, u).normalize()

    const pos = data.atoms.positions
    const residues = data.residues
    let tLo = Infinity, tHi = -Infinity, uLo = Infinity, uHi = -Infinity, vLo = Infinity, vHi = -Infinity
    for (let ri = 0; ri < residues.length; ri++) {
      const r = residues[ri]
      if (!r.polymer || r.water) continue
      for (let i = r.start; i < r.end; i++) {
        const dx = pos[i * 3] - origin[0], dy = pos[i * 3 + 1] - origin[1], dz = pos[i * 3 + 2] - origin[2]
        const tn = dx * n.x + dy * n.y + dz * n.z
        const tu = dx * u.x + dy * u.y + dz * u.z
        const tv = dx * v.x + dy * v.y + dz * v.z
        if (tn < tLo) tLo = tn
        if (tn > tHi) tHi = tn
        if (tu < uLo) uLo = tu
        if (tu > uHi) uHi = tu
        if (tv < vLo) vLo = tv
        if (tv > vHi) vHi = tv
      }
    }
    const pad = 8
    if (!Number.isFinite(tLo) || !Number.isFinite(tHi) || tHi <= tLo) {
      this._membraneBox = null
      return
    }
    const w = (uHi - uLo) + pad * 2
    const h = (vHi - vLo) + pad * 2
    const tc = fitOverride ? 0 : (waist ? waist.center : (belt ?? (tLo + tHi) / 2))
    const uc = (uLo + uHi) / 2
    const vc = (vLo + vHi) / 2
    const T = state.settings.membraneThickness
    const HEAD = 4
    const center = new THREE.Vector3(
      origin[0] + n.x * tc + u.x * uc + v.x * vc,
      origin[1] + n.y * tc + u.y * uc + v.y * vc,
      origin[2] + n.z * tc + u.z * uc + v.z * vc,
    )
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n)
    const mk = (thickness: number, offset: number, color: string, opacity: number, order: number, edge?: string) => {
      const geo = new THREE.BoxGeometry(w, h, thickness)
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.FrontSide })
      const mesh = new THREE.Mesh(geo, mat)
      mesh.position.copy(center).addScaledVector(n, offset)
      mesh.quaternion.copy(quat)
      mesh.renderOrder = order
      this.membraneGroup.add(mesh)
      if (edge) {
        const eg = new THREE.EdgesGeometry(geo)
        const em = new THREE.LineBasicMaterial({ color: edge, transparent: true, opacity: 0.55 })
        const wire = new THREE.LineSegments(eg, em)
        wire.position.copy(mesh.position)
        wire.quaternion.copy(quat)
        wire.renderOrder = order
        this.membraneGroup.add(wire)
      }
    }
    mk(T - HEAD * 2, 0, '#8b98a8', 0.13, 2)
    mk(HEAD, +(T / 2 - HEAD / 2), '#e0913c', 0.42, 3, '#b4772f')
    mk(HEAD, -(T / 2 - HEAD / 2), '#e0913c', 0.42, 3, '#b4772f')
    this._membraneBox = new THREE.Box3().setFromObject(this.membraneGroup)
  }

  dispose(): void {
    clearGroupChildren(this.poreGroup)
    clearGroupChildren(this.mutantGroup)
    clearGroupChildren(this.waterMetalGroup)
    clearGroupChildren(this.dockingGroup)
    clearGroupChildren(this.glycanGroup)
    clearGroupChildren(this.qscoreGroup)
    clearGroupChildren(this.clashGroup)
    clearGroupChildren(this.interactionNetGroup)
    clearGroupChildren(this.membraneGroup)
    this.currentMutantOverlays = []
    this._membraneBox = null
    this.membraneKey = ''
  }
}

// MolVision 相机控制、视角预设、书签缓动、Catmull-Rom 巡航路径与摇摆动画控制器（从 engine.ts 抽离）
import * as THREE from 'three'
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { poreAxis } from './pore'
import { useMolStore, dataRegistry } from './store'
import type { Settings } from './types'

const UP_VECTOR = new THREE.Vector3(0, 1, 0)
const TMP_Q_IDENTITY = new THREE.Quaternion()
const TMP_Q_SLERP = new THREE.Quaternion()
const TMP_ROCK_OFF = new THREE.Vector3()

/** 视角过渡手感 → 默认飞行时长（ms）；camTransition 设置驱动（ScenePanel 可调） */
const CAM_TRANSITION_MS: Record<'quick' | 'normal' | 'cinematic', number> = {
  quick: 350,
  normal: 650,
  cinematic: 1200,
}

/** 对称 3x3 特征分解（Jacobi 旋转迭代）；返回按特征值降序 { vals, vecs（vecs[j] 为第 j 个特征向量分量数组） } */
function eigenSymmetric3(a: number[]): { vals: number[]; vecs: number[][] } {
  const m = [...a]
  const vecs: number[][] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 24; sweep++) {
    let p = 0, q = 1, max = Math.abs(m[1])
    if (Math.abs(m[2]) > max) { p = 0; q = 2; max = Math.abs(m[2]) }
    if (Math.abs(m[5]) > max) { p = 1; q = 2; max = Math.abs(m[5]) }
    if (max < 1e-12) break
    const app = m[p * 3 + p], aqq = m[q * 3 + q], apq = m[p * 3 + q]
    const theta = (aqq - app) / (2 * apq)
    const sign = theta >= 0 ? 1 : -1
    const t = sign / (Math.abs(theta) + Math.sqrt(theta * theta + 1))
    const c = 1 / Math.sqrt(t * t + 1)
    const s = t * c
    for (let k = 0; k < 3; k++) {
      const mkp = m[k * 3 + p], mkq = m[k * 3 + q]
      m[k * 3 + p] = c * mkp - s * mkq
      m[k * 3 + q] = s * mkp + c * mkq
    }
    for (let k = 0; k < 3; k++) {
      const mpk = m[p * 3 + k], mqk = m[q * 3 + k]
      m[p * 3 + k] = c * mpk - s * mqk
      m[q * 3 + k] = s * mpk + c * mqk
    }
    const vp = [...vecs[p]], vq = [...vecs[q]]
    for (let k = 0; k < 3; k++) {
      vecs[p][k] = c * vp[k] - s * vq[k]
      vecs[q][k] = s * vp[k] + c * vq[k]
    }
  }
  const vals = [m[0], m[4], m[8]]
  const order = [0, 1, 2].sort((i, j) => vals[j] - vals[i])
  return {
    vals: order.map(i => vals[i]),
    vecs: order.map(i => vecs[i].map(v => +v.toFixed(12))),
  }
}

export interface CameraHostContext {
  getCamera: () => THREE.PerspectiveCamera
  getOrthoCamera: () => THREE.OrthographicCamera
  getActiveCamera: () => THREE.PerspectiveCamera | THREE.OrthographicCamera
  getControls: () => OrbitControls
  getSettings: () => Settings | null
  getMembraneBox: () => THREE.Box3 | null
  syncOrthoPose: () => void
  updateOrthoFrustum: () => void
  syncOrbitFrame: () => void
  updateOrbitClampDynamic: () => void
  maybeExemptOrbit: (px: number, py: number, pz: number, tx: number, ty: number, tz: number) => void
  /** v7.7：同步切换透视/正交相机激活态，确保 setCameraState 后紧跟的同步 capture() 命中目标投影 */
  setOrthoMode?: (ortho: boolean) => void
}

export interface CameraStateSnapshot {
  pos: number[]
  target: number[]
  up: number[]
  fov: number
  ortho: boolean
}

export interface CameraPathState {
  seg: number
  total: number
  progress: number
}

export interface FitRef {
  structureId: string
  indices?: number[]
}

export class EngineCameraController {
  /** rock 摇摆：基准偏移与相位 */
  private rockBase: THREE.Vector3 | null = null
  private rockT = 0
  /** 视角书签平滑过渡（p=相机位置插值；g=controls.target 插值；fov 线性；
   *  up 全程球面插值——结尾零跳变、极点过渡无退化帧） */
  private camAnim: {
    t0: number; dur: number
    p0: THREE.Vector3; p1: THREE.Vector3
    g0: THREE.Vector3; g1: THREE.Vector3
    fov0: number; fov1: number
    up0: THREE.Vector3; up1: THREE.Vector3
    /** up0→up1 旋转（up 无变化时为 null，跳过插值工作） */
    upQ: THREE.Quaternion | null
  } | null = null
  /** 相机巡航路径（movie 平滑模式）：关键帧 Catmull-Rom 位置/目标插值 + up 逐段球面插值，
   *  关键帧处速度连续（无逐帧驻留顿挫，录像丝滑）；全局 easeInOutCubic 柔和起停 */
  private camPath: {
    t0: number
    /** 段累计时长边界（ms；cum.length = 段数） */
    cum: number[]
    keys: { p: THREE.Vector3; g: THREE.Vector3; up: THREE.Vector3; fov: number }[]
    /** 每段 up 旋转（keys[i]→keys[i+1]；近平行为 null） */
    upQ: (THREE.Quaternion | null)[]
    total: number
  } | null = null
  /** 用户中断相机动画计数（pointerdown/wheel 时递增；movie 序列播放器用它检测接管） */
  private camAnimCancelCount = 0

  constructor(private readonly host: CameraHostContext) {}

  get isFlying(): boolean {
    return !!this.camAnim || !!this.camPath
  }

  get isAnimating(): boolean {
    return !!this.camAnim
  }

  get cancelCount(): number {
    return this.camAnimCancelCount
  }

  /** 取消飞行中的书签过渡/巡航路径；countCancel=true 时记录用户中断计数 */
  cancelAnimations(countCancel = true): void {
    if (countCancel && (this.camAnim || this.camPath)) {
      this.camAnimCancelCount++
    }
    this.camAnim = null
    this.camPath = null
  }

  /** 清空 rock 摇摆基准（用户拖拽接管或关闭 rock 时调用） */
  resetRock(): void {
    this.rockBase = null
  }

  /** 逐帧推进书签过渡、Catmull-Rom 巡航路径与 rock 摇摆（在 controls.update() 之后调用） */
  stepAnimations(now: number, dt: number): void {
    const camera = this.host.getCamera()
    const orthoCamera = this.host.getOrthoCamera()
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const settings = this.host.getSettings()

    if (this.camAnim) {
      const a = this.camAnim
      const k = Math.min(1, (now - a.t0) / a.dur)
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2
      camera.position.lerpVectors(a.p0, a.p1, e)
      controls.target.lerpVectors(a.g0, a.g1, e)
      if (Math.abs(a.fov1 - a.fov0) > 1e-3) {
        camera.fov = a.fov0 + (a.fov1 - a.fov0) * e
        camera.updateProjectionMatrix()
      }
      if (a.upQ) {
        TMP_Q_SLERP.slerpQuaternions(TMP_Q_IDENTITY, a.upQ, e)
        camera.up.copy(a.up0).applyQuaternion(TMP_Q_SLERP).normalize()
      }
      camera.lookAt(controls.target)
      if (activeCamera === orthoCamera) this.host.syncOrthoPose()
      if (k >= 1) {
        camera.up.copy(a.up1)
        orthoCamera.up.copy(a.up1)
        controls.update()
        this.camAnim = null
      }
    } else if (this.camPath) {
      const a = this.camPath
      const s = Math.min(1, (now - a.t0) / a.total)
      const se = s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2
      const tMs = se * a.total
      let i = 0
      while (i < a.cum.length - 1 && tMs >= a.cum[i]) i++
      const segStart = i === 0 ? 0 : a.cum[i - 1]
      const f = Math.min(1, (tMs - segStart) / Math.max(1, a.cum[i] - segStart))
      const k0 = a.keys[i], k1 = a.keys[i + 1]
      const km = a.keys[i - 1] ?? k0
      const kp = a.keys[i + 2] ?? k1
      const f2 = f * f, f3 = f2 * f
      const h00 = 2 * f3 - 3 * f2 + 1, h10 = f3 - 2 * f2 + f, h01 = -2 * f3 + 3 * f2, h11 = f3 - f2
      camera.position.set(
        h00 * k0.p.x + 0.5 * h10 * (k1.p.x - km.p.x) + h01 * k1.p.x + 0.5 * h11 * (kp.p.x - k0.p.x),
        h00 * k0.p.y + 0.5 * h10 * (k1.p.y - km.p.y) + h01 * k1.p.y + 0.5 * h11 * (kp.p.y - k0.p.y),
        h00 * k0.p.z + 0.5 * h10 * (k1.p.z - km.p.z) + h01 * k1.p.z + 0.5 * h11 * (kp.p.z - k0.p.z),
      )
      controls.target.set(
        h00 * k0.g.x + 0.5 * h10 * (k1.g.x - km.g.x) + h01 * k1.g.x + 0.5 * h11 * (kp.g.x - k0.g.x),
        h00 * k0.g.y + 0.5 * h10 * (k1.g.y - km.g.y) + h01 * k1.g.y + 0.5 * h11 * (kp.g.y - k0.g.y),
        h00 * k0.g.z + 0.5 * h10 * (k1.g.z - km.g.z) + h01 * k1.g.z + 0.5 * h11 * (kp.g.z - k0.g.z),
      )
      if (Math.abs(k1.fov - k0.fov) > 1e-3) {
        camera.fov = k0.fov + (k1.fov - k0.fov) * f
        camera.updateProjectionMatrix()
      }
      const uq = a.upQ[i]
      if (uq) {
        TMP_Q_SLERP.slerpQuaternions(TMP_Q_IDENTITY, uq, f)
        camera.up.copy(k0.up).applyQuaternion(TMP_Q_SLERP).normalize()
      } else {
        camera.up.copy(k0.up)
      }
      camera.lookAt(controls.target)
      if (activeCamera === orthoCamera) this.host.syncOrthoPose()
      if (s >= 1) {
        const last = a.keys[a.keys.length - 1]
        camera.position.copy(last.p)
        controls.target.copy(last.g)
        camera.up.copy(last.up)
        orthoCamera.up.copy(last.up)
        if (Math.abs(camera.fov - last.fov) > 1e-3) {
          camera.fov = last.fov
          camera.updateProjectionMatrix()
        }
        camera.lookAt(controls.target)
        controls.update()
        this.camPath = null
      }
    }

    // rock 摇摆：绕 target 上下轴正弦摆动（用户拖动时以新视角为基准）
    if (settings?.rock) {
      const cam = this.host.getActiveCamera()
      if (!this.rockBase) {
        this.rockBase = cam.position.clone().sub(controls.target)
        this.rockT = 0
      }
      this.rockT += dt * (settings.spinSpeed || 2) * 0.45
      const angle = Math.sin(this.rockT) * (Math.PI / 7) // ±≈25.7°
      const off = TMP_ROCK_OFF.copy(this.rockBase).applyAxisAngle(cam.up, angle)
      cam.position.copy(controls.target).add(off)
      cam.lookAt(controls.target)
    }
  }

  /** 非活动相机位姿同步（turn/move/dolly 修改 activeCamera 后调用，与 fitView 同策略） */
  syncCameraPeer(): void {
    const camera = this.host.getCamera()
    const orthoCamera = this.host.getOrthoCamera()
    if (this.host.getActiveCamera() === orthoCamera) {
      camera.position.copy(orthoCamera.position)
      camera.up.copy(orthoCamera.up)
    } else {
      orthoCamera.position.copy(camera.position)
      orthoCamera.up.copy(camera.up)
    }
  }

  /** 沿轴方向对齐视角（点击指示器轴端）：保持目标点与距离，平滑过渡；|Y| 向用 Z 作 up 防退化 */
  orientAlongAxis(dir: THREE.Vector3, dur = 520): void {
    const controls = this.host.getControls()
    const d = dir.clone().normalize()
    const target = controls.target.clone()
    const dist = Math.max(this.host.getActiveCamera().position.distanceTo(target), 1)
    const up = Math.abs(d.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)
    const pos = target.clone().addScaledVector(d, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: target.toArray(), up: up.toArray() }, dur)
  }

  /** 快捷缩放聚焦到指定结构或原子索引集合 */
  zoomTo(structureId: string, indices?: number[], opts: { animate?: boolean; buffer?: number } = { animate: true }): void {
    this.fitView([{ structureId, indices: indices && indices.length ? indices : undefined }], opts)
  }

  fitView(refs?: FitRef[], opts: { animate?: boolean; buffer?: number } = {}): void {
    const animate = opts.animate !== false
    const buffer = Number.isFinite(opts.buffer) ? Math.max(-200, Math.min(200, opts.buffer as number)) : 0
    const state = useMolStore.getState()
    const pts: number[][] = []
    if (refs && refs.length) {
      for (const ref of refs) {
        const data = dataRegistry.get(ref.structureId)
        if (!data) continue
        if (ref.indices && ref.indices.length) {
          for (const i of ref.indices) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    } else {
      for (const entry of state.structures) {
        if (!entry.visible) continue
        const data = dataRegistry.get(entry.id)
        if (!data) continue
        if (entry.hiddenChains?.length) {
          const hiddenRes = new Set<number>()
          for (let k = 0; k < data.chains.length; k++) {
            if (!entry.hiddenChains.includes(k)) continue
            for (const ri of data.chains[k].residueIdx) hiddenRes.add(ri)
          }
          for (let i = 0; i < data.atoms.count; i++) {
            if (hiddenRes.has(data.atomResidue[i])) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    }
    if (!pts.length) return
    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) {
      for (let d = 0; d < 3; d++) {
        if (p[d] < min[d]) min[d] = p[d]
        if (p[d] > max[d]) max[d] = p[d]
      }
    }
    if (!refs || !refs.length) {
      const mb = this.host.getMembraneBox()
      if (mb && state.settings.showMembrane) {
        for (let d = 0; d < 3; d++) {
          if (mb.min.getComponent(d) < min[d]) min[d] = mb.min.getComponent(d)
          if (mb.max.getComponent(d) > max[d]) max[d] = mb.max.getComponent(d)
        }
      }
    }
    const camera = this.host.getCamera()
    const orthoCamera = this.host.getOrthoCamera()
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const center = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2)
    const radius = Math.max(2, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]))
    const dir = new THREE.Vector3().subVectors(activeCamera.position, controls.target)
    if (dir.lengthSq() < 1e-6) dir.set(0.5, 0.35, 1)
    dir.normalize()
    const dist = (radius / Math.sin((camera.fov * Math.PI) / 360)) * 1.18 + buffer
    const dest = center.clone().addScaledVector(dir, dist)
    if (animate) {
      this.animateCameraTo({ pos: dest.toArray(), target: center.toArray() })
      return
    }
    controls.target.copy(center)
    activeCamera.position.copy(dest)
    if (activeCamera === orthoCamera) {
      orthoCamera.zoom = 1
      this.host.updateOrthoFrustum()
    }
    this.syncCameraPeer()
    controls.update()
  }

  resetView(): void {
    const hasStructures = useMolStore.getState().structures.some(x => x.visible)
    if (hasStructures) {
      this.fitView()
      return
    }
    this.animateCameraTo({ pos: [40, 30, 60], target: [0, 0, 0] })
  }

  /** view from <选择>：沿「结构质心 → 选择质心」方向观察——配体在前景、口袋开口正对相机 */
  viewFrom(refs?: FitRef[]): boolean {
    let selPts = this.collectFitPoints(refs)
    const allPts = this.collectFitPoints()
    if (selPts.length < 1 || allPts.length < 4) return false
    const centroid = (pts: number[][]) => {
      const c = new THREE.Vector3()
      for (const p of pts) c.add(new THREE.Vector3(p[0], p[1], p[2]))
      return c.multiplyScalar(1 / pts.length)
    }
    const bboxOf = (pts: number[][]): { min: [number, number, number]; max: [number, number, number] } => {
      const min: [number, number, number] = [Infinity, Infinity, Infinity]
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
      for (const p of pts) {
        for (let d = 0; d < 3; d++) {
          if (p[d] < min[d]) min[d] = p[d]
          if (p[d] > max[d]) max[d] = p[d]
        }
      }
      return { min, max }
    }
    const selRadius0 = 0.5 * Math.hypot(...(([0, 1, 2] as const).map(d => bboxOf(selPts).max[d] - bboxOf(selPts).min[d]) as [number, number, number]))
    if (selRadius0 < 12 && allPts.length > selPts.length) {
      const near: number[][] = []
      for (const p of allPts) {
        let d2 = Infinity
        for (const q of selPts) {
          const dx = p[0] - q[0], dy = p[1] - q[1], dz = p[2] - q[2]
          const dd = dx * dx + dy * dy + dz * dz
          if (dd < d2) d2 = dd
          if (d2 <= 20.25) break
        }
        if (d2 <= 20.25) near.push(p)
      }
      if (near.length) selPts = selPts.concat(near)
    }
    const selC = centroid(selPts)
    const allC = centroid(allPts)
    const dir = selC.clone().sub(allC)
    if (dir.length() < 6) return false
    dir.normalize()
    const upRef = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)
    dir.addScaledVector(upRef, 0.3).normalize()
    const { min, max } = bboxOf(selPts)
    const selRadius = 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])
    const radius = Math.max(4, selRadius + 4)
    const dist = Math.max(10, (radius / Math.sin((this.host.getCamera().fov * Math.PI) / 360)) * 0.95)
    const pos = selC.clone().addScaledVector(dir, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: selC.toArray(), up: upRef.toArray() })
    return true
  }

  /** 对标 PyMOL orient：按 PCA 主轴对齐视角（或膜法线模式 mode='membrane'）再适配 */
  orient(refs?: FitRef[], mode: 'pca' | 'membrane' = 'pca'): boolean {
    const pts = this.collectFitPoints(refs)
    if (pts.length < 3) return false
    const c = [0, 0, 0]
    for (const p of pts) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2] }
    c[0] /= pts.length; c[1] /= pts.length; c[2] /= pts.length
    const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (const p of pts) {
      const dx = p[0] - c[0], dy = p[1] - c[1], dz = p[2] - c[2]
      cov[0] += dx * dx; cov[1] += dx * dy; cov[2] += dx * dz
      cov[4] += dy * dy; cov[5] += dy * dz
      cov[8] += dz * dz
    }
    cov[3] = cov[1]; cov[6] = cov[2]; cov[7] = cov[5]
    const { vals, vecs } = eigenSymmetric3(cov)
    if (!(vals[0] > 1e-9)) { this.fitView(refs); return true }
    let v1 = new THREE.Vector3(vecs[0][0], vecs[0][1], vecs[0][2]).normalize()
    let v2 = new THREE.Vector3(vecs[1][0], vecs[1][1], vecs[1][2]).normalize()
    let v3 = new THREE.Vector3().crossVectors(v1, v2).normalize()
    if (mode === 'membrane') {
      const s = useMolStore.getState()
      const data = s.activeId ? dataRegistry.get(s.activeId) : null
      if (data) {
        const { dir } = poreAxis(data)
        const n = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize()
        if (n.z < 0) n.negate()
        const cand = [v1, v2, new THREE.Vector3(vecs[2][0], vecs[2][1], vecs[2][2]).normalize()]
        let u: THREE.Vector3 | null = null
        for (const p of cand) {
          const proj = p.clone().addScaledVector(n, -p.dot(n))
          if (proj.length() > 0.3) { u = proj.normalize(); break }
        }
        if (!u) u = new THREE.Vector3().crossVectors(n, Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize()
        v1 = u
        v2 = n.clone()
        v3 = new THREE.Vector3().crossVectors(v1, v2).normalize()
      }
    }
    const center = new THREE.Vector3(c[0], c[1], c[2])
    const rmin: [number, number, number] = [Infinity, Infinity, Infinity]
    const rmax: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) {
      for (let d = 0; d < 3; d++) {
        if (p[d] < rmin[d]) rmin[d] = p[d]
        if (p[d] > rmax[d]) rmax[d] = p[d]
      }
    }
    const mb = this.host.getMembraneBox()
    if (mb && this.host.getSettings()?.showMembrane) {
      for (let d = 0; d < 3; d++) {
        if (mb.min.getComponent(d) < rmin[d]) rmin[d] = mb.min.getComponent(d)
        if (mb.max.getComponent(d) > rmax[d]) rmax[d] = mb.max.getComponent(d)
      }
    }
    const radius = Math.max(2, 0.5 * Math.hypot(rmax[0] - rmin[0], rmax[1] - rmin[1], rmax[2] - rmin[2]))
    const dist = Math.max(2, (radius / Math.sin((this.host.getCamera().fov * Math.PI) / 360)) * 1.18)
    const pos = center.clone().addScaledVector(v3, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: center.toArray(), up: v2.toArray() })
    return true
  }

  /** 相机状态导出（get_view） */
  getCameraState(): CameraStateSnapshot {
    const cam = this.host.getActiveCamera()
    return {
      pos: cam.position.toArray().map(v => +v.toFixed(4)),
      target: this.host.getControls().target.toArray().map(v => +v.toFixed(4)),
      up: cam.up.toArray().map(v => +v.toFixed(4)),
      fov: this.host.getCamera().fov,
      ortho: this.host.getSettings()?.ortho ?? false,
    }
  }

  /** 相机状态导入（set_view；JSON 文本解析后调用） */
  setCameraState(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }): void {
    this.camAnim = null
    this.camPath = null
    const settingsBefore = this.host.getSettings()
    const orthoChanged = typeof s.ortho === 'boolean' && settingsBefore !== null && s.ortho !== settingsBefore.ortho
    if (typeof s.ortho === 'boolean') {
      // v7.7：先同步切换引擎激活相机，再写入位姿与视锥，确保紧随的同步 capture() 命中目标投影
      this.host.setOrthoMode?.(s.ortho)
    }
    const camera = this.host.getCamera()
    const orthoCamera = this.host.getOrthoCamera()
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()

    if (Array.isArray(s.pos) && s.pos.length === 3) {
      camera.position.fromArray(s.pos)
      orthoCamera.position.fromArray(s.pos)
    }
    if (Array.isArray(s.target) && s.target.length === 3) controls.target.fromArray(s.target)
    if (Array.isArray(s.up) && s.up.length === 3) {
      camera.up.fromArray(s.up).normalize()
      orthoCamera.up.copy(camera.up)
    }
    this.host.syncOrbitFrame()
    if (typeof s.fov === 'number' && s.fov > 5 && s.fov < 120) {
      camera.fov = s.fov
      camera.updateProjectionMatrix()
    }
    if (Array.isArray(s.pos) && Array.isArray(s.target)) {
      this.host.maybeExemptOrbit(s.pos[0], s.pos[1], s.pos[2], s.target[0], s.target[1], s.target[2])
    }
    this.host.updateOrbitClampDynamic()
    controls.update()
    if (activeCamera === orthoCamera) {
      this.syncCameraPeer()
      this.host.updateOrthoFrustum()
    } else {
      orthoCamera.quaternion.copy(camera.quaternion)
    }
    if (orthoChanged && typeof s.ortho === 'boolean') {
      useMolStore.getState().updateSettings({ ortho: s.ortho })
    }
  }

  /** 相机屏幕坐标系基向量（x=屏幕右 y=屏幕上 z=视线向外） */
  private cameraBasis() {
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const dir = new THREE.Vector3().subVectors(activeCamera.position, controls.target).normalize()
    const right = new THREE.Vector3().crossVectors(dir, activeCamera.up)
    if (right.lengthSq() < 1e-8) {
      right.set(-dir.z, 0, dir.x)
      if (right.lengthSq() < 1e-8) right.set(1, 0, 0)
    }
    right.normalize()
    const up = new THREE.Vector3().crossVectors(right, dir).normalize()
    return { dir, right, up }
  }

  /** 对标 PyMOL turn：绕屏幕轴旋转相机（x=俯仰 y=水平方位 z=滚转），target 不动 */
  turnCamera(axis: 'x' | 'y' | 'z', deg: number): void {
    this.cancelAnimations(true)
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const { dir, right, up } = this.cameraBasis()
    const worldAxis = axis === 'x' ? right : axis === 'y' ? up : dir
    const q = new THREE.Quaternion().setFromAxisAngle(worldAxis, (deg * Math.PI) / 180)
    const offset = new THREE.Vector3().subVectors(activeCamera.position, controls.target)
    offset.applyQuaternion(q)
    activeCamera.position.copy(controls.target).add(offset)
    activeCamera.up.applyQuaternion(q).normalize()
    this.host.syncOrbitFrame()
    this.syncCameraPeer()
    controls.update()
  }

  /** 对标 PyMOL move：沿屏幕轴平移相机与目标（x=右 y=上 z=推拉，正 z=远离主体） */
  moveCamera(axis: 'x' | 'y' | 'z', dist: number): void {
    this.cancelAnimations(true)
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const { dir, right, up } = this.cameraBasis()
    const worldAxis = axis === 'x' ? right : axis === 'y' ? up : dir
    const delta = worldAxis.multiplyScalar(dist)
    activeCamera.position.add(delta)
    controls.target.add(delta)
    this.syncCameraPeer()
    controls.update()
  }

  /** 推拉镜头（factor<1 拉近 · >1 拉远；zoom in / zoom out） */
  dollyCamera(factor: number): void {
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const offset = new THREE.Vector3().subVectors(activeCamera.position, controls.target)
    const len = Math.max(3, Math.min(800, offset.length() * factor))
    activeCamera.position.copy(controls.target).addScaledVector(offset.normalize(), len)
    this.syncCameraPeer()
    controls.update()
  }

  /** 正交视角预设（front/back/top/bottom/left/right · x/y/z 别名）——保持 target 与距离，平滑过渡 */
  setAxisView(name: string): boolean {
    const dirs: Record<string, [number, number, number]> = {
      front: [0, 0, 1], back: [0, 0, -1],
      top: [0, 1, 0], bottom: [0, -1, 0],
      left: [-1, 0, 0], right: [1, 0, 0],
      x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1],
    }
    const d = dirs[name.toLowerCase()]
    if (!d) return false
    const controls = this.host.getControls()
    const dist = Math.max(3, this.host.getActiveCamera().position.distanceTo(controls.target))
    const vertical = Math.abs(d[1]) > 0.99
    const up: [number, number, number] = vertical ? [0, 0, d[1] > 0 ? -1 : 1] : [0, 1, 0]
    const pos = controls.target.clone().add(new THREE.Vector3(d[0], d[1], d[2]).multiplyScalar(dist))
    this.animateCameraTo({ pos: pos.toArray(), target: controls.target.toArray(), up })
    return true
  }

  /** 视角书签平滑过渡：easeInOutCubic 插值 pos/target/fov，up 全程球面插值（结尾零跳变） */
  animateCameraTo(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }, dur?: number): void {
    const settings = this.host.getSettings()
    const valid = Array.isArray(s.pos) && s.pos.length === 3 && Array.isArray(s.target) && s.target.length === 3
    if (!valid || settings?.spin || settings?.rock) {
      this.setCameraState(s)
      return
    }
    const d = dur ?? CAM_TRANSITION_MS[settings?.camTransition ?? 'normal']
    if (typeof s.ortho === 'boolean' && settings && s.ortho !== settings.ortho) {
      useMolStore.getState().updateSettings({ ortho: s.ortho })
    }
    const camera = this.host.getCamera()
    const fov1 = typeof s.fov === 'number' && s.fov > 5 && s.fov < 120 ? s.fov : camera.fov
    const startCam = this.host.getActiveCamera()
    const up0 = startCam.up.clone().normalize()
    const up1 = Array.isArray(s.up) && s.up.length === 3
      ? new THREE.Vector3().fromArray(s.up).normalize()
      : up0.clone()
    const upQ = up0.dot(up1) < 0.99999
      ? new THREE.Quaternion().setFromUnitVectors(up0, up1)
      : null
    if (Array.isArray(s.pos) && Array.isArray(s.target)) {
      this.host.maybeExemptOrbit(
        s.pos[0], s.pos[1], s.pos[2],
        s.target[0], s.target[1], s.target[2],
      )
    }
    this.camPath = null
    this.camAnim = {
      t0: performance.now(),
      dur: Math.max(120, d),
      p0: startCam.position.clone(),
      p1: new THREE.Vector3().fromArray(s.pos as number[]),
      g0: this.host.getControls().target.clone(),
      g1: new THREE.Vector3().fromArray(s.target as number[]),
      fov0: camera.fov,
      fov1,
      up0,
      up1,
      upQ,
    }
  }

  /** 相机巡航路径（movie 平滑模式）：关键帧序列 Catmull-Rom 连续插值 */
  animateCameraPath(poses: { pos: number[]; target: number[]; up?: number[]; fov?: number }[], segDurs: number[]): boolean {
    const settings = this.host.getSettings()
    if (poses.length < 2 || settings?.spin || settings?.rock) return false
    for (const p of poses) {
      if (!Array.isArray(p.pos) || p.pos.length !== 3 || !Array.isArray(p.target) || p.target.length !== 3) return false
    }
    const camera = this.host.getCamera()
    const activeCamera = this.host.getActiveCamera()
    const controls = this.host.getControls()
    const keys = [
      { p: activeCamera.position.clone(), g: controls.target.clone(), up: activeCamera.up.clone().normalize(), fov: camera.fov },
      ...poses.map(p => ({
        p: new THREE.Vector3().fromArray(p.pos),
        g: new THREE.Vector3().fromArray(p.target),
        up: Array.isArray(p.up) && p.up.length === 3
          ? new THREE.Vector3().fromArray(p.up).normalize()
          : UP_VECTOR.clone(),
        fov: typeof p.fov === 'number' && p.fov > 5 && p.fov < 120 ? p.fov : camera.fov,
      })),
    ]
    const nSeg = keys.length - 1
    const cum: number[] = []
    let acc = 0
    for (let i = 0; i < nSeg; i++) {
      acc += Math.max(120, segDurs[i] ?? 1500)
      cum.push(acc)
    }
    const upQ: (THREE.Quaternion | null)[] = []
    for (let i = 0; i < nSeg; i++) {
      upQ.push(keys[i].up.dot(keys[i + 1].up) < 0.99999
        ? new THREE.Quaternion().setFromUnitVectors(keys[i].up, keys[i + 1].up)
        : null)
    }
    for (const k of keys) this.host.maybeExemptOrbit(k.p.x, k.p.y, k.p.z, k.g.x, k.g.y, k.g.z)
    this.camAnim = null
    this.camPath = { t0: performance.now(), cum, keys, upQ, total: acc }
    return true
  }

  /** 巡航路径状态（UI 同步当前段/进度）：非巡航中返回 null */
  getCameraPathState(): CameraPathState | null {
    if (!this.camPath) return null
    const a = this.camPath
    const s = Math.min(1, (performance.now() - a.t0) / a.total)
    const se = s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2
    const tMs = se * a.total
    let i = 0
    while (i < a.cum.length - 1 && tMs >= a.cum[i]) i++
    return { seg: i, total: a.cum.length, progress: s }
  }

  /** fitView 取点抽出（orient / viewFrom / rayRender 复用） */
  collectFitPoints(refs?: FitRef[]): number[][] {
    const state = useMolStore.getState()
    const pts: number[][] = []
    const skipWater = !refs && !!state.settings?.hideWater
    const skipH = !refs && !!state.settings?.hideHydrogens
    if (refs && refs.length) {
      for (const ref of refs) {
        const data = dataRegistry.get(ref.structureId)
        if (!data) continue
        if (ref.indices && ref.indices.length) {
          for (const i of ref.indices) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    } else {
      for (const entry of state.structures) {
        if (!entry.visible) continue
        const data = dataRegistry.get(entry.id)
        if (!data) continue
        if (entry.hiddenChains?.length) {
          const hiddenRes = new Set<number>()
          for (let k = 0; k < data.chains.length; k++) {
            if (!entry.hiddenChains.includes(k)) continue
            for (const ri of data.chains[k].residueIdx) hiddenRes.add(ri)
          }
          for (let i = 0; i < data.atoms.count; i++) {
            if (hiddenRes.has(data.atomResidue[i])) continue
            if (skipWater && data.residues[data.atomResidue[i]]?.water) continue
            if (skipH && (data.atoms.elements[i] === 'H' || data.atoms.elements[i] === 'D')) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        } else {
          for (let i = 0; i < data.atoms.count; i++) {
            if (skipWater && data.residues[data.atomResidue[i]]?.water) continue
            if (skipH && (data.atoms.elements[i] === 'H' || data.atoms.elements[i] === 'D')) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        }
      }
    }
    return pts
  }
}

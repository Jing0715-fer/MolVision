// MolVision 视口右上角 3D 坐标轴指示器（朝向罗盘 Gizmo，从 engine.ts 抽离）
import * as THREE from 'three'
import { makeTextSprite } from './textsprite'

/** 视口右上角 3D 坐标轴指示器布局常量（CSS 像素）——引擎叠加渲染与 UI 点击覆盖层共用 */
export const AXIS_GIZMO = { size: 84, margin: 12 } as const

interface GizmoAxisPart {
  dir: THREE.Vector3
  shaft: THREE.Mesh
  head: THREE.Mesh
  label: THREE.Sprite
  neg: THREE.Mesh
  mat: THREE.MeshBasicMaterial
  negMat: THREE.MeshBasicMaterial
  baseColor: THREE.Color
  labelScale: number
  glowPos: number
  glowNeg: number
}

export interface GizmoHostContext {
  getContainer: () => HTMLElement
  getRenderer: () => THREE.WebGLRenderer
  getActiveCamera: () => THREE.PerspectiveCamera | THREE.OrthographicCamera
  isVisible: () => boolean
}

export class EngineGizmoController {
  private static readonly WHITE = new THREE.Color(1, 1, 1)

  private scene: THREE.Scene | null = null
  private camera: THREE.OrthographicCamera | null = null
  private discTex: THREE.CanvasTexture | null = null
  private axisParts: GizmoAxisPart[] = []
  private hoverDir: THREE.Vector3 | null = null

  constructor(private readonly host: GizmoHostContext) {}

  private build(): void {
    const scene = new THREE.Scene()
    const root = new THREE.Group()
    scene.add(root)
    this.axisParts = []

    const px = 128
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = px
    const ctx = canvas.getContext('2d')!
    const grad = ctx.createRadialGradient(px / 2, px / 2, px * 0.16, px / 2, px / 2, px * 0.5)
    grad.addColorStop(0, 'rgba(255,255,255,0.03)')
    grad.addColorStop(0.8, 'rgba(255,255,255,0.18)')
    grad.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = grad
    ctx.beginPath(); ctx.arc(px / 2, px / 2, px * 0.5, 0, Math.PI * 2); ctx.fill()
    ctx.strokeStyle = 'rgba(127,127,138,0.7)'
    ctx.lineWidth = 3
    ctx.beginPath(); ctx.arc(px / 2, px / 2, px * 0.5 - 2, 0, Math.PI * 2); ctx.stroke()
    const discTex = new THREE.CanvasTexture(canvas)
    discTex.colorSpace = THREE.SRGBColorSpace
    this.discTex = discTex
    const disc = new THREE.Sprite(new THREE.SpriteMaterial({
      map: discTex, transparent: true, depthTest: false, depthWrite: false,
    }))
    disc.scale.set(2.62, 2.62, 1)
    disc.renderOrder = -1
    root.add(disc)

    const AXES: { dir: [number, number, number]; color: string; label: string }[] = [
      { dir: [1, 0, 0], color: '#d95c5c', label: 'X' },
      { dir: [0, 1, 0], color: '#4faf63', label: 'Y' },
      { dir: [0, 0, 1], color: '#4a7fd6', label: 'Z' },
    ]
    const LEN = 0.9
    const UP = new THREE.Vector3(0, 1, 0)
    for (const a of AXES) {
      const dir = new THREE.Vector3(a.dir[0], a.dir[1], a.dir[2])
      const quat = new THREE.Quaternion().setFromUnitVectors(UP, dir)
      const mat = new THREE.MeshBasicMaterial({ color: a.color })
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, LEN - 0.17, 12), mat)
      shaft.quaternion.copy(quat)
      shaft.position.copy(dir.clone().multiplyScalar((LEN - 0.17) / 2))
      const head = new THREE.Mesh(new THREE.ConeGeometry(0.092, 0.17, 12), mat)
      head.quaternion.copy(quat)
      head.position.copy(dir.clone().multiplyScalar(LEN - 0.085))
      root.add(shaft, head)

      const lbl = makeTextSprite(a.label, 0.4, { color: a.color, outline: 'rgba(255,255,255,0.92)', fontSize: 64 })
      lbl.position.copy(dir.clone().multiplyScalar(LEN + 0.26))
      root.add(lbl)

      const negMat = new THREE.MeshBasicMaterial({ color: a.color, transparent: true, opacity: 0.42 })
      const neg = new THREE.Mesh(new THREE.SphereGeometry(0.052, 10, 10), negMat)
      neg.position.copy(dir.clone().multiplyScalar(-0.64))
      root.add(neg)

      this.axisParts.push({
        dir, shaft, head, label: lbl, neg, mat, negMat,
        baseColor: new THREE.Color(a.color),
        labelScale: lbl.scale.x,
        glowPos: 0,
        glowNeg: 0,
      })
    }

    this.scene = scene
    this.camera = new THREE.OrthographicCamera(-1.55, 1.55, 1.55, -1.55, 0.1, 12)
  }

  /** 每帧叠加渲染右上角罗盘 */
  render(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): void {
    if (!this.host.isVisible()) return
    if (!this.scene) this.build()
    const gs = this.scene
    const gc = this.camera
    if (!gs || !gc) return
    const container = this.host.getContainer()
    const w = container.clientWidth || 1
    const h = container.clientHeight || 1
    if (w < AXIS_GIZMO.size + AXIS_GIZMO.margin * 2 || h < AXIS_GIZMO.size + AXIS_GIZMO.margin * 2) return

    const hv = this.hoverDir
    for (const p of this.axisParts) {
      const dot = hv ? p.dir.dot(hv) : 0
      const tPos = hv ? (dot > 0.5 ? 1 : dot < -0.5 ? 0.3 : 0) : 0
      const tNeg = hv ? (dot < -0.5 ? 1 : dot > 0.5 ? 0.3 : 0) : 0
      p.glowPos += (tPos - p.glowPos) * 0.28
      p.glowNeg += (tNeg - p.glowNeg) * 0.28
      const gp = p.glowPos
      if (gp > 0.004) {
        p.mat.color.copy(p.baseColor).lerp(EngineGizmoController.WHITE, 0.42 * gp)
        p.shaft.scale.setScalar(1 + 0.16 * gp)
        p.head.scale.setScalar(1 + 0.22 * gp)
        p.label.scale.setScalar(p.labelScale * (1 + 0.18 * gp))
      } else if (gp !== 0) {
        p.glowPos = 0
        p.mat.color.copy(p.baseColor)
        p.shaft.scale.setScalar(1)
        p.head.scale.setScalar(1)
        p.label.scale.setScalar(p.labelScale)
      }
      const gn = Math.max(p.glowNeg, gp * 0.3)
      if (gn > 0.004) {
        p.negMat.opacity = 0.42 + 0.5 * gn
        p.neg.scale.setScalar(1 + 0.4 * gn)
      } else if (p.glowNeg !== 0) {
        p.glowNeg = 0
        p.negMat.opacity = 0.42
        p.neg.scale.setScalar(1)
      }
    }

    const q = cam.quaternion
    gc.position.set(0, 0, 4).applyQuaternion(q)
    gc.quaternion.copy(q)

    const renderer = this.host.getRenderer()
    const x = w - AXIS_GIZMO.size - AXIS_GIZMO.margin
    const y = h - AXIS_GIZMO.size - AXIS_GIZMO.margin
    const prevAutoClear = renderer.autoClear
    renderer.autoClear = false
    renderer.setRenderTarget(null)
    renderer.setScissorTest(true)
    renderer.setScissor(x, y, AXIS_GIZMO.size, AXIS_GIZMO.size)
    renderer.setViewport(x, y, AXIS_GIZMO.size, AXIS_GIZMO.size)
    renderer.clearDepth()
    renderer.render(gs, gc)
    renderer.setScissorTest(false)
    renderer.setViewport(0, 0, w, h)
    renderer.autoClear = prevAutoClear
  }

  /** 指示器点击拾取：容器内坐标 → 最近的 ±X/±Y/±Z 轴 */
  axisFromPoint(clientX: number, clientY: number): THREE.Vector3 | null {
    if (!this.host.isVisible()) return null
    const container = this.host.getContainer()
    const rect = container.getBoundingClientRect()
    const gx = clientX - rect.left
    const gy = clientY - rect.top
    const w = container.clientWidth || 1
    const h = container.clientHeight || 1
    const x0 = w - AXIS_GIZMO.size - AXIS_GIZMO.margin
    const y0 = AXIS_GIZMO.margin
    if (gx < x0 || gx > x0 + AXIS_GIZMO.size || gy < y0 || gy > y0 + AXIS_GIZMO.size) return null
    const nx = ((gx - x0) / AXIS_GIZMO.size) * 2 - 1
    const ny = -(((gy - y0) / AXIS_GIZMO.size) * 2 - 1)
    const invQ = this.host.getActiveCamera().quaternion.clone().invert()
    let best: THREE.Vector3 | null = null
    let bestD = 0.45 * 0.45
    const axes = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
    for (const axis of axes) {
      for (const sign of [1, -1] as const) {
        const scale = sign > 0 ? 0.9 / 1.55 : 0.64 / 1.55
        const v = axis.clone().multiplyScalar(sign * scale).applyQuaternion(invQ)
        const d = (v.x - nx) ** 2 + (v.y - ny) ** 2
        if (d < bestD) { bestD = d; best = axis.clone().multiplyScalar(sign) }
      }
    }
    return best
  }

  /** 设置罗盘 hover 轴（带符号单位向量；null = 移出） */
  setHover(dir: THREE.Vector3 | null): void {
    if (dir) {
      if (!this.hoverDir) this.hoverDir = dir.clone().normalize()
      else this.hoverDir.copy(dir).normalize()
    } else {
      this.hoverDir = null
    }
  }

  dispose(): void {
    if (!this.scene) return
    const seen = new Set<THREE.Material>()
    this.scene.traverse(o => {
      const mesh = o as THREE.Mesh
      if (mesh.isMesh) mesh.geometry.dispose()
      const sprite = o as THREE.Sprite
      const mat = (sprite.isSprite ? sprite.material : (mesh.isMesh ? mesh.material : null)) as THREE.Material | THREE.Material[] | null
      if (mat && !Array.isArray(mat) && !seen.has(mat)) { seen.add(mat); mat.dispose() }
    })
    this.discTex?.dispose()
    this.discTex = null
    this.scene = null
    this.camera = null
    this.axisParts = []
    this.hoverDir = null
  }
}

// MolVision 后处理管线（GTAO + 轮廓线 EdgePass）与超清截屏 / Ray 级软阴影渲染控制器（从 engine.ts 抽离）
import * as THREE from 'three'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { EdgeShader, srgbComponents } from './edge-shader'
import { computeOrthoScaleBar, drawScaleBarOnCanvas } from './scale-bar'
import type { RepBuild } from './representations'
import type { Settings } from './types'

export interface CaptureStructureView {
  reps: Map<string, { build: RepBuild }>
}

export interface CaptureHostContext {
  getContainer: () => HTMLElement
  getRenderer: () => THREE.WebGLRenderer
  getScene: () => THREE.Scene
  getActiveCamera: () => THREE.Camera
  getOrthoCamera: () => THREE.OrthographicCamera
  getSettings: () => Settings | null
  getLights: () => {
    keyLight: THREE.DirectionalLight
    fillLight: THREE.DirectionalLight
    ambientLight: THREE.AmbientLight
  }
  getViews: () => Iterable<[string, CaptureStructureView]>
  getSymmetryGroup: (structureId: string) => THREE.Group | undefined
  collectFitPoints: () => number[][]
  isLightBackground: (css: string) => boolean
}

export class EngineCaptureController {
  private composer: EffectComposer | null = null
  private gtaoPass: GTAOPass | null = null
  private composerCamera: THREE.Camera | null = null
  private gtaoFailed = false
  private edgePass: ShaderPass | null = null
  private edgeFailed = false
  private lastComposerW = 0
  private lastComposerH = 0
  private lastComposerPr = 0
  private lastSsaoRadius = -1

  constructor(private readonly host: CaptureHostContext) {}

  /** 视口尺寸变化时同步 composer 目标与深度纹理尺寸 */
  syncSize(w: number, h: number, pr: number) {
    if (this.composer) {
      this.syncComposerTargets(w, h, pr)
    }
  }

  /** 主渲染循环入口：按需启用 GTAO / 轮廓线 composer，交互期动态 LOD 时临时旁路 */
  renderMainFrame(cam: THREE.Camera, viewW: number, viewH: number, suppressFx: boolean) {
    const renderer = this.host.getRenderer()
    const scene = this.host.getScene()
    const settings = this.host.getSettings()
    const wantSsao = !!settings?.ssao && !this.gtaoFailed && !suppressFx
    const wantOutline = !!settings?.outline && !this.edgeFailed && !suppressFx

    if (wantSsao || wantOutline) {
      this.ensureComposer()
      if (this.composer && (this.gtaoPass || this.edgePass)) {
        const pr = renderer.getPixelRatio()
        if (viewW !== this.lastComposerW || viewH !== this.lastComposerH || pr !== this.lastComposerPr) {
          this.syncComposerTargets(viewW, viewH, pr)
        }
        if (this.gtaoPass) {
          this.gtaoPass.blendIntensity = settings?.ssaoIntensity ?? 1
          const ssaoR = settings?.ssaoRadius ?? 3
          if (ssaoR !== this.lastSsaoRadius) {
            this.gtaoPass.updateGtaoMaterial({ radius: ssaoR })
            this.lastSsaoRadius = ssaoR
          }
          this.gtaoPass.enabled = wantSsao
        }
        if (this.edgePass) {
          this.edgePass.enabled = true
          this.syncEdgePass(Math.round(viewW * pr), Math.round(viewH * pr))
        }
        this.resetComposerBuffers()
        this.composer.render()
      } else {
        renderer.render(scene, cam)
      }
    } else {
      if (this.composer && !suppressFx) this.dispose()
      renderer.render(scene, cam)
    }
  }

  /** 2× 等倍率超清静帧截屏（支持透明底与 GTAO/轮廓线 WYSIWYG 同步） */
  capture(opts: { scale?: number; transparent?: boolean } = {}): string {
    const container = this.host.getContainer()
    const renderer = this.host.getRenderer()
    const scene = this.host.getScene()
    const activeCamera = this.host.getActiveCamera()
    const settings = this.host.getSettings()

    const scale = opts.scale ?? 1
    const w = container.clientWidth || 800
    const h = container.clientHeight || 600
    const prevRatio = renderer.getPixelRatio()
    const prevBg = scene.background
    const prevFog = scene.fog
    renderer.setPixelRatio(1)
    renderer.setSize(Math.round(w * scale), Math.round(h * scale), false)
    if (opts.transparent) {
      scene.background = null
      scene.fog = null
      renderer.setClearColor(0x000000, 0)
      renderer.render(scene, activeCamera)
    } else if ((settings?.ssao && !this.gtaoFailed) || (settings?.outline && !this.edgeFailed)) {
      this.ensureComposer()
      if (this.composer) {
        const cw = Math.round(w * scale)
        const ch = Math.round(h * scale)
        const wantSsao = Boolean(settings?.ssao && !this.gtaoFailed)
        const wantEdge = Boolean(settings?.outline && !this.edgeFailed)
        this.composer.setPixelRatio(1)
        this.composer.setSize(cw, ch)
        this.syncDepthTextureSize(cw, ch)
        if (this.gtaoPass) {
          this.gtaoPass.enabled = wantSsao
          if (wantSsao) this.gtaoPass.blendIntensity = settings?.ssaoIntensity ?? 1.0
        }
        if (this.edgePass) {
          this.edgePass.enabled = wantEdge
          const thicknessScale = Math.max(1, Math.min(4, cw / Math.max(1, w * prevRatio)))
          this.syncEdgePass(cw, ch, thicknessScale)
        }
        this.resetComposerBuffers()
        this.composer.render()
      } else {
        renderer.render(scene, activeCamera)
      }
    } else {
      renderer.render(scene, activeCamera)
    }
    const url = renderer.domElement.toDataURL('image/png')
    scene.background = prevBg
    scene.fog = prevFog
    renderer.setPixelRatio(prevRatio)
    renderer.setSize(w, h, false)
    if (this.composer) {
      this.syncComposerTargets(w, h, prevRatio)
    }
    return url
  }

  /** PyMOL ray 风格高质量静帧渲染：PCF 软阴影 + 真超采样同步直降采样 + 正交物理比例尺 */
  async rayRender(opts: { width?: number; supersample?: number; transparent?: boolean } = {}): Promise<{ url: string; w: number; h: number; ms: number }> {
    const t0 = performance.now()
    const container = this.host.getContainer()
    const renderer = this.host.getRenderer()
    const scene = this.host.getScene()
    const activeCamera = this.host.getActiveCamera()
    const settings = this.host.getSettings()
    const { keyLight, fillLight, ambientLight } = this.host.getLights()

    const cw = container.clientWidth || 800
    const ch = container.clientHeight || 600
    const ss = Math.max(1, Math.min(2, opts.supersample ?? 1.5))
    const wCap = Math.min(4096, Math.floor(renderer.capabilities.maxTextureSize / ss))
    const targetW = Math.max(320, Math.min(wCap, Math.round(opts.width ?? cw * 2)))
    const targetH = Math.max(240, Math.round((targetW * ch) / cw))
    const w = Math.round(targetW * ss)
    const h = Math.round(targetH * ss)

    const pts = this.host.collectFitPoints()
    let center = new THREE.Vector3()
    let radius = 40
    if (pts.length) {
      const min = [Infinity, Infinity, Infinity] as [number, number, number]
      const max = [-Infinity, -Infinity, -Infinity] as [number, number, number]
      for (const p of pts) {
        for (let d = 0; d < 3; d++) {
          if (p[d] < min[d]) min[d] = p[d]
          if (p[d] > max[d]) max[d] = p[d]
        }
      }
      center = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2)
      radius = Math.max(8, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]))
    }

    const prevRatio = renderer.getPixelRatio()
    const prevW = cw
    const prevH = ch
    const prevBg = scene.background
    const prevFog = scene.fog
    const prevShadowEnabled = renderer.shadowMap.enabled
    const prevShadowType = renderer.shadowMap.type
    const prevKeyPos = keyLight.position.clone()
    const prevKeyCast = keyLight.castShadow
    const prevAmbIntensity = ambientLight.intensity
    const prevFillIntensity = fillLight.intensity
    const prevTargetInScene = keyLight.target.parent === scene
    const prevTargetPos = keyLight.target.position.clone()

    const keyDir = new THREE.Vector3().subVectors(prevKeyPos, new THREE.Vector3(0, 0, 0))
    if (keyDir.lengthSq() < 1e-6) keyDir.set(4, 8, 5)
    keyDir.normalize()
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFShadowMap
    keyLight.castShadow = true
    keyLight.target.position.copy(center)
    scene.add(keyLight.target)
    keyLight.position.copy(center).addScaledVector(keyDir, radius * 3.2)
    const shadowRes = targetW >= 2560 && renderer.capabilities.maxTextureSize >= 4096 ? 4096 : 2048
    keyLight.shadow.mapSize.set(shadowRes, shadowRes)
    keyLight.shadow.bias = -0.0004
    keyLight.shadow.normalBias = Math.max(0.03, radius * 0.002)
    const scam = keyLight.shadow.camera as THREE.OrthographicCamera
    const ext = radius * 1.9
    scam.left = -ext; scam.right = ext; scam.top = ext; scam.bottom = -ext
    scam.near = 1
    scam.far = radius * 6.5
    scam.updateProjectionMatrix()
    ambientLight.intensity = prevAmbIntensity + 0.18
    fillLight.intensity = Math.max(0.1, prevFillIntensity * 0.7)

    const touched: THREE.Object3D[] = []
    const mats = new Set<THREE.Material>()
    const markShadowCasters = (root: THREE.Object3D) => {
      root.traverse(o => {
        const m = o as THREE.Mesh | THREE.InstancedMesh
        if ((m as THREE.Mesh).isMesh || (m as THREE.InstancedMesh).isInstancedMesh) {
          if (!m.visible) return
          m.castShadow = true
          m.receiveShadow = true
          touched.push(m)
          const mm = m.material
          if (Array.isArray(mm)) mm.forEach(x => mats.add(x))
          else if (mm) mats.add(mm)
        }
      })
    }
    for (const [id, view] of this.host.getViews()) {
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        markShadowCasters(rv.build.group)
      }
      const sym = this.host.getSymmetryGroup(id)
      if (sym) markShadowCasters(sym)
    }
    for (const m of mats) m.needsUpdate = true

    renderer.setPixelRatio(1)
    renderer.setSize(w, h, false)
    renderer.shadowMap.needsUpdate = true

    let rayRestored = false
    const restore = () => {
      if (rayRestored) return
      rayRestored = true
      for (const o of touched) { o.castShadow = false; o.receiveShadow = false }
      for (const m of mats) m.needsUpdate = true
      renderer.shadowMap.enabled = prevShadowEnabled
      renderer.shadowMap.type = prevShadowType
      keyLight.castShadow = prevKeyCast
      keyLight.position.copy(prevKeyPos)
      keyLight.target.position.copy(prevTargetPos)
      if (!prevTargetInScene) scene.remove(keyLight.target)
      ambientLight.intensity = prevAmbIntensity
      fillLight.intensity = prevFillIntensity
      scene.background = prevBg
      scene.fog = prevFog
      renderer.setPixelRatio(prevRatio)
      renderer.setSize(prevW, prevH, false)
      if (this.composer) {
        this.syncComposerTargets(prevW, prevH, prevRatio)
      }
    }

    let url = ''
    try {
      if (opts.transparent) {
        scene.background = null
        scene.fog = null
        renderer.setClearColor(0x000000, 0)
        renderer.render(scene, activeCamera)
      } else if ((settings?.ssao && !this.gtaoFailed) || (settings?.outline && !this.edgeFailed)) {
        this.ensureComposer()
        if (this.composer && (this.gtaoPass || this.edgePass)) {
          const wantSsao = !!settings?.ssao && !this.gtaoFailed
          this.syncComposerTargets(w, h, 1)
          if (this.gtaoPass) {
            this.gtaoPass.enabled = wantSsao
            this.gtaoPass.blendIntensity = settings?.ssaoIntensity ?? 1
            this.gtaoPass.updateGtaoMaterial({ radius: settings?.ssaoRadius ?? 3 })
          }
          if (this.edgePass) {
            this.edgePass.enabled = true
            const outlineScale = Math.max(1, Math.min(4, w / Math.max(1, cw * prevRatio)))
            this.syncEdgePass(w, h, outlineScale)
          }
          this.resetComposerBuffers()
          this.composer.render()
        } else {
          renderer.render(scene, activeCamera)
        }
      } else {
        renderer.render(scene, activeCamera)
      }

      const orthoBar = computeOrthoScaleBar(activeCamera, targetH)
      const bgCol = new THREE.Color(settings?.background || '#ffffff')
      const darkBg = (0.2126 * bgCol.r + 0.7152 * bgCol.g + 0.0722 * bgCol.b) <= 0.45

      if (ss > 1.001 || orthoBar) {
        const off = document.createElement('canvas')
        off.width = targetW
        off.height = targetH
        const octx = off.getContext('2d')
        if (octx) {
          octx.imageSmoothingEnabled = true
          octx.imageSmoothingQuality = 'high'
          octx.drawImage(renderer.domElement, 0, 0, targetW, targetH)
          if (orthoBar) {
            drawScaleBarOnCanvas(octx, targetW, targetH, orthoBar, { darkBg, transparent: !!opts.transparent })
          }
          restore()
          url = off.toDataURL('image/png')
        } else {
          const hiUrl = renderer.domElement.toDataURL('image/png')
          restore()
          const src = new Image()
          await new Promise<void>((res, rej) => {
            src.onload = () => res()
            src.onerror = () => rej(new Error('ssaa-decode'))
            src.src = hiUrl
          })
          const off2 = document.createElement('canvas')
          off2.width = targetW
          off2.height = targetH
          const octx2 = off2.getContext('2d')
          if (octx2) {
            octx2.imageSmoothingEnabled = true
            octx2.imageSmoothingQuality = 'high'
            octx2.drawImage(src, 0, 0, targetW, targetH)
            if (orthoBar) {
              drawScaleBarOnCanvas(octx2, targetW, targetH, orthoBar, { darkBg, transparent: !!opts.transparent })
            }
            url = off2.toDataURL('image/png')
          } else {
            url = hiUrl
          }
        }
      } else {
        const hiUrl = renderer.domElement.toDataURL('image/png')
        restore()
        url = hiUrl
      }
    } finally {
      restore()
    }
    return { url, w: targetW, h: targetH, ms: performance.now() - t0 }
  }

  /** 释放 composer 与深度纹理 */
  dispose() {
    if (!this.composer) return
    const dt = this.composer.renderTarget1.depthTexture
    if (dt) { dt.dispose(); this.composer.renderTarget1.depthTexture = null }
    for (const pass of this.composer.passes) pass.dispose?.()
    this.composer.dispose()
    this.composer = null
    this.gtaoPass = null
    this.edgePass = null
    this.composerCamera = null
    this.lastComposerW = 0
    this.lastComposerH = 0
    this.lastComposerPr = 0
    this.lastSsaoRadius = -1
  }

  private ensureComposer() {
    const activeCamera = this.host.getActiveCamera()
    if (this.composer && this.composerCamera === activeCamera) return
    if (this.composer) this.dispose()
    const container = this.host.getContainer()
    const renderer = this.host.getRenderer()
    const scene = this.host.getScene()
    const settings = this.host.getSettings()
    const w = container.clientWidth || 1
    const h = container.clientHeight || 1
    const pr = renderer.getPixelRatio()
    try {
      this.composer = new EffectComposer(renderer)
      this.composer.addPass(new RenderPass(scene, activeCamera))
      const gtao = new GTAOPass(scene, activeCamera, Math.round(w * pr), Math.round(h * pr))
      gtao.output = GTAOPass.OUTPUT.Default
      gtao.blendIntensity = settings?.ssaoIntensity ?? 1
      gtao.updateGtaoMaterial({
        radius: settings?.ssaoRadius ?? 3,
        distanceExponent: 1,
        thickness: 1,
        scale: 1.25,
        samples: 16,
        distanceFallOff: 1,
        screenSpaceRadius: false,
      })
      gtao.updatePdMaterial({ radius: 8, radiusExponent: 2, samples: 16, rings: 2 })
      const gtaoInternal = gtao as unknown as {
        _overrideVisibility?: () => void
        _visibilityCache?: THREE.Object3D[]
      }
      const origOverrideVis = gtaoInternal._overrideVisibility?.bind(gtao)
      if (origOverrideVis && gtaoInternal._visibilityCache) {
        const visCache = gtaoInternal._visibilityCache
        gtaoInternal._overrideVisibility = () => {
          origOverrideVis()
          scene.traverse(o => {
            if ((o as THREE.Sprite).isSprite && o.visible) {
              o.visible = false
              visCache.push(o)
            }
          })
        }
      }
      this.gtaoPass = gtao
      this.composer.addPass(gtao)

      if (!this.edgeFailed) {
        try {
          const dt = new THREE.DepthTexture(Math.round(w * pr), Math.round(h * pr))
          dt.format = THREE.DepthStencilFormat
          dt.type = THREE.UnsignedInt248Type
          this.composer.renderTarget1.depthTexture = dt
          const edge = new ShaderPass(EdgeShader)
          edge.material.depthTest = false
          edge.material.depthWrite = false
          this.edgePass = edge
          this.composer.addPass(edge)
        } catch (e) {
          console.warn('[MolVision] 轮廓线后处理初始化失败，已回退', e)
          this.edgeFailed = true
          this.edgePass = null
          if (this.composer.renderTarget1.depthTexture) {
            this.composer.renderTarget1.depthTexture.dispose()
            this.composer.renderTarget1.depthTexture = null
          }
        }
      }
      this.composer.setPixelRatio(pr)
      this.composer.setSize(w, h)
      const tw = Math.round(this.composer.renderTarget1.width)
      const th = Math.round(this.composer.renderTarget1.height)
      if (this.composer.renderTarget1.width !== tw || this.composer.renderTarget1.height !== th) {
        this.composer.renderTarget1.setSize(tw, th)
        this.composer.renderTarget2.setSize(tw, th)
        for (const pass of this.composer.passes) pass.setSize?.(tw, th)
      }
      const dt = this.composer.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
      if (dt && (dt.image.width !== tw || dt.image.height !== th)) {
        dt.image.width = tw
        dt.image.height = th
        dt.dispose()
      }
      this.composerCamera = activeCamera
    } catch (e) {
      console.warn('[MolVision] GTAO 后处理初始化失败，已回退直接渲染', e)
      this.gtaoFailed = true
      this.dispose()
    }
  }

  private resetComposerBuffers() {
    const c = this.composer
    if (!c) return
    c.readBuffer = c.renderTarget1
    c.writeBuffer = c.renderTarget2
  }

  private syncDepthTextureSize(wPx: number, hPx: number) {
    const dt = this.composer?.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
    if (!dt) return
    if (dt.image.width !== wPx || dt.image.height !== hPx) {
      dt.image.width = wPx
      dt.image.height = hPx
      dt.dispose()
    }
  }

  private syncComposerTargets(w: number, h: number, pr: number) {
    const c = this.composer
    if (!c) return
    this.lastComposerW = w
    this.lastComposerH = h
    this.lastComposerPr = pr
    c.setPixelRatio(pr)
    c.setSize(w, h)
    const tw = Math.round(c.renderTarget1.width)
    const th = Math.round(c.renderTarget1.height)
    if (c.renderTarget1.width !== tw || c.renderTarget1.height !== th) {
      c.renderTarget1.setSize(tw, th)
      c.renderTarget2.setSize(tw, th)
      for (const pass of c.passes) pass.setSize?.(tw, th)
    }
    const dt = c.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
    if (dt && (dt.image.width !== tw || dt.image.height !== th)) {
      dt.image.width = tw
      dt.image.height = th
      dt.dispose()
    }
  }

  private syncEdgePass(wPx: number, hPx: number, thicknessScale = 1) {
    const e = this.edgePass
    const s = this.host.getSettings()
    if (!e || !s) return
    const u = (e.material as THREE.ShaderMaterial).uniforms
    u.uResolution.value.set(wPx, hPx)
    u.uOutlineOn.value = s.outline ? 1 : 0
    u.uThickness.value = s.outlineThickness * thicknessScale
    u.uStrength.value = s.outlineStrength
    u.tDepth.value = this.composer?.renderTarget1.depthTexture ?? null
    u.uBgColor.value.copy(srgbComponents(s.background))
    u.uExposure.value = this.host.getRenderer().toneMappingExposure
    u.uEdgeColor.value.copy(srgbComponents(this.host.isLightBackground(s.background) ? '#1f2933' : '#dfe7ee'))
    const cam = this.host.getActiveCamera()
    if (cam === this.host.getOrthoCamera()) {
      const ocam = cam as THREE.OrthographicCamera
      u.uIsOrtho.value = 1
      u.uNear.value = ocam.near
      u.uFar.value = ocam.far
    } else {
      u.uIsOrtho.value = 0
      u.uNear.value = (cam as THREE.PerspectiveCamera).near
      u.uFar.value = (cam as THREE.PerspectiveCamera).far
    }
  }
}

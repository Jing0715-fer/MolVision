// MolVision 选择/预览高亮 Shader、3D 力导向原子标签、测量线与拾取标记控制器（从 engine.ts 抽离）
import * as THREE from 'three'
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'
import type { RepBuild } from './representations'
import { makeTextSprite, disposeSprite } from './textsprite'
import { useMolStore, dataRegistry } from './store'
import type { AtomLabel, Measurement, Settings } from './types'

const UP_VECTOR = new THREE.Vector3(0, 1, 0)

/** 释放选中/预览叠加组内全部几何与材质 */
export function disposeSelectionOverlay(group: THREE.Group): void {
  group.traverse(o => {
    const m = o as THREE.Mesh | THREE.Points | THREE.LineSegments
    if (m.geometry) m.geometry.dispose()
    if (m.material) {
      const mats = Array.isArray(m.material) ? m.material : [m.material]
      for (const mtl of mats) mtl.dispose()
    }
  })
}

export interface AnnotationViewRef {
  group: THREE.Group
  repContainer: THREE.Group
  reps: Map<string, { build: RepBuild }>
  highlight: THREE.Group | null
  preview: THREE.Group | null
  labelGroup: THREE.Group
}

export interface AnnotationHostContext {
  measureGroup: THREE.Group
  pickMarkerGroup: THREE.Group
  getRenderer: () => THREE.WebGLRenderer
  getSettings: () => Settings | null
  getViews: () => Map<string, AnnotationViewRef>
  isLightBackground: (css: string) => boolean
  atomChainGroups: (data: StructureData) => Uint16Array
}

export class EngineAnnotationController {
  /** r112-b 预览聚焦 dim 因子：预览薄纱在场期间全部 rep 材质透明度乘此值 */
  private static readonly PREVIEW_DIM_FACTOR = 0.3

  constructor(private readonly host: AnnotationHostContext) {}

  /** r112-b：预览聚焦 dim 开关——遍历全部结构 reps 的材质做透明度 save/restore */
  private setRepDim(on: boolean): void {
    for (const view of this.host.getViews().values()) {
      for (const rv of view.reps.values()) {
        rv.build.group.traverse(o => {
          const mtl = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
          if (!mtl) return
          const mats = Array.isArray(mtl) ? mtl : [mtl]
          for (const m of mats) {
            if (!m) continue
            if (on) {
              if (m.userData.dim0 !== undefined) continue
              m.userData.dim0 = m.opacity
              m.userData.dimT0 = m.transparent
              m.transparent = true
              m.opacity = m.opacity * EngineAnnotationController.PREVIEW_DIM_FACTOR
            } else {
              const o0 = m.userData.dim0 as number | undefined
              if (o0 === undefined) continue
              m.opacity = o0
              m.transparent = m.userData.dimT0 as boolean
              delete m.userData.dim0
              delete m.userData.dimT0
            }
          }
        })
      }
    }
  }

  /** 跨结构清旧 preview（hover 切节/切结构时上一预览不留残影） */
  private clearPreviewMeshes(): void {
    for (const view of this.host.getViews().values()) {
      if (!view.preview) continue
      view.repContainer.remove(view.preview)
      disposeSelectionOverlay(view.preview)
      view.preview = null
    }
  }

  /** 生成统一的「每个选中原子高对比圆点 + 原子间化学键连线」高亮 */
  private buildSelectionOverlay(
    data: StructureData,
    indices: number[],
    isLightBg: boolean,
    isPreview: boolean,
  ): THREE.Group {
    const group = new THREE.Group()
    const n = indices.length
    const pos = data.atoms.positions
    const dpr = Math.min(this.host.getRenderer().getPixelRatio(), 2)
    const order = isPreview ? 7 : 6

    const primaryHex = isPreview
      ? (isLightBg ? 0x0d9488 : 0x2dd4bf)
      : (isLightBg ? 0xea580c : 0xfbbf24)
    const rimHex = isPreview
      ? (isLightBg ? 0xffffff : 0x0f766e)
      : (isLightBg ? 0xffffff : 0x78350f)
    const outerEdgeHex = isPreview
      ? (isLightBg ? 0x0f766e : 0x99f6e4)
      : (isLightBg ? 0x9a3412 : 0xfef08a)

    // 1) 构建 O(1) 选择集位图并收集选中原子之间的全部化学键
    const selMask = new Uint8Array(data.atoms.count)
    for (let k = 0; k < n; k++) selMask[indices[k]] = 1

    const bonds = data.bonds
    const bondPairs: number[] = []
    for (let bi = 0; bi < bonds.count; bi++) {
      const a = bonds.a[bi]
      const b = bonds.b[bi]
      if (selMask[a] && selMask[b]) {
        bondPairs.push(a, b)
      }
    }
    const bondCount = bondPairs.length >> 1

    // 2) 原子间化学键连线
    if (bondCount > 0) {
      if (n <= 80 && bondCount <= 160) {
        const cylGeo = new THREE.CylinderGeometry(0.11, 0.11, 1, 8, 1)
        const cylMat = new THREE.MeshBasicMaterial({
          color: primaryHex,
          transparent: true,
          opacity: isPreview ? 0.92 : 0.88,
          depthWrite: false,
        })
        const sticks = new THREE.InstancedMesh(cylGeo, cylMat, bondCount)
        const m = new THREE.Matrix4()
        const q = new THREE.Quaternion()
        const s = new THREE.Vector3()
        const pa = new THREE.Vector3()
        const pb = new THREE.Vector3()
        const mid = new THREE.Vector3()
        const dir = new THREE.Vector3()
        for (let k = 0; k < bondCount; k++) {
          const a = bondPairs[k * 2]
          const b = bondPairs[k * 2 + 1]
          pa.set(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2])
          pb.set(pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2])
          dir.subVectors(pb, pa)
          const len = dir.length()
          if (len < 1e-4) continue
          mid.addVectors(pa, pb).multiplyScalar(0.5)
          dir.divideScalar(len)
          q.setFromUnitVectors(UP_VECTOR, dir)
          s.set(1, len, 1)
          m.compose(mid, q, s)
          sticks.setMatrixAt(k, m)
        }
        sticks.instanceMatrix.needsUpdate = true
        sticks.renderOrder = order
        group.add(sticks)
      } else {
        const lineVerts = new Float32Array(bondCount * 6)
        for (let k = 0; k < bondCount; k++) {
          const a = bondPairs[k * 2]
          const b = bondPairs[k * 2 + 1]
          lineVerts[k * 6] = pos[a * 3]
          lineVerts[k * 6 + 1] = pos[a * 3 + 1]
          lineVerts[k * 6 + 2] = pos[a * 3 + 2]
          lineVerts[k * 6 + 3] = pos[b * 3]
          lineVerts[k * 6 + 4] = pos[b * 3 + 1]
          lineVerts[k * 6 + 5] = pos[b * 3 + 2]
        }
        const lineGeo = new THREE.BufferGeometry()
        lineGeo.setAttribute('position', new THREE.BufferAttribute(lineVerts, 3))
        const lineAlpha = n <= 1500 ? (isLightBg ? 0.72 : 0.68) : (isLightBg ? 0.48 : 0.45)
        const lineMat = new THREE.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          depthTest: true,
          uniforms: {
            uColor: { value: new THREE.Color(primaryHex) },
            uZBias: { value: 1.3 },
            uAlpha: { value: isPreview ? Math.min(0.9, lineAlpha + 0.12) : lineAlpha },
          },
          vertexShader: /* glsl */ `
            uniform float uZBias;
            void main() {
              vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
              mvPos.z = min(mvPos.z + uZBias, -1.0);
              gl_Position = projectionMatrix * mvPos;
            }
          `,
          fragmentShader: /* glsl */ `
            uniform vec3 uColor;
            uniform float uAlpha;
            void main() {
              gl_FragColor = vec4(uColor, uAlpha);
            }
          `,
        })
        const lines = new THREE.LineSegments(lineGeo, lineMat)
        lines.renderOrder = order
        group.add(lines)
      }
    } else if (n <= 24) {
      // 无化学键的孤立原子/金属离子（如 K+）：补充轻量 Fresnel 轮廓环便于一眼定位
      const geo = new THREE.SphereGeometry(1, 18, 12)
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.FrontSide,
        uniforms: {
          uColor: { value: new THREE.Color(primaryHex) },
          uRimColor: { value: new THREE.Color(outerEdgeHex) },
        },
        vertexShader: /* glsl */ `
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          void main() {
            vec4 localPos = vec4(position, 1.0);
            #ifdef USE_INSTANCING
              vec4 mvPos = modelViewMatrix * instanceMatrix * localPos;
              vNormalView = normalize(normalMatrix * mat3(instanceMatrix) * normal);
            #else
              vec4 mvPos = modelViewMatrix * localPos;
              vNormalView = normalize(normalMatrix * normal);
            #endif
            vViewPos = -mvPos.xyz;
            gl_Position = projectionMatrix * mvPos;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor;
          uniform vec3 uRimColor;
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          void main() {
            vec3 n = normalize(vNormalView);
            vec3 v = normalize(vViewPos);
            float fresnel = pow(1.0 - clamp(abs(dot(n, v)), 0.0, 1.0), 1.8);
            float alpha = mix(0.05, 0.92, smoothstep(0.06, 0.86, fresnel));
            gl_FragColor = vec4(mix(uColor, uRimColor, fresnel * 0.45), alpha);
          }
        `,
      })
      const mesh = new THREE.InstancedMesh(geo, mat, n)
      const m = new THREE.Matrix4()
      for (let k = 0; k < n; k++) {
        const i = indices[k]
        const r = elementInfo(data.atoms.elements[i]).vdw * 1.1 + 0.16
        m.makeScale(r, r, r)
        m.setPosition(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
        mesh.setMatrixAt(k, m)
      }
      mesh.instanceMatrix.needsUpdate = true
      mesh.renderOrder = order
      group.add(mesh)
    }

    // 3) 每个选中原子显示视角前移的高对比圆点（点径随选择规模自适应）
    const ptsPos = new Float32Array(n * 3)
    for (let k = 0; k < n; k++) {
      const i = indices[k]
      ptsPos[k * 3] = pos[i * 3]
      ptsPos[k * 3 + 1] = pos[i * 3 + 1]
      ptsPos[k * 3 + 2] = pos[i * 3 + 2]
    }
    const ptsGeo = new THREE.BufferGeometry()
    ptsGeo.setAttribute('position', new THREE.BufferAttribute(ptsPos, 3))

    const sizeScale = n <= 80 ? 420 : n <= 1500 ? 300 : 220
    const minPx = n <= 80 ? 7.0 : n <= 1500 ? 5.0 : 3.6
    const maxPx = n <= 80 ? 12.5 : n <= 1500 ? 8.8 : 6.2

    const ptsMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uColor: { value: new THREE.Color(primaryHex) },
        uHaloColor: { value: new THREE.Color(rimHex) },
        uEdgeColor: { value: new THREE.Color(outerEdgeHex) },
        uZBias: { value: 1.6 },
        uScale: { value: sizeScale * dpr },
        uMinPx: { value: minPx * dpr },
        uMaxPx: { value: maxPx * dpr },
        uAlpha: { value: n <= 1500 ? 0.96 : 0.88 },
      },
      vertexShader: /* glsl */ `
        uniform float uZBias;
        uniform float uScale;
        uniform float uMinPx;
        uniform float uMaxPx;
        void main() {
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          mvPos.z = min(mvPos.z + uZBias, -1.0);
          float dist = max(1.0, -mvPos.z);
          gl_PointSize = clamp(uScale / dist, uMinPx, uMaxPx);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform vec3 uHaloColor;
        uniform vec3 uEdgeColor;
        uniform float uAlpha;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv);
          if (d > 0.5) discard;
          float alpha = 1.0 - smoothstep(0.43, 0.5, d);
          float innerRing = smoothstep(0.25, 0.31, d) * (1.0 - smoothstep(0.37, 0.43, d));
          float outerRing = smoothstep(0.37, 0.44, d);
          vec3 col = mix(uColor, uHaloColor, innerRing * 0.90);
          col = mix(col, uEdgeColor, outerRing * 0.85);
          gl_FragColor = vec4(col, alpha * uAlpha);
        }
      `,
    })
    const pts = new THREE.Points(ptsGeo, ptsMat)
    pts.renderOrder = order + 1
    group.add(pts)

    return group
  }

  /** r111-b：报告节 hover 瞬时预览——青色锐利脊线/点阵标亮 + rep 降透明度聚焦 */
  previewHighlight(structureId: string, indices: number[]): void {
    this.clearPreviewMeshes()
    this.setRepDim(false)
    if (!indices.length || indices.length > 40000) return
    const view = this.host.getViews().get(structureId)
    const data = dataRegistry.get(structureId)
    if (!view || !data) return
    const isLight = this.host.isLightBackground(this.host.getSettings()?.background ?? '#0b1017')
    const overlay = this.buildSelectionOverlay(data, indices, isLight, true)
    view.preview = overlay
    view.repContainer.add(overlay)
    this.setRepDim(true)
  }

  /** r111-b：清除 hover 预览并复位 rep dim */
  clearPreviewHighlight(): void {
    this.clearPreviewMeshes()
    this.setRepDim(false)
  }

  updateHighlight(view: AnnotationViewRef, data: StructureData, indices: number[]): void {
    if (view.highlight) {
      view.repContainer.remove(view.highlight)
      disposeSelectionOverlay(view.highlight)
      view.highlight = null
    }
    if (indices.length === 0 || indices.length > 40000) return
    const isLight = this.host.isLightBackground(this.host.getSettings()?.background ?? '#0b1017')
    const overlay = this.buildSelectionOverlay(data, indices, isLight, false)
    view.highlight = overlay
    view.repContainer.add(overlay)
  }

  /** 清空单个结构 view 上的 labelGroup（Sprite 与引导线） */
  disposeViewLabels(view: AnnotationViewRef): void {
    for (const child of [...view.labelGroup.children]) {
      view.labelGroup.remove(child)
      if ((child as THREE.Sprite).isSprite) {
        disposeSprite(child as THREE.Sprite)
      } else {
        const l = child as THREE.Line
        l.geometry?.dispose()
        ;(l.material as THREE.Material)?.dispose()
      }
    }
  }

  updateLabels(labels: AtomLabel[]): void {
    const views = this.host.getViews()
    for (const view of views.values()) {
      this.disposeViewLabels(view)
    }
    type PlacedLabel = {
      label: AtomLabel
      view: AnnotationViewRef
      h: number
      anchor: THREE.Vector3
      pos: THREE.Vector3
    }
    const placed: PlacedLabel[] = []
    const structures = useMolStore.getState().structures
    for (const label of labels) {
      const data = dataRegistry.get(label.structureId)
      const view = views.get(label.structureId)
      if (!data || !view) continue
      if (!view.group.visible) continue
      const entry = structures.find(x => x.id === label.structureId)
      if (entry?.hiddenChains?.length && entry.hiddenChains.includes(this.host.atomChainGroups(data)[label.atomIdx])) continue
      const h = Math.max(1.4, Math.min(5, data.bbox.radius * 0.055))
      const ax = data.atoms.positions[label.atomIdx * 3]
      const ay = data.atoms.positions[label.atomIdx * 3 + 1]
      const az = data.atoms.positions[label.atomIdx * 3 + 2]
      const anchor = new THREE.Vector3(ax, ay, az)
      const out = new THREE.Vector3(ax - data.bbox.center[0], ay - data.bbox.center[1], az - data.bbox.center[2])
      if (out.lengthSq() > 1e-4) out.normalize().multiplyScalar(h * 0.45)
      else out.set(0, 0, 0)
      const pos = anchor.clone().add(out)
      pos.y += h * 0.65
      placed.push({ label, view, h, anchor, pos })
    }

    // 迭代 3D 排斥 + 锚点弹性牵引（避免邻近残基标签互相遮挡）
    const delta = new THREE.Vector3()
    for (let iter = 0; iter < 14 && placed.length > 1; iter++) {
      for (let i = 0; i < placed.length; i++) {
        const a = placed[i]
        for (let j = i + 1; j < placed.length; j++) {
          const b = placed[j]
          delta.subVectors(b.pos, a.pos)
          const dist = delta.length()
          const minDist = (a.h + b.h) * 1.05
          if (dist < minDist) {
            if (dist < 1e-4) delta.set(1, 0.4, 0.2).normalize()
            else delta.divideScalar(dist)
            const push = (minDist - dist) * 0.52
            a.pos.addScaledVector(delta, -push)
            b.pos.addScaledVector(delta, push)
          }
        }
        delta.subVectors(a.anchor, a.pos)
        const dAnchor = delta.length()
        const maxR = a.h * 4.2
        if (dAnchor > maxR) {
          a.pos.addScaledVector(delta, (dAnchor - maxR) / dAnchor)
        } else if (dAnchor > a.h * 0.7) {
          a.pos.addScaledVector(delta, 0.05)
        }
      }
    }

    for (const item of placed) {
      const sprite = makeTextSprite(item.label.text, item.h, { color: '#f5f7fa', outline: 'rgba(10,12,16,0.85)' })
      sprite.position.copy(item.pos)
      item.view.labelGroup.add(sprite)
      if (item.pos.distanceTo(item.anchor) > item.h * 0.95) {
        const geo = new THREE.BufferGeometry().setFromPoints([item.anchor, item.pos])
        const mat = new THREE.LineBasicMaterial({ color: 0xcbd5e1, transparent: true, opacity: 0.72 })
        const line = new THREE.Line(geo, mat)
        item.view.labelGroup.add(line)
      }
    }
  }

  private clearMeasurementsGroup(): void {
    for (const child of [...this.host.measureGroup.children]) {
      this.host.measureGroup.remove(child)
      if ((child as THREE.Sprite).isSprite) disposeSprite(child as THREE.Sprite)
      else {
        const m = child as THREE.Mesh
        m.geometry?.dispose()
        ;(m.material as THREE.Material)?.dispose()
      }
    }
  }

  updateMeasurements(measurements: Measurement[]): void {
    this.clearMeasurementsGroup()
    for (const meas of measurements) {
      const data = dataRegistry.get(meas.structureId)
      if (!data) continue
      const pos = data.atoms.positions
      const pts = meas.atoms.map(i => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]))
      const colorMap: Record<string, number> = { distance: 0xffd166, angle: 0x4fd1c5, dihedral: 0xc39bd3 }
      const color = colorMap[meas.type]
      const h = Math.max(1.3, Math.min(5, data.bbox.radius * 0.05))
      for (let k = 0; k + 1 < pts.length; k++) {
        const a = pts[k], b = pts[k + 1]
        const dir = new THREE.Vector3().subVectors(b, a)
        const len = dir.length()
        if (len < 1e-4) continue
        const geo = new THREE.CylinderGeometry(0.09, 0.09, len, 8)
        const mat = new THREE.MeshBasicMaterial({ color })
        const mesh = new THREE.Mesh(geo, mat)
        mesh.position.copy(a).addScaledVector(dir, 0.5)
        mesh.quaternion.setFromUnitVectors(UP_VECTOR, dir.clone().normalize())
        this.host.measureGroup.add(mesh)
      }
      const text = meas.type === 'distance'
        ? `${meas.value.toFixed(2)} Å`
        : `${meas.value.toFixed(1)}°`
      const sprite = makeTextSprite(text, h, { color: '#ffffff', outline: 'rgba(10,12,16,0.9)' })
      const center = new THREE.Vector3()
      for (const p of pts) center.add(p)
      center.divideScalar(pts.length)
      sprite.position.copy(center).add(new THREE.Vector3(0, h * 0.8, 0))
      this.host.measureGroup.add(sprite)
    }
  }

  private clearPickMarkersGroup(): void {
    for (const child of [...this.host.pickMarkerGroup.children]) {
      this.host.pickMarkerGroup.remove(child)
      const m = child as THREE.Mesh
      m.geometry?.dispose()
      ;(m.material as THREE.Material)?.dispose()
    }
  }

  updatePickMarkers(picks: { structureId: string; atoms: number[] } | null): void {
    this.clearPickMarkersGroup()
    if (!picks) return
    const data = dataRegistry.get(picks.structureId)
    if (!data) return
    const geo = new THREE.SphereGeometry(0.65, 16, 12)
    const mat = new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.9, depthTest: false })
    for (const i of picks.atoms) {
      const mesh = new THREE.Mesh(geo, mat)
      mesh.position.set(data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2])
      mesh.renderOrder = 15
      this.host.pickMarkerGroup.add(mesh)
    }
  }

  dispose(): void {
    this.clearMeasurementsGroup()
    this.clearPickMarkersGroup()
  }
}

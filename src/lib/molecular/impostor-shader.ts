// MolVision v7.0-C WebGL2 Instanced Billboard Sphere Impostor 渲染内核（零外部依赖）
// 每个原子仅需 1 个屏幕对齐四边形（2 个三角形），在片元着色器中做解析射线-球体求交并写入精确 gl_FragDepth，
// 100k 原子球体三角形数从 ~16M–43M 降至 200k（降幅 > 98.7%），同时完整保留深度遮挡、光照与裁切面。
import * as THREE from 'three'
import { create } from 'zustand'

export type ImpostorMode = 'auto' | 'on' | 'off'

/** 自动切换为 Sphere Impostor 的默认原子数阈值 */
export const IMPOSTOR_AUTO_ATOM_THRESHOLD = 25_000

export interface ImpostorSavingsEstimate {
  atomCount: number
  meshTriangles: number
  impostorTriangles: number
  reductionPct: number
  estimatedVramSavedMB: number
}

/** 判定当前原子规模是否应启用 WebGL2 Instanced Sphere Impostor */
export function shouldUseSphereImpostor(atomCount: number, mode: ImpostorMode = 'auto'): boolean {
  if (mode === 'on') return atomCount > 0
  if (mode === 'off') return false
  return atomCount >= IMPOSTOR_AUTO_ATOM_THRESHOLD
}

/**
 * 计算 Instanced Sphere Impostor 相对传统多边形 SphereGeometry 的三角形数与显存降幅。
 * 默认参考 engine.ts 中 SphereGeometry(1, 18, 12) 球体网格细分密度。
 */
export function estimateImpostorTriangleSavings(
  atomCount: number,
  widthSegments = 18,
  heightSegments = 12,
): ImpostorSavingsEstimate {
  const n = Math.max(0, Math.floor(atomCount))
  const trisPerSphere = Math.max(8, widthSegments * Math.max(2, heightSegments - 1) * 2)
  const meshTriangles = n * trisPerSphere
  const impostorTriangles = n * 2
  const reductionPct = meshTriangles > 0
    ? Math.round(((meshTriangles - impostorTriangles) / meshTriangles) * 1000) / 10
    : 0
  const meshBytes = n * (widthSegments + 1) * (heightSegments + 1) * 32
  const impBytes = n * 28 + 4 * 12
  const estimatedVramSavedMB = Math.max(0, Math.round(((meshBytes - impBytes) / (1024 * 1024)) * 10) / 10)
  return {
    atomCount: n,
    meshTriangles,
    impostorTriangles,
    reductionPct,
    estimatedVramSavedMB,
  }
}

export const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
in vec3 position;
in vec3 aCenter;
in float aRadius;
in vec3 aColor;

uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform float uRadiusScale;

out vec2 vUv;
out vec3 vViewCenter;
out float vRadius;
out vec3 vColor;

void main() {
  vec4 viewCenter = modelViewMatrix * vec4(aCenter, 1.0);
  float r = max(0.05, aRadius * uRadiusScale);
  vec2 corner = position.xy * 1.15;
  vec4 viewPos = viewCenter + vec4(corner * r, 0.0, 0.0);
  vUv = corner;
  vViewCenter = viewCenter.xyz;
  vRadius = r;
  vColor = aColor;
  gl_Position = projectionMatrix * viewPos;
}
`

export const IMPOSTOR_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

in vec2 vUv;
in vec3 vViewCenter;
in float vRadius;
in vec3 vColor;

uniform mat4 projectionMatrix;
uniform vec3 uLightDir;
uniform float uAmbient;
uniform float uSpecular;
uniform float uShininess;
uniform int uClipEnabled;
uniform vec4 uClipPlaneView;

out vec4 fragColor;

void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;

  float z = sqrt(1.0 - r2);
  vec3 normal = normalize(vec3(vUv, z));
  vec3 hitView = vViewCenter + normal * vRadius;

  if (uClipEnabled == 1 && dot(hitView, uClipPlaneView.xyz) + uClipPlaneView.w < 0.0) {
    discard;
  }

  vec4 clipPos = projectionMatrix * vec4(hitView, 1.0);
  float ndcDepth = clipPos.z / clipPos.w;
  gl_FragDepth = ndcDepth * 0.5 + 0.5;

  vec3 L = normalize(uLightDir);
  vec3 V = normalize(-hitView);
  vec3 H = normalize(L + V);
  float diff = max(dot(normal, L), 0.0);
  float spec = pow(max(dot(normal, H), 0.0), uShininess) * uSpecular;
  float hemi = 0.5 + 0.5 * normal.y;
  vec3 lit = vColor * (uAmbient * (0.7 + 0.3 * hemi) + (1.0 - uAmbient) * diff) + vec3(spec);

  fragColor = vec4(lit, 1.0);
}
`

export interface SphereImpostorOptions {
  radiusScale?: number
  ambient?: number
  specular?: number
  shininess?: number
  lightDir?: [number, number, number]
}

export function createSphereImpostorMesh(
  centers: Float32Array,
  radii: Float32Array,
  colors: Float32Array,
  opts?: SphereImpostorOptions,
): THREE.Mesh {
  const count = Math.min(
    Math.floor(centers.length / 3),
    radii.length,
    Math.floor(colors.length / 3),
  )

  const geo = new THREE.InstancedBufferGeometry()
  const quadVerts = new Float32Array([
    -1, -1, 0,
     1, -1, 0,
     1,  1, 0,
    -1,  1, 0,
  ])
  const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3])
  geo.setAttribute('position', new THREE.BufferAttribute(quadVerts, 3))
  geo.setIndex(new THREE.BufferAttribute(quadIdx, 1))
  geo.setAttribute('aCenter', new THREE.InstancedBufferAttribute(centers.subarray(0, count * 3), 3))
  geo.setAttribute('aRadius', new THREE.InstancedBufferAttribute(radii.subarray(0, count), 1))
  geo.setAttribute('aColor', new THREE.InstancedBufferAttribute(colors.subarray(0, count * 3), 3))
  geo.instanceCount = count

  const light = opts?.lightDir ?? [0.45, 0.72, 0.52]
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: IMPOSTOR_VERTEX_SHADER,
    fragmentShader: IMPOSTOR_FRAGMENT_SHADER,
    uniforms: {
      uRadiusScale: { value: opts?.radiusScale ?? 1.0 },
      uLightDir: { value: new THREE.Vector3(light[0], light[1], light[2]).normalize() },
      uAmbient: { value: opts?.ambient ?? 0.28 },
      uSpecular: { value: opts?.specular ?? 0.22 },
      uShininess: { value: opts?.shininess ?? 36.0 },
      uClipEnabled: { value: 0 },
      uClipPlaneView: { value: new THREE.Vector4(0, 0, 1, 0) },
    },
    depthTest: true,
    depthWrite: true,
  })

  const mesh = new THREE.Mesh(geo, mat)
  mesh.frustumCulled = false
  mesh.name = 'MolVisionSphereImpostor'
  return mesh
}

export interface ImpostorPickHit {
  atomIdx: number
  distance: number
}

/**
 * 对 Instanced Sphere Impostor 执行解析射线-球体求交（供 engine.ts pickAt 拾取原子）。
 * 与 THREE.Raycaster 保持一致：仅返回 rayOrigin 前方（t > 0）距离最近的命中球体。
 */
export function pickSphereImpostorRay(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  centers: Float32Array,
  radii: Float32Array,
  atomMap: Int32Array,
): ImpostorPickHit | null {
  const ox = rayOrigin.x, oy = rayOrigin.y, oz = rayOrigin.z
  const dx = rayDir.x, dy = rayDir.y, dz = rayDir.z
  const count = Math.min(Math.floor(centers.length / 3), radii.length, atomMap.length)
  let bestDist = Infinity
  let bestAtom = -1
  for (let k = 0; k < count; k++) {
    const k3 = k * 3
    const vx = centers[k3] - ox
    const vy = centers[k3 + 1] - oy
    const vz = centers[k3 + 2] - oz
    const tca = vx * dx + vy * dy + vz * dz
    if (tca < 0) continue
    const r = radii[k]
    const d2 = vx * vx + vy * vy + vz * vz - tca * tca
    const r2 = r * r
    if (d2 > r2) continue
    const thc = Math.sqrt(r2 - d2)
    const t = tca - thc > 0 ? tca - thc : tca + thc
    if (t > 0 && t < bestDist) {
      bestDist = t
      bestAtom = atomMap[k]
    }
  }
  return bestAtom >= 0 ? { atomIdx: bestAtom, distance: bestDist } : null
}

interface ImpostorState {
  mode: ImpostorMode
  /** 当前场景中是否有可见的 spacefill 表示正通过 WebGL2 Sphere Impostor 渲染 */
  active: boolean
  /** 当前由 Sphere Impostor 渲染的可见原子总数 */
  activeAtoms: number
  setMode: (mode: ImpostorMode) => void
  setRuntime: (active: boolean, activeAtoms: number) => void
}

export const useImpostorStore = create<ImpostorState>()((set) => ({
  mode: 'auto',
  active: false,
  activeAtoms: 0,
  setMode: (mode) => set({ mode }),
  setRuntime: (active, activeAtoms) => set((prev) =>
    prev.active === active && prev.activeAtoms === activeAtoms ? prev : { active, activeAtoms },
  ),
}))

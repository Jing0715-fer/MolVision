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

export const IMPOSTOR_AUTO_BOND_THRESHOLD = 15_000

export interface CylinderImpostorSavingsEstimate {
  bondCount: number
  meshTriangles: number
  impostorTriangles: number
  reductionPct: number
  estimatedVramSavedMB: number
}

/** 判定当前共价键规模是否应启用 WebGL2 Instanced Cylinder Impostor */
export function shouldUseCylinderImpostor(bondCount: number, mode: ImpostorMode = 'auto'): boolean {
  if (mode === 'on') return bondCount > 0
  if (mode === 'off') return false
  return bondCount >= IMPOSTOR_AUTO_BOND_THRESHOLD
}

/**
 * 计算 Instanced Cylinder Impostor 相对传统双半键 CylinderGeometry 的三角形数与显存降幅。
 * 默认参考 representations.ts buildSticks 中等质量（10 径向分段 × 2 半键 = 40 三角形/键）。
 */
export function estimateCylinderImpostorTriangleSavings(
  bondCount: number,
  radialSegments = 10,
): CylinderImpostorSavingsEstimate {
  const n = Math.max(0, Math.floor(bondCount))
  const trisPerBond = Math.max(8, radialSegments * 4)
  const meshTriangles = n * trisPerBond
  const impostorTriangles = n * 2
  const reductionPct = meshTriangles > 0
    ? Math.round(((meshTriangles - impostorTriangles) / meshTriangles) * 1000) / 10
    : 0
  // 传统双半键 InstancedMesh：2 个 4x4 矩阵(128B) + 2 个颜色(24B) + 共享几何顶点
  // Cylinder Impostor：posA(12) + posB(12) + radius(4) + colorA(12) + colorB(12) = 52B/键
  const meshBytes = n * 152 + (radialSegments + 1) * 2 * 32
  const impBytes = n * 52 + 4 * 12
  const estimatedVramSavedMB = Math.max(0, Math.round(((meshBytes - impBytes) / (1024 * 1024)) * 10) / 10)
  return {
    bondCount: n,
    meshTriangles,
    impostorTriangles,
    reductionPct,
    estimatedVramSavedMB,
  }
}

export const CYLINDER_IMPOSTOR_VERTEX_SHADER = /* glsl */ `
in vec3 position;
in vec3 aPosA;
in vec3 aPosB;
in float aRadius;
in vec3 aColorA;
in vec3 aColorB;

uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
uniform float uRadiusScale;

out vec3 vFragViewPos;
out vec3 vViewA;
out vec3 vViewAxis;
out float vLen;
out float vRadius;
out vec3 vColorA;
out vec3 vColorB;

void main() {
  vec3 viewA = (modelViewMatrix * vec4(aPosA, 1.0)).xyz;
  vec3 viewB = (modelViewMatrix * vec4(aPosB, 1.0)).xyz;
  vec3 center = 0.5 * (viewA + viewB);
  vec3 delta = viewB - viewA;
  float len = length(delta);
  vec3 axis = len > 1e-6 ? delta / len : vec3(0.0, 1.0, 0.0);
  float r = max(0.02, aRadius * uRadiusScale);
  float halfLen = 0.5 * len;

  bool isOrtho = projectionMatrix[3][3] > 0.5;
  float centerDist = length(center);
  vec3 viewDir = isOrtho ? vec3(0.0, 0.0, 1.0) : (centerDist > 1e-5 ? -center / centerDist : vec3(0.0, 0.0, 1.0));

  vec3 side = cross(viewDir, axis);
  if (dot(side, side) < 1e-5) {
    side = cross(viewDir, abs(viewDir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0));
  }
  side = normalize(side);
  vec3 ortho2 = normalize(cross(side, viewDir));

  float projHalfLen = halfLen * abs(dot(axis, ortho2));
  float zShift = halfLen * abs(dot(axis, viewDir)) + r;
  if (!isOrtho) {
    zShift = min(zShift, max(0.0, centerDist - 0.15));
  }

  vec3 quadViewPos = center
    + viewDir * zShift
    + side * (position.x * r * 1.25)
    + ortho2 * (position.y * (projHalfLen + r) * 1.15);

  vFragViewPos = quadViewPos;
  vViewA = viewA;
  vViewAxis = axis;
  vLen = len;
  vRadius = r;
  vColorA = aColorA;
  vColorB = aColorB;
  gl_Position = projectionMatrix * vec4(quadViewPos, 1.0);
}
`

export const CYLINDER_IMPOSTOR_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

in vec3 vFragViewPos;
in vec3 vViewA;
in vec3 vViewAxis;
in float vLen;
in float vRadius;
in vec3 vColorA;
in vec3 vColorB;

uniform mat4 projectionMatrix;
uniform vec3 uLightDir;
uniform float uAmbient;
uniform float uSpecular;
uniform float uShininess;
uniform int uClipEnabled;
uniform vec4 uClipPlaneView;

out vec4 fragColor;

void main() {
  bool isOrtho = projectionMatrix[3][3] > 0.5;
  vec3 rayO = isOrtho ? vec3(vFragViewPos.xy, 0.0) : vec3(0.0);
  vec3 rayD = isOrtho ? vec3(0.0, 0.0, -1.0) : normalize(vFragViewPos);

  vec3 oc = rayO - vViewA;
  float dDotA = dot(rayD, vViewAxis);
  float ocDotA = dot(oc, vViewAxis);
  vec3 dPerp = rayD - dDotA * vViewAxis;
  vec3 ocPerp = oc - ocDotA * vViewAxis;

  float a = dot(dPerp, dPerp);
  float b = dot(ocPerp, dPerp);
  float c = dot(ocPerp, ocPerp) - vRadius * vRadius;
  float disc = b * b - a * c;

  float bestT = 1e20;
  vec3 bestNormal = vec3(0.0, 0.0, 1.0);
  vec3 bestColor = vColorA;
  bool hit = false;

  // 1) 圆柱侧面解析求交
  if (a > 1e-8 && disc >= 0.0) {
    float sqrtDisc = sqrt(disc);
    float tSide = (-b - sqrtDisc) / a;
    if (tSide > 0.0) {
      float h = ocDotA + tSide * dDotA;
      if (h >= 0.0 && h <= vLen) {
        vec3 p = rayO + tSide * rayD;
        if (uClipEnabled == 0 || dot(p, uClipPlaneView.xyz) + uClipPlaneView.w >= 0.0) {
          bestT = tSide;
          bestNormal = normalize((p - vViewA) - vViewAxis * h);
          bestColor = h < 0.5 * vLen ? vColorA : vColorB;
          hit = true;
        }
      }
    }
  }

  // 2) 两端圆形封盖求交（正对键轴或斜视端面时无缝封口）
  if (abs(dDotA) > 1e-6) {
    float tCapA = -ocDotA / dDotA;
    if (tCapA > 0.0 && tCapA < bestT) {
      vec3 p = rayO + tCapA * rayD;
      vec3 dA = p - vViewA;
      if (dot(dA, dA) <= vRadius * vRadius) {
        if (uClipEnabled == 0 || dot(p, uClipPlaneView.xyz) + uClipPlaneView.w >= 0.0) {
          bestT = tCapA;
          bestNormal = dDotA > 0.0 ? -vViewAxis : vViewAxis;
          bestColor = vColorA;
          hit = true;
        }
      }
    }
    float tCapB = (vLen - ocDotA) / dDotA;
    if (tCapB > 0.0 && tCapB < bestT) {
      vec3 p = rayO + tCapB * rayD;
      vec3 dB = p - (vViewA + vViewAxis * vLen);
      if (dot(dB, dB) <= vRadius * vRadius) {
        if (uClipEnabled == 0 || dot(p, uClipPlaneView.xyz) + uClipPlaneView.w >= 0.0) {
          bestT = tCapB;
          bestNormal = dDotA < 0.0 ? vViewAxis : -vViewAxis;
          bestColor = vColorB;
          hit = true;
        }
      }
    }
  }

  if (!hit) discard;

  vec3 hitView = rayO + bestT * rayD;
  vec4 clipPos = projectionMatrix * vec4(hitView, 1.0);
  float ndcDepth = clipPos.z / clipPos.w;
  gl_FragDepth = ndcDepth * 0.5 + 0.5;

  vec3 L = normalize(uLightDir);
  vec3 V = isOrtho ? vec3(0.0, 0.0, 1.0) : normalize(-hitView);
  vec3 H = normalize(L + V);
  float diff = max(dot(bestNormal, L), 0.0);
  float spec = pow(max(dot(bestNormal, H), 0.0), uShininess) * uSpecular;
  float hemi = 0.5 + 0.5 * bestNormal.y;
  vec3 lit = bestColor * (uAmbient * (0.7 + 0.3 * hemi) + (1.0 - uAmbient) * diff) + vec3(spec);

  fragColor = vec4(lit, 1.0);
}
`

export function createCylinderImpostorMesh(
  posA: Float32Array,
  posB: Float32Array,
  radii: Float32Array,
  colorA: Float32Array,
  colorB: Float32Array,
  opts?: SphereImpostorOptions,
): THREE.Mesh {
  const count = Math.min(
    Math.floor(posA.length / 3),
    Math.floor(posB.length / 3),
    radii.length,
    Math.floor(colorA.length / 3),
    Math.floor(colorB.length / 3),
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
  geo.setAttribute('aPosA', new THREE.InstancedBufferAttribute(posA.subarray(0, count * 3), 3))
  geo.setAttribute('aPosB', new THREE.InstancedBufferAttribute(posB.subarray(0, count * 3), 3))
  geo.setAttribute('aRadius', new THREE.InstancedBufferAttribute(radii.subarray(0, count), 1))
  geo.setAttribute('aColorA', new THREE.InstancedBufferAttribute(colorA.subarray(0, count * 3), 3))
  geo.setAttribute('aColorB', new THREE.InstancedBufferAttribute(colorB.subarray(0, count * 3), 3))
  geo.instanceCount = count

  const light = opts?.lightDir ?? [0.45, 0.72, 0.52]
  const mat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: CYLINDER_IMPOSTOR_VERTEX_SHADER,
    fragmentShader: CYLINDER_IMPOSTOR_FRAGMENT_SHADER,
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
    side: THREE.DoubleSide,
  })

  const mesh = new THREE.Mesh(geo, mat)
  mesh.frustumCulled = false
  mesh.name = 'MolVisionCylinderImpostor'
  return mesh
}

/**
 * 对 Instanced Cylinder Impostor 执行解析射线-有限圆柱（含端盖）求交（供 engine-picking.ts 拾取半键对应原子）。
 * 命中位置 h < 0.5*len 返回 atomMapA[k]，否则返回 atomMapB[k]。
 */
export function pickCylinderImpostorRay(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  posA: Float32Array,
  posB: Float32Array,
  radii: Float32Array,
  atomMapA: Int32Array,
  atomMapB: Int32Array,
): ImpostorPickHit | null {
  const ox = rayOrigin.x, oy = rayOrigin.y, oz = rayOrigin.z
  const dx = rayDir.x, dy = rayDir.y, dz = rayDir.z
  const count = Math.min(
    Math.floor(posA.length / 3),
    Math.floor(posB.length / 3),
    radii.length,
    atomMapA.length,
    atomMapB.length,
  )
  let bestDist = Infinity
  let bestAtom = -1

  for (let k = 0; k < count; k++) {
    const k3 = k * 3
    const ax = posA[k3], ay = posA[k3 + 1], az = posA[k3 + 2]
    const bx = posB[k3], by = posB[k3 + 1], bz = posB[k3 + 2]
    const abx = bx - ax, aby = by - ay, abz = bz - az
    const len = Math.hypot(abx, aby, abz)
    if (len < 1e-6) continue
    const invLen = 1 / len
    const ux = abx * invLen, uy = aby * invLen, uz = abz * invLen
    const r = radii[k]
    const r2 = r * r

    const ocx = ox - ax, ocy = oy - ay, ocz = oz - az
    const dDotU = dx * ux + dy * uy + dz * uz
    const ocDotU = ocx * ux + ocy * uy + ocz * uz

    const dpx = dx - dDotU * ux
    const dpy = dy - dDotU * uy
    const dpz = dz - dDotU * uz
    const ocpx = ocx - ocDotU * ux
    const ocpy = ocy - ocDotU * uy
    const ocpz = ocz - ocDotU * uz

    const a = dpx * dpx + dpy * dpy + dpz * dpz
    const b = ocpx * dpx + ocpy * dpy + ocpz * dpz
    const c = ocpx * ocpx + ocpy * ocpy + ocpz * ocpz - r2
    const disc = b * b - a * c

    if (a > 1e-8 && disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / a
      if (t > 0 && t < bestDist) {
        const h = ocDotU + t * dDotU
        if (h >= 0 && h <= len) {
          bestDist = t
          bestAtom = h < 0.5 * len ? atomMapA[k] : atomMapB[k]
        }
      }
    }

    if (Math.abs(dDotU) > 1e-6) {
      const tA = -ocDotU / dDotU
      if (tA > 0 && tA < bestDist) {
        const px = ox + tA * dx - ax
        const py = oy + tA * dy - ay
        const pz = oz + tA * dz - az
        if (px * px + py * py + pz * pz <= r2) {
          bestDist = tA
          bestAtom = atomMapA[k]
        }
      }
      const tB = (len - ocDotU) / dDotU
      if (tB > 0 && tB < bestDist) {
        const px = ox + tB * dx - bx
        const py = oy + tB * dy - by
        const pz = oz + tB * dz - bz
        if (px * px + py * py + pz * pz <= r2) {
          bestDist = tB
          bestAtom = atomMapB[k]
        }
      }
    }
  }

  return bestAtom >= 0 ? { atomIdx: bestAtom, distance: bestDist } : null
}

interface ImpostorState {
  mode: ImpostorMode
  /** 当前场景中是否有可见的 spacefill / sticks / ballstick 正通过 WebGL2 Impostor 渲染 */
  active: boolean
  /** 当前由 Sphere Impostor 渲染的可见原子总数 */
  activeAtoms: number
  /** 当前由 Cylinder Impostor 渲染的可见共价键总数 */
  activeBonds: number
  setMode: (mode: ImpostorMode) => void
  setRuntime: (active: boolean, activeAtoms: number, activeBonds?: number) => void
}

export const useImpostorStore = create<ImpostorState>()((set) => ({
  mode: 'auto',
  active: false,
  activeAtoms: 0,
  activeBonds: 0,
  setMode: (mode) => set({ mode }),
  setRuntime: (active, activeAtoms, activeBonds = 0) => set((prev) =>
    prev.active === active && prev.activeAtoms === activeAtoms && prev.activeBonds === activeBonds
      ? prev
      : { active, activeAtoms, activeBonds },
  ),
}))

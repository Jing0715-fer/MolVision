// MolVision v6.3-A 大复合物 WebGL2 交互动态 LOD、GPU 显存水位评估与超体素密度图降采样策略（零外部依赖）
import { marchingCubes, type McResult } from './marching-cubes'

/** 触发交互期动态 LOD 的原子数阈值（常规大复合物 / 超大复合物） */
export const LOD_LARGE_ATOM_THRESHOLD = 30_000
export const LOD_EXTREME_ATOM_THRESHOLD = 80_000
/** 交互结束后恢复全画质的防抖延迟（ms） */
export const LOD_RESTORE_DELAY_MS = 150
/** 交互期粗粒度等值面降采样体素阈值（> 4M 体素，例如 > 160³） */
export const LOD_MAP_VOXEL_THRESHOLD = 4_000_000

export type InteractiveLodReason = 'none' | 'large-complex' | 'extreme-complex' | 'swipe-dual-pass'

export interface InteractiveLodInput {
  totalAtoms: number
  swipeActive: boolean
  interacting: boolean
  enabled: boolean
  basePixelRatio: number
}

export interface InteractiveLodDecision {
  active: boolean
  suppressPostFx: boolean
  pixelRatioCap: number
  reason: InteractiveLodReason
}

export type GpuPressureLevel = 'ok' | 'elevated' | 'high'

export interface GpuTelemetry {
  fps: number
  frameMs: number
  drawCalls: number
  triangles: number
  geometries: number
  textures: number
  totalAtoms: number
  lodEnabled: boolean
  lodActive: boolean
  lodReason: InteractiveLodReason
  degraded: boolean
  pressure: GpuPressureLevel
}

/**
 * 计算交互期（旋转/平移/缩放）动态 LOD 决策：
 * - 不修改用户持久化设置，仅在拖拽/滚轮窗口内临时关闭后处理（SSAO/Outline）并钳制像素比
 * - 超大复合物（≥80k 原子）像素比钳至 0.75；大复合物（≥30k 原子）或双通道卷帘（Swipe）钳至 1.0
 */
export function evaluateInteractiveLod(input: InteractiveLodInput): InteractiveLodDecision {
  const basePr = Math.max(0.5, Number.isFinite(input.basePixelRatio) ? input.basePixelRatio : 1)
  if (!input.enabled || !input.interacting) {
    return { active: false, suppressPostFx: false, pixelRatioCap: basePr, reason: 'none' }
  }
  if (input.totalAtoms >= LOD_EXTREME_ATOM_THRESHOLD) {
    return {
      active: true,
      suppressPostFx: true,
      pixelRatioCap: Math.min(basePr, 0.75),
      reason: 'extreme-complex',
    }
  }
  if (input.totalAtoms >= LOD_LARGE_ATOM_THRESHOLD) {
    return {
      active: true,
      suppressPostFx: true,
      pixelRatioCap: Math.min(basePr, 1.0),
      reason: 'large-complex',
    }
  }
  if (input.swipeActive) {
    return {
      active: true,
      suppressPostFx: true,
      pixelRatioCap: Math.min(basePr, 1.0),
      reason: 'swipe-dual-pass',
    }
  }
  return { active: false, suppressPostFx: false, pixelRatioCap: basePr, reason: 'none' }
}

/** 根据 Three.js renderer.info 与总原子数评估 GPU 显存与渲染压力等级 */
export function evaluateGpuMemoryPressure(info: {
  geometries: number
  textures: number
  triangles: number
  totalAtoms: number
}): { level: GpuPressureLevel; reason: string } {
  if (info.triangles >= 2_000_000 || info.geometries >= 450 || info.totalAtoms >= 120_000) {
    return {
      level: 'high',
      reason: `tri=${Math.round(info.triangles / 1000)}k, geo=${info.geometries}, atoms=${info.totalAtoms}`,
    }
  }
  if (info.triangles >= 800_000 || info.geometries >= 200 || info.totalAtoms >= LOD_LARGE_ATOM_THRESHOLD) {
    return {
      level: 'elevated',
      reason: `tri=${Math.round(info.triangles / 1000)}k, geo=${info.geometries}, atoms=${info.totalAtoms}`,
    }
  }
  return { level: 'ok', reason: 'nominal' }
}

/** 对规则 3D 标量场按步长 stride 做无分配降采样（用于超大密度图快速等值面预览） */
export function downsampleScalarGrid(
  data: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  stride: number,
): { data: Float32Array; nx: number; ny: number; nz: number; stride: number } {
  const s = Math.max(1, Math.floor(stride))
  if (s <= 1 || nx < 2 || ny < 2 || nz < 2) {
    return { data, nx, ny, nz, stride: 1 }
  }
  const onx = Math.max(2, Math.ceil(nx / s))
  const ony = Math.max(2, Math.ceil(ny / s))
  const onz = Math.max(2, Math.ceil(nz / s))
  const out = new Float32Array(onx * ony * onz)
  const sy = nx
  const sz = nx * ny
  const osy = onx
  const osz = onx * ony
  for (let ok = 0; ok < onz; ok++) {
    const k = Math.min(nz - 1, ok * s)
    for (let oj = 0; oj < ony; oj++) {
      const j = Math.min(ny - 1, oj * s)
      const inOff = k * sz + j * sy
      const outOff = ok * osz + oj * osy
      for (let oi = 0; oi < onx; oi++) {
        const i = Math.min(nx - 1, oi * s)
        out[outOff + oi] = data[inOff + i]
      }
    }
  }
  return { data: out, nx: onx, ny: ony, nz: onz, stride: s }
}

/**
 * 支持超大密度图交互降采样（LOD）的 Marching Cubes 包装：
 * 当 interactive=true 且体素数超过 LOD_MAP_VOXEL_THRESHOLD 时按 stride=2 提取并将顶点坐标按比例还原回原始体素空间。
 */
export function marchingCubesLod(
  data: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  iso: number,
  maxTriangles = 500_000,
  opts?: { interactive?: boolean },
): McResult & { lodStride: number } {
  const voxels = nx * ny * nz
  if (opts?.interactive && voxels > LOD_MAP_VOXEL_THRESHOLD) {
    const ds = downsampleScalarGrid(data, nx, ny, nz, 2)
    const res = marchingCubes(ds.data, ds.nx, ds.ny, ds.nz, iso, maxTriangles)
    const pos = res.positions
    for (let i = 0; i < pos.length; i++) {
      pos[i] *= ds.stride
    }
    return { ...res, lodStride: ds.stride }
  }
  return { ...marchingCubes(data, nx, ny, nz, iso, maxTriangles), lodStride: 1 }
}

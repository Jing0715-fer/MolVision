// Cryo-EM 局部分辨率图（locres.mrc / .ccp4）解析、世界坐标三线性采样、色带映射与状态管理
import { create } from 'zustand'
import * as THREE from 'three'
import type { Ccp4Map } from './ccp4'

export type LocResPalette = 'chimerax' | 'rainbow' | 'viridis' | 'rdbu'

export interface LocResMapData {
  name: string
  dims: [number, number, number]
  data: Float32Array
  origin: [number, number, number]
  voxel: [number, number, number]
  minA: number
  maxA: number
  p5A: number
  p95A: number
  meanA: number
  validVoxels: number
}

/** 局部分辨率色带节点（0 = 高分辨率 / minA，1 = 低分辨率 / maxA） */
export const LOCRES_PALETTES: Record<LocResPalette, { labelZh: string; labelEn: string; stops: [number, string][] }> = {
  // ChimeraX / CryoSPARC 经典蓝→青→白→黄→红
  chimerax: {
    labelZh: 'ChimeraX 蓝红',
    labelEn: 'ChimeraX B→R',
    stops: [
      [0.0, '#1d4ed8'],
      [0.25, '#06b6d4'],
      [0.5, '#f8fafc'],
      [0.75, '#facc15'],
      [1.0, '#dc2626'],
    ],
  },
  rainbow: {
    labelZh: '彩虹谱',
    labelEn: 'Rainbow',
    stops: [
      [0.0, '#2563eb'],
      [0.25, '#06b6d4'],
      [0.5, '#22c55e'],
      [0.75, '#f59e0b'],
      [1.0, '#dc2626'],
    ],
  },
  viridis: {
    labelZh: 'Viridis',
    labelEn: 'Viridis',
    stops: [
      [0.0, '#440154'],
      [0.25, '#3b528b'],
      [0.5, '#21918c'],
      [0.75, '#5ec962'],
      [1.0, '#fde725'],
    ],
  },
  rdbu: {
    labelZh: '青蓝-紫红',
    labelEn: 'Blue-Red',
    stops: [
      [0.0, '#0284c7'],
      [0.5, '#e2e8f0'],
      [1.0, '#e11d48'],
    ],
  },
}

const _c0 = new THREE.Color()
const _c1 = new THREE.Color()

/** 将局部分辨率值（Å）映射为 Three.js 线性空间 RGB（供顶点色缓冲直接写入） */
export function locResToLinearRgb(
  resA: number,
  minA: number,
  maxA: number,
  palette: LocResPalette,
  out: [number, number, number],
): void {
  const span = Math.max(0.05, maxA - minA)
  const t = Math.max(0, Math.min(1, (resA - minA) / span))
  const stops = LOCRES_PALETTES[palette]?.stops ?? LOCRES_PALETTES.chimerax.stops
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, hex0] = stops[i]
    const [t1, hex1] = stops[i + 1]
    if (t <= t1 || i === stops.length - 2) {
      const f = t1 > t0 ? Math.max(0, Math.min(1, (t - t0) / (t1 - t0))) : 0
      _c0.set(hex0)
      _c1.set(hex1)
      _c0.lerp(_c1, f)
      out[0] = _c0.r
      out[1] = _c0.g
      out[2] = _c0.b
      return
    }
  }
  _c0.set(stops[stops.length - 1][1])
  out[0] = _c0.r
  out[1] = _c0.g
  out[2] = _c0.b
}

export function locResCssGradient(palette: LocResPalette): string {
  const stops = LOCRES_PALETTES[palette]?.stops ?? LOCRES_PALETTES.chimerax.stops
  return `linear-gradient(to right, ${stops.map(([t, hex]) => `${hex} ${Math.round(t * 100)}%`).join(', ')})`
}

/** 从解析后的 CCP4/MRC 密度图构建局部分辨率数据结构，过滤背景 0 / 非法哨兵体素 */
export function buildLocResMapData(parsed: Ccp4Map, name: string): LocResMapData {
  const vals = parsed.data
  const samples: number[] = []
  let sum = 0
  let valid = 0
  let minA = Infinity
  let maxA = -Infinity
  const step = Math.max(1, Math.floor(vals.length / 120000))
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i]
    // 典型 CryoSPARC/RELION 有效局部分辨率范围 0.5–45 Å（背景常为 0 或 99/999）
    if (Number.isFinite(v) && v >= 0.5 && v <= 45) {
      valid++
      sum += v
      if (v < minA) minA = v
      if (v > maxA) maxA = v
      if (i % step === 0) samples.push(v)
    }
  }
  if (valid === 0) {
    throw new Error('该 MRC/CCP4 文件中未检测到有效局部分辨率体素（0.5–45 Å）')
  }
  samples.sort((a, b) => a - b)
  const p5A = samples[Math.floor(samples.length * 0.05)] ?? minA
  const p95A = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] ?? maxA
  const M = parsed.orthoCcP4
  const [fx, fy, fz] = parsed.fracOrigin
  const origin: [number, number, number] = [
    M[0] * fx + M[1] * fy + M[2] * fz,
    M[3] * fx + M[4] * fy + M[5] * fz,
    M[6] * fx + M[7] * fy + M[8] * fz,
  ]
  const voxel: [number, number, number] = [
    Math.max(1e-6, parsed.cell[0] * parsed.fracStep[0]),
    Math.max(1e-6, parsed.cell[1] * parsed.fracStep[1]),
    Math.max(1e-6, parsed.cell[2] * parsed.fracStep[2]),
  ]
  return {
    name,
    dims: parsed.dims,
    data: parsed.data,
    origin,
    voxel,
    minA: +minA.toFixed(2),
    maxA: +maxA.toFixed(2),
    p5A: +p5A.toFixed(2),
    p95A: +Math.max(p5A + 0.3, p95A).toFixed(2),
    meanA: +(sum / valid).toFixed(2),
    validVoxels: valid,
  }
}

/** 在世界 Å 坐标处对局部分辨率图执行三线性插值（自动忽略 0/背景体素；越界返回 NaN） */
export function sampleLocResAtWorld(map: LocResMapData, wx: number, wy: number, wz: number): number {
  const [nx, ny, nz] = map.dims
  const fx = (wx - map.origin[0]) / map.voxel[0]
  const fy = (wy - map.origin[1]) / map.voxel[1]
  const fz = (wz - map.origin[2]) / map.voxel[2]
  if (fx < 0 || fy < 0 || fz < 0 || fx > nx - 1 || fy > ny - 1 || fz > nz - 1) return NaN

  const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz)
  const x1 = Math.min(nx - 1, x0 + 1)
  const y1 = Math.min(ny - 1, y0 + 1)
  const z1 = Math.min(nz - 1, z0 + 1)
  const tx = fx - x0, ty = fy - y0, tz = fz - z0
  const d = map.data
  const nxy = nx * ny

  const corners: [number, number][] = [
    [d[x0 + y0 * nx + z0 * nxy], (1 - tx) * (1 - ty) * (1 - tz)],
    [d[x1 + y0 * nx + z0 * nxy], tx * (1 - ty) * (1 - tz)],
    [d[x0 + y1 * nx + z0 * nxy], (1 - tx) * ty * (1 - tz)],
    [d[x1 + y1 * nx + z0 * nxy], tx * ty * (1 - tz)],
    [d[x0 + y0 * nx + z1 * nxy], (1 - tx) * (1 - ty) * tz],
    [d[x1 + y0 * nx + z1 * nxy], tx * (1 - ty) * tz],
    [d[x0 + y1 * nx + z1 * nxy], (1 - tx) * ty * tz],
    [d[x1 + y1 * nx + z1 * nxy], tx * ty * tz],
  ]

  let wSum = 0
  let vSum = 0
  for (let i = 0; i < 8; i++) {
    const val = corners[i][0]
    const w = corners[i][1]
    if (Number.isFinite(val) && val >= 0.5 && val <= 45) {
      vSum += val * w
      wSum += w
    }
  }
  return wSum > 1e-6 ? vSum / wSum : NaN
}

interface LocResStore {
  active: boolean
  busy: boolean
  error: string | null
  mapName: string
  minA: number
  maxA: number
  p5A: number
  p95A: number
  meanA: number
  validVoxels: number
  palette: LocResPalette
  set: (patch: Partial<Omit<LocResStore, 'set' | 'clear'>>) => void
  clear: () => void
}

export const useLocResStore = create<LocResStore>(set => ({
  active: false,
  busy: false,
  error: null,
  mapName: '',
  minA: 2.0,
  maxA: 6.0,
  p5A: 2.0,
  p95A: 6.0,
  meanA: 3.5,
  validVoxels: 0,
  palette: 'chimerax',
  set: patch => set(patch),
  clear: () => set({
    active: false,
    busy: false,
    error: null,
    mapName: '',
    validVoxels: 0,
  }),
}))

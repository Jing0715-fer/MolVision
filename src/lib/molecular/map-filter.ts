// Cryo-EM 密度图实空间近似 B-factor 锐化 / 模糊快速切换引擎（零外部依赖）
// 通过可分离 3D 高斯平滑实现 low-pass blur 与 unsharp-mask sharpen，并缓存原始密度体支持无损复位
import { create } from 'zustand'
import { engineRef } from './store'
import { useMapStore } from './map-store'

export type MapFilterMode = 'raw' | 'sharpen' | 'blur'

interface RawMapSnapshot {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: { a: number; b: number; c: number; alpha: number; beta: number; gamma: number }
  mean: number
  rms: number
  min: number
  max: number
  iso: number
  isoNeg: number
  difference: boolean
  mode: 'surface' | 'mesh' | 'both'
  color: string
  negColor: string
  opacity: number
  visible: boolean
}

let cachedRaw: RawMapSnapshot | null = null

/** 3D 可分离 1-2-1 高斯卷积平滑（O(N) 线性时间，无 FFT 额外依赖） */
function separableBlur3D(src: Float32Array, dims: [number, number, number]): Float32Array {
  const [nx, ny, nz] = dims
  const total = nx * ny * nz
  const tmp1 = new Float32Array(total)
  const tmp2 = new Float32Array(total)
  const dst = new Float32Array(total)
  const sxy = nx * ny

  // X pass
  for (let z = 0; z < nz; z++) {
    const zOff = z * sxy
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx
      for (let x = 0; x < nx; x++) {
        const xm = x > 0 ? x - 1 : 0
        const xp = x + 1 < nx ? x + 1 : nx - 1
        tmp1[yOff + x] = 0.25 * src[yOff + xm] + 0.5 * src[yOff + x] + 0.25 * src[yOff + xp]
      }
    }
  }
  // Y pass
  for (let z = 0; z < nz; z++) {
    const zOff = z * sxy
    for (let y = 0; y < ny; y++) {
      const ym = y > 0 ? y - 1 : 0
      const yp = y + 1 < ny ? y + 1 : ny - 1
      const yOff = zOff + y * nx
      const ymOff = zOff + ym * nx
      const ypOff = zOff + yp * nx
      for (let x = 0; x < nx; x++) {
        tmp2[yOff + x] = 0.25 * tmp1[ymOff + x] + 0.5 * tmp1[yOff + x] + 0.25 * tmp1[ypOff + x]
      }
    }
  }
  // Z pass
  for (let z = 0; z < nz; z++) {
    const zm = z > 0 ? z - 1 : 0
    const zp = z + 1 < nz ? z + 1 : nz - 1
    const zOff = z * sxy
    const zmOff = zm * sxy
    const zpOff = zp * sxy
    for (let i = 0; i < sxy; i++) {
      dst[zOff + i] = 0.25 * tmp2[zmOff + i] + 0.5 * tmp2[zOff + i] + 0.25 * tmp2[zpOff + i]
    }
  }
  return dst
}

function computeStats(grid: Float32Array): { mean: number; rms: number; min: number; max: number } {
  const n = grid.length
  if (n === 0) return { mean: 0, rms: 1, min: 0, max: 0 }
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < n; i++) {
    const v = grid[i]
    sum += v
    if (v < min) min = v
    if (v > max) max = v
  }
  const mean = sum / n
  let sq = 0
  for (let i = 0; i < n; i++) {
    const d = grid[i] - mean
    sq += d * d
  }
  const rms = Math.sqrt(sq / n) || 1
  return { mean, rms, min, max }
}

interface MapFilterState {
  mode: MapFilterMode
  strength: number
  lastMs: number
  apply: (mode: MapFilterMode, strength?: number) => { ok: boolean; ms: number; error?: string }
  resetCache: () => void
}

export const useMapFilterStore = create<MapFilterState>()((set, get) => ({
  mode: 'raw',
  strength: 0.85,
  lastMs: 0,

  resetCache: () => {
    cachedRaw = null
    set({ mode: 'raw', lastMs: 0 })
  },

  apply: (mode, strengthOverride) => {
    const eng = engineRef.current
    const mapStore = useMapStore.getState()
    if (!eng || !mapStore.info) {
      return { ok: false, ms: 0, error: 'No density map loaded' }
    }
    const snap = eng.getMapLayerSnapshot()
    if (!snap) {
      return { ok: false, ms: 0, error: 'Density map snapshot unavailable' }
    }

    const t0 = performance.now()
    const baseName = mapStore.info.name.replace(/\s*\[(?:Sharpen|Blur)\]$/i, '')

    // 若切换到了新的密度图（尺寸或基础名称变化），刷新原始缓存
    if (
      !cachedRaw ||
      cachedRaw.name !== baseName ||
      cachedRaw.grid.length !== snap.grid.length
    ) {
      cachedRaw = {
        name: baseName,
        grid: new Float32Array(snap.grid),
        dims: [snap.dims[0], snap.dims[1], snap.dims[2]],
        fracOrigin: [snap.fracOrigin[0], snap.fracOrigin[1], snap.fracOrigin[2]],
        fracStep: [snap.fracStep[0], snap.fracStep[1], snap.fracStep[2]],
        cell: { ...snap.cell },
        mean: snap.mean,
        rms: snap.rms,
        min: mapStore.info.min,
        max: mapStore.info.max,
        iso: mapStore.info.iso,
        isoNeg: mapStore.info.isoNeg,
        difference: mapStore.info.difference,
        mode: mapStore.info.mode,
        color: mapStore.info.color,
        negColor: mapStore.info.negColor,
        opacity: mapStore.info.opacity,
        visible: mapStore.info.visible,
      }
    }

    const strength = Math.max(0.2, Math.min(2.0, strengthOverride ?? get().strength))
    let nextGrid: Float32Array
    let suffix = ''

    if (mode === 'raw') {
      nextGrid = new Float32Array(cachedRaw.grid)
    } else if (mode === 'blur') {
      nextGrid = separableBlur3D(cachedRaw.grid, cachedRaw.dims)
      if (strength >= 1.1) {
        nextGrid = separableBlur3D(nextGrid, cachedRaw.dims)
      }
      suffix = ' [Blur]'
    } else {
      const blurred = separableBlur3D(cachedRaw.grid, cachedRaw.dims)
      nextGrid = new Float32Array(cachedRaw.grid.length)
      for (let i = 0; i < cachedRaw.grid.length; i++) {
        nextGrid[i] = cachedRaw.grid[i] + strength * (cachedRaw.grid[i] - blurred[i])
      }
      suffix = ' [Sharpen]'
    }

    const st = computeStats(nextGrid)
    eng.setDensityMap({
      name: `${cachedRaw.name}${suffix}`,
      grid: nextGrid,
      dims: cachedRaw.dims,
      fracOrigin: cachedRaw.fracOrigin,
      fracStep: cachedRaw.fracStep,
      cell: cachedRaw.cell,
      mean: st.mean,
      rms: st.rms,
      min: st.min,
      max: st.max,
      difference: mapStore.info.difference,
      iso: mapStore.info.iso,
      isoNeg: mapStore.info.isoNeg,
      mode: mapStore.info.mode,
      color: mapStore.info.color,
      negColor: mapStore.info.negColor,
      opacity: mapStore.info.opacity,
      visible: mapStore.info.visible,
    })

    const ms = Math.round(performance.now() - t0)
    mapStore.setInfo({
      ...mapStore.info,
      name: `${cachedRaw.name}${suffix}`,
      mean: st.mean,
      rms: st.rms,
      min: st.min,
      max: st.max,
      ms,
    })
    set({ mode, strength, lastMs: ms })
    return { ok: true, ms }
  },
}))

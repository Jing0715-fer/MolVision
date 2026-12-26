// MolVision 电子密度图渲染子控制器（从 engine.ts 抽离：单/双等值面、差图、选区裁剪、Color Zone / LocRes 着色、RSCC 与真后台 Worker MC 调度）
import * as THREE from 'three'
import { orthoMatrix, type CrystalCell } from './symmetry'
import { sampleLocResAtWorld, locResToLinearRgb, type LocResMapData, type LocResPalette } from './locres'
import {
  cancelPendingMcJobs,
  clearMcWorkerVolume,
  runProgressiveMarchingCubes,
  runProgressiveMarchingCubesBatch,
  terminateMcWorker,
  type AsyncMcResult,
} from './mc-worker'
import { useMapStore } from './map-store'

/** 电子密度图层状态（由 EngineMapLayerController 持有；UI 经 map-store 镜像） */
export interface MapLayerState {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number; rms: number; min: number; max: number
  /** 等值面级别（σ 单位：绝对值 = mean ± iso·rms） */
  iso: number
  /** 差图负峰独立 σ 级别（正峰=iso；非差图忽略）——对标 PyMOL 双 isolevel 对象 */
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  /** 差图模式（Fo−Fc）：正峰绿 / 负峰红 双等值面（±iso·σ） */
  difference: boolean
  color: string
  /** 差图负峰颜色（仅 difference 时使用） */
  negColor: string
  opacity: number
  visible: boolean
  /** Cryo-EM 双层嵌套等值面：高阈值实心核心（iso）+ 低阈值半透明外包络（outerIso） */
  dualContour: boolean
  outerIso: number
  outerColor: string
  outerOpacity: number
  meshes: THREE.Mesh[]
  wires: THREE.LineSegments[]
  triangles: number
  truncated: boolean
  /** 选区局部裁剪（Zone Carve：仅在目标原子周围 radius Å 内生成等值面/网格） */
  zone: { centers: Float32Array; radius: number; label: string; atomCount: number } | null
  /** ChimeraX 风格按模型/链逐顶点着色（Color Zone） */
  colorZone: {
    centers: Float32Array
    colors: Float32Array
    radius: number
    baseColor: string
    label: string
    atomCount: number
    mode: 'chain' | 'model' | 'custom'
  } | null
  /** Cryo-EM 局部分辨率图（locres.mrc）逐顶点着色 */
  localRes: {
    map: LocResMapData
    minA: number
    maxA: number
    palette: LocResPalette
  } | null
}

export interface DensityMapDef {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number; rms: number; min: number; max: number
  iso?: number
  /** 差图负峰独立 σ（缺省同 iso） */
  isoNeg?: number
  mode?: 'surface' | 'mesh' | 'both'
  difference?: boolean
  color?: string
  negColor?: string
  opacity?: number
  visible?: boolean
  dualContour?: boolean
  outerIso?: number
  outerColor?: string
  outerOpacity?: number
}

export interface MapAppearancePatch {
  iso?: number; isoNeg?: number; mode?: 'surface' | 'mesh' | 'both'
  color?: string; negColor?: string; opacity?: number; visible?: boolean; zoneRadius?: number
  dualContour?: boolean; outerIso?: number; outerColor?: string; outerOpacity?: number
  colorZoneRadius?: number; colorZoneBaseColor?: string
}

export interface MapLayerHostContext {
  mapGroup: THREE.Group
  getClippingPlanes: () => THREE.Plane[]
  isDisposed: () => boolean
  shouldForceProgressive: () => boolean
}

export class EngineMapLayerController {
  private mapLayer: MapLayerState | null = null
  private mapRebuildSeq = 0
  private volumeSeq = 0

  constructor(private readonly host: MapLayerHostContext) {}

  /** 安装/替换密度图层（grid + 晶胞分数几何 → 世界位置由 PDB 正交化矩阵确定） */
  setDensityMap(def: DensityMapDef) {
    this.disposeMapGeometry()
    this.volumeSeq++
    const iso = def.iso ?? (def.difference ? 3 : 2)
    const defaultOuterIso = Math.max(0.4, Math.round(Math.min(iso * 0.5, Math.max(0.4, iso - 0.8)) * 20) / 20)
    this.mapLayer = {
      name: def.name, grid: def.grid, dims: def.dims,
      fracOrigin: def.fracOrigin, fracStep: def.fracStep, cell: def.cell,
      mean: def.mean, rms: def.rms, min: def.min, max: def.max,
      iso,
      isoNeg: def.isoNeg ?? iso,
      mode: def.mode ?? (def.difference ? 'mesh' : 'both'),
      difference: def.difference ?? false,
      color: def.color ?? (def.difference ? '#2e9e44' : '#3d7ab8'),
      negColor: def.negColor ?? '#d64545',
      opacity: def.opacity ?? 0.38, visible: def.visible ?? true,
      dualContour: def.dualContour ?? false,
      outerIso: def.outerIso ?? defaultOuterIso,
      outerColor: def.outerColor ?? '#7dd3fc',
      outerOpacity: def.outerOpacity ?? 0.18,
      meshes: [], wires: [], triangles: 0, truncated: false,
      zone: null,
      colorZone: null,
      localRes: null,
    }
    this.rebuildMapMesh()
  }

  /** 设置或清除密度图选区局部裁剪（Zone Carve：仅显示目标原子周围 radius Å 的密度网格与透明表面） */
  setMapZone(zone: { centers: Float32Array; radius: number; label: string } | null) {
    const l = this.mapLayer
    if (!l) return
    if (!zone || zone.centers.length < 3) {
      if (!l.zone) return
      l.zone = null
    } else {
      l.zone = {
        centers: zone.centers,
        radius: Math.max(1.0, Math.min(25.0, zone.radius)),
        label: zone.label,
        atomCount: Math.floor(zone.centers.length / 3),
      }
    }
    this.volumeSeq++
    this.rebuildMapMesh()
  }

  /** 设置或清除 ChimeraX 风格按模型/链逐顶点着色（Color Zone）——直接刷新顶点色，无需重建等值面 */
  setMapColorZone(cz: {
    centers: Float32Array
    colors: Float32Array
    radius: number
    baseColor: string
    label: string
    mode: 'chain' | 'model' | 'custom'
  } | null) {
    const l = this.mapLayer
    if (!l || l.difference) return
    if (!cz || cz.centers.length < 3) {
      if (!l.colorZone) return
      l.colorZone = null
    } else {
      l.localRes = null
      l.colorZone = {
        centers: cz.centers,
        colors: cz.colors,
        radius: Math.max(1.5, Math.min(15.0, cz.radius)),
        baseColor: cz.baseColor,
        label: cz.label,
        atomCount: Math.floor(cz.centers.length / 3),
        mode: cz.mode,
      }
    }
    this.applyMapColorZoneToAll()
  }

  /** 设置或清除 Cryo-EM 局部分辨率图（locres.mrc）逐顶点着色 */
  setMapLocalResolution(lr: {
    map: LocResMapData
    minA: number
    maxA: number
    palette: LocResPalette
  } | null) {
    const l = this.mapLayer
    if (!l || l.difference) return
    if (!lr) {
      if (!l.localRes) return
      l.localRes = null
    } else {
      l.colorZone = null
      l.localRes = {
        map: lr.map,
        minA: Math.max(0.5, lr.minA),
        maxA: Math.max(lr.minA + 0.1, lr.maxA),
        palette: lr.palette,
      }
    }
    this.applyMapColorZoneToAll()
  }

  /** 调整密度图外观（σ 级别 / 模式 / 颜色 / 不透明度 / 可见性 / 局部裁剪半径 / 双层嵌套包络 / Color Zone） */
  setMapAppearance(patch: MapAppearancePatch) {
    const l = this.mapLayer
    if (!l) return
    let needRebuild = false
    let needRepaintCz = false
    if (patch.iso !== undefined && patch.iso !== l.iso) { l.iso = patch.iso; needRebuild = true }
    if (patch.isoNeg !== undefined && patch.isoNeg !== l.isoNeg) { l.isoNeg = patch.isoNeg; needRebuild = true }
    if (patch.mode !== undefined && patch.mode !== l.mode) { l.mode = patch.mode; needRebuild = true }
    if (patch.dualContour !== undefined && patch.dualContour !== l.dualContour && !l.difference) {
      l.dualContour = patch.dualContour
      needRebuild = true
    }
    if (patch.outerIso !== undefined && Math.abs(patch.outerIso - l.outerIso) > 1e-4) {
      l.outerIso = patch.outerIso
      if (l.dualContour && !l.difference) needRebuild = true
    }
    if (patch.zoneRadius !== undefined && l.zone) {
      const nr = Math.max(1.0, Math.min(25.0, patch.zoneRadius))
      if (Math.abs(nr - l.zone.radius) > 1e-4) { l.zone.radius = nr; needRebuild = true }
    }
    if (patch.colorZoneRadius !== undefined && l.colorZone) {
      const nr = Math.max(1.5, Math.min(15.0, patch.colorZoneRadius))
      if (Math.abs(nr - l.colorZone.radius) > 1e-4) { l.colorZone.radius = nr; needRepaintCz = true }
    }
    if (patch.colorZoneBaseColor !== undefined && l.colorZone && patch.colorZoneBaseColor !== l.colorZone.baseColor) {
      l.colorZone.baseColor = patch.colorZoneBaseColor
      needRepaintCz = true
    }
    if (patch.color !== undefined) l.color = patch.color
    if (patch.negColor !== undefined) l.negColor = patch.negColor
    if (patch.opacity !== undefined) l.opacity = patch.opacity
    if (patch.outerColor !== undefined) {
      l.outerColor = patch.outerColor
      if ((l.colorZone || l.localRes) && l.dualContour) needRepaintCz = true
    }
    if (patch.outerOpacity !== undefined) l.outerOpacity = patch.outerOpacity
    if (patch.visible !== undefined) l.visible = patch.visible
    if (needRebuild) {
      this.rebuildMapMesh()
    } else {
      const hasCz = Boolean((l.colorZone || l.localRes) && !l.difference)
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        const role = (mesh.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        mesh.visible = l.visible && l.mode !== 'mesh'
        const m = mesh.material as THREE.MeshStandardMaterial
        if (role === 'outer') {
          if (!hasCz) m.color.set(l.outerColor)
          m.opacity = l.outerOpacity
          m.transparent = true
          m.depthWrite = false
        } else if (role === 'core') {
          if (!hasCz) m.color.set(l.color)
          m.opacity = l.opacity
          const solid = l.opacity >= 0.92
          m.transparent = l.opacity < 0.99
          m.depthWrite = solid
          m.needsUpdate = true
        } else {
          if (!hasCz) m.color.set(role === 'neg' ? l.negColor : l.color)
          m.opacity = l.opacity
        }
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        const role = (wire.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        wire.visible = l.visible && l.mode !== 'surface'
        if (!hasCz) (wire.material as THREE.LineBasicMaterial).color.set(role === 'neg' ? l.negColor : l.color)
      }
      if (needRepaintCz) this.applyMapColorZoneToAll()
    }
  }

  /** 移除密度图层 */
  removeDensityMap() {
    this.mapRebuildSeq++
    cancelPendingMcJobs()
    clearMcWorkerVolume()
    this.disposeMapGeometry()
    // r98 P0：仅清几何不清 layer 会让整张 CCP4 体数据（最高 256MB）常驻内存，
    // 且残留 layer 上 getMapInfo 返回陈旧信息、setMapAppearance 可从残留 grid 重建出已「移除」的图
    this.mapLayer = null
  }

  /** 引擎销毁时释放密度图几何、Worker 与体数据引用 */
  dispose() {
    this.mapRebuildSeq++
    cancelPendingMcJobs()
    terminateMcWorker()
    this.disposeMapGeometry()
    this.mapLayer = null
  }

  /** 密度图信息（UI 镜像用） */
  getMapInfo() {
    const l = this.mapLayer
    if (!l) return null
    return {
      name: l.name, dims: l.dims, iso: l.iso, isoNeg: l.isoNeg, mode: l.mode, difference: l.difference,
      color: l.color, negColor: l.negColor,
      opacity: l.opacity, visible: l.visible, triangles: l.triangles, truncated: l.truncated,
      dualContour: l.dualContour, outerIso: l.outerIso, outerColor: l.outerColor, outerOpacity: l.outerOpacity,
      mean: l.mean, rms: l.rms, min: l.min, max: l.max, cell: l.cell,
      zone: l.zone ? { radius: l.zone.radius, label: l.zone.label, atomCount: l.zone.atomCount } : null,
      colorZone: l.colorZone
        ? { radius: l.colorZone.radius, label: l.colorZone.label, atomCount: l.colorZone.atomCount, mode: l.colorZone.mode, baseColor: l.colorZone.baseColor }
        : null,
      // 体素尺寸 = 晶轴长 × 分数步长（裁剪后步长不变，不能用 cell/dims）
      voxel: [l.cell.a * l.fracStep[0], l.cell.b * l.fracStep[1], l.cell.c * l.fracStep[2]] as [number, number, number],
    }
  }

  /** 读取当前密度图体素网格快照（供双图差分 Map Diff 与一键还原 Map A 使用） */
  getMapLayerSnapshot() {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    return {
      name: l.name,
      grid: l.grid,
      dims: [...l.dims] as [number, number, number],
      fracOrigin: [...l.fracOrigin] as [number, number, number],
      fracStep: [...l.fracStep] as [number, number, number],
      cell: { ...l.cell },
      mean: l.mean,
      rms: l.rms,
      min: l.min,
      max: l.max,
      iso: l.iso,
      isoNeg: l.isoNeg,
      mode: l.mode,
      difference: l.difference,
      color: l.color,
      negColor: l.negColor,
      opacity: l.opacity,
      visible: l.visible,
    }
  }

  /** 计算当前电子密度图正密度区域（≥ isoSigma σ）的密度加权质心（世界 Å 坐标） */
  getPositiveCentroid(isoSigma?: number): [number, number, number] | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o } = orthoMatrix(l.cell)
    const threshold = l.mean + (isoSigma ?? Math.max(0.5, l.iso)) * (l.rms > 1e-12 ? l.rms : 1)
    const step = Math.max(1, Math.floor(Math.cbrt((nx * ny * nz) / 180000)))
    let sumW = 0
    let cx = 0, cy = 0, cz = 0
    for (let z = 0; z < nz; z += step) {
      const fz = fz0 + z * sz
      for (let y = 0; y < ny; y += step) {
        const fy = fy0 + y * sy
        const row = (z * ny + y) * nx
        for (let x = 0; x < nx; x += step) {
          const val = l.grid[row + x]
          if (val < threshold) continue
          const w = val - threshold + 1e-6
          const fx = fx0 + x * sx
          const px = o[0] * fx + o[1] * fy + o[2] * fz
          const py = o[3] * fx + o[4] * fy + o[5] * fz
          const pz = o[6] * fx + o[7] * fy + o[8] * fz
          cx += px * w
          cy += py * w
          cz += pz * w
          sumW += w
        }
      }
    }
    if (sumW <= 0) return null
    return [cx / sumW, cy / sumW, cz / sumW]
  }

  /**
   * 在当前电子密度图上对一组世界坐标点（Å，交错 [x0,y0,z0, ...]）做三线性插值，
   * 返回每个点对应的归一化 σ 值（(val - mean) / rms）；落在网格包围盒外返回 NaN。
   */
  sampleMapSigmaAtPoints(coords: Float32Array): Float32Array | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const nPts = Math.floor(coords.length / 3)
    const out = new Float32Array(nPts)
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { oi } = orthoMatrix(l.cell)
    const grid = l.grid
    const mean = l.mean
    const invRms = l.rms > 1e-12 ? 1 / l.rms : 1
    const maxX = nx - 1
    const maxY = ny - 1
    const maxZ = nz - 1

    for (let i = 0; i < nPts; i++) {
      const px = coords[i * 3]
      const py = coords[i * 3 + 1]
      const pz = coords[i * 3 + 2]
      const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
      const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
      const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
      if (gx < 0 || gx > maxX || gy < 0 || gy > maxY || gz < 0 || gz > maxZ || !Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) {
        out[i] = Number.NaN
        continue
      }
      const x0 = Math.min(maxX - 1, Math.floor(gx))
      const y0 = Math.min(maxY - 1, Math.floor(gy))
      const z0 = Math.min(maxZ - 1, Math.floor(gz))
      const x1 = Math.min(maxX, x0 + 1)
      const y1 = Math.min(maxY, y0 + 1)
      const z1 = Math.min(maxZ, z0 + 1)
      const tx = gx - x0
      const ty = gy - y0
      const tz = gz - z0
      const row00 = (z0 * ny + y0) * nx
      const row10 = (z0 * ny + y1) * nx
      const row01 = (z1 * ny + y0) * nx
      const row11 = (z1 * ny + y1) * nx
      const c000 = grid[row00 + x0], c100 = grid[row00 + x1]
      const c010 = grid[row10 + x0], c110 = grid[row10 + x1]
      const c001 = grid[row01 + x0], c101 = grid[row01 + x1]
      const c011 = grid[row11 + x0], c111 = grid[row11 + x1]
      const c00 = c000 + (c100 - c000) * tx
      const c10 = c010 + (c110 - c010) * tx
      const c01 = c001 + (c101 - c001) * tx
      const c11 = c011 + (c111 - c011) * tx
      const c0 = c00 + (c10 - c00) * ty
      const c1 = c01 + (c11 - c01) * ty
      const val = c0 + (c1 - c0) * tz
      out[i] = (val - mean) * invRms
    }
    return out
  }

  /**
   * 计算每个残基的局部实空间相关系数（RSCC, Real-Space Correlation Coefficient）：
   * 对每个非水残基的重原子在当前密度图网格中构建局部掩码（距任一重原子 ≤ maskR Å），
   * 用高斯散射模型 ρ_calc(r) = Σ Z_a·exp(-d²/(2σ_g²)) 与实验密度 ρ_obs(r) 计算 Pearson 相关系数。
   */
  computeResidueRscc(
    residues: { start: number; end: number; water: boolean }[],
    positions: Float32Array,
    elements: string[],
    resolution?: number,
  ): Float32Array | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o, oi } = orthoMatrix(l.cell)
    const grid = l.grid
    const mean = l.mean

    const maxVox = Math.max(l.cell.a * sx, l.cell.b * sy, l.cell.c * sz)
    const sigmaG = resolution && resolution > 0
      ? Math.max(0.65, Math.min(1.8, Math.max(resolution * 0.28, maxVox * 0.7)))
      : Math.max(0.75, Math.min(1.8, maxVox * 0.85))
    const inv2s2 = 1 / (2 * sigmaG * sigmaG)
    const maskR = Math.max(2.2, Math.min(3.4, sigmaG * 2.5))
    const maskR2 = maskR * maskR

    const m00 = o[0] * sx, m01 = o[1] * sy, m02 = o[2] * sz, t0 = o[0] * fx0 + o[1] * fy0 + o[2] * fz0
    const m10 = o[3] * sx, m11 = o[4] * sy, m12 = o[5] * sz, t1 = o[3] * fx0 + o[4] * fy0 + o[5] * fz0
    const m20 = o[6] * sx, m21 = o[7] * sy, m22 = o[8] * sz, t2 = o[6] * fx0 + o[7] * fy0 + o[8] * fz0

    const ATOM_Z: Record<string, number> = {
      C: 6, N: 7, O: 8, F: 9, NA: 11, MG: 12, P: 15, S: 16, CL: 17,
      K: 19, CA: 20, MN: 25, FE: 26, CO: 27, NI: 28, CU: 29, ZN: 30, SE: 34, BR: 35, I: 53,
    }

    const out = new Float32Array(residues.length)
    out.fill(Number.NaN)

    const ax: number[] = []
    const ay: number[] = []
    const az: number[] = []
    const aw: number[] = []

    for (let ri = 0; ri < residues.length; ri++) {
      const r = residues[ri]
      if (r.water) continue
      ax.length = 0; ay.length = 0; az.length = 0; aw.length = 0
      let minX = Infinity, minY = Infinity, minZ = Infinity
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

      for (let ai = r.start; ai < r.end; ai++) {
        const el = elements[ai]
        if (el === 'H') continue
        const x = positions[ai * 3]
        const y = positions[ai * 3 + 1]
        const z = positions[ai * 3 + 2]
        ax.push(x); ay.push(y); az.push(z)
        aw.push(ATOM_Z[el.toUpperCase()] ?? 7)
        if (x < minX) minX = x; if (x > maxX) maxX = x
        if (y < minY) minY = y; if (y > maxY) maxY = y
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
      }
      const nA = ax.length
      if (nA === 0) continue

      const pad = maskR + maxVox * 0.5
      let ix0 = nx - 1, iy0 = ny - 1, iz0 = nz - 1
      let ix1 = 0, iy1 = 0, iz1 = 0
      for (let c = 0; c < 8; c++) {
        const px = c & 1 ? maxX + pad : minX - pad
        const py = c & 2 ? maxY + pad : minY - pad
        const pz = c & 4 ? maxZ + pad : minZ - pad
        const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
        const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
        const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
        if (gx < ix0) ix0 = gx; if (gx > ix1) ix1 = gx
        if (gy < iy0) iy0 = gy; if (gy > iy1) iy1 = gy
        if (gz < iz0) iz0 = gz; if (gz > iz1) iz1 = gz
      }
      const loX = Math.max(0, Math.floor(ix0))
      const loY = Math.max(0, Math.floor(iy0))
      const loZ = Math.max(0, Math.floor(iz0))
      const hiX = Math.min(nx - 1, Math.ceil(ix1))
      const hiY = Math.min(ny - 1, Math.ceil(iy1))
      const hiZ = Math.min(nz - 1, Math.ceil(iz1))
      if (loX > hiX || loY > hiY || loZ > hiZ) continue

      let cnt = 0
      let sumX = 0, sumY = 0, sumXX = 0, sumYY = 0, sumXY = 0

      for (let k = loZ; k <= hiZ; k++) {
        const zOffX = m02 * k + t0, zOffY = m12 * k + t1, zOffZ = m22 * k + t2
        const kOff = k * ny
        for (let j = loY; j <= hiY; j++) {
          const yzX = zOffX + m01 * j, yzY = zOffY + m11 * j, yzZ = zOffZ + m21 * j
          const rowBase = (kOff + j) * nx
          for (let i = loX; i <= hiX; i++) {
            const wx = yzX + m00 * i
            const wy = yzY + m10 * i
            const wz = yzZ + m20 * i
            let calc = 0
            let inside = false
            for (let a = 0; a < nA; a++) {
              const dx = wx - ax[a]
              const dy = wy - ay[a]
              const dz = wz - az[a]
              const d2 = dx * dx + dy * dy + dz * dz
              if (d2 <= maskR2) {
                inside = true
                calc += aw[a] * Math.exp(-d2 * inv2s2)
              }
            }
            if (!inside) continue
            const obs = grid[rowBase + i] - mean
            cnt++
            sumX += obs
            sumY += calc
            sumXX += obs * obs
            sumYY += calc * calc
            sumXY += obs * calc
          }
        }
      }

      if (cnt < 4) continue
      const cov = cnt * sumXY - sumX * sumY
      const varX = cnt * sumXX - sumX * sumX
      const varY = cnt * sumYY - sumY * sumY
      if (varX > 1e-12 && varY > 1e-12) {
        out[ri] = Math.max(-1, Math.min(1, cov / Math.sqrt(varX * varY)))
      }
    }
    return out
  }

  private disposeMapGeometry() {
    const l = this.mapLayer
    if (!l) return
    for (const mesh of l.meshes) {
      this.host.mapGroup.remove(mesh)
      mesh.geometry.dispose()
      ;(mesh.material as THREE.Material).dispose()
    }
    l.meshes = []
    for (const wire of l.wires) {
      this.host.mapGroup.remove(wire)
      wire.geometry.dispose()
      ;(wire.material as THREE.Material).dispose()
    }
    l.wires = []
  }

  /**
   * 选区局部裁剪（Zone Carve）：从全密度网格裁出目标原子周围 radius Å 的球面掩码子网格。
   */
  private buildCarvedSubgrid(l: MapLayerState): {
    grid: Float32Array
    dims: [number, number, number]
    fracOrigin: [number, number, number]
  } | null {
    const zone = l.zone
    if (!zone || zone.centers.length < 3) return null
    const centers = zone.centers
    const nAtoms = Math.floor(centers.length / 3)
    const radius = zone.radius
    const r2 = radius * radius
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o, oi } = orthoMatrix(l.cell)

    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    for (let a = 0; a < nAtoms; a++) {
      const x = centers[a * 3], y = centers[a * 3 + 1], z = centers[a * 3 + 2]
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }
    const maxVox = Math.max(l.cell.a * sx, l.cell.b * sy, l.cell.c * sz)
    const pad = radius + maxVox * 1.5

    let ix0 = nx - 1, iy0 = ny - 1, iz0 = nz - 1
    let ix1 = 0, iy1 = 0, iz1 = 0
    for (let c = 0; c < 8; c++) {
      const px = c & 1 ? maxX + pad : minX - pad
      const py = c & 2 ? maxY + pad : minY - pad
      const pz = c & 4 ? maxZ + pad : minZ - pad
      const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
      const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
      const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
      if (gx < ix0) ix0 = gx; if (gx > ix1) ix1 = gx
      if (gy < iy0) iy0 = gy; if (gy > iy1) iy1 = gy
      if (gz < iz0) iz0 = gz; if (gz > iz1) iz1 = gz
    }
    const loX = Math.max(0, Math.floor(ix0) - 1)
    const loY = Math.max(0, Math.floor(iy0) - 1)
    const loZ = Math.max(0, Math.floor(iz0) - 1)
    const hiX = Math.min(nx - 1, Math.ceil(ix1) + 1)
    const hiY = Math.min(ny - 1, Math.ceil(iy1) + 1)
    const hiZ = Math.min(nz - 1, Math.ceil(iz1) + 1)
    const snx = hiX - loX + 1
    const sny = hiY - loY + 1
    const snz = hiZ - loZ + 1
    if (snx < 2 || sny < 2 || snz < 2) {
      return { grid: new Float32Array(8).fill(l.mean), dims: [2, 2, 2], fracOrigin: l.fracOrigin }
    }

    const cellSz = Math.max(1.5, radius)
    const invCell = 1 / cellSz
    const buckets = new Map<string, number[]>()
    for (let a = 0; a < nAtoms; a++) {
      const bx = Math.floor(centers[a * 3] * invCell)
      const by = Math.floor(centers[a * 3 + 1] * invCell)
      const bz = Math.floor(centers[a * 3 + 2] * invCell)
      const key = `${bx},${by},${bz}`
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(a)
    }

    const subGrid = new Float32Array(snx * sny * snz)
    subGrid.fill(l.mean)
    const m00 = o[0] * sx, m01 = o[1] * sy, m02 = o[2] * sz, t0 = o[0] * fx0 + o[1] * fy0 + o[2] * fz0
    const m10 = o[3] * sx, m11 = o[4] * sy, m12 = o[5] * sz, t1 = o[3] * fx0 + o[4] * fy0 + o[5] * fz0
    const m20 = o[6] * sx, m21 = o[7] * sy, m22 = o[8] * sz, t2 = o[6] * fx0 + o[7] * fy0 + o[8] * fz0

    for (let k = 1; k < snz - 1; k++) {
      const gk = loZ + k
      const zOffX = m02 * gk + t0, zOffY = m12 * gk + t1, zOffZ = m22 * gk + t2
      const srcK = gk * ny
      const dstK = k * sny
      for (let j = 1; j < sny - 1; j++) {
        const gj = loY + j
        const yzX = zOffX + m01 * gj, yzY = zOffY + m11 * gj, yzZ = zOffZ + m21 * gj
        const srcBase = (srcK + gj) * nx
        const dstBase = (dstK + j) * snx
        for (let i = 1; i < snx - 1; i++) {
          const gi = loX + i
          const wx = yzX + m00 * gi
          const wy = yzY + m10 * gi
          const wz = yzZ + m20 * gi
          const bx = Math.floor(wx * invCell)
          const by = Math.floor(wy * invCell)
          const bz = Math.floor(wz * invCell)
          let inside = false
          outer: for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
                if (!list) continue
                for (let p = 0; p < list.length; p++) {
                  const a3 = list[p] * 3
                  const ex = wx - centers[a3]
                  const ey = wy - centers[a3 + 1]
                  const ez = wz - centers[a3 + 2]
                  if (ex * ex + ey * ey + ez * ez <= r2) {
                    inside = true
                    break outer
                  }
                }
              }
            }
          }
          if (inside) subGrid[dstBase + i] = l.grid[srcBase + gi]
        }
      }
    }

    return {
      grid: subGrid,
      dims: [snx, sny, snz],
      fracOrigin: [fx0 + loX * sx, fy0 + loY * sy, fz0 + loZ * sz],
    }
  }

  /** 将 Marching Cubes 结果提交至 Three.js 密度图层几何（Coarse 粗预览与 Fine 精网格共用） */
  private commitMapMeshResults(
    l: MapLayerState,
    isoDefs: { level: number; color: string; role: 'pos' | 'neg' | 'core' | 'outer'; opacity: number; solid: boolean; allowWire: boolean; renderOrder: number }[],
    results: AsyncMcResult[],
    m: THREE.Matrix4,
    syncStore: boolean,
  ) {
    this.disposeMapGeometry()
    const clippingPlanes = this.host.getClippingPlanes()
    let tris = 0
    let truncated = false
    let skipWire = false
    for (let idx = 0; idx < isoDefs.length; idx++) {
      const def = isoDefs[idx]
      const res = results[idx]
      if (!res) continue
      tris += Math.floor(res.count / 3)
      truncated = truncated || res.truncated
      if (!res.count) continue
      if (l.mode === 'both' && res.count / 3 > 250_000 / isoDefs.length) skipWire = true
      if (l.mode !== 'mesh') {
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(res.positions, 3))
        geo.setAttribute('normal', new THREE.BufferAttribute(res.normals, 3))
        geo.applyMatrix4(m)
        const mat = new THREE.MeshStandardMaterial({
          color: def.color,
          transparent: def.opacity < 0.99,
          opacity: def.opacity,
          depthWrite: def.solid,
          side: THREE.DoubleSide,
          roughness: def.role === 'core' ? 0.55 : 0.85,
          metalness: 0,
        })
        mat.clippingPlanes = clippingPlanes
        const mesh = new THREE.Mesh(geo, mat)
        mesh.userData.mapRole = def.role
        mesh.renderOrder = def.renderOrder
        mesh.visible = l.visible
        this.host.mapGroup.add(mesh)
        l.meshes.push(mesh)
      }
      if (l.mode !== 'surface' && !skipWire && def.allowWire) {
        const trisN = Math.floor(res.count / 3)
        const linePos = new Float32Array(trisN * 18)
        for (let t = 0; t < trisN; t++) {
          const p = t * 9
          const q = t * 18
          for (let e = 0; e < 3; e++) {
            const a = p + e * 3
            const b = p + ((e + 1) % 3) * 3
            linePos[q + e * 6] = res.positions[a]
            linePos[q + e * 6 + 1] = res.positions[a + 1]
            linePos[q + e * 6 + 2] = res.positions[a + 2]
            linePos[q + e * 6 + 3] = res.positions[b]
            linePos[q + e * 6 + 4] = res.positions[b + 1]
            linePos[q + e * 6 + 5] = res.positions[b + 2]
          }
        }
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(linePos, 3))
        geo.applyMatrix4(m)
        const mat = new THREE.LineBasicMaterial({
          color: def.color, transparent: true, opacity: Math.min(1, l.opacity + 0.5), depthWrite: false,
        })
        mat.clippingPlanes = clippingPlanes
        const wire = new THREE.LineSegments(geo, mat)
        wire.userData.mapRole = def.role
        wire.renderOrder = 5
        wire.visible = l.visible
        this.host.mapGroup.add(wire)
        l.wires.push(wire)
      }
    }
    l.triangles = tris
    l.truncated = truncated
    if ((l.colorZone || l.localRes) && !l.difference) {
      this.applyMapColorZoneToAll()
    }
    if (syncStore) {
      const ms = useMapStore.getState()
      if (ms.info && (ms.info.triangles !== l.triangles || ms.info.truncated !== l.truncated)) {
        ms.setInfo({ ...ms.info, triangles: l.triangles, truncated: l.truncated })
      }
    }
  }

  /** marching cubes 等值面/网格重建（v7.1 真后台 Worker + 渐进式 Coarse→Fine 异步调度） */
  private rebuildMapMesh() {
    const l = this.mapLayer
    if (!l) return
    const rebuildSeq = ++this.mapRebuildSeq
    cancelPendingMcJobs()
    const isoDefs: { level: number; color: string; role: 'pos' | 'neg' | 'core' | 'outer'; opacity: number; solid: boolean; allowWire: boolean; renderOrder: number }[] = l.difference
      ? [
          { level: l.mean + l.iso * l.rms, color: l.color, role: 'pos', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 },
          { level: l.mean - l.isoNeg * l.rms, color: l.negColor, role: 'neg', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 },
        ]
      : l.dualContour
        ? [
            { level: l.mean + l.iso * l.rms, color: l.color, role: 'core', opacity: l.opacity, solid: l.opacity >= 0.92, allowWire: true, renderOrder: 3 },
            { level: l.mean + l.outerIso * l.rms, color: l.outerColor, role: 'outer', opacity: l.outerOpacity, solid: false, allowWire: false, renderOrder: 5 },
          ]
        : [{ level: l.mean + l.iso * l.rms, color: l.color, role: 'pos', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 }]

    const carved = this.buildCarvedSubgrid(l)
    const activeGrid = carved ? carved.grid : l.grid
    const [nx, ny, nz] = carved ? carved.dims : l.dims
    const [fx, fy, fz] = carved ? carved.fracOrigin : l.fracOrigin

    const o = orthoMatrix(l.cell).o
    const [sx, sy, sz] = l.fracStep
    const m = new THREE.Matrix4().set(
      o[0] * sx, o[1] * sy, o[2] * sz, o[0] * fx + o[1] * fy + o[2] * fz,
      o[3] * sx, o[4] * sy, o[5] * sz, o[3] * fx + o[4] * fy + o[5] * fz,
      o[6] * sx, o[7] * sy, o[8] * sz, o[6] * fx + o[7] * fy + o[8] * fz,
      0, 0, 0, 1,
    )
    const cap = (l.mode === 'mesh' ? 150_000 : 600_000) / isoDefs.length
    const retryCap = cap * (l.mode === 'mesh' ? 8 : 2)
    const forceProgressive = this.host.shouldForceProgressive()
    const volumeKey = `v${this.volumeSeq}|${l.name}|${nx}x${ny}x${nz}|${carved ? `z:${l.zone?.radius ?? 0}:${l.zone?.atomCount ?? 0}` : 'full'}`
    const isStillCurrent = () => !this.host.isDisposed() && this.mapRebuildSeq === rebuildSeq && this.mapLayer === l

    const commitPass = (results: AsyncMcResult[], syncStore: boolean) => {
      if (!isStillCurrent()) return
      this.commitMapMeshResults(l, isoDefs, results, m, syncStore)
    }

    if (isoDefs.length === 1) {
      void runProgressiveMarchingCubes(
        {
          data: activeGrid,
          nx,
          ny,
          nz,
          iso: isoDefs[0].level,
          maxTriangles: cap,
          retryMaxTriangles: retryCap,
          volumeKey,
          forceProgressive,
          yieldDelayMs: 16,
        },
        {
          onCoarse: (coarse) => commitPass([coarse], false),
          onFine: (fine) => { if (!fine.superseded) commitPass([fine], true) },
        },
      )
    } else {
      void runProgressiveMarchingCubesBatch(
        isoDefs.map((def) => ({
          data: activeGrid,
          nx,
          ny,
          nz,
          iso: def.level,
          maxTriangles: cap,
          retryMaxTriangles: retryCap,
          volumeKey,
          forceProgressive,
          yieldDelayMs: 16,
        })),
        {
          onCoarse: (coarseList) => commitPass(coarseList, false),
          onFine: (fineList) => commitPass(fineList, true),
        },
      )
    }
  }

  /**
   * 统一密度图逐顶点着色（ChimeraX Color Zone 或 Cryo-EM 局部分辨率图 Local Resolution）：
   * 仅更新几何体 color 属性，无需重跑 Marching Cubes。
   */
  private applyMapColorZoneToAll() {
    const l = this.mapLayer
    if (!l) return
    const lr = l.difference ? null : l.localRes
    if (lr) {
      const fb = new THREE.Color(l.color)
      const rgb: [number, number, number] = [0, 0, 0]
      const paintLocRes = (geo: THREE.BufferGeometry) => {
        const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
        if (!posAttr) return
        const vCount = posAttr.count
        const outColors = new Float32Array(vCount * 3)
        for (let v = 0; v < vCount; v++) {
          const val = sampleLocResAtWorld(lr.map, posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v))
          if (Number.isFinite(val)) {
            locResToLinearRgb(val, lr.minA, lr.maxA, lr.palette, rgb)
            outColors[v * 3] = rgb[0]
            outColors[v * 3 + 1] = rgb[1]
            outColors[v * 3 + 2] = rgb[2]
          } else {
            outColors[v * 3] = fb.r
            outColors[v * 3 + 1] = fb.g
            outColors[v * 3 + 2] = fb.b
          }
        }
        geo.setAttribute('color', new THREE.BufferAttribute(outColors, 3))
      }
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        paintLocRes(mesh.geometry)
        const m = mesh.material as THREE.MeshStandardMaterial
        m.vertexColors = true
        m.color.set('#ffffff')
        m.needsUpdate = true
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        paintLocRes(wire.geometry)
        const m = wire.material as THREE.LineBasicMaterial
        m.vertexColors = true
        m.color.set('#ffffff')
        m.needsUpdate = true
      }
      return
    }
    const cz = l.difference ? null : l.colorZone

    if (!cz || cz.centers.length < 3) {
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        const role = (mesh.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        if (mesh.geometry.getAttribute('color')) mesh.geometry.deleteAttribute('color')
        const m = mesh.material as THREE.MeshStandardMaterial
        m.vertexColors = false
        m.color.set(role === 'outer' ? l.outerColor : role === 'neg' ? l.negColor : l.color)
        m.needsUpdate = true
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        const role = (wire.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        if (wire.geometry.getAttribute('color')) wire.geometry.deleteAttribute('color')
        const m = wire.material as THREE.LineBasicMaterial
        m.vertexColors = false
        m.color.set(role === 'neg' ? l.negColor : l.color)
        m.needsUpdate = true
      }
      return
    }

    const centers = cz.centers
    const colors = cz.colors
    const nAtoms = Math.floor(centers.length / 3)
    const radius = cz.radius
    const r2 = radius * radius
    const cellSz = Math.max(2.0, radius)
    const invCell = 1 / cellSz

    const buckets = new Map<string, number[]>()
    for (let a = 0; a < nAtoms; a++) {
      const bx = Math.floor(centers[a * 3] * invCell)
      const by = Math.floor(centers[a * 3 + 1] * invCell)
      const bz = Math.floor(centers[a * 3 + 2] * invCell)
      const key = `${bx},${by},${bz}`
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(a)
    }

    const paintGeometry = (geo: THREE.BufferGeometry, fallbackHex: string) => {
      const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
      if (!posAttr) return
      const vCount = posAttr.count
      const outColors = new Float32Array(vCount * 3)
      const fb = new THREE.Color(fallbackHex)
      const fbR = fb.r, fbG = fb.g, fbB = fb.b

      for (let v = 0; v < vCount; v++) {
        const vx = posAttr.getX(v)
        const vy = posAttr.getY(v)
        const vz = posAttr.getZ(v)
        const bx = Math.floor(vx * invCell)
        const by = Math.floor(vy * invCell)
        const bz = Math.floor(vz * invCell)
        let bestAtom = -1
        let bestD2 = r2
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
              if (!list) continue
              for (let idx = 0; idx < list.length; idx++) {
                const a = list[idx]
                const ddx = vx - centers[a * 3]
                const ddy = vy - centers[a * 3 + 1]
                const ddz = vz - centers[a * 3 + 2]
                const d2 = ddx * ddx + ddy * ddy + ddz * ddz
                if (d2 <= bestD2) {
                  bestD2 = d2
                  bestAtom = a
                }
              }
            }
          }
        }
        if (bestAtom >= 0) {
          outColors[v * 3] = colors[bestAtom * 3]
          outColors[v * 3 + 1] = colors[bestAtom * 3 + 1]
          outColors[v * 3 + 2] = colors[bestAtom * 3 + 2]
        } else {
          outColors[v * 3] = fbR
          outColors[v * 3 + 1] = fbG
          outColors[v * 3 + 2] = fbB
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(outColors, 3))
    }

    for (let i = 0; i < l.meshes.length; i++) {
      const mesh = l.meshes[i]
      const role = (mesh.userData.mapRole as string | undefined) ?? 'pos'
      paintGeometry(mesh.geometry, role === 'outer' ? l.outerColor : cz.baseColor)
      const m = mesh.material as THREE.MeshStandardMaterial
      m.vertexColors = true
      m.color.set('#ffffff')
      m.needsUpdate = true
    }
    for (let i = 0; i < l.wires.length; i++) {
      const wire = l.wires[i]
      paintGeometry(wire.geometry, cz.baseColor)
      const m = wire.material as THREE.LineBasicMaterial
      m.vertexColors = true
      m.color.set('#ffffff')
      m.needsUpdate = true
    }
  }
}

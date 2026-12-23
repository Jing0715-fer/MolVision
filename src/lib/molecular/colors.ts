// 颜色方案：element(CPK) / chain / spectrum / residue / ss / bfactor / sasa / hydrophobicity / esp / mlp / uniform
import * as THREE from 'three'
import { elementInfo, residueClass, hydropathy, KD_MIN, KD_MAX, type ResidueClass } from './chemistry'
import type { StructureData } from './parser'
import { maxAtomSasa } from './sasa'
import { computeSurfacePotentialField } from './surface-potential'
import type { DualText } from '@/i18n'

export type ColorScheme = 'element' | 'chain' | 'spectrum' | 'residue' | 'ss' | 'bfactor' | 'sasa' | 'hydrophobicity' | 'esp' | 'mlp' | 'uniform' | 'pocket' | 'mapfit' | 'rmsd' | 'conservation'

export const COLOR_SCHEME_LABELS: Record<ColorScheme, DualText> = {
  element: { zh: '元素 (CPK)', en: 'Element (CPK)' },
  chain: { zh: '链', en: 'Chain' },
  spectrum: { zh: '光谱 (彩虹)', en: 'Spectrum (rainbow)' },
  residue: { zh: '残基类型', en: 'Residue type' },
  ss: { zh: '二级结构', en: 'Secondary structure' },
  bfactor: { zh: 'B 因子', en: 'B-factor' },
  sasa: { zh: '溶剂可及 (SASA)', en: 'Solvent accessibility (SASA)' },
  hydrophobicity: { zh: '疏水性 (Kyte-Doolittle)', en: 'Hydrophobicity (Kyte-Doolittle)' },
  esp: { zh: '静电势 (ESP)', en: 'Electrostatic potential (ESP)' },
  mlp: { zh: '分子亲脂势 (MLP)', en: 'Lipophilicity potential (MLP)' },
  uniform: { zh: '统一颜色', en: 'Uniform color' },
  pocket: { zh: '口袋 (配体距离)', en: 'Pocket (ligand distance)' },
  mapfit: { zh: '密度拟合 (Map Fit)', en: 'Density fit (Map Fit)' },
  rmsd: { zh: '构象位移 (ΔCα/RMSF)', en: 'Conformational shift (ΔCα/RMSF)' },
  conservation: { zh: '序列保守性 (ConSurf)', en: 'Sequence conservation (ConSurf)' },
}

/** 链调色板：黄金角 HSL，稳定可复现 */
export function chainColor(index: number): THREE.Color {
  const hue = (index * 137.508) % 360
  return new THREE.Color().setHSL(hue / 360, 0.62, 0.55)
}

const RESIDUE_COLORS: Record<ResidueClass, string> = {
  // r56：整体降饱和 ~15%（保色相语义前提下从「糖果感」收敛到 Jalview Taylor 式沉稳色板）
  nonpolar: '#e6c179',
  polar: '#96c6a4',
  positive: '#62b1c2',
  negative: '#d97b76',
  aromatic: '#b4a1cf',
  cysteine: '#e9d787',
  proline: '#b7aad9',
  glycine: '#c5cad2',
  nucleic: '#7fc0b7',
  water: '#85a2c3',
  ligand: '#dfa8bc',
  unknown: '#b6bbc4',
}

export function residueClassColor(resName: string): THREE.Color {
  return new THREE.Color(RESIDUE_COLORS[residueClass(resName)] ?? '#b8bcc4')
}

const NA_BASE_COLORS: Record<string, string> = {
  A: '#9ccd87', G: '#e6c179', C: '#62b1c2', T: '#d97b76', U: '#d97b76',
}

export function naBaseColor(resName: string): THREE.Color | null {
  const r = resName.toUpperCase()
  const base = r.startsWith('D') ? r.slice(1) : r
  if (NA_BASE_COLORS[base]) return new THREE.Color(NA_BASE_COLORS[base])
  return null
}

const SS_COLORS = { H: '#e2777c', E: '#e3c27c', L: '#a4adb6' } as const

/** B 因子渐变停靠点（蓝→青→绿→黄→红；t∈[0,1] 归一化 B 值）——图例卡与着色共用 */
export const BFACTOR_STOPS: [number, string][] = [
  [0.0, '#2c7bb6'], [0.25, '#66c2a5'], [0.5, '#f2c46d'], [0.75, '#e05d5d'], [1.0, '#b61515'],
]

/** SASA 暴露度渐变停靠点（0 埋藏深蓝 → 1 完全暴露橙红）——图例卡与着色共用 */
export const SASA_STOPS: [number, string][] = [
  [0.0, '#2e4a8f'], [0.3, '#4fa3c7'], [0.6, '#f2d74c'], [1.0, '#e0563d'],
]

/** 口袋距离渐变停靠点（0 近配体深紫红 → 1 远端浅粉）——图例卡与着色共用。
 *  色板刻意避开黄/蓝/红三色：这三个色相留给杂原子元素色（S 黄 · N 蓝 · O 红），
 *  距离渐变只染碳原子，杂原子永远按元素色醒目可辨（PyMOL 出版图惯例） */
export const POCKET_STOPS: [number, string][] = [
  [0.0, '#a02fd0'], [0.5, '#c76fdd'], [1.0, '#f4b6e4'],
]

/** 疏水性渐变停靠点（0 亲水青 → 0.5 中性沙 → 1 疏水琥珀）——图例卡与着色共用。
 *  r121-c：色相递进刻意避开 B 因子/SASA 的蓝→红主轴（同为「属性渐变」家族时
 *  图例并置仍可分辨）；中间停靠点取沙色而非纯白——低饱和底色上仍可见梯度带 */
export const HYDRO_STOPS: [number, string][] = [
  [0.0, '#177e91'], [0.5, '#ded8c2'], [1.0, '#d97e04'],
]

/** V5-A 库仑静电势渐变停靠点（−10 负电红 → 0 中性白 → +10 正电蓝；APBS/ChimeraX 惯例） */
export const ESP_STOPS: [number, string][] = [
  [0.0, '#b91c1c'], [0.25, '#ef4444'], [0.5, '#f8fafc'], [0.75, '#3b82f6'], [1.0, '#1d4ed8'],
]

/** V5-A 分子亲脂势渐变停靠点（−1.0 亲水深青 → 0 中性白 → +1.0 疏水琥珀金；ChimeraX mlp 惯例） */
export const MLP_STOPS: [number, string][] = [
  [0.0, '#0e7490'], [0.28, '#67e8f9'], [0.5, '#f8fafc'], [0.72, '#f59e0b'], [1.0, '#b45309'],
]

/** 光谱彩虹渐变停靠点（N 端蓝 → 青 → 绿 → 黄 → C 端红；与 setHSL(0.66 - 0.66*t, 0.75, 0.55) 对齐） */
export const SPECTRUM_STOPS: [number, string][] = [
  [0.0, '#3660e3'], [0.25, '#36c9e3'], [0.5, '#36e360'], [0.75, '#e3c936'], [1.0, '#e33636'],
]

/** 电子密度拟合渐变停靠点（弱/低相关深红 → 临界浅白 → 强密度/高相关深蓝） */
export const MAPFIT_STOPS: [number, string][] = [
  [0.0, '#dc2626'], [0.25, '#f97316'], [0.5, '#f8fafc'], [0.75, '#38bdf8'], [1.0, '#1d4ed8'],
]
export const MAPFIT_SIGMA_MIN = 0.0
export const MAPFIT_SIGMA_MAX = 3.0
export const MAPFIT_RSCC_MIN = 0.2
export const MAPFIT_RSCC_MAX = 0.9

/** 残基/原子密度拟合值（σ 或 RSCC）→ THREE.Color（NaN 表示落在密度图外，返回中性灰） */
export function mapFitColor(val: number, mode: 'sigma' | 'rscc' = 'sigma'): THREE.Color {
  if (!Number.isFinite(val)) return new THREE.Color('#9ca3af')
  const lo = mode === 'rscc' ? MAPFIT_RSCC_MIN : MAPFIT_SIGMA_MIN
  const hi = mode === 'rscc' ? MAPFIT_RSCC_MAX : MAPFIT_SIGMA_MAX
  const t = Math.max(0, Math.min(1, (val - lo) / (hi - lo)))
  const c = new THREE.Color()
  for (let i = 0; i < MAPFIT_STOPS.length - 1; i++) {
    const [t0, c0] = MAPFIT_STOPS[i]
    const [t1, c1] = MAPFIT_STOPS[i + 1]
    if (t >= t0 && t <= t1) {
      return c.set(c0).lerp(new THREE.Color(c1), (t - t0) / (t1 - t0))
    }
  }
  return c.set(MAPFIT_STOPS[MAPFIT_STOPS.length - 1][1])
}

/** 残基密度拟合值（σ 或 RSCC）→ CSS #rrggbb（供 SequenceBar 与列表徽章共用） */
export function mapFitCssColor(val: number, mode: 'sigma' | 'rscc' = 'sigma'): string {
  return '#' + mapFitColor(val, mode).getHexString()
}

/** 构象位移 ΔCα / RMSF 渐变停靠点（0 Å 刚性浅灰白 → 温和天蓝 → 中等琥珀 → 高位移深红） */
export const RMSD_STOPS: [number, string][] = [
  [0.0, '#e2e8f0'], [0.25, '#38bdf8'], [0.6, '#f59e0b'], [1.0, '#dc2626'],
]
export const RMSD_DEFAULT_MAX = 5.0

/** 残基/原子构象位移 ΔCα 或 RMSF（Å）→ THREE.Color（NaN 表示未对齐，返回中性灰） */
export function rmsdColor(val: number, maxVal = RMSD_DEFAULT_MAX): THREE.Color {
  if (!Number.isFinite(val)) return new THREE.Color('#cbd5e1')
  const hi = Math.max(0.5, maxVal)
  const t = Math.max(0, Math.min(1, val / hi))
  const c = new THREE.Color()
  for (let i = 0; i < RMSD_STOPS.length - 1; i++) {
    const [t0, c0] = RMSD_STOPS[i]
    const [t1, c1] = RMSD_STOPS[i + 1]
    if (t >= t0 && t <= t1) {
      return c.set(c0).lerp(new THREE.Color(c1), (t - t0) / (t1 - t0))
    }
  }
  return c.set(RMSD_STOPS[RMSD_STOPS.length - 1][1])
}

/** 残基构象位移（Å）→ CSS #rrggbb */
export function rmsdCssColor(val: number, maxVal = RMSD_DEFAULT_MAX): string {
  return '#' + rmsdColor(val, maxVal).getHexString()
}

/** 序列保守性 ConSurf 1–9 渐变停靠点（1 高度可变青 → 5 中等白 → 9 高度保守酒红） */
export const CONSERVATION_STOPS: [number, string][] = [
  [0.0, '#10c8d1'], [0.25, '#8ce0e3'], [0.5, '#f8fafc'], [0.75, '#d97296'], [1.0, '#8c1d40'],
]

/** ConSurf 等级（1..9）→ THREE.Color（NaN 表示未覆盖/非聚合物，返回中性灰） */
export function conservationColor(grade: number): THREE.Color {
  if (!Number.isFinite(grade)) return new THREE.Color('#cbd5e1')
  const t = Math.max(0, Math.min(1, (grade - 1) / 8))
  const c = new THREE.Color()
  for (let i = 0; i < CONSERVATION_STOPS.length - 1; i++) {
    const [t0, c0] = CONSERVATION_STOPS[i]
    const [t1, c1] = CONSERVATION_STOPS[i + 1]
    if (t >= t0 && t <= t1) {
      return c.set(c0).lerp(new THREE.Color(c1), (t - t0) / (t1 - t0))
    }
  }
  return c.set(CONSERVATION_STOPS[CONSERVATION_STOPS.length - 1][1])
}

/** ConSurf 等级（1..9）→ CSS #rrggbb */
export function conservationCssColor(grade: number): string {
  return '#' + conservationColor(grade).getHexString()
}

/** 口袋方案里配体碳的专属色（鲜绿）——与距离渐变紫粉、杂原子黄蓝红、铁锈橙全部拉开 */
export const LIGAND_CARBON_COLOR = '#4caf50'

/** 口袋距离渐变的距离锚点：≤2.7Å 视为紧贴配体（t=0），≥4.5Å 视为口袋外围（t=1） */
export const POCKET_D_NEAR = 2.7
export const POCKET_D_FAR = 4.5

/** 渐变停靠点 → CSS linear-gradient 字符串（图例卡用） */
export function stopsToGradient(stops: [number, string][]): string {
  return `linear-gradient(to right, ${stops.map(([t, c]) => `${c} ${(t * 100).toFixed(1)}%`).join(', ')})`
}

/** B 因子渐变：蓝→青→绿→黄→红 */
function bfactorColor(t: number): THREE.Color {
  const c = new THREE.Color()
  t = Math.max(0, Math.min(1, t))
  for (let i = 0; i < BFACTOR_STOPS.length - 1; i++) {
    const [t0, c0] = BFACTOR_STOPS[i]
    const [t1, c1] = BFACTOR_STOPS[i + 1]
    if (t >= t0 && t <= t1) {
      return c.set(c0).lerp(new THREE.Color(c1), (t - t0) / (t1 - t0))
    }
  }
  return c.set(BFACTOR_STOPS[BFACTOR_STOPS.length - 1][1])
}

export interface ColorContext {
  uniformColor?: string
}

// ---------- 口袋方案：配体距离场（WeakMap 缓存，结构不可变时只算一次） ----------

interface PocketField {
  /** 配体重原子索引（无配体为空 → 方案退化为元素色） */
  ligandAtoms: number[]
  /** 每残基到最近配体重原子距离（配体自身 = 0；未触及 = Infinity） */
  resDist: Float32Array
}
const pocketFieldCache = new WeakMap<StructureData, PocketField>()

/** 失效口袋距离场缓存：ensemble/morph 帧改写坐标后由引擎调用（距离场随构象变化，
 *  刚体 superpose 不需要——平移旋转不改变残基-配体距离） */
export function invalidatePocketField(structure: StructureData) {
  pocketFieldCache.delete(structure)
}

const isLigandResidue = (r: { hetero: boolean; water: boolean; polymer: boolean }) =>
  r.hetero && !r.water && !r.polymer

function pocketField(structure: StructureData): PocketField {
  const hit = pocketFieldCache.get(structure)
  if (hit) return hit
  const nRes = structure.residues.length
  const resDist = new Float32Array(nRes).fill(Infinity)
  const ligandAtoms: number[] = []
  const pos = structure.atoms.positions
  const els = structure.atoms.elements
  for (let ri = 0; ri < nRes; ri++) {
    const r = structure.residues[ri]
    if (!isLigandResidue(r)) continue
    for (let i = r.start; i < r.end; i++) {
      if (els[i] !== 'H' && els[i] !== 'D') ligandAtoms.push(i)
    }
  }
  if (ligandAtoms.length) {
    // 每个配体重原子间 5.5Å 球内找聚合物重原子，记录残基级最近距离
    for (const li of ligandAtoms) {
      const lx = pos[li * 3], ly = pos[li * 3 + 1], lz = pos[li * 3 + 2]
      const cand = structure.grid.queryRadius(lx, ly, lz, 5.5, pos)
      for (const j of cand) {
        const e = els[j]
        if (e === 'H' || e === 'D') continue
        const d = Math.hypot(pos[j * 3] - lx, pos[j * 3 + 1] - ly, pos[j * 3 + 2] - lz)
        const rj = structure.atomResidue[j]
        if (d < resDist[rj]) resDist[rj] = d
      }
    }
    for (const li of ligandAtoms) resDist[structure.atomResidue[li]] = 0
  }
  const field = { ligandAtoms, resDist }
  pocketFieldCache.set(structure, field)
  return field
}

/** 距离 → 渐变色（近深紫红 → 远浅粉，线性插值） */
const pocketNearColor = new THREE.Color(POCKET_STOPS[0][1])
const pocketFarColor = new THREE.Color(POCKET_STOPS[POCKET_STOPS.length - 1][1])
function pocketDistColor(d: number, out: THREE.Color): THREE.Color {
  const t = Math.max(0, Math.min(1, (d - POCKET_D_NEAR) / (POCKET_D_FAR - POCKET_D_NEAR)))
  return out.copy(pocketNearColor).lerp(pocketFarColor, t)
}

/** KD 疏水值 → 渐变色（-4.5 青青 → 0 沙 → +4.5 琥珀，两段线性插值——
 *  三停靠点 4 段插值的精简版，与 BFACTOR_STOPS 多段 lerp 同族） */
const hydroLowColor = new THREE.Color(HYDRO_STOPS[0][1])
const hydroMidColor = new THREE.Color(HYDRO_STOPS[1][1])
const hydroHighColor = new THREE.Color(HYDRO_STOPS[2][1])
function hydroColor(kd: number, out: THREE.Color): THREE.Color {
  const t = Math.max(0, Math.min(1, (kd - KD_MIN) / (KD_MAX - KD_MIN)))
  return t < 0.5
    ? out.copy(hydroLowColor).lerp(hydroMidColor, t * 2)
    : out.copy(hydroMidColor).lerp(hydroHighColor, (t - 0.5) * 2)
}

/** 计算整个结构的逐原子颜色（rgb Float32Array，线性空间） */
export function computeAtomColors(
  structure: StructureData,
  scheme: ColorScheme,
  opts: ColorContext = {},
): Float32Array {
  const n = structure.atoms.count
  const out = new Float32Array(n * 3)
  const atoms = structure.atoms
  const tmp = new THREE.Color()

  if (scheme === 'uniform') {
    tmp.set(opts.uniformColor ?? '#cccccc')
    for (let i = 0; i < n; i++) {
      out[i * 3] = tmp.r; out[i * 3 + 1] = tmp.g; out[i * 3 + 2] = tmp.b
    }
    return out
  }

  if (scheme === 'element') {
    const cache = new Map<string, THREE.Color>()
    for (let i = 0; i < n; i++) {
      const el = atoms.elements[i]
      let c = cache.get(el)
      if (!c) { c = new THREE.Color(elementInfo(el).color); cache.set(el, c) }
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'chain') {
    const chainColors: THREE.Color[] = []
    for (let ci = 0; ci < structure.chains.length; ci++) chainColors.push(chainColor(ci))
    for (let i = 0; i < n; i++) {
      const c = chainColors[structure.atomChain[i]] ?? tmp.set('#b8bcc4')
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'spectrum') {
    // 每条聚合物链内按残基序做彩虹
    const colorCache = new Map<number, THREE.Color>()
    for (const ch of structure.chains) {
      const rs = ch.residueIdx.length
      ch.residueIdx.forEach((ri, k) => {
        const t = rs > 1 ? k / (rs - 1) : 0
        colorCache.set(ri, new THREE.Color().setHSL((0.66 - 0.66 * t), 0.75, 0.55))
      })
    }
    for (let i = 0; i < n; i++) {
      const c = colorCache.get(structure.atomResidue[i]) ?? tmp.set('#b8bcc4')
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'residue') {
    // r63-fix-c #4：hetero（配体）分支逐原子按元素着色（按元素缓存），不进 resName 级缓存——
    // 旧版首原子（如 HEM 的 FE）元素色以 resName 缓存后污染整残基内全部原子；
    // standard/水残基颜色只依赖 resName，保持按 resName 缓存的收益
    const cache = new Map<string, THREE.Color>()
    const hetCache = new Map<string, THREE.Color>()
    for (let i = 0; i < n; i++) {
      const rn = atoms.resNames[i]
      let c: THREE.Color | undefined
      if (atoms.hetero[i] && !residueClass(rn).match(/water/)) {
        // 配体保持元素感
        const el = atoms.elements[i]
        c = hetCache.get(el)
        if (!c) { c = new THREE.Color(elementInfo(el).color); hetCache.set(el, c) }
      } else {
        c = cache.get(rn)
        if (!c) { c = naBaseColor(rn) ?? residueClassColor(rn); cache.set(rn, c) }
      }
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'ss') {
    const colors = { H: new THREE.Color(SS_COLORS.H), E: new THREE.Color(SS_COLORS.E), L: new THREE.Color(SS_COLORS.L) }
    const na = new THREE.Color('#7ac9c0')
    const het = new THREE.Color('#b8bcc4')
    for (let i = 0; i < n; i++) {
      const r = structure.residues[structure.atomResidue[i]]
      const isNA = structure.chains[structure.atomChain[i]]?.type === 'nucleic'
      const c = r.water ? het : isNA ? na : colors[r.ss]
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'bfactor') {
    // r77 离群值鲁棒归一：旧版全原子 min-max 会被 HETATM/晶体水的高 B 拉爆跨度
    // （实测 3INS 锌位点 B≈110，聚合物中位数被压到 t≈0.14——整图退化单边蓝，
    // 「热图」不成热图）；改为聚合物原子 2-98 百分位裁剪（B 因子柔性图惯例：
    // 展示聚合物动力学，杂原子/水按端点色钳制）。alter 全零+热点置顶的特殊分布
    // （mutation-hotspots 配方）在百分位下仍正确：p2=p98=0 → span 回退 1 →
    // 零位 t=0 蓝 · 热点 t→1 红，行为与旧版一致
    const polyB: number[] = []
    for (let i = 0; i < n; i++) {
      const r = structure.residues[structure.atomResidue[i]]
      if (r && r.polymer) polyB.push(atoms.bfactors[i])
    }
    let min = 0, max = 0
    if (polyB.length >= 20) {
      polyB.sort((a, b) => a - b)
      min = polyB[Math.floor(polyB.length * 0.02)]
      max = polyB[Math.floor(polyB.length * 0.98)]
      if (max <= min) { min = polyB[0]; max = polyB[polyB.length - 1] } // 全同值防退化
    } else {
      // 聚合物太少（纯配体/离子的极端情况）：退回全原子 min-max
      min = Infinity; max = -Infinity
      for (let i = 0; i < n; i++) {
        const b = atoms.bfactors[i]
        if (b < min) min = b
        if (b > max) max = b
      }
    }
    const span = max - min || 1
    for (let i = 0; i < n; i++) {
      const t = Math.max(0, Math.min(1, (atoms.bfactors[i] - min) / span))
      const c = bfactorColor(t)
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'sasa') {
    // 暴露分数 = 原子 SASA / 扩展球面积：埋藏蓝紫 → 暴露橙红（需先运行 SASA 分析，否则灰色）
    const fallback = new THREE.Color('#b8bcc4')
    const sasa = structure.sasa
    for (let i = 0; i < n; i++) {
      const c = sasa ? sasaExposureColor(sasa[i], atoms.elements[i], 1.4) : fallback
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'mapfit') {
    // 电子密度拟合（平均 σ 或 RSCC）：弱/低相关红 → 临界白 → 强密度/高相关深蓝（需先运行 Map-to-Model 拟合打分，否则灰色）
    const fallback = new THREE.Color('#b8bcc4')
    const fit = structure.mapFit
    const mode = structure.mapFitMode ?? 'sigma'
    for (let i = 0; i < n; i++) {
      const c = fit ? mapFitColor(fit[i], mode) : fallback
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'rmsd') {
    // 构象位移 ΔCα / RMSF：刚性浅灰白 → 天蓝 → 琥珀 → 高位移深红（需先运行 ΔCα/RMSF 分析，否则中性灰）
    const fallback = new THREE.Color('#cbd5e1')
    const vals = structure.rmsdValues
    const maxVal = structure.rmsdMax ?? RMSD_DEFAULT_MAX
    for (let i = 0; i < n; i++) {
      const c = vals ? rmsdColor(vals[i], maxVal) : fallback
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'conservation') {
    // 序列保守性 ConSurf 1–9：高度可变青 → 中等浅白 → 高度保守酒红（需先计算 MSA 保守性，否则中性灰）
    const fallback = new THREE.Color('#cbd5e1')
    const vals = structure.conservationValues
    for (let i = 0; i < n; i++) {
      const c = vals ? conservationColor(vals[i]) : fallback
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'hydrophobicity') {
    // r121-c 疏水性（Kyte-Doolittle 1982）着色：
    //  · 聚合物标准氨基酸残基：碳 = 残基 KD 值的青(亲水 -4.5 Arg)→沙(0)→琥珀(+4.5 Ile)
    //    三段渐变（残基级统一色——读作完整氨基酸，与口袋方案同构）
    //  · 杂原子一律元素色（N 蓝/O 红/S 黄——渐变只染碳，项目「杂原子醒目可辨」纪律）
    //  · 核酸/配体/水/修饰残基（KD 表无值）：整体退化为元素色
    const elemCache = new Map<string, THREE.Color>()
    const resCache = new Map<number, THREE.Color>()
    for (let i = 0; i < n; i++) {
      const el = atoms.elements[i]
      const ri = structure.atomResidue[i]
      const kd = structure.residues[ri]?.polymer ? hydropathy(atoms.resNames[i]) : null
      let col: THREE.Color
      if (kd != null && el === 'C') {
        let rc = resCache.get(ri)
        if (!rc) { rc = hydroColor(kd, new THREE.Color()); resCache.set(ri, rc) }
        col = rc
      } else {
        let e = elemCache.get(el)
        if (!e) { e = new THREE.Color(elementInfo(el).color); elemCache.set(el, e) }
        col = e
      }
      out[i * 3] = col.r; out[i * 3 + 1] = col.g; out[i * 3 + 2] = col.b
    }
    return out
  }

  if (scheme === 'esp' || scheme === 'mlp') {
    // V5-A：库仑静电势（±10 kcal/(mol·e) 红-白-蓝）与分子亲脂势（±1.0 青-白-金）连续空间场着色
    const field = computeSurfacePotentialField(structure)
    const values = scheme === 'esp' ? field.esp : field.mlp
    const range = scheme === 'esp' ? 10.0 : 1.0
    const stops = scheme === 'esp' ? ESP_STOPS : MLP_STOPS
    const stopCols = stops.map(([, hex]) => new THREE.Color(hex))
    const c = new THREE.Color()
    for (let i = 0; i < n; i++) {
      const t = Math.max(0, Math.min(1, (values[i] + range) / (2 * range)))
      for (let s = 0; s < stops.length - 1; s++) {
        const t0 = stops[s][0]
        const t1 = stops[s + 1][0]
        if (t >= t0 && t <= t1) {
          c.copy(stopCols[s]).lerp(stopCols[s + 1], (t - t0) / (t1 - t0))
          break
        }
      }
      out[i * 3] = c.r; out[i * 3 + 1] = c.g; out[i * 3 + 2] = c.b
    }
    return out
  }

  if (scheme === 'pocket') {
    // 口袋专业配色（配体分析/出版互作图）：
    //  · 配体残基：碳 = 鲜绿专属色，杂原子 = 元素色 → 配体作为一个整体从环境中脱颖而出
    //  · 聚合物残基：碳 = 到配体最近距离的紫→粉渐变（残基级统一色，读作完整氨基酸），
    //    杂原子 = 元素色（距离球外的残基无距离数据 → 退化为元素灰）
    const field = pocketField(structure)
    const ligRes = new Uint8Array(structure.residues.length)
    for (let ri = 0; ri < structure.residues.length; ri++) {
      if (isLigandResidue(structure.residues[ri])) ligRes[ri] = 1
    }
    const elemCache = new Map<string, THREE.Color>()
    const ligC = new THREE.Color(LIGAND_CARBON_COLOR)
    const resCache = new Map<number, THREE.Color>()
    for (let i = 0; i < n; i++) {
      const el = atoms.elements[i]
      const ri = structure.atomResidue[i]
      let col: THREE.Color
      if (el !== 'C') {
        // 杂原子一律元素色（N 蓝/O 红/S 黄/金属本色）——渐变只染碳，色板避开黄蓝红保杂原子醒目
        let e = elemCache.get(el)
        if (!e) { e = new THREE.Color(elementInfo(el).color); elemCache.set(el, e) }
        col = e
      } else if (ligRes[ri]) {
        col = ligC
      } else {
        const d = field.resDist[ri]
        if (Number.isFinite(d)) {
          let rc = resCache.get(ri)
          if (!rc) { rc = pocketDistColor(d, new THREE.Color()); resCache.set(ri, rc) }
          col = rc
        } else {
          let e = elemCache.get(el)
          if (!e) { e = new THREE.Color(elementInfo(el).color); elemCache.set(el, e) }
          col = e
        }
      }
      out[i * 3] = col.r; out[i * 3 + 1] = col.g; out[i * 3 + 2] = col.b
    }
    return out
  }

  // uniform 兜底（已被上方分支拦截，不会到达）
  tmp.set(opts.uniformColor ?? '#cccccc')
  for (let i = 0; i < n; i++) {
    out[i * 3] = tmp.r; out[i * 3 + 1] = tmp.g; out[i * 3 + 2] = tmp.b
  }
  return out
}

/** SASA 暴露分数渐变：0 埋藏（深蓝）→ 1 完全暴露（橙红），4 段过渡 */
const sasaColorCache = new Map<string, THREE.Color>()

export function sasaExposureColor(atomSasa: number, element: string, probe: number): THREE.Color {
  const maxA = maxAtomSasa(element, probe)
  const f = Math.max(0, Math.min(1, atomSasa / maxA))
  const key = element + '|' + f.toFixed(2)
  const hit = sasaColorCache.get(key)
  if (hit) return hit
  const c = new THREE.Color()
  for (let i = 0; i < SASA_STOPS.length - 1; i++) {
    const [t0, c0] = SASA_STOPS[i]
    const [t1, c1] = SASA_STOPS[i + 1]
    if (f >= t0 && f <= t1) {
      c.set(c0).lerp(new THREE.Color(c1), (f - t0) / (t1 - t0))
      break
    }
  }
  if (sasaColorCache.size > 600) sasaColorCache.clear()
  sasaColorCache.set(key, c)
  return c
}

/** CSS + PyMOL 常用颜色名 → hex */
export const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff', black: '#000000', gray: '#808080', grey: '#808080',
  red: '#e04545', green: '#4caf50', blue: '#4a7fd4', yellow: '#f2d74c',
  orange: '#f28a2e', purple: '#a45ad4', cyan: '#48c8c8', magenta: '#d456b0',
  pink: '#f08fb0', brown: '#a5703c', lime: '#a8e05f', teal: '#3aa9a9',
  silver: '#c0c0c0', gold: '#f0c040', violet: '#9a5fd4', salmon: '#fa8072',
  crimson: '#dc143c', indigo: '#5b4bd4', coral: '#ff7f50', slate: '#708090',
  // PyMOL 经典命名色
  tv_red: '#ff3333', tv_green: '#33ff33', tv_blue: '#4d4dff', tv_yellow: '#ffff33', tv_orange: '#ff8c26',
  marine: '#0080c0', deepteal: '#1a9999', forest: '#339933', limon: '#bfff40',
  palegreen: '#a6e6a6', palecyan: '#ccffff', paleyellow: '#ffff80', wheat: '#f5deb3',
  sand: '#b89966', warmpink: '#d97399', lightpink: '#ffb3cc', lightorange: '#ffcc80',
  brightorange: '#ff9933', ruby: '#993366', firebrick: '#b22222', raspberry: '#b34d73',
  chocolate: '#804d33', olive: '#c4b200', deepblue: '#262699', lightblue: '#bfbfff',
  skyblue: '#3380e6', aquamarine: '#80ffff', smudge: '#8cff8c', chartreuse: '#80ff00',
  hotpink: '#ff0080', deeppurple: '#991a99', violetpurple: '#8c40bf',
  carbon: '#33ff33', nitrogen: '#3333ff', oxygen: '#ff4d4d', sulfur: '#e6c640',
}

export function parseCssColor(s: string): string | null {
  const t = s.trim().toLowerCase()
  if (NAMED_COLORS[t]) return NAMED_COLORS[t]
  // PyMOL 灰度色阶：gray00–gray99 / grey00–grey99（00=黑 → 99=近白，如 gray70 = #b3b3b3）
  const gMatch = t.match(/^gr[ae]y(\d{1,3})$/)
  if (gMatch) {
    const pct = Math.max(0, Math.min(100, Number(gMatch[1])))
    const v = Math.round((pct / 100) * 255).toString(16).padStart(2, '0')
    return `#${v}${v}${v}`
  }
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(t)) return t
  return null
}

/** 序列条残基底色（CSS，用于 UI） */
export function residueCssColor(resName: string): string {
  return naBaseColor(resName)?.getStyle() ?? RESIDUE_COLORS[residueClass(resName)] ?? '#b8bcc4'
}

/** 残基格自适应墨色：按背景相对亮度选近黑/近白文字（WCAG 对比保障）
 *  兼容 #rrggbb 与 rgb(r,g,b) 两种输入（naBaseColor 走 THREE getStyle 输出 rgb() 串） */
export function readableInk(color: string): string {
  let r = 255, g = 255, b = 255
  const t = color.trim()
  const hex = /^#?([0-9a-f]{6})$/i.exec(t)
  const rgb = /^rgba?\(\s*(\d{1,3})[,\s]+(\d{1,3})[,\s]+(\d{1,3})/i.exec(t)
  if (hex) {
    const v = parseInt(hex[1], 16)
    r = (v >> 16) & 255; g = (v >> 8) & 255; b = v & 255
  } else if (rgb) {
    r = +rgb[1]; g = +rgb[2]; b = +rgb[3]
  }
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  const L = 0.2126 * lin(r / 255) + 0.7152 * lin(g / 255) + 0.0722 * lin(b / 255)
  return L > 0.45 ? '#16191d' : '#ffffff'
}

export function ssCssColor(ss: string): string {
  return SS_COLORS[ss as keyof typeof SS_COLORS] ?? SS_COLORS.L
}

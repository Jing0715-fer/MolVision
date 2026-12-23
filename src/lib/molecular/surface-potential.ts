// V5-A：纯 TypeScript 库仑静电势（ESP / Coulombic）与分子亲脂势（MLP）空间场计算引擎（零外部依赖）
// 参考 ChimeraX coulombic（ε = 4r 距离依赖介电常数，12 Å 截断）与 Heiden/Ghose-Crippen 指数衰减亲脂势，
// 借助三维空间哈希网格（cell = 6 Å）实现 O(N) 级快速场计算，并以 WeakMap 按结构缓存。
import type { StructureData } from './parser'

export interface SurfacePotentialField {
  /** 每原子库仑静电势近似值（kcal/(mol·e)，正=碱/正电蓝，负=酸/负电红） */
  esp: Float32Array
  /** 每原子分子亲脂势（MLP，正=疏水琥珀金，负=亲水青） */
  mlp: Float32Array
  espMin: number
  espMax: number
  espNegCount: number
  espPosCount: number
  mlpMin: number
  mlpMax: number
  mlpPhilCount: number
  mlpPhobCount: number
}

const fieldCache = new WeakMap<StructureData, SurfacePotentialField>()

const SIDECHAIN_CHARGES: Record<string, Record<string, number>> = {
  ASP: { CG: 0.75, OD1: -0.82, OD2: -0.82, CB: -0.11 },
  GLU: { CD: 0.75, OE1: -0.82, OE2: -0.82, CG: -0.11 },
  LYS: { CE: 0.22, NZ: 0.78 },
  ARG: { CD: 0.12, NE: -0.22, CZ: 0.56, NH1: 0.27, NH2: 0.27 },
  HIS: { CG: -0.05, ND1: 0.12, CE1: 0.16, NE2: 0.12, CD2: -0.05 },
  SER: { CB: 0.14, OG: -0.52 },
  THR: { CB: 0.14, OG1: -0.52 },
  TYR: { CZ: 0.24, OH: -0.48 },
  CYS: { CB: 0.08, SG: -0.24 },
  ASN: { CG: 0.55, OD1: -0.55, ND2: 0.22 },
  GLN: { CD: 0.55, OE1: -0.55, NE2: 0.22 },
  TRP: { NE1: -0.30, CD1: 0.12, CE2: 0.12 },
  MET: { SD: -0.18, CG: 0.09, CE: 0.09 },
}

const BACKBONE_CHARGES: Record<string, number> = {
  N: -0.35,
  CA: 0.05,
  C: 0.52,
  O: -0.50,
  OXT: -0.78,
  P: 1.16,
  OP1: -0.78,
  OP2: -0.78,
  O1P: -0.78,
  O2P: -0.78,
  "O3'": -0.45,
  "O5'": -0.45,
}

const METAL_CHARGES: Record<string, number> = {
  MG: 2.0, CA: 2.0, ZN: 2.0, FE: 2.0, MN: 2.0, CU: 2.0, NI: 2.0, CO: 2.0,
  NA: 1.0, K: 1.0, LI: 1.0,
  CL: -1.0, BR: -1.0, F: -1.0, I: -1.0,
}

const HYDROPHOBIC_RES = new Set(['ILE', 'LEU', 'VAL', 'PHE', 'TRP', 'MET', 'ALA', 'PRO', 'CYS'])
const CHARGED_POLAR_ATOMS = new Set(['OD1', 'OD2', 'OE1', 'OE2', 'NZ', 'NH1', 'NH2', 'NE', 'OXT', 'OP1', 'OP2', 'O1P', 'O2P', 'P'])

/** AMBER 风格简化原子部分电荷（生理 pH 7.4，用于快速库仑静电势场） */
export function assignAtomPartialCharge(resName: string, atomName: string, element: string): number {
  const res = resName.toUpperCase()
  const name = atomName.toUpperCase()
  const el = element.toUpperCase()

  if (el === 'H' || el === 'D') return 0
  if (res === 'HOH' || res === 'WAT' || res === 'DOD') return 0

  if (METAL_CHARGES[el] !== undefined && (name === el || res === el)) {
    return METAL_CHARGES[el]
  }
  const sc = SIDECHAIN_CHARGES[res]?.[name]
  if (sc !== undefined) return sc
  const bb = BACKBONE_CHARGES[name]
  if (bb !== undefined) return bb

  // 配体或修饰残基常见杂原子启发式电荷
  if (METAL_CHARGES[el] !== undefined) return METAL_CHARGES[el] * 0.6
  if (el === 'O') return -0.38
  if (el === 'N') return -0.22
  if (el === 'S') return -0.15
  if (el === 'P') return 0.90
  return 0
}

/** Ghose-Crippen / Heiden 风格原子亲脂权重（正=疏水，负=亲水） */
export function assignAtomLipophilicity(resName: string, atomName: string, element: string): number {
  const res = resName.toUpperCase()
  const name = atomName.toUpperCase()
  const el = element.toUpperCase()

  if (el === 'H' || el === 'D') return 0
  if (res === 'HOH' || res === 'WAT' || res === 'DOD') return -1.2

  if (CHARGED_POLAR_ATOMS.has(name)) return -1.65
  if (METAL_CHARGES[el] !== undefined) return -1.8

  if (el === 'O') return -1.05
  if (el === 'N') return -0.95
  if (el === 'P') return -1.50
  if (el === 'S') return 0.35
  if (el === 'CL' || el === 'BR' || el === 'I') return 0.55
  if (el === 'F') return 0.15

  if (el === 'C') {
    if (name === 'C') return -0.25 // 羰基碳偏极性
    if (name === 'CA') return HYDROPHOBIC_RES.has(res) ? 0.20 : -0.10
    if (res === 'ILE' || res === 'LEU' || res === 'VAL' || res === 'PHE') return 1.15
    if (res === 'TRP' || res === 'MET' || res === 'PRO' || res === 'ALA') return 0.85
    if (res === 'TYR' || res === 'CYS') return 0.65
    if (res === 'ASP' || res === 'GLU' || res === 'LYS' || res === 'ARG') {
      return name === 'CG' || name === 'CD' || name === 'CZ' ? -0.35 : 0.15
    }
    if (res === 'ASN' || res === 'GLN' || res === 'SER' || res === 'THR' || res === 'HIS') return 0.05
    return 0.45 // 配体碳默认温和亲脂
  }
  return 0
}

/** 计算并缓存整套结构的 ESP（kcal/(mol·e)）与 MLP 空间势能场 */
export function computeSurfacePotentialField(structure: StructureData): SurfacePotentialField {
  const cached = fieldCache.get(structure)
  if (cached) return cached

  const { atoms } = structure
  const n = atoms.count
  const pos = atoms.positions

  const charges = new Float32Array(n)
  const lipos = new Float32Array(n)
  const isHeavy = new Uint8Array(n)

  for (let i = 0; i < n; i++) {
    const el = atoms.elements[i]
    if (el === 'H' || el === 'D') continue
    isHeavy[i] = 1
    charges[i] = assignAtomPartialCharge(atoms.resNames[i], atoms.names[i], el)
    lipos[i] = assignAtomLipophilicity(atoms.resNames[i], atoms.names[i], el)
  }

  // 三维空间哈希网格（cellSize = 6.0 Å，覆盖 12 Å ESP 截断只需查 [-2..2] 邻格）
  const cellSize = 6.0
  const invCell = 1 / cellSize
  const grid = new Map<string, number[]>()
  const cellCoords = new Int32Array(n * 3)

  for (let i = 0; i < n; i++) {
    if (!isHeavy[i]) continue
    const cx = Math.floor(pos[i * 3] * invCell)
    const cy = Math.floor(pos[i * 3 + 1] * invCell)
    const cz = Math.floor(pos[i * 3 + 2] * invCell)
    cellCoords[i * 3] = cx
    cellCoords[i * 3 + 1] = cy
    cellCoords[i * 3 + 2] = cz
    const key = `${cx},${cy},${cz}`
    let list = grid.get(key)
    if (!list) {
      list = []
      grid.set(key, list)
    }
    list.push(i)
  }

  const esp = new Float32Array(n)
  const mlp = new Float32Array(n)
  const espCutoff2 = 12.0 * 12.0
  const mlpCutoff2 = 7.5 * 7.5
  const coulombConst = 332.06 / 4.0 // ε = 4r → V = 332.06 * q / (4 * r^2)
  const rSoft2 = 2.0 * 2.0 // 2 Å 软化半径防止自项发散

  let espMin = Infinity
  let espMax = -Infinity
  let espNegCount = 0
  let espPosCount = 0
  let mlpMin = Infinity
  let mlpMax = -Infinity
  let mlpPhilCount = 0
  let mlpPhobCount = 0

  for (let i = 0; i < n; i++) {
    const xi = pos[i * 3]
    const yi = pos[i * 3 + 1]
    const zi = pos[i * 3 + 2]
    const cx = isHeavy[i] ? cellCoords[i * 3] : Math.floor(xi * invCell)
    const cy = isHeavy[i] ? cellCoords[i * 3 + 1] : Math.floor(yi * invCell)
    const cz = isHeavy[i] ? cellCoords[i * 3 + 2] : Math.floor(zi * invCell)

    let vEsp = 0
    let wLipoSum = 0
    let wSum = 0

    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`)
          if (!bucket) continue
          for (let b = 0; b < bucket.length; b++) {
            const j = bucket[b]
            const rx = xi - pos[j * 3]
            const ry = yi - pos[j * 3 + 1]
            const rz = zi - pos[j * 3 + 2]
            const d2 = rx * rx + ry * ry + rz * rz
            if (d2 > espCutoff2) continue

            const qj = charges[j]
            if (qj !== 0) {
              vEsp += (coulombConst * qj) / (d2 + rSoft2)
            }
            if (d2 <= mlpCutoff2) {
              const fj = lipos[j]
              const w = Math.exp(-Math.sqrt(d2) / 2.4)
              wLipoSum += fj * w
              wSum += w
            }
          }
        }
      }
    }

    esp[i] = vEsp
    const vMlp = wSum > 1e-6 ? wLipoSum / wSum : 0
    mlp[i] = vMlp

    if (isHeavy[i]) {
      if (vEsp < espMin) espMin = vEsp
      if (vEsp > espMax) espMax = vEsp
      if (vEsp <= -2.0) espNegCount++
      else if (vEsp >= 2.0) espPosCount++

      if (vMlp < mlpMin) mlpMin = vMlp
      if (vMlp > mlpMax) mlpMax = vMlp
      if (vMlp <= -0.2) mlpPhilCount++
      else if (vMlp >= 0.2) mlpPhobCount++
    }
  }

  const field: SurfacePotentialField = {
    esp,
    mlp,
    espMin: Number.isFinite(espMin) ? espMin : 0,
    espMax: Number.isFinite(espMax) ? espMax : 0,
    espNegCount,
    espPosCount,
    mlpMin: Number.isFinite(mlpMin) ? mlpMin : 0,
    mlpMax: Number.isFinite(mlpMax) ? mlpMax : 0,
    mlpPhilCount,
    mlpPhobCount,
  }
  fieldCache.set(structure, field)
  return field
}

// 纯 TypeScript 本地单点突变效应模拟引擎（零外部依赖）：
// 基于主链局部坐标系重建 20 种标准氨基酸侧链、采样经典 χ1 旋转异构体（rotamer），
// 定量评估空间碰撞（steric clashes）、氢键/盐桥得失、体积/电荷/疏水性变化与埋藏度。
import { create } from 'zustand'
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'

export interface ResidueInteraction {
  kind: 'hbond' | 'salt_bridge' | 'metal'
  selfAtom: string
  partnerResidue: string
  partnerAtom: string
  distance: number
}

export interface ClashDetail {
  selfAtom: string
  partnerResidue: string
  partnerAtom: string
  distance: number
  overlap: number
  severe: boolean
}

export interface MutationSimulationResult {
  structure: string
  chain: string
  resSeq: number
  wtResName: string
  mutResName: string
  mutationLabel: string
  burialState: 'buried' | 'partially_buried' | 'exposed'
  neighborHeavyAtomsWithin6A: number
  rotamersEvaluated: number
  bestRotamerChi1Deg: number | null
  bestRotamerChi2Deg: number | null
  estimatedDdG: number
  clashCount: number
  severeClashCount: number
  worstOverlapAngstrom: number
  clashes: ClashDetail[]
  deltaVolumeA3: number
  deltaCharge: number
  deltaHydropathy: number
  wtInteractions: ResidueInteraction[]
  mutantInteractions: ResidueInteraction[]
  lostInteractions: ResidueInteraction[]
  gainedInteractions: ResidueInteraction[]
  verdict: 'neutral_or_tolerated' | 'mild_perturbation' | 'destabilizing_clash' | 'destabilizing_hbond_or_cavity'
  rationale: string
  selectExpr: string
  focusCommand: string
}

/** V4-B / V5-B：3D 原位点突变侧链叠层、空间碰撞虚线与 PDB 导出几何数据 */
export interface MutantOverlayGeometry {
  mutationLabel: string
  chain: string
  resSeq: number
  mutResName: string
  caPos: [number, number, number]
  atoms: Array<{ name: string; el: string; pos: [number, number, number] }>
  bonds: Array<[[number, number, number], [number, number, number]]>
  clashes: Array<{ a: [number, number, number]; b: [number, number, number]; severe: boolean; distance: number }>
}

const AA1_TO_3: Record<string, string> = {
  A: 'ALA', R: 'ARG', N: 'ASN', D: 'ASP', C: 'CYS',
  Q: 'GLN', E: 'GLU', G: 'GLY', H: 'HIS', I: 'ILE',
  L: 'LEU', K: 'LYS', M: 'MET', F: 'PHE', P: 'PRO',
  S: 'SER', T: 'THR', W: 'TRP', Y: 'TYR', V: 'VAL',
}

const AA3_TO_1: Record<string, string> = Object.fromEntries(
  Object.entries(AA1_TO_3).map(([k, v]) => [v, k]),
)

// Zamyatnin 标准残基体积 (Å³)
const AA_VOLUME: Record<string, number> = {
  GLY: 60, ALA: 89, SER: 89, CYS: 109, ASP: 111, PRO: 113, ASN: 114, THR: 116,
  GLU: 138, VAL: 140, GLN: 144, HIS: 153, MET: 163, ILE: 167, LEU: 167, LYS: 169,
  ARG: 173, PHE: 190, TYR: 194, TRP: 228,
}

// 生理 pH 7.4 近似电荷
const AA_CHARGE: Record<string, number> = {
  ASP: -1, GLU: -1, LYS: 1, ARG: 1, HIS: 0.1,
}

// Kyte-Doolittle 疏水性指数
const AA_KD: Record<string, number> = {
  ILE: 4.5, VAL: 4.2, LEU: 3.8, PHE: 2.8, CYS: 2.5, MET: 1.9, ALA: 1.8,
  GLY: -0.4, THR: -0.7, SER: -0.8, TRP: -0.9, TYR: -1.3, PRO: -1.6,
  HIS: -3.2, GLU: -3.5, GLN: -3.5, ASP: -3.5, ASN: -3.5, LYS: -3.9, ARG: -4.5,
}

const POLAR_ELS = new Set(['N', 'O', 'F', 'S'])
const BACKBONE_NAMES = new Set(['N', 'CA', 'C', 'O', 'OXT'])

interface LocalAtomSpec {
  name: string
  el: string
  /** 相对于 CB 原点、以 CA→CB 为 +Z 轴的理想局部坐标 (Å) */
  pos: [number, number, number]
}

// 20 种标准氨基酸的侧链重原子局部几何（CB 位于 [0,0,0]，CA→CB 方向为 +Z，χ1 绕 Z 轴旋转）
const SIDECHAIN_TEMPLATES: Record<string, LocalAtomSpec[]> = {
  GLY: [],
  ALA: [{ name: 'CB', el: 'C', pos: [0, 0, 0] }],
  SER: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'OG', el: 'O', pos: [1.34, 0, 0.48] },
  ],
  CYS: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'SG', el: 'S', pos: [1.70, 0, 0.61] },
  ],
  VAL: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG1', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CG2', el: 'C', pos: [-0.72, 1.25, 0.51] },
  ],
  THR: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'OG1', el: 'O', pos: [1.34, 0, 0.48] },
    { name: 'CG2', el: 'C', pos: [-0.72, 1.25, 0.51] },
  ],
  ILE: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG1', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CG2', el: 'C', pos: [-0.72, 1.25, 0.51] },
    { name: 'CD1', el: 'C', pos: [1.44, 0, 2.04] },
  ],
  LEU: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD1', el: 'C', pos: [1.44, 0, 2.04] },
    { name: 'CD2', el: 'C', pos: [2.16, 1.25, 0.0] },
  ],
  ASP: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'OD1', el: 'O', pos: [1.44, 0, 1.76] },
    { name: 'OD2', el: 'O', pos: [2.52, 0, -0.11] },
  ],
  ASN: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'OD1', el: 'O', pos: [1.44, 0, 1.76] },
    { name: 'ND2', el: 'N', pos: [2.56, 0, -0.14] },
  ],
  GLU: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD', el: 'C', pos: [1.44, 0, 2.04] },
    { name: 'OE1', el: 'O', pos: [2.52, 0, 2.66] },
    { name: 'OE2', el: 'O', pos: [0.36, 0, 2.66] },
  ],
  GLN: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD', el: 'C', pos: [1.44, 0, 2.04] },
    { name: 'OE1', el: 'O', pos: [2.52, 0, 2.66] },
    { name: 'NE2', el: 'N', pos: [0.32, 0, 2.69] },
  ],
  MET: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'SD', el: 'S', pos: [1.44, 0, 2.31] },
    { name: 'CE', el: 'C', pos: [2.98, 0, 3.05] },
  ],
  LYS: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD', el: 'C', pos: [1.44, 0, 2.04] },
    { name: 'CE', el: 'C', pos: [2.88, 0, 2.55] },
    { name: 'NZ', el: 'N', pos: [2.88, 0, 4.04] },
  ],
  ARG: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD', el: 'C', pos: [1.44, 0, 2.04] },
    { name: 'NE', el: 'N', pos: [2.82, 0, 2.53] },
    { name: 'CZ', el: 'C', pos: [3.08, 0, 3.84] },
    { name: 'NH1', el: 'N', pos: [4.35, 0, 4.28] },
    { name: 'NH2', el: 'N', pos: [2.06, 0, 4.71] },
  ],
  HIS: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'ND1', el: 'N', pos: [2.56, 0, -0.25] },
    { name: 'CD2', el: 'C', pos: [1.88, 0, 1.81] },
    { name: 'CE1', el: 'C', pos: [3.65, 0, 0.55] },
    { name: 'NE2', el: 'N', pos: [3.25, 0, 1.82] },
  ],
  PHE: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD1', el: 'C', pos: [2.14, 0, 1.72] },
    { name: 'CD2', el: 'C', pos: [2.14, 0, -0.70] },
    { name: 'CE1', el: 'C', pos: [3.53, 0, 1.72] },
    { name: 'CE2', el: 'C', pos: [3.53, 0, -0.70] },
    { name: 'CZ', el: 'C', pos: [4.23, 0, 0.51] },
  ],
  TYR: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD1', el: 'C', pos: [2.14, 0, 1.72] },
    { name: 'CD2', el: 'C', pos: [2.14, 0, -0.70] },
    { name: 'CE1', el: 'C', pos: [3.53, 0, 1.72] },
    { name: 'CE2', el: 'C', pos: [3.53, 0, -0.70] },
    { name: 'CZ', el: 'C', pos: [4.23, 0, 0.51] },
    { name: 'OH', el: 'O', pos: [5.60, 0, 0.51] },
  ],
  TRP: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.44, 0, 0.51] },
    { name: 'CD1', el: 'C', pos: [1.96, 0, 1.79] },
    { name: 'CD2', el: 'C', pos: [2.56, 0, -0.37] },
    { name: 'NE1', el: 'N', pos: [3.33, 0, 1.75] },
    { name: 'CE2', el: 'C', pos: [3.72, 0, 0.43] },
    { name: 'CE3', el: 'C', pos: [2.62, 0, -1.76] },
    { name: 'CZ2', el: 'C', pos: [4.95, 0, -0.14] },
    { name: 'CZ3', el: 'C', pos: [3.85, 0, -2.33] },
    { name: 'CH2', el: 'C', pos: [5.00, 0, -1.53] },
  ],
  PRO: [
    { name: 'CB', el: 'C', pos: [0, 0, 0] },
    { name: 'CG', el: 'C', pos: [1.36, 0.45, -0.45] },
    { name: 'CD', el: 'C', pos: [0.95, 1.25, -1.55] },
  ],
}

type Vec3 = [number, number, number]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}

/** Rodrigues 绕任意轴旋转（局部坐标系内用于 χ2 二面角采样） */
function rotateAroundAxis(pt: Vec3, origin: Vec3, axisUnit: Vec3, rad: number): Vec3 {
  const v = sub(pt, origin)
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const kDotV = dot(axisUnit, v)
  const kCrossV = cross(axisUnit, v)
  return [
    origin[0] + v[0] * c + kCrossV[0] * s + axisUnit[0] * kDotV * (1 - c),
    origin[1] + v[1] * c + kCrossV[1] * s + axisUnit[1] * kDotV * (1 - c),
    origin[2] + v[2] * c + kCrossV[2] * s + axisUnit[2] * kDotV * (1 - c),
  ]
}

/** 简化 Dunbrack χ2 典型旋转异构体角度（度） */
const CHI2_ANGLES: Record<string, number[]> = {
  PHE: [90, 0, -90],
  TYR: [90, 0, -90],
  HIS: [90, 0, -90],
  TRP: [90, -90, 0, 180],
  ASP: [-30, 0, 30, 90],
  ASN: [-30, 0, 30, 90],
  GLU: [-60, 180, 60],
  GLN: [-60, 180, 60],
  LEU: [-60, 180, 60],
  ILE: [-60, 180, 60],
  MET: [-60, 180, 60],
  LYS: [-60, 180, 60],
  ARG: [-60, 180, 60],
}

/** 经验稳定性 ΔΔG 估算（kcal/mol；正值=去稳定，负值=稳定） */
function estimateEmpiricalDdG(params: {
  burialState: MutationSimulationResult['burialState']
  wtRes: string
  mutRes: string
  deltaVolumeA3: number
  deltaHydropathy: number
  clashCount: number
  severeClashCount: number
  worstOverlapAngstrom: number
  lostInteractions: ResidueInteraction[]
  gainedInteractions: ResidueInteraction[]
}): number {
  const mild = Math.max(0, params.clashCount - params.severeClashCount)
  let ddg = params.severeClashCount * 1.8 + mild * 0.55 + params.worstOverlapAngstrom * 1.2

  // 埋藏核心空腔惩罚
  if (params.burialState === 'buried' && params.deltaVolumeA3 < -25) {
    ddg += Math.abs(params.deltaVolumeA3) * 0.025
  } else if (params.burialState === 'partially_buried' && params.deltaVolumeA3 < -35) {
    ddg += Math.abs(params.deltaVolumeA3) * 0.012
  }

  // 氢键 / 盐桥 / 金属配位得失
  for (const l of params.lostInteractions) {
    ddg += (l.kind === 'salt_bridge' || l.kind === 'metal') ? 1.35 : 0.85
  }
  for (const g of params.gainedInteractions) {
    ddg -= (g.kind === 'salt_bridge' || g.kind === 'metal') ? 0.70 : 0.45
  }

  // 疏水核心引入净电荷惩罚
  const wtQ = Math.abs(AA_CHARGE[params.wtRes] ?? 0)
  const mutQ = Math.abs(AA_CHARGE[params.mutRes] ?? 0)
  if (params.burialState === 'buried' && mutQ >= 0.9 && wtQ < 0.5) {
    ddg += 1.6
  }

  // 无严重碰撞时的核心疏水堆积增益
  if (params.burialState === 'buried' && params.deltaHydropathy > 0 && params.severeClashCount === 0) {
    ddg -= params.deltaHydropathy * 0.22
  }

  return Number(Math.max(-4.5, Math.min(12.0, ddg)).toFixed(2))
}

export function normalizeTargetAa(raw: string): string | null {
  const t = raw.trim().toUpperCase()
  if (t.length === 1 && AA1_TO_3[t]) return AA1_TO_3[t]
  if (t.length === 3 && SIDECHAIN_TEMPLATES[t]) return t
  return null
}

/** 解析突变简写（如 "A:H58W"、"H58W"、"A:HIS58TRP"） */
export function parseMutationShorthand(
  raw: string,
  data: StructureData,
): { chain: string; resSeq: number; toRes: string } | null {
  const m = raw.trim().match(/^(?:([A-Za-z0-9])\s*:\s*)?([A-Za-z]{1,3})?\s*(-?\d+)\s*([A-Za-z]{1,3})$/)
  if (!m) return null
  const chain = m[1]
    ? m[1].toUpperCase()
    : (data.chains.find(c => c.type === 'protein')?.id ?? data.chains[0]?.id ?? 'A')
  const resSeq = Number(m[3])
  const toRes = m[4]
  if (!Number.isFinite(resSeq) || !toRes) return null
  return { chain, resSeq, toRes }
}

/** 内部核心引擎：同时产出定量结果与可选 3D 叠层几何 */
function simulatePointMutationCore(
  data: StructureData,
  opts: { chain: string; resSeq: number; toRes: string },
): { result: MutationSimulationResult; overlay: MutantOverlayGeometry; rotamers: RotamerCandidate[] } | { error: string } {
  const mutRes = normalizeTargetAa(opts.toRes)
  if (!mutRes) {
    return { error: `Unknown target amino acid "${opts.toRes}". Use 1-letter (e.g. A, W, E) or 3-letter (e.g. ALA, TRP, GLU) standard amino acid code.` }
  }
  const chainQ = opts.chain.trim().toUpperCase()
  const resIdx = data.residues.findIndex(
    r => r.polymer && !r.water && r.chainId.trim().toUpperCase() === chainQ && r.resSeq === opts.resSeq,
  )
  if (resIdx < 0) {
    return { error: `Residue ${opts.chain}:${opts.resSeq} not found in polymer chains of "${data.name}".` }
  }

  const res = data.residues[resIdx]
  const wtRes = res.resName.trim().toUpperCase()
  const pos = data.atoms.positions
  const els = data.atoms.elements
  const names = data.atoms.names

  const getAtomPos = (name: string): Vec3 | null => {
    for (let i = res.start; i < res.end; i++) {
      if (names[i].trim().toUpperCase() === name) {
        return [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]
      }
    }
    return null
  }

  const pN = getAtomPos('N')
  const pCA = getAtomPos('CA')
  const pC = getAtomPos('C')
  if (!pN || !pCA || !pC) {
    return { error: `Residue ${res.resName}${res.resSeq}:${res.chainId} is missing backbone N/CA/C atoms.` }
  }

  // 构建主链局部坐标系并确定理想 CB 位置（保留原生 CB，GLY 则按标准 L-氨基酸四面体几何重建）
  const vN = norm(sub(pN, pCA))
  const vC = norm(sub(pC, pCA))
  const bisector = norm(add(vN, vC))
  const perp = norm(cross(vN, vC))
  const idealCbDir = norm(add(scale(bisector, -0.577), scale(perp, 0.8165)))
  const pCB = getAtomPos('CB') ?? add(pCA, scale(idealCbDir, 1.53))

  // 以 CA→CB 为 +Z 轴，N-CA-CB 平面为 X 轴基准（χ1 = 0° 对应 N-CA-CB-CG 顺式）
  const eZ = norm(sub(pCB, pCA))
  const projN = sub(vN, scale(eZ, dot(vN, eZ)))
  const eX = norm(projN)
  const eY = norm(cross(eZ, eX))

  // 收集 7.5 Å 范围内的周围重原子（排除目标残基本身，相邻肽键原子的 C/N 不计入碰撞）
  const envAtoms: Array<{
    idx: number
    pos: Vec3
    el: string
    vdw: number
    resIdx: number
    resLabel: string
    resName: string
    atomName: string
    isAdjPeptide: boolean
  }> = []

  const rCut2 = 8.5 * 8.5
  let neighbors6A = 0
  for (let i = 0; i < data.atoms.count; i++) {
    const ri = data.atomResidue[i]
    if (ri === resIdx) continue
    const el = els[i].toUpperCase()
    if (el === 'H' || el === 'D') continue
    const rObj = data.residues[ri]
    if (rObj.water) continue
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    const d2 = (x - pCA[0]) ** 2 + (y - pCA[1]) ** 2 + (z - pCA[2]) ** 2
    if (d2 > rCut2) continue
    if (d2 <= 36) neighbors6A++
    const aName = names[i].trim().toUpperCase()
    const isAdj =
      rObj.chainId === res.chainId &&
      ((rObj.resSeq === res.resSeq - 1 && (aName === 'C' || aName === 'O')) ||
        (rObj.resSeq === res.resSeq + 1 && aName === 'N'))
    envAtoms.push({
      idx: i,
      pos: [x, y, z],
      el,
      vdw: elementInfo(el).vdw || 1.7,
      resIdx: ri,
      resLabel: `${rObj.resName}${rObj.resSeq}:${rObj.chainId}`,
      resName: rObj.resName.toUpperCase(),
      atomName: names[i].trim(),
      isAdjPeptide: isAdj,
    })
  }

  const evalInteractions = (sideAtoms: Array<{ name: string; el: string; pos: Vec3 }>, selfResName: string): ResidueInteraction[] => {
    const best = new Map<string, ResidueInteraction>()
    const selfCharge = AA_CHARGE[selfResName] ?? 0
    for (const sa of sideAtoms) {
      if (!POLAR_ELS.has(sa.el)) continue
      for (const ea of envAtoms) {
        if (ea.isAdjPeptide) continue
        const d = Math.hypot(sa.pos[0] - ea.pos[0], sa.pos[1] - ea.pos[1], sa.pos[2] - ea.pos[2])
        if (d > 4.0) continue
        const eaMetal = elementInfo(ea.el).metal
        const eaCharge = AA_CHARGE[ea.resName] ?? 0
        let kind: ResidueInteraction['kind'] | null = null
        if (eaMetal && d <= 2.85) kind = 'metal'
        else if (selfCharge * eaCharge < 0 && POLAR_ELS.has(ea.el) && d <= 4.0) kind = 'salt_bridge'
        else if (POLAR_ELS.has(ea.el) && d <= 3.5) kind = 'hbond'
        if (!kind) continue
        const key = `${ea.resLabel}:${kind}`
        const prev = best.get(key)
        if (!prev || d < prev.distance) {
          best.set(key, {
            kind,
            selfAtom: sa.name,
            partnerResidue: ea.resLabel,
            partnerAtom: ea.atomName,
            distance: Number(d.toFixed(2)),
          })
        }
      }
    }
    return [...best.values()].sort((a, b) => a.distance - b.distance)
  }

  // 计算野生型侧链互作
  const wtSideAtoms: Array<{ name: string; el: string; pos: Vec3 }> = []
  for (let i = res.start; i < res.end; i++) {
    const nm = names[i].trim().toUpperCase()
    const el = els[i].toUpperCase()
    if (el === 'H' || el === 'D' || BACKBONE_NAMES.has(nm)) continue
    wtSideAtoms.push({ name: names[i].trim(), el, pos: [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] })
  }
  const wtInteractions = evalInteractions(wtSideAtoms, wtRes)

  // 采样突变体 χ1 × χ2 双二面角旋转异构体（Dunbrack 风格）
  const template = SIDECHAIN_TEMPLATES[mutRes]
  const chi2Angles = CHI2_ANGLES[mutRes] ?? null
  const chi1Angles = template.length <= 1 || mutRes === 'PRO'
    ? [0]
    : chi2Angles
      ? [-60, 180, 60, -90, 150, -150]
      : [-60, 180, 60, -90, -30, 150, -150, 30, 90]
  const cgTemplateIdx = chi2Angles
    ? template.findIndex(sp => sp.name === 'CG' || sp.name === 'CG1')
    : -1

  const wt1 = AA3_TO_1[wtRes] ?? wtRes
  const mut1 = AA3_TO_1[mutRes] ?? mutRes
  const selectExpr = `(chain ${res.chainId} and resi ${res.resSeq})`
  const mutationLabel = `${res.chainId}:${wt1}${res.resSeq}${mut1}`
  const wtKeys = new Set(wtInteractions.map(x => `${x.partnerResidue}:${x.kind}`))

  const buildBonds = (placedAtoms: Array<{ name: string; el: string; pos: Vec3 }>): Array<[Vec3, Vec3]> => {
    const bonds: Array<[Vec3, Vec3]> = []
    if (placedAtoms.length > 0) {
      bonds.push([pCA, placedAtoms[0].pos])
      for (let i = 0; i < placedAtoms.length; i++) {
        for (let j = i + 1; j < placedAtoms.length; j++) {
          const a = placedAtoms[i].pos
          const b = placedAtoms[j].pos
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
          if (d >= 0.8 && d <= 1.92) bonds.push([a, b])
        }
      }
    }
    return bonds
  }

  const deltaVolumeA3 = (AA_VOLUME[mutRes] ?? 130) - (AA_VOLUME[wtRes] ?? 130)
  const deltaCharge = Number(((AA_CHARGE[mutRes] ?? 0) - (AA_CHARGE[wtRes] ?? 0)).toFixed(1))
  const deltaHydropathy = Number(((AA_KD[mutRes] ?? 0) - (AA_KD[wtRes] ?? 0)).toFixed(1))
  const burialState: MutationSimulationResult['burialState'] =
    neighbors6A >= 42 ? 'buried' : neighbors6A >= 22 ? 'partially_buried' : 'exposed'

  const rawCandidates: Array<Omit<RotamerCandidate, 'rank'>> = []
  const chi2Loop = chi2Angles && cgTemplateIdx >= 0 ? chi2Angles : [null]
  const cgLocalPos: Vec3 | null = cgTemplateIdx >= 0 ? template[cgTemplateIdx].pos : null
  const chi2LocalAxis: Vec3 | null = cgLocalPos ? norm(cgLocalPos) : null

  for (const deg1 of chi1Angles) {
    const rad1 = (deg1 * Math.PI) / 180
    const cosA = Math.cos(rad1)
    const sinA = Math.sin(rad1)
    for (const deg2 of chi2Loop) {
      const rad2 = deg2 !== null ? (deg2 * Math.PI) / 180 : 0
      const placed = template.map((sp, spIdx) => {
        let pLocal: Vec3 = sp.pos
        // 对 CG/CG1 之后的远端原子施加 χ2 旋转（排除 ILE 的 CG2 分支）
        if (deg2 !== null && cgLocalPos && chi2LocalAxis && spIdx > cgTemplateIdx && sp.name !== 'CG2') {
          pLocal = rotateAroundAxis(sp.pos, cgLocalPos, chi2LocalAxis, rad2)
        }
        const lx = pLocal[0] * cosA - pLocal[1] * sinA
        const ly = pLocal[0] * sinA + pLocal[1] * cosA
        const lz = pLocal[2]
        const world: Vec3 = [
          pCB[0] + lx * eX[0] + ly * eY[0] + lz * eZ[0],
          pCB[1] + lx * eX[1] + ly * eY[1] + lz * eZ[1],
          pCB[2] + lx * eX[2] + ly * eY[2] + lz * eZ[2],
        ]
        return { name: sp.name, el: sp.el, pos: world, vdw: elementInfo(sp.el).vdw || 1.7 }
      })

      const clashes: ClashDetail[] = []
      const clashSegs: Array<{ a: Vec3; b: Vec3; severe: boolean; distance: number }> = []
      let penalty = 0
      for (const ma of placed) {
        for (const ea of envAtoms) {
          if (ea.isAdjPeptide) continue
          if (ma.name === 'CB' && ea.resIdx === resIdx) continue
          const d = Math.hypot(ma.pos[0] - ea.pos[0], ma.pos[1] - ea.pos[1], ma.pos[2] - ea.pos[2])
          const isPolarPair = POLAR_ELS.has(ma.el) && POLAR_ELS.has(ea.el)
          const allow = isPolarPair ? 0.85 : 0.55
          const minAllowed = ma.vdw + ea.vdw - allow
          const overlap = minAllowed - d
          if (overlap > 0.15) {
            const severe = overlap > 0.6 || d < 2.2
            clashes.push({
              selfAtom: ma.name,
              partnerResidue: ea.resLabel,
              partnerAtom: ea.atomName,
              distance: Number(d.toFixed(2)),
              overlap: Number(overlap.toFixed(2)),
              severe,
            })
            clashSegs.push({ a: ma.pos, b: ea.pos, severe, distance: Number(d.toFixed(2)) })
            penalty += severe ? overlap * 12 : overlap * 3
          }
        }
      }

      clashes.sort((a, b) => b.overlap - a.overlap)
      const mutInt = evalInteractions(placed, mutRes)
      const totalScore = penalty - mutInt.length * 1.5
      const placedSlim = placed.map(p => ({ name: p.name, el: p.el, pos: p.pos }))
      const mutKeys = new Set(mutInt.map(x => `${x.partnerResidue}:${x.kind}`))
      const lostInt = wtInteractions.filter(x => !mutKeys.has(`${x.partnerResidue}:${x.kind}`))
      const gainedInt = mutInt.filter(x => !wtKeys.has(`${x.partnerResidue}:${x.kind}`))
      const severeCount = clashes.filter(c => c.severe).length
      const worstOverlap = clashes[0]?.overlap ?? 0
      const estimatedDdG = estimateEmpiricalDdG({
        burialState,
        wtRes,
        mutRes,
        deltaVolumeA3,
        deltaHydropathy,
        clashCount: clashes.length,
        severeClashCount: severeCount,
        worstOverlapAngstrom: worstOverlap,
        lostInteractions: lostInt,
        gainedInteractions: gainedInt,
      })

      rawCandidates.push({
        chi1Deg: template.length <= 1 ? null : deg1,
        chi2Deg: deg2,
        estimatedDdG,
        score: Number(totalScore.toFixed(2)),
        clashCount: clashes.length,
        severeClashCount: severeCount,
        worstOverlapAngstrom: worstOverlap,
        clashes: clashes.slice(0, 12),
        interactions: mutInt,
        lostInteractions: lostInt,
        gainedInteractions: gainedInt,
        overlay: {
          mutationLabel,
          chain: res.chainId,
          resSeq: res.resSeq,
          mutResName: mutRes,
          caPos: pCA,
          atoms: placedSlim,
          bonds: buildBonds(placedSlim),
          clashes: clashSegs.slice(0, 24),
        },
      })
    }
  }

  const totalEvaluated = rawCandidates.length
  rawCandidates.sort((a, b) => a.score - b.score)
  // 保留前 12 个最优构象（覆盖 χ1/χ2 主导低能盆地，保持 UI 简洁）
  const rotamers: RotamerCandidate[] = rawCandidates.slice(0, 12).map((c, idx) => ({ ...c, rank: idx + 1 }))
  const best = rotamers[0]

  let verdict: MutationSimulationResult['verdict'] = 'neutral_or_tolerated'
  let rationale = 'Minimal steric clash and preserved local interaction network; likely tolerated.'
  if (best.severeClashCount > 0 || best.worstOverlapAngstrom >= 0.6) {
    verdict = 'destabilizing_clash'
    rationale = `Severe steric clash (${best.severeClashCount} severe, max overlap ${best.worstOverlapAngstrom} Å) remains even in the best χ1/χ2 rotamer; likely destabilizing unless backbone relaxes.`
  } else if (best.lostInteractions.length > best.gainedInteractions.length && (best.lostInteractions.some(i => i.kind === 'metal' || i.kind === 'salt_bridge') || best.lostInteractions.length >= 2)) {
    verdict = 'destabilizing_hbond_or_cavity'
    rationale = `Disrupts ${best.lostInteractions.length} native polar/coordination interaction(s) (${best.lostInteractions.map(i => `${i.partnerResidue} ${i.kind}`).join(', ')}); likely impairs stability or binding.`
  } else if (burialState === 'buried' && deltaVolumeA3 <= -45) {
    verdict = 'destabilizing_hbond_or_cavity'
    rationale = `Creates a buried cavity (ΔVolume ${deltaVolumeA3} Å³) in the hydrophobic core; likely destabilizing.`
  } else if (best.clashCount > 0 || Math.abs(deltaCharge) >= 1 || best.lostInteractions.length > 0) {
    verdict = 'mild_perturbation'
    rationale = `Moderate local adjustment (clashes: ${best.clashCount}, ΔCharge: ${deltaCharge > 0 ? `+${deltaCharge}` : deltaCharge}, lost interactions: ${best.lostInteractions.length}).`
  }

  const result: MutationSimulationResult = {
    structure: data.name,
    chain: res.chainId,
    resSeq: res.resSeq,
    wtResName: wtRes,
    mutResName: mutRes,
    mutationLabel,
    burialState,
    neighborHeavyAtomsWithin6A: neighbors6A,
    rotamersEvaluated: totalEvaluated,
    bestRotamerChi1Deg: best.chi1Deg,
    bestRotamerChi2Deg: best.chi2Deg,
    estimatedDdG: best.estimatedDdG,
    clashCount: best.clashCount,
    severeClashCount: best.severeClashCount,
    worstOverlapAngstrom: best.worstOverlapAngstrom,
    clashes: best.clashes.slice(0, 10),
    deltaVolumeA3,
    deltaCharge,
    deltaHydropathy,
    wtInteractions,
    mutantInteractions: best.interactions,
    lostInteractions: best.lostInteractions,
    gainedInteractions: best.gainedInteractions,
    verdict,
    rationale,
    selectExpr,
    focusCommand: `zoom byres(within 6 of ${selectExpr})`,
  }

  return { result, overlay: best.overlay, rotamers }
}

export interface RotamerCandidate {
  /** 1-based 排序（1 = 最优低碰撞构象） */
  rank: number
  chi1Deg: number | null
  chi2Deg: number | null
  estimatedDdG: number
  score: number
  clashCount: number
  severeClashCount: number
  worstOverlapAngstrom: number
  clashes: ClashDetail[]
  interactions: ResidueInteraction[]
  lostInteractions: ResidueInteraction[]
  gainedInteractions: ResidueInteraction[]
  overlay: MutantOverlayGeometry
}

/** 模拟蛋白单点突变（含 χ1 旋转异构体搜索、空间碰撞检测与氢键/盐桥得失评估） */
export function simulatePointMutation(
  data: StructureData,
  opts: { chain: string; resSeq: number; toRes: string },
): MutationSimulationResult | { error: string } {
  const r = simulatePointMutationCore(data, opts)
  return 'error' in r ? r : r.result
}

/** V4-B：计算突变体定量结果 + 3D 原位侧链与碰撞虚线叠层几何 */
export function computeMutantOverlayGeometry(
  data: StructureData,
  opts: { chain: string; resSeq: number; toRes: string; rotamerRank?: number },
): { result: MutationSimulationResult; overlay: MutantOverlayGeometry; rotamers: RotamerCandidate[] } | { error: string } {
  const r = simulatePointMutationCore(data, opts)
  if ('error' in r) return r
  if (opts.rotamerRank && opts.rotamerRank >= 1 && opts.rotamerRank <= r.rotamers.length) {
    const picked = r.rotamers[opts.rotamerRank - 1]
    return { result: r.result, overlay: picked.overlay, rotamers: r.rotamers }
  }
  return r
}

export interface ComboMutationEntry {
  /** 唯一位点键：CHAIN:RESSEQ */
  siteKey: string
  result: MutationSimulationResult
  rotamer: RotamerCandidate
}

/** 交互式点突变与 Rotamer 浏览器全局状态（供 MutagenesisSection 与 CLI 共享同步） */
export interface MutationStoreState {
  structureId: string | null
  result: MutationSimulationResult | null
  rotamers: RotamerCandidate[]
  activeRotamerIdx: number
  combo: ComboMutationEntry[]
  setMutation: (structureId: string, result: MutationSimulationResult, rotamers: RotamerCandidate[], activeIdx?: number) => void
  selectRotamer: (idx: number) => void
  addToCombo: (structureId: string, result: MutationSimulationResult, rotamer: RotamerCandidate) => void
  removeFromCombo: (siteKey: string) => void
  clearCombo: () => void
  clear: () => void
}

export const useMutationStore = create<MutationStoreState>((set) => ({
  structureId: null,
  result: null,
  rotamers: [],
  activeRotamerIdx: 0,
  combo: [],
  setMutation: (structureId, result, rotamers, activeIdx = 0) =>
    set(s => ({
      structureId,
      result,
      rotamers,
      activeRotamerIdx: Math.max(0, Math.min(activeIdx, Math.max(0, rotamers.length - 1))),
      combo: s.structureId === structureId ? s.combo : [],
    })),
  selectRotamer: (idx) =>
    set(s => ({ activeRotamerIdx: Math.max(0, Math.min(idx, Math.max(0, s.rotamers.length - 1))) })),
  addToCombo: (structureId, result, rotamer) =>
    set(s => {
      const base = s.structureId === structureId ? s.combo : []
      const siteKey = `${result.chain.toUpperCase()}:${result.resSeq}`
      const next = [...base.filter(e => e.siteKey !== siteKey), { siteKey, result, rotamer }]
      return { structureId, combo: next }
    }),
  removeFromCombo: (siteKey) =>
    set(s => ({ combo: s.combo.filter(e => e.siteKey !== siteKey) })),
  clearCombo: () => set({ combo: [] }),
  clear: () => set({ structureId: null, result: null, rotamers: [], activeRotamerIdx: 0, combo: [] }),
}))

/** V5-B：将单点或多点最优旋转异构体突变侧链坐标回写到原结构，导出标准 PDB 文本（可供下游对接 / AF3 / Boltz 复核） */
export function buildMutantPdbText(data: StructureData, overlays: MutantOverlayGeometry[]): string {
  const padL = (v: string, w: number) => v.slice(0, w).padEnd(w)
  const padR = (v: string | number, w: number) => String(v).slice(0, w).padStart(w)
  const fmt = (v: number, w: number, d = 3) => (Number.isNaN(v) ? '0' : v.toFixed(d)).padStart(w).slice(0, w)
  const atomNameField = (name: string, element: string): string => {
    let n = name.slice(0, 4)
    if (n.length >= 4) return n
    if (element.trim().length < 2) n = ' ' + n
    return n.padEnd(4).slice(0, 4)
  }

  const byKey = new Map<string, MutantOverlayGeometry>()
  for (const ov of overlays) {
    byKey.set(`${ov.chain.toUpperCase()}:${ov.resSeq}`, ov)
  }

  const lines: string[] = [
    `REMARK 200 MOLVISION IN-SILICO MUTANT (${overlays.map(o => o.mutationLabel).join(', ')})`,
    `REMARK 200 PARENT STRUCTURE: ${data.name}`,
  ]
  if (data.crystal) {
    const c = data.crystal
    const sg = padL((c.spaceGroup || 'P 1').trim() || 'P 1', 11)
    lines.push(
      `CRYST1${fmt(c.a, 9)}${fmt(c.b, 9)}${fmt(c.c, 9)}${fmt(c.alpha, 7, 2)}${fmt(c.beta, 7, 2)}${fmt(c.gamma, 7, 2)} ${sg}          1`,
    )
  }

  const a = data.atoms
  let serial = 0
  let prevChain: string | null = null
  let prevRes: { resName: string; resSeq: number; iCode: string } | null = null
  const emittedMutantSidechain = new Set<string>()

  const emitMutantSidechain = (ov: MutantOverlayGeometry, chain: string, iCode: string, bfactor: number) => {
    const key = `${ov.chain.toUpperCase()}:${ov.resSeq}`
    if (emittedMutantSidechain.has(key)) return
    emittedMutantSidechain.add(key)
    for (const ma of ov.atoms) {
      serial = (serial + 1) % 100000
      const name = atomNameField(ma.name, ma.el)
      const elem = ma.el.toUpperCase().padStart(2).slice(0, 2)
      lines.push(
        `ATOM  ${padR(serial, 5)} ${name} ${padL(ov.mutResName.slice(0, 3), 3)} ${chain}${padR(ov.resSeq, 4)}${iCode ? iCode.slice(0, 1) : ' '}   ` +
        `${fmt(ma.pos[0], 8)}${fmt(ma.pos[1], 8)}${fmt(ma.pos[2], 8)}` +
        `${fmt(1, 6, 2)}${fmt(bfactor, 6, 2)}          ${elem}  `,
      )
    }
  }

  for (let i = 0; i < a.count; i++) {
    const chain = (a.chainIds[i] || ' ').slice(0, 1)
    const key = `${(a.chainIds[i] || '').toUpperCase()}:${a.resSeqs[i]}`
    const ov = !a.hetero[i] ? byKey.get(key) : undefined

    if (prevRes && (chain !== prevChain || a.resSeqs[i] !== prevRes.resSeq)) {
      const prevKey = `${(prevChain ?? '').toUpperCase()}:${prevRes.resSeq}`
      const prevOv = byKey.get(prevKey)
      if (prevOv) emitMutantSidechain(prevOv, prevChain ?? ' ', prevRes.iCode, 20)
    }

    if (prevChain !== null && chain !== prevChain && prevRes) {
      serial = (serial + 1) % 100000
      lines.push(`TER   ${padR(serial, 5)}      ${padL(prevRes.resName.slice(0, 3), 3)} ${prevChain}${padR(prevRes.resSeq, 4)}${prevRes.iCode ? prevRes.iCode.slice(0, 1) : ' '}`)
    }

    const atomName = (a.names[i] || 'X').toUpperCase()
    const iCode = a.iCodes[i] || ''
    if (ov) {
      if (!BACKBONE_NAMES.has(atomName)) continue
      prevChain = chain
      prevRes = { resName: ov.mutResName, resSeq: a.resSeqs[i], iCode }
      serial = (serial + 1) % 100000
      const name = atomNameField(a.names[i] || 'X', a.elements[i] || 'X')
      const elem = (a.elements[i] || 'X').toUpperCase().padStart(2).slice(0, 2)
      lines.push(
        `ATOM  ${padR(serial, 5)} ${name} ${padL(ov.mutResName.slice(0, 3), 3)} ${chain}${padR(a.resSeqs[i], 4)}${iCode ? iCode.slice(0, 1) : ' '}   ` +
        `${fmt(a.positions[i * 3], 8)}${fmt(a.positions[i * 3 + 1], 8)}${fmt(a.positions[i * 3 + 2], 8)}` +
        `${fmt(a.occupancies[i] ?? 1, 6, 2)}${fmt(a.bfactors[i] ?? 20, 6, 2)}          ${elem}  `,
      )
      if (atomName === 'O') emitMutantSidechain(ov, chain, iCode, a.bfactors[i] ?? 20)
      continue
    }

    prevChain = chain
    prevRes = { resName: a.resNames[i] || 'UNK', resSeq: a.resSeqs[i], iCode }
    serial = (serial + 1) % 100000
    const name = atomNameField(a.names[i] || 'X', a.elements[i] || 'X')
    const elem = (a.elements[i] || 'X').toUpperCase().padStart(2).slice(0, 2)
    lines.push(
      `${a.hetero[i] ? 'HETATM' : 'ATOM  '}${padR(serial, 5)} ${name} ` +
      `${padL(prevRes.resName.slice(0, 3), 3)} ${chain}${padR(prevRes.resSeq, 4)}${iCode ? iCode.slice(0, 1) : ' '}   ` +
      `${fmt(a.positions[i * 3], 8)}${fmt(a.positions[i * 3 + 1], 8)}${fmt(a.positions[i * 3 + 2], 8)}` +
      `${fmt(a.occupancies[i] ?? 1, 6, 2)}${fmt(a.bfactors[i] ?? 0, 6, 2)}          ${elem}  `,
    )
  }

  if (prevRes) {
    const lastKey = `${(prevChain ?? '').toUpperCase()}:${prevRes.resSeq}`
    const lastOv = byKey.get(lastKey)
    if (lastOv) emitMutantSidechain(lastOv, prevChain ?? ' ', prevRes.iCode, 20)
    serial = (serial + 1) % 100000
    lines.push(`TER   ${padR(serial, 5)}      ${padL(prevRes.resName.slice(0, 3), 3)} ${prevChain ?? ' '}${padR(prevRes.resSeq, 4)}${prevRes.iCode ? prevRes.iCode.slice(0, 1) : ' '}`)
  }
  lines.push('END')
  return lines.join('\n') + '\n'
}

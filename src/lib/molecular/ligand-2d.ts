// 纯 TypeScript 2D 配体-蛋白互作分析与 LigPlot 风格 SVG 生成器（零外部依赖）：
// 分类金属配位、氢键、盐桥、π-π 堆积与疏水接触，并以配体 PCA 2D 投影 + 去重叠残基环生成矢量 SVG。
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'

export type InteractionKind = 'metal' | 'hbond' | 'salt_bridge' | 'halogen' | 'pi_stack' | 'hydrophobic'

export interface InteractionItem {
  kind: InteractionKind
  ligandAtom: string
  ligandAtomIdx: number
  ligandElement: string
  residue: string
  chain: string
  resName: string
  resSeq: number
  resIdx: number
  proteinAtom: string
  distance: number
}

export interface Ligand2DResidueSummary {
  residue: string
  chain: string
  resName: string
  resSeq: number
  resIdx: number
  primaryKind: InteractionKind
  kinds: InteractionKind[]
  minDistance: number
  closestLigandAtom: string
  closestLigandAtomIdx: number
  closestProteinAtom: string
}

export interface Ligand2DResult {
  structure: string
  ligandLabel: string
  ligandAtomCount: number
  cutoffAngstrom: number
  counts: Record<InteractionKind, number>
  totalInteractions: number
  residues: Ligand2DResidueSummary[]
  interactions: InteractionItem[]
  /** SVG viewBox 尺寸 [680, 460] 与每个残基节点的 2D 坐标（供交互式拖拽微调与点击 3D 联动） */
  viewBox: [number, number]
  residueCoords: Record<number, [number, number]>
  svg: string
  dataUrl: string
}

const POLAR_ELS = new Set(['N', 'O', 'F', 'S'])
const HYDROPHOBIC_ELS = new Set(['C', 'S', 'F', 'CL', 'BR', 'I'])
const AROMATIC_RES = new Set(['PHE', 'TYR', 'TRP', 'HIS'])
const POS_RES_ATOMS: Record<string, Set<string>> = {
  ARG: new Set(['NH1', 'NH2', 'NE', 'CZ']),
  LYS: new Set(['NZ']),
  HIS: new Set(['ND1', 'NE2']),
}
const NEG_RES_ATOMS: Record<string, Set<string>> = {
  ASP: new Set(['OD1', 'OD2']),
  GLU: new Set(['OE1', 'OE2']),
}
const AROMATIC_RING_ATOMS: Record<string, Set<string>> = {
  PHE: new Set(['CG', 'CD1', 'CD2', 'CE1', 'CE2', 'CZ']),
  TYR: new Set(['CG', 'CD1', 'CD2', 'CE1', 'CE2', 'CZ']),
  HIS: new Set(['CG', 'ND1', 'CD2', 'CE1', 'NE2']),
  TRP: new Set(['CG', 'CD1', 'CD2', 'NE1', 'CE2', 'CE3', 'CZ2', 'CZ3', 'CH2']),
}

const HALOGEN_ELS = new Set(['CL', 'BR', 'I'])
const KIND_PRIORITY: Record<InteractionKind, number> = {
  metal: 0,
  salt_bridge: 1,
  hbond: 2,
  halogen: 3,
  pi_stack: 4,
  hydrophobic: 5,
}

const KIND_STYLE: Record<InteractionKind, { color: string; dash: string; label: string; bg: string; border: string }> = {
  metal: { color: '#d97706', dash: '4,2', label: 'Metal', bg: '#fef3c7', border: '#f59e0b' },
  salt_bridge: { color: '#9333ea', dash: '5,3', label: 'Salt', bg: '#f3e8ff', border: '#a855f7' },
  hbond: { color: '#059669', dash: '4,3', label: 'H-bond', bg: '#ecfdf5', border: '#10b981' },
  halogen: { color: '#0891b2', dash: '3,2', label: 'Halogen', bg: '#cffafe', border: '#06b6d4' },
  pi_stack: { color: '#0284c7', dash: '2,3', label: 'π-π', bg: '#e0f2fe', border: '#38bdf8' },
  hydrophobic: { color: '#ea580c', dash: '1.5,3', label: 'Hydro.', bg: '#fff7ed', border: '#fb923c' },
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 3D 点集 2D PCA 投影（基于 3×3 协方差矩阵幂迭代求前 2 主轴，零依赖） */
function project2DPCA(pts: Array<[number, number, number]>): {
  center: [number, number, number]
  u: [number, number, number]
  v: [number, number, number]
  coords: Array<[number, number]>
} {
  const n = pts.length
  if (n === 0) {
    return { center: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0], coords: [] }
  }
  let cx = 0, cy = 0, cz = 0
  for (const [x, y, z] of pts) { cx += x; cy += y; cz += z }
  cx /= n; cy /= n; cz /= n

  // 3×3 协方差矩阵
  let cxx = 0, cxy = 0, cxz = 0, cyy = 0, cyz = 0, czz = 0
  for (const [x, y, z] of pts) {
    const dx = x - cx, dy = y - cy, dz = z - cz
    cxx += dx * dx; cxy += dx * dy; cxz += dx * dz
    cyy += dy * dy; cyz += dy * dz; czz += dz * dz
  }

  const mul = (v: [number, number, number]): [number, number, number] => [
    cxx * v[0] + cxy * v[1] + cxz * v[2],
    cxy * v[0] + cyy * v[1] + cyz * v[2],
    cxz * v[0] + cyz * v[1] + czz * v[2],
  ]
  const norm = (v: [number, number, number]): [number, number, number] => {
    const l = Math.hypot(v[0], v[1], v[2])
    return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [1, 0, 0]
  }
  const dot = (a: [number, number, number], b: [number, number, number]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

  // 第 1 主轴
  let u: [number, number, number] = norm([1, 0.37, 0.19])
  for (let it = 0; it < 24; it++) {
    const next = mul(u)
    if (Math.hypot(next[0], next[1], next[2]) < 1e-8) { u = [1, 0, 0]; break }
    u = norm(next)
  }

  // 第 2 主轴（正交化后幂迭代）
  let v: [number, number, number] = Math.abs(u[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0]
  const proj0 = dot(v, u)
  v = norm([v[0] - proj0 * u[0], v[1] - proj0 * u[1], v[2] - proj0 * u[2]])
  for (let it = 0; it < 24; it++) {
    const next = mul(v)
    const d = dot(next, u)
    const orth: [number, number, number] = [next[0] - d * u[0], next[1] - d * u[1], next[2] - d * u[2]]
    if (Math.hypot(orth[0], orth[1], orth[2]) < 1e-8) break
    v = norm(orth)
  }

  const coords = pts.map(([x, y, z]): [number, number] => {
    const dx = x - cx, dy = y - cy, dz = z - cz
    return [dx * u[0] + dy * u[1] + dz * u[2], dx * v[0] + dy * v[1] + dz * v[2]]
  })
  return { center: [cx, cy, cz], u, v, coords }
}

/** 计算 2D 配体-蛋白互作明细并生成 LigPlot 风格 SVG */
export function computeLigand2DPlot(
  data: StructureData,
  ligandIndices: number[],
  targetIndices: number[],
  options: { cutoff?: number; maxResidues?: number; ligandLabel?: string; residuePositions?: Record<number, [number, number]> } = {},
): Ligand2DResult {
  const cutoff = Math.max(2.5, Math.min(6.0, Number(options.cutoff) || 4.2))
  const maxResidues = Math.max(4, Math.min(24, Number(options.maxResidues) || 14))
  const pos = data.atoms.positions
  const els = data.atoms.elements
  const names = data.atoms.names

  // 过滤重原子（排除 H/D）
  const ligHeavy = ligandIndices.filter(i => els[i] !== 'H' && els[i] !== 'D')
  const ligSet = new Set(ligHeavy)
  const tgtHeavy = targetIndices.filter(i => !ligSet.has(i) && els[i] !== 'H' && els[i] !== 'D')

  // 构建共价邻接表（判断成键对 & 识别配体极性/带电/芳香环境）
  const bondedPairs = new Set<number>()
  const adj = new Map<number, number[]>()
  const addAdj = (a: number, b: number) => {
    let list = adj.get(a)
    if (!list) { list = []; adj.set(a, list) }
    list.push(b)
  }
  const nAtoms = data.atoms.count
  for (let b = 0; b < data.bonds.count; b++) {
    const a = data.bonds.a[b]
    const c = data.bonds.b[b]
    const lo = a < c ? a : c
    const hi = a < c ? c : a
    bondedPairs.add(lo * nAtoms + hi)
    if (ligSet.has(a) && ligSet.has(c)) {
      addAdj(a, c)
      addAdj(c, a)
    }
  }
  const isBonded = (a: number, b: number) => {
    const lo = a < b ? a : b
    const hi = a < b ? b : a
    return bondedPairs.has(lo * nAtoms + hi)
  }

  // 配体中类负电氧原子（连接 P/S，或连接带 ≥2 个 O 的 C，如羧酸/血红素丙酸基）
  const ligNegO = new Set<number>()
  for (const i of ligHeavy) {
    if (els[i] !== 'O') continue
    const nbs = adj.get(i) ?? []
    for (const nb of nbs) {
      if (els[nb] === 'P' || els[nb] === 'S') { ligNegO.add(i); break }
      if (els[nb] === 'C') {
        const oCount = (adj.get(nb) ?? []).filter(k => els[k] === 'O').length
        if (oCount >= 2) { ligNegO.add(i); break }
      }
    }
  }

  // 统计目标残基中的芳香环质心（用于 π-π 堆积检测）
  const targetResSet = new Set<number>()
  for (const j of tgtHeavy) targetResSet.add(data.atomResidue[j])

  const interactions: InteractionItem[] = []
  const cutoff2 = cutoff * cutoff
  const hbond2 = 3.5 * 3.5
  const salt2 = 4.0 * 4.0
  const metal2 = 2.85 * 2.85
  const hydro2 = Math.min(cutoff, 4.2) ** 2

  for (const i of ligHeavy) {
    const xi = pos[i * 3], yi = pos[i * 3 + 1], zi = pos[i * 3 + 2]
    const elI = els[i].toUpperCase()
    const isMetalI = elementInfo(elI).metal
    const isPolarI = POLAR_ELS.has(elI)
    const isHydroI = HYDROPHOBIC_ELS.has(elI)

    for (const j of tgtHeavy) {
      const dx = pos[j * 3] - xi
      const dy = pos[j * 3 + 1] - yi
      const dz = pos[j * 3 + 2] - zi
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 > cutoff2) continue

      const elJ = els[j].toUpperCase()
      const ri = data.atomResidue[j]
      const res = data.residues[ri]
      const resName = res.resName.toUpperCase()
      const atomNameJ = names[j].trim().toUpperCase()

      let kind: InteractionKind | null = null
      if (isMetalI && POLAR_ELS.has(elJ) && d2 <= metal2) {
        // 金属配位允许 PDB CONECT 标注的成键对（如 HEM FE ↔ HIS87 NE2）
        kind = 'metal'
      } else if (isBonded(i, j)) {
        continue
      } else if (
        d2 <= salt2 && (
          (POS_RES_ATOMS[resName]?.has(atomNameJ) && ligNegO.has(i)) ||
          (NEG_RES_ATOMS[resName]?.has(atomNameJ) && elI === 'N')
        )
      ) {
        kind = 'salt_bridge'
      } else if (d2 <= hbond2 && isPolarI && POLAR_ELS.has(elJ)) {
        kind = 'hbond'
      } else if (d2 <= 3.7 * 3.7 && ((HALOGEN_ELS.has(elI) && POLAR_ELS.has(elJ)) || (HALOGEN_ELS.has(elJ) && POLAR_ELS.has(elI)))) {
        kind = 'halogen'
      } else if (d2 <= hydro2 && isHydroI && elJ === 'C') {
        kind = 'hydrophobic'
      }

      if (kind) {
        interactions.push({
          kind,
          ligandAtom: names[i].trim(),
          ligandAtomIdx: i,
          ligandElement: elI,
          residue: `${res.resName}${res.resSeq}:${res.chainId}`,
          chain: res.chainId,
          resName: res.resName,
          resSeq: res.resSeq,
          resIdx: ri,
          proteinAtom: names[j].trim(),
          distance: Number(Math.sqrt(d2).toFixed(2)),
        })
      }
    }
  }

  // π-π 堆积检测：蛋白芳香环质心与配体 C/N 平面簇距离 ≤ 4.8 Å
  const ligRingCandidates = ligHeavy.filter(i => {
    const el = els[i].toUpperCase()
    return (el === 'C' || el === 'N') && (adj.get(i)?.length ?? 0) >= 2
  })
  if (ligRingCandidates.length >= 5) {
    for (const ri of targetResSet) {
      const res = data.residues[ri]
      const ringNames = AROMATIC_RING_ATOMS[res.resName.toUpperCase()]
      if (!ringNames || !AROMATIC_RES.has(res.resName.toUpperCase())) continue
      let rx = 0, ry = 0, rz = 0, cnt = 0
      let repAtom = 'CG'
      for (let k = res.start; k < res.end; k++) {
        if (ringNames.has(names[k].trim().toUpperCase())) {
          rx += pos[k * 3]; ry += pos[k * 3 + 1]; rz += pos[k * 3 + 2]
          repAtom = names[k].trim()
          cnt++
        }
      }
      if (cnt < 5) continue
      rx /= cnt; ry /= cnt; rz /= cnt
      let bestDist = Infinity
      let bestLigIdx = -1
      let nearCount = 0
      for (const i of ligRingCandidates) {
        const d = Math.hypot(pos[i * 3] - rx, pos[i * 3 + 1] - ry, pos[i * 3 + 2] - rz)
        if (d <= 4.8) nearCount++
        if (d < bestDist) { bestDist = d; bestLigIdx = i }
      }
      if (bestLigIdx >= 0 && nearCount >= 3 && bestDist <= 4.5) {
        interactions.push({
          kind: 'pi_stack',
          ligandAtom: names[bestLigIdx].trim(),
          ligandAtomIdx: bestLigIdx,
          ligandElement: els[bestLigIdx].toUpperCase(),
          residue: `${res.resName}${res.resSeq}:${res.chainId}`,
          chain: res.chainId,
          resName: res.resName,
          resSeq: res.resSeq,
          resIdx: ri,
          proteinAtom: `${repAtom}(ring)`,
          distance: Number(bestDist.toFixed(2)),
        })
      }
    }
  }

  // 每个 (残基, 互作类型) 仅保留最近一对，避免冗余刷屏
  const bestPerResKind = new Map<string, InteractionItem>()
  for (const item of interactions) {
    const key = `${item.resIdx}:${item.kind}`
    const prev = bestPerResKind.get(key)
    if (!prev || item.distance < prev.distance) bestPerResKind.set(key, item)
  }
  const deduped = [...bestPerResKind.values()].sort((a, b) =>
    KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || a.distance - b.distance,
  )

  // 按残基聚合（决定 SVG 周围排布的残基节点）
  const resMap = new Map<number, Ligand2DResidueSummary>()
  for (const item of deduped) {
    const cur = resMap.get(item.resIdx)
    if (!cur) {
      resMap.set(item.resIdx, {
        residue: item.residue,
        chain: item.chain,
        resName: item.resName,
        resSeq: item.resSeq,
        resIdx: item.resIdx,
        primaryKind: item.kind,
        kinds: [item.kind],
        minDistance: item.distance,
        closestLigandAtom: item.ligandAtom,
        closestLigandAtomIdx: item.ligandAtomIdx,
        closestProteinAtom: item.proteinAtom,
      })
    } else {
      if (!cur.kinds.includes(item.kind)) cur.kinds.push(item.kind)
      if (
        KIND_PRIORITY[item.kind] < KIND_PRIORITY[cur.primaryKind] ||
        (item.kind === cur.primaryKind && item.distance < cur.minDistance)
      ) {
        cur.primaryKind = item.kind
        cur.minDistance = item.distance
        cur.closestLigandAtom = item.ligandAtom
        cur.closestLigandAtomIdx = item.ligandAtomIdx
        cur.closestProteinAtom = item.proteinAtom
      }
    }
  }

  const rankedResidues = [...resMap.values()]
    .sort((a, b) => KIND_PRIORITY[a.primaryKind] - KIND_PRIORITY[b.primaryKind] || a.minDistance - b.minDistance)
    .slice(0, maxResidues)

  const counts: Record<InteractionKind, number> = {
    metal: 0,
    salt_bridge: 0,
    hbond: 0,
    halogen: 0,
    pi_stack: 0,
    hydrophobic: 0,
  }
  for (const it of deduped) counts[it.kind]++

  const ligandLabel = options.ligandLabel?.trim() || (
    ligHeavy.length > 0
      ? `${data.residues[data.atomResidue[ligHeavy[0]]].resName}${data.residues[data.atomResidue[ligHeavy[0]]].resSeq}:${data.residues[data.atomResidue[ligHeavy[0]]].chainId}`
      : 'Ligand'
  )

  const { svg, residueCoords } = renderLigand2DSvg(data, ligHeavy, rankedResidues, deduped, counts, ligandLabel, options.residuePositions)
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

  return {
    structure: data.name,
    ligandLabel,
    ligandAtomCount: ligHeavy.length,
    cutoffAngstrom: cutoff,
    counts,
    totalInteractions: deduped.length,
    residues: rankedResidues,
    interactions: deduped.slice(0, 32),
    viewBox: [680, 460],
    residueCoords,
    svg,
    dataUrl,
  }
}

function renderLigand2DSvg(
  data: StructureData,
  ligHeavy: number[],
  residues: Ligand2DResidueSummary[],
  deduped: InteractionItem[],
  counts: Record<InteractionKind, number>,
  ligandLabel: string,
  customPositions?: Record<number, [number, number]>,
): { svg: string; residueCoords: Record<number, [number, number]> } {
  const W = 680
  const H = 460
  const CX = W / 2
  const CY = 224
  const pos = data.atoms.positions
  const els = data.atoms.elements
  const names = data.atoms.names

  // 配体 2D PCA 投影并缩放到中心区域（±102 × ±80 px）
  const ligPts: Array<[number, number, number]> = ligHeavy.map(i => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]])
  const pca = project2DPCA(ligPts)
  let maxX = 1e-4, maxY = 1e-4
  for (const [x, y] of pca.coords) {
    maxX = Math.max(maxX, Math.abs(x))
    maxY = Math.max(maxY, Math.abs(y))
  }
  const scale = Math.min(102 / maxX, 80 / maxY, 28)
  const ligXY = new Map<number, [number, number]>()
  ligHeavy.forEach((atomIdx, k) => {
    const [px, py] = pca.coords[k]
    ligXY.set(atomIdx, [CX + px * scale, CY - py * scale])
  })

  // 计算外围残基在椭圆上的初始方位角并做迭代去重叠
  const RX = 248
  const RY = 152
  const placed = residues.map(r => {
    const res = data.residues[r.resIdx]
    let rx = 0, ry = 0, rz = 0, cnt = 0
    for (let k = res.start; k < res.end; k++) {
      if (els[k] === 'H' || els[k] === 'D') continue
      rx += pos[k * 3]; ry += pos[k * 3 + 1]; rz += pos[k * 3 + 2]; cnt++
    }
    if (cnt > 0) { rx /= cnt; ry /= cnt; rz /= cnt }
    const dx = rx - pca.center[0], dy = ry - pca.center[1], dz = rz - pca.center[2]
    const px = dx * pca.u[0] + dy * pca.u[1] + dz * pca.u[2]
    const py = -(dx * pca.v[0] + dy * pca.v[1] + dz * pca.v[2])
    return { res: r, angle: Math.atan2(py, px) }
  })

  // 按方位角排序并施加最小角间距（防止标签相互遮挡）
  placed.sort((a, b) => a.angle - b.angle)
  const minGap = placed.length > 0 ? Math.min(0.42, (Math.PI * 2) / Math.max(placed.length, 1) * 0.88) : 0.4
  for (let pass = 0; pass < 14; pass++) {
    for (let i = 0; i < placed.length; i++) {
      const next = (i + 1) % placed.length
      let diff = placed[next].angle - placed[i].angle
      if (next === 0) diff += Math.PI * 2
      if (diff < minGap) {
        const push = (minGap - diff) * 0.5
        placed[i].angle -= push
        placed[next].angle += push
      }
    }
  }

  const resXY = new Map<number, [number, number]>()
  const residueCoords: Record<number, [number, number]> = {}
  for (const p of placed) {
    const custom = customPositions?.[p.res.resIdx]
    const pt: [number, number] = custom
      ? [Math.max(46, Math.min(W - 46, custom[0])), Math.max(42, Math.min(H - 54, custom[1]))]
      : [CX + Math.cos(p.angle) * RX, CY + Math.sin(p.angle) * RY]
    resXY.set(p.res.resIdx, pt)
    residueCoords[p.res.resIdx] = pt
  }

  // 配体内部共价键（含基于 3D 键长推断的双键/芳香键双线绘制）
  const ligSet = new Set(ligHeavy)
  const bondLines: string[] = []
  for (let b = 0; b < data.bonds.count; b++) {
    const a = data.bonds.a[b]
    const c = data.bonds.b[b]
    if (!ligSet.has(a) || !ligSet.has(c)) continue
    const p1 = ligXY.get(a)
    const p2 = ligXY.get(c)
    if (!p1 || !p2) continue
    const d3 = Math.hypot(
      pos[a * 3] - pos[c * 3],
      pos[a * 3 + 1] - pos[c * 3 + 1],
      pos[a * 3 + 2] - pos[c * 3 + 2],
    )
    const ea = els[a].toUpperCase(), ec = els[c].toUpperCase()
    const pair = ea < ec ? `${ea}-${ec}` : `${ec}-${ea}`
    const isDouble =
      (pair === 'C-O' && d3 < 1.31) ||
      (pair === 'N-O' && d3 < 1.31) ||
      (pair === 'C-N' && d3 < 1.35) ||
      (pair === 'C-C' && d3 < 1.39) ||
      (pair === 'O-P' && d3 < 1.52) ||
      (pair === 'O-S' && d3 < 1.48)
    const dx = p2[0] - p1[0], dy = p2[1] - p1[1]
    const len = Math.hypot(dx, dy)
    if (isDouble && len > 6) {
      const nx = (-dy / len) * 1.75
      const ny = (dx / len) * 1.75
      bondLines.push(
        `<line x1="${(p1[0] + nx).toFixed(1)}" y1="${(p1[1] + ny).toFixed(1)}" x2="${(p2[0] + nx).toFixed(1)}" y2="${(p2[1] + ny).toFixed(1)}" stroke="#334155" stroke-width="1.45" stroke-linecap="round"/>`,
        `<line x1="${(p1[0] - nx).toFixed(1)}" y1="${(p1[1] - ny).toFixed(1)}" x2="${(p2[0] - nx).toFixed(1)}" y2="${(p2[1] - ny).toFixed(1)}" stroke="#334155" stroke-width="1.45" stroke-linecap="round"/>`,
      )
    } else {
      bondLines.push(`<line x1="${p1[0].toFixed(1)}" y1="${p1[1].toFixed(1)}" x2="${p2[0].toFixed(1)}" y2="${p2[1].toFixed(1)}" stroke="#334155" stroke-width="2.1" stroke-linecap="round"/>`)
    }
  }

  // 按残基收集全部展示边：非疏水互作全部绘制（多类型时用微弯 Bezier 错开，避免重叠），纯疏水残基画一条淡虚线
  const edgesByRes = new Map<number, InteractionItem[]>()
  for (const it of deduped) {
    let arr = edgesByRes.get(it.resIdx)
    if (!arr) { arr = []; edgesByRes.set(it.resIdx, arr) }
    arr.push(it)
  }

  const interactingLigAtoms = new Set<number>()
  const edgeEls: string[] = []
  for (const r of residues) {
    const pRes = resXY.get(r.resIdx)
    if (!pRes) continue
    const allForRes = edgesByRes.get(r.resIdx) ?? []
    const nonHydro = allForRes.filter(it => it.kind !== 'hydrophobic')
    const toDraw = nonHydro.length > 0 ? nonHydro.slice(0, 3) : allForRes.slice(0, 1)

    toDraw.forEach((it, idx) => {
      const pLig = ligXY.get(it.ligandAtomIdx)
      if (!pLig) return
      interactingLigAtoms.add(it.ligandAtomIdx)
      const st = KIND_STYLE[it.kind]
      const dx = pRes[0] - pLig[0]
      const dy = pRes[1] - pLig[1]
      const len = Math.hypot(dx, dy) || 1
      // 多条互作线时加轻微法向弯曲，彻底避免标签与连线重叠
      const bend = toDraw.length > 1 ? (idx - (toDraw.length - 1) / 2) * 20 : 0
      const nx = -dy / len
      const ny = dx / len
      const cpx = (pLig[0] + pRes[0]) * 0.5 + nx * bend
      const cpy = (pLig[1] + pRes[1]) * 0.5 + ny * bend

      if (Math.abs(bend) > 0.5) {
        edgeEls.push(
          `<path d="M${pLig[0].toFixed(1)} ${pLig[1].toFixed(1)} Q${cpx.toFixed(1)} ${cpy.toFixed(1)} ${pRes[0].toFixed(1)} ${pRes[1].toFixed(1)}" fill="none" stroke="${st.color}" stroke-width="${it.kind === 'hydrophobic' ? '1.15' : '1.75'}" stroke-dasharray="${st.dash}" opacity="0.9"/>`,
        )
      } else {
        edgeEls.push(
          `<line x1="${pLig[0].toFixed(1)}" y1="${pLig[1].toFixed(1)}" x2="${pRes[0].toFixed(1)}" y2="${pRes[1].toFixed(1)}" stroke="${st.color}" stroke-width="${it.kind === 'hydrophobic' ? '1.15' : '1.75'}" stroke-dasharray="${st.dash}" opacity="0.9"/>`,
        )
      }

      // 距离数字标注（靠近残基侧 t=0.56 处的二次贝塞尔点）
      if (it.kind !== 'hydrophobic') {
        const t = 0.56
        const mt = 1 - t
        const mx = mt * mt * pLig[0] + 2 * mt * t * cpx + t * t * pRes[0]
        const my = mt * mt * pLig[1] + 2 * mt * t * cpy + t * t * pRes[1]
        edgeEls.push(
          `<rect x="${(mx - 16).toFixed(1)}" y="${(my - 7.5).toFixed(1)}" width="32" height="14" rx="4" fill="#ffffff" stroke="${st.border}" stroke-width="0.7" opacity="0.96"/>`,
          `<text x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="700" fill="${st.color}">${it.distance.toFixed(1)}Å</text>`,
        )
      }
    })
  }

  // 配体原子点（杂原子/金属/参与互作的原子带白描边光晕标签，避免与键冲突）
  const atomEls: string[] = []
  for (const i of ligHeavy) {
    const p = ligXY.get(i)
    if (!p) continue
    const el = els[i].toUpperCase()
    const info = elementInfo(el)
    const isC = el === 'C'
    const isHit = interactingLigAtoms.has(i)
    const r = info.metal ? 7.2 : isC ? (isHit ? 3.8 : 2.5) : 5.0
    const fill = isC ? '#475569' : info.color
    atomEls.push(`<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="${fill}" stroke="#ffffff" stroke-width="1.2"/>`)
    if (!isC || isHit) {
      const lbl = info.metal ? el : names[i].trim().slice(0, 4)
      atomEls.push(
        `<text x="${(p[0] + r + 2.5).toFixed(1)}" y="${(p[1] + 3).toFixed(1)}" font-size="8.5" font-weight="${info.metal ? '700' : '600'}" fill="#0f172a" paint-order="stroke" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round">${escapeXml(lbl)}</text>`,
      )
    }
  }

  // 外围残基徽章（疏水残基附经典 LigPlot+ 面向配体的睫毛放射弧；多互作类型附右上角微点）
  const badgeEls: string[] = []
  for (const p of placed) {
    const xy = resXY.get(p.res.resIdx)
    if (!xy) continue
    const st = KIND_STYLE[p.res.primaryKind]
    const label = `${p.res.resName}${p.res.resSeq}:${p.res.chain}`
    const sub = p.res.primaryKind === 'hydrophobic'
      ? `${p.res.minDistance.toFixed(1)}Å`
      : `${p.res.closestProteinAtom}`
    const bw = Math.max(72, label.length * 6.5 + 16)
    const bh = 28

    // LigPlot 经典疏水睫毛弧（朝向配体中心）
    let eyelash = ''
    if (p.res.kinds.includes('hydrophobic')) {
      const toCenter = Math.atan2(CY - xy[1], CX - xy[0])
      const arcR = 20
      const span = 0.88
      const a0 = toCenter - span
      const a1 = toCenter + span
      const x0 = Math.cos(a0) * arcR
      const y0 = Math.sin(a0) * arcR
      const x1 = Math.cos(a1) * arcR
      const y1 = Math.sin(a1) * arcR
      const spokes: string[] = []
      const nSpokes = 7
      for (let s = 0; s < nSpokes; s++) {
        const ang = a0 + (a1 - a0) * (s / (nSpokes - 1))
        const sx0 = Math.cos(ang) * arcR
        const sy0 = Math.sin(ang) * arcR
        const sx1 = Math.cos(ang) * (arcR + 5.5)
        const sy1 = Math.sin(ang) * (arcR + 5.5)
        spokes.push(`<line x1="${sx0.toFixed(1)}" y1="${sy0.toFixed(1)}" x2="${sx1.toFixed(1)}" y2="${sy1.toFixed(1)}" stroke="#ea580c" stroke-width="1.15" stroke-linecap="round" opacity="0.82"/>`)
      }
      eyelash = `<path d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${arcR} ${arcR} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}" fill="none" stroke="#ea580c" stroke-width="1.35" opacity="0.85"/>${spokes.join('')}`
    }

    // 多互作类型的次级色点（显示在徽章右上角）
    const extraDots = p.res.kinds.length > 1
      ? p.res.kinds.slice(1, 3).map((k, di) =>
          `<circle cx="${(bw / 2 - 6 - di * 7).toFixed(1)}" cy="${(-bh / 2 + 5).toFixed(1)}" r="2.4" fill="${KIND_STYLE[k].color}" stroke="#ffffff" stroke-width="0.8"/>`,
        ).join('')
      : ''

    badgeEls.push(
      `<g transform="translate(${xy[0].toFixed(1)},${xy[1].toFixed(1)})">` +
      eyelash +
      `<rect x="${(-bw / 2).toFixed(1)}" y="${(-bh / 2).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="7" fill="${st.bg}" stroke="${st.border}" stroke-width="1.4" filter="url(#mv-lig2d-shadow)"/>` +
      extraDots +
      `<text x="0" y="-2" text-anchor="middle" font-size="10" font-weight="700" fill="#0f172a">${escapeXml(label)}</text>` +
      `<text x="0" y="9.5" text-anchor="middle" font-size="8" font-weight="600" fill="${st.color}">${escapeXml(sub)}</text>` +
      `</g>`,
    )
  }

  // 底部等分布局图例（永不溢出宽度）
  const legendKinds: InteractionKind[] = ['metal', 'salt_bridge', 'hbond', 'halogen', 'pi_stack', 'hydrophobic']
  const legendItems: string[] = []
  const colW = (W - 32) / legendKinds.length
  legendKinds.forEach((k, idx) => {
    const st = KIND_STYLE[k]
    const lx = 16 + idx * colW
    const txt = `${st.label} (${counts[k]})`
    legendItems.push(
      `<line x1="${lx.toFixed(1)}" y1="438" x2="${(lx + 12).toFixed(1)}" y2="438" stroke="${st.color}" stroke-width="2.2" stroke-dasharray="${st.dash}" stroke-linecap="round"/>`,
      `<text x="${(lx + 16).toFixed(1)}" y="441.5" font-size="8.8" font-weight="500" fill="#334155">${escapeXml(txt)}</text>`,
    )
  })

  const titleText = `${data.name} · ${ligandLabel} 2D Interactions`
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">`,
    `<defs>`,
    `<radialGradient id="mv-lig2d-halo" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#f1f5f9" stop-opacity="0.9"/><stop offset="100%" stop-color="#f8fafc" stop-opacity="0.2"/></radialGradient>`,
    `<filter id="mv-lig2d-shadow" x="-15%" y="-15%" width="130%" height="140%"><feDropShadow dx="0" dy="1.5" stdDeviation="1.6" flood-color="#0f172a" flood-opacity="0.08"/></filter>`,
    `</defs>`,
    `<rect width="${W}" height="${H}" rx="12" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.2"/>`,
    `<text x="18" y="25" font-size="13" font-weight="700" fill="#0f172a">${escapeXml(titleText)}</text>`,
    `<text x="${W - 18}" y="25" text-anchor="end" font-size="10" fill="#64748b">${residues.length} residues · ${ligHeavy.length} ligand heavy atoms</text>`,
    `<circle cx="${CX}" cy="${CY}" r="118" fill="url(#mv-lig2d-halo)" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="3,3"/>`,
    ...edgeEls,
    ...bondLines,
    ...atomEls,
    ...badgeEls,
    `<line x1="16" y1="420" x2="${W - 16}" y2="420" stroke="#e2e8f0" stroke-width="1"/>`,
    ...legendItems,
    `</svg>`,
  ].join('')
  return { svg, residueCoords }
}

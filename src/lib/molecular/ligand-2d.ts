// 纯 TypeScript 2D 配体-蛋白互作分析与 LigPlot 风格 SVG 生成器（零外部依赖）：
// 分类金属配位、氢键、盐桥、π-π 堆积与疏水接触，并以配体 PCA 2D 投影 + 去重叠残基环生成矢量 SVG。
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'

export type InteractionKind = 'metal' | 'hbond' | 'salt_bridge' | 'pi_stack' | 'hydrophobic'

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

const KIND_PRIORITY: Record<InteractionKind, number> = {
  metal: 0,
  salt_bridge: 1,
  hbond: 2,
  pi_stack: 3,
  hydrophobic: 4,
}

const KIND_STYLE: Record<InteractionKind, { color: string; dash: string; label: string; bg: string; border: string }> = {
  metal: { color: '#d97706', dash: '4,2', label: 'Metal coord.', bg: '#fef3c7', border: '#f59e0b' },
  salt_bridge: { color: '#9333ea', dash: '5,3', label: 'Salt bridge', bg: '#f3e8ff', border: '#a855f7' },
  hbond: { color: '#059669', dash: '4,3', label: 'H-bond', bg: '#ecfdf5', border: '#10b981' },
  pi_stack: { color: '#0284c7', dash: '2,3', label: 'π-π stack', bg: '#e0f2fe', border: '#38bdf8' },
  hydrophobic: { color: '#ea580c', dash: '1.5,3', label: 'Hydrophobic', bg: '#fff7ed', border: '#fb923c' },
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
  options: { cutoff?: number; maxResidues?: number; ligandLabel?: string } = {},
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
    pi_stack: 0,
    hydrophobic: 0,
  }
  for (const it of deduped) counts[it.kind]++

  const ligandLabel = options.ligandLabel?.trim() || (
    ligHeavy.length > 0
      ? `${data.residues[data.atomResidue[ligHeavy[0]]].resName}${data.residues[data.atomResidue[ligHeavy[0]]].resSeq}:${data.residues[data.atomResidue[ligHeavy[0]]].chainId}`
      : 'Ligand'
  )

  const svg = renderLigand2DSvg(data, ligHeavy, rankedResidues, deduped, counts, ligandLabel)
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
): string {
  const W = 560
  const H = 400
  const CX = W / 2
  const CY = 196
  const pos = data.atoms.positions
  const els = data.atoms.elements
  const names = data.atoms.names

  // 配体 2D PCA 投影并缩放到中心区域（±82 × ±66 px）
  const ligPts: Array<[number, number, number]> = ligHeavy.map(i => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]])
  const pca = project2DPCA(ligPts)
  let maxX = 1e-4, maxY = 1e-4
  for (const [x, y] of pca.coords) {
    maxX = Math.max(maxX, Math.abs(x))
    maxY = Math.max(maxY, Math.abs(y))
  }
  const scale = Math.min(82 / maxX, 66 / maxY, 24)
  const ligXY = new Map<number, [number, number]>()
  ligHeavy.forEach((atomIdx, k) => {
    const [px, py] = pca.coords[k]
    ligXY.set(atomIdx, [CX + px * scale, CY - py * scale])
  })

  // 计算外围残基在椭圆上的初始方位角并做迭代去重叠
  const RX = 206
  const RY = 132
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
  const minGap = placed.length > 0 ? Math.min(0.46, (Math.PI * 2) / Math.max(placed.length, 1) * 0.85) : 0.4
  for (let pass = 0; pass < 10; pass++) {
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
  for (const p of placed) {
    resXY.set(p.res.resIdx, [CX + Math.cos(p.angle) * RX, CY + Math.sin(p.angle) * RY])
  }

  // 配体内部共价键
  const ligSet = new Set(ligHeavy)
  const bondLines: string[] = []
  for (let b = 0; b < data.bonds.count; b++) {
    const a = data.bonds.a[b]
    const c = data.bonds.b[b]
    if (!ligSet.has(a) || !ligSet.has(c)) continue
    const p1 = ligXY.get(a)
    const p2 = ligXY.get(c)
    if (!p1 || !p2) continue
    bondLines.push(`<line x1="${p1[0].toFixed(1)}" y1="${p1[1].toFixed(1)}" x2="${p2[0].toFixed(1)}" y2="${p2[1].toFixed(1)}" stroke="#334155" stroke-width="2" stroke-linecap="round"/>`)
  }

  // 互作连线（从配体真实投影原子连向残基徽章）
  const interactingLigAtoms = new Set<number>()
  const edgeEls: string[] = []
  const shownResIdx = new Set(residues.map(r => r.resIdx))
  for (const r of residues) {
    const pLig = ligXY.get(r.closestLigandAtomIdx)
    const pRes = resXY.get(r.resIdx)
    if (!pLig || !pRes) continue
    interactingLigAtoms.add(r.closestLigandAtomIdx)
    const st = KIND_STYLE[r.primaryKind]
    edgeEls.push(
      `<line x1="${pLig[0].toFixed(1)}" y1="${pLig[1].toFixed(1)}" x2="${pRes[0].toFixed(1)}" y2="${pRes[1].toFixed(1)}" stroke="${st.color}" stroke-width="${r.primaryKind === 'hydrophobic' ? '1.2' : '1.6'}" stroke-dasharray="${st.dash}" opacity="0.88"/>`,
    )
    // 距离数字标注（靠近残基侧 58% 处）
    const mx = pLig[0] * 0.42 + pRes[0] * 0.58
    const my = pLig[1] * 0.42 + pRes[1] * 0.58
    if (r.primaryKind !== 'hydrophobic') {
      edgeEls.push(
        `<rect x="${(mx - 15).toFixed(1)}" y="${(my - 7).toFixed(1)}" width="30" height="13" rx="3" fill="#ffffff" opacity="0.92"/>`,
        `<text x="${mx.toFixed(1)}" y="${(my + 3).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="600" fill="${st.color}">${r.minDistance.toFixed(1)}Å</text>`,
      )
    }
  }
  void shownResIdx
  void deduped

  // 配体原子点（杂原子/金属/参与互作的原子带标签）
  const atomEls: string[] = []
  for (const i of ligHeavy) {
    const p = ligXY.get(i)
    if (!p) continue
    const el = els[i].toUpperCase()
    const info = elementInfo(el)
    const isC = el === 'C'
    const isHit = interactingLigAtoms.has(i)
    const r = info.metal ? 6.5 : isC ? (isHit ? 3.5 : 2.3) : 4.6
    const fill = isC ? '#475569' : info.color
    atomEls.push(`<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="${fill}" stroke="#ffffff" stroke-width="1"/>`)
    if (!isC || isHit) {
      const lbl = info.metal ? el : names[i].trim().slice(0, 4)
      atomEls.push(`<text x="${(p[0] + r + 2).toFixed(1)}" y="${(p[1] + 3).toFixed(1)}" font-size="8" font-weight="${info.metal ? '700' : '600'}" fill="#0f172a">${escapeXml(lbl)}</text>`)
    }
  }

  // 外围残基徽章
  const badgeEls: string[] = []
  for (const p of placed) {
    const xy = resXY.get(p.res.resIdx)
    if (!xy) continue
    const st = KIND_STYLE[p.res.primaryKind]
    const label = `${p.res.resName}${p.res.resSeq}:${p.res.chain}`
    const sub = p.res.primaryKind === 'hydrophobic'
      ? `${p.res.minDistance.toFixed(1)}Å`
      : `${p.res.closestProteinAtom}`
    const bw = Math.max(66, label.length * 6.4 + 14)
    const bh = 26
    badgeEls.push(
      `<g transform="translate(${xy[0].toFixed(1)},${xy[1].toFixed(1)})">` +
      `<rect x="${(-bw / 2).toFixed(1)}" y="${(-bh / 2).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="6" fill="${st.bg}" stroke="${st.border}" stroke-width="1.3"/>` +
      `<text x="0" y="-1.5" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0f172a">${escapeXml(label)}</text>` +
      `<text x="0" y="9" text-anchor="middle" font-size="7.5" fill="${st.color}">${escapeXml(sub)}</text>` +
      `</g>`,
    )
  }

  // 底部图例
  const legendKinds: InteractionKind[] = ['metal', 'salt_bridge', 'hbond', 'pi_stack', 'hydrophobic']
  const legendItems: string[] = []
  let lx = 16
  for (const k of legendKinds) {
    const st = KIND_STYLE[k]
    const txt = `${st.label} (${counts[k]})`
    legendItems.push(
      `<line x1="${lx}" y1="382" x2="${lx + 14}" y2="382" stroke="${st.color}" stroke-width="2" stroke-dasharray="${st.dash}"/>`,
      `<text x="${lx + 18}" y="385" font-size="9" fill="#334155">${escapeXml(txt)}</text>`,
    )
    lx += txt.length * 5.2 + 30
  }

  const titleText = `${data.name} · ${ligandLabel} 2D Interactions`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">`,
    `<rect width="${W}" height="${H}" rx="10" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.2"/>`,
    `<text x="16" y="22" font-size="12" font-weight="700" fill="#0f172a">${escapeXml(titleText)}</text>`,
    `<text x="${W - 16}" y="22" text-anchor="end" font-size="9.5" fill="#64748b">${residues.length} residues · ${ligHeavy.length} ligand heavy atoms</text>`,
    `<circle cx="${CX}" cy="${CY}" r="94" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="3,3"/>`,
    ...edgeEls,
    ...bondLines,
    ...atomEls,
    ...badgeEls,
    `<line x1="12" y1="368" x2="${W - 12}" y2="368" stroke="#f1f5f9" stroke-width="1"/>`,
    ...legendItems,
    `</svg>`,
  ].join('')
}

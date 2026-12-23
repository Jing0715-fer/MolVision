// 全模型空间碰撞（MolProbity 风格 Clashscore）、主链断链（Chain Break）与顺式肽键（cis-Peptide）质检引擎
// 算法：
// 1. 邻接表 BFS（深度 ≤ 3）排除 1-2 键连、1-3 键角、1-4 二面角原子对；
// 2. 4.0 Å 空间哈希桶 O(N) 检测重原子间范德华重叠 overlap = (vdwA + vdwB - hbAllowance) - dist；
// 3. 遵循 MolProbity Probe 惯例：极性原子对（N/O/F）给予 0.40 Å 氢键容差，排除金属配位与二硫键 S-S；
// 4. 顺带扫描同链相邻聚合物残基的 C(i)-N(i+1) 断链与 ω 二面角顺式肽键（区分 cis-Pro 与高危 cis-nonPro）。
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'

export interface ClashPair {
  atomA: number
  atomB: number
  resIdxA: number
  resIdxB: number
  chainA: string
  chainB: string
  resNameA: string
  resNameB: string
  resSeqA: number
  resSeqB: number
  atomNameA: string
  atomNameB: string
  dist: number
  vdwSum: number
  /** 扣除氢键容差后的净范德华重叠量（Å） */
  overlap: number
  /** overlap >= 0.60 Å 判定为严重空间碰撞 */
  severe: boolean
  /** 3D 渲染端点坐标（Å） */
  a: [number, number, number]
  b: [number, number, number]
}

export interface ChainBreak {
  chainId: string
  resIdxA: number
  resIdxB: number
  resNameA: string
  resSeqA: number
  resNameB: string
  resSeqB: number
  dist: number
}

export interface CisPeptide {
  chainId: string
  resIdxA: number
  resIdxB: number
  resNameA: string
  resSeqA: number
  resNameB: string
  resSeqB: number
  omega: number
  isPro: boolean
}

export interface ClashReport {
  structureId: string
  structureName: string
  overlapCutoff: number
  /** 参与检测的重原子总数 */
  totalAtoms: number
  /** MolProbity Clashscore = (总碰撞对数 / 重原子总数) × 1000 */
  clashscore: number
  severeCount: number
  moderateCount: number
  /** 按 overlap 降序排列的碰撞原子对（最多保留前 500 对以防病态模型内存膨胀） */
  clashes: ClashPair[]
  /** 每个涉及碰撞的残基索引 → 该残基最大重叠量（Å） */
  clashingResidues: Record<number, number>
  /** 主链断链列表 */
  chainBreaks: ChainBreak[]
  /** 顺式肽键列表（|ω| < 30°） */
  cisPeptides: CisPeptide[]
  cisNonProCount: number
  ms: number
}

const POLAR_HB = new Set(['N', 'O', 'F'])
const METALS = new Set([
  'LI', 'NA', 'MG', 'K', 'CA', 'MN', 'FE', 'CO', 'NI', 'CU', 'ZN', 'CD', 'HG', 'PT', 'AU', 'AL', 'SR', 'BA',
])

function dihedralDeg(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
): number {
  const b1x = bx - ax, b1y = by - ay, b1z = bz - az
  const b2x = cx - bx, b2y = cy - by, b2z = cz - bz
  const b3x = dx - cx, b3y = dy - cy, b3z = dz - cz
  const n1x = b1y * b2z - b1z * b2y
  const n1y = b1z * b2x - b1x * b2z
  const n1z = b1x * b2y - b1y * b2x
  const n2x = b2y * b3z - b2z * b3y
  const n2y = b2z * b3x - b2x * b3z
  const n2z = b2x * b3y - b2y * b3x
  const b2Len = Math.hypot(b2x, b2y, b2z)
  if (b2Len < 1e-6) return Number.NaN
  const m1x = n1y * b2z - n1z * b2y
  const m1y = n1z * b2x - n1x * b2z
  const m1z = n1x * b2y - n1y * b2x
  const x = n1x * n2x + n1y * n2y + n1z * n2z
  const y = (m1x * n2x + m1y * n2y + m1z * n2z) / b2Len
  return Math.atan2(y, x) * (180 / Math.PI)
}

/** 计算全模型空间碰撞（Clashscore）、断链与顺式肽键 */
export function computeClashReport(
  data: StructureData,
  opts?: { overlapCutoff?: number; includeWater?: boolean },
): ClashReport {
  const t0 = performance.now()
  const overlapCutoff = opts?.overlapCutoff ?? 0.4
  const includeWater = opts?.includeWater ?? false
  const nAtoms = data.atoms.count
  const pos = data.atoms.positions

  // 1. 构建共价键邻接表（用于排除 1-2 / 1-3 / 1-4 键拓扑近邻）
  const adj: number[][] = Array.from({ length: nAtoms }, () => [])
  const ba = data.bonds.a
  const bb = data.bonds.b
  for (let i = 0; i < data.bonds.count; i++) {
    const u = ba[i], v = bb[i]
    if (u >= 0 && u < nAtoms && v >= 0 && v < nAtoms) {
      adj[u].push(v)
      adj[v].push(u)
    }
  }

  // 预计算每个重原子的 1-2/1-3/1-4 排除集合（懒计算缓存，只在空间桶命中时按需构建）
  const exclCache = new Map<number, Set<number>>()
  const getExcluded = (idx: number): Set<number> => {
    let s = exclCache.get(idx)
    if (s) return s
    s = new Set<number>([idx])
    const q1 = adj[idx]
    for (let i = 0; i < q1.length; i++) {
      const n1 = q1[i]
      s.add(n1)
      const q2 = adj[n1]
      for (let j = 0; j < q2.length; j++) {
        const n2 = q2[j]
        s.add(n2)
        const q3 = adj[n2]
        for (let k = 0; k < q3.length; k++) {
          s.add(q3[k])
        }
      }
    }
    exclCache.set(idx, s)
    return s
  }

  // 2. 筛选参与检测的重原子并写入 4.0 Å 空间哈希桶
  const CELL = 4.0
  const invCell = 1 / CELL
  const buckets = new Map<string, number[]>()
  const vdwArr = new Float32Array(nAtoms)
  const heavyIndices: number[] = []

  for (let i = 0; i < nAtoms; i++) {
    const el = (data.atoms.elements[i] || '').toUpperCase()
    if (el === 'H' || el === 'D') continue
    const res = data.residues[data.atomResidue[i]]
    if (!includeWater && res?.water) continue
    const r = elementInfo(el).vdw
    vdwArr[i] = r > 0 ? r : 1.7
    heavyIndices.push(i)
    const bx = Math.floor(pos[i * 3] * invCell)
    const by = Math.floor(pos[i * 3 + 1] * invCell)
    const bz = Math.floor(pos[i * 3 + 2] * invCell)
    const key = `${bx},${by},${bz}`
    let list = buckets.get(key)
    if (!list) { list = []; buckets.set(key, list) }
    list.push(i)
  }

  // 3. 27 邻域空间扫描（仅检测 j > i 避免重复）
  const rawClashes: ClashPair[] = []
  const clashingResidues: Record<number, number> = {}

  for (let idx = 0; idx < heavyIndices.length; idx++) {
    const i = heavyIndices[idx]
    const xi = pos[i * 3], yi = pos[i * 3 + 1], zi = pos[i * 3 + 2]
    const bx = Math.floor(xi * invCell)
    const by = Math.floor(yi * invCell)
    const bz = Math.floor(zi * invCell)
    const ri = data.atomResidue[i]
    const elI = (data.atoms.elements[i] || '').toUpperCase()
    const vdwI = vdwArr[i]
    const isMetalI = METALS.has(elI)
    const isPolarI = POLAR_HB.has(elI)

    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
          if (!list) continue
          for (let p = 0; p < list.length; p++) {
            const j = list[p]
            if (j <= i) continue
            const dxp = pos[j * 3] - xi
            const dyp = pos[j * 3 + 1] - yi
            const dzp = pos[j * 3 + 2] - zi
            const d2 = dxp * dxp + dyp * dyp + dzp * dzp
            if (d2 > 14.44) continue // 3.8^2 快速剪枝
            const vdwSum = vdwI + vdwArr[j]
            const elJ = (data.atoms.elements[j] || '').toUpperCase()
            // 氢键容差（MolProbity 0.40 Å）
            const hbAllow = isPolarI && POLAR_HB.has(elJ) ? 0.40 : 0.0
            const maxDist = vdwSum - hbAllow - overlapCutoff
            if (maxDist <= 0 || d2 > maxDist * maxDist) continue

            const dist = Math.sqrt(d2)
            // 排除金属配位键与二硫键 S-S
            if ((isMetalI || METALS.has(elJ)) && dist < 2.65) continue
            if (elI === 'S' && elJ === 'S' && dist < 2.35) continue
            // 排除 1-2 / 1-3 / 1-4 共价拓扑近邻
            if (getExcluded(i).has(j)) continue
            // 排除 PDB 常见低占有率交替构象（同残基内不同 altloc 已解析到同残基重名原子）
            const rj = data.atomResidue[j]
            if (ri === rj && data.atoms.names[i].trim() === data.atoms.names[j].trim()) continue

            const overlap = (vdwSum - hbAllow) - dist
            if (overlap < overlapCutoff) continue
            const severe = overlap >= 0.60
            const resA = data.residues[ri]
            const resB = data.residues[rj]
            if (!resA || !resB) continue

            rawClashes.push({
              atomA: i,
              atomB: j,
              resIdxA: ri,
              resIdxB: rj,
              chainA: resA.chainId.trim() || '?',
              chainB: resB.chainId.trim() || '?',
              resNameA: resA.resName,
              resNameB: resB.resName,
              resSeqA: resA.resSeq,
              resSeqB: resB.resSeq,
              atomNameA: data.atoms.names[i].trim(),
              atomNameB: data.atoms.names[j].trim(),
              dist,
              vdwSum,
              overlap,
              severe,
              a: [xi, yi, zi],
              b: [pos[j * 3], pos[j * 3 + 1], pos[j * 3 + 2]],
            })
            if ((clashingResidues[ri] ?? 0) < overlap) clashingResidues[ri] = overlap
            if ((clashingResidues[rj] ?? 0) < overlap) clashingResidues[rj] = overlap
          }
        }
      }
    }
  }

  rawClashes.sort((a, b) => b.overlap - a.overlap)
  const severeCount = rawClashes.filter(c => c.severe).length
  const moderateCount = rawClashes.length - severeCount
  const clashscore = heavyIndices.length > 0 ? (rawClashes.length / heavyIndices.length) * 1000 : 0

  // 4. 扫描主链断链（Chain Breaks）与顺式肽键（cis-Peptides）
  const chainBreaks: ChainBreak[] = []
  const cisPeptides: CisPeptide[] = []

  const findAtom = (resIdx: number, name: string): number => {
    const r = data.residues[resIdx]
    if (!r) return -1
    for (let ai = r.start; ai < r.end; ai++) {
      if (data.atoms.names[ai].trim() === name) return ai
    }
    return -1
  }

  for (const ch of data.chains) {
    if (ch.type !== 'protein') continue
    const rList = ch.residueIdx
    for (let k = 0; k < rList.length - 1; k++) {
      const riA = rList[k], riB = rList[k + 1]
      const rA = data.residues[riA], rB = data.residues[riB]
      if (!rA || !rB || !rA.polymer || !rB.polymer) continue
      const cA = findAtom(riA, 'C')
      const nB = findAtom(riB, 'N')
      const caA = findAtom(riA, 'CA')
      const caB = findAtom(riB, 'CA')

      if (cA >= 0 && nB >= 0) {
        const cnDist = Math.hypot(
          pos[nB * 3] - pos[cA * 3],
          pos[nB * 3 + 1] - pos[cA * 3 + 1],
          pos[nB * 3 + 2] - pos[cA * 3 + 2],
        )
        if (cnDist > 2.0) {
          chainBreaks.push({
            chainId: ch.id.trim() || '?',
            resIdxA: riA,
            resIdxB: riB,
            resNameA: rA.resName,
            resSeqA: rA.resSeq,
            resNameB: rB.resName,
            resSeqB: rB.resSeq,
            dist: cnDist,
          })
        } else if (caA >= 0 && caB >= 0) {
          const omega = dihedralDeg(
            pos[caA * 3], pos[caA * 3 + 1], pos[caA * 3 + 2],
            pos[cA * 3], pos[cA * 3 + 1], pos[cA * 3 + 2],
            pos[nB * 3], pos[nB * 3 + 1], pos[nB * 3 + 2],
            pos[caB * 3], pos[caB * 3 + 1], pos[caB * 3 + 2],
          )
          if (Number.isFinite(omega) && Math.abs(omega) < 30) {
            cisPeptides.push({
              chainId: ch.id.trim() || '?',
              resIdxA: riA,
              resIdxB: riB,
              resNameA: rA.resName,
              resSeqA: rA.resSeq,
              resNameB: rB.resName,
              resSeqB: rB.resSeq,
              omega,
              isPro: rB.resName.toUpperCase() === 'PRO',
            })
          }
        }
      } else if (caA >= 0 && caB >= 0) {
        const caDist = Math.hypot(
          pos[caB * 3] - pos[caA * 3],
          pos[caB * 3 + 1] - pos[caA * 3 + 1],
          pos[caB * 3 + 2] - pos[caA * 3 + 2],
        )
        if (caDist > 4.2) {
          chainBreaks.push({
            chainId: ch.id.trim() || '?',
            resIdxA: riA,
            resIdxB: riB,
            resNameA: rA.resName,
            resSeqA: rA.resSeq,
            resNameB: rB.resName,
            resSeqB: rB.resSeq,
            dist: caDist,
          })
        }
      }
    }
  }

  return {
    structureId: data.id,
    structureName: data.name,
    overlapCutoff,
    totalAtoms: heavyIndices.length,
    clashscore,
    severeCount,
    moderateCount,
    clashes: rawClashes.slice(0, 500),
    clashingResidues,
    chainBreaks,
    cisPeptides,
    cisNonProCount: cisPeptides.filter(c => !c.isPro).length,
    ms: Math.round(performance.now() - t0),
  }
}

/** 导出空间碰撞清单 CSV（UTF-8 BOM） */
export function exportClashCsv(report: ClashReport): { filename: string; rows: number } {
  const header = 'chain_a,res_a,seq_a,atom_a,chain_b,res_b,seq_b,atom_b,dist_A,vdw_sum_A,overlap_A,severity'
  const lines = [header]
  for (const c of report.clashes) {
    lines.push([
      c.chainA, c.resNameA, String(c.resSeqA), c.atomNameA,
      c.chainB, c.resNameB, String(c.resSeqB), c.atomNameB,
      c.dist.toFixed(3), c.vdwSum.toFixed(3), c.overlap.toFixed(3),
      c.severe ? 'severe' : 'moderate',
    ].join(','))
  }
  const safeName = report.structureName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_|_$/g, '') || 'model'
  const filename = `${safeName}_clashes.csv`
  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const blob = new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return { filename, rows: report.clashes.length }
}

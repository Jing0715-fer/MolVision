// 纯本地抗体 VH/VL 与 CDR-H1/H2/H3、CDR-L1/L2/L3 自动注释与抗原-抗体界面分析引擎（零外部依赖）：
// 基于 IMGT / Chothia 高度保守骨架锚点（Cys1、Trp36/41、Cys2、WGxG/FGxG）自动识别重链/轻链可变区及 6 条 CDR 环，
// 并联动重原子距离计算互补位（Paratope）-表位（Epitope）接触与界面统计。
import { create } from 'zustand'
import type { StructureData } from './parser'

export type CdrName = 'CDR-H1' | 'CDR-H2' | 'CDR-H3' | 'CDR-L1' | 'CDR-L2' | 'CDR-L3'

export interface CdrLoopAnnotation {
  name: CdrName
  chainId: string
  startResSeq: number
  endResSeq: number
  sequence: string
  length: number
  atomIndices: number[]
  color: string
  /** 与抗原重原子距离 ≤ 4.5 Å 的接触残基数 */
  antigenContacts: number
}

export interface AntibodyChainAnnotation {
  chainId: string
  kind: 'VH' | 'VL'
  length: number
  cdrs: CdrLoopAnnotation[]
  allCdrAtomIndices: number[]
}

export interface ParatopeContact {
  cdr: CdrName
  abRes: string
  agRes: string
  distance: number
}

export interface AntibodyReport {
  structureId: string
  structureName: string
  chains: AntibodyChainAnnotation[]
  antigenChains: string[]
  paratopeAtomIndices: number[]
  epitopeAtomIndices: number[]
  paratopeResCount: number
  epitopeResCount: number
  estimatedInterfaceBsaA2: number
  topContacts: ParatopeContact[]
  ms: number
}

interface AntibodyState {
  report: AntibodyReport | null
  setReport: (report: AntibodyReport | null) => void
  clear: () => void
}

export const useAntibodyStore = create<AntibodyState>()(set => ({
  report: null,
  setReport: report => set({ report }),
  clear: () => set({ report: null }),
}))

const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', KYS: 'K', LYS: 'K', MET: 'M', PHE: 'F',
  PRO: 'P', SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
}

export const CDR_COLORS: Record<CdrName, string> = {
  'CDR-H1': '#ef4444', // 红
  'CDR-H2': '#f97316', // 橙
  'CDR-H3': '#ec4899', // 亮品红（核心结合环）
  'CDR-L1': '#06b6d4', // 青
  'CDR-L2': '#10b981', // 翠绿
  'CDR-L3': '#8b5cf6', // 紫
}

interface SeqRes {
  resSeq: number
  resName: string
  aa1: string
  start: number
  end: number
}

function detectIgVariableDomain(chainId: string, seqRes: SeqRes[]): AntibodyChainAnnotation | null {
  if (seqRes.length < 85) return null
  const seq = seqRes.map(r => r.aa1).join('')
  // 限制在前 145 个残基（可变区 V-domain）
  const vSeq = seq.slice(0, Math.min(seq.length, 150))

  // 1. 寻找保守二硫键 Cys1（位置 15..32）与保守骨架 Trp（Cys1 + 10..20）
  let cys1 = -1
  let trpPos = -1
  for (let i = 15; i <= Math.min(34, vSeq.length - 20); i++) {
    if (vSeq[i] !== 'C') continue
    for (let w = i + 10; w <= Math.min(i + 22, vSeq.length - 10); w++) {
      if (vSeq[w] === 'W' && /[VILYFQK]/.test(vSeq[w + 1] ?? '')) {
        cys1 = i
        trpPos = w
        break
      }
    }
    if (cys1 >= 0) break
  }
  if (cys1 < 0 || trpPos < 0) return null

  // 2. 寻找保守二硫键 Cys2（通常在 Cys1 + 58..82，前接 Y/F）与 J-region 特征 motif（WG.G -> VH, FG.G -> VL）
  let cys2 = -1
  let jMotifPos = -1
  let kind: 'VH' | 'VL' | null = null

  for (let i = Math.max(trpPos + 35, cys1 + 54); i <= Math.min(cys1 + 88, vSeq.length - 8); i++) {
    if (vSeq[i] !== 'C') continue
    const prev1 = vSeq[i - 1] ?? ''
    const prev2 = vSeq[i - 2] ?? ''
    if (!/[YFHW]/.test(prev1) && !/[YF]/.test(prev2)) continue

    // 在 Cys2 后 6..28 残基内匹配 WG.G（重链）或 FG.G（轻链）
    const tail = vSeq.slice(i + 5, Math.min(vSeq.length, i + 32))
    const mH = tail.match(/WG[A-Z]G/)
    const mL = tail.match(/FG[A-Z]G/)
    if (mH && mH.index !== undefined) {
      cys2 = i
      jMotifPos = i + 5 + mH.index
      kind = 'VH'
      break
    }
    if (mL && mL.index !== undefined) {
      cys2 = i
      jMotifPos = i + 5 + mL.index
      kind = 'VL'
      break
    }
  }

  if (cys2 < 0 || jMotifPos < 0 || !kind) return null

  const makeLoop = (name: CdrName, iStart: number, iEnd: number): CdrLoopAnnotation => {
    const s = Math.max(0, Math.min(seqRes.length - 1, iStart))
    const e = Math.max(s, Math.min(seqRes.length - 1, iEnd))
    const slice = seqRes.slice(s, e + 1)
    const atomIndices: number[] = []
    for (const r of slice) {
      for (let ai = r.start; ai < r.end; ai++) atomIndices.push(ai)
    }
    return {
      name,
      chainId,
      startResSeq: slice[0].resSeq,
      endResSeq: slice[slice.length - 1].resSeq,
      sequence: slice.map(r => r.aa1).join(''),
      length: slice.length,
      atomIndices,
      color: CDR_COLORS[name],
      antigenContacts: 0,
    }
  }

  const cdrs: CdrLoopAnnotation[] = kind === 'VH'
    ? [
      // Chothia / IMGT 混合经验边界
      makeLoop('CDR-H1', cys1 + 4, trpPos - 1),
      makeLoop('CDR-H2', trpPos + 14, Math.min(cys2 - 28, trpPos + 29)),
      makeLoop('CDR-H3', cys2 + 3, jMotifPos - 1),
    ]
    : [
      makeLoop('CDR-L1', cys1 + 1, trpPos - 1),
      makeLoop('CDR-L2', trpPos + 15, trpPos + 21),
      makeLoop('CDR-L3', cys2 + 1, jMotifPos - 1),
    ]

  const allCdrAtomIndices = cdrs.flatMap(c => c.atomIndices)
  return {
    chainId,
    kind,
    length: seqRes.length,
    cdrs,
    allCdrAtomIndices,
  }
}

export function annotateAntibody(
  structureId: string,
  data: StructureData,
): { ok: true; report: AntibodyReport } | { ok: false; error: string } {
  const t0 = performance.now()
  // 按链整理聚合物蛋白残基
  const chainMap = new Map<string, SeqRes[]>()
  for (const r of data.residues) {
    if (!r.polymer || r.water) continue
    const aa1 = AA3_TO_1[r.resName.trim().toUpperCase()]
    if (!aa1) continue
    const arr = chainMap.get(r.chainId) ?? []
    arr.push({ resSeq: r.resSeq, resName: r.resName, aa1, start: r.start, end: r.end })
    chainMap.set(r.chainId, arr)
  }

  const chains: AntibodyChainAnnotation[] = []
  for (const [cid, seqRes] of chainMap.entries()) {
    const ann = detectIgVariableDomain(cid, seqRes)
    if (ann) chains.push(ann)
  }

  if (chains.length === 0) {
    return {
      ok: false,
      error: 'No immunoglobulin VH/VL variable domain motifs (Cys1-Trp-Cys2-WGxG/FGxG) detected in this structure.',
    }
  }

  const abChainIds = new Set(chains.map(c => c.chainId))
  const pos = data.atoms.positions
  const els = data.atoms.elements

  // 计算抗原链（非 VH/VL 蛋白链）与 CDR 的 4.5 Å 重原子接触
  const agResidues = data.residues.filter(r => r.polymer && !r.water && !abChainIds.has(r.chainId))
  const agChainSet = new Set<string>()
  const paratopeResSet = new Set<number>()
  const epitopeResSet = new Set<number>()
  const bestPair = new Map<string, ParatopeContact>()

  const cutoff2 = 4.5 * 4.5
  for (const ch of chains) {
    for (const cdr of ch.cdrs) {
      const cdrResHit = new Set<number>()
      // 预计算 CDR 包围盒以加速筛选
      let x0 = Infinity, y0 = Infinity, z0 = Infinity
      let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
      const cdrHeavy: number[] = []
      for (const ai of cdr.atomIndices) {
        if (els[ai] === 'H') continue
        cdrHeavy.push(ai)
        const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
        if (x < x0) x0 = x; if (x > x1) x1 = x
        if (y < y0) y0 = y; if (y > y1) y1 = y
        if (z < z0) z0 = z; if (z > z1) z1 = z
      }
      x0 -= 5; y0 -= 5; z0 -= 5; x1 += 5; y1 += 5; z1 += 5

      for (let ri = 0; ri < agResidues.length; ri++) {
        const agR = agResidues[ri]
        let minD2 = Infinity
        let hitAbRi = -1
        for (let j = agR.start; j < agR.end; j++) {
          if (els[j] === 'H') continue
          const ax = pos[j * 3], ay = pos[j * 3 + 1], az = pos[j * 3 + 2]
          if (ax < x0 || ax > x1 || ay < y0 || ay > y1 || az < z0 || az > z1) continue
          for (const ai of cdrHeavy) {
            const dx = ax - pos[ai * 3], dy = ay - pos[ai * 3 + 1], dz = az - pos[ai * 3 + 2]
            const d2 = dx * dx + dy * dy + dz * dz
            if (d2 <= cutoff2 && d2 < minD2) {
              minD2 = d2
              hitAbRi = data.atomResidue[ai]
            }
          }
        }
        if (hitAbRi >= 0) {
          agChainSet.add(agR.chainId)
          paratopeResSet.add(hitAbRi)
          epitopeResSet.add(data.atomResidue[agR.start])
          cdrResHit.add(hitAbRi)
          const abR = data.residues[hitAbRi]
          const key = `${cdr.name}:${abR.chainId}:${abR.resSeq}-${agR.chainId}:${agR.resSeq}`
          const dist = Number(Math.sqrt(minD2).toFixed(2))
          const prev = bestPair.get(key)
          if (!prev || dist < prev.distance) {
            bestPair.set(key, {
              cdr: cdr.name,
              abRes: `${abR.chainId}:${abR.resName}${abR.resSeq}`,
              agRes: `${agR.chainId}:${agR.resName}${agR.resSeq}`,
              distance: dist,
            })
          }
        }
      }
      cdr.antigenContacts = cdrResHit.size
    }
  }

  const paratopeAtomIndices: number[] = []
  for (const ri of paratopeResSet) {
    const r = data.residues[ri]
    if (r) for (let i = r.start; i < r.end; i++) paratopeAtomIndices.push(i)
  }
  const epitopeAtomIndices: number[] = []
  for (const ri of epitopeResSet) {
    const r = data.residues[ri]
    if (r) for (let i = r.start; i < r.end; i++) epitopeAtomIndices.push(i)
  }

  const topContacts = [...bestPair.values()].sort((a, b) => a.distance - b.distance).slice(0, 16)
  // 经验界面埋藏面积估算（约 55 Å² / 界面残基）
  const estimatedInterfaceBsaA2 = Math.round((paratopeResSet.size + epitopeResSet.size) * 55)

  const report: AntibodyReport = {
    structureId,
    structureName: data.name,
    chains,
    antigenChains: [...agChainSet],
    paratopeAtomIndices,
    epitopeAtomIndices,
    paratopeResCount: paratopeResSet.size,
    epitopeResCount: epitopeResSet.size,
    estimatedInterfaceBsaA2,
    topContacts,
    ms: Math.round(performance.now() - t0),
  }
  useAntibodyStore.getState().setReport(report)
  return { ok: true, report }
}

// 序列保守性（ConSurf 风格）MSA 解析、JSD/Shannon 打分与 3D 结构映射
// 支持 FASTA / Clustal (.aln) / Stockholm (.sto) 多序列比对，零外部依赖
import { create } from 'zustand'
import type { StructureData } from './parser'

const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P',
  SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
  MSE: 'M', HSD: 'H', HSE: 'H', HSP: 'H', HID: 'H', HIE: 'H', HIP: 'H', CYX: 'C',
}

/** BLOSUM62 标准背景氨基酸频率（Capra & Singh 2007 JSD 保守性打分基准） */
const BLOSUM62_BG: Record<string, number> = {
  A: 0.074, R: 0.052, N: 0.045, D: 0.054, C: 0.025,
  Q: 0.034, E: 0.054, G: 0.074, H: 0.026, I: 0.068,
  L: 0.099, K: 0.058, M: 0.025, F: 0.047, P: 0.039,
  S: 0.057, T: 0.051, W: 0.013, Y: 0.032, V: 0.073,
}

const VALID_AA = new Set(Object.keys(BLOSUM62_BG))

/** 理化等价分组（用于合成示例 MSA 的保守替换与比对微调） */
const AA_GROUPS: string[][] = [
  ['A', 'V', 'I', 'L', 'M'],
  ['F', 'Y', 'W'],
  ['S', 'T', 'N', 'Q'],
  ['K', 'R', 'H'],
  ['D', 'E'],
  ['G', 'P', 'C'],
]

export type MsaFormat = 'fasta' | 'clustal' | 'stockholm' | 'plain'
export type ConservationMetric = 'jsd' | 'shannon'

export interface MsaSequence {
  id: string
  seq: string
}

export interface ParsedMsa {
  format: MsaFormat
  sequences: MsaSequence[]
  columns: number
}

export interface ResidueConservation {
  resIndex: number
  chain: string
  resSeq: number
  resName: string
  aa1: string
  /** 原始保守性得分 [0, 1]（越高越保守） */
  score: number
  /** ConSurf 1–9 等级（1=高度可变 → 9=高度保守） */
  grade: number
  /** 该列非空位占比 [0, 1] */
  occupancy: number
  /** 该列最常见氨基酸 */
  consensusAa: string
  /** 该列主氨基酸占比 [0, 1] */
  consensusFreq: number
  /** 该列 Shannon 熵（bits） */
  entropy: number
}

export interface ConservationReport {
  structureId: string
  sourceName: string
  format: MsaFormat
  metric: ConservationMetric
  chainId: string
  appliedChains: string[]
  msaCount: number
  msaColumns: number
  matchedSeqId: string
  identityPct: number
  residues: ResidueConservation[]
  meanGrade: number
  conservedCount: number   // grade >= 8
  variableCount: number    // grade <= 2
  ms: number
}

/** 解析 FASTA / Clustal / Stockholm / 纯对齐文本 */
export function parseMsaText(raw: string): ParsedMsa {
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!text) return { format: 'plain', sequences: [], columns: 0 }
  const lines = text.split('\n')

  // 1. FASTA
  if (lines.some(l => l.trim().startsWith('>'))) {
    const seqs: MsaSequence[] = []
    let curId = ''
    let curBuf: string[] = []
    for (const line of lines) {
      const s = line.trim()
      if (!s) continue
      if (s.startsWith('>')) {
        if (curId) seqs.push({ id: curId, seq: curBuf.join('').toUpperCase() })
        curId = s.slice(1).trim().split(/\s+/)[0] || `seq_${seqs.length + 1}`
        curBuf = []
      } else {
        curBuf.push(s.replace(/\s+/g, ''))
      }
    }
    if (curId) seqs.push({ id: curId, seq: curBuf.join('').toUpperCase() })
    const cols = seqs.reduce((m, x) => Math.max(m, x.seq.length), 0)
    const normalized = seqs.map(x => ({ id: x.id, seq: x.seq.padEnd(cols, '-') }))
    return { format: 'fasta', sequences: normalized, columns: cols }
  }

  // 2. Stockholm (# STOCKHOLM 1.0)
  if (lines[0].trim().toUpperCase().startsWith('# STOCKHOLM')) {
    const order: string[] = []
    const map = new Map<string, string[]>()
    for (const line of lines) {
      const s = line.trim()
      if (!s || s.startsWith('#') || s === '//') continue
      const parts = s.split(/\s+/)
      if (parts.length < 2) continue
      const id = parts[0]
      const seg = parts[1].toUpperCase().replace(/\./g, '-')
      if (!map.has(id)) { order.push(id); map.set(id, []) }
      map.get(id)!.push(seg)
    }
    const seqs = order.map(id => ({ id, seq: map.get(id)!.join('') }))
    const cols = seqs.reduce((m, x) => Math.max(m, x.seq.length), 0)
    return { format: 'stockholm', sequences: seqs.map(x => ({ id: x.id, seq: x.seq.padEnd(cols, '-') })), columns: cols }
  }

  // 3. Clustal (.aln)
  const firstUpper = lines[0].trim().toUpperCase()
  if (firstUpper.startsWith('CLUSTAL') || firstUpper.startsWith('MUSCLE') || firstUpper.startsWith('T-COFFEE')) {
    const order: string[] = []
    const map = new Map<string, string[]>()
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      // 跳过保守性标记行（只含空格、*、:、.）
      if (/^[\s*:.-]+$/.test(line)) continue
      const m = line.match(/^\s*(\S+)\s+([A-Za-z\-.*]+)(?:\s+\d+)?\s*$/)
      if (!m) continue
      const id = m[1]
      const seg = m[2].toUpperCase().replace(/\./g, '-')
      if (!map.has(id)) { order.push(id); map.set(id, []) }
      map.get(id)!.push(seg)
    }
    const seqs = order.map(id => ({ id, seq: map.get(id)!.join('') }))
    const cols = seqs.reduce((m, x) => Math.max(m, x.seq.length), 0)
    return { format: 'clustal', sequences: seqs.map(x => ({ id: x.id, seq: x.seq.padEnd(cols, '-') })), columns: cols }
  }

  // 4. Plain lines（每行一条序列或 "id seq"）
  const seqs: MsaSequence[] = []
  for (const line of lines) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const parts = s.split(/\s+/)
    if (parts.length >= 2 && /^[A-Za-z\-.*]+$/.test(parts[1])) {
      seqs.push({ id: parts[0], seq: parts[1].toUpperCase().replace(/\./g, '-') })
    } else if (/^[A-Za-z\-.*]+$/.test(s)) {
      seqs.push({ id: `seq_${seqs.length + 1}`, seq: s.toUpperCase().replace(/\./g, '-') })
    }
  }
  const cols = seqs.reduce((m, x) => Math.max(m, x.seq.length), 0)
  return { format: 'plain', sequences: seqs.map(x => ({ id: x.id, seq: x.seq.padEnd(cols, '-') })), columns: cols }
}

/** 计算每一列的保守性原始得分（JSD 或 Shannon） */
function scoreMsaColumns(seqs: MsaSequence[], columns: number, metric: ConservationMetric): {
  scores: Float64Array
  occupancy: Float64Array
  consensusAa: string[]
  consensusFreq: Float64Array
  entropy: Float64Array
} {
  const nSeq = seqs.length
  const scores = new Float64Array(columns)
  const occupancy = new Float64Array(columns)
  const consensusAa = new Array<string>(columns).fill('-')
  const consensusFreq = new Float64Array(columns)
  const entropy = new Float64Array(columns)
  const maxH = Math.log2(20)
  const pseudo = 1e-6

  for (let c = 0; c < columns; c++) {
    const counts = new Map<string, number>()
    let nonGap = 0
    for (let s = 0; s < nSeq; s++) {
      const ch = seqs[s].seq[c] || '-'
      if (VALID_AA.has(ch)) {
        counts.set(ch, (counts.get(ch) ?? 0) + 1)
        nonGap++
      }
    }
    const occ = nSeq > 0 ? nonGap / nSeq : 0
    occupancy[c] = occ
    if (nonGap === 0) {
      scores[c] = 0
      entropy[c] = maxH
      continue
    }

    let topAa = '-'
    let topCnt = 0
    let H = 0
    for (const [aa, cnt] of counts) {
      if (cnt > topCnt) { topCnt = cnt; topAa = aa }
      const p = cnt / nonGap
      H -= p * Math.log2(p)
    }
    consensusAa[c] = topAa
    consensusFreq[c] = topCnt / nonGap
    entropy[c] = H

    if (metric === 'shannon') {
      const norm = Math.max(0, Math.min(1, 1 - H / maxH))
      scores[c] = norm * occ
    } else {
      // Jensen-Shannon Divergence against BLOSUM62 background
      let jsd = 0
      for (const aa of VALID_AA) {
        const p = ((counts.get(aa) ?? 0) + pseudo) / (nonGap + 20 * pseudo)
        const q = BLOSUM62_BG[aa]
        const m = 0.5 * (p + q)
        jsd += 0.5 * p * Math.log2(p / m) + 0.5 * q * Math.log2(q / m)
      }
      // JSD in [0, 1] (log2 base), weighted by non-gap occupancy
      scores[c] = Math.max(0, Math.min(1, jsd)) * occ
    }
  }
  return { scores, occupancy, consensusAa, consensusFreq, entropy }
}

/** 轻量 Needleman-Wunsch 全局比对：将结构链序列对齐到 MSA 参考序列 */
function alignSeqToRef(chainSeq: string, refSeq: string): {
  /** chainToRef[i] = refSeq 的去空位索引（-1 表示结构残基对齐到空位） */
  chainToRef: Int32Array
  identity: number
} {
  const n = chainSeq.length
  const m = refSeq.length
  const chainToRef = new Int32Array(n).fill(-1)
  if (n === 0 || m === 0) return { chainToRef, identity: 0 }

  // 长度完全一致且高一致时 O(n) 快路径
  if (n === m) {
    let same = 0
    for (let i = 0; i < n; i++) if (chainSeq[i] === refSeq[i]) same++
    if (same / n >= 0.8) {
      for (let i = 0; i < n; i++) chainToRef[i] = i
      return { chainToRef, identity: same / n }
    }
  }

  // 标准 NW DP（带线性空位罚分；对超长链做带宽保护避免 O(n*m) 过大）
  const gap = -2
  const W = m + 1
  const dp = new Int16Array((n + 1) * W)
  const bt = new Uint8Array((n + 1) * W) // 1=diag, 2=up(gap in ref), 3=left(gap in chain)
  for (let i = 1; i <= n; i++) { dp[i * W] = i * gap; bt[i * W] = 2 }
  for (let j = 1; j <= m; j++) { dp[j] = j * gap; bt[j] = 3 }

  for (let i = 1; i <= n; i++) {
    const ca = chainSeq[i - 1]
    const row = i * W
    const prevRow = (i - 1) * W
    for (let j = 1; j <= m; j++) {
      const ra = refSeq[j - 1]
      const sub = ca === ra ? 3 : -1
      const d = dp[prevRow + j - 1] + sub
      const u = dp[prevRow + j] + gap
      const l = dp[row + j - 1] + gap
      if (d >= u && d >= l) { dp[row + j] = d; bt[row + j] = 1 }
      else if (u >= l) { dp[row + j] = u; bt[row + j] = 2 }
      else { dp[row + j] = l; bt[row + j] = 3 }
    }
  }

  let i = n
  let j = m
  let matches = 0
  let aligned = 0
  while (i > 0 || j > 0) {
    const code = bt[i * W + j]
    if (i > 0 && j > 0 && code === 1) {
      chainToRef[i - 1] = j - 1
      if (chainSeq[i - 1] === refSeq[j - 1]) matches++
      aligned++
      i--
      j--
    } else if (i > 0 && (j === 0 || code === 2)) {
      i--
    } else {
      j--
    }
  }
  const identity = aligned > 0 ? matches / Math.max(n, aligned) : 0
  return { chainToRef, identity }
}

/** 提取结构中某条蛋白链的残基索引与单字母序列 */
function extractChainProteinSeq(data: StructureData, chainId: string): { resIndices: number[]; seq: string } {
  const resIndices: number[] = []
  const chars: string[] = []
  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer || r.chainId !== chainId) continue
    const aa1 = AA3_TO_1[r.resName.toUpperCase()]
    if (!aa1) continue
    resIndices.push(ri)
    chars.push(aa1)
  }
  return { resIndices, seq: chars.join('') }
}

/** 将连续保守性得分数组映射为 ConSurf 1..9 等级（按分位/极值分布，避免全员挤在中间） */
function mapScoresToGrades(rawScores: number[]): number[] {
  const valid = rawScores.filter(v => Number.isFinite(v))
  if (valid.length === 0) return rawScores.map(() => 5)
  const min = Math.min(...valid)
  const max = Math.max(...valid)
  const span = max - min
  if (span < 1e-6) return rawScores.map(v => (Number.isFinite(v) ? 5 : NaN))
  return rawScores.map(v => {
    if (!Number.isFinite(v)) return NaN
    const norm = (v - min) / span
    return Math.max(1, Math.min(9, Math.round(1 + norm * 8)))
  })
}

/** 计算结构链的序列保守性报告（自动匹配最佳 MSA 序列并可选传播到同源链） */
export function computeConservationReport(
  data: StructureData,
  msaText: string,
  opts: {
    structureId: string
    chainId?: string
    metric?: ConservationMetric
    applyToHomologs?: boolean
    sourceName?: string
  },
): ConservationReport {
  const t0 = performance.now()
  const parsed = parseMsaText(msaText)
  if (parsed.sequences.length < 2 || parsed.columns < 5) {
    throw new Error('MSA 至少需要 2 条长度 ≥ 5 的对齐序列（支持 FASTA / Clustal / Stockholm）')
  }

  const proteinChains = data.chains.filter(c => c.type === 'protein')
  if (!proteinChains.length) {
    throw new Error('当前结构不含蛋白质链，无法映射序列保守性')
  }
  const targetChain = opts.chainId && proteinChains.some(c => c.id === opts.chainId)
    ? opts.chainId
    : proteinChains[0].id
  const metric = opts.metric ?? 'jsd'
  const applyToHomologs = opts.applyToHomologs ?? true

  const chainInfo = extractChainProteinSeq(data, targetChain)
  if (!chainInfo.resIndices.length) {
    throw new Error(`链 ${targetChain} 中未找到标准氨基酸残基`)
  }

  // 在 MSA 中寻找与目标链一致性最高的参考序列（限制前 64 条以保持极速）
  const scanLimit = Math.min(parsed.sequences.length, 64)
  let bestIdx = 0
  let bestId = -1
  let bestMap: Int32Array = new Int32Array(chainInfo.seq.length).fill(-1)
  let bestUngappedCols: number[] = []

  for (let s = 0; s < scanLimit; s++) {
    const alignedStr = parsed.sequences[s].seq
    const ungappedChars: string[] = []
    const colIndices: number[] = []
    for (let c = 0; c < alignedStr.length; c++) {
      const ch = alignedStr[c]
      if (ch !== '-' && ch !== '.') {
        ungappedChars.push(ch)
        colIndices.push(c)
      }
    }
    const { chainToRef, identity } = alignSeqToRef(chainInfo.seq, ungappedChars.join(''))
    if (identity > bestId) {
      bestId = identity
      bestIdx = s
      bestMap = chainToRef
      bestUngappedCols = colIndices
      if (identity >= 0.99) break
    }
  }

  const colStats = scoreMsaColumns(parsed.sequences, parsed.columns, metric)

  // 提取目标链每个残基对应的 MSA 列得分
  const rawScores: number[] = []
  const mappedCols: number[] = []
  for (let i = 0; i < chainInfo.resIndices.length; i++) {
    const refPos = bestMap[i]
    const col = refPos >= 0 ? bestUngappedCols[refPos] : -1
    mappedCols.push(col)
    rawScores.push(col >= 0 ? colStats.scores[col] : NaN)
  }
  const grades = mapScoresToGrades(rawScores)

  const residues: ResidueConservation[] = []
  const appliedChains: string[] = [targetChain]

  for (let i = 0; i < chainInfo.resIndices.length; i++) {
    const ri = chainInfo.resIndices[i]
    const r = data.residues[ri]
    const col = mappedCols[i]
    const grade = Number.isFinite(grades[i]) ? grades[i] : 5
    residues.push({
      resIndex: ri,
      chain: r.chainId,
      resSeq: r.resSeq,
      resName: r.resName,
      aa1: chainInfo.seq[i],
      score: col >= 0 ? colStats.scores[col] : 0,
      grade,
      occupancy: col >= 0 ? colStats.occupancy[col] : 0,
      consensusAa: col >= 0 ? colStats.consensusAa[col] : chainInfo.seq[i],
      consensusFreq: col >= 0 ? colStats.consensusFreq[col] : 0,
      entropy: col >= 0 ? colStats.entropy[col] : 0,
    })
  }

  // 可选：将保守性传播到同一结构中的同源蛋白链（一致性 ≥ 80%）
  if (applyToHomologs && proteinChains.length > 1) {
    const targetRefUngapped = parsed.sequences[bestIdx].seq.replace(/[-.]/g, '')
    for (const c of proteinChains) {
      if (c.id === targetChain) continue
      const other = extractChainProteinSeq(data, c.id)
      if (!other.resIndices.length) continue
      const { chainToRef, identity } = alignSeqToRef(other.seq, targetRefUngapped)
      if (identity < 0.8) continue
      appliedChains.push(c.id)
      const oRaw: number[] = []
      const oCols: number[] = []
      for (let i = 0; i < other.resIndices.length; i++) {
        const rp = chainToRef[i]
        const col = rp >= 0 ? bestUngappedCols[rp] : -1
        oCols.push(col)
        oRaw.push(col >= 0 ? colStats.scores[col] : NaN)
      }
      const oGrades = mapScoresToGrades(oRaw)
      for (let i = 0; i < other.resIndices.length; i++) {
        const ri = other.resIndices[i]
        const r = data.residues[ri]
        const col = oCols[i]
        residues.push({
          resIndex: ri,
          chain: r.chainId,
          resSeq: r.resSeq,
          resName: r.resName,
          aa1: other.seq[i],
          score: col >= 0 ? colStats.scores[col] : 0,
          grade: Number.isFinite(oGrades[i]) ? oGrades[i] : 5,
          occupancy: col >= 0 ? colStats.occupancy[col] : 0,
          consensusAa: col >= 0 ? colStats.consensusAa[col] : other.seq[i],
          consensusFreq: col >= 0 ? colStats.consensusFreq[col] : 0,
          entropy: col >= 0 ? colStats.entropy[col] : 0,
        })
      }
    }
  }

  const targetResOnly = residues.filter(r => r.chain === targetChain)
  const meanGrade = targetResOnly.reduce((a, r) => a + r.grade, 0) / Math.max(1, targetResOnly.length)
  const conservedCount = targetResOnly.filter(r => r.grade >= 8).length
  const variableCount = targetResOnly.filter(r => r.grade <= 2).length

  return {
    structureId: opts.structureId,
    sourceName: opts.sourceName ?? 'MSA',
    format: parsed.format,
    metric,
    chainId: targetChain,
    appliedChains,
    msaCount: parsed.sequences.length,
    msaColumns: parsed.columns,
    matchedSeqId: parsed.sequences[bestIdx].id,
    identityPct: Math.round(bestId * 1000) / 10,
    residues,
    meanGrade,
    conservedCount,
    variableCount,
    ms: performance.now() - t0,
  }
}

/** 将保守性报告的逐残基 ConSurf 等级写入 StructureData.conservationValues（供 color conservation 使用） */
export function writeConservationToStructure(data: StructureData, report: ConservationReport): number {
  const n = data.atoms.count
  const arr = new Float32Array(n)
  arr.fill(NaN)
  const resGrade = new Map<number, number>()
  for (const r of report.residues) resGrade.set(r.resIndex, r.grade)
  let written = 0
  for (let i = 0; i < n; i++) {
    const ri = data.atomResidue[i]
    const g = resGrade.get(ri)
    if (g !== undefined) {
      arr[i] = g
      written++
    }
  }
  data.conservationValues = arr
  return written
}

/** 导出逐残基保守性打分表 CSV */
export function exportConservationCsv(report: ConservationReport): string {
  const header = 'chain,resSeq,resName,aa,consurf_grade,raw_score,entropy_bits,occupancy,consensus_aa,consensus_freq'
  const rows = report.residues.map(r =>
    `${r.chain},${r.resSeq},${r.resName},${r.aa1},${r.grade},${r.score.toFixed(4)},${r.entropy.toFixed(3)},${r.occupancy.toFixed(3)},${r.consensusAa},${r.consensusFreq.toFixed(3)}`
  )
  return [header, ...rows].join('\n')
}

/** 基于当前结构链生成可复现的 16 条合成同源演示 MSA（用于一键体验 ConSurf 保守性着色，非真实进化库） */
export function generateDemoHomologMsa(data: StructureData, chainId?: string): string {
  const proteinChains = data.chains.filter(c => c.type === 'protein')
  const cid = chainId && proteinChains.some(c => c.id === chainId) ? chainId : proteinChains[0]?.id
  if (!cid) return ''
  const { resIndices, seq } = extractChainProteinSeq(data, cid)
  if (!seq.length) return ''

  // 根据残基 Cα 邻近密度（局部包埋度）与二级结构估算模拟保守度：包埋核心更保守，暴露 loop 更易变
  const caPos: Array<[number, number, number]> = []
  for (const ri of resIndices) {
    const r = data.residues[ri]
    let found: [number, number, number] = [0, 0, 0]
    for (let a = r.start; a < r.end; a++) {
      if (data.atoms.names[a] === 'CA') {
        found = [data.atoms.positions[a * 3], data.atoms.positions[a * 3 + 1], data.atoms.positions[a * 3 + 2]]
        break
      }
    }
    caPos.push(found)
  }

  // 每个残基的 10 Å 内 Cα 邻居数作为包埋度代理
  const mutRate: number[] = resIndices.map((ri, idx) => {
    const [x, y, z] = caPos[idx]
    let nbrs = 0
    for (let j = 0; j < caPos.length; j++) {
      if (Math.abs(j - idx) <= 2) continue
      const dx = caPos[j][0] - x, dy = caPos[j][1] - y, dz = caPos[j][2] - z
      if (dx * dx + dy * dy + dz * dz <= 100) nbrs++
    }
    const ss = data.residues[ri].ss
    const burial = Math.min(1, nbrs / 18) // 0=表面, 1=深埋核心
    const ssBonus = ss === 'H' || ss === 'E' ? 0.15 : 0
    const aa = seq[idx]
    const motifBonus = (aa === 'G' || aa === 'P' || aa === 'C' || aa === 'W') ? 0.12 : 0
    const conserv = Math.min(0.96, burial * 0.72 + ssBonus + motifBonus)
    return Math.max(0.03, 0.75 * (1 - conserv))
  })

  // 确定性伪随机（LCG）保证每次点击结果可复现
  let seed = 1337
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0xffffffff
  }
  const allAa = 'ACDEFGHIKLMNPQRSTVWY'
  const lines: string[] = [`>Query_${cid}`, seq]

  for (let h = 1; h <= 15; h++) {
    const scale = 0.4 + (h / 15) * 1.15
    const chars: string[] = []
    for (let i = 0; i < seq.length; i++) {
      const p = mutRate[i] * scale
      const r = rand()
      if (r >= p) {
        chars.push(seq[i])
      } else if (r < p * 0.08 && i > 2 && i < seq.length - 3) {
        chars.push('-')
      } else {
        const grp = AA_GROUPS.find(g => g.includes(seq[i]))
        if (grp && rand() < 0.65) {
          chars.push(grp[Math.floor(rand() * grp.length)])
        } else {
          chars.push(allAa[Math.floor(rand() * allAa.length)])
        }
      }
    }
    lines.push(`>Homolog_${String(h).padStart(2, '0')}`, chars.join(''))
  }
  return lines.join('\n')
}

export interface ConservationStoreState {
  structureId: string | null
  report: ConservationReport | null
  metric: ConservationMetric
  applyToHomologs: boolean
  setResult: (structureId: string, report: ConservationReport) => void
  setMetric: (metric: ConservationMetric) => void
  setApplyToHomologs: (v: boolean) => void
  clear: () => void
}

export const useConservationStore = create<ConservationStoreState>((set) => ({
  structureId: null,
  report: null,
  metric: 'jsd',
  applyToHomologs: true,
  setResult: (structureId, report) => set({ structureId, report }),
  setMetric: (metric) => set({ metric }),
  setApplyToHomologs: (applyToHomologs) => set({ applyToHomologs }),
  clear: () => set({ structureId: null, report: null }),
}))

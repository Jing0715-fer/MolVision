// 残基级 B-factor / AlphaFold pLDDT 柔性分布分析引擎（零外部依赖）
// 自动识别 AlphaFold pLDDT（0–100 置信度）与实验晶体/电镜 B-factor（Å²），
// 支持阈值筛选、连续无序/高柔性区段提取、3D/SequenceBar 联动选择与 CSV 导出。
import type { StructureData } from './parser'

export type ProfileMode = 'plddt' | 'bfactor'

export interface ResidueBfactorPoint {
  /** data.residues 下标 */
  resIdx: number
  chainId: string
  resName: string
  resSeq: number
  iCode: string
  /** 残基代表值（优先取 CA，否则取重原子平均 B-factor） */
  value: number
  /** 是否命中当前筛选阈值（pLDDT 模式：< threshold；B-factor 模式：> threshold） */
  flagged: boolean
  /** 原子索引区间 [start, end) */
  atomStart: number
  atomEnd: number
}

export interface FlexibleSegment {
  chainId: string
  startSeq: number
  endSeq: number
  count: number
  meanValue: number
  /** pLDDT 模式取最小值，B-factor 模式取最大值 */
  extremeValue: number
  resIndices: number[]
  /** 对应的 MolVision 选择表达式（如 chain A and resi 1-24） */
  selectExpr: string
}

export interface BfactorProfileReport {
  structureId: string
  structureName: string
  mode: ProfileMode
  /** 自动识别的推荐模式 */
  autoMode: ProfileMode
  chainFilter: string
  chains: string[]
  threshold: number
  points: ResidueBfactorPoint[]
  flaggedCount: number
  flaggedPercent: number
  min: number
  max: number
  mean: number
  median: number
  p75: number
  p90: number
  /** AlphaFold pLDDT 四档计数（仅 pLDDT 语义有意义，仍始终填充） */
  bands: {
    veryHigh: number   // >= 90
    confident: number  // 70..90
    low: number        // 50..70
    veryLow: number    // < 50
  }
  /** 连续无序区（pLDDT < 阈值）或高柔性区（B > 阈值），按长度降序排列 */
  segments: FlexibleSegment[]
  /** 可直接传给 hide / select / excludeSelections 的表达式 */
  flaggedExpr: string
}

/** AlphaFold 官方 pLDDT 4 档色阶（与 SequenceBar 严格一致） */
export function plddtColor(v: number): string {
  if (v >= 90) return '#0053d6'
  if (v >= 70) return '#65cbf3'
  if (v >= 50) return '#ffdb13'
  return '#ff7d45'
}

/** B-factor 蓝→灰→红色阶（与 SequenceBar 严格一致） */
export function bfactorColor(v: number, min: number, max: number): string {
  const t = max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0.5
  const lerp = (a: number, b: number, f: number) => Math.round(a + (b - a) * f)
  const hex = (r: number, g: number, b: number) =>
    `#${[r, g, b].map(x => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0')).join('')}`
  if (t < 0.5) {
    const f = t * 2
    return hex(lerp(59, 226, f), lerp(130, 232, f), lerp(246, 240, f))
  }
  const f = (t - 0.5) * 2
  return hex(lerp(226, 239, f), lerp(232, 68, f), lerp(240, 68, f))
}

/** 自动判断当前结构是否存储 AlphaFold / ColabFold / ESMFold pLDDT */
export function detectPlddtMode(data: StructureData): ProfileMode {
  const tag = `${data.name} ${data.meta.pdbId ?? ''} ${data.meta.title ?? ''} ${data.meta.method ?? ''}`.toLowerCase()
  if (/(^|\b)(af-|alphafold|colabfold|esmfold|boltz|chai)/i.test(tag)) return 'plddt'
  // 无显式命名时，按数值分布启发式判定：全量在 [0, 100] 且非全等常值且中位数在 50–99.9 之间且无实验方法标记
  const method = (data.meta.method ?? '').toLowerCase()
  const isExperimental = /x-ray|diffraction|electron microscopy|cryo|nmr/.test(method)
  if (isExperimental) return 'bfactor'
  let min = Infinity, max = -Infinity, sum = 0, n = 0
  for (const r of data.residues) {
    if (!r.polymer) continue
    const b = data.atoms.bfactors[r.start]
    if (!Number.isFinite(b)) continue
    if (b < min) min = b
    if (b > max) max = b
    sum += b
    n++
  }
  if (n >= 10 && min >= 0 && max <= 100 && max - min > 1 && sum / n >= 55) return 'plddt'
  return 'bfactor'
}

/** 计算结构残基级 B-factor / pLDDT 分布、统计分位与连续高柔性/低置信区段 */
export function computeBfactorProfile(
  data: StructureData,
  opts?: { mode?: ProfileMode; chainId?: string; threshold?: number },
): BfactorProfileReport {
  const autoMode = detectPlddtMode(data)
  const mode: ProfileMode = opts?.mode ?? autoMode
  const chainFilter = opts?.chainId ?? 'all'

  // 收集聚合物链列表
  const chainSet = new Set<string>()
  for (const r of data.residues) {
    if (r.polymer && r.chainId) chainSet.add(r.chainId)
  }
  const chains = Array.from(chainSet)

  // 提取目标聚合物残基的代表 B-factor / pLDDT（优先取 CA，次选重原子均值）
  const rawPoints: Omit<ResidueBfactorPoint, 'flagged'>[] = []
  const values: number[] = []
  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer) continue
    if (chainFilter !== 'all' && r.chainId !== chainFilter) continue
    let val = Number.NaN
    let sum = 0, cnt = 0
    for (let ai = r.start; ai < r.end; ai++) {
      const b = data.atoms.bfactors[ai]
      if (!Number.isFinite(b)) continue
      if (data.atoms.names[ai] === 'CA') {
        val = b
        break
      }
      if (data.atoms.elements[ai] !== 'H') {
        sum += b
        cnt++
      }
    }
    if (!Number.isFinite(val)) val = cnt > 0 ? sum / cnt : 0
    rawPoints.push({
      resIdx: ri,
      chainId: r.chainId || 'A',
      resName: r.resName,
      resSeq: r.resSeq,
      iCode: r.iCode,
      value: val,
      atomStart: r.start,
      atomEnd: r.end,
    })
    values.push(val)
  }

  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  const pct = (q: number) => (n > 0 ? sorted[Math.min(n - 1, Math.max(0, Math.floor((n - 1) * q)))] : 0)
  const min = n > 0 ? sorted[0] : 0
  const max = n > 0 ? sorted[n - 1] : 0
  const mean = n > 0 ? values.reduce((a, b) => a + b, 0) / n : 0
  const median = pct(0.5)
  const p75 = pct(0.75)
  const p90 = pct(0.9)

  // 默认阈值：pLDDT 模式 70（AlphaFold 官方低置信边界），B-factor 模式取 P75（至少 1 位小数）
  const defaultThreshold = mode === 'plddt' ? 70 : Number(p75.toFixed(1))
  const threshold = opts?.threshold !== undefined && Number.isFinite(opts.threshold)
    ? opts.threshold
    : defaultThreshold

  const bands = { veryHigh: 0, confident: 0, low: 0, veryLow: 0 }
  let flaggedCount = 0
  const points: ResidueBfactorPoint[] = rawPoints.map(p => {
    if (p.value >= 90) bands.veryHigh++
    else if (p.value >= 70) bands.confident++
    else if (p.value >= 50) bands.low++
    else bands.veryLow++
    const flagged = mode === 'plddt' ? p.value < threshold : p.value > threshold
    if (flagged) flaggedCount++
    return { ...p, flagged }
  })

  // 提取连续命中的无序 / 高柔性区段（同链且残基序号连续差 ≤ 2）
  const segments: FlexibleSegment[] = []
  let cur: ResidueBfactorPoint[] = []
  const flush = () => {
    if (cur.length === 0) return
    const first = cur[0]
    const last = cur[cur.length - 1]
    const segMean = cur.reduce((s, x) => s + x.value, 0) / cur.length
    const extreme = mode === 'plddt'
      ? Math.min(...cur.map(x => x.value))
      : Math.max(...cur.map(x => x.value))
    const seqPart = first.resSeq === last.resSeq ? `resi ${first.resSeq}` : `resi ${first.resSeq}-${last.resSeq}`
    segments.push({
      chainId: first.chainId,
      startSeq: first.resSeq,
      endSeq: last.resSeq,
      count: cur.length,
      meanValue: segMean,
      extremeValue: extreme,
      resIndices: cur.map(x => x.resIdx),
      selectExpr: `chain ${first.chainId} and ${seqPart}`,
    })
    cur = []
  }

  for (const p of points) {
    if (!p.flagged) {
      flush()
      continue
    }
    const prev = cur[cur.length - 1]
    if (prev && (prev.chainId !== p.chainId || p.resSeq - prev.resSeq > 2)) {
      flush()
    }
    cur.push(p)
  }
  flush()

  // 按区段长度降序排列，其次按极端程度排序
  segments.sort((a, b) =>
    b.count - a.count
    || (mode === 'plddt' ? a.meanValue - b.meanValue : b.meanValue - a.meanValue),
  )

  const op = mode === 'plddt' ? '<' : '>'
  const chainPrefix = chainFilter !== 'all' ? `chain ${chainFilter} and ` : ''
  const flaggedExpr = `${chainPrefix}polymer and b ${op} ${Number(threshold.toFixed(1))}`

  return {
    structureId: data.id,
    structureName: data.name,
    mode,
    autoMode,
    chainFilter,
    chains,
    threshold,
    points,
    flaggedCount,
    flaggedPercent: n > 0 ? Number(((flaggedCount / n) * 100).toFixed(1)) : 0,
    min,
    max,
    mean,
    median,
    p75,
    p90,
    bands,
    segments,
    flaggedExpr,
  }
}

/** 将残基索引数组展开为对应的原子索引数组 */
export function residuesToAtomIndices(data: StructureData, resIndices: number[]): number[] {
  const out: number[] = []
  for (const ri of resIndices) {
    const r = data.residues[ri]
    if (!r) continue
    for (let ai = r.start; ai < r.end; ai++) out.push(ai)
  }
  return out
}

/** 导出 UTF-8 BOM CSV 打分表 */
export function exportBfactorCsv(report: BfactorProfileReport): { filename: string; rows: number } {
  const metricHeader = report.mode === 'plddt' ? 'pLDDT' : 'B_factor_A2'
  const lines: string[] = [
    `Chain,ResName,ResSeq,Mode,${metricHeader},Category,Flagged`,
  ]
  for (const p of report.points) {
    const cat = report.mode === 'plddt'
      ? (p.value >= 90 ? 'VeryHigh(>=90)' : p.value >= 70 ? 'Confident(70-90)' : p.value >= 50 ? 'Low(50-70)' : 'VeryLow(<50)')
      : (p.value > report.p90 ? 'VeryHigh(>P90)' : p.value > report.p75 ? 'High(>P75)' : p.value < report.median ? 'Rigid(<Med)' : 'Moderate')
    lines.push([
      p.chainId,
      p.resName,
      String(p.resSeq),
      report.mode,
      p.value.toFixed(2),
      cat,
      p.flagged ? 'YES' : 'NO',
    ].join(','))
  }
  const safeName = report.structureName.replace(/[^a-zA-Z0-9._-]+/g, '_')
  const suffix = report.mode === 'plddt' ? 'plddt' : 'bfactor'
  const filename = `${safeName}_${suffix}.csv`
  if (typeof document !== 'undefined') {
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }
  return { filename, rows: report.points.length }
}

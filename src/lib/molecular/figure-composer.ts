// 纯 TypeScript 出版级多面板组合图（Figure 1）SVG 生成器（零外部依赖）：
// 将当前 3D 视口渲染（Panel A）、ΔCα/RMSF 构象变化曲线 / Cryo-EM 按链 RSCC 分布 / AlphaFold PAE 热图 / 2D 配体互作图 / Apo 口袋柱状图（Panel B）、
// 拉氏图 φ/ψ + MolProbity 碰撞/断链/cis-nonPro 质检（Panel C）与定量结构摘要卡片（Panel D）拼合为 1120×760 矢量 SVG。
import { computeRama } from './rama'
import { computeClashReport, type ClashReport } from './clash'
import { computeLigand2DPlot } from './ligand-2d'
import { detectProteinPockets } from './pockets'
import {
  computeChainInterfacePae, detectPaeDomains, extractPaeChains,
  PAE_DOMAIN_PALETTE, renderPaeHeatmapDataUrl, type PaeMatrix,
} from './pae'
import { conservationCssColor, rmsdCssColor } from './colors'
import type { ConservationReport } from './conservation'
import { LOCRES_PALETTES, type LocResMapData, type LocResPalette } from './locres'
import type { MapFitReport } from './map-store'
import type { RmsdProfileReport } from './rmsd-profile'
import type { StabilizingNetworkReport } from './stabilizing-net'
import type { TrajectoryAnalysisReport } from './trajectory-analysis'
import type { StructureData } from './parser'

export interface CompositeFigureOptions {
  title?: string
  subtitle?: string
  /** 当前 3D 视口截图（JPEG/PNG data URL） */
  viewportImage?: string | null
  /** 若提供配体原子索引与目标索引，Panel B 渲染 2D LigPlot；否则自动探测 Apo 口袋柱状图 */
  ligandIndices?: number[]
  targetIndices?: number[]
  ligandLabel?: string
  /** 若提供序列保守性 ConSurf 报告，Panel B 渲染逐残基 ConSurf 1–9 柱状图与高保守区段 */
  conservation?: ConservationReport | null
  /** 若提供 Cryo-EM 局部分辨率图，Panel B 渲染局部分辨率 Å 分布直方图与 P5/均值/P95 KPI */
  locRes?: { map: LocResMapData; minA: number; maxA: number; palette: LocResPalette } | null
  /** 若提供稳定化相互作用网络报告，Panel B 渲染 S–S / 盐桥 / π-π 链内与界面分布堆叠柱状图 */
  stabilizingNet?: StabilizingNetworkReport | null
  /** 若提供 ΔCα 位移 / Cα RMSF 报告，Panel B 渲染构象变化曲线 + Top 开关环柱状图 */
  rmsdReport?: RmsdProfileReport | null
  /** 若提供 3DVA / 构象系综时间序列报告，Panel B 渲染逐帧 Cα RMSD 与主门控距离曲线 */
  trajectory?: TrajectoryAnalysisReport | null
  /** 若提供 Cryo-EM Map-to-Model 拟合报告，Panel B 渲染按链 RSCC 分布柱状图 + 5 档直方图 */
  mapFit?: MapFitReport | null
  /** 可选预计算的 MolProbity 空间碰撞与几何质检报告（缺省时自动以 0.4 Å 阈值计算） */
  clashReport?: ClashReport | null
  /** 若提供 PAE 矩阵，Panel B 渲染 AlphaFold PAE 热图（含多链边界线、结构域框与 ipAE 图例） */
  pae?: PaeMatrix | null
  /** 可选预渲染 PAE 热图 PNG data URL（未提供时在浏览器环境自动生成） */
  paeImage?: string | null
  /** PAE 自动划域阈值（Å，默认 6.5） */
  paeThreshold?: number
  /** 附加注释行（如突变结论、RMSD 对比结论等） */
  footnote?: string
}

export interface CompositeFigureResult {
  title: string
  panels: string[]
  ramaFavoredPercent: number
  ramaOutlierCount: number
  clashscore: number
  clashCount: number
  severeClashCount: number
  chainBreakCount: number
  cisNonProCount: number
  netTotal?: number
  netDisulfide?: number
  netSaltBridge?: number
  netPiStack?: number
  netInter?: number
  rmsdMode?: 'dca' | 'rmsf'
  rmsdGlobal?: number
  rmsdMean?: number
  rmsdMax?: number
  rmsdFlaggedCount?: number
  mapMeanRscc?: number
  mapMeanSigma?: number
  mapLowRsccCount?: number
  paeDomainCount?: number
  paeChainCount?: number
  conservationMeanGrade?: number
  conservationConservedCount?: number
  locResMeanA?: number
  locResP5A?: number
  locResP95A?: number
  svg: string
  dataUrl: string
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 按词边界将长脚注折为最多 maxLines 行，超长时优雅补省略号（避免截断半个词） */
function wrapFootnote(raw: string, maxChars = 84, maxLines = 2): string[] {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return []
  const lines: string[] = []
  let rest = text
  while (rest.length > 0 && lines.length < maxLines) {
    const isLast = lines.length === maxLines - 1
    if (rest.length <= maxChars) {
      lines.push(rest)
      rest = ''
      break
    }
    const slice = rest.slice(0, maxChars + 1)
    const cut = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('·'), slice.lastIndexOf('；'), slice.lastIndexOf('，'), slice.lastIndexOf(','))
    if (isLast) {
      const trimmed = (cut >= Math.floor(maxChars * 0.55) ? rest.slice(0, cut) : rest.slice(0, maxChars - 1)).trimEnd()
      lines.push(`${trimmed}…`)
      rest = ''
    } else if (cut >= Math.floor(maxChars * 0.55)) {
      lines.push(rest.slice(0, cut).trimEnd())
      rest = rest.slice(cut + 1).trimStart()
    } else {
      lines.push(rest.slice(0, maxChars).trimEnd())
      rest = rest.slice(maxChars).trimStart()
    }
  }
  return lines
}

/** 生成 1120×760 出版级四面板 Fig.1 矢量 SVG */
export function buildCompositeFigureSvg(
  data: StructureData,
  opts: CompositeFigureOptions = {},
): CompositeFigureResult {
  const W = 1120
  const H = 760
  const title = opts.title?.trim() || `${data.name} — Structural Analysis Figure`
  const subtitle = opts.subtitle?.trim()
    || `${data.meta.method || '3D Structure'}${data.meta.resolution ? ` · ${data.meta.resolution} Å` : ''} · ${data.chains.length} chain(s) · ${data.residues.length} residues`

  const panels: string[] = ['A: 3D Structure Viewport']

  // ---------- Panel B: 稳定化相互作用网络 / ΔCα/RMSF 曲线 / Cryo-EM 按链 RSCC / AlphaFold PAE 热图 / 2D LigPlot / Apo 口袋柱状图 ----------
  let panelBContent = ''
  let panelBTitle = '2D Ligand Interactions'
  let consSummaryLine = ''
  let locResSummaryLine = ''
  let netSummaryLine = ''
  let rmsdSummaryLine = ''
  let paeSummaryLine = ''
  let mapFitSummaryLine = ''
  let conservationMeanGrade: number | undefined
  let conservationConservedCount: number | undefined
  let locResMeanA: number | undefined
  let locResP5A: number | undefined
  let locResP95A: number | undefined
  let netTotal: number | undefined
  let netDisulfide: number | undefined
  let netSaltBridge: number | undefined
  let netPiStack: number | undefined
  let netInter: number | undefined
  let rmsdMode: 'dca' | 'rmsf' | undefined
  let rmsdGlobal: number | undefined
  let rmsdMean: number | undefined
  let rmsdMax: number | undefined
  let rmsdFlaggedCount: number | undefined
  let paeDomainCount: number | undefined
  let paeChainCount: number | undefined
  let mapMeanRscc: number | undefined
  let mapMeanSigma: number | undefined
  let mapLowRsccCount: number | undefined

  if (opts.conservation) {
    const cr = opts.conservation
    conservationMeanGrade = Number(cr.meanGrade.toFixed(2))
    conservationConservedCount = cr.conservedCount
    panelBTitle = `Sequence Conservation (ConSurf · Chain ${cr.chainId})`
    panels.push(`B: ${panelBTitle} (${cr.msaCount} seqs, mean ${cr.meanGrade.toFixed(1)}/9)`)
    const resList = cr.residues.filter(r => r.chain === cr.chainId)
    const px0 = 688, py0 = 108, pw = 396, ph = 152
    const parts: string[] = []
    parts.push(`<rect x="${px0}" y="${py0}" width="${pw}" height="${ph}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`)
    for (const g of [9, 7, 5, 3, 1]) {
      const y = py0 + ph - ((g - 1) / 8) * ph
      parts.push(`<line x1="${px0}" y1="${y.toFixed(1)}" x2="${px0 + pw}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="2,2"/>`)
      parts.push(`<text x="${px0 - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8" fill="#64748b">${g}</text>`)
    }
    const n = Math.max(1, resList.length)
    const bw = pw / n
    for (let i = 0; i < resList.length; i++) {
      const r = resList[i]
      const bh = Math.max(2, (r.grade / 9) * ph)
      const x = px0 + i * bw
      const y = py0 + ph - bh
      parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - (bw > 2.5 ? 0.4 : 0)).toFixed(1)}" height="${bh.toFixed(1)}" fill="${conservationCssColor(r.grade)}"/>`)
    }
    if (resList.length > 0) {
      parts.push(`<text x="${px0}" y="${py0 + ph + 13}" font-size="8.5" fill="#64748b">${resList[0].resSeq}</text>`)
      parts.push(`<text x="${px0 + pw / 2}" y="${py0 + ph + 13}" text-anchor="middle" font-size="8.5" fill="#475569">Residue Index (Chain ${escapeXml(cr.chainId)} · ${cr.metric.toUpperCase()})</text>`)
      parts.push(`<text x="${px0 + pw}" y="${py0 + ph + 13}" text-anchor="end" font-size="8.5" fill="#64748b">${resList[resList.length - 1].resSeq}</text>`)
    }
    // ConSurf 1-9 色标条 + KPI 卡片
    const barY = 286
    for (let g = 1; g <= 9; g++) {
      const x = px0 + ((g - 1) / 9) * 180
      parts.push(`<rect x="${x.toFixed(1)}" y="${barY}" width="20" height="10" fill="${conservationCssColor(g)}"/>`)
    }
    parts.push(`<text x="${px0}" y="${barY + 21}" font-size="8" fill="#0891b2">1 Variable</text>`)
    parts.push(`<text x="${px0 + 90}" y="${barY + 21}" text-anchor="middle" font-size="8" fill="#64748b">5 Avg</text>`)
    parts.push(`<text x="${px0 + 180}" y="${barY + 21}" text-anchor="end" font-size="8" fill="#8c1d40">9 Conserved</text>`)
    // 右侧 KPI 摘要
    parts.push(`<rect x="884" y="280" width="200" height="112" rx="6" fill="#f8fafc" stroke="#e2e8f0"/>`)
    parts.push(`<text x="896" y="299" font-size="9.5" font-weight="700" fill="#0f172a">MSA Summary (${cr.msaCount} seqs)</text>`)
    parts.push(`<text x="896" y="318" font-size="9" fill="#475569">Mean Grade: <tspan font-weight="700" fill="#0f172a">${cr.meanGrade.toFixed(2)} / 9</tspan></text>`)
    parts.push(`<text x="896" y="336" font-size="9" fill="#475569">Conserved (≥8): <tspan font-weight="700" fill="#8c1d40">${cr.conservedCount} res</tspan></text>`)
    parts.push(`<text x="896" y="354" font-size="9" fill="#475569">Variable (≤2): <tspan font-weight="700" fill="#0891b2">${cr.variableCount} res</tspan></text>`)
    parts.push(`<text x="896" y="372" font-size="8.5" fill="#64748b">Applied: ${escapeXml(cr.appliedChains.join(', '))} · ID ${cr.identityPct}%</text>`)
    // 左下 Top 保守残基列表
    const topCons = [...resList].sort((a, b) => b.score - a.score).slice(0, 4)
    parts.push(`<text x="${px0}" y="326" font-size="9" font-weight="700" fill="#0f172a">Top Conserved Sites</text>`)
    topCons.forEach((r, idx) => {
      parts.push(`<text x="${px0}" y="${342 + idx * 13}" font-size="8.5" fill="#334155">${escapeXml(r.chain)}:${escapeXml(r.resName)}${r.resSeq} · G=${r.grade} · ${escapeXml(r.consensusAa)} (${Math.round(r.consensusFreq * 100)}%)</text>`)
    })
    panelBContent = parts.join('')
    consSummaryLine = `${cr.sourceName} (${cr.msaCount} seqs, ${cr.metric.toUpperCase()}) · Chains ${cr.appliedChains.join(',')} · Mean ${cr.meanGrade.toFixed(1)}/9 · Conserved ≥8: ${cr.conservedCount} · Variable ≤2: ${cr.variableCount}`
  } else if (opts.locRes) {
    const { map: lr, minA, maxA, palette } = opts.locRes
    locResMeanA = Number(lr.meanA.toFixed(2))
    locResP5A = Number(lr.p5A.toFixed(2))
    locResP95A = Number(lr.p95A.toFixed(2))
    panelBTitle = `Cryo-EM Local Resolution (${lr.name.slice(0, 22)})`
    panels.push(`B: ${panelBTitle} (mean ${lr.meanA.toFixed(2)} Å, P5–P95 ${lr.p5A.toFixed(1)}–${lr.p95A.toFixed(1)} Å)`)
    // 构建 12 档局部分辨率直方图
    const nBins = 12
    const bins = new Uint32Array(nBins)
    const span = Math.max(0.2, maxA - minA)
    const step = Math.max(1, Math.floor(lr.data.length / 120000))
    for (let i = 0; i < lr.data.length; i += step) {
      const v = lr.data[i]
      if (!Number.isFinite(v) || v < 0.5 || v > 45) continue
      const bi = Math.max(0, Math.min(nBins - 1, Math.floor(((v - minA) / span) * nBins)))
      bins[bi]++
    }
    const maxBin = Math.max(1, ...Array.from(bins))
    const stops = LOCRES_PALETTES[palette]?.stops ?? LOCRES_PALETTES.chimerax.stops
    const pickStopHex = (t: number): string => {
      const u = Math.max(0, Math.min(1, t))
      let best = stops[0][1]
      let bestD = Infinity
      for (const [st, hex] of stops) {
        const d = Math.abs(st - u)
        if (d < bestD) { bestD = d; best = hex }
      }
      return best
    }
    const px0 = 684, py0 = 108, pw = 400, ph = 160
    const parts: string[] = []
    parts.push(`<rect x="${px0}" y="${py0}" width="${pw}" height="${ph}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`)
    const bw = pw / nBins
    for (let b = 0; b < nBins; b++) {
      const bh = Math.max(2, (bins[b] / maxBin) * (ph - 12))
      const x = px0 + b * bw + 2
      const y = py0 + ph - bh
      const col = pickStopHex((b + 0.5) / nBins)
      parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(4, bw - 4).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${col}" opacity="0.88"/>`)
    }
    // 均值竖线
    const meanX = px0 + Math.max(0, Math.min(1, (lr.meanA - minA) / span)) * pw
    parts.push(`<line x1="${meanX.toFixed(1)}" y1="${py0}" x2="${meanX.toFixed(1)}" y2="${py0 + ph}" stroke="#0f172a" stroke-width="1.4" stroke-dasharray="3,2"/>`)
    parts.push(`<text x="${Math.min(px0 + pw - 36, Math.max(px0 + 4, meanX + 4)).toFixed(1)}" y="${py0 + 13}" font-size="8.5" font-weight="700" fill="#0f172a">μ=${lr.meanA.toFixed(2)} Å</text>`)
    parts.push(`<text x="${px0}" y="${py0 + ph + 14}" font-size="8.5" fill="#1d4ed8">${minA.toFixed(1)} Å (High)</text>`)
    parts.push(`<text x="${px0 + pw / 2}" y="${py0 + ph + 14}" text-anchor="middle" font-size="8.5" fill="#475569">Local Resolution (Å)</text>`)
    parts.push(`<text x="${px0 + pw}" y="${py0 + ph + 14}" text-anchor="end" font-size="8.5" fill="#dc2626">${maxA.toFixed(1)} Å (Low)</text>`)
    // 底部 4 联 KPI 卡片
    const kpis: Array<[string, string, string]> = [
      ['P5 (Core)', `${lr.p5A.toFixed(2)} Å`, '#1d4ed8'],
      ['Mean', `${lr.meanA.toFixed(2)} Å`, '#0f172a'],
      ['P95 (Flex)', `${lr.p95A.toFixed(2)} Å`, '#dc2626'],
      ['Valid Voxels', `${(lr.validVoxels / 1000).toFixed(0)}k`, '#475569'],
    ]
    kpis.forEach(([lbl, val, col], idx) => {
      const kx = 674 + idx * 104
      parts.push(`<rect x="${kx}" y="304" width="96" height="56" rx="6" fill="#f8fafc" stroke="#e2e8f0"/>`)
      parts.push(`<text x="${kx + 48}" y="323" text-anchor="middle" font-size="8.5" fill="#64748b">${lbl}</text>`)
      parts.push(`<text x="${kx + 48}" y="345" text-anchor="middle" font-size="12" font-weight="700" fill="${col}">${val}</text>`)
    })
    parts.push(`<text x="674" y="382" font-size="8.5" fill="#64748b">Palette: ${palette} · Range ${minA.toFixed(1)}–${maxA.toFixed(1)} Å · Grid ${lr.dims.join('×')}</text>`)
    panelBContent = parts.join('')
    locResSummaryLine = `${lr.name} · Mean ${lr.meanA.toFixed(2)} Å · P5–P95 ${lr.p5A.toFixed(2)}–${lr.p95A.toFixed(2)} Å · Display ${minA.toFixed(1)}–${maxA.toFixed(1)} Å (${palette})`
  } else if (opts.stabilizingNet) {
    const net = opts.stabilizingNet
    netTotal = net.counts.total
    netDisulfide = net.counts.disulfide
    netSaltBridge = net.counts.salt_bridge
    netPiStack = net.counts.pi_stack
    netInter = net.counts.inter
    panelBTitle = `Stabilizing Network (S–S / Salt / π-π)`
    panels.push(`B: ${panelBTitle} (${netTotal} pairs, ${netInter} inter)`)

    const typeRows: Array<{
      key: 'disulfide' | 'salt_bridge' | 'pi_stack'
      label: string
      intraCol: string
      interCol: string
      dotCol: string
    }> = [
      { key: 'disulfide', label: 'Disulfide (S–S)', intraCol: '#facc15', interCol: '#ca8a04', dotCol: '#eab308' },
      { key: 'salt_bridge', label: 'Salt bridge', intraCol: '#c084fc', interCol: '#7e22ce', dotCol: '#a855f7' },
      { key: 'pi_stack', label: 'π-π stacking', intraCol: '#22d3ee', interCol: '#0e7490', dotCol: '#06b6d4' },
    ]
    const breakdown = typeRows.map(tr => {
      const items = net.interactions.filter(it => it.type === tr.key)
      const intra = items.filter(it => it.scope === 'intra').length
      const inter = items.filter(it => it.scope === 'inter').length
      return { ...tr, intra, inter, total: intra + inter }
    })
    const maxTotal = Math.max(1, ...breakdown.map(b => b.total))

    const parts: string[] = []
    parts.push(`<text x="670" y="106" font-size="9.5" font-weight="700" fill="#0f172a">Intra-chain vs Inter-chain Counts</text>`)
    // 图例：浅色=链内，深色=界面
    parts.push(`<rect x="962" y="98" width="9" height="9" rx="2" fill="#94a3b8" opacity="0.7"/>`)
    parts.push(`<text x="975" y="106" font-size="8.2" fill="#475569">Intra</text>`)
    parts.push(`<rect x="1008" y="98" width="9" height="9" rx="2" fill="#334155"/>`)
    parts.push(`<text x="1021" y="106" font-size="8.2" fill="#475569">Inter (interface)</text>`)

    const barX = 766
    const barMaxW = 224
    breakdown.forEach((b, idx) => {
      const y = 122 + idx * 40
      const intraW = b.intra > 0 ? Math.max(3, (b.intra / maxTotal) * barMaxW) : 0
      const interW = b.inter > 0 ? Math.max(3, (b.inter / maxTotal) * barMaxW) : 0
      parts.push(`<circle cx="675" cy="${y + 9}" r="3.5" fill="${b.dotCol}"/>`)
      parts.push(`<text x="684" y="${y + 12.5}" font-size="9.5" font-weight="700" fill="#0f172a">${escapeXml(b.label)}</text>`)
      parts.push(`<rect x="${barX}" y="${y + 1}" width="${barMaxW}" height="17" rx="4" fill="#f1f5f9"/>`)
      if (intraW > 0) {
        parts.push(`<rect x="${barX}" y="${y + 1}" width="${intraW.toFixed(1)}" height="17" rx="4" fill="${b.intraCol}"/>`)
      }
      if (interW > 0) {
        const ix = barX + intraW
        parts.push(`<rect x="${ix.toFixed(1)}" y="${y + 1}" width="${interW.toFixed(1)}" height="17" rx="3" fill="${b.interCol}" stroke="#ffffff" stroke-width="0.8"/>`)
      }
      if (intraW >= 22) {
        parts.push(`<text x="${(barX + intraW / 2).toFixed(1)}" y="${y + 12.5}" text-anchor="middle" font-size="8" font-weight="700" fill="#0f172a">${b.intra}</text>`)
      }
      if (interW >= 20) {
        parts.push(`<text x="${(barX + intraW + interW / 2).toFixed(1)}" y="${y + 12.5}" text-anchor="middle" font-size="8" font-weight="700" fill="#ffffff">${b.inter}</text>`)
      }
      parts.push(`<text x="${barX + barMaxW + 8}" y="${y + 12.5}" font-size="9" font-weight="700" fill="#0f172a">${b.total}</text>`)
      parts.push(`<text x="1084" y="${y + 12.5}" text-anchor="end" font-size="8" fill="#64748b">(${b.intra}/${b.inter})</text>`)
    })

    // 分隔线
    parts.push(`<line x1="670" y1="248" x2="1084" y2="248" stroke="#e2e8f0" stroke-width="1"/>`)

    // 下半部分左：Top-4 关键相互作用（二硫键与界面优先）
    parts.push(`<text x="670" y="266" font-size="9.5" font-weight="700" fill="#0f172a">Key Stabilizing Pairs (S–S &amp; Interface First)</text>`)
    const topPairs = net.interactions.slice(0, 4)
    if (topPairs.length === 0) {
      parts.push(`<text x="798" y="330" text-anchor="middle" font-size="9.5" fill="#64748b">No disulfide, salt-bridge or π-π pairs detected</text>`)
    } else {
      topPairs.forEach((it, idx) => {
        const py = 282 + idx * 27
        const dot = it.type === 'disulfide' ? '#eab308' : it.type === 'salt_bridge' ? '#a855f7' : '#06b6d4'
        const modeTxt = it.piMode ? (it.piMode === 'parallel' ? `∥${it.angle !== undefined ? `${Math.round(it.angle)}°` : ''}` : `⊥${it.angle !== undefined ? `${Math.round(it.angle)}°` : ''}`) : ''
        parts.push(`<rect x="670" y="${py}" width="256" height="21" rx="4" fill="#f8fafc" stroke="#e2e8f0" stroke-width="0.7"/>`)
        parts.push(`<circle cx="680" cy="${py + 10.5}" r="3.2" fill="${dot}"/>`)
        parts.push(`<text x="688" y="${py + 13.5}" font-size="8.6" font-weight="700" fill="#0f172a">${escapeXml(`${it.resLabelA} ↔ ${it.resLabelB}`.slice(0, 22))}</text>`)
        if (it.scope === 'inter') {
          parts.push(`<rect x="844" y="${py + 4}" width="24" height="13" rx="3" fill="#fef3c7"/>`)
          parts.push(`<text x="856" y="${py + 13}" text-anchor="middle" font-size="7.5" font-weight="700" fill="#b45309">int</text>`)
        } else if (modeTxt) {
          parts.push(`<text x="868" y="${py + 13.5}" text-anchor="end" font-size="7.8" fill="#64748b">${escapeXml(modeTxt)}</text>`)
        }
        parts.push(`<text x="920" y="${py + 13.5}" text-anchor="end" font-size="8.6" font-weight="700" fill="#334155">${it.distance.toFixed(2)}Å</text>`)
      })
    }

    // 下半部分右：KPI 汇总卡片
    const piPar = net.interactions.filter(it => it.type === 'pi_stack' && it.piMode === 'parallel').length
    const piT = net.interactions.filter(it => it.type === 'pi_stack' && it.piMode === 't_shaped').length
    parts.push(`<rect x="938" y="272" width="148" height="118" rx="6" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="290" font-size="8.5" fill="#64748b">Total Pairs</text>`)
    parts.push(`<text x="1076" y="290" text-anchor="end" font-size="11.5" font-weight="800" fill="#0f172a">${net.counts.total}</text>`)
    parts.push(`<text x="948" y="313" font-size="8.5" fill="#64748b">Intra-chain</text>`)
    parts.push(`<text x="1076" y="313" text-anchor="end" font-size="10" font-weight="700" fill="#334155">${net.counts.intra}</text>`)
    parts.push(`<text x="948" y="335" font-size="8.5" fill="#64748b">Inter-chain</text>`)
    parts.push(`<text x="1076" y="335" text-anchor="end" font-size="10" font-weight="700" fill="#b45309">${net.counts.inter}</text>`)
    parts.push(`<line x1="948" y1="347" x2="1076" y2="347" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="365" font-size="8.2" fill="#64748b">S–S / Salt / π-π</text>`)
    parts.push(`<text x="1076" y="365" text-anchor="end" font-size="8.8" font-weight="700" fill="#0f172a">${net.counts.disulfide} / ${net.counts.salt_bridge} / ${net.counts.pi_stack}</text>`)
    parts.push(`<text x="948" y="382" font-size="7.8" fill="#94a3b8">π-π: ∥ ${piPar} · ⊥ ${piT}</text>`)

    panelBContent = parts.join('')
    netSummaryLine = `Total ${net.counts.total} (S–S ${net.counts.disulfide}, Salt ${net.counts.salt_bridge}, π-π ${net.counts.pi_stack}) · Intra ${net.counts.intra} / Inter-chain ${net.counts.inter} · π-π ∥${piPar}/⊥${piT}`
  } else if (opts.trajectory) {
    const tr = opts.trajectory
    panelBTitle = `3DVA Trajectory (${tr.frameCount} Frames)`
    panels.push(`B: ${panelBTitle}`)
    const parts: string[] = []
    const px0 = 696
    const py0 = 108
    const pw = 386
    const ph = 156
    const yMax = Math.max(2, Math.ceil(tr.maxRmsd * 1.18))
    const xOf = (f: number) => px0 + (tr.frameCount > 1 ? (f / (tr.frameCount - 1)) * pw : pw / 2)
    const yOf = (val: number) => py0 + ph - Math.max(0, Math.min(1, val / yMax)) * ph
    parts.push(`<rect x="${px0}" y="${py0}" width="${pw}" height="${ph}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`)
    for (let i = 0; i <= 4; i++) {
      const y = py0 + (i / 4) * ph
      const v = yMax * (1 - i / 4)
      parts.push(`<line x1="${px0}" y1="${y.toFixed(1)}" x2="${px0 + pw}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="0.8"/>`)
      parts.push(`<text x="${px0 - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="#64748b">${v.toFixed(1)}</text>`)
    }
    const rmsdPts = tr.rmsdSeries.map((v, f) => `${xOf(f).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ')
    parts.push(`<polyline fill="none" stroke="#0284c7" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${rmsdPts}"/>`)
    parts.push(`<text x="${px0}" y="${py0 + ph + 14}" font-size="8.5" fill="#64748b">Frame 1</text>`)
    parts.push(`<text x="${px0 + pw}" y="${py0 + ph + 14}" text-anchor="end" font-size="8.5" fill="#64748b">Frame ${tr.frameCount}</text>`)
    const topMon = tr.customMonitors[0] ?? tr.autoMonitors[0]
    parts.push(`<rect x="696" y="292" width="386" height="92" rx="6" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="710" y="315" font-size="9.5" font-weight="700" fill="#0f172a">Peak Cα RMSD: ${tr.maxRmsd.toFixed(2)} Å (Frame ${tr.maxRmsdFrame + 1})</text>`)
    parts.push(`<text x="710" y="337" font-size="9" fill="#475569">Rg Span: ${tr.rgMin.toFixed(2)}–${tr.rgMax.toFixed(2)} Å (Δ${tr.rgDelta.toFixed(2)} Å) · Cα ${tr.caCount}</text>`)
    if (topMon) {
      parts.push(`<text x="710" y="359" font-size="9" fill="#047857">Top Gate: ${escapeXml(topMon.label)} · ${topMon.min.toFixed(1)}–${topMon.max.toFixed(1)} Å (Δ${topMon.amplitude.toFixed(1)} Å)</text>`)
    }
    if (tr.hasInterChainContacts) {
      parts.push(`<text x="710" y="377" font-size="8.5" fill="#6d28d9">Inter-chain Contacts (≤${tr.contactThresholdA}Å): ${tr.contactsMin}–${tr.contactsMax}</text>`)
    }
    panelBContent = parts.join('')
  } else if (opts.rmsdReport) {
    const r = opts.rmsdReport
    rmsdMode = r.mode
    rmsdGlobal = Number(r.globalRmsd.toFixed(2))
    rmsdMean = Number(r.mean.toFixed(2))
    rmsdMax = Number(r.max.toFixed(2))
    rmsdFlaggedCount = r.flaggedCount
    const metricLabel = r.mode === 'dca' ? 'ΔCα Shift' : 'Cα RMSF'
    panelBTitle = `${metricLabel} (${r.compareLabel.slice(0, 26)})`
    panels.push(`B: ${panelBTitle}`)

    const parts: string[] = []
    parts.push(`<defs><linearGradient id="mv-rmsd-area" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#0284c7" stop-opacity="0.24"/><stop offset="100%" stop-color="#0284c7" stop-opacity="0.02"/></linearGradient></defs>`)

    const px0 = 696
    const py0 = 108
    const pw = 386
    const ph = 136
    const pts = r.points
    const n = pts.length
    const yMax = Math.max(4, Math.ceil(Math.max(r.max, r.threshold) * 1.15))
    const xOf = (idx: number) => px0 + (n > 1 ? (idx / (n - 1)) * pw : pw / 2)
    const yOf = (val: number) => py0 + ph - Math.max(0, Math.min(1, val / yMax)) * ph

    // 绘图区背景与网格
    parts.push(`<rect x="${px0}" y="${py0}" width="${pw}" height="${ph}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`)

    // 多链交替底色与链分隔线
    const chainSpans: { chainId: string; start: number; end: number }[] = []
    for (let i = 0; i < n; i++) {
      const cid = pts[i].chainId || 'A'
      const last = chainSpans[chainSpans.length - 1]
      if (last && last.chainId === cid) last.end = i
      else chainSpans.push({ chainId: cid, start: i, end: i })
    }
    if (chainSpans.length >= 2) {
      chainSpans.forEach((sp, si) => {
        const sx = xOf(sp.start)
        const ex = xOf(sp.end)
        if (si % 2 === 1) {
          parts.push(`<rect x="${sx.toFixed(1)}" y="${py0}" width="${Math.max(1, ex - sx).toFixed(1)}" height="${ph}" fill="#e2e8f0" opacity="0.35"/>`)
        }
        if (si > 0) {
          parts.push(`<line x1="${sx.toFixed(1)}" y1="${py0}" x2="${sx.toFixed(1)}" y2="${py0 + ph}" stroke="#94a3b8" stroke-width="0.7" stroke-dasharray="2,2"/>`)
        }
        if (ex - sx >= 22) {
          parts.push(`<text x="${((sx + ex) / 2).toFixed(1)}" y="${py0 - 3}" text-anchor="middle" font-size="8" font-weight="700" fill="#475569">Ch ${escapeXml(sp.chainId.slice(0, 3))}</text>`)
        }
      })
    }

    // 水平刻度线与 Y 轴标签
    for (let g = 0; g <= 4; g++) {
      const gy = py0 + (ph * g) / 4
      const gv = yMax * (1 - g / 4)
      if (g > 0 && g < 4) {
        parts.push(`<line x1="${px0}" y1="${gy.toFixed(1)}" x2="${px0 + pw}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="0.8"/>`)
      }
      if (g === 0 || g === 2 || g === 4) {
        parts.push(`<text x="${px0 - 5}" y="${(gy + 3).toFixed(1)}" text-anchor="end" font-size="8" fill="#64748b">${gv.toFixed(g === 4 ? 0 : 1)}</text>`)
      }
    }
    parts.push(`<text x="${px0 - 24}" y="${(py0 + ph / 2).toFixed(1)}" text-anchor="middle" font-size="8.5" fill="#475569" transform="rotate(-90 ${px0 - 24} ${(py0 + ph / 2).toFixed(1)})">${r.mode === 'dca' ? 'ΔCα (Å)' : 'RMSF (Å)'}</text>`)

    // 折线与面积（大蛋白按步长抽样并强制保留局部峰值与超阈值点，控制 SVG 体积）
    if (n > 0) {
      const stride = n > 420 ? Math.ceil(n / 420) : 1
      const sampled: { idx: number; x: number; y: number; val: number; flagged: boolean }[] = []
      for (let i = 0; i < n; i++) {
        const p = pts[i]
        const isLocalPeak = i > 0 && i < n - 1 && p.value >= pts[i - 1].value && p.value >= pts[i + 1].value && p.value >= r.threshold
        if (i === 0 || i === n - 1 || i % stride === 0 || isLocalPeak) {
          sampled.push({ idx: i, x: xOf(i), y: yOf(p.value), val: p.value, flagged: p.flagged })
        }
      }
      const lineCoords = sampled.map(s => `${s.x.toFixed(1)},${s.y.toFixed(1)}`).join(' ')
      const areaCoords = `${sampled[0].x.toFixed(1)},${(py0 + ph).toFixed(1)} ${lineCoords} ${sampled[sampled.length - 1].x.toFixed(1)},${(py0 + ph).toFixed(1)}`
      parts.push(`<polygon points="${areaCoords}" fill="url(#mv-rmsd-area)"/>`)
      parts.push(`<polyline points="${lineCoords}" fill="none" stroke="#0284c7" stroke-width="1.45" stroke-linejoin="round"/>`)

      // 高位移残基点按 rmsd 色阶高亮
      const flaggedPts = pts
        .map((p, i) => ({ p, i }))
        .filter(x => x.p.flagged)
      const flagStride = flaggedPts.length > 160 ? Math.ceil(flaggedPts.length / 160) : 1
      flaggedPts.forEach(({ p, i }, fi) => {
        if (fi % flagStride !== 0 && p.value < r.max * 0.92) return
        const col = rmsdCssColor(p.value, r.colorMax)
        parts.push(`<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(p.value).toFixed(1)}" r="2" fill="${col}" stroke="#ffffff" stroke-width="0.4"/>`)
      })

      // 最高峰值标注（最多 2 个间隔明显的峰）
      const rankedPeaks = pts
        .map((p, i) => ({ p, i }))
        .sort((a, b) => b.p.value - a.p.value)
      const chosenPeaks: { p: typeof pts[number]; i: number }[] = []
      const minGap = Math.max(8, Math.floor(n * 0.08))
      for (const cand of rankedPeaks) {
        if (chosenPeaks.length >= 2) break
        if (cand.p.value < r.threshold && chosenPeaks.length >= 1) break
        if (chosenPeaks.some(c => Math.abs(c.i - cand.i) < minGap)) continue
        chosenPeaks.push(cand)
      }
      for (const pk of chosenPeaks) {
        const cx = xOf(pk.i)
        const cy = yOf(pk.p.value)
        const alignRight = cx > px0 + pw - 74
        const lx = alignRight ? cx - 6 : cx + 6
        const ly = Math.max(py0 + 11, cy - 4)
        const tag = `${pk.p.chainId}:${pk.p.resName}${pk.p.resSeq} (${pk.p.value.toFixed(1)}Å)`
        parts.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3" fill="#dc2626" stroke="#ffffff" stroke-width="0.8"/>`)
        parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${alignRight ? 'end' : 'start'}" font-size="8" font-weight="700" fill="#b91c1c">${escapeXml(tag)}</text>`)
      }

      // X 轴首/中/末残基刻度
      const firstPt = pts[0]
      const midPt = pts[Math.floor(n / 2)]
      const lastPt = pts[n - 1]
      parts.push(`<text x="${px0}" y="${py0 + ph + 12}" font-size="8" fill="#64748b">${escapeXml(`${firstPt.chainId}:${firstPt.resSeq}`)}</text>`)
      if (n >= 5) {
        parts.push(`<text x="${(px0 + pw / 2).toFixed(1)}" y="${py0 + ph + 12}" text-anchor="middle" font-size="8" fill="#64748b">${escapeXml(`${midPt.chainId}:${midPt.resSeq}`)} · Residue Index</text>`)
      }
      parts.push(`<text x="${px0 + pw}" y="${py0 + ph + 12}" text-anchor="end" font-size="8" fill="#64748b">${escapeXml(`${lastPt.chainId}:${lastPt.resSeq}`)}</text>`)
    } else {
      parts.push(`<text x="${(px0 + pw / 2).toFixed(1)}" y="${(py0 + ph / 2).toFixed(1)}" text-anchor="middle" font-size="10.5" fill="#64748b">No aligned Cα pairs</text>`)
    }

    // 高位移阈值虚线
    const yTh = yOf(r.threshold)
    parts.push(`<line x1="${px0}" y1="${yTh.toFixed(1)}" x2="${px0 + pw}" y2="${yTh.toFixed(1)}" stroke="#dc2626" stroke-width="1" stroke-dasharray="4,2.5" opacity="0.8"/>`)
    parts.push(`<text x="${px0 + pw - 3}" y="${Math.max(py0 + 10, yTh - 3).toFixed(1)}" text-anchor="end" font-size="7.8" font-weight="600" fill="#dc2626">cutoff ${r.threshold.toFixed(1)} Å</text>`)

    // 分隔线
    parts.push(`<line x1="670" y1="264" x2="1084" y2="264" stroke="#e2e8f0" stroke-width="1"/>`)

    // 下半部分左：Top-4 高位移开关环区段柱状图
    parts.push(`<text x="670" y="280" font-size="9.5" font-weight="700" fill="#0f172a">Top Switch Loops (${r.segments.length} ≥ ${r.threshold.toFixed(1)} Å)</text>`)
    const topSegs = r.segments.slice(0, 4)
    if (topSegs.length === 0) {
      parts.push(`<text x="798" y="336" text-anchor="middle" font-size="9.5" fill="#64748b">All aligned residues below ${r.threshold.toFixed(1)} Å cutoff</text>`)
    } else {
      const segMax = Math.max(r.max, 0.1)
      const sbX = 738
      const sbW = 122
      topSegs.forEach((seg, idx) => {
        const sy = 290 + idx * 25
        const bw = Math.max(4, (seg.maxValue / segMax) * sbW)
        const col = rmsdCssColor(seg.maxValue, r.colorMax)
        const rangeLabel = seg.startSeq === seg.endSeq ? `${seg.chainId}:${seg.startSeq}` : `${seg.chainId}:${seg.startSeq}-${seg.endSeq}`
        parts.push(`<text x="670" y="${sy + 11}" font-size="8.8" font-weight="700" fill="#0f172a">${escapeXml(rangeLabel.slice(0, 12))}</text>`)
        parts.push(`<rect x="${sbX}" y="${sy + 1}" width="${sbW}" height="12" rx="3" fill="#f1f5f9"/>`)
        parts.push(`<rect x="${sbX}" y="${sy + 1}" width="${bw.toFixed(1)}" height="12" rx="3" fill="${col}" opacity="0.9"/>`)
        parts.push(`<text x="${sbX + sbW + 6}" y="${sy + 11}" font-size="8.5" font-weight="700" fill="#334155">${seg.maxValue.toFixed(1)}Å</text>`)
        parts.push(`<text x="926" y="${sy + 11}" text-anchor="end" font-size="8" fill="#64748b">${seg.count}r</text>`)
      })
    }

    // 下半部分右：构象变化 KPI 卡片
    const mainMetricVal = r.mode === 'dca' ? r.globalRmsd : r.mean
    const mainCol = mainMetricVal >= 3.0 ? '#dc2626' : mainMetricVal >= 1.5 ? '#d97706' : '#0284c7'
    const flagCol = r.flaggedCount === 0 ? '#059669' : r.flaggedPercent > 20 ? '#dc2626' : '#d97706'
    parts.push(`<rect x="938" y="274" width="148" height="118" rx="6" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="292" font-size="8.5" fill="#64748b">${r.mode === 'dca' ? 'Global RMSD' : 'Mean RMSF'}</text>`)
    parts.push(`<text x="1076" y="292" text-anchor="end" font-size="11" font-weight="800" fill="${mainCol}">${mainMetricVal.toFixed(2)} Å</text>`)
    parts.push(`<text x="948" y="314" font-size="8.5" fill="#64748b">Max Shift</text>`)
    parts.push(`<text x="1076" y="314" text-anchor="end" font-size="10.5" font-weight="700" fill="#dc2626">${r.max.toFixed(2)} Å</text>`)
    parts.push(`<text x="948" y="336" font-size="8.5" fill="#64748b">Med / P90</text>`)
    parts.push(`<text x="1076" y="336" text-anchor="end" font-size="9.5" font-weight="700" fill="#0f172a">${r.median.toFixed(2)} / ${r.p90.toFixed(2)} Å</text>`)
    parts.push(`<line x1="948" y1="348" x2="1076" y2="348" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="366" font-size="8.5" fill="#64748b">≥ ${r.threshold.toFixed(1)} Å</text>`)
    parts.push(`<text x="1076" y="366" text-anchor="end" font-size="10" font-weight="700" fill="${flagCol}">${r.flaggedCount} (${r.flaggedPercent}%)</text>`)
    parts.push(`<text x="948" y="383" font-size="8" fill="#94a3b8">States: ${r.stateCount} · ${r.points.length} res</text>`)

    panelBContent = parts.join('')
    const topSegTxt = topSegs.length > 0
      ? ` · Top loop ${topSegs[0].chainId}:${topSegs[0].startSeq}-${topSegs[0].endSeq} (${topSegs[0].maxValue.toFixed(1)}Å)`
      : ''
    rmsdSummaryLine = `${r.compareLabel} · ${r.mode === 'dca' ? `Global RMSD ${r.globalRmsd.toFixed(2)}Å` : `Mean RMSF ${r.mean.toFixed(2)}Å`} · Max ${r.max.toFixed(2)}Å · Med ${r.median.toFixed(2)}Å · ≥${r.threshold.toFixed(1)}Å: ${r.flaggedCount} (${r.flaggedPercent}%)${topSegTxt}`
  } else if (opts.mapFit) {
    const fit = opts.mapFit
    mapMeanRscc = Number.isFinite(fit.overallMeanRscc) ? Number(fit.overallMeanRscc.toFixed(3)) : 0
    mapMeanSigma = Number.isFinite(fit.overallMeanSigma) ? Number(fit.overallMeanSigma.toFixed(2)) : 0
    mapLowRsccCount = fit.lowRsccCount
    const inMap = Math.max(1, fit.inMapResidues)
    const lowPct = ((fit.lowRsccCount / inMap) * 100).toFixed(1)
    panelBTitle = `Cryo-EM Map-to-Model RSCC (${fit.mapName.slice(0, 22)})`
    panels.push(`B: ${panelBTitle}`)

    const parts: string[] = []
    // 上半部分：按链平均 RSCC 横向分布柱状图（含 0.60 虚线参考线）
    const shownChains = fit.chainStats.slice(0, 6)
    const barX = 722
    const barMaxW = 212
    const rowH = shownChains.length <= 4 ? 24 : shownChains.length === 5 ? 21 : 18
    const refX = (barX + 0.6 * barMaxW).toFixed(1)
    parts.push(`<text x="670" y="106" font-size="9.5" font-weight="700" fill="#0f172a">Per-Chain Mean RSCC</text>`)
    parts.push(`<text x="1084" y="106" text-anchor="end" font-size="8.5" fill="#64748b">dashed = 0.60 cutoff</text>`)

    if (shownChains.length === 0) {
      parts.push(`<text x="878" y="176" text-anchor="middle" font-size="11" fill="#64748b">No polymer chains inside map bounds</text>`)
    } else {
      const topY = 114
      const botY = topY + shownChains.length * rowH - 4
      shownChains.forEach((c, idx) => {
        const y = topY + idx * rowH
        const rVal = Number.isFinite(c.meanRscc) ? Math.max(0, Math.min(1, c.meanRscc)) : 0
        const sVal = Number.isFinite(c.meanSigma) ? c.meanSigma : 0
        const bw = Math.max(2, rVal * barMaxW)
        const rCol = rVal >= 0.75 ? '#059669' : rVal >= 0.6 ? '#0284c7' : rVal >= 0.4 ? '#d97706' : '#dc2626'
        const barH = Math.min(13, rowH - 6)
        parts.push(`<circle cx="675" cy="${(y + barH / 2).toFixed(1)}" r="3.2" fill="${escapeXml(c.color || '#0284c7')}"/>`)
        parts.push(`<text x="683" y="${(y + barH - 2).toFixed(1)}" font-size="9.5" font-weight="700" fill="#0f172a">Ch ${escapeXml(c.chainId.slice(0, 4))}</text>`)
        parts.push(`<rect x="${barX}" y="${y}" width="${barMaxW}" height="${barH}" rx="3" fill="#f1f5f9"/>`)
        parts.push(`<rect x="${barX}" y="${y}" width="${bw.toFixed(1)}" height="${barH}" rx="3" fill="${escapeXml(c.color || '#0284c7')}" opacity="0.88"/>`)
        const lowTag = c.lowRsccCount > 0 ? ` · ${c.lowRsccCount}↓` : ''
        parts.push(`<text x="${barX + barMaxW + 8}" y="${(y + barH - 2).toFixed(1)}" font-size="9" font-weight="700" fill="${rCol}">r=${rVal.toFixed(2)}</text>`)
        parts.push(`<text x="${barX + barMaxW + 50}" y="${(y + barH - 2).toFixed(1)}" font-size="8.5" fill="#475569">${sVal.toFixed(1)}σ${escapeXml(lowTag)}</text>`)
      })
      parts.push(`<line x1="${refX}" y1="${topY - 2}" x2="${refX}" y2="${botY}" stroke="#dc2626" stroke-width="1" stroke-dasharray="3,2" opacity="0.7"/>`)
      if (fit.chainStats.length > 6) {
        parts.push(`<text x="1084" y="${botY + 12}" text-anchor="end" font-size="8.5" fill="#64748b">+${fit.chainStats.length - 6} more chain(s)</text>`)
      }
    }

    // 分隔线
    parts.push(`<line x1="670" y1="250" x2="1084" y2="250" stroke="#e2e8f0" stroke-width="1"/>`)

    // 下半部分左：5 档全局 RSCC 分布直方图
    parts.push(`<text x="670" y="266" font-size="9.5" font-weight="700" fill="#0f172a">Residue RSCC Distribution (${fit.inMapResidues} in-map)</text>`)
    const binLabels = ['<0.4', '0.4-0.6', '0.6-0.75', '0.75-0.85', '≥0.85']
    const binColors = ['#ef4444', '#f59e0b', '#0ea5e9', '#10b981', '#059669']
    const maxBin = Math.max(1, ...fit.rsccHistogram)
    const baseY = 374
    const maxBarH = 78
    fit.rsccHistogram.forEach((cnt, idx) => {
      const bx = 678 + idx * 50
      const bh = cnt > 0 ? Math.max(4, Math.round((cnt / maxBin) * maxBarH)) : 0
      const by = baseY - bh
      if (bh > 0) {
        parts.push(`<rect x="${bx}" y="${by}" width="34" height="${bh}" rx="3" fill="${binColors[idx]}" opacity="0.88"/>`)
      } else {
        parts.push(`<rect x="${bx}" y="${baseY - 1}" width="34" height="1" fill="#cbd5e1"/>`)
      }
      parts.push(`<text x="${bx + 17}" y="${by - 4}" text-anchor="middle" font-size="8.5" font-weight="600" fill="#334155">${cnt}</text>`)
      parts.push(`<text x="${bx + 17}" y="${baseY + 13}" text-anchor="middle" font-size="8" fill="#64748b">${escapeXml(binLabels[idx])}</text>`)
    })
    parts.push(`<line x1="672" y1="${baseY}" x2="922" y2="${baseY}" stroke="#cbd5e1" stroke-width="1"/>`)

    // 下半部分右：Cryo-EM 拟合核心 KPI 卡片
    const meanRsccCol = fit.overallMeanRscc >= 0.75 ? '#059669' : fit.overallMeanRscc >= 0.6 ? '#0284c7' : '#dc2626'
    const lowCol = fit.lowRsccCount === 0 ? '#059669' : fit.lowRsccCount / inMap > 0.15 ? '#dc2626' : '#d97706'
    parts.push(`<rect x="938" y="272" width="148" height="118" rx="6" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="290" font-size="8.5" fill="#64748b">Mean RSCC</text>`)
    parts.push(`<text x="1076" y="290" text-anchor="end" font-size="11" font-weight="800" fill="${meanRsccCol}">${Number.isFinite(fit.overallMeanRscc) ? fit.overallMeanRscc.toFixed(3) : '—'}</text>`)
    parts.push(`<text x="948" y="313" font-size="8.5" fill="#64748b">Median RSCC</text>`)
    parts.push(`<text x="1076" y="313" text-anchor="end" font-size="10" font-weight="700" fill="#0f172a">${Number.isFinite(fit.medianRscc) ? fit.medianRscc.toFixed(3) : '—'}</text>`)
    parts.push(`<text x="948" y="336" font-size="8.5" fill="#64748b">Mean Density</text>`)
    parts.push(`<text x="1076" y="336" text-anchor="end" font-size="10" font-weight="700" fill="#0f172a">${Number.isFinite(fit.overallMeanSigma) ? `${fit.overallMeanSigma.toFixed(2)} σ` : '—'}</text>`)
    parts.push(`<line x1="948" y1="348" x2="1076" y2="348" stroke="#e2e8f0" stroke-width="1"/>`)
    parts.push(`<text x="948" y="366" font-size="8.5" fill="#64748b">Low (&lt;0.6)</text>`)
    parts.push(`<text x="1076" y="366" text-anchor="end" font-size="10" font-weight="700" fill="${lowCol}">${fit.lowRsccCount} (${lowPct}%)</text>`)
    parts.push(`<text x="948" y="382" font-size="8" fill="#94a3b8">Iso ref: ${fit.isoRef.toFixed(2)} σ</text>`)

    panelBContent = parts.join('')
    mapFitSummaryLine = `${fit.mapName} · Mean RSCC ${Number.isFinite(fit.overallMeanRscc) ? fit.overallMeanRscc.toFixed(3) : '—'} (med ${Number.isFinite(fit.medianRscc) ? fit.medianRscc.toFixed(3) : '—'}) · Mean ${Number.isFinite(fit.overallMeanSigma) ? fit.overallMeanSigma.toFixed(2) : '—'}σ · Low RSCC (<0.6): ${fit.lowRsccCount} (${lowPct}%)`
  } else if (opts.pae) {
    const pae = opts.pae
    const N = pae.length
    const cutoff = opts.paeThreshold ?? 6.5
    const minLen = Math.min(22, Math.max(10, Math.floor(N * 0.08)))
    const paeDomains = detectPaeDomains(pae, cutoff, minLen)
    const structureChainIds = data.residues.filter(r => r.polymer).map(r => r.chainId || 'A')
    const paeChains = extractPaeChains(pae, structureChainIds)
    const paeInterfaces = paeChains.length >= 2 ? computeChainInterfacePae(pae, paeChains) : []
    paeDomainCount = paeDomains.length
    paeChainCount = paeChains.length

    panelBTitle = paeChains.length >= 2
      ? `AlphaFold PAE (${paeChains.length} chains · ${N} res)`
      : `AlphaFold PAE (${pae.source} · ${N} res)`
    panels.push(`B: ${panelBTitle}`)

    const paeImg = opts.paeImage || renderPaeHeatmapDataUrl(pae, 256)
    const px0 = 684, py0 = 108, pSize = 244
    const parts: string[] = []
    parts.push(`<defs><linearGradient id="mv-pae-grad" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#004d3d"/><stop offset="35%" stop-color="#2d9d78"/><stop offset="70%" stop-color="#a7e3c9"/><stop offset="100%" stop-color="#ffffff"/></linearGradient></defs>`)
    if (paeImg) {
      parts.push(`<image href="${paeImg}" x="${px0}" y="${py0}" width="${pSize}" height="${pSize}" preserveAspectRatio="none"/>`)
    } else {
      parts.push(`<rect x="${px0}" y="${py0}" width="${pSize}" height="${pSize}" fill="#ecfdf5"/>`)
    }
    parts.push(`<rect x="${px0}" y="${py0}" width="${pSize}" height="${pSize}" fill="none" stroke="#475569" stroke-width="1"/>`)

    // 多链边界分割线与链标签（纯矢量）
    if (paeChains.length >= 2) {
      for (let i = 1; i < paeChains.length; i++) {
        const off = (paeChains[i].start / N) * pSize
        const xPos = (px0 + off).toFixed(1)
        const yPos = (py0 + off).toFixed(1)
        parts.push(`<line x1="${xPos}" y1="${py0}" x2="${xPos}" y2="${py0 + pSize}" stroke="#ffffff" stroke-width="2.2" opacity="0.82"/>`)
        parts.push(`<line x1="${px0}" y1="${yPos}" x2="${px0 + pSize}" y2="${yPos}" stroke="#ffffff" stroke-width="2.2" opacity="0.82"/>`)
        parts.push(`<line x1="${xPos}" y1="${py0}" x2="${xPos}" y2="${py0 + pSize}" stroke="#0f172a" stroke-width="1"/>`)
        parts.push(`<line x1="${px0}" y1="${yPos}" x2="${px0 + pSize}" y2="${yPos}" stroke="#0f172a" stroke-width="1"/>`)
      }
      for (const sp of paeChains) {
        const mid = ((sp.start + sp.end + 1) * 0.5 / N) * pSize
        if ((sp.length / N) * pSize >= 14) {
          parts.push(`<text x="${(px0 + mid).toFixed(1)}" y="${py0 - 5}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0f172a">${escapeXml(sp.chainId)}</text>`)
          parts.push(`<text x="${px0 - 7}" y="${(py0 + mid + 3).toFixed(1)}" text-anchor="end" font-size="9.5" font-weight="700" fill="#0f172a">${escapeXml(sp.chainId)}</text>`)
        }
      }
    }

    // 自动识别的结构域虚线框（与 3D 结构域颜色一致）
    paeDomains.forEach((d, idx) => {
      const dx = (px0 + (d.start / N) * pSize).toFixed(1)
      const dy = (py0 + (d.start / N) * pSize).toFixed(1)
      const dw = Math.max(2, ((d.end - d.start + 1) / N) * pSize).toFixed(1)
      const col = PAE_DOMAIN_PALETTE[idx % PAE_DOMAIN_PALETTE.length]
      parts.push(`<rect x="${dx}" y="${dy}" width="${dw}" height="${dw}" fill="none" stroke="${col}" stroke-width="1.4" stroke-dasharray="4,2"/>`)
    })

    // 底部 0→30 Å 色标条
    parts.push(`<text x="${px0}" y="${py0 + pSize + 20}" font-size="9" font-weight="600" fill="#334155">0 Å</text>`)
    parts.push(`<rect x="${px0 + 22}" y="${py0 + pSize + 12}" width="150" height="8" rx="3" fill="url(#mv-pae-grad)" stroke="#94a3b8" stroke-width="0.6"/>`)
    parts.push(`<text x="${px0 + 178}" y="${py0 + pSize + 20}" font-size="9" font-weight="600" fill="#334155">${Math.round(pae.maxPae)} Å</text>`)
    parts.push(`<text x="${px0 + pSize}" y="${py0 + pSize + 20}" text-anchor="end" font-size="8.5" fill="#64748b">PAE</text>`)

    // 右侧图例：多链界面 ipAE + 自动划域清单
    let ly = 114
    const lx = 942
    if (paeInterfaces.length > 0) {
      parts.push(`<text x="${lx}" y="${ly}" font-size="9.5" font-weight="700" fill="#0f172a">Inter-chain ipAE</text>`)
      ly += 15
      for (const ci of paeInterfaces.slice(0, 4)) {
        const dot = ci.confidence === 'high' ? '#059669' : ci.confidence === 'medium' ? '#d97706' : '#dc2626'
        parts.push(`<circle cx="${lx + 4}" cy="${ly - 3}" r="3" fill="${dot}"/>`)
        parts.push(`<text x="${lx + 11}" y="${ly}" font-size="9" font-weight="700" fill="#0f172a">${escapeXml(ci.chainA)}↔${escapeXml(ci.chainB)}</text>`)
        parts.push(`<text x="${lx + 48}" y="${ly}" font-size="9" fill="#334155">${ci.interfacePae.toFixed(1)}Å (min ${ci.minPae.toFixed(1)})</text>`)
        ly += 15
      }
      ly += 6
    }
    if (paeDomains.length > 0) {
      parts.push(`<text x="${lx}" y="${ly}" font-size="9.5" font-weight="700" fill="#0f172a">PAE Domains (${paeDomains.length})</text>`)
      ly += 15
      const maxDom = paeInterfaces.length > 0 ? 4 : 7
      paeDomains.slice(0, maxDom).forEach((d, idx) => {
        const col = PAE_DOMAIN_PALETTE[idx % PAE_DOMAIN_PALETTE.length]
        parts.push(`<circle cx="${lx + 4}" cy="${ly - 3}" r="3.2" fill="${col}"/>`)
        parts.push(`<text x="${lx + 11}" y="${ly}" font-size="9" font-weight="600" fill="#0f172a">D${idx + 1}: ${d.start + 1}-${d.end + 1}</text>`)
        parts.push(`<text x="${lx + 96}" y="${ly}" font-size="8.5" fill="#64748b">${d.meanPae.toFixed(1)}Å</text>`)
        ly += 15
      })
    }

    panelBContent = parts.join('')

    const domTxt = paeDomains.length
      ? `${paeDomains.length} domain(s) (${paeDomains.slice(0, 4).map((d, i) => `D${i + 1}:${d.start + 1}-${d.end + 1}`).join(', ')})`
      : 'no compact domains'
    const ifaceTxt = paeInterfaces.length
      ? ` · Top ipAE: ${paeInterfaces.slice(0, 2).map(ci => `${ci.chainA}↔${ci.chainB} ${ci.interfacePae.toFixed(1)}Å`).join(', ')}`
      : ''
    paeSummaryLine = `${pae.source} · ${domTxt}${ifaceTxt}`
  } else if (opts.ligandIndices?.length && opts.targetIndices?.length) {
    const plot2d = computeLigand2DPlot(data, opts.ligandIndices, opts.targetIndices, {
      ligandLabel: opts.ligandLabel,
    })
    panelBTitle = `2D Interactions · ${plot2d.ligandLabel}`
    panels.push(`B: ${panelBTitle}`)
    // 将 560×400 SVG 嵌入 436×312 框内（等比缩放）
    panelBContent = `<image href="${plot2d.dataUrl}" x="668" y="88" width="430" height="307" preserveAspectRatio="xMidYMid meet"/>`
  } else {
    const pockets = detectProteinPockets(data, { maxPockets: 5 })
    panelBTitle = `Detected Surface Pockets (${pockets.totalPocketsFound})`
    panels.push(`B: ${panelBTitle}`)
    if (pockets.pockets.length === 0) {
      panelBContent = `<text x="883" y="245" text-anchor="middle" font-size="12" fill="#64748b">No cavities ≥ 100 Å³ detected</text>`
    } else {
      const maxVol = Math.max(...pockets.pockets.map(p => p.volumeAngstrom3), 1)
      const bars = pockets.pockets.map((p, i) => {
        const y = 116 + i * 52
        const bw = Math.max(24, Math.round((p.volumeAngstrom3 / maxVol) * 240))
        const fill = p.druggabilityHint === 'high' ? '#0f766e' : p.druggabilityHint === 'moderate' ? '#0284c7' : '#94a3b8'
        return [
          `<text x="676" y="${y + 14}" font-size="11" font-weight="600" fill="#0f172a">Pocket #${p.rank}</text>`,
          `<rect x="748" y="${y}" width="${bw}" height="20" rx="4" fill="${fill}" opacity="0.88"/>`,
          `<text x="${756 + bw}" y="${y + 14}" font-size="10.5" font-weight="600" fill="#334155">${p.volumeAngstrom3} Å³ (${p.druggabilityHint})</text>`,
          `<text x="748" y="${y + 34}" font-size="9.5" fill="#64748b">Buried ${Math.round(p.buriedness * 100)}% · Hydrophobic ${Math.round(p.hydrophobicFraction * 100)}% · ${p.liningResidueCount} residues</text>`,
        ].join('')
      })
      panelBContent = bars.join('')
    }
  }

  // ---------- Panel C: Ramachandran φ/ψ 散点图 ----------
  const rama = computeRama(data)
  let fav = 0, allow = 0, out = 0
  const rx0 = 696, ry0 = 468, rw = 228, rh = 228
  const dots: string[] = []
  const stride = rama.points.length > 900 ? Math.ceil(rama.points.length / 900) : 1
  for (let i = 0; i < rama.points.length; i++) {
    const p = rama.points[i]
    if (p.cls === 0) fav++
    else if (p.cls === 1) allow++
    else out++
    if (i % stride !== 0 && p.cls !== 2) continue
    const x = rx0 + ((p.phi + 180) / 360) * rw
    const y = ry0 + ((180 - p.psi) / 360) * rh
    const color = p.cls === 0 ? '#059669' : p.cls === 1 ? '#d97706' : '#dc2626'
    const r = p.cls === 2 ? 2.8 : 1.7
    dots.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${color}" opacity="${p.cls === 2 ? '0.95' : '0.68'}"/>`)
  }
  const totalRama = Math.max(1, rama.points.length)
  const favPct = Number(((fav / totalRama) * 100).toFixed(1))
  const allowPct = Number(((allow / totalRama) * 100).toFixed(1))
  const outPct = Number(((out / totalRama) * 100).toFixed(1))

  // MolProbity 空间碰撞与主链断链 / cis-nonPro 质检（复用已有报告或实时 O(N) 计算）
  const clash = opts.clashReport ?? computeClashReport(data, { overlapCutoff: 0.4 })
  const clashscore = Number(clash.clashscore.toFixed(1))
  const clashCol = clashscore < 5 ? '#059669' : clashscore < 15 ? '#d97706' : '#dc2626'
  const breakCol = clash.chainBreaks.length === 0 ? '#059669' : '#d97706'
  const cisCol = clash.cisNonProCount === 0 ? '#059669' : '#dc2626'
  panels.push(`C: Ramachandran & MolProbity (${favPct}% favored, Clashscore ${clashscore})`)

  // ---------- Panel D: 定量摘要卡片 ----------
  const ligSummary = data.molecules.length > 0
    ? data.molecules.slice(0, 4).map(m => `${m.label} (${m.chainIds.join('/')})`).join(', ')
    : 'Apo (no non-water ligands)'
  const chainSummary = data.chains
    .slice(0, 6)
    .map(c => `${c.id}(${c.residueIdx.length})`)
    .join(' · ')
  panels.push('D: Quantitative Summary')

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    // 顶部总标题
    `<text x="24" y="30" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
    `<text x="24" y="47" font-size="11" fill="#64748b">${escapeXml(subtitle)}</text>`,
    `<text x="${W - 24}" y="30" text-anchor="end" font-size="10" fill="#94a3b8">MolVision Publication Composite</text>`,
    `<line x1="20" y1="56" x2="${W - 20}" y2="56" stroke="#e2e8f0" stroke-width="1"/>`,

    // Panel A: 3D 视口（左上方 624×468）
    `<rect x="20" y="66" width="624" height="468" rx="8" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="32" y="85" font-size="13" font-weight="800" fill="#0f172a">A</text>`,
    `<text x="48" y="85" font-size="11.5" font-weight="600" fill="#334155">3D Structural View</text>`,
    opts.viewportImage
      ? `<image href="${opts.viewportImage}" x="28" y="94" width="608" height="432" preserveAspectRatio="xMidYMid meet"/>`
      : `<text x="332" y="310" text-anchor="middle" font-size="12" fill="#94a3b8">3D Viewport Unavailable</text>`,

    // Panel B: Cryo-EM RSCC / PAE / 2D LigPlot / Apo 口袋图（右上方 444×340）
    `<rect x="656" y="66" width="444" height="340" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="668" y="85" font-size="13" font-weight="800" fill="#0f172a">B</text>`,
    `<text x="684" y="85" font-size="11.5" font-weight="600" fill="#334155">${escapeXml(panelBTitle.slice(0, 48))}</text>`,
    panelBContent,

    // Panel C: Ramachandran φ/ψ + MolProbity 碰撞/几何质检（右下方 444×322）
    `<rect x="656" y="418" width="444" height="322" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="668" y="438" font-size="13" font-weight="800" fill="#0f172a">C</text>`,
    `<text x="684" y="438" font-size="11.5" font-weight="600" fill="#334155">Ramachandran &amp; MolProbity Validation</text>`,
    `<rect x="${rx0}" y="${ry0}" width="${rw}" height="${rh}" fill="#f8fafc" stroke="#94a3b8" stroke-width="1"/>`,
    `<line x1="${rx0 + rw / 2}" y1="${ry0}" x2="${rx0 + rw / 2}" y2="${ry0 + rh}" stroke="#cbd5e1" stroke-dasharray="3,3"/>`,
    `<line x1="${rx0}" y1="${ry0 + rh / 2}" x2="${rx0 + rw}" y2="${ry0 + rh / 2}" stroke="#cbd5e1" stroke-dasharray="3,3"/>`,
    ...dots,
    `<text x="${rx0 + rw / 2}" y="${ry0 + rh + 16}" text-anchor="middle" font-size="9.5" fill="#475569">φ (deg)  [-180° → +180°]</text>`,
    `<text x="${rx0 - 12}" y="${ry0 + rh / 2}" text-anchor="middle" font-size="9.5" fill="#475569" transform="rotate(-90 ${rx0 - 12} ${ry0 + rh / 2})">ψ (deg)</text>`,
    // Panel C 右侧统计图例（Ramachandran + MolProbity 联合汇总）
    `<g transform="translate(942, 474)">`,
    `<circle cx="5" cy="0" r="3.5" fill="#059669"/><text x="14" y="3.5" font-size="10" font-weight="600" fill="#0f172a">Favored</text>`,
    `<text x="14" y="17" font-size="10.5" font-weight="600" fill="#059669">${favPct}% (${fav})</text>`,
    `<circle cx="5" cy="36" r="3.5" fill="#d97706"/><text x="14" y="39.5" font-size="10" font-weight="600" fill="#0f172a">Allowed</text>`,
    `<text x="14" y="53" font-size="10.5" font-weight="600" fill="#d97706">${allowPct}% (${allow})</text>`,
    `<circle cx="5" cy="72" r="3.5" fill="#dc2626"/><text x="14" y="75.5" font-size="10" font-weight="600" fill="#0f172a">Outliers</text>`,
    `<text x="14" y="89" font-size="10.5" font-weight="600" fill="#dc2626">${outPct}% (${out})</text>`,
    `<line x1="0" y1="104" x2="142" y2="104" stroke="#e2e8f0" stroke-width="1"/>`,
    `<text x="0" y="120" font-size="9.5" font-weight="700" fill="#0f172a">MolProbity QC</text>`,
    `<text x="0" y="138" font-size="9.5" fill="#475569">Clashscore</text>`,
    `<text x="142" y="138" text-anchor="end" font-size="11" font-weight="800" fill="${clashCol}">${clashscore.toFixed(1)}</text>`,
    `<text x="0" y="153" font-size="8.5" fill="#64748b">Clashes: ${clash.clashes.length} (${clash.severeCount} severe)</text>`,
    `<text x="0" y="171" font-size="9.5" fill="#475569">Chain breaks</text>`,
    `<text x="142" y="171" text-anchor="end" font-size="10" font-weight="700" fill="${breakCol}">${clash.chainBreaks.length}</text>`,
    `<text x="0" y="188" font-size="9.5" fill="#475569">cis-nonPro</text>`,
    `<text x="142" y="188" text-anchor="end" font-size="10" font-weight="700" fill="${cisCol}">${clash.cisNonProCount}</text>`,
    `<text x="0" y="212" font-size="8.5" fill="#94a3b8">Evaluated: ${rama.points.length} res</text>`,
    `</g>`,

    // Panel D: 左下方定量摘要卡（624×194）
    `<rect x="20" y="546" width="624" height="194" rx="8" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="32" y="566" font-size="13" font-weight="800" fill="#0f172a">D</text>`,
    `<text x="48" y="566" font-size="11.5" font-weight="600" fill="#334155">Quantitative Structural Summary</text>`,
    `<text x="36" y="590" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Structure:</tspan> ${escapeXml(data.name)} (${data.atoms.count.toLocaleString()} atoms · ${data.residues.length} residues)</text>`,
    `<text x="36" y="610" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Chains:</tspan> ${escapeXml(chainSummary || '—')}</text>`,
    `<text x="36" y="630" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Ligands:</tspan> ${escapeXml(ligSummary.slice(0, 78))}</text>`,
    `<text x="36" y="650" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">MolProbity:</tspan> Rama favored ${favPct}% (${out} out) · Clashscore ${clashscore.toFixed(1)} (${clash.severeCount} sev) · Breaks ${clash.chainBreaks.length} · cis-nonPro ${clash.cisNonProCount}</text>`,
    ...(opts.footnote?.trim()
      ? wrapFootnote(opts.footnote, 84, 2).map((line, i) =>
          i === 0
            ? `<text x="36" y="676" font-size="10" fill="#0f766e"><tspan font-weight="700">Note:</tspan> ${escapeXml(line)}</text>`
            : `<text x="36" y="692" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
        )
      : consSummaryLine
        ? wrapFootnote(consSummaryLine, 84, 2).map((line, i) =>
            i === 0
              ? `<text x="36" y="676" font-size="10" fill="#8c1d40"><tspan font-weight="700">ConSurf:</tspan> ${escapeXml(line)}</text>`
              : `<text x="36" y="692" font-size="10" fill="#8c1d40">${escapeXml(line)}</text>`,
          )
      : locResSummaryLine
        ? wrapFootnote(locResSummaryLine, 84, 2).map((line, i) =>
            i === 0
              ? `<text x="36" y="676" font-size="10" fill="#1d4ed8"><tspan font-weight="700">Local Res:</tspan> ${escapeXml(line)}</text>`
              : `<text x="36" y="692" font-size="10" fill="#1d4ed8">${escapeXml(line)}</text>`,
          )
      : netSummaryLine
        ? wrapFootnote(netSummaryLine, 84, 2).map((line, i) =>
            i === 0
              ? `<text x="36" y="676" font-size="10" fill="#0f766e"><tspan font-weight="700">Stabilizing Net:</tspan> ${escapeXml(line)}</text>`
              : `<text x="36" y="692" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
          )
        : rmsdSummaryLine
          ? wrapFootnote(rmsdSummaryLine, 84, 2).map((line, i) =>
              i === 0
                ? `<text x="36" y="676" font-size="10" fill="#0f766e"><tspan font-weight="700">${rmsdMode === 'rmsf' ? 'Cα RMSF:' : 'ΔCα Shift:'}</tspan> ${escapeXml(line)}</text>`
                : `<text x="36" y="692" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
            )
          : mapFitSummaryLine
            ? wrapFootnote(mapFitSummaryLine, 84, 2).map((line, i) =>
                i === 0
                  ? `<text x="36" y="676" font-size="10" fill="#0f766e"><tspan font-weight="700">Cryo-EM Fit:</tspan> ${escapeXml(line)}</text>`
                  : `<text x="36" y="692" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
              )
            : paeSummaryLine
              ? wrapFootnote(paeSummaryLine, 84, 2).map((line, i) =>
                  i === 0
                    ? `<text x="36" y="676" font-size="10" fill="#0f766e"><tspan font-weight="700">PAE:</tspan> ${escapeXml(line)}</text>`
                    : `<text x="36" y="692" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
                )
              : [`<text x="36" y="682" font-size="10" fill="#64748b">Generated by MolVision v5 Multi-Panel Figure Composer (vector SVG, print-ready)</text>`]),
    `<text x="36" y="724" font-size="9.5" fill="#94a3b8">Scale-independent SVG · Ready for Adobe Illustrator / Inkscape / Nature &amp; Cell layout</text>`,
    `</svg>`,
  ].join('')

  return {
    title,
    panels,
    ramaFavoredPercent: favPct,
    ramaOutlierCount: out,
    clashscore,
    clashCount: clash.clashes.length,
    severeClashCount: clash.severeCount,
    chainBreakCount: clash.chainBreaks.length,
    cisNonProCount: clash.cisNonProCount,
    ...(netTotal !== undefined ? { netTotal } : {}),
    ...(netDisulfide !== undefined ? { netDisulfide } : {}),
    ...(netSaltBridge !== undefined ? { netSaltBridge } : {}),
    ...(netPiStack !== undefined ? { netPiStack } : {}),
    ...(netInter !== undefined ? { netInter } : {}),
    ...(rmsdMode !== undefined ? { rmsdMode } : {}),
    ...(rmsdGlobal !== undefined ? { rmsdGlobal } : {}),
    ...(rmsdMean !== undefined ? { rmsdMean } : {}),
    ...(rmsdMax !== undefined ? { rmsdMax } : {}),
    ...(rmsdFlaggedCount !== undefined ? { rmsdFlaggedCount } : {}),
    ...(mapMeanRscc !== undefined ? { mapMeanRscc } : {}),
    ...(mapMeanSigma !== undefined ? { mapMeanSigma } : {}),
    ...(mapLowRsccCount !== undefined ? { mapLowRsccCount } : {}),
    ...(paeDomainCount !== undefined ? { paeDomainCount } : {}),
    ...(paeChainCount !== undefined ? { paeChainCount } : {}),
    ...(conservationMeanGrade !== undefined ? { conservationMeanGrade } : {}),
    ...(conservationConservedCount !== undefined ? { conservationConservedCount } : {}),
    ...(locResMeanA !== undefined ? { locResMeanA } : {}),
    ...(locResP5A !== undefined ? { locResP5A } : {}),
    ...(locResP95A !== undefined ? { locResP95A } : {}),
    svg,
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  }
}

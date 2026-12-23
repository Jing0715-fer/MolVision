// 纯 TypeScript 出版级多面板组合图（Figure 1）SVG 生成器（零外部依赖）：
// 将当前 3D 视口渲染（Panel A）、Cryo-EM 按链 RSCC 分布 / AlphaFold PAE 热图 / 2D 配体互作图 / Apo 口袋柱状图（Panel B）、
// 拉氏图 φ/ψ + MolProbity 碰撞/断链/cis-nonPro 质检（Panel C）与定量结构摘要卡片（Panel D）拼合为 1120×760 矢量 SVG。
import { computeRama } from './rama'
import { computeClashReport, type ClashReport } from './clash'
import { computeLigand2DPlot } from './ligand-2d'
import { detectProteinPockets } from './pockets'
import {
  computeChainInterfacePae, detectPaeDomains, extractPaeChains,
  PAE_DOMAIN_PALETTE, renderPaeHeatmapDataUrl, type PaeMatrix,
} from './pae'
import type { MapFitReport } from './map-store'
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
  mapMeanRscc?: number
  mapMeanSigma?: number
  mapLowRsccCount?: number
  paeDomainCount?: number
  paeChainCount?: number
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

  // ---------- Panel B: Cryo-EM 按链 RSCC / AlphaFold PAE 热图 / 2D LigPlot / Apo 口袋柱状图 ----------
  let panelBContent = ''
  let panelBTitle = '2D Ligand Interactions'
  let paeSummaryLine = ''
  let mapFitSummaryLine = ''
  let paeDomainCount: number | undefined
  let paeChainCount: number | undefined
  let mapMeanRscc: number | undefined
  let mapMeanSigma: number | undefined
  let mapLowRsccCount: number | undefined

  if (opts.mapFit) {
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
    ...(mapMeanRscc !== undefined ? { mapMeanRscc } : {}),
    ...(mapMeanSigma !== undefined ? { mapMeanSigma } : {}),
    ...(mapLowRsccCount !== undefined ? { mapLowRsccCount } : {}),
    ...(paeDomainCount !== undefined ? { paeDomainCount } : {}),
    ...(paeChainCount !== undefined ? { paeChainCount } : {}),
    svg,
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  }
}

// 纯 TypeScript 出版级多面板组合图（Figure 1）SVG 生成器（零外部依赖）：
// 将当前 3D 视口渲染（Panel A）、2D 配体互作图或 Apo 口袋柱状图（Panel B）、
// 拉氏图 φ/ψ 散点分布（Panel C）与定量结构摘要卡片（Panel D）拼合为 1120×760 矢量 SVG。
import { computeRama } from './rama'
import { computeLigand2DPlot } from './ligand-2d'
import { detectProteinPockets } from './pockets'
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
  /** 附加注释行（如突变结论、RMSD 对比结论等） */
  footnote?: string
}

export interface CompositeFigureResult {
  title: string
  panels: string[]
  ramaFavoredPercent: number
  ramaOutlierCount: number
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

  // ---------- Panel B: 2D LigPlot 或 Apo 口袋柱状图 ----------
  let panelBContent = ''
  let panelBTitle = '2D Ligand Interactions'
  if (opts.ligandIndices?.length && opts.targetIndices?.length) {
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
  panels.push(`C: Ramachandran Plot (${favPct}% favored, ${out} outliers)`)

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

    // Panel B: 2D LigPlot 或 Apo 口袋图（右上方 444×340）
    `<rect x="656" y="66" width="444" height="340" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="668" y="85" font-size="13" font-weight="800" fill="#0f172a">B</text>`,
    `<text x="684" y="85" font-size="11.5" font-weight="600" fill="#334155">${escapeXml(panelBTitle.slice(0, 48))}</text>`,
    panelBContent,

    // Panel C: Ramachandran φ/ψ 散点图（右下方 444×322）
    `<rect x="656" y="418" width="444" height="322" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="668" y="438" font-size="13" font-weight="800" fill="#0f172a">C</text>`,
    `<text x="684" y="438" font-size="11.5" font-weight="600" fill="#334155">Ramachandran Backbone Validation</text>`,
    `<rect x="${rx0}" y="${ry0}" width="${rw}" height="${rh}" fill="#f8fafc" stroke="#94a3b8" stroke-width="1"/>`,
    `<line x1="${rx0 + rw / 2}" y1="${ry0}" x2="${rx0 + rw / 2}" y2="${ry0 + rh}" stroke="#cbd5e1" stroke-dasharray="3,3"/>`,
    `<line x1="${rx0}" y1="${ry0 + rh / 2}" x2="${rx0 + rw}" y2="${ry0 + rh / 2}" stroke="#cbd5e1" stroke-dasharray="3,3"/>`,
    ...dots,
    `<text x="${rx0 + rw / 2}" y="${ry0 + rh + 16}" text-anchor="middle" font-size="9.5" fill="#475569">φ (deg)  [-180° → +180°]</text>`,
    `<text x="${rx0 - 12}" y="${ry0 + rh / 2}" text-anchor="middle" font-size="9.5" fill="#475569" transform="rotate(-90 ${rx0 - 12} ${ry0 + rh / 2})">ψ (deg)</text>`,
    // Panel C 右侧统计图例
    `<g transform="translate(944, 488)">`,
    `<circle cx="6" cy="0" r="4" fill="#059669"/><text x="16" y="4" font-size="10.5" font-weight="600" fill="#0f172a">Favored</text>`,
    `<text x="16" y="19" font-size="11" fill="#059669">${favPct}% (${fav})</text>`,
    `<circle cx="6" cy="48" r="4" fill="#d97706"/><text x="16" y="52" font-size="10.5" font-weight="600" fill="#0f172a">Allowed</text>`,
    `<text x="16" y="67" font-size="11" fill="#d97706">${allowPct}% (${allow})</text>`,
    `<circle cx="6" cy="96" r="4" fill="#dc2626"/><text x="16" y="100" font-size="10.5" font-weight="600" fill="#0f172a">Outliers</text>`,
    `<text x="16" y="115" font-size="11" fill="#dc2626">${outPct}% (${out})</text>`,
    `<text x="0" y="152" font-size="9.5" fill="#64748b">Evaluated: ${rama.points.length} res</text>`,
    `</g>`,

    // Panel D: 左下方定量摘要卡（624×194）
    `<rect x="20" y="546" width="624" height="194" rx="8" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="32" y="566" font-size="13" font-weight="800" fill="#0f172a">D</text>`,
    `<text x="48" y="566" font-size="11.5" font-weight="600" fill="#334155">Quantitative Structural Summary</text>`,
    `<text x="36" y="592" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Structure:</tspan> ${escapeXml(data.name)} (${data.atoms.count.toLocaleString()} atoms · ${data.residues.length} residues)</text>`,
    `<text x="36" y="614" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Chains:</tspan> ${escapeXml(chainSummary || '—')}</text>`,
    `<text x="36" y="636" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Ligands:</tspan> ${escapeXml(ligSummary.slice(0, 78))}</text>`,
    `<text x="36" y="658" font-size="10.5" fill="#475569"><tspan font-weight="700" fill="#0f172a">Geometry:</tspan> Ramachandran favored ${favPct}% · allowed ${allowPct}% · outliers ${out}</text>`,
    ...(opts.footnote?.trim()
      ? wrapFootnote(opts.footnote, 84, 2).map((line, i) =>
          i === 0
            ? `<text x="36" y="684" font-size="10" fill="#0f766e"><tspan font-weight="700">Note:</tspan> ${escapeXml(line)}</text>`
            : `<text x="36" y="700" font-size="10" fill="#0f766e">${escapeXml(line)}</text>`,
        )
      : [`<text x="36" y="688" font-size="10" fill="#64748b">Generated by MolVision v3 Multi-Panel Figure Composer (vector SVG, print-ready)</text>`]),
    `<text x="36" y="724" font-size="9.5" fill="#94a3b8">Scale-independent SVG · Ready for Adobe Illustrator / Inkscape / Nature &amp; Cell layout</text>`,
    `</svg>`,
  ].join('')

  return {
    title,
    panels,
    ramaFavoredPercent: favPct,
    ramaOutlierCount: out,
    svg,
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  }
}

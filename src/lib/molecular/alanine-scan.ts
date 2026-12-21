// 纯 TypeScript 批量丙氨酸扫描（Alanine Scanning）与热点热图 SVG 引擎（零外部依赖）：
// 复用 mutation.ts 的点突变引擎，对指定口袋/界面/区段残基批量执行 X→ALA 扫描，
// 量化每个残基的失/得互作、ΔVolume、埋藏度与启发式贡献分，并生成出版级矢量热图 SVG。
import { simulatePointMutation, type MutationSimulationResult } from './mutation'
import type { StructureData } from './parser'

export type HotspotTier = 'critical_hotspot' | 'moderate_hotspot' | 'neutral'

export interface AlanineScanResidue {
  chain: string
  resSeq: number
  wtResName: string
  label: string
  burialState: MutationSimulationResult['burialState']
  deltaVolumeA3: number
  deltaCharge: number
  lostInteractionCount: number
  lostMetalCount: number
  lostSaltBridgeCount: number
  lostHBondCount: number
  gainedInteractionCount: number
  impactScore: number
  tier: HotspotTier
  verdict: MutationSimulationResult['verdict']
  keyLostSummary: string
}

export interface AlanineScanResult {
  structure: string
  title: string
  totalSelectedResidues: number
  scannedCount: number
  skippedAlaGlyCount: number
  truncatedCount: number
  criticalCount: number
  moderateCount: number
  neutralCount: number
  hotspots: AlanineScanResidue[]
  hotspotSelectExpr?: string
  svg: string
  dataUrl: string
}

const STANDARD_AA = new Set([
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS',
  'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO',
  'SER', 'THR', 'TRP', 'TYR', 'VAL',
])

const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P',
  SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 计算单残基 X→ALA 启发式热点贡献分（0–10 分） */
function scoreAlanineImpact(m: MutationSimulationResult): {
  score: number
  lostMetal: number
  lostSalt: number
  lostHBond: number
  tier: HotspotTier
} {
  let lostMetal = 0
  let lostSalt = 0
  let lostHBond = 0
  for (const it of m.lostInteractions) {
    if (it.kind === 'metal') lostMetal++
    else if (it.kind === 'salt_bridge') lostSalt++
    else lostHBond++
  }

  let s = 0
  s += lostMetal * 3.0
  s += lostSalt * 2.2
  s += lostHBond * 1.4
  s -= m.gainedInteractions.length * 0.8

  if (m.burialState === 'buried' && m.deltaVolumeA3 <= -45) s += 2.0
  else if (m.burialState === 'buried' && m.deltaVolumeA3 <= -25) s += 1.0
  else if (m.burialState === 'partially_buried' && m.deltaVolumeA3 <= -45) s += 0.9

  if (Math.abs(m.deltaCharge) >= 1) s += 0.5
  if (m.verdict === 'destabilizing_hbond_or_cavity' && s < 2.2) s = 2.2

  const score = Number(Math.max(0, Math.min(10, s)).toFixed(1))
  const tier: HotspotTier = score >= 3.0
    ? 'critical_hotspot'
    : score >= 1.5
      ? 'moderate_hotspot'
      : 'neutral'
  return { score, lostMetal, lostSalt, lostHBond, tier }
}

/** 生成出版级丙氨酸扫描热点条形/热图 SVG */
function buildAlanineScanSvg(
  structureName: string,
  title: string,
  items: AlanineScanResidue[],
  stats: { scanned: number; skipped: number; critical: number; moderate: number },
): string {
  const shown = items.slice(0, 18)
  const W = 740
  const rowH = 26
  const topY = 92
  const H = Math.max(240, topY + shown.length * rowH + 56)
  const barX = 166
  const barMaxW = 290

  const rows = shown.map((r, idx) => {
    const y = topY + idx * rowH
    const bw = Math.max(4, Math.round((r.impactScore / 10) * barMaxW))
    const fill = r.tier === 'critical_hotspot'
      ? '#dc2626'
      : r.tier === 'moderate_hotspot'
        ? '#d97706'
        : '#64748b'
    const bg = idx % 2 === 0 ? '#f8fafc' : '#ffffff'
    const burialTag = r.burialState === 'buried' ? 'buried' : r.burialState === 'partially_buried' ? 'partial' : 'exposed'
    const volStr = `${r.deltaVolumeA3 > 0 ? '+' : ''}${r.deltaVolumeA3} Å³`
    const lostTag = r.lostInteractionCount > 0 ? `-${r.lostInteractionCount} int (${r.keyLostSummary})` : 'no polar loss'
    return [
      `<rect x="16" y="${y - 4}" width="${W - 32}" height="${rowH - 2}" rx="4" fill="${bg}"/>`,
      `<text x="26" y="${y + 12}" font-size="11" font-weight="700" fill="#0f172a">${escapeXml(r.label)}</text>`,
      `<text x="112" y="${y + 12}" font-size="9.5" fill="#64748b">${burialTag}</text>`,
      `<rect x="${barX}" y="${y + 1}" width="${barMaxW}" height="14" rx="3" fill="#e2e8f0"/>`,
      `<rect x="${barX}" y="${y + 1}" width="${bw}" height="14" rx="3" fill="${fill}" opacity="0.9"/>`,
      `<text x="${barX + barMaxW + 10}" y="${y + 12}" font-size="10.5" font-weight="700" fill="${fill}">${r.impactScore.toFixed(1)}</text>`,
      `<text x="${barX + barMaxW + 46}" y="${y + 12}" font-size="9.5" fill="#475569">${escapeXml(volStr)} · ${escapeXml(lostTag.slice(0, 32))}</text>`,
    ].join('')
  })

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="20" y="28" font-size="15" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
    `<text x="20" y="45" font-size="10.5" fill="#64748b">${escapeXml(structureName)} · Scanned ${stats.scanned} residues (skipped ${stats.skipped} ALA/GLY) · Critical ${stats.critical} · Moderate ${stats.moderate}</text>`,
    `<text x="${W - 20}" y="28" text-anchor="end" font-size="9.5" fill="#94a3b8">MolVision Alanine Scan</text>`,
    `<line x1="16" y1="54" x2="${W - 16}" y2="54" stroke="#e2e8f0" stroke-width="1"/>`,
    // 图例与表头
    `<g transform="translate(20, 72)">`,
    `<rect x="0" y="-8" width="10" height="10" rx="2" fill="#dc2626"/><text x="14" y="0" font-size="9.5" fill="#334155">Critical (≥3.0)</text>`,
    `<rect x="106" y="-8" width="10" height="10" rx="2" fill="#d97706"/><text x="120" y="0" font-size="9.5" fill="#334155">Moderate (1.5–2.9)</text>`,
    `<rect x="234" y="-8" width="10" height="10" rx="2" fill="#64748b"/><text x="248" y="0" font-size="9.5" fill="#334155">Neutral (&lt;1.5)</text>`,
    `<text x="${barX - 20}" y="0" font-size="9.5" font-weight="600" fill="#64748b">Impact Score (0–10)</text>`,
    `<text x="${barX + barMaxW + 26}" y="0" font-size="9.5" font-weight="600" fill="#64748b">ΔVol · Lost Interactions</text>`,
    `</g>`,
    ...(shown.length > 0
      ? rows
      : [`<text x="${W / 2}" y="${topY + 40}" text-anchor="middle" font-size="12" fill="#64748b">No scannable non-ALA/GLY protein residues found in selection.</text>`]),
    `<text x="20" y="${H - 16}" font-size="9" fill="#94a3b8">Heuristic score combines lost metal/salt-bridge/H-bond contacts, buried core cavity (ΔVolume), and charge loss · Scale-independent SVG</text>`,
    `</svg>`,
  ].join('')
}

/** 对给定残基索引集合执行批量 X→ALA 扫描并返回排序热点与 SVG 图 */
export function runAlanineScan(
  data: StructureData,
  residueIndices: number[],
  opts: { title?: string; maxResidues?: number } = {},
): AlanineScanResult | { error: string } {
  const uniqueRes = [...new Set(residueIndices)].filter(ri => ri >= 0 && ri < data.residues.length)
  if (!uniqueRes.length) {
    return { error: 'No residues matched the alanine scan selection.' }
  }

  const maxRes = Math.max(5, Math.min(60, opts.maxResidues ?? 40))
  const candidates: number[] = []
  let skippedAlaGlyCount = 0

  for (const ri of uniqueRes) {
    const r = data.residues[ri]
    if (!r.polymer) continue
    const rn = r.resName.toUpperCase()
    if (!STANDARD_AA.has(rn)) continue
    if (rn === 'ALA' || rn === 'GLY') {
      skippedAlaGlyCount++
      continue
    }
    candidates.push(ri)
  }

  if (!candidates.length) {
    return {
      error: `No scannable non-ALA/GLY protein residues found in selection (skipped ${skippedAlaGlyCount} ALA/GLY).`,
    }
  }

  const truncatedCount = Math.max(0, candidates.length - maxRes)
  const toScan = candidates.slice(0, maxRes)
  const results: AlanineScanResidue[] = []

  for (const ri of toScan) {
    const r = data.residues[ri]
    const sim = simulatePointMutation(data, { chain: r.chainId, resSeq: r.resSeq, toRes: 'ALA' })
    if ('error' in sim) continue
    const scored = scoreAlanineImpact(sim)
    const wt1 = AA3_TO_1[sim.wtResName] ?? sim.wtResName
    const keyLost = sim.lostInteractions
      .slice(0, 2)
      .map(i => `${i.kind === 'metal' ? 'Fe/M' : i.kind === 'salt_bridge' ? 'SB' : 'HB'}:${i.partnerResidue}`)
      .join(', ')

    results.push({
      chain: sim.chain,
      resSeq: sim.resSeq,
      wtResName: sim.wtResName,
      label: `${sim.chain}:${wt1}${sim.resSeq}A`,
      burialState: sim.burialState,
      deltaVolumeA3: sim.deltaVolumeA3,
      deltaCharge: sim.deltaCharge,
      lostInteractionCount: sim.lostInteractions.length,
      lostMetalCount: scored.lostMetal,
      lostSaltBridgeCount: scored.lostSalt,
      lostHBondCount: scored.lostHBond,
      gainedInteractionCount: sim.gainedInteractions.length,
      impactScore: scored.score,
      tier: scored.tier,
      verdict: sim.verdict,
      keyLostSummary: keyLost || '—',
    })
  }

  results.sort((a, b) => b.impactScore - a.impactScore || a.deltaVolumeA3 - b.deltaVolumeA3)

  const criticalCount = results.filter(r => r.tier === 'critical_hotspot').length
  const moderateCount = results.filter(r => r.tier === 'moderate_hotspot').length
  const neutralCount = results.length - criticalCount - moderateCount

  // 生成高亮热点选择表达式（优先 critical，若无则取 top 5 moderate/score>0）
  const hotPool = results.filter(r => r.tier === 'critical_hotspot')
  const picked = hotPool.length > 0 ? hotPool : results.filter(r => r.impactScore >= 1.0).slice(0, 5)
  let hotspotSelectExpr: string | undefined
  if (picked.length > 0) {
    const byChain = new Map<string, number[]>()
    for (const h of picked) {
      const arr = byChain.get(h.chain) ?? []
      arr.push(h.resSeq)
      byChain.set(h.chain, arr)
    }
    const clauses = [...byChain.entries()].map(
      ([ch, seqs]) => `(chain ${ch} and resi ${[...new Set(seqs)].sort((a, b) => a - b).join('+')})`,
    )
    hotspotSelectExpr = clauses.length === 1 ? clauses[0] : `(${clauses.join(' or ')})`
  }

  const title = opts.title?.trim() || `${data.name} — In-Silico Alanine Scanning Hotspots`
  const svg = buildAlanineScanSvg(data.name, title, results, {
    scanned: results.length,
    skipped: skippedAlaGlyCount,
    critical: criticalCount,
    moderate: moderateCount,
  })

  return {
    structure: data.name,
    title,
    totalSelectedResidues: uniqueRes.length,
    scannedCount: results.length,
    skippedAlaGlyCount,
    truncatedCount,
    criticalCount,
    moderateCount,
    neutralCount,
    hotspots: results,
    ...(hotspotSelectExpr ? { hotspotSelectExpr } : {}),
    svg,
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  }
}

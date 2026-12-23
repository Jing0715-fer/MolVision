// V5-B：纯 TypeScript 单点 19-AA 饱和突变扫描（Site-Saturation Mutagenesis）与矢量图引擎（零外部依赖）
// 复用 mutation.ts 的旋转异构体与互作引擎，一次性评估目标位点全部 19 种非野生型氨基酸替换，
// 输出按耐受性/扰动度排序的量化报告与出版级 19-AA 柱状图 SVG。
import { simulatePointMutation, type MutationSimulationResult } from './mutation'
import type { StructureData } from './parser'

const ALL_20_AA = [
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS',
  'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO',
  'SER', 'THR', 'TRP', 'TYR', 'VAL',
] as const

const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P',
  SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
}

export interface SaturationMutationItem {
  mutResName: string
  mut1: string
  mutationLabel: string
  verdict: MutationSimulationResult['verdict']
  disruptionScore: number
  clashCount: number
  severeClashCount: number
  worstOverlapAngstrom: number
  deltaVolumeA3: number
  deltaCharge: number
  deltaHydropathy: number
  lostInteractionCount: number
  gainedInteractionCount: number
  bestRotamerChi1Deg: number | null
}

export interface SiteSaturationResult {
  structure: string
  chain: string
  resSeq: number
  wtResName: string
  siteLabel: string
  burialState: MutationSimulationResult['burialState']
  wtInteractionCount: number
  toleratedCount: number
  mildCount: number
  destabilizingClashCount: number
  destabilizingHBondCavityCount: number
  bestTolerated: string[]
  mostDestabilizing: string[]
  mutations: SaturationMutationItem[]
  selectExpr: string
  focusCommand: string
  svg: string
  dataUrl: string
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 计算单点替换的综合结构扰动分（0 = 最耐受，10 = 最强烈失稳） */
function scoreDisruption(m: MutationSimulationResult): number {
  let s = 0
  s += m.severeClashCount * 2.8
  s += Math.max(0, m.clashCount - m.severeClashCount) * 0.7
  s += m.worstOverlapAngstrom * 2.0

  for (const it of m.lostInteractions) {
    if (it.kind === 'metal') s += 3.0
    else if (it.kind === 'salt_bridge') s += 2.2
    else s += 1.3
  }
  s -= m.gainedInteractions.length * 0.6

  if (m.burialState === 'buried' && m.deltaVolumeA3 <= -45) s += 1.8
  else if (m.burialState === 'buried' && m.deltaVolumeA3 <= -25) s += 0.9
  if (Math.abs(m.deltaCharge) >= 1) s += 0.6

  if (m.verdict === 'destabilizing_clash' && s < 4.5) s = 4.5
  else if (m.verdict === 'destabilizing_hbond_or_cavity' && s < 3.0) s = 3.0

  return Number(Math.max(0, Math.min(10, s)).toFixed(1))
}

function buildSaturationSvg(
  structureName: string,
  title: string,
  siteLabel: string,
  burialState: string,
  items: SaturationMutationItem[],
  stats: { tolerated: number; mild: number; clash: number; hbondCavity: number },
): string {
  const W = 740
  const rowH = 24
  const topY = 92
  const H = topY + items.length * rowH + 56
  const barX = 148
  const barMaxW = 296

  const rows = items.map((m, idx) => {
    const y = topY + idx * rowH
    const bw = Math.max(4, Math.round((m.disruptionScore / 10) * barMaxW))
    const fill = m.verdict === 'neutral_or_tolerated'
      ? '#16a34a'
      : m.verdict === 'mild_perturbation'
        ? '#d97706'
        : m.verdict === 'destabilizing_hbond_or_cavity'
          ? '#7c3aed'
          : '#dc2626'
    const tagBg = m.verdict === 'neutral_or_tolerated'
      ? '#dcfce7'
      : m.verdict === 'mild_perturbation'
        ? '#fef3c7'
        : m.verdict === 'destabilizing_hbond_or_cavity'
          ? '#ede9fe'
          : '#fee2e2'
    const tagText = m.verdict === 'neutral_or_tolerated'
      ? 'Tolerated'
      : m.verdict === 'mild_perturbation'
        ? 'Mild'
        : m.verdict === 'destabilizing_hbond_or_cavity'
          ? 'H-bond/Cavity'
          : 'Clash'

    const volStr = m.deltaVolumeA3 >= 0 ? `+${m.deltaVolumeA3}` : `${m.deltaVolumeA3}`
    const chgStr = m.deltaCharge > 0 ? `+${m.deltaCharge}` : `${m.deltaCharge}`
    const detail = `clash:${m.clashCount}(${m.severeClashCount}!) · ΔV:${volStr} · ΔQ:${chgStr} · −${m.lostInteractionCount}/+${m.gainedInteractionCount} int`

    return `
    <g>
      <text x="20" y="${y + 16}" font-size="11.5" font-weight="600" fill="#1e293b">${escapeXml(m.mutResName)} (${escapeXml(m.mut1)})</text>
      <rect x="${barX}" y="${y + 5}" width="${barMaxW}" height="13" rx="3" fill="#f1f5f9" />
      <rect x="${barX}" y="${y + 5}" width="${bw}" height="13" rx="3" fill="${fill}" />
      <text x="${barX + barMaxW + 8}" y="${y + 16}" font-size="11" font-weight="700" fill="${fill}">${m.disruptionScore.toFixed(1)}</text>
      <rect x="${barX + barMaxW + 38}" y="${y + 4}" width="84" height="15" rx="7" fill="${tagBg}" />
      <text x="${barX + barMaxW + 80}" y="${y + 15}" text-anchor="middle" font-size="9.5" font-weight="600" fill="${fill}">${tagText}</text>
      <text x="${barX + barMaxW + 130}" y="${y + 15.5}" font-size="9.5" fill="#475569">${escapeXml(detail)}</text>
    </g>`
  }).join('')

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif">
  <title>MolVision Saturation Scan — ${escapeXml(siteLabel)}</title>
  <rect width="${W}" height="${H}" fill="#ffffff" rx="10" />
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="#e2e8f0" rx="10" />
  <text x="20" y="30" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>
  <text x="20" y="49" font-size="11.5" fill="#475569">${escapeXml(structureName)} · Site ${escapeXml(siteLabel)} (${escapeXml(burialState)}) · 19 substitutions sorted from most tolerated to most destabilizing</text>
  <g transform="translate(20, 62)" font-size="10.5" font-weight="600">
    <rect x="0" y="0" width="10" height="10" rx="2" fill="#16a34a" /><text x="15" y="9" fill="#166534">Tolerated (${stats.tolerated})</text>
    <rect x="115" y="0" width="10" height="10" rx="2" fill="#d97706" /><text x="130" y="9" fill="#92400e">Mild (${stats.mild})</text>
    <rect x="205" y="0" width="10" height="10" rx="2" fill="#7c3aed" /><text x="220" y="9" fill="#5b21b6">H-bond/Cavity (${stats.hbondCavity})</text>
    <rect x="355" y="0" width="10" height="10" rx="2" fill="#dc2626" /><text x="370" y="9" fill="#991b1b">Steric Clash (${stats.clash})</text>
  </g>
  <line x1="20" y1="84" x2="${W - 20}" y2="84" stroke="#e2e8f0" />
  ${rows}
  <text x="20" y="${H - 18}" font-size="9.5" fill="#64748b">Disruption score (0–10): combines best-rotamer severe/mild vdW clashes, lost metal/salt-bridge/H-bond contacts, buried cavity &amp; ΔCharge. Lower = better tolerated.</text>
</svg>`
}

/** 对目标残基执行完整 19-AA 饱和突变扫描 */
export function runSiteSaturationScan(
  data: StructureData,
  opts: { chain?: string; resSeq: number; title?: string },
): SiteSaturationResult | { error: string } {
  const targetChain = opts.chain?.trim().toUpperCase()
  const res = data.residues.find(r =>
    r.polymer && r.resSeq === opts.resSeq && (!targetChain || r.chainId.toUpperCase() === targetChain),
  )
  if (!res) {
    return { error: `Residue ${targetChain ? `${targetChain}:` : ''}${opts.resSeq} not found in ${data.name}.` }
  }
  const wtRes = res.resName.trim().toUpperCase()
  const wt1 = AA3_TO_1[wtRes] ?? wtRes

  const items: SaturationMutationItem[] = []
  let burialState: MutationSimulationResult['burialState'] = 'partially_buried'
  let wtInteractionCount = 0
  let selectExpr = `(chain ${res.chainId} and resi ${res.resSeq})`
  let focusCommand = `zoom byres(within 6 of ${selectExpr})`

  for (const aa of ALL_20_AA) {
    if (aa === wtRes) continue
    const sim = simulatePointMutation(data, { chain: res.chainId, resSeq: res.resSeq, toRes: aa })
    if ('error' in sim) continue
    burialState = sim.burialState
    wtInteractionCount = sim.wtInteractions.length
    selectExpr = sim.selectExpr
    focusCommand = sim.focusCommand
    items.push({
      mutResName: aa,
      mut1: AA3_TO_1[aa] ?? aa,
      mutationLabel: sim.mutationLabel,
      verdict: sim.verdict,
      disruptionScore: scoreDisruption(sim),
      clashCount: sim.clashCount,
      severeClashCount: sim.severeClashCount,
      worstOverlapAngstrom: sim.worstOverlapAngstrom,
      deltaVolumeA3: sim.deltaVolumeA3,
      deltaCharge: sim.deltaCharge,
      deltaHydropathy: sim.deltaHydropathy,
      lostInteractionCount: sim.lostInteractions.length,
      gainedInteractionCount: sim.gainedInteractions.length,
      bestRotamerChi1Deg: sim.bestRotamerChi1Deg,
    })
  }

  if (items.length === 0) {
    return { error: `Failed to run saturation mutagenesis at ${res.chainId}:${wtRes}${res.resSeq} (missing backbone N/CA/C atoms).` }
  }

  // 从最耐受（低扰动分）到最失稳（高扰动分）排序
  items.sort((a, b) => a.disruptionScore - b.disruptionScore || a.clashCount - b.clashCount || a.mutResName.localeCompare(b.mutResName))

  const toleratedCount = items.filter(m => m.verdict === 'neutral_or_tolerated').length
  const mildCount = items.filter(m => m.verdict === 'mild_perturbation').length
  const destabilizingClashCount = items.filter(m => m.verdict === 'destabilizing_clash').length
  const destabilizingHBondCavityCount = items.filter(m => m.verdict === 'destabilizing_hbond_or_cavity').length

  const siteLabel = `${res.chainId}:${wt1}${res.resSeq}`
  const title = opts.title?.trim() || `${data.name} ${siteLabel} — 19-AA Site-Saturation Mutagenesis`
  const svg = buildSaturationSvg(data.name, title, siteLabel, burialState, items, {
    tolerated: toleratedCount,
    mild: mildCount,
    clash: destabilizingClashCount,
    hbondCavity: destabilizingHBondCavityCount,
  })
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

  return {
    structure: data.name,
    chain: res.chainId,
    resSeq: res.resSeq,
    wtResName: wtRes,
    siteLabel,
    burialState,
    wtInteractionCount,
    toleratedCount,
    mildCount,
    destabilizingClashCount,
    destabilizingHBondCavityCount,
    bestTolerated: items.slice(0, 5).map(m => `${m.mutationLabel} (${m.disruptionScore})`),
    mostDestabilizing: items.slice(-5).reverse().map(m => `${m.mutationLabel} (${m.disruptionScore})`),
    mutations: items,
    selectExpr,
    focusCommand,
    svg,
    dataUrl,
  }
}

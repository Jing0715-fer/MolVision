// MolVision v6.5-A 3DVA / 构象系综时间序列分析引擎（零外部依赖、纯 TypeScript）
// 支持多模型 PDB/mmCIF（Cryo-EM 3DVA / NMR / MD）与 morph/multimorph 插值轨迹：
// 逐帧 Cα RMSD、回转半径 Rg、自动高动度门控残基对探测、自定义残基距离监控、跨链界面接触数、关键帧摘要及 SVG/CSV 导出。
import { create } from 'zustand'
import type { StructureData } from './parser'
import { dataRegistry, engineRef, useMolStore } from './store'
import { useEnsembleStore } from './ensemble-store'
import { useAnnotationStore } from './annotations'

export interface ResidueRefSpec {
  chainId: string
  resSeq: number
  atomName?: string
}

export interface DistanceMonitorSeries {
  id: string
  label: string
  labelA: string
  labelB: string
  atomA: number
  atomB: number
  auto: boolean
  values: number[]
  min: number
  max: number
  minFrame: number
  maxFrame: number
  amplitude: number
  start: number
  end: number
  deltaEndStart: number
}

export interface MobileResidueItem {
  label: string
  chainId: string
  resSeq: number
  resName: string
  atomIndex: number
  rmsf: number
}

export type KeyframeKind = 'start' | 'peak-rmsd' | 'max-opening' | 'min-contacts' | 'end'

export interface TrajectoryKeyframe {
  id: string
  kind: KeyframeKind
  frame: number
  labelZh: string
  labelEn: string
  summary: string
  anchorAtomIndex: number
  anchorLabel: string
  anchorPos: [number, number, number]
}

export interface TrajectoryAnalysisReport {
  structureId: string
  structureName: string
  ensembleKind: 'nmr' | 'morph' | 'multimorph'
  frameCount: number
  refFrame: number
  caCount: number
  chainCount: number
  rmsdSeries: number[]
  maxRmsd: number
  maxRmsdFrame: number
  rgSeries: number[]
  rgMin: number
  rgMax: number
  rgDelta: number
  contactThresholdA: number
  contactSeries: number[]
  hasInterChainContacts: boolean
  contactsMin: number
  contactsMax: number
  contactsMinFrame: number
  topMobileResidues: MobileResidueItem[]
  autoMonitors: DistanceMonitorSeries[]
  customMonitors: DistanceMonitorSeries[]
  keyframes: TrajectoryKeyframe[]
  computedMs: number
}

export type TrajectoryChartMode = 'rmsd' | 'distance' | 'contacts'

/** 解析残基选择器，支持 "A:142"、"A142"、"A:142@CA"、"142" */
export function parseResidueSpec(raw: string): ResidueRefSpec | null {
  const s = raw.trim()
  if (!s) return null
  const [resPart, atomPart] = s.split('@')
  const atomName = atomPart?.trim().toUpperCase() || undefined

  const colon = resPart.match(/^([A-Za-z0-9_-]+)\s*[:.]\s*(-?\d+)$/)
  if (colon) {
    return { chainId: colon[1].toUpperCase(), resSeq: Number(colon[2]), atomName }
  }
  const compact = resPart.match(/^([A-Za-z])\s*(-?\d+)$/)
  if (compact) {
    return { chainId: compact[1].toUpperCase(), resSeq: Number(compact[2]), atomName }
  }
  const numOnly = resPart.match(/^(-?\d+)$/)
  if (numOnly) {
    return { chainId: '', resSeq: Number(numOnly[1]), atomName }
  }
  return null
}

/** 将 ResidueRefSpec 解析为结构内的代表原子索引（优先指定原子名 → CA → C4'/P → 首个非氢原子） */
export function resolveResidueAnchorAtom(
  data: StructureData,
  spec: ResidueRefSpec,
): { atomIndex: number; label: string } | null {
  const wantChain = spec.chainId.trim().toUpperCase()
  const match = data.residues.find((r) => {
    if (r.water) return false
    if (r.resSeq !== spec.resSeq) return false
    if (!wantChain) return true
    return r.chainId.trim().toUpperCase() === wantChain
  })
  if (!match) return null

  const { names, elements } = data.atoms
  let chosen = -1
  if (spec.atomName) {
    for (let i = match.start; i < match.end; i++) {
      if (names[i].trim().toUpperCase() === spec.atomName) {
        chosen = i
        break
      }
    }
  }
  if (chosen < 0) {
    for (let i = match.start; i < match.end; i++) {
      const nm = names[i].trim().toUpperCase()
      if (nm === 'CA') {
        chosen = i
        break
      }
    }
  }
  if (chosen < 0) {
    for (let i = match.start; i < match.end; i++) {
      const nm = names[i].trim().toUpperCase()
      if (nm === "C4'" || nm === 'P') {
        chosen = i
        break
      }
    }
  }
  if (chosen < 0) {
    for (let i = match.start; i < match.end; i++) {
      if (elements[i] !== 'H') {
        chosen = i
        break
      }
    }
  }
  if (chosen < 0) chosen = match.start
  const ch = match.chainId.trim() || '?'
  const label = `${ch}:${match.resName}${match.resSeq}`
  return { atomIndex: chosen, label }
}

function atomDist(pos: Float32Array, a: number, b: number): number {
  const oa = a * 3
  const ob = b * 3
  const dx = pos[oa] - pos[ob]
  const dy = pos[oa + 1] - pos[ob + 1]
  const dz = pos[oa + 2] - pos[ob + 2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function buildDistanceMonitor(
  frames: Float32Array[],
  id: string,
  atomA: number,
  atomB: number,
  labelA: string,
  labelB: string,
  auto: boolean,
): DistanceMonitorSeries {
  const values: number[] = new Array(frames.length)
  let min = Infinity
  let max = -Infinity
  let minFrame = 0
  let maxFrame = 0
  for (let f = 0; f < frames.length; f++) {
    const d = atomDist(frames[f], atomA, atomB)
    values[f] = Math.round(d * 100) / 100
    if (d < min) {
      min = d
      minFrame = f
    }
    if (d > max) {
      max = d
      maxFrame = f
    }
  }
  const start = values[0] ?? 0
  const end = values[values.length - 1] ?? 0
  return {
    id,
    label: `${labelA} – ${labelB}`,
    labelA,
    labelB,
    atomA,
    atomB,
    auto,
    values,
    min: Math.round(min * 100) / 100,
    max: Math.round(max * 100) / 100,
    minFrame,
    maxFrame,
    amplitude: Math.round((max - min) * 100) / 100,
    start,
    end,
    deltaEndStart: Math.round((end - start) * 100) / 100,
  }
}

/** 采集骨架代表原子（优先聚合物 Cα；不足 3 个则回退非水重原子） */
function collectBackboneAtoms(data: StructureData): {
  indices: number[]
  chainIds: string[]
  resSeqs: number[]
  resNames: string[]
} {
  const indices: number[] = []
  const chainIds: string[] = []
  const resSeqs: number[] = []
  const resNames: number[] = []

  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer || r.water) continue
    let pick = -1
    for (let i = r.start; i < r.end; i++) {
      const nm = data.atoms.names[i].trim().toUpperCase()
      if (nm === 'CA' || nm === "C4'" || nm === 'P') {
        pick = i
        if (nm === 'CA') break
      }
    }
    if (pick >= 0) {
      indices.push(pick)
      chainIds.push(r.chainId.trim() || '?')
      resSeqs.push(r.resSeq)
      resNames.push(r.resName)
    }
  }

  if (indices.length >= 3) {
    return { indices, chainIds, resSeqs, resNames }
  }

  // 兜底：无标准蛋白/核酸骨架时使用非水重原子
  indices.length = 0
  chainIds.length = 0
  resSeqs.length = 0
  resNames.length = 0
  for (let i = 0; i < data.atoms.count; i++) {
    const ri = data.atomResidue[i]
    const r = data.residues[ri]
    if (r?.water || data.atoms.elements[i] === 'H') continue
    indices.push(i)
    chainIds.push((data.atoms.chainIds[i] || '?').trim() || '?')
    resSeqs.push(data.atoms.resSeqs[i])
    resNames.push(data.atoms.resNames[i])
  }
  return { indices, chainIds, resSeqs, resNames }
}

/** 计算结构 ensemble 轨迹的确定性时间序列分析报告 */
export function computeTrajectoryAnalysis(
  data: StructureData,
  options?: {
    refFrame?: number
    contactThresholdA?: number
    customPairs?: Array<{ a: string; b: string }>
  },
): TrajectoryAnalysisReport | null {
  const frames = data.ensemble?.frames
  if (!frames || frames.length < 2) return null

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const frameCount = frames.length
  const refFrame = Math.max(0, Math.min(options?.refFrame ?? 0, frameCount - 1))
  const contactThresholdA = Math.max(2.5, Math.min(options?.contactThresholdA ?? 8.0, 15.0))

  const bb = collectBackboneAtoms(data)
  const n = bb.indices.length
  if (n === 0) return null

  const refPos = frames[refFrame]
  const rmsdSeries: number[] = new Array(frameCount)
  const rgSeries: number[] = new Array(frameCount)
  let maxRmsd = -1
  let maxRmsdFrame = 0
  let rgMin = Infinity
  let rgMax = -Infinity

  // 均值坐标（用于每残基 RMSF）
  const meanX = new Float64Array(n)
  const meanY = new Float64Array(n)
  const meanZ = new Float64Array(n)

  for (let f = 0; f < frameCount; f++) {
    const pos = frames[f]
    let sumSq = 0
    let cx = 0
    let cy = 0
    let cz = 0
    for (let k = 0; k < n; k++) {
      const o = bb.indices[k] * 3
      const x = pos[o]
      const y = pos[o + 1]
      const z = pos[o + 2]
      const dx = x - refPos[o]
      const dy = y - refPos[o + 1]
      const dz = z - refPos[o + 2]
      sumSq += dx * dx + dy * dy + dz * dz
      cx += x
      cy += y
      cz += z
      meanX[k] += x
      meanY[k] += y
      meanZ[k] += z
    }
    const rmsd = Math.sqrt(sumSq / n)
    rmsdSeries[f] = Math.round(rmsd * 100) / 100
    if (rmsd > maxRmsd) {
      maxRmsd = rmsd
      maxRmsdFrame = f
    }

    cx /= n
    cy /= n
    cz /= n
    let rgSq = 0
    for (let k = 0; k < n; k++) {
      const o = bb.indices[k] * 3
      const dx = pos[o] - cx
      const dy = pos[o + 1] - cy
      const dz = pos[o + 2] - cz
      rgSq += dx * dx + dy * dy + dz * dz
    }
    const rg = Math.sqrt(rgSq / n)
    const rgRounded = Math.round(rg * 100) / 100
    rgSeries[f] = rgRounded
    if (rgRounded < rgMin) rgMin = rgRounded
    if (rgRounded > rgMax) rgMax = rgRounded
  }

  // 计算每残基 RMSF
  const rmsfList: Array<MobileResidueItem & { bbIdx: number }> = new Array(n)
  for (let k = 0; k < n; k++) {
    const mx = meanX[k] / frameCount
    const my = meanY[k] / frameCount
    const mz = meanZ[k] / frameCount
    let acc = 0
    const o = bb.indices[k] * 3
    for (let f = 0; f < frameCount; f++) {
      const pos = frames[f]
      const dx = pos[o] - mx
      const dy = pos[o + 1] - my
      const dz = pos[o + 2] - mz
      acc += dx * dx + dy * dy + dz * dz
    }
    const rmsf = Math.round(Math.sqrt(acc / frameCount) * 100) / 100
    rmsfList[k] = {
      bbIdx: k,
      label: `${bb.chainIds[k]}:${bb.resNames[k]}${bb.resSeqs[k]}`,
      chainId: bb.chainIds[k],
      resSeq: bb.resSeqs[k],
      resName: bb.resNames[k],
      atomIndex: bb.indices[k],
      rmsf,
    }
  }

  const sortedMobile = rmsfList.slice().sort((a, b) => b.rmsf - a.rmsf)
  const topMobileResidues: MobileResidueItem[] = sortedMobile.slice(0, 8).map(({ bbIdx: _b, ...rest }) => rest)

  // 自动门控残基对探测：在高动度候选中挑选振幅 Δd 最大的 Top-3 非冗余残基对
  const autoMonitors: DistanceMonitorSeries[] = []
  const candidates = sortedMobile.slice(0, Math.min(28, n))
  interface PairCand {
    a: MobileResidueItem
    b: MobileResidueItem
    amp: number
  }
  const pairCands: PairCand[] = []
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const ca = candidates[i]
      const cb = candidates[j]
      if (ca.chainId === cb.chainId && Math.abs(ca.resSeq - cb.resSeq) < 4) continue
      let lo = Infinity
      let hi = -Infinity
      for (let f = 0; f < frameCount; f++) {
        const d = atomDist(frames[f], ca.atomIndex, cb.atomIndex)
        if (d < lo) lo = d
        if (d > hi) hi = d
      }
      const amp = hi - lo
      if (amp >= 0.25) {
        pairCands.push({ a: ca, b: cb, amp })
      }
    }
  }
  pairCands.sort((x, y) => y.amp - x.amp)

  const usedResidueKeys = new Set<string>()
  for (const pc of pairCands) {
    if (autoMonitors.length >= 3) break
    const ka = `${pc.a.chainId}:${pc.a.resSeq}`
    const kb = `${pc.b.chainId}:${pc.b.resSeq}`
    // 尽量避免两个自动监控对重复使用同一核心残基
    if (usedResidueKeys.has(ka) && usedResidueKeys.has(kb)) continue
    usedResidueKeys.add(ka)
    usedResidueKeys.add(kb)
    autoMonitors.push(
      buildDistanceMonitor(
        frames,
        `auto_${autoMonitors.length + 1}`,
        pc.a.atomIndex,
        pc.b.atomIndex,
        pc.a.label,
        pc.b.label,
        true,
      ),
    )
  }

  // 自定义距离监控
  const customMonitors: DistanceMonitorSeries[] = []
  for (let idx = 0; idx < (options?.customPairs?.length ?? 0); idx++) {
    const pair = options!.customPairs![idx]
    const specA = parseResidueSpec(pair.a)
    const specB = parseResidueSpec(pair.b)
    if (!specA || !specB) continue
    const resA = resolveResidueAnchorAtom(data, specA)
    const resB = resolveResidueAnchorAtom(data, specB)
    if (!resA || !resB || resA.atomIndex === resB.atomIndex) continue
    customMonitors.push(
      buildDistanceMonitor(
        frames,
        `custom_${idx + 1}`,
        resA.atomIndex,
        resB.atomIndex,
        resA.label,
        resB.label,
        false,
      ),
    )
  }

  // 跨链界面接触数时间序列（多链时启用；大体系步长抽样保证 < 15ms）
  const uniqueChains = new Set(bb.chainIds)
  const chainCount = uniqueChains.size
  const contactSeries: number[] = new Array(frameCount).fill(0)
  let contactsMin = 0
  let contactsMax = 0
  let contactsMinFrame = 0
  let hasInterChainContacts = false

  if (chainCount >= 2) {
    const stride = n > 1000 ? Math.ceil(n / 1000) : 1
    const sampled: number[] = []
    for (let k = 0; k < n; k += stride) sampled.push(k)
    const cutSq = contactThresholdA * contactThresholdA
    contactsMin = Infinity
    contactsMax = -Infinity

    for (let f = 0; f < frameCount; f++) {
      const pos = frames[f]
      let cnt = 0
      for (let i = 0; i < sampled.length; i++) {
        const ki = sampled[i]
        const ci = bb.chainIds[ki]
        const oi = bb.indices[ki] * 3
        const xi = pos[oi]
        const yi = pos[oi + 1]
        const zi = pos[oi + 2]
        for (let j = i + 1; j < sampled.length; j++) {
          const kj = sampled[j]
          if (bb.chainIds[kj] === ci) continue
          const oj = bb.indices[kj] * 3
          const dx = xi - pos[oj]
          const dy = yi - pos[oj + 1]
          const dz = zi - pos[oj + 2]
          if (dx * dx + dy * dy + dz * dz <= cutSq) cnt++
        }
      }
      contactSeries[f] = cnt
      if (cnt < contactsMin) {
        contactsMin = cnt
        contactsMinFrame = f
      }
      if (cnt > contactsMax) contactsMax = cnt
    }
    hasInterChainContacts = contactsMax > 0
    if (!Number.isFinite(contactsMin)) contactsMin = 0
    if (!Number.isFinite(contactsMax)) contactsMax = 0
  }

  // 自动关键帧提取（去重）
  const primaryMonitor = customMonitors[0] ?? autoMonitors[0] ?? null
  const primaryAnchorAtom = primaryMonitor?.atomA ?? topMobileResidues[0]?.atomIndex ?? bb.indices[0]
  const primaryAnchorLabel = primaryMonitor?.labelA ?? topMobileResidues[0]?.label ?? `${bb.chainIds[0]}:${bb.resNames[0]}${bb.resSeqs[0]}`

  const anchorPosAt = (f: number, atomIdx: number): [number, number, number] => {
    const pos = frames[f]
    const o = atomIdx * 3
    return [pos[o], pos[o + 1], pos[o + 2]]
  }

  const keyframes: TrajectoryKeyframe[] = []
  const seenFrames = new Set<number>()
  const pushKf = (
    kind: KeyframeKind,
    frame: number,
    labelZh: string,
    labelEn: string,
    summary: string,
    atomIdx = primaryAnchorAtom,
    anchorLbl = primaryAnchorLabel,
  ) => {
    if (seenFrames.has(frame)) return
    seenFrames.add(frame)
    keyframes.push({
      id: `kf_${kind}_${frame}`,
      kind,
      frame,
      labelZh,
      labelEn,
      summary,
      anchorAtomIndex: atomIdx,
      anchorLabel: anchorLbl,
      anchorPos: anchorPosAt(frame, atomIdx),
    })
  }

  pushKf('start', 0, '起始态', 'Start', `Frame 1 · RMSD ${rmsdSeries[0].toFixed(2)} Å · Rg ${rgSeries[0].toFixed(2)} Å`)
  if (maxRmsdFrame !== 0 && maxRmsdFrame !== frameCount - 1) {
    pushKf(
      'peak-rmsd',
      maxRmsdFrame,
      '最大位移态',
      'Peak RMSD',
      `Frame ${maxRmsdFrame + 1} · RMSD ${maxRmsd.toFixed(2)} Å`,
      topMobileResidues[0]?.atomIndex ?? primaryAnchorAtom,
      topMobileResidues[0]?.label ?? primaryAnchorLabel,
    )
  }
  if (primaryMonitor && primaryMonitor.amplitude >= 0.25) {
    pushKf(
      'max-opening',
      primaryMonitor.maxFrame,
      '门控最大张开',
      'Peak Opening',
      `Frame ${primaryMonitor.maxFrame + 1} · ${primaryMonitor.label} = ${primaryMonitor.max.toFixed(2)} Å`,
      primaryMonitor.atomA,
      primaryMonitor.labelA,
    )
  }
  if (hasInterChainContacts && contactsMax > contactsMin) {
    pushKf(
      'min-contacts',
      contactsMinFrame,
      '界面最松弛',
      'Min Contacts',
      `Frame ${contactsMinFrame + 1} · ${contactsMin} inter-chain contacts`,
    )
  }
  pushKf(
    'end',
    frameCount - 1,
    '终止态',
    'End',
    `Frame ${frameCount} · RMSD ${rmsdSeries[frameCount - 1].toFixed(2)} Å · Rg ${rgSeries[frameCount - 1].toFixed(2)} Å`,
  )
  keyframes.sort((a, b) => a.frame - b.frame)

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now()

  return {
    structureId: data.id,
    structureName: data.name,
    ensembleKind: data.ensembleKind ?? 'nmr',
    frameCount,
    refFrame,
    caCount: n,
    chainCount,
    rmsdSeries,
    maxRmsd: Math.round(maxRmsd * 100) / 100,
    maxRmsdFrame,
    rgSeries,
    rgMin,
    rgMax,
    rgDelta: Math.round((rgMax - rgMin) * 100) / 100,
    contactThresholdA,
    contactSeries,
    hasInterChainContacts,
    contactsMin,
    contactsMax,
    contactsMinFrame,
    topMobileResidues,
    autoMonitors,
    customMonitors,
    keyframes,
    computedMs: Math.max(1, Math.round(t1 - t0)),
  }
}

/** 导出逐帧 CSV 表格 */
export function buildTrajectoryCsv(report: TrajectoryAnalysisReport): string {
  const allMonitors = [...report.customMonitors, ...report.autoMonitors]
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  const headers = [
    'frame',
    'rmsd_A',
    'rg_A',
    ...(report.hasInterChainContacts ? [`inter_chain_contacts_${report.contactThresholdA}A`] : []),
    ...allMonitors.map((m) => esc(`${m.label} (A)`)),
  ]
  const rows: string[] = [headers.join(',')]
  for (let f = 0; f < report.frameCount; f++) {
    const cols: string[] = [
      String(f + 1),
      report.rmsdSeries[f].toFixed(2),
      report.rgSeries[f].toFixed(2),
      ...(report.hasInterChainContacts ? [String(report.contactSeries[f])] : []),
      ...allMonitors.map((m) => m.values[f].toFixed(2)),
    ]
    rows.push(cols.join(','))
  }
  return rows.join('\n')
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 导出独立出版级矢量 SVG 时间序列曲线图 */
export function buildTrajectorySvg(
  report: TrajectoryAnalysisReport,
  options?: {
    mode?: TrajectoryChartMode
    theme?: 'light' | 'dark'
    width?: number
    height?: number
    activeFrame?: number
  },
): string {
  const mode = options?.mode ?? 'rmsd'
  const dark = options?.theme === 'dark'
  const W = options?.width ?? 640
  const H = options?.height ?? 300
  const padL = 54
  const padR = 24
  const padT = 40
  const padB = 42
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const bg = dark ? '#0f172a' : '#ffffff'
  const fg = dark ? '#e2e8f0' : '#0f172a'
  const muted = dark ? '#94a3b8' : '#64748b'
  const grid = dark ? '#1e293b' : '#e2e8f0'

  const xOf = (f: number) =>
    report.frameCount <= 1 ? padL : padL + (f / (report.frameCount - 1)) * plotW

  interface CurveDef {
    name: string
    color: string
    values: number[]
    dashed?: boolean
  }

  let title = `${report.structureName} — Cα RMSD & Rg (${report.frameCount} frames)`
  let yUnit = 'Å'
  const curves: CurveDef[] = []

  if (mode === 'rmsd') {
    curves.push({ name: `RMSD (vs F${report.refFrame + 1})`, color: '#0ea5e9', values: report.rmsdSeries })
    curves.push({ name: 'Rg (Å)', color: '#f59e0b', values: report.rgSeries, dashed: true })
  } else if (mode === 'distance') {
    title = `${report.structureName} — Gate / Distance Monitors (${report.frameCount} frames)`
    const palette = ['#10b981', '#6366f1', '#f43f5e', '#f59e0b', '#0ea5e9']
    const all = [...report.customMonitors, ...report.autoMonitors].slice(0, 5)
    all.forEach((m, i) => {
      curves.push({ name: `${m.label} (Δ${m.amplitude.toFixed(1)}Å)`, color: palette[i % palette.length], values: m.values })
    })
  } else {
    title = `${report.structureName} — Inter-chain Contacts ≤ ${report.contactThresholdA} Å`
    yUnit = 'pairs'
    curves.push({ name: 'Inter-chain Contacts', color: '#8b5cf6', values: report.contactSeries })
  }

  let yMin = Infinity
  let yMax = -Infinity
  for (const c of curves) {
    for (const v of c.values) {
      if (v < yMin) yMin = v
      if (v > yMax) yMax = v
    }
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = 0
    yMax = 1
  }
  if (Math.abs(yMax - yMin) < 1e-6) {
    yMin = Math.max(0, yMin - 1)
    yMax = yMax + 1
  }
  const ySpan = yMax - yMin
  const yOf = (v: number) => padT + plotH - ((v - yMin) / ySpan) * plotH

  const gridLines: string[] = []
  for (let i = 0; i <= 4; i++) {
    const frac = i / 4
    const y = padT + frac * plotH
    const val = yMax - frac * ySpan
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${grid}" stroke-width="1"/>`,
      `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="${muted}">${val.toFixed(mode === 'contacts' ? 0 : 1)}</text>`,
    )
  }

  const paths = curves
    .map((c) => {
      const pts = c.values.map((v, f) => `${xOf(f).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ')
      const dash = c.dashed ? ' stroke-dasharray="5 3"' : ''
      return `<polyline fill="none" stroke="${c.color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"${dash} points="${pts}"/>`
    })
    .join('\n  ')

  const legend = curves
    .map((c, i) => {
      const lx = padL + i * Math.min(180, Math.floor(plotW / Math.max(1, curves.length)))
      const ly = H - 14
      return `<line x1="${lx}" y1="${ly - 3}" x2="${lx + 14}" y2="${ly - 3}" stroke="${c.color}" stroke-width="2.4"/><text x="${lx + 18}" y="${ly}" font-size="10" fill="${fg}">${escapeXml(c.name)}</text>`
    })
    .join('\n  ')

  let cursorSvg = ''
  if (options?.activeFrame !== undefined && options.activeFrame >= 0 && options.activeFrame < report.frameCount) {
    const cx = xOf(options.activeFrame)
    cursorSvg = `<line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${padT + plotH}" stroke="#ef4444" stroke-width="1.5" stroke-dasharray="3 3"/>`
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif">
  <rect width="${W}" height="${H}" fill="${bg}" rx="8"/>
  <text x="${padL}" y="24" font-size="13" font-weight="600" fill="${fg}">${escapeXml(title)}</text>
  <text x="${W - padR}" y="24" text-anchor="end" font-size="10" fill="${muted}">Unit: ${yUnit}</text>
  ${gridLines.join('\n  ')}
  <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="${muted}" stroke-width="1"/>
  <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="${muted}" stroke-width="1"/>
  <text x="${padL}" y="${padT + plotH + 15}" font-size="10" fill="${muted}">Frame 1</text>
  <text x="${W - padR}" y="${padT + plotH + 15}" text-anchor="end" font-size="10" fill="${muted}">Frame ${report.frameCount}</text>
  ${paths}
  ${cursorSvg}
  ${legend}
</svg>`
}

interface TrajectoryStoreState {
  structureId: string | null
  refFrame: number
  contactThresholdA: number
  customPairs: Array<{ a: string; b: string }>
  chartMode: TrajectoryChartMode
  activeMonitorId: string | null
  report: TrajectoryAnalysisReport | null
  analyze: (structureId?: string) => TrajectoryAnalysisReport | null
  setRefFrame: (frame: number) => void
  setContactThreshold: (thresholdA: number) => void
  setChartMode: (mode: TrajectoryChartMode) => void
  setActiveMonitorId: (id: string | null) => void
  addDistanceMonitor: (a: string, b: string) => { ok: boolean; error?: string; report?: TrajectoryAnalysisReport | null }
  removeDistanceMonitor: (idx: number) => void
  jumpToFrame: (frame: number) => void
  pinFrame: (frame: number, note?: string) => boolean
  clear: () => void
}

function findEnsembleStructureId(preferredId?: string | null): string | null {
  const st = useMolStore.getState()
  const tryIds = [
    preferredId,
    useEnsembleStore.getState().structureId,
    st.activeId,
    ...st.structures.map((s) => s.id),
  ]
  for (const id of tryIds) {
    if (!id) continue
    const d = dataRegistry.get(id)
    if (d?.ensemble && d.ensemble.frames.length >= 2) return id
  }
  return null
}

export const useTrajectoryStore = create<TrajectoryStoreState>((set, get) => ({
  structureId: null,
  refFrame: 0,
  contactThresholdA: 8.0,
  customPairs: [],
  chartMode: 'rmsd',
  activeMonitorId: null,
  report: null,

  analyze: (preferredId) => {
    const sid = findEnsembleStructureId(preferredId ?? get().structureId)
    if (!sid) {
      set({ structureId: null, report: null })
      return null
    }
    const data = dataRegistry.get(sid)
    if (!data) {
      set({ structureId: null, report: null })
      return null
    }
    const st = get()
    const resetPairs = st.structureId && st.structureId !== sid ? [] : st.customPairs
    const refFrame = st.structureId && st.structureId !== sid ? 0 : st.refFrame
    const report = computeTrajectoryAnalysis(data, {
      refFrame,
      contactThresholdA: st.contactThresholdA,
      customPairs: resetPairs,
    })
    const defaultMon = report?.customMonitors[0]?.id ?? report?.autoMonitors[0]?.id ?? null
    set({
      structureId: sid,
      customPairs: resetPairs,
      refFrame: report?.refFrame ?? 0,
      report,
      activeMonitorId: st.activeMonitorId ?? defaultMon,
    })
    return report
  },

  setRefFrame: (frame) => {
    set({ refFrame: Math.max(0, Math.floor(frame)) })
    get().analyze()
  },

  setContactThreshold: (thresholdA) => {
    set({ contactThresholdA: thresholdA })
    get().analyze()
  },

  setChartMode: (chartMode) => set({ chartMode }),
  setActiveMonitorId: (activeMonitorId) => set({ activeMonitorId }),

  addDistanceMonitor: (a, b) => {
    const specA = parseResidueSpec(a)
    const specB = parseResidueSpec(b)
    if (!specA || !specB) {
      return { ok: false, error: '残基格式应为 A:142 与 B:85（或 142）' }
    }
    const sid = findEnsembleStructureId(get().structureId)
    if (!sid) return { ok: false, error: '当前没有含多构象/轨迹的结构' }
    const data = dataRegistry.get(sid)
    if (!data) return { ok: false, error: '结构数据未就绪' }
    const resA = resolveResidueAnchorAtom(data, specA)
    const resB = resolveResidueAnchorAtom(data, specB)
    if (!resA || !resB) {
      return { ok: false, error: `未找到残基：${!resA ? a : b}` }
    }
    if (resA.atomIndex === resB.atomIndex) {
      return { ok: false, error: '不能监控同一残基自身距离' }
    }
    const nextPairs = [...get().customPairs, { a: a.trim(), b: b.trim() }]
    set({ customPairs: nextPairs, chartMode: 'distance' })
    const report = get().analyze(sid)
    const latest = report?.customMonitors[report.customMonitors.length - 1]
    if (latest) set({ activeMonitorId: latest.id })
    return { ok: true, report }
  },

  removeDistanceMonitor: (idx) => {
    const nextPairs = get().customPairs.filter((_, i) => i !== idx)
    set({ customPairs: nextPairs })
    get().analyze()
  },

  jumpToFrame: (frame) => {
    const sid = findEnsembleStructureId(get().structureId)
    if (!sid) return
    const data = dataRegistry.get(sid)
    if (!data?.ensemble) return
    const clamped = Math.max(0, Math.min(Math.round(frame), data.ensemble.frames.length - 1))
    useEnsembleStore.getState().setTarget(sid, data.ensemble.frames.length)
    engineRef.current?.setEnsembleFrame(sid, clamped)
  },

  pinFrame: (frame, note) => {
    const report = get().report ?? get().analyze()
    if (!report) return false
    const f = Math.max(0, Math.min(Math.round(frame), report.frameCount - 1))
    get().jumpToFrame(f)
    const data = dataRegistry.get(report.structureId)
    if (!data?.ensemble) return false

    const primaryMon =
      [...report.customMonitors, ...report.autoMonitors].find((m) => m.id === get().activeMonitorId) ??
      report.customMonitors[0] ??
      report.autoMonitors[0] ??
      null
    const anchorAtom = primaryMon?.atomA ?? report.topMobileResidues[0]?.atomIndex ?? 0
    const anchorLabel = primaryMon?.labelA ?? report.topMobileResidues[0]?.label ?? `Frame ${f + 1}`
    const posArr = data.ensemble.frames[f]
    const o = anchorAtom * 3
    const anchorPos: [number, number, number] = [posArr[o] ?? 0, posArr[o + 1] ?? 0, posArr[o + 2] ?? 0]

    const rmsd = report.rmsdSeries[f]
    const rg = report.rgSeries[f]
    const metrics: Record<string, number | string> = {
      frame: `${f + 1}/${report.frameCount}`,
      rmsdA: rmsd,
      rgA: rg,
    }
    const bodyParts = [`Frame ${f + 1}/${report.frameCount}`, `Cα RMSD ${rmsd.toFixed(2)} Å`, `Rg ${rg.toFixed(2)} Å`]
    if (primaryMon) {
      metrics.gateDistanceA = primaryMon.values[f]
      bodyParts.push(`${primaryMon.label}: ${primaryMon.values[f].toFixed(2)} Å`)
    }
    if (report.hasInterChainContacts) {
      metrics.interChainContacts = report.contactSeries[f]
      bodyParts.push(`Contacts: ${report.contactSeries[f]}`)
    }
    if (note) bodyParts.push(note)

    useAnnotationStore.getState().addDraftPinAt({
      structureId: report.structureId,
      structureName: report.structureName,
      anchorLabel: `${anchorLabel} @F${f + 1}`,
      anchorPos,
      atomIndices: primaryMon ? [primaryMon.atomA, primaryMon.atomB] : [anchorAtom],
      title: `3DVA Frame ${f + 1} · RMSD ${rmsd.toFixed(2)} Å`,
      body: bodyParts.join(' · '),
      category: 'hotspot',
      severity: 'info',
      source: 'manual',
      metrics,
    })
    return true
  },

  clear: () => set({ report: null, customPairs: [], activeMonitorId: null }),
}))

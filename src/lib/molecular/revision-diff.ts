// MolVision v6.2-A 3D Revision Diff（双版本结构 PR 风格差分引擎：Base A vs. Head B）
// 复用 superpose.ts 刚体对齐 + clash.ts 碰撞核销 + rama.ts 拉氏图核销 + annotations.ts Draft 批注，零外部依赖
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { superposeStructures, quatToMatrix } from './superpose'
import { computeClashReport } from './clash'
import { computeRama, residueAtomRange } from './rama'
import { useAnnotationStore } from './annotations'
import type { StructureData } from './parser'

export type DiffHunkKind = 'regressed' | 'fixed' | 'moved'

export interface RevisionResidueDiff {
  chainId: string
  resName: string
  resSeq: number
  label: string
  baseResIdx: number
  headResIdx: number
  caShiftA: number
  maxHeavyShiftA: number
  deltaB: number
  clashBase: number
  clashHead: number
  ramaBase: 0 | 1 | 2 | null
  ramaHead: 0 | 1 | 2 | null
  centerHead: [number, number, number]
  headAtoms: number[]
}

export interface RevisionDiffHunk {
  id: string
  kind: DiffHunkKind
  chainId: string
  startSeq: number
  endSeq: number
  label: string
  residueCount: number
  maxCaShiftA: number
  maxHeavyShiftA: number
  meanDeltaB: number
  summary: string
  anchorPos: [number, number, number]
  headAtoms: number[]
  metrics: Record<string, number | string>
}

export interface RevisionDiffReport {
  format: 'molvision-revision-diff'
  version: 1
  generatedAt: string
  baseId: string
  baseName: string
  headId: string
  headName: string
  globalCaRmsd: number
  matchedResidues: number
  clashscoreBase: number
  clashscoreHead: number
  clashscoreDelta: number
  ramaOutlierBase: number
  ramaOutlierHead: number
  ramaOutlierDelta: number
  regressedCount: number
  fixedCount: number
  movedCount: number
  hunks: RevisionDiffHunk[]
  ms: number
}

const KIND_ORDER: Record<DiffHunkKind, number> = { regressed: 3, fixed: 2, moved: 1 }

/** 纯函数：判定单个残基的变更类别（退化 > 修复 > 显著构象位移） */
export function classifyResidueDiff(r: RevisionResidueDiff, shiftThresholdA = 1.0): DiffHunkKind | null {
  const clashRegressed = r.clashHead >= 0.5 && r.clashHead > r.clashBase + 0.15
  const ramaRegressed = r.ramaHead === 2 && r.ramaBase !== null && r.ramaBase < 2
  if (clashRegressed || ramaRegressed) return 'regressed'

  const clashFixed = r.clashBase >= 0.5 && r.clashHead <= Math.max(0.35, r.clashBase - 0.2)
  const ramaFixed = r.ramaBase === 2 && r.ramaHead !== null && r.ramaHead < 2
  if (clashFixed || ramaFixed) return 'fixed'

  if (r.caShiftA >= shiftThresholdA || r.maxHeavyShiftA >= shiftThresholdA * 1.5) return 'moved'
  return null
}

/** 纯函数：将相邻同类型残基聚合并排序为 GitHub PR 风格 Diff Hunks */
export function buildRevisionDiffHunks(
  residues: RevisionResidueDiff[],
  shiftThresholdA = 1.0,
): RevisionDiffHunk[] {
  const tagged: Array<{ r: RevisionResidueDiff; kind: DiffHunkKind }> = []
  for (const r of residues) {
    const kind = classifyResidueDiff(r, shiftThresholdA)
    if (kind) tagged.push({ r, kind })
  }
  tagged.sort((a, b) => {
    const dc = a.r.chainId.localeCompare(b.r.chainId)
    if (dc !== 0) return dc
    return a.r.resSeq - b.r.resSeq
  })

  const groups: Array<{ kind: DiffHunkKind; items: RevisionResidueDiff[] }> = []
  for (const t of tagged) {
    const last = groups[groups.length - 1]
    const prev = last?.items[last.items.length - 1]
    if (
      last &&
      prev &&
      last.kind === t.kind &&
      prev.chainId === t.r.chainId &&
      t.r.resSeq <= prev.resSeq + 2
    ) {
      last.items.push(t.r)
    } else {
      groups.push({ kind: t.kind, items: [t.r] })
    }
  }

  const hunks: RevisionDiffHunk[] = groups.map((g, idx) => {
    const first = g.items[0]
    const last = g.items[g.items.length - 1]
    let maxCa = 0
    let maxHeavy = 0
    let sumDb = 0
    let sx = 0, sy = 0, sz = 0
    const allAtoms: number[] = []
    let clashEvents = 0
    let ramaEvents = 0

    for (const it of g.items) {
      if (it.caShiftA > maxCa) maxCa = it.caShiftA
      if (it.maxHeavyShiftA > maxHeavy) maxHeavy = it.maxHeavyShiftA
      sumDb += it.deltaB
      sx += it.centerHead[0]; sy += it.centerHead[1]; sz += it.centerHead[2]
      for (const ai of it.headAtoms) allAtoms.push(ai)
      if (g.kind === 'regressed') {
        if (it.clashHead >= 0.5 && it.clashHead > it.clashBase + 0.15) clashEvents++
        if (it.ramaHead === 2 && it.ramaBase !== null && it.ramaBase < 2) ramaEvents++
      } else if (g.kind === 'fixed') {
        if (it.clashBase >= 0.5 && it.clashHead <= Math.max(0.35, it.clashBase - 0.2)) clashEvents++
        if (it.ramaBase === 2 && it.ramaHead !== null && it.ramaHead < 2) ramaEvents++
      }
    }

    const n = g.items.length
    const meanDeltaB = Number((sumDb / n).toFixed(1))
    const label = n === 1
      ? `${first.chainId}:${first.resName}${first.resSeq}`
      : `${first.chainId}:${first.resName}${first.resSeq}–${last.resName}${last.resSeq} (${n} res)`

    const parts: string[] = []
    if (g.kind === 'regressed') {
      if (clashEvents) parts.push(`+${clashEvents} new clash`)
      if (ramaEvents) parts.push(`+${ramaEvents} Rama outlier`)
    } else if (g.kind === 'fixed') {
      if (clashEvents) parts.push(`-${clashEvents} clash fixed`)
      if (ramaEvents) parts.push(`-${ramaEvents} Rama fixed`)
    }
    parts.push(`max ΔCα ${maxCa.toFixed(2)} Å`)
    if (maxHeavy > maxCa + 0.4) parts.push(`sidechain ${maxHeavy.toFixed(2)} Å`)
    if (Math.abs(meanDeltaB) >= 2.0) parts.push(`ΔB ${meanDeltaB >= 0 ? '+' : ''}${meanDeltaB}`)

    return {
      id: `hunk_${g.kind}_${first.chainId}_${first.resSeq}_${idx}`,
      kind: g.kind,
      chainId: first.chainId,
      startSeq: first.resSeq,
      endSeq: last.resSeq,
      label,
      residueCount: n,
      maxCaShiftA: Number(maxCa.toFixed(2)),
      maxHeavyShiftA: Number(maxHeavy.toFixed(2)),
      meanDeltaB,
      summary: parts.join(' · '),
      anchorPos: [sx / n, sy / n, sz / n],
      headAtoms: allAtoms.slice(0, 300),
      metrics: {
        kind: g.kind,
        residueCount: n,
        maxCaShiftA: Number(maxCa.toFixed(2)),
        maxHeavyShiftA: Number(maxHeavy.toFixed(2)),
        meanDeltaB,
      },
    }
  })

  hunks.sort((a, b) => {
    const dk = KIND_ORDER[b.kind] - KIND_ORDER[a.kind]
    if (dk !== 0) return dk
    return b.maxHeavyShiftA - a.maxHeavyShiftA
  })

  return hunks
}

function residueBMean(data: StructureData, resIdx: number): number {
  const r = data.residues[resIdx]
  if (!r) return 0
  let sum = 0
  let cnt = 0
  for (let ai = r.start; ai < r.end; ai++) {
    sum += data.atoms.bfactors[ai] ?? 0
    cnt++
  }
  return cnt > 0 ? sum / cnt : 0
}

function residueAtomPosMap(data: StructureData, resIdx: number): Map<string, [number, number, number]> {
  const r = data.residues[resIdx]
  const map = new Map<string, [number, number, number]>()
  if (!r) return map
  const p = data.atoms.positions
  for (let ai = r.start; ai < r.end; ai++) {
    const el = data.atoms.elements[ai].toUpperCase()
    if (el === 'H' || el === 'D') continue
    const name = data.atoms.names[ai].trim().toUpperCase()
    if (!map.has(name)) map.set(name, [p[ai * 3], p[ai * 3 + 1], p[ai * 3 + 2]])
  }
  return map
}

function transformPt(pt: [number, number, number], rot: number[][] | null, tr: [number, number, number] | null): [number, number, number] {
  if (!rot || !tr) return pt
  return [
    rot[0][0] * pt[0] + rot[0][1] * pt[1] + rot[0][2] * pt[2] + tr[0],
    rot[1][0] * pt[0] + rot[1][1] * pt[1] + rot[1][2] * pt[2] + tr[1],
    rot[2][0] * pt[0] + rot[2][1] * pt[1] + rot[2][2] * pt[2] + tr[2],
  ]
}

/** 计算 Base (A) vs Head (B) 双版本结构 3D Revision Diff */
export function computeRevisionDiff(
  baseId: string,
  headId: string,
  shiftThresholdA = 1.0,
): RevisionDiffReport | null {
  if (!baseId || !headId || baseId === headId) return null
  const t0 = performance.now()
  const st = useMolStore.getState()
  const baseEntry = st.structures.find((s) => s.id === baseId)
  const headEntry = st.structures.find((s) => s.id === headId)
  const baseData = dataRegistry.get(baseId)
  const headData = dataRegistry.get(headId)
  if (!baseEntry || !headEntry || !baseData || !headData) return null

  // 1. 刚体对齐（不修改原结构坐标，仅取变换矩阵在内存中投影）
  const sup = superposeStructures(headData, baseData)
  const rot = sup.ok ? quatToMatrix(sup.quat) : null
  const tr = sup.ok ? sup.translation : null

  // 2. 分别计算两版本的 Clashscore 与 Ramachandran 质量
  const clashBaseRep = computeClashReport(baseData)
  const clashHeadRep = computeClashReport(headData)
  const ramaBaseRep = computeRama(baseData)
  const ramaHeadRep = computeRama(headData)

  const ramaBaseMap = new Map<number, 0 | 1 | 2>()
  for (const p of ramaBaseRep.points) ramaBaseMap.set(p.resIdx, p.cls)
  const ramaHeadMap = new Map<number, 0 | 1 | 2>()
  for (const p of ramaHeadRep.points) ramaHeadMap.set(p.resIdx, p.cls)

  // 3. 按 chainId + resSeq 建立残基配对
  const baseLookup = new Map<string, number>()
  for (let ri = 0; ri < baseData.residues.length; ri++) {
    const r = baseData.residues[ri]
    if (!r || !r.polymer) continue
    baseLookup.set(`${r.chainId}:${r.resSeq}`, ri)
  }

  const diffs: RevisionResidueDiff[] = []
  let sqSum = 0
  let caCount = 0

  for (let hi = 0; hi < headData.residues.length; hi++) {
    const hr = headData.residues[hi]
    if (!hr || !hr.polymer) continue
    const bi = baseLookup.get(`${hr.chainId}:${hr.resSeq}`)
    if (bi === undefined) continue

    const baseAtoms = residueAtomPosMap(baseData, bi)
    const headAtoms = residueAtomPosMap(headData, hi)
    let caShiftA = 0
    let maxHeavyShiftA = 0

    const bCa = baseAtoms.get('CA')
    const hCaRaw = headAtoms.get('CA')
    if (bCa && hCaRaw) {
      const hCa = transformPt(hCaRaw, rot, tr)
      caShiftA = Math.hypot(hCa[0] - bCa[0], hCa[1] - bCa[1], hCa[2] - bCa[2])
      sqSum += caShiftA * caShiftA
      caCount++
    }

    for (const [name, bPos] of baseAtoms.entries()) {
      const hRaw = headAtoms.get(name)
      if (!hRaw) continue
      const hPos = transformPt(hRaw, rot, tr)
      const d = Math.hypot(hPos[0] - bPos[0], hPos[1] - bPos[1], hPos[2] - bPos[2])
      if (d > maxHeavyShiftA) maxHeavyShiftA = d
    }

    const hIndices = residueAtomRange(headData, hi)
    const hp = headData.atoms.positions
    let cx = 0, cy = 0, cz = 0
    for (const ai of hIndices) {
      cx += hp[ai * 3]; cy += hp[ai * 3 + 1]; cz += hp[ai * 3 + 2]
    }
    const hn = Math.max(1, hIndices.length)

    diffs.push({
      chainId: hr.chainId,
      resName: hr.resName,
      resSeq: hr.resSeq,
      label: `${hr.chainId}:${hr.resName}${hr.resSeq}`,
      baseResIdx: bi,
      headResIdx: hi,
      caShiftA,
      maxHeavyShiftA,
      deltaB: Number((residueBMean(headData, hi) - residueBMean(baseData, bi)).toFixed(1)),
      clashBase: clashBaseRep.clashingResidues[bi] ?? 0,
      clashHead: clashHeadRep.clashingResidues[hi] ?? 0,
      ramaBase: ramaBaseMap.get(bi) ?? null,
      ramaHead: ramaHeadMap.get(hi) ?? null,
      centerHead: [cx / hn, cy / hn, cz / hn],
      headAtoms: hIndices,
    })
  }

  const hunks = buildRevisionDiffHunks(diffs, shiftThresholdA)
  const globalCaRmsd = sup.ok
    ? Number(sup.rmsd.toFixed(3))
    : caCount > 0
      ? Number(Math.sqrt(sqSum / caCount).toFixed(3))
      : 0

  return {
    format: 'molvision-revision-diff',
    version: 1,
    generatedAt: new Date().toISOString(),
    baseId,
    baseName: baseEntry.name,
    headId,
    headName: headEntry.name,
    globalCaRmsd,
    matchedResidues: diffs.length,
    clashscoreBase: Number(clashBaseRep.clashscore.toFixed(2)),
    clashscoreHead: Number(clashHeadRep.clashscore.toFixed(2)),
    clashscoreDelta: Number((clashHeadRep.clashscore - clashBaseRep.clashscore).toFixed(2)),
    ramaOutlierBase: ramaBaseRep.outlier,
    ramaOutlierHead: ramaHeadRep.outlier,
    ramaOutlierDelta: ramaHeadRep.outlier - ramaBaseRep.outlier,
    regressedCount: hunks.filter((h) => h.kind === 'regressed').length,
    fixedCount: hunks.filter((h) => h.kind === 'fixed').length,
    movedCount: hunks.filter((h) => h.kind === 'moved').length,
    hunks,
    ms: Math.round(performance.now() - t0),
  }
}

interface RevisionDiffState {
  baseId: string
  headId: string
  shiftThresholdA: number
  blinkMode: 'both' | 'base' | 'head'
  swipeActive: boolean
  swipeSplit: number
  report: RevisionDiffReport | null
  approvedIds: string[]
  setPair: (baseId: string, headId: string) => void
  setShiftThreshold: (v: number) => void
  run: (baseId?: string, headId?: string) => RevisionDiffReport | null
  setBlinkMode: (mode: 'both' | 'base' | 'head') => void
  setSwipeActive: (active: boolean, split?: number) => void
  setSwipeSplit: (split: number) => void
  focusHunk: (hunkId: string) => void
  toggleApprove: (hunkId: string) => void
  pinHunkToDraft: (hunkId: string) => boolean
  clear: () => void
}

export const useRevisionDiffStore = create<RevisionDiffState>()((set, get) => ({
  baseId: '',
  headId: '',
  shiftThresholdA: 1.0,
  blinkMode: 'both',
  swipeActive: false,
  swipeSplit: 0.5,
  report: null,
  approvedIds: [],

  setPair: (baseId, headId) => set({ baseId, headId }),
  setShiftThreshold: (shiftThresholdA) => set({ shiftThresholdA }),

  run: (inBaseId, inHeadId) => {
    const st = useMolStore.getState()
    const baseId = inBaseId || get().baseId || st.structures[0]?.id || ''
    const headId = inHeadId || get().headId || st.structures.find((s) => s.id !== baseId)?.id || ''
    if (!baseId || !headId || baseId === headId) return null
    const report = computeRevisionDiff(baseId, headId, get().shiftThresholdA)
    engineRef.current?.setSwipeCompare(null)
    set({ baseId, headId, report, approvedIds: [], blinkMode: 'both', swipeActive: false })
    return report
  },

  setBlinkMode: (blinkMode) => {
    const rep = get().report
    engineRef.current?.setSwipeCompare(null)
    set({ blinkMode, swipeActive: false })
    if (!rep) return
    const st = useMolStore.getState()
    st.setStructureVisible(rep.baseId, blinkMode === 'both' || blinkMode === 'base')
    st.setStructureVisible(rep.headId, blinkMode === 'both' || blinkMode === 'head')
  },

  setSwipeActive: (active, nextSplit) => {
    const rep = get().report
    if (!active || !rep) {
      engineRef.current?.setSwipeCompare(null)
      set({ swipeActive: false })
      return
    }
    const st = useMolStore.getState()
    st.setStructureVisible(rep.baseId, true)
    st.setStructureVisible(rep.headId, true)
    const split = typeof nextSplit === 'number' && Number.isFinite(nextSplit)
      ? Math.max(0.05, Math.min(0.95, nextSplit))
      : get().swipeSplit
    engineRef.current?.setSwipeCompare({ baseId: rep.baseId, headId: rep.headId, split })
    set({ swipeActive: true, swipeSplit: split, blinkMode: 'both' })
  },

  setSwipeSplit: (split) => {
    const clamped = Math.max(0.05, Math.min(0.95, split))
    set({ swipeSplit: clamped })
    const { swipeActive, report } = get()
    if (swipeActive && report) {
      engineRef.current?.setSwipeCompare({ baseId: report.baseId, headId: report.headId, split: clamped })
    }
  },

  focusHunk: (hunkId) => {
    const rep = get().report
    if (!rep) return
    const hunk = rep.hunks.find((h) => h.id === hunkId)
    if (!hunk) return
    const st = useMolStore.getState()
    st.setActive(rep.headId)
    if (hunk.headAtoms.length > 0) {
      st.setSelection(rep.headId, hunk.headAtoms)
      engineRef.current?.fitView([{ structureId: rep.headId, indices: hunk.headAtoms }])
    }
  },

  toggleApprove: (hunkId) => {
    const cur = get().approvedIds
    const next = cur.includes(hunkId) ? cur.filter((id) => id !== hunkId) : [...cur, hunkId]
    set({ approvedIds: next })
  },

  pinHunkToDraft: (hunkId) => {
    const rep = get().report
    if (!rep) return false
    const hunk = rep.hunks.find((h) => h.id === hunkId)
    if (!hunk) return false
    useAnnotationStore.getState().addDraftPinAt({
      structureId: rep.headId,
      structureName: rep.headName,
      anchorLabel: hunk.label,
      anchorPos: hunk.anchorPos,
      atomIndices: hunk.headAtoms,
      title: `[Diff ${hunk.kind.toUpperCase()}] ${hunk.label}`,
      body: `${rep.baseName} → ${rep.headName}: ${hunk.summary}`,
      category: hunk.kind === 'regressed' ? 'issue' : hunk.kind === 'fixed' ? 'approved' : 'refine',
      severity: hunk.kind === 'regressed' ? 'P1' : 'info',
      source: 'autoqc',
      metrics: hunk.metrics,
      author: 'Revision Diff',
    })
    return true
  },

  clear: () => {
    const rep = get().report
    engineRef.current?.setSwipeCompare(null)
    if (rep) {
      const st = useMolStore.getState()
      st.setStructureVisible(rep.baseId, true)
      st.setStructureVisible(rep.headId, true)
    }
    set({ report: null, approvedIds: [], blinkMode: 'both', swipeActive: false })
  },
}))

// MolVision v6.1-A 零后端确定性 Auto-QC 编排器（Cryo-EM / MedChem 预检 + 严格数值回执 + Top-5 Draft 证据钉）
// 原则：仅由确定性物理/几何指标决定 pass/warn/fail 与 Top-5 排序，绝不自动签核，所有生成便签均为 draft=true 待人工确认
import { create } from 'zustand'
import { dataRegistry, useMolStore } from './store'
import { computeClashReport } from './clash'
import { computeRama, residueAtomRange } from './rama'
import { computeQScoreReport, useQScoreStore } from './qscore'
import { useMapStore } from './map-store'
import { useLocResStore } from './locres'
import { useMembraneFitStore } from './membrane-fit'
import { analyzeWaterAndMetals } from './water-metal'
import { useDockingStore } from './docking'
import { computeSarCliffDiff, useSarWorkbenchStore } from './sar-workbench'
import { useAnnotationStore, type AnnotationCategory, type AnnotationSeverity } from './annotations'
import {
  attenuateMembraneBeltIssue,
  collectOodWarnings,
  computeAdaptiveThresholds,
  LEGACY_CRYOEM_THRESHOLDS,
  type AdaptiveQThresholds,
  type AutoQcCalibrationSummary,
  type AutoQcRunOptions,
  type QcRegime,
  type QcRegimeInput,
  type ResolutionSource,
} from './qc-calibration'
import type { StructureData } from './parser'

export type AutoQcProfile = 'cryoem' | 'medchem'
export type AutoQcVerdict = 'pass' | 'warn' | 'fail'

export type AutoQcIssueKind =
  | 'qscore-dangling'
  | 'qscore-low'
  | 'density-peak'
  | 'clash'
  | 'cis-nonpro'
  | 'rama-outlier'
  | 'metal-bad'
  | 'docking-clash'
  | 'sar-cliff'

export interface AutoQcIssue {
  id: string
  kind: AutoQcIssueKind
  severity: AnnotationSeverity
  category: AnnotationCategory
  /** 确定性排序分值（越高越优先保留在 Top-5） */
  score: number
  title: string
  detail: string
  anchorLabel: string
  anchorPos: [number, number, number]
  anchorBfactor?: number
  atomIndices: number[]
  metrics: Record<string, number | string>
}

export interface AutoQcReceiptV1 {
  format: 'molvision-autoqc'
  version: 1
  profile: AutoQcProfile
  structureId: string
  structureName: string
  verdict: AutoQcVerdict
  generatedAt: string
  ms: number
  summary: Record<string, number | string | null>
  /** v7.0-A：可选科学基准校准与 OOD 边界门控摘要（向后兼容 v6.1 消费端） */
  calibration?: AutoQcCalibrationSummary
  totalDetected: number
  /** 按严重度与确定性分值排序后硬截断的 Top-5 高置信度证据项 */
  topIssues: AutoQcIssue[]
  draftPinIds: string[]
}

export const AUTO_QC_MAX_PINS = 5

const SEV_RANK: Record<AnnotationSeverity, number> = { P0: 3, P1: 2, info: 1 }

/** 纯函数：按严重度 > 确定性分值 > 锚点字典序稳定排序，去重同锚点同类型并硬截断至 Top-5 */
export function rankAndTruncateAutoQcIssues(
  issues: AutoQcIssue[],
  maxCount = AUTO_QC_MAX_PINS,
): AutoQcIssue[] {
  const sorted = [...issues].sort((a, b) => {
    const ds = SEV_RANK[b.severity] - SEV_RANK[a.severity]
    if (ds !== 0) return ds
    if (b.score !== a.score) return b.score - a.score
    return a.anchorLabel.localeCompare(b.anchorLabel)
  })
  const seen = new Set<string>()
  const out: AutoQcIssue[] = []
  for (const item of sorted) {
    const key = `${item.kind}::${item.anchorLabel}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length >= maxCount) break
  }
  return out
}

/** 纯函数：由原始指标与问题分级严格决定 pass / warn / fail（支持 v7.0-A 分辨率自适应阈值，缺省回退至 v6.1 经典阈值） */
export function computeAutoQcVerdict(
  profile: AutoQcProfile,
  summary: Record<string, number | string | null>,
  issues: AutoQcIssue[],
  thresholds: AdaptiveQThresholds = LEGACY_CRYOEM_THRESHOLDS,
): AutoQcVerdict {
  const hasP0 = issues.some((i) => i.severity === 'P0')
  if (hasP0) return 'fail'

  if (profile === 'cryoem') {
    const clashscore = typeof summary.clashscore === 'number' ? summary.clashscore : 0
    const ramaOutlierPct = typeof summary.ramaOutlierPct === 'number' ? summary.ramaOutlierPct : 0
    const meanQ = typeof summary.meanQScore === 'number' ? summary.meanQScore : null
    if (
      clashscore >= thresholds.clashFail ||
      ramaOutlierPct >= thresholds.ramaOutlierFailPct ||
      (meanQ !== null && meanQ < thresholds.failMeanQ)
    ) {
      return 'fail'
    }
    if (
      clashscore >= thresholds.clashWarn ||
      ramaOutlierPct >= thresholds.ramaOutlierWarnPct ||
      (meanQ !== null && meanQ < thresholds.warnMeanQ) ||
      issues.length > 0
    ) {
      return 'warn'
    }
    return 'pass'
  }

  const badMetals = typeof summary.badMetalSites === 'number' ? summary.badMetalSites : 0
  const poseClashes = typeof summary.activePoseClashes === 'number' ? summary.activePoseClashes : 0
  if (badMetals > 0 || poseClashes >= 3) return 'fail'
  if (poseClashes > 0 || issues.length > 0) return 'warn'
  return 'pass'
}

function residueCenterAndB(data: StructureData, resIdx: number): {
  pos: [number, number, number]
  bfactor: number
  atoms: number[]
  label: string
} {
  const r = data.residues[resIdx]
  const atoms = residueAtomRange(data, resIdx)
  const p = data.atoms.positions
  let sx = 0, sy = 0, sz = 0, sb = 0
  for (const ai of atoms) {
    const o = ai * 3
    sx += p[o]; sy += p[o + 1]; sz += p[o + 2]
    sb += data.atoms.bfactors[ai] ?? 0
  }
  const n = Math.max(1, atoms.length)
  return {
    pos: [sx / n, sy / n, sz / n],
    bfactor: Math.round((sb / n) * 10) / 10,
    atoms,
    label: r ? `${r.chainId}:${r.resName}${r.resSeq}` : `res#${resIdx}`,
  }
}

function structureCenter(data: StructureData): [number, number, number] {
  const n = Math.max(1, data.atoms.count)
  const p = data.atoms.positions
  let sx = 0, sy = 0, sz = 0
  for (let i = 0; i < data.atoms.count; i++) {
    const o = i * 3
    sx += p[o]; sy += p[o + 1]; sz += p[o + 2]
  }
  return [sx / n, sy / n, sz / n]
}

/** 运行确定性 Auto-QC 预检并写入 Top-5 Draft 态 3D 证据便签（v7.0-A 支持分辨率自适应与膜蛋白/LocRes OOD 守卫） */
export async function runAutoQc(
  profile: AutoQcProfile,
  options?: AutoQcRunOptions,
): Promise<AutoQcReceiptV1 | null> {
  const t0 = performance.now()
  const st = useMolStore.getState()
  const activeId = st.activeId
  if (!activeId) return null
  const entry = st.structures.find((x) => x.id === activeId)
  const data = dataRegistry.get(activeId)
  if (!entry || !data || data.atoms.count === 0) return null

  const rawIssues: AutoQcIssue[] = []
  const summary: Record<string, number | string | null> = {}
  let adaptiveThresholds: AdaptiveQThresholds = LEGACY_CRYOEM_THRESHOLDS
  let calibration: AutoQcCalibrationSummary | undefined

  if (profile === 'cryoem') {
    const mapInfo = useMapStore.getState().info
    const locRes = useLocResStore.getState()
    const memFit = useMembraneFitStore.getState().fit
    const activeMemFit = memFit && memFit.structureId === activeId ? memFit : null
    const qcStore = useAutoQcStore.getState()

    const overrideRes = options?.resolutionA !== undefined ? options.resolutionA : qcStore.resolutionOverrideA
    let resolvedRes: number | null = null
    let resolutionSource: ResolutionSource = 'none'
    if (typeof overrideRes === 'number' && Number.isFinite(overrideRes) && overrideRes > 0) {
      resolvedRes = Math.round(overrideRes * 100) / 100
      resolutionSource = 'override'
    } else if (typeof mapInfo?.emdbResolution === 'number' && Number.isFinite(mapInfo.emdbResolution) && mapInfo.emdbResolution > 0) {
      resolvedRes = Math.round(mapInfo.emdbResolution * 100) / 100
      resolutionSource = 'emdb'
    } else if (locRes.active && Number.isFinite(locRes.meanA) && locRes.meanA > 0) {
      resolvedRes = Math.round(locRes.meanA * 100) / 100
      resolutionSource = 'locres'
    }

    const regimeInput: QcRegimeInput = options?.regime ?? qcStore.regimeOverride ?? 'auto'
    let resolvedRegime: QcRegime = 'soluble'
    if (regimeInput === 'membrane') {
      resolvedRegime = 'membrane'
    } else if (regimeInput === 'soluble') {
      resolvedRegime = 'soluble'
    } else if (activeMemFit && activeMemFit.confidence >= 55 && activeMemFit.tmResidues >= 20) {
      resolvedRegime = 'membrane'
    }

    adaptiveThresholds = computeAdaptiveThresholds(resolvedRes, resolvedRegime)
    summary.qcRegime = resolvedRegime
    summary.resolutionA = adaptiveThresholds.resolutionA
    summary.expectedQScore = adaptiveThresholds.expectedQ
    // 1. MolProbity Clashscore + cis-nonPro
    const clash = computeClashReport(data)
    summary.clashscore = Number(clash.clashscore.toFixed(2))
    summary.severeClashes = clash.severeCount
    summary.cisNonPro = clash.cisNonProCount
    summary.chainBreaks = clash.chainBreaks.length

    for (const c of clash.clashes.slice(0, 6)) {
      if (c.overlap < 0.55) continue
      const label = `${c.chainA}:${c.resNameA}${c.resSeqA} ↔ ${c.chainB}:${c.resNameB}${c.resSeqB}`
      const atoms = Array.from(new Set([...residueAtomRange(data, c.resIdxA), ...residueAtomRange(data, c.resIdxB)]))
      rawIssues.push({
        id: `clash_${c.atomA}_${c.atomB}`,
        kind: 'clash',
        severity: c.overlap >= 0.75 ? 'P0' : 'P1',
        category: 'issue',
        score: 80 + c.overlap * 25,
        title: `Severe steric clash (${c.overlap.toFixed(2)} Å)`,
        detail: `${label} (${c.atomNameA}–${c.atomNameB} dist ${c.dist.toFixed(2)} Å, overlap ${c.overlap.toFixed(2)} Å). Inspect sidechain rotamer or backbone fit.`,
        anchorLabel: `${c.chainA}:${c.resNameA}${c.resSeqA}`,
        anchorPos: [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, (c.a[2] + c.b[2]) / 2],
        atomIndices: atoms,
        metrics: { overlapA: Number(c.overlap.toFixed(2)), distA: Number(c.dist.toFixed(2)), clashscore: summary.clashscore as number },
      })
    }

    for (const cp of clash.cisPeptides.filter((x) => !x.isPro).slice(0, 3)) {
      const rc = residueCenterAndB(data, cp.resIdxB)
      rawIssues.push({
        id: `cis_${cp.resIdxA}_${cp.resIdxB}`,
        kind: 'cis-nonpro',
        severity: 'P0',
        category: 'refine',
        score: 92,
        title: `cis-nonPro peptide (${cp.resNameB}${cp.resSeqB})`,
        detail: `Chain ${cp.chainId} ${cp.resNameA}${cp.resSeqA}–${cp.resNameB}${cp.resSeqB} has ω = ${cp.omega.toFixed(1)}°. Verify density before keeping cis conformation.`,
        anchorLabel: rc.label,
        anchorPos: rc.pos,
        anchorBfactor: rc.bfactor,
        atomIndices: rc.atoms,
        metrics: { omegaDeg: Number(cp.omega.toFixed(1)) },
      })
    }

    // 2. Ramachandran outliers
    const rama = computeRama(data)
    const totalRama = Math.max(1, rama.points.length)
    summary.ramaFavoredPct = Number(((rama.favored / totalRama) * 100).toFixed(1))
    summary.ramaOutlierCount = rama.outlier
    summary.ramaOutlierPct = Number(((rama.outlier / totalRama) * 100).toFixed(2))
    for (const pt of rama.points.filter((p) => p.cls === 2).slice(0, 4)) {
      const rc = residueCenterAndB(data, pt.resIdx)
      rawIssues.push({
        id: `rama_${pt.resIdx}`,
        kind: 'rama-outlier',
        severity: 'P1',
        category: 'refine',
        score: 70,
        title: `Ramachandran outlier (${rc.label})`,
        detail: `Backbone φ=${pt.phi.toFixed(1)}°, ψ=${pt.psi.toFixed(1)}° lies outside allowed region.`,
        anchorLabel: rc.label,
        anchorPos: rc.pos,
        anchorBfactor: rc.bfactor,
        atomIndices: rc.atoms,
        metrics: { phiDeg: Number(pt.phi.toFixed(1)), psiDeg: Number(pt.psi.toFixed(1)) },
      })
    }

    // 3. Cryo-EM Q-score & unmodeled density peaks (when a map is loaded)
    const mapLoaded = !!useMapStore.getState().info
    if (mapLoaded) {
      const qs = useQScoreStore.getState()
      const qReport = qs.report && qs.report.structureId === activeId
        ? qs.report
        : await computeQScoreReport(activeId)
      if (qReport) {
        summary.meanQScore = Number(qReport.meanQ.toFixed(3))
        summary.danglingSidechains = qReport.danglingCount
        summary.unmodeledPeaks = qReport.peaks.length

        for (const r of qReport.residues.filter((x) => x.danglingSidechain).slice(0, 4)) {
          const atoms = residueAtomRange(data, r.resIdx)
          rawIssues.push({
            id: `q_dang_${r.resIdx}`,
            kind: 'qscore-dangling',
            severity: 'P1',
            category: 'refine',
            score: 86 + (0.25 - (r.sidechainQ ?? 0)) * 20,
            title: `Dangling sidechain (${r.label})`,
            detail: `Backbone Q=${r.backboneQ?.toFixed(2) ?? 'n/a'} vs Sidechain Q=${r.sidechainQ?.toFixed(2) ?? 'n/a'} (mean Q=${r.qScore.toFixed(2)}). Check density support or truncate occupancy.`,
            anchorLabel: r.label,
            anchorPos: r.center,
            atomIndices: atoms,
            metrics: { qScore: Number(r.qScore.toFixed(3)), backboneQ: Number((r.backboneQ ?? 0).toFixed(3)), sidechainQ: Number((r.sidechainQ ?? 0).toFixed(3)) },
          })
        }
        for (const r of qReport.worstResidues.filter((x) => x.qScore < adaptiveThresholds.residueLowQ).slice(0, 4)) {
          const atoms = residueAtomRange(data, r.resIdx)
          rawIssues.push({
            id: `q_low_${r.resIdx}`,
            kind: 'qscore-low',
            severity: r.qScore < adaptiveThresholds.residueCriticalQ ? 'P0' : 'P1',
            category: 'issue',
            score: 88 + (adaptiveThresholds.residueLowQ - r.qScore) * 30,
            title: `Low Q-score fit (${r.label}: Q=${r.qScore.toFixed(2)})`,
            detail: `Residue Q-score ${r.qScore.toFixed(2)} falls below adaptive gate ${adaptiveThresholds.residueLowQ.toFixed(2)} (map mean ${qReport.meanQ.toFixed(2)}).`,
            anchorLabel: r.label,
            anchorPos: r.center,
            atomIndices: atoms,
            metrics: {
              qScore: Number(r.qScore.toFixed(3)),
              mapMeanQ: Number(qReport.meanQ.toFixed(3)),
              gateQ: adaptiveThresholds.residueLowQ,
            },
          })
        }
        for (const pk of qReport.peaks.filter((p) => p.sigma >= 4.0).slice(0, 2)) {
          rawIssues.push({
            id: `peak_${pk.id}`,
            kind: 'density-peak',
            severity: 'P1',
            category: 'hotspot',
            score: 76 + pk.sigma * 2,
            title: `Unmodeled density peak (${pk.sigma.toFixed(1)}σ)`,
            detail: `Positive residual peak at ${pk.sigma.toFixed(1)}σ near ${pk.nearestResidue} (${pk.nearestDistA.toFixed(1)} Å). Candidate water, ion, or unmodeled ligand.`,
            anchorLabel: `Peak#${pk.id} near ${pk.nearestResidue}`,
            anchorPos: [pk.x, pk.y, pk.z],
            atomIndices: [],
            metrics: { sigma: Number(pk.sigma.toFixed(2)), nearestDistA: Number(pk.nearestDistA.toFixed(2)) },
          })
        }
      }
    } else {
      summary.meanQScore = null
    }

    // 4. v7.0-A 膜蛋白胶束界面带降权守卫与 OOD 边界摘要
    let attenuatedBeltIssues = 0
    if (resolvedRegime === 'membrane' && activeMemFit) {
      for (let i = 0; i < rawIssues.length; i++) {
        const res = attenuateMembraneBeltIssue(rawIssues[i], activeMemFit)
        if (res.attenuated) {
          rawIssues[i] = res.issue
          attenuatedBeltIssues++
        }
      }
    }
    const meanQVal = typeof summary.meanQScore === 'number' ? summary.meanQScore : null
    const deltaQ = meanQVal !== null && adaptiveThresholds.expectedQ !== null
      ? Math.round((meanQVal - adaptiveThresholds.expectedQ) * 1000) / 1000
      : null
    const locResSpanA = locRes.active ? Math.max(0, locRes.p95A - locRes.p5A) : null
    calibration = {
      regime: resolvedRegime,
      resolutionA: adaptiveThresholds.resolutionA,
      resolutionSource,
      expectedQScore: adaptiveThresholds.expectedQ,
      deltaQ,
      warnThresholdQ: adaptiveThresholds.warnMeanQ,
      failThresholdQ: adaptiveThresholds.failMeanQ,
      residueLowThresholdQ: adaptiveThresholds.residueLowQ,
      attenuatedBeltIssues,
      locResAdjustedIssues: 0,
      oodWarnings: collectOodWarnings({
        mapLoaded,
        resolutionA: adaptiveThresholds.resolutionA,
        attenuatedBeltIssues,
        locResSpanA,
      }),
    }
  } else {
    // MedChem profile: Water/Metal QC + Docking Clashes + Multi-Ligand SAR Activity Cliff
    const wm = analyzeWaterAndMetals(activeId, data)
    const badMetals = wm.metalSites.filter((m) => m.status === 'bad')
    const warnMetals = wm.metalSites.filter((m) => m.status === 'warn')
    summary.metalSites = wm.metalSites.length
    summary.badMetalSites = badMetals.length
    summary.bridgingWaters = wm.bridgingWaters.length

    for (const m of [...badMetals, ...warnMetals].slice(0, 3)) {
      rawIssues.push({
        id: `metal_${m.metalAtomIndex}`,
        kind: 'metal-bad',
        severity: m.status === 'bad' ? 'P0' : 'P1',
        category: 'issue',
        score: m.status === 'bad' ? 94 : 74,
        title: `Metal geometry ${m.status.toUpperCase()} (${m.label})`,
        detail: `${m.element} CN=${m.coordinationNumber} (${m.geometry}), mean dist ${m.meanDistance.toFixed(2)} Å vs ideal ${m.idealDistance.toFixed(2)} Å, angle err ${m.meanAngleErrorDeg.toFixed(1)}°.`,
        anchorLabel: m.label,
        anchorPos: m.pos,
        atomIndices: m.shellAtomIndices,
        metrics: { cn: m.coordinationNumber, meanDistA: Number(m.meanDistance.toFixed(2)), angleErrDeg: Number(m.meanAngleErrorDeg.toFixed(1)) },
      })
    }

    const dockState = useDockingStore.getState()
    const activePose = dockState.poses[dockState.activeIndex]
    const clashCount = activePose?.clashes.length ?? 0
    const hbondCount = activePose?.hbonds.length ?? 0
    summary.dockingPoseCount = dockState.poses.length
    summary.activePoseClashes = clashCount
    if (activePose && clashCount > 0) {
      const center = structureCenter(data)
      rawIssues.push({
        id: `dock_clash_${dockState.activeIndex}`,
        kind: 'docking-clash',
        severity: clashCount >= 3 ? 'P0' : 'P1',
        category: 'issue',
        score: 85 + clashCount * 4,
        title: `Docking pose steric clashes (${activePose.title}: ${clashCount})`,
        detail: `Active pose ${activePose.title} has ${clashCount} receptor clashes, ${hbondCount} H-bonds, affinity ${activePose.affinityKcal ?? 'n/a'} kcal/mol.`,
        anchorLabel: activePose.title,
        anchorPos: center,
        atomIndices: [],
        metrics: { clashCount, hbondCount },
      })
    }

    // Multi-Ligand SAR IFP & Activity Cliff（仅复用当前激活受体结构的缓存报告，防止切结构跨索引错配）
    const sarStore = useSarWorkbenchStore.getState()
    const sarRep = (sarStore.report && sarStore.report.receptorId === activeId)
      ? sarStore.report
      : (await sarStore.run())
    if (sarRep && sarRep.ligands.length >= 2) {
      summary.sarLigands = sarRep.ligands.length
      summary.sarPocketResidues = sarRep.residues.length
      const diff = computeSarCliffDiff(sarRep, sarStore.refIndex, sarStore.cmpIndex)
      if (diff && (diff.gained.length > 0 || diff.lost.length > 0 || diff.newlyDisplacedWaters.length > 0)) {
        const firstRes = sarRep.residues[0]
        const rc = firstRes ? residueCenterAndB(data, firstRes.resIdx) : { pos: structureCenter(data), bfactor: 0, atoms: [], label: sarRep.receptorName }
        const cliffSeverity: AnnotationSeverity =
          (diff.deltaPic50 !== null && Math.abs(diff.deltaPic50) >= 1.0) || diff.lost.length >= 2 ? 'P1' : 'info'
        rawIssues.push({
          id: `sar_cliff_${sarStore.refIndex}_${sarStore.cmpIndex}`,
          kind: 'sar-cliff',
          severity: cliffSeverity,
          category: 'hotspot',
          score: cliffSeverity === 'P1' ? 82 : 62,
          title: `SAR Cliff: ${diff.refName} → ${diff.cmpName}`,
          detail: [
            diff.deltaPic50 !== null ? `ΔpIC50=${diff.deltaPic50 >= 0 ? '+' : ''}${diff.deltaPic50}` : null,
            diff.gained.length ? `Gained: ${diff.gained.slice(0, 3).map((g) => `${g.residueLabel}[${g.types.join('+')}]`).join(', ')}` : null,
            diff.lost.length ? `Lost: ${diff.lost.slice(0, 3).map((l) => `${l.residueLabel}[${l.types.join('+')}]`).join(', ')}` : null,
            diff.newlyDisplacedWaters.length ? `Displaced HOH: ${diff.newlyDisplacedWaters.join(', ')}` : null,
          ].filter(Boolean).join(' · '),
          anchorLabel: rc.label,
          anchorPos: rc.pos,
          anchorBfactor: rc.bfactor,
          atomIndices: rc.atoms,
          metrics: {
            gainedCount: diff.gained.length,
            lostCount: diff.lost.length,
            displacedWaters: diff.newlyDisplacedWaters.length,
            ...(diff.deltaPic50 !== null ? { deltaPic50: diff.deltaPic50 } : {}),
          },
        })
      }
    }

    // Baseline steric clash guard when no docking/SAR issues surfaced
    if (rawIssues.length === 0) {
      const clash = computeClashReport(data)
      summary.clashscore = Number(clash.clashscore.toFixed(2))
      for (const c of clash.clashes.slice(0, 3)) {
        if (c.overlap < 0.6) continue
        const atoms = Array.from(new Set([...residueAtomRange(data, c.resIdxA), ...residueAtomRange(data, c.resIdxB)]))
        rawIssues.push({
          id: `mc_clash_${c.atomA}_${c.atomB}`,
          kind: 'clash',
          severity: c.overlap >= 0.75 ? 'P0' : 'P1',
          category: 'issue',
          score: 78 + c.overlap * 20,
          title: `Pocket steric clash (${c.overlap.toFixed(2)} Å)`,
          detail: `${c.chainA}:${c.resNameA}${c.resSeqA}.${c.atomNameA} ↔ ${c.chainB}:${c.resNameB}${c.resSeqB}.${c.atomNameB} (dist ${c.dist.toFixed(2)} Å).`,
          anchorLabel: `${c.chainA}:${c.resNameA}${c.resSeqA}`,
          anchorPos: [(c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, (c.a[2] + c.b[2]) / 2],
          atomIndices: atoms,
          metrics: { overlapA: Number(c.overlap.toFixed(2)), distA: Number(c.dist.toFixed(2)) },
        })
      }
    }
  }

  const topIssues = rankAndTruncateAutoQcIssues(rawIssues, AUTO_QC_MAX_PINS)
  const verdict = computeAutoQcVerdict(profile, summary, topIssues, adaptiveThresholds)

  // 清除旧的 Auto-QC 草稿并写入新的 Top-5 Draft 态 3D 证据便签
  const annStore = useAnnotationStore.getState()
  annStore.clearAutoQcDrafts()
  const draftPinIds: string[] = []
  for (const issue of topIssues) {
    const pin = annStore.addDraftPinAt({
      structureId: activeId,
      structureName: entry.name,
      anchorLabel: issue.anchorLabel,
      anchorPos: issue.anchorPos,
      anchorBfactor: issue.anchorBfactor,
      atomIndices: issue.atomIndices,
      title: issue.title,
      body: issue.detail,
      category: issue.category,
      severity: issue.severity,
      source: 'autoqc',
      metrics: issue.metrics,
      author: `Auto-QC (${profile})`,
    })
    draftPinIds.push(pin.id)
  }

  const receipt: AutoQcReceiptV1 = {
    format: 'molvision-autoqc',
    version: 1,
    profile,
    structureId: activeId,
    structureName: entry.name,
    verdict,
    generatedAt: new Date().toISOString(),
    ms: Math.round(performance.now() - t0),
    summary,
    ...(calibration ? { calibration } : {}),
    totalDetected: rawIssues.length,
    topIssues,
    draftPinIds,
  }

  useAutoQcStore.getState().setReceipt(receipt)
  return receipt
}

interface AutoQcState {
  running: boolean
  receipt: AutoQcReceiptV1 | null
  resolutionOverrideA: number | null
  regimeOverride: QcRegimeInput
  setReceipt: (r: AutoQcReceiptV1 | null) => void
  setCalibrationOptions: (opts: { resolutionOverrideA?: number | null; regimeOverride?: QcRegimeInput }) => void
  run: (profile: AutoQcProfile, options?: AutoQcRunOptions) => Promise<AutoQcReceiptV1 | null>
  clear: () => void
}

export const useAutoQcStore = create<AutoQcState>()((set) => ({
  running: false,
  receipt: null,
  resolutionOverrideA: null,
  regimeOverride: 'auto',
  setReceipt: (receipt) => set({ receipt }),
  setCalibrationOptions: (opts) =>
    set((s) => ({
      resolutionOverrideA: opts.resolutionOverrideA !== undefined ? opts.resolutionOverrideA : s.resolutionOverrideA,
      regimeOverride: opts.regimeOverride !== undefined ? opts.regimeOverride : s.regimeOverride,
    })),
  run: async (profile, options) => {
    set({ running: true })
    try {
      const receipt = await runAutoQc(profile, options)
      set({ running: false, receipt })
      return receipt
    } catch {
      set({ running: false })
      return null
    }
  },
  clear: () => {
    useAnnotationStore.getState().clearAutoQcDrafts()
    set({ receipt: null })
  },
}))

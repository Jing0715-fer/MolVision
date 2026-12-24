import { describe, expect, test } from 'bun:test'
import {
  adjustIssueForLocalResolution,
  attenuateMembraneBeltIssue,
  collectOodWarnings,
  computeAdaptiveThresholds,
  expectedQScoreForResolution,
  isPointInMembraneBelt,
  LEGACY_CRYOEM_THRESHOLDS,
  parseAutoQcCliOptions,
} from '../qc-calibration'
import { computeAutoQcVerdict, type AutoQcIssue } from '../auto-qc'

function makeQIssue(overrides: Partial<AutoQcIssue> = {}): AutoQcIssue {
  return {
    id: 'q_low_1',
    kind: 'qscore-low',
    severity: 'P0',
    category: 'issue',
    score: 92,
    title: 'Low Q-score fit',
    detail: 'Residue Q-score below gate.',
    anchorLabel: 'A:TRP120',
    anchorPos: [0, 0, 14],
    atomIndices: [1, 2],
    metrics: { qScore: 0.22 },
    ...overrides,
  }
}

describe('v7.0-A Pintilie resolution-adaptive Q-score calibration', () => {
  test('expectedQScoreForResolution is strictly monotonic decreasing across 1.5–6.0 Å', () => {
    const resList = [1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 6.0]
    const qs = resList.map((r) => expectedQScoreForResolution(r))
    for (let i = 1; i < qs.length; i++) {
      expect(qs[i]).toBeLessThan(qs[i - 1])
    }
    expect(expectedQScoreForResolution(2.0)).toBeCloseTo(0.72, 2)
    expect(expectedQScoreForResolution(3.0)).toBeCloseTo(0.55, 2)
    expect(expectedQScoreForResolution(4.0)).toBeCloseTo(0.34, 2)
  })

  test('computeAdaptiveThresholds falls back identically to v6.1 legacy thresholds when resolution is null', () => {
    const t = computeAdaptiveThresholds(null, 'soluble')
    expect(t).toEqual(LEGACY_CRYOEM_THRESHOLDS)
  })

  test('prevents false-positive fail on 4.2 Å Cryo-EM map and tightens gate on 2.0 Å high-res map', () => {
    // 4.2 Å map with meanQ=0.22 (near expected ~0.30) should NOT fail under adaptive gate
    const tLow = computeAdaptiveThresholds(4.2, 'soluble')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 4.5, ramaOutlierPct: 0.3, meanQScore: 0.22 }, [], tLow)).toBe('pass')
    // Same meanQ=0.22 under legacy fixed thresholds would have falsely failed
    expect(computeAutoQcVerdict('cryoem', { clashscore: 4.5, ramaOutlierPct: 0.3, meanQScore: 0.22 }, [])).toBe('fail')

    // 2.0 Å high-res map with meanQ=0.45 (far below expected 0.72) MUST fail under adaptive gate
    const tHigh = computeAdaptiveThresholds(2.0, 'soluble')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 2.0, ramaOutlierPct: 0.1, meanQScore: 0.45 }, [], tHigh)).toBe('fail')

    // Membrane regime provides 0.04 micelle belt allowance compared to soluble at same resolution
    const tMem = computeAdaptiveThresholds(3.5, 'membrane')
    const tSol = computeAdaptiveThresholds(3.5, 'soluble')
    expect(tMem.warnMeanQ).toBeLessThan(tSol.warnMeanQ)
    expect(tMem.failMeanQ).toBeLessThan(tSol.failMeanQ)
  })
})

describe('v7.0-A Membrane belt & LocRes OOD guards', () => {
  const fit = {
    center: [0, 0, 0] as [number, number, number],
    normal: [0, 0, 1] as [number, number, number],
    thickness: 30, // halfH = 15, belt zone = [10, 21] Å
  }

  test('identifies membrane interface belt and attenuates Q-score issues without weakening steric clashes', () => {
    expect(isPointInMembraneBelt([0, 0, 15], fit)).toBe(true)
    expect(isPointInMembraneBelt([0, 0, 0], fit)).toBe(false)
    expect(isPointInMembraneBelt([0, 0, 30], fit)).toBe(false)

    const qIssue = makeQIssue({ anchorPos: [0, 0, 14], severity: 'P0', score: 90 })
    const resQ = attenuateMembraneBeltIssue(qIssue, fit)
    expect(resQ.attenuated).toBe(true)
    expect(resQ.issue.severity).toBe('P1')
    expect(resQ.issue.score).toBeLessThan(90)
    expect(resQ.issue.metrics.membraneBelt).toBe(1)

    const clashIssue = makeQIssue({ kind: 'clash', anchorPos: [0, 0, 14], severity: 'P0', score: 95 })
    const resClash = attenuateMembraneBeltIssue(clashIssue, fit)
    expect(resClash.attenuated).toBe(false)
    expect(resClash.issue.severity).toBe('P0')
  })

  test('adjustIssueForLocalResolution downgrades flexible peripheral loop Q-score alerts when within local expected range', () => {
    // Global 3.0 Å map, local flexible loop at 4.8 Å (expected Q ≈ 0.208); residue Q=0.14 is reasonable locally
    const issue = makeQIssue({ severity: 'P0', score: 90, metrics: { qScore: 0.14 } })
    const adj = adjustIssueForLocalResolution(issue, 4.8, 3.0)
    expect(adj.adjusted).toBe(true)
    expect(adj.issue.severity).toBe('P1')
    expect(adj.issue.score).toBeLessThan(90)
    expect(adj.issue.metrics.localResA).toBe(4.8)

    // In high-res core (local 2.8 Å), Q=0.14 is truly bad -> NOT downgraded
    const core = adjustIssueForLocalResolution(issue, 2.8, 3.0)
    expect(core.adjusted).toBe(false)
    expect(core.issue.severity).toBe('P0')
  })

  test('collectOodWarnings & parseAutoQcCliOptions handle structured OOD codes and CLI flags', () => {
    const w = collectOodWarnings({
      mapLoaded: false,
      resolutionA: 4.6,
      attenuatedBeltIssues: 2,
      locResSpanA: 2.5,
    })
    expect(w).toEqual(['no-density-map', 'very-low-res-regime', 'membrane-belt-attenuated', 'locres-heterogeneous'])

    expect(parseAutoQcCliOptions(['res=3.8', 'membrane'])).toEqual({ resolutionA: 3.8, regime: 'membrane' })
    expect(parseAutoQcCliOptions(['--resolution=4.2A', '--soluble'])).toEqual({ resolutionA: 4.2, regime: 'soluble' })
    expect(parseAutoQcCliOptions(['3.2'])).toEqual({ resolutionA: 3.2 })
  })
})

import { describe, expect, test } from 'bun:test'
import {
  AUTO_QC_MAX_PINS,
  computeAutoQcVerdict,
  rankAndTruncateAutoQcIssues,
  type AutoQcIssue,
} from '../auto-qc'

function makeIssue(overrides: Partial<AutoQcIssue> & { id: string }): AutoQcIssue {
  return {
    kind: 'clash',
    severity: 'P1',
    category: 'issue',
    score: 70,
    title: overrides.id,
    detail: 'detail',
    anchorLabel: `A:ALA${overrides.id}`,
    anchorPos: [0, 0, 0],
    atomIndices: [],
    metrics: {},
    ...overrides,
  }
}

describe('v6.1-A deterministic Auto-QC ranking & verdict', () => {
  test('ranks P0 > P1 > info, deduplicates same kind+anchor, and hard-caps at Top-5', () => {
    const raw: AutoQcIssue[] = [
      makeIssue({ id: '1', severity: 'info', score: 99, anchorLabel: 'A:GLY10' }),
      makeIssue({ id: '2', severity: 'P1', score: 85, anchorLabel: 'A:ASP20' }),
      makeIssue({ id: '3', severity: 'P0', score: 80, anchorLabel: 'A:TYR30' }),
      makeIssue({ id: '4', severity: 'P0', score: 95, anchorLabel: 'A:HIS40' }),
      // Duplicate kind + anchorLabel should be dropped in favor of higher score
      makeIssue({ id: '4_dup', severity: 'P0', score: 75, anchorLabel: 'A:HIS40' }),
      makeIssue({ id: '5', severity: 'P1', score: 90, anchorLabel: 'A:LYS50' }),
      makeIssue({ id: '6', severity: 'P1', score: 72, anchorLabel: 'A:LEU60' }),
      makeIssue({ id: '7', severity: 'P1', score: 68, anchorLabel: 'A:VAL70' }),
    ]
    const top = rankAndTruncateAutoQcIssues(raw)
    expect(top.length).toBe(AUTO_QC_MAX_PINS)
    expect(top.map((i) => i.id)).toEqual(['4', '3', '5', '2', '6'])
  })

  test('cryoem verdict deterministically classifies fail / warn / pass', () => {
    expect(computeAutoQcVerdict('cryoem', { clashscore: 3.2, ramaOutlierPct: 0.1, meanQScore: 0.55 }, [])).toBe('pass')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 9.5, ramaOutlierPct: 0.2, meanQScore: 0.50 }, [])).toBe('warn')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 16.0, ramaOutlierPct: 0.2, meanQScore: 0.50 }, [])).toBe('fail')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 2.0, ramaOutlierPct: 0.0, meanQScore: 0.20 }, [])).toBe('fail')
    expect(computeAutoQcVerdict('cryoem', { clashscore: 2.0, ramaOutlierPct: 0.0, meanQScore: 0.60 }, [makeIssue({ id: 'p0', severity: 'P0' })])).toBe('fail')
  })

  test('medchem verdict deterministically classifies fail / warn / pass', () => {
    expect(computeAutoQcVerdict('medchem', { badMetalSites: 0, activePoseClashes: 0 }, [])).toBe('pass')
    expect(computeAutoQcVerdict('medchem', { badMetalSites: 0, activePoseClashes: 1 }, [])).toBe('warn')
    expect(computeAutoQcVerdict('medchem', { badMetalSites: 1, activePoseClashes: 0 }, [])).toBe('fail')
    expect(computeAutoQcVerdict('medchem', { badMetalSites: 0, activePoseClashes: 3 }, [])).toBe('fail')
  })
})

describe('v6.1-C SDF SD-tag activity & affinity extraction', () => {
  test('extracts DockingScore, IC50_nM / IC50_uM and computes pIC50 automatically', async () => {
    const { extractSdfProperties } = await import('../docking')
    const linesNm = [
      '> <DockingScore>',
      '-9.45',
      '',
      '> <IC50_nM>',
      '10',
      '',
    ]
    const r1 = extractSdfProperties(linesNm)
    expect(r1.affinityKcal).toBe(-9.45)
    expect(r1.ic50nM).toBe(10)
    expect(r1.pIC50).toBe(8)

    const linesUm = [
      '> <Vina_Affinity>',
      '-7.20',
      '',
      '> <IC50_uM>',
      '1.0',
      '',
    ]
    const r2 = extractSdfProperties(linesUm)
    expect(r2.affinityKcal).toBe(-7.2)
    expect(r2.ic50nM).toBe(1000)
    expect(r2.pIC50).toBe(6)
  })
})

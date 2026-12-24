import { describe, expect, it } from 'bun:test'
import { parseStructure } from '../parser'
import { classifyRama } from '../rama'
import { computeClashReport } from '../clash'
import { computeBfactorProfile } from '../bfactor-profile'
import { computeStructurePlddtSummary, detectPaeDomains, parsePaeJson } from '../pae'
import { buildLocResMapData, sampleLocResAtWorld } from '../locres'
import type { Ccp4Map } from '../ccp4'

describe('MolProbity validation (Ramachandran & Clashscore)', () => {
  it('classifies canonical alpha-helix, beta-sheet, and outlier angles', () => {
    expect(classifyRama(-60, -45, 'ALA')).toBe(0)
    expect(classifyRama(-120, 130, 'VAL')).toBe(0)
    expect(classifyRama(90, -150, 'ALA')).toBe(2)
  })

  it('detects severe non-bonded steric clash while excluding bonded neighbors', () => {
    const clashPdb = [
      'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CA  ALA B   1       1.200   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n')
    const data = parseStructure(clashPdb, 'clash', 'pdb', 'clash')
    const report = computeClashReport(data, { overlapCutoff: 0.4 })
    expect(report.clashes.length).toBeGreaterThanOrEqual(1)
    expect(report.severeCount).toBeGreaterThanOrEqual(1)
  })
})

describe('B-factor / pLDDT & PAE regression checks', () => {
  it('reads AtomData.bfactors cleanly in both B-factor profile and PAE pLDDT summary', () => {
    const lines: string[] = []
    for (let i = 1; i <= 15; i++) {
      const b = i <= 10 ? 92.5 : 45.0
      lines.push(
        `ATOM  ${String(i).padStart(5)}  CA  ALA A${String(i).padStart(4)}    ${(i * 3.8).toFixed(3).padStart(8)}   0.000   0.000  1.00${b.toFixed(2).padStart(6)}           C`,
      )
    }
    lines.push('END')
    const data = parseStructure(lines.join('\n'), 'AF-P00001', 'pdb', 'af-test')

    const prof = computeBfactorProfile(data)
    expect(prof.mode).toBe('plddt')
    expect(prof.points.length).toBe(15)
    expect(prof.bands.veryHigh).toBe(10)
    expect(prof.bands.veryLow).toBe(5)

    const plddt = computeStructurePlddtSummary(data)
    expect(plddt).not.toBeNull()
    expect(plddt!.count).toBe(15)
    expect(plddt!.veryHighPct).toBeCloseTo((10 / 15) * 100, 0)
    expect(plddt!.veryLowPct).toBeCloseTo((5 / 15) * 100, 0)
  })

  it('parses AF3 PAE matrix and recovers 2 rigid domains', () => {
    const n = 40
    const pae = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => ((i < 20) === (j < 20) ? 2.0 : 24.0)),
    )
    const chainIds = Array.from({ length: n }, (_, i) => (i < 20 ? 'A' : 'B'))
    const mat = parsePaeJson({ pae, iptm: 0.72, ptm: 0.85, ranking_score: 0.75, token_chain_ids: chainIds }, 'af3-test')
    expect(mat.length).toBe(n)
    expect(mat.confidence?.sourceKind).toBe('af3')
    const doms = detectPaeDomains(mat, 6.0, 10)
    expect(doms.length).toBe(2)
  })
})

describe('Cryo-EM Local Resolution (Ccp4Map orthoCcP4/fracOrigin regression)', () => {
  it('derives origin and voxel spacing from Ccp4Map and interpolates world coordinates', () => {
    const data = new Float32Array(8).fill(3.2)
    const mockMap: Ccp4Map = {
      dims: [2, 2, 2],
      origDims: [2, 2, 2],
      downsample: 1,
      data,
      fracOrigin: [0.5, 0.5, 0.5],
      fracStep: [0.5, 0.5, 0.5],
      cell: [10, 10, 10, 90, 90, 90],
      mean: 3.2,
      rms: 0.1,
      min: 3.2,
      max: 3.2,
      spaceGroup: 1,
      orthoCcP4: [10, 0, 0, 0, 10, 0, 0, 0, 10],
    }
    const lr = buildLocResMapData(mockMap, 'test-locres.mrc')
    expect(lr.origin).toEqual([5, 5, 5])
    expect(lr.voxel).toEqual([5, 5, 5])
    expect(sampleLocResAtWorld(lr, 7.5, 7.5, 7.5)).toBeCloseTo(3.2, 4)
  })
})

import { describe, expect, test } from 'bun:test'
import {
  buildRevisionDiffHunks,
  classifyResidueDiff,
  type RevisionResidueDiff,
} from '../revision-diff'

function makeRes(overrides: Partial<RevisionResidueDiff> & { resSeq: number }): RevisionResidueDiff {
  return {
    chainId: 'A',
    resName: 'ALA',
    label: `A:ALA${overrides.resSeq}`,
    baseResIdx: overrides.resSeq,
    headResIdx: overrides.resSeq,
    caShiftA: 0.2,
    maxHeavyShiftA: 0.3,
    deltaB: 0,
    clashBase: 0,
    clashHead: 0,
    ramaBase: 0,
    ramaHead: 0,
    centerHead: [0, 0, 0],
    headAtoms: [overrides.resSeq],
    ...overrides,
  }
}

describe('v6.2-A 3D Revision Diff classification & hunk aggregation', () => {
  test('classifies regressed > fixed > moved deterministically', () => {
    expect(classifyResidueDiff(makeRes({ resSeq: 10, clashBase: 0.1, clashHead: 0.7 }))).toBe('regressed')
    expect(classifyResidueDiff(makeRes({ resSeq: 11, ramaBase: 0, ramaHead: 2 }))).toBe('regressed')
    expect(classifyResidueDiff(makeRes({ resSeq: 12, clashBase: 0.8, clashHead: 0.2 }))).toBe('fixed')
    expect(classifyResidueDiff(makeRes({ resSeq: 13, ramaBase: 2, ramaHead: 0 }))).toBe('fixed')
    expect(classifyResidueDiff(makeRes({ resSeq: 14, caShiftA: 1.4, maxHeavyShiftA: 2.1 }))).toBe('moved')
    expect(classifyResidueDiff(makeRes({ resSeq: 15, caShiftA: 0.3, maxHeavyShiftA: 0.5 }))).toBeNull()
  })

  test('merges contiguous same-kind residues into PR hunks and sorts regressed > fixed > moved', () => {
    const items: RevisionResidueDiff[] = [
      makeRes({ resSeq: 50, caShiftA: 1.8, maxHeavyShiftA: 2.4 }),
      makeRes({ resSeq: 51, caShiftA: 1.5, maxHeavyShiftA: 2.0 }),
      makeRes({ resSeq: 20, clashBase: 0.85, clashHead: 0.1, maxHeavyShiftA: 1.1 }),
      makeRes({ resSeq: 30, clashBase: 0.0, clashHead: 0.72, maxHeavyShiftA: 1.6 }),
      makeRes({ resSeq: 31, ramaBase: 1, ramaHead: 2, maxHeavyShiftA: 1.2 }),
    ]
    const hunks = buildRevisionDiffHunks(items, 1.0)
    expect(hunks.length).toBe(3)
    expect(hunks.map((h) => h.kind)).toEqual(['regressed', 'fixed', 'moved'])
    expect(hunks[0].residueCount).toBe(2)
    expect(hunks[0].startSeq).toBe(30)
    expect(hunks[0].endSeq).toBe(31)
    expect(hunks[2].residueCount).toBe(2)
  })
})

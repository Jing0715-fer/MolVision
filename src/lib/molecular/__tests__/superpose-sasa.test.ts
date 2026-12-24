import { describe, expect, it } from 'bun:test'
import { parseStructure } from '../parser'
import { alignSequences, rigidFit } from '../superpose'
import { atomVDWRadius, computeSasa } from '../sasa'

describe('Superposition (NW + Horn quaternion Kabsch)', () => {
  it('aligns homologous sequences with gap penalty', () => {
    const res = alignSequences('ACDEFGHIK', 'ACDFGHIK')
    expect(res.pairs.length).toBe(8)
    expect(res.score).toBeGreaterThan(0)
  })

  it('recovers exact 0 RMSD under known 3D rotation + translation', () => {
    const P: number[][] = [
      [1.2, 0.4, -0.8],
      [3.5, 1.1, 0.2],
      [4.1, 3.7, 1.5],
      [2.0, 4.9, 3.1],
      [-0.5, 2.8, 2.2],
      [0.8, -1.2, 4.0],
    ]
    const theta = Math.PI / 3
    const c = Math.cos(theta)
    const s = Math.sin(theta)
    const Q = P.map(([x, y, z]) => [
      x * c - y * s + 12.5,
      x * s + y * c - 7.3,
      z + 4.1,
    ])
    const fit = rigidFit(P, Q)
    expect(fit).not.toBeNull()
    expect(fit!.rmsd).toBeLessThan(1e-4)
  })
})

describe('Shrake-Rupley SASA', () => {
  it('matches analytical sphere surface area 4*pi*(r+probe)^2 for an isolated atom', () => {
    const singlePdb = 'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C\nEND\n'
    const data = parseStructure(singlePdb, 'single', 'pdb', 'single')
    const probe = 1.4
    const { perAtom, stats } = computeSasa(data, { probe, nPoints: 256 })
    const r = atomVDWRadius('C') + probe
    const expected = 4 * Math.PI * r * r
    expect(Math.abs(perAtom[0] - expected)).toBeLessThan(expected * 0.02)
    expect(Math.abs(stats.total - expected)).toBeLessThan(expected * 0.02)
  })

  it('reduces total SASA when two atoms are placed close together', () => {
    const farPdb = [
      'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CA  ALA A   2      20.000   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n')
    const nearPdb = [
      'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CA  ALA A   2       2.500   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n')
    const sFar = computeSasa(parseStructure(farPdb, 'far', 'pdb', 'far')).stats.total
    const sNear = computeSasa(parseStructure(nearPdb, 'near', 'pdb', 'near')).stats.total
    expect(sNear).toBeLessThan(sFar * 0.85)
  })
})

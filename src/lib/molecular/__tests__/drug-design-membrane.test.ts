import { describe, expect, it } from 'bun:test'
import { parseStructure } from '../parser'
import { parseDockingFile } from '../docking'
import { analyzeGlycans } from '../glycans'
import { fitMembranePlane } from '../membrane-fit'

const MINI_SDF = [
  'pose_1',
  '  MolVision',
  '',
  '  2  1  0  0  0  0  0  0  0  0999 V2000',
  '    2.0000    0.0000    3.0000 C   0  0  0  0  0  0  0  0  0  0  0  0',
  '    3.4000    0.0000    3.0000 O   0  0  0  0  0  0  0  0  0  0  0  0',
  '  1  2  1  0  0  0  0',
  'M  END',
  '> <SCORE>',
  '-8.4',
  '$$$$',
].join('\n')

const GLYCAN_PDB = [
  'ATOM      1  N   ASN A  10       0.000   0.000   0.000  1.00 20.00           N',
  'ATOM      2  CA  ASN A  10       1.450   0.000   0.000  1.00 20.00           C',
  'ATOM      3  ND2 ASN A  10       3.200   0.000   0.000  1.00 20.00           N',
  'HETATM    4  C1  NAG A 201       4.650   0.000   0.000  1.00 25.00           C',
  'HETATM    5  O4  NAG A 201       6.800   0.000   0.000  1.00 25.00           O',
  'HETATM    6  C1  NAG A 202       8.200   0.000   0.000  1.00 28.00           C',
  'HETATM    7  O4  NAG A 202      10.200   0.000   0.000  1.00 28.00           O',
  'HETATM    8  C1  BMA A 203      11.600   0.000   0.000  1.00 30.00           C',
  'END',
].join('\n')

function buildSyntheticBetaBarrelPdb(): string {
  // 8-strand transmembrane beta-barrel aligned along the Z axis:
  // Hydrophobic lipid-facing core |z| <= 12 Å, Trp/Tyr aromatic girdles at |z| ~ 13 Å, polar caps at |z| > 15 Å
  const lines: string[] = []
  let serial = 1
  let resSeq = 1
  const nStrands = 8
  const radius = 9.0
  for (let s = 0; s < nStrands; s++) {
    const phi = (s / nStrands) * Math.PI * 2
    for (let k = -6; k <= 6; k++) {
      const z = k * 3.0
      const absZ = Math.abs(z)
      let resName = 'LEU'
      if (absZ >= 14.5) resName = 'ASP'
      else if (absZ >= 11.5) resName = k > 0 ? 'TRP' : 'TYR'
      else resName = (k + s) % 2 === 0 ? 'LEU' : 'THR'
      const x = Math.cos(phi) * radius
      const y = Math.sin(phi) * radius
      lines.push(
        `ATOM  ${String(serial++).padStart(5)}  CA  ${resName} A${String(resSeq++).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00           C`,
      )
    }
  }
  lines.push('END')
  return lines.join('\n')
}

describe('Docking, Glycans & Beta-barrel Membrane Fit', () => {
  it('parses multi-pose SDF and scores against receptor', () => {
    const recPdb = [
      'ATOM      1  N   SER A   1       3.400   0.000   0.000  1.00 20.00           N',
      'ATOM      2  CA  SER A   1       2.000   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n')
    const rec = parseStructure(recPdb, 'rec', 'pdb', 'rec')
    const poses = parseDockingFile('poses.sdf', MINI_SDF, rec)
    expect(poses.length).toBe(1)
    expect(poses[0].atoms.length).toBe(2)
    expect(poses[0].hbonds.length).toBeGreaterThanOrEqual(1)
    expect(poses[0].clashes.length).toBe(0)
  })

  it('detects N-linked ASN-NAG-NAG-BMA glycan tree topology', () => {
    const data = parseStructure(GLYCAN_PDB, 'glyc', 'pdb', 'glyc')
    const report = analyzeGlycans('glyc', data)
    expect(report.nodes.length).toBe(3)
    expect(report.trees.length).toBe(1)
    expect(report.trees[0].linkageType).toBe('N-linked')
  })

  it('aligns transmembrane beta-barrel membrane normal close to the barrel axis (1PHO regression)', () => {
    const data = parseStructure(buildSyntheticBetaBarrelPdb(), 'barrel', 'pdb', 'barrel')
    for (const r of data.residues) r.ss = 'E'
    const res = fitMembranePlane('barrel', data)
    expect(res.ok).toBe(true)
    if (res.ok) {
      // Normal should align closely with Z axis (|nz| >= 0.92, i.e. within ~23° of barrel axis)
      expect(Math.abs(res.fit.normal[2])).toBeGreaterThan(0.92)
      expect(res.fit.aromaticBeltCount).toBeGreaterThanOrEqual(8)
    }
  })
})

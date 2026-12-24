import { describe, expect, it } from 'bun:test'
import { detectFormat, parseStructure, subsetStructure } from '../parser'
import { evaluateSelection } from '../selection'

const MINI_PDB = [
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 25.00           C',
  'ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 30.00           C',
  'ATOM      4  O   ALA A   1       1.251   2.390   0.000  1.00 35.00           O',
  'ATOM      5  CB  ALA A   1       1.986  -0.760  -1.216  1.00 40.00           C',
  'ATOM      6  N   GLY A   2       3.320   1.510   0.000  1.00 85.00           N',
  'ATOM      7  CA  GLY A   2       4.020   2.780   0.000  1.00 90.00           C',
  'ATOM      8  C   GLY A   2       5.520   2.550   0.000  1.00 92.00           C',
  'ATOM      9  O   GLY A   2       6.050   1.450   0.000  1.00 88.00           O',
  'HETATM   10  C1  LIG A 101       1.500   0.200   3.200  1.00 18.00           C',
  'HETATM   11  O1  LIG A 101       2.700   0.200   3.200  1.00 19.00           O',
  'HETATM   12  O   HOH A 201      10.000  10.000  10.000  1.00 50.00           O',
  'END',
].join('\n')

function countMask(mask: Uint8Array): number {
  let c = 0
  for (let i = 0; i < mask.length; i++) if (mask[i]) c++
  return c
}

describe('PDB parser & selection engine', () => {
  it('detects PDB vs mmCIF formats accurately', () => {
    expect(detectFormat(MINI_PDB, 'mini.pdb')).toBe('pdb')
    expect(detectFormat('data_1ABC\n_atom_site.group_PDB\n', '1abc.cif')).toBe('cif')
  })

  it('parses atoms, residues, chains, and ligand molecules cleanly', () => {
    const data = parseStructure(MINI_PDB, 'mini', 'pdb', 'mini-id')
    expect(data.atoms.count).toBe(12)
    expect(data.residues.length).toBe(4)
    expect(data.residues[0].chainId).toBe('A')
    expect(data.residues[0].resName).toBe('ALA')
    expect(data.residues[0].resSeq).toBe(1)
    expect(data.residues[0].start).toBe(0)
    expect(data.residues[0].end).toBe(5)
    expect(data.molecules.length).toBe(1)
    expect(data.molecules[0].label).toBe('LIG')
    expect(data.bonds.count).toBeGreaterThan(0)
  })

  it('evaluates boolean, spatial (within/byres), and B-factor selections', () => {
    const data = parseStructure(MINI_PDB, 'mini', 'pdb', 'mini-id')
    const ctx = { structure: data, named: new Map<string, Uint8Array>() }

    const prot = evaluateSelection('protein', ctx)
    expect(prot.error).toBeUndefined()
    expect(countMask(prot.mask)).toBe(9)

    const lig = evaluateSelection('ligand', ctx)
    expect(countMask(lig.mask)).toBe(2)

    const highB = evaluateSelection('protein and bfactor > 80', ctx)
    expect(countMask(highB.mask)).toBe(4)

    const pocket = evaluateSelection('byres(within 4.0 of resn LIG) and protein', ctx)
    expect(pocket.error).toBeUndefined()
    // ALA 1 is ~3.2 Å from LIG, so all 5 atoms of ALA 1 should be selected
    expect(countMask(pocket.mask)).toBeGreaterThanOrEqual(5)
  })

  it('creates an isolated subsetStructure preserving coordinates', () => {
    const data = parseStructure(MINI_PDB, 'mini', 'pdb', 'mini-id')
    const sub = subsetStructure(data, [0, 1, 2, 3, 4], 'ala_only')
    expect(sub.atoms.count).toBe(5)
    expect(sub.residues.length).toBe(1)
    expect(sub.residues[0].resName).toBe('ALA')
  })
})

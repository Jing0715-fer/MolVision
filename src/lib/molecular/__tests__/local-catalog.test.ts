// MolVision v7.6 纯本地资产目录索引器（Local Structure Catalog）单元测试
import { afterEach, describe, expect, test } from 'bun:test'
import { tryRunV5AnalysisCommand } from '../commands/v5-analysis'
import {
  CATALOG_MAX_SELECT,
  DEFAULT_CATALOG_FILTER,
  classifyCatalogFile,
  collectCatalogFacets,
  filterAndSortCatalog,
  isCatalogFile,
  isNonSolventLigand,
  sniffCifHeader,
  sniffMrcHeader,
  sniffPdbHeader,
  useLocalCatalogStore,
  type CatalogDirectoryHandleLike,
  type CatalogEntry,
  type CatalogFileHandleLike,
  type CatalogFileLike,
} from '../local-catalog'
import { useMolStore } from '../store'
import { textRegistry } from '../text-registry'
import { useRevisionDiffStore } from '../revision-diff'

function makeSamplePdb(opts?: {
  title?: string
  method?: string
  resolution?: number
  ligand?: string
  shiftX?: number
}): string {
  const f = (n: number) => n.toFixed(3).padStart(8, ' ')
  const dx = opts?.shiftX ?? 0
  const lig = (opts?.ligand ?? 'STI').padStart(3, ' ')
  const lines = [
    `TITLE     ${opts?.title ?? 'CRYO-EM STRUCTURE OF KINASE COMPLEX'}`,
    `EXPDTA    ${opts?.method ?? 'ELECTRON MICROSCOPY'}`,
  ]
  if (opts?.resolution !== undefined) {
    lines.push(`REMARK   2 RESOLUTION.    ${opts.resolution.toFixed(2)} ANGSTROMS.`)
  }
  lines.push(
    `ATOM      1  N   ALA A   1    ${f(0.0 + dx)}${f(0.0)}${f(0.0)}  1.00 20.00           N`,
    `ATOM      2  CA  ALA A   1    ${f(1.458 + dx)}${f(0.0)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      3  C   ALA A   1    ${f(2.009 + dx)}${f(1.42)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      4  O   ALA A   1    ${f(1.251 + dx)}${f(2.39)}${f(0.0)}  1.00 20.00           O`,
    `ATOM      5  CA  GLY B   2    ${f(3.98 + dx)}${f(2.82)}${f(0.0)}  1.00 22.00           C`,
    `HETATM    6  C1  ${lig} A 501    ${f(5.1 + dx)}${f(1.2)}${f(0.4)}  1.00 18.00           C`,
    `HETATM    7  O   HOH A 601    ${f(7.0 + dx)}${f(2.0)}${f(1.0)}  1.00 30.00           O`,
    `HETATM    8  MG  MG  A 602    ${f(8.0 + dx)}${f(2.0)}${f(1.0)}  1.00 25.00          MG`,
    'END',
  )
  return lines.join('\n')
}

function makeSampleCif(): string {
  return [
    'data_test_cif',
    '_struct.title',
    ';Human receptor bound to inhibitor LIG',
    'in active conformation',
    ';',
    "_exptl.method 'X-RAY DIFFRACTION'",
    '_refine.ls_d_res_high 1.95',
    '_reflns.d_resolution_high 1.90',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.label_atom_id',
    '_atom_site.auth_comp_id',
    '_atom_site.auth_asym_id',
    '_atom_site.auth_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.type_symbol',
    '_atom_site.pdbx_PDB_model_num',
    'ATOM 1 N ALA A 1 0.0 0.0 0.0 N 1',
    'ATOM 2 CA ALA A 1 1.45 0.0 0.0 C 1',
    'ATOM 3 C ALA A 1 2.0 1.4 0.0 C 1',
    'HETATM 4 C1 LIG B 301 4.0 1.0 0.5 C 1',
    'HETATM 5 O HOH B 401 6.0 1.0 0.5 O 1',
    'ATOM 6 CA ALA A 1 1.55 0.1 0.0 C 2',
  ].join('\n')
}

function makeMrcHeaderBuffer(dims: [number, number, number], cellA: number, littleEndian = true): ArrayBuffer {
  const buf = new ArrayBuffer(1024)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)
  dv.setInt32(0, dims[0], littleEndian)
  dv.setInt32(4, dims[1], littleEndian)
  dv.setInt32(8, dims[2], littleEndian)
  dv.setInt32(28, dims[0], littleEndian) // MX
  dv.setFloat32(40, cellA, littleEndian) // cell a
  const magic = littleEndian ? 'MAP ' : ' PAM'
  for (let i = 0; i < 4; i++) u8[208 + i] = magic.charCodeAt(i)
  return buf
}

function makeMockFile(opts: {
  name: string
  text?: string
  buffer?: ArrayBuffer
  lastModified?: number
  webkitRelativePath?: string
}): CatalogFileLike {
  const txt = opts.text ?? ''
  const buf = opts.buffer ?? new TextEncoder().encode(txt).buffer
  return {
    name: opts.name,
    size: buf.byteLength,
    lastModified: opts.lastModified ?? 1_700_000_000_000,
    webkitRelativePath: opts.webkitRelativePath,
    async text() {
      return txt
    },
    async arrayBuffer() {
      return buf
    },
    slice(start = 0, end = buf.byteLength) {
      const sliced = buf.slice(start, end)
      return {
        async arrayBuffer() {
          return sliced
        },
        async text() {
          return new TextDecoder().decode(sliced)
        },
      }
    },
  }
}

type MockDirNode =
  | { kind: 'file'; file: CatalogFileLike }
  | { kind: 'directory'; name: string; children: MockDirNode[] }

function makeMockDirHandle(name: string, children: MockDirNode[]): CatalogDirectoryHandleLike {
  return {
    kind: 'directory',
    name,
    values() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const node of children) {
            if (node.kind === 'file') {
              const fh: CatalogFileHandleLike = {
                kind: 'file',
                name: node.file.name,
                async getFile() {
                  return node.file
                },
              }
              yield fh
            } else {
              yield makeMockDirHandle(node.name, node.children)
            }
          }
        },
      }
    },
  }
}

afterEach(() => {
  useLocalCatalogStore.getState().clearCatalog()
  useRevisionDiffStore.getState().clear()
  const ids = useMolStore.getState().structures.map((s) => s.id)
  for (const id of ids) {
    useMolStore.getState().removeStructure(id)
    textRegistry.delete(id)
  }
})

describe('local-catalog: file classification & header sniffers', () => {
  test('classifies structure and map extensions while ignoring temp/hidden files', () => {
    expect(classifyCatalogFile('refine_01.pdb')).toEqual({ kind: 'structure', format: 'pdb' })
    expect(classifyCatalogFile('model.MMCIF')).toEqual({ kind: 'structure', format: 'cif' })
    expect(classifyCatalogFile('cryosparc_P12_J44.mrc')).toEqual({ kind: 'map', format: 'mrc' })
    expect(classifyCatalogFile('density.ccp4')).toEqual({ kind: 'map', format: 'mrc' })
    expect(isCatalogFile('.hidden.pdb')).toBe(false)
    expect(isCatalogFile('refine_01.pdb.tmp')).toBe(false)
    expect(isCatalogFile('notes.txt')).toBe(false)

    expect(isNonSolventLigand('STI')).toBe(true)
    expect(isNonSolventLigand('ATP')).toBe(true)
    expect(isNonSolventLigand('HOH')).toBe(false)
    expect(isNonSolventLigand('MG')).toBe(false)
    expect(isNonSolventLigand('ALA')).toBe(false)
  })

  test('sniffPdbHeader extracts title, Cryo-EM method, resolution, chains, ligands, and respects ENDMDL', () => {
    const pdb = makeSamplePdb({ resolution: 2.85, ligand: 'STI' }) + '\nENDMDL\nATOM      9  CA  VAL C   3       0.000   0.000   0.000  1.00 20.00           C\nEND'
    const meta = sniffPdbHeader(pdb)
    expect(meta.title).toContain('KINASE COMPLEX')
    expect(meta.method).toBe('Cryo-EM')
    expect(meta.resolution).toBe(2.85)
    expect(meta.chains).toEqual(['A', 'B'])
    expect(meta.ligands).toEqual(['STI'])
    expect(meta.atomCount).toBe(8)
  })

  test('sniffCifHeader extracts multiline title, method, resolution, first-model atoms, and non-solvent ligands', () => {
    const meta = sniffCifHeader(makeSampleCif())
    expect(meta.title).toBe('Human receptor bound to inhibitor LIG in active conformation')
    expect(meta.method).toBe('X-ray')
    expect(meta.resolution).toBe(1.95)
    expect(meta.chains).toEqual(['A', 'B'])
    expect(meta.ligands).toEqual(['LIG'])
    expect(meta.atomCount).toBe(5) // excludes model 2 atom
  })

  test('sniffMrcHeader reads little-endian and big-endian headers accurately', () => {
    const le = sniffMrcHeader(makeMrcHeaderBuffer([128, 128, 128], 134.4, true))
    expect(le.method).toBe('MRC/CCP4')
    expect(le.mapDims).toEqual([128, 128, 128])
    expect(le.voxelSize).toBe(1.05)

    const be = sniffMrcHeader(makeMrcHeaderBuffer([64, 64, 96], 80.0, false))
    expect(be.mapDims).toEqual([64, 64, 96])
    expect(be.voxelSize).toBe(1.25)

    const tiny = sniffMrcHeader(new ArrayBuffer(32))
    expect(tiny.mapDims).toBeNull()
  })
})

describe('local-catalog: filtering, sorting & facets', () => {
  const entries: CatalogEntry[] = [
    {
      path: 'round2/refine_10.pdb',
      name: 'refine_10.pdb',
      kind: 'structure',
      format: 'pdb',
      size: 5000,
      lastModified: 3000,
      title: 'Kinase with Imatinib',
      method: 'Cryo-EM',
      resolution: 2.6,
      chains: ['A'],
      ligands: ['STI'],
      atomCount: 4200,
      mapDims: null,
      voxelSize: null,
    },
    {
      path: 'round1/refine_2.cif',
      name: 'refine_2.cif',
      kind: 'structure',
      format: 'cif',
      size: 4800,
      lastModified: 1000,
      title: 'Kinase apo state',
      method: 'X-ray',
      resolution: 3.4,
      chains: ['A', 'B'],
      ligands: ['ATP'],
      atomCount: 3900,
      mapDims: null,
      voxelSize: null,
    },
    {
      path: 'maps/sharpened.mrc',
      name: 'sharpened.mrc',
      kind: 'map',
      format: 'mrc',
      size: 12_000_000,
      lastModified: 2000,
      title: null,
      method: 'MRC/CCP4',
      resolution: null,
      chains: [],
      ligands: [],
      atomCount: 0,
      mapDims: [128, 128, 128],
      voxelSize: 1.05,
    },
  ]

  test('filters by kind, ligand, resolution ceiling, and free-text query', () => {
    expect(filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, kind: 'map' }).map((e) => e.name)).toEqual([
      'sharpened.mrc',
    ])
    expect(filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, ligand: 'sti' }).map((e) => e.name)).toEqual([
      'refine_10.pdb',
    ])
    expect(filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, maxResolution: 3.0 }).map((e) => e.name)).toEqual([
      'refine_10.pdb',
    ])
    expect(filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, query: 'apo' }).map((e) => e.name)).toEqual([
      'refine_2.cif',
    ])
  })

  test('sorts by natural name and resolution (nulls pushed to end when asc)', () => {
    const byName = filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, sortBy: 'name', sortDir: 'asc' })
    expect(byName.map((e) => e.path)).toEqual(['maps/sharpened.mrc', 'round1/refine_2.cif', 'round2/refine_10.pdb'])

    const byRes = filterAndSortCatalog(entries, { ...DEFAULT_CATALOG_FILTER, sortBy: 'resolution', sortDir: 'asc' })
    expect(byRes.map((e) => e.name)).toEqual(['refine_10.pdb', 'refine_2.cif', 'sharpened.mrc'])
  })

  test('collectCatalogFacets aggregates ligand counts and resolution bounds', () => {
    const facets = collectCatalogFacets(entries)
    expect(facets.structureCount).toBe(2)
    expect(facets.mapCount).toBe(1)
    expect(facets.minRes).toBe(2.6)
    expect(facets.maxRes).toBe(3.4)
    expect(facets.ligands).toEqual([
      { id: 'ATP', count: 1 },
      { id: 'STI', count: 1 },
    ])
  })
})

describe('local-catalog: store directory scan, selection & downstream load', () => {
  test('indexes nested mock directory, skips hidden folders, respects maxDepth, and loads selected for diff', async () => {
    const dir = makeMockDirHandle('EGFR_campaign', [
      { kind: 'file', file: makeMockFile({ name: 'base.pdb', text: makeSamplePdb({ resolution: 3.1, ligand: 'STI', shiftX: 0 }), lastModified: 1000 }) },
      {
        kind: 'directory',
        name: 'round2',
        children: [
          { kind: 'file', file: makeMockFile({ name: 'refined.pdb', text: makeSamplePdb({ resolution: 2.7, ligand: 'STI', shiftX: 0.4 }), lastModified: 2000 }) },
          { kind: 'file', file: makeMockFile({ name: 'map.mrc', buffer: makeMrcHeaderBuffer([96, 96, 96], 96.0), lastModified: 2500 }) },
        ],
      },
      {
        kind: 'directory',
        name: '.git',
        children: [
          { kind: 'file', file: makeMockFile({ name: 'ignored.pdb', text: makeSamplePdb() }) },
        ],
      },
    ])

    const store = useLocalCatalogStore.getState()
    const res = await store.indexDirectory({ dirHandle: dir })
    expect(res.ok).toBe(true)
    expect(res.count).toBe(3)

    const state = useLocalCatalogStore.getState()
    expect(state.status).toBe('ready')
    expect(state.dirName).toBe('EGFR_campaign')
    expect(state.entries.map((e) => e.path).sort()).toEqual(['base.pdb', 'round2/map.mrc', 'round2/refined.pdb'])

    state.selectPaths(['base.pdb', 'round2/refined.pdb', 'round2/map.mrc'])
    const loaded = await useLocalCatalogStore.getState().loadSelected('diff')
    expect(loaded.loadedIds.length).toBe(2)
    expect(loaded.skippedMaps).toBe(1)
    expect(useMolStore.getState().structures.length).toBe(2)
    expect(useMolStore.getState().ui.panel).toBe('analysis')
    expect(useRevisionDiffStore.getState().report).not.toBeNull()
  })

  test('supports indexFileList fallback and caps selection at CATALOG_MAX_SELECT', async () => {
    const files: CatalogFileLike[] = Array.from({ length: CATALOG_MAX_SELECT + 2 }, (_, idx) =>
      makeMockFile({
        name: `pose_${idx + 1}.pdb`,
        webkitRelativePath: `docking_run/pose_${idx + 1}.pdb`,
        text: makeSamplePdb({ ligand: 'LIG', resolution: 2.5 }),
      }),
    )

    const res = await useLocalCatalogStore.getState().indexFileList(files)
    expect(res.ok).toBe(true)
    expect(res.count).toBe(CATALOG_MAX_SELECT + 2)
    expect(useLocalCatalogStore.getState().dirName).toBe('docking_run')

    for (const e of useLocalCatalogStore.getState().entries) {
      useLocalCatalogStore.getState().toggleSelect(e.path)
    }
    expect(useLocalCatalogStore.getState().selectedPaths.length).toBe(CATALOG_MAX_SELECT)
  })

  test('handles catalog CLI subcommands (status, filter, ligand, res, sort, reset, clear)', async () => {
    await useLocalCatalogStore.getState().indexFileList([
      makeMockFile({ name: 'hi_res.pdb', text: makeSamplePdb({ resolution: 2.1, ligand: 'STI' }) }),
      makeMockFile({ name: 'lo_res.pdb', text: makeSamplePdb({ resolution: 3.8, ligand: 'ATP' }) }),
    ], 'cli_dir')

    const logs: string[] = []
    const run = (line: string) => {
      const parts = line.split(/\s+/)
      return tryRunV5AnalysisCommand({
        cmd: parts[0],
        parts,
        input: line,
        lower: line.toLowerCase(),
        ok: (m) => logs.push(`OK:${m}`),
        err: (m) => logs.push(`ERR:${m}`),
        store: {} as never,
      })
    }

    expect(run('catalog status')).toBe(true)
    expect(logs.at(-1)).toContain('cli_dir')

    expect(run('catalog ligand sti')).toBe(true)
    expect(useLocalCatalogStore.getState().filter.ligand).toBe('STI')

    expect(run('catalog res 2.5')).toBe(true)
    expect(useLocalCatalogStore.getState().filter.maxResolution).toBe(2.5)

    expect(run('catalog sort res')).toBe(true)
    expect(useLocalCatalogStore.getState().filter.sortBy).toBe('resolution')

    expect(run('catalog reset')).toBe(true)
    expect(useLocalCatalogStore.getState().filter.ligand).toBe('')
    expect(useLocalCatalogStore.getState().filter.maxResolution).toBeNull()

    expect(run('catalog clear')).toBe(true)
    expect(useLocalCatalogStore.getState().entries.length).toBe(0)
  })
})

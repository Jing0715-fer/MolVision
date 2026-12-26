// MolVision v7.7 确定性科研复现锁 (.mvlock.json)、Methods 参数表与 Figure Composer Map/Ortho 同步单元测试
import { afterEach, describe, expect, test } from 'bun:test'
import { parseStructure } from '../parser'
import { engineRef, useMolStore } from '../store'
import { textRegistry } from '../text-registry'
import { useMapStore } from '../map-store'
import { useFigureGridStore } from '../figure-grid'
import {
  applyReproLock,
  buildMethodsParameterTable,
  buildReproLock,
  computeSha256Hex,
  escapeHtml,
  escapeLatex,
  escapeMarkdownCell,
  hashDensityGrid,
  parseReproLock,
  REPRO_LOCK_SCHEMA,
  useReproLockStore,
  verifyReproLock,
} from '../repro-lock'
import { tryRunV5AnalysisCommand } from '../commands/v5-analysis'
import { classifyCmd } from '../agent/runner'

const SAMPLE_PDB_A = [
  'HEADER    HYDROLASE                               01-JAN-26   1TST',
  'REMARK   2 RESOLUTION.    2.10 ANGSTROMS.',
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 20.00           C',
  'ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 20.00           C',
  'ATOM      4  O   ALA A   1       1.251   2.390   0.000  1.00 20.00           O',
  'END',
].join('\n')

const SAMPLE_PDB_DRIFTED = SAMPLE_PDB_A.replace('1.458', '1.999')

function resetWorkbench() {
  engineRef.current = null
  const ids = useMolStore.getState().structures.map((s) => s.id)
  for (const id of ids) {
    useMolStore.getState().removeStructure(id)
    textRegistry.delete(id)
  }
  useMapStore.getState().setInfo(null)
  useFigureGridStore.getState().clearAll()
  useReproLockStore.getState().clear()
}

afterEach(() => {
  resetWorkbench()
})

describe('MolVision v7.7 deterministic reproducibility lock (.mvlock.json)', () => {
  test('computes deterministic WebCrypto SHA-256 hashes for text and density grids', async () => {
    const h1 = await computeSha256Hex(SAMPLE_PDB_A)
    const h2 = await computeSha256Hex(SAMPLE_PDB_A)
    const h3 = await computeSha256Hex(SAMPLE_PDB_DRIFTED)
    expect(h1.length).toBe(64)
    expect(h1).toBe(h2)
    expect(h1 === h3).toBe(false)

    const gridA = new Float32Array([0.1, 0.5, 1.2, -0.3])
    const gridB = new Float32Array([0.1, 0.5, 1.2, -0.4])
    const g1 = await hashDensityGrid(gridA, 'mapA|2x2x1')
    const g2 = await hashDensityGrid(gridA, 'mapA|2x2x1')
    const g3 = await hashDensityGrid(gridB, 'mapA|2x2x1')
    expect(g1.hashMode).toBe('full')
    expect(g1.sha256).toBe(g2.sha256)
    expect(g1.sha256 === g3.sha256).toBe(false)
  })

  test('round-trips .mvlock.json, verifies exact SHA-256, and detects data drift & missing assets', async () => {
    const data = parseStructure(SAMPLE_PDB_A, '1tst.pdb', 'pdb')
    const sid = useMolStore.getState().addStructure(data, '1tst.pdb', 1)
    textRegistry.set(sid, SAMPLE_PDB_A)
    useMolStore.getState().updateSettings({
      background: '#101828',
      outline: true,
      outlineStrength: 0.75,
      slab: true,
      slabThickness: 14,
      ortho: true,
    })

    const lock = await buildReproLock({ title: 'Fig 2C · Active Site' })
    expect(lock.schema).toBe(REPRO_LOCK_SCHEMA)
    expect(lock.structures.length).toBe(1)
    expect(lock.structures[0].sha256.length).toBe(64)
    expect(lock.rendering.background).toBe('#101828')
    expect(lock.rendering.ortho).toBe(true)
    expect(lock.lockDigestSha256.length).toBe(64)

    const parsed = parseReproLock(JSON.stringify(lock))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    // 1. Exact SHA-256 verification
    const exactReport = await verifyReproLock(parsed.lock)
    expect(exactReport.status).toBe('verified')
    expect(exactReport.exactCount).toBe(1)
    expect(exactReport.driftedCount).toBe(0)
    expect(exactReport.missingCount).toBe(0)

    // 2. Tamper loaded coordinate text -> must trigger drift-warning
    textRegistry.set(sid, SAMPLE_PDB_DRIFTED)
    const driftReport = await verifyReproLock(parsed.lock)
    expect(driftReport.status).toBe('drift-warning')
    expect(driftReport.driftedCount).toBe(1)
    expect(driftReport.checks[0].status).toBe('drifted')

    // 3. Apply lock restores settings even with drift warning surfaced explicitly
    useMolStore.getState().updateSettings({ background: '#ffffff', outline: false, ortho: false })
    const applied = await applyReproLock(parsed.lock, { rerenderFigure: false })
    expect(applied.ok).toBe(true)
    expect(applied.verify.status).toBe('drift-warning')
    expect(applied.restoredStructures).toBe(1)
    expect(useMolStore.getState().settings.background).toBe('#101828')
    expect(useMolStore.getState().settings.outline).toBe(true)
    expect(useMolStore.getState().settings.ortho).toBe(true)

    // 4. Missing structure triggers missing-assets status
    useMolStore.getState().removeStructure(sid)
    textRegistry.delete(sid)
    const missingReport = await verifyReproLock(parsed.lock)
    expect(missingReport.status).toBe('missing-assets')
    expect(missingReport.missingCount).toBe(1)
  })

  test('generates escaped Markdown, LaTeX (booktabs), and HTML Methods parameter tables', async () => {
    const maliciousName = 'model_<script>alert(1)</script>_100%&|$#^{}~a|b.pdb'
    const data = parseStructure(SAMPLE_PDB_A, maliciousName, 'pdb')
    const sid = useMolStore.getState().addStructure(data, maliciousName, 1)
    textRegistry.set(sid, SAMPLE_PDB_A)
    useMapStore.getState().setInfo({
      name: 'emd_9999.mrc',
      dims: [32, 32, 32],
      iso: 2.5,
      isoNeg: 2.5,
      mode: 'surface',
      difference: false,
      color: '#3d7ab8',
      negColor: '#d64545',
      opacity: 0.45,
      visible: true,
      dualContour: true,
      outerIso: 1.2,
      outerColor: '#7dd3fc',
      outerOpacity: 0.18,
      triangles: 4200,
      truncated: false,
      mean: 0.01,
      rms: 0.25,
      min: -0.5,
      max: 2.4,
      voxel: [1.05, 1.05, 1.05],
      source: 'emdb',
      emdbId: 'EMD-9999',
      emdbResolution: 2.8,
      zone: { radius: 12, label: 'Watch A:1', atomCount: 8 },
      colorZone: null,
      ms: 12,
    })

    const lock = await buildReproLock({ title: 'Fig 1 | Cryo-EM <Test> & 100% Fit' })

    const md = buildMethodsParameterTable(lock, 'markdown')
    expect(md.fileName.endsWith('.md')).toBe(true)
    expect(md.content).toContain('| Category | Parameter | Value |')
    expect(md.content).toContain('EMD-9999')
    expect(md.content).toContain('2.50 σ')
    expect(md.content).toContain('dual outer 1.20 σ')
    expect(md.content).toContain('Zone carve 12.0 Å')
    expect(escapeMarkdownCell('a|b`c\nd')).toBe('a\\|b\\`c d')

    const tex = buildMethodsParameterTable(lock, 'latex')
    expect(tex.fileName.endsWith('.tex')).toBe(true)
    expect(tex.content).toContain('\\begin{table}[htbp]')
    expect(tex.content).toContain('\\toprule')
    expect(tex.content).toContain('\\bottomrule')
    expect(tex.content).toContain('\\&')
    expect(tex.content).toContain('\\%')
    expect(escapeLatex('a_b%c&d$e#f{g}~h^i\\j')).toContain('\\textbackslash{}')

    const html = buildMethodsParameterTable(lock, 'html')
    expect(html.fileName.endsWith('.html')).toBe(true)
    expect(html.content).toContain('<table>')
    expect(html.content.includes('<script>alert(1)</script>')).toBe(false)
    expect(html.content).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(escapeHtml('<img onerror="x">')).toBe('&lt;img onerror=&quot;x&quot;&gt;')
  })

  test('Figure Composer restores recipe.map iso/visibility on restoreSlotView and restores previous map after rerenderAllSlots', () => {
    const mapState = {
      name: 'test.mrc',
      dims: [8, 8, 8] as [number, number, number],
      iso: 2.0,
      isoNeg: 2.0,
      mode: 'both' as 'surface' | 'mesh' | 'both',
      difference: false,
      color: '#3d7ab8',
      negColor: '#d64545',
      opacity: 0.4,
      visible: true,
      dualContour: false,
      outerIso: 1.0,
      outerColor: '#7dd3fc',
      outerOpacity: 0.2,
      triangles: 100,
      truncated: false,
      mean: 0,
      rms: 1,
      min: -1,
      max: 5,
      voxel: [1, 1, 1] as [number, number, number],
      zone: null,
      colorZone: null,
    }
    const camState = { pos: [0, 0, 50], target: [0, 0, 0], up: [0, 1, 0], fov: 45, ortho: false }
    const mapHistory: number[] = []
    const mockEngine = {
      capture: () => 'data:image/png;base64,AAAA',
      getCameraState: () => ({ ...camState }),
      setCameraState: (c: Partial<typeof camState>) => Object.assign(camState, c),
      getMapInfo: () => ({ ...mapState }),
      setMapAppearance: (patch: Partial<typeof mapState>) => {
        Object.assign(mapState, patch)
        mapHistory.push(mapState.iso)
      },
      setEnsembleFrame: () => {},
    }
    engineRef.current = mockEngine as unknown as typeof engineRef.current

    const fg = useFigureGridStore.getState()
    // Snap slot A at iso = 2.0
    expect(fg.captureViewportToSlot(0, 'Low Iso').ok).toBe(true)
    // Change map to iso = 3.5 and snap slot B
    mapState.iso = 3.5
    expect(fg.captureViewportToSlot(1, 'High Iso').ok).toBe(true)
    // User shifts live iso to 1.5
    mapState.iso = 1.5
    mapHistory.length = 0

    // restoreSlotView(1) must restore slot B's iso = 3.5
    expect(useFigureGridStore.getState().restoreSlotView(1).ok).toBe(true)
    expect(mapState.iso).toBeCloseTo(3.5, 4)

    // rerenderAllSlots must apply 2.0, then 3.5, and finally restore 3.5 (current prevMap)
    mapState.iso = 1.25
    mapHistory.length = 0
    const rr = useFigureGridStore.getState().rerenderAllSlots()
    expect(rr.ok).toBe(true)
    expect(rr.updated).toBe(2)
    expect(mapHistory).toEqual([2.0, 3.5, 1.25])
    expect(mapState.iso).toBeCloseTo(1.25, 4)
  })

  test('CLI lock command & Agent runner whitelist accept lock/methods safely', () => {
    expect(classifyCmd('lock export')).toBe('auto')
    expect(classifyCmd('lock verify')).toBe('auto')
    expect(classifyCmd('methods latex copy')).toBe('auto')
    expect(classifyCmd('watch redline clash=1.5')).toBe('auto')
    expect(classifyCmd('watch coot all')).toBe('auto')
    expect(classifyCmd('watch clear')).toBe('confirm')
    expect(classifyCmd('watch stop')).toBe('confirm')

    const logs: string[] = []
    const handled = tryRunV5AnalysisCommand({
      cmd: 'lock',
      parts: ['lock', 'status'],
      input: 'lock status',
      lower: 'lock status',
      store: useMolStore.getState(),
      ok: (m) => { logs.push(`OK:${m}`) },
      err: (m) => { logs.push(`ERR:${m}`) },
    })
    expect(handled).toBe(true)
    expect(logs.length).toBe(1)
    expect(logs[0].startsWith('OK:')).toBe(true)
  })
})

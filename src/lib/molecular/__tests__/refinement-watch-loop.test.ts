// MolVision v7.7 Refinement Action Loop 单元测试（退化红线告警、Top-5 飞镜队列、12 Å 密度盒裁剪、Coot/ChimeraX 脚本与收敛判定）
import { afterEach, describe, expect, test } from 'bun:test'
import {
  buildChimeraXRefinementScript,
  buildCootRefinementScript,
  computeRefinementDelta,
  DEFAULT_CONVERGENCE_CONFIG,
  DEFAULT_REFINEMENT_REDLINES,
  evaluateRedlineBreaches,
  evaluateRefinementConvergence,
  extractRegressedQueue,
  sanitizeScriptToken,
  useRefinementWatchStore,
  type RefinementCycleRecord,
  type RegressedResidueItem,
} from '../refinement-watch'
import { tryRunV5AnalysisCommand } from '../commands/v5-analysis'
import { parseStructure } from '../parser'
import { engineRef, useMolStore } from '../store'
import { textRegistry } from '../text-registry'
import type { AutoQcReceiptV1 } from '../auto-qc'
import type { RevisionDiffReport } from '../revision-diff'

function makeMiniPdb(shiftX = 0): string {
  const f = (n: number) => n.toFixed(3).padStart(8, ' ')
  return [
    `ATOM      1  N   ALA A   1    ${f(0.0 + shiftX)}${f(0.0)}${f(0.0)}  1.00 20.00           N`,
    `ATOM      2  CA  ALA A   1    ${f(1.458 + shiftX)}${f(0.0)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      3  C   ALA A   1    ${f(2.009 + shiftX)}${f(1.42)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      4  O   ALA A   1    ${f(1.251 + shiftX)}${f(2.39)}${f(0.0)}  1.00 20.00           O`,
    'END',
  ].join('\n')
}

function makeCycle(partial: {
  cycle: number
  baseStructureId: string | null
  rmsd: number | null
  regressedHunks?: number
  hasRedlineAlert?: boolean
  verdictAfter?: 'pass' | 'warn' | 'fail'
}): RefinementCycleRecord {
  return {
    cycle: partial.cycle,
    detectedAt: '2026-12-26T00:00:00Z',
    fileName: `refine_00${partial.cycle}.pdb`,
    structureId: `s${partial.cycle}`,
    baseStructureId: partial.baseStructureId,
    baseFileName: partial.baseStructureId ? `refine_00${partial.cycle - 1}.pdb` : null,
    atomCount: 100,
    residueCount: 12,
    delta: {
      clashscoreDelta: 0,
      ramaOutlierDelta: 0,
      qScoreDelta: 0,
      rsccDelta: 0,
      totalIssuesDelta: 0,
      globalCaRmsd: partial.rmsd,
      regressedHunks: partial.regressedHunks ?? 0,
      fixedHunks: 0,
      movedHunks: 0,
      verdictBefore: 'pass',
      verdictAfter: partial.verdictAfter ?? 'pass',
      improved: false,
      redlineBreaches: partial.hasRedlineAlert
        ? [{ metric: 'clash', delta: 4.0, threshold: 2.0, label: 'ΔClash +4.0 (> +2.0)' }]
        : [],
      hasRedlineAlert: Boolean(partial.hasRedlineAlert),
    },
    regressedQueue: [],
  }
}

afterEach(() => {
  engineRef.current = null
  useRefinementWatchStore.getState().stopWatch()
  useRefinementWatchStore.getState().clearHistory()
  useRefinementWatchStore.getState().setRedlines(DEFAULT_REFINEMENT_REDLINES)
  useRefinementWatchStore.getState().setConvergenceConfig(DEFAULT_CONVERGENCE_CONFIG)
  const ids = useMolStore.getState().structures.map((s) => s.id)
  for (const id of ids) {
    useMolStore.getState().removeStructure(id)
    textRegistry.delete(id)
  }
})

describe('MolVision v7.7 Refinement Action Loop pure logic', () => {
  test('evaluates configurable redline breaches across ΔClash, ΔRama, ΔQ-score, and ΔRSCC', () => {
    const clean = evaluateRedlineBreaches(
      { clashscoreDelta: 1.5, ramaOutlierDelta: 0, qScoreDelta: -0.02, rsccDelta: -0.01 },
      DEFAULT_REFINEMENT_REDLINES,
    )
    expect(clean.length).toBe(0)

    const breached = evaluateRedlineBreaches(
      { clashscoreDelta: 3.4, ramaOutlierDelta: 2, qScoreDelta: -0.055, rsccDelta: -0.041 },
      DEFAULT_REFINEMENT_REDLINES,
    )
    expect(breached.map((b) => b.metric)).toEqual(['clash', 'rama', 'qscore', 'rscc'])

    // Compute delta propagates Q-score & RSCC redlines and blocks improved=true
    const prevQc = {
      verdict: 'pass',
      summary: { clashscore: 4.0, meanQScore: 0.72 },
      totalDetected: 1,
    } as unknown as AutoQcReceiptV1
    const nextQc = {
      verdict: 'warn',
      summary: { clashscore: 7.2, meanQScore: 0.65 },
      totalDetected: 3,
    } as unknown as AutoQcReceiptV1
    const diff = {
      globalCaRmsd: 0.35,
      ramaOutlierDelta: 1,
      regressedCount: 1,
      fixedCount: 0,
      movedCount: 1,
    } as unknown as RevisionDiffReport
    const delta = computeRefinementDelta(prevQc, nextQc, diff, { prevRscc: 0.85, nextRscc: 0.79 })
    expect(delta.hasRedlineAlert).toBe(true)
    expect(delta.redlineBreaches.length).toBe(4)
    expect(delta.qScoreDelta).toBeCloseTo(-0.07, 3)
    expect(delta.rsccDelta).toBeCloseTo(-0.06, 3)
    expect(delta.improved).toBe(false)
  })

  test('extracts and ranks Top-5 regressed residues queue from RevisionDiffReport', () => {
    const hunks = Array.from({ length: 7 }, (_, i) => ({
      id: `h${i}`,
      kind: (i === 6 ? 'fixed' : 'regressed') as 'regressed' | 'fixed',
      chainId: 'A',
      startSeq: 100 + i * 5,
      endSeq: 100 + i * 5,
      label: `A:ARG${100 + i * 5}`,
      residueCount: 1,
      maxCaShiftA: 0.5 + i * 0.4,
      maxHeavyShiftA: 1.0 + i * 0.5,
      meanDeltaB: 2.0,
      summary: i === 2 ? '+1 new clash · +1 Rama outlier' : '+1 new clash',
      anchorPos: [i, i + 1, i + 2] as [number, number, number],
      headAtoms: [i * 4, i * 4 + 1],
      metrics: {},
    }))
    const diff = { hunks } as unknown as RevisionDiffReport
    const queue = extractRegressedQueue(diff, 's2', 'refine_002.pdb', 5)
    expect(queue.length).toBe(5)
    // Only regressed hunks (never fixed h6), sorted with P0 severity & larger shift first
    expect(queue.some((q) => q.hunkId === 'h6')).toBe(false)
    expect(queue[0].severity).toBe('P0')
    expect(queue[0].resName).toBe('ARG')
  })

  test('generates sanitized Coot (.py) and ChimeraX (.cxc) scripts resistant to injection', () => {
    expect(sanitizeScriptToken('bad"; import os; #')).toBe('badimportos')

    const maliciousItems: RegressedResidueItem[] = [
      {
        id: 's1:h1',
        hunkId: 'h1',
        chainId: 'A";import os#',
        resName: 'ARG\n;quit',
        resSeq: 142,
        endResSeq: 143,
        label: 'A:ARG142',
        summary: '+1 new clash',
        severity: 'P0',
        caShiftA: 1.8,
        anchorPos: [10.1234, -5.5, 22.0],
        headAtoms: [0, 1, 2],
        structureId: 's1',
        fileName: 'refine";rm -rf /.pdb',
      },
    ]

    const py = buildCootRefinementScript(maliciousItems, { zoneRadiusA: 12 })
    expect(py).toContain('MV_REGRESSED_QUEUE = [')
    expect(py).toContain('set_map_radius(12.0)')
    expect(py).toContain('set_go_to_atom_chain_residue_atom_name')
    expect(py).toContain('refine_zone(')
    expect(py.includes('import os')).toBe(false)
    expect(py.includes('rm -rf')).toBe(false)

    const cxc = buildChimeraXRefinementScript(maliciousItems, { zoneRadiusA: 12 })
    expect(cxc).toContain('alias mv_fix_1')
    expect(cxc).toContain('view /Aimp:142-143')
    expect(cxc).toContain('range 12.0')
    expect(cxc.includes(';quit')).toBe(false)
  })

  test('detects Ready-for-Deposition convergence only after N consecutive clean low-RMSD cycles', () => {
    // 1 baseline + 1 clean cycle -> streak 1/2 (not converged yet)
    const c1 = evaluateRefinementConvergence([
      makeCycle({ cycle: 2, baseStructureId: 's1', rmsd: 0.08 }),
      makeCycle({ cycle: 1, baseStructureId: null, rmsd: null }),
    ])
    expect(c1.converged).toBe(false)
    expect(c1.cleanStreak).toBe(1)

    // 2 consecutive clean cycles with RMSD <= 0.15 -> converged!
    const c2 = evaluateRefinementConvergence([
      makeCycle({ cycle: 3, baseStructureId: 's2', rmsd: 0.06 }),
      makeCycle({ cycle: 2, baseStructureId: 's1', rmsd: 0.12 }),
      makeCycle({ cycle: 1, baseStructureId: null, rmsd: null }),
    ])
    expect(c2.converged).toBe(true)
    expect(c2.cleanStreak).toBe(2)

    // High RMSD cycle resets streak to 0
    const cHighRmsd = evaluateRefinementConvergence([
      makeCycle({ cycle: 4, baseStructureId: 's3', rmsd: 0.42 }),
      makeCycle({ cycle: 3, baseStructureId: 's2', rmsd: 0.06 }),
      makeCycle({ cycle: 2, baseStructureId: 's1', rmsd: 0.08 }),
    ])
    expect(cHighRmsd.converged).toBe(false)
    expect(cHighRmsd.cleanStreak).toBe(0)

    // Redline alert or Auto-QC fail blocks convergence
    const cAlert = evaluateRefinementConvergence([
      makeCycle({ cycle: 4, baseStructureId: 's3', rmsd: 0.05, hasRedlineAlert: true }),
      makeCycle({ cycle: 3, baseStructureId: 's2', rmsd: 0.05 }),
    ])
    expect(cAlert.converged).toBe(false)

    const cFail = evaluateRefinementConvergence([
      makeCycle({ cycle: 4, baseStructureId: 's3', rmsd: 0.05, verdictAfter: 'fail' }),
      makeCycle({ cycle: 3, baseStructureId: 's2', rmsd: 0.05 }),
    ])
    expect(cFail.converged).toBe(false)
  })

  test('flyToRegressedResidue focuses atoms and auto-carves 12 A density zone when map is loaded', () => {
    const data = parseStructure(makeMiniPdb(0), 'refine_002.pdb', 'pdb')
    const sid = useMolStore.getState().addStructure(data, 'refine_002.pdb', 1)

    let fittedIndices: number[] = []
    let carvedRadius = 0
    let carvedLabel = ''
    const mockEngine = {
      fitView: (targets: Array<{ structureId: string; indices: number[] }>) => {
        fittedIndices = targets[0]?.indices ?? []
      },
      getMapInfo: () => ({
        name: 'map.mrc',
        dims: [8, 8, 8],
        iso: 2.0,
        isoNeg: 2.0,
        mode: 'surface',
        difference: false,
        color: '#3d7ab8',
        negColor: '#d64545',
        opacity: 0.4,
        visible: true,
        dualContour: false,
        outerIso: 1.0,
        outerColor: '#7dd3fc',
        outerOpacity: 0.2,
        triangles: 50,
        truncated: false,
        mean: 0,
        rms: 1,
        min: -1,
        max: 4,
        voxel: [1, 1, 1],
        zone: null,
        colorZone: null,
      }),
      setMapZone: (z: { centers: Float32Array; radius: number; label: string } | null) => {
        if (z) {
          carvedRadius = z.radius
          carvedLabel = z.label
        }
      },
    }
    engineRef.current = mockEngine as unknown as typeof engineRef.current

    const item: RegressedResidueItem = {
      id: `${sid}:h1`,
      hunkId: 'h1',
      chainId: 'A',
      resName: 'ALA',
      resSeq: 1,
      endResSeq: 1,
      label: 'A:ALA1',
      summary: '+1 new clash',
      severity: 'P1',
      caShiftA: 1.1,
      anchorPos: [1.4, 0, 0],
      headAtoms: [0, 1, 2, 3],
      structureId: sid,
      fileName: 'refine_002.pdb',
    }

    const res = useRefinementWatchStore.getState().flyToRegressedResidue(item)
    expect(res.ok).toBe(true)
    expect(res.carved).toBe(true)
    expect(fittedIndices).toEqual([0, 1, 2, 3])
    expect(carvedRadius).toBe(12)
    expect(carvedLabel).toBe('Watch A:ALA1')
  })

  test('CLI watch redline & watch converge commands update store config cleanly', () => {
    const out: string[] = []
    const run = (input: string) => {
      const parts = input.trim().split(/\s+/)
      return tryRunV5AnalysisCommand({
        cmd: parts[0],
        parts,
        input,
        lower: input.toLowerCase(),
        store: useMolStore.getState(),
        ok: (m) => { out.push(`OK:${m}`) },
        err: (m) => { out.push(`ERR:${m}`) },
      })
    }

    expect(run('watch redline clash=1.5 rama=1 q=-0.05')).toBe(true)
    expect(useRefinementWatchStore.getState().redlines).toEqual({
      maxClashDelta: 1.5,
      maxRamaOutlierDelta: 1,
      minMapFitDelta: -0.05,
    })

    expect(run('watch converge cycles=3 rmsd=0.10')).toBe(true)
    expect(useRefinementWatchStore.getState().convergenceConfig).toEqual({
      requiredCleanCycles: 3,
      maxCaRmsdA: 0.1,
    })
    expect(out.every((l) => l.startsWith('OK:'))).toBe(true)
  })
})

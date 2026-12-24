// MolVision v6.5-A 3DVA 构象时间序列分析引擎单元测试
import { describe, expect, test } from 'bun:test'
import { SpatialGrid, type StructureData } from '../parser'
import {
  buildTrajectoryCsv,
  buildTrajectorySvg,
  computeTrajectoryAnalysis,
  parseResidueSpec,
  resolveResidueAnchorAtom,
} from '../trajectory-analysis'

/** 构造合成双链 10 残基开合/解离多帧轨迹（Chain A: res 1-5 固定，Chain B: res 1-5 沿 +X 轴逐帧平移 1.5 Å/帧） */
function makeSyntheticTrajectory(frameCount = 6): StructureData {
  const n = 10
  const basePos = new Float32Array(n * 3)
  const names: string[] = []
  const elements: string[] = []
  const resNames: string[] = []
  const resSeqs = new Int32Array(n)
  const iCodes: string[] = []
  const chainIds: string[] = []
  const serial = new Int32Array(n)
  const bfactors = new Float32Array(n)
  const occupancies = new Float32Array(n)
  const hetero = new Uint8Array(n)
  const atomResidue = new Int32Array(n)
  const atomChain = new Int32Array(n)

  const residues: StructureData['residues'] = []
  for (let i = 0; i < n; i++) {
    const isB = i >= 5
    const idx = isB ? i - 5 : i
    // Chain A at x=0, Chain B starts at x=5.0 (within 8 Å contact cutoff)
    basePos[i * 3] = isB ? 5.0 : 0.0
    basePos[i * 3 + 1] = idx * 3.8
    basePos[i * 3 + 2] = 0.0
    serial[i] = i + 1
    names.push('CA')
    elements.push('C')
    resNames.push('ALA')
    resSeqs[i] = idx + 1
    iCodes.push('')
    chainIds.push(isB ? 'B' : 'A')
    bfactors[i] = 20
    occupancies[i] = 1
    hetero[i] = 0
    atomResidue[i] = i
    atomChain[i] = isB ? 1 : 0
    residues.push({
      chainId: isB ? 'B' : 'A',
      resSeq: idx + 1,
      iCode: '',
      resName: 'ALA',
      start: i,
      end: i + 1,
      ss: 'H',
      polymer: true,
      water: false,
      hetero: false,
    })
  }

  // 生成多帧：Chain B 沿 +X 轴平移 f * 1.5 Å（且 B:5 额外抬升 f * 0.5 Å 作为最大门控残基）
  const frames: Float32Array[] = []
  for (let f = 0; f < frameCount; f++) {
    const pos = basePos.slice()
    for (let i = 5; i < n; i++) {
      pos[i * 3] += f * 1.5
      if (i === 9) pos[i * 3 + 2] += f * 0.8
    }
    frames.push(pos)
  }

  return {
    id: 'syn_traj',
    name: 'SYN_3DVA',
    format: 'pdb',
    atoms: {
      count: n,
      positions: basePos,
      serial,
      names,
      elements,
      resNames,
      resSeqs,
      iCodes,
      chainIds,
      bfactors,
      occupancies,
      hetero,
    },
    residues,
    chains: [
      { id: 'A', type: 'protein', start: 0, end: 5, residueIdx: [0, 1, 2, 3, 4] },
      { id: 'B', type: 'protein', start: 5, end: 10, residueIdx: [5, 6, 7, 8, 9] },
    ],
    bonds: { a: new Int32Array(0), b: new Int32Array(0), count: 0 },
    atomResidue,
    atomChain,
    molecules: [],
    atomMolecule: new Int32Array(n).fill(-1),
    meta: { title: 'Synthetic 3DVA', method: 'CRYO-EM', resolution: 2.8, pdbId: null },
    ssFromRecords: false,
    hasHydrogens: false,
    ensemble: { frames },
    ensembleKind: 'morph',
    grid: new SpatialGrid(basePos, n),
    bbox: { min: [0, 0, 0], max: [15, 16, 5], center: [7.5, 8, 2.5], radius: 12 },
  }
}

describe('trajectory-analysis (v6.5-A)', () => {
  test('parseResidueSpec parses colon, compact, atom-qualified, and numeric forms', () => {
    expect(parseResidueSpec('A:142')).toEqual({ chainId: 'A', resSeq: 142, atomName: undefined })
    expect(parseResidueSpec('b85')).toEqual({ chainId: 'B', resSeq: 85, atomName: undefined })
    expect(parseResidueSpec('A:12@CA')).toEqual({ chainId: 'A', resSeq: 12, atomName: 'CA' })
    expect(parseResidueSpec('42')).toEqual({ chainId: '', resSeq: 42, atomName: undefined })
    expect(parseResidueSpec('')).toBeNull()
  })

  test('computes monotonic RMSD, Rg expansion, inter-chain contact drop, and auto-gate monitors', () => {
    const data = makeSyntheticTrajectory(6)
    const rep = computeTrajectoryAnalysis(data, {
      refFrame: 0,
      contactThresholdA: 8.0,
      customPairs: [{ a: 'A:1', b: 'B:1' }],
    })
    expect(rep).not.toBeNull()
    if (!rep) return

    expect(rep.frameCount).toBe(6)
    expect(rep.caCount).toBe(10)
    expect(rep.chainCount).toBe(2)

    // Frame 0 RMSD = 0，逐帧单调递增
    expect(rep.rmsdSeries[0]).toBe(0)
    for (let f = 1; f < rep.frameCount; f++) {
      expect(rep.rmsdSeries[f]).toBeGreaterThan(rep.rmsdSeries[f - 1])
    }
    expect(rep.maxRmsdFrame).toBe(5)

    // Rg 随双链分离单调增大
    expect(rep.rgDelta).toBeGreaterThan(1.0)
    expect(rep.rgSeries[5]).toBeGreaterThan(rep.rgSeries[0])

    // 跨链界面接触数：起始帧距离 5.0 Å ≤ 8.0 Å（>0 对），末帧距离 12.5 Å（0 对）
    expect(rep.hasInterChainContacts).toBe(true)
    expect(rep.contactSeries[0]).toBeGreaterThan(0)
    expect(rep.contactSeries[5]).toBe(0)
    expect(rep.contactsMin).toBe(0)

    // 自定义距离监控 A:1 - B:1 从 5.0 Å 精确线性张开到 12.5 Å
    expect(rep.customMonitors.length).toBe(1)
    expect(rep.customMonitors[0].start).toBeCloseTo(5.0, 2)
    expect(rep.customMonitors[0].end).toBeCloseTo(12.5, 2)
    expect(rep.customMonitors[0].amplitude).toBeCloseTo(7.5, 2)

    // 自动门控残基对召回高动度对
    expect(rep.autoMonitors.length).toBeGreaterThan(0)
    expect(rep.autoMonitors[0].amplitude).toBeGreaterThan(5.0)

    // 自动关键帧包含起始、终止与最松弛帧
    expect(rep.keyframes.length).toBeGreaterThanOrEqual(2)
    expect(rep.keyframes[0].frame).toBe(0)
    expect(rep.keyframes[rep.keyframes.length - 1].frame).toBe(5)
  })

  test('resolveResidueAnchorAtom resolves chain/resSeq and rejects missing residues', () => {
    const data = makeSyntheticTrajectory(3)
    const hit = resolveResidueAnchorAtom(data, { chainId: 'B', resSeq: 5 })
    expect(hit).toEqual({ atomIndex: 9, label: 'B:ALA5' })
    expect(resolveResidueAnchorAtom(data, { chainId: 'Z', resSeq: 99 })).toBeNull()
  })

  test('exports deterministic CSV and light/dark SVG charts', () => {
    const data = makeSyntheticTrajectory(4)
    const rep = computeTrajectoryAnalysis(data, { customPairs: [{ a: 'A:1', b: 'B:1' }] })!
    const csv = buildTrajectoryCsv(rep)
    const lines = csv.split('\n')
    expect(lines.length).toBe(5) // header + 4 frames
    expect(lines[0]).toContain('frame,rmsd_A,rg_A')
    expect(lines[1].startsWith('1,0.00,')).toBe(true)

    const svgLight = buildTrajectorySvg(rep, { mode: 'distance', theme: 'light', activeFrame: 2 })
    expect(svgLight).toContain('<svg ')
    expect(svgLight).toContain('polyline')
    expect(svgLight).toContain('Gate / Distance Monitors')

    const svgDark = buildTrajectorySvg(rep, { mode: 'contacts', theme: 'dark' })
    expect(svgDark).toContain('#0f172a')
    expect(svgDark).toContain('Inter-chain Contacts')
  })

  test('returns null for single-frame structures without ensemble', () => {
    const data = makeSyntheticTrajectory(2)
    delete data.ensemble
    expect(computeTrajectoryAnalysis(data)).toBeNull()
  })
})

// MolVision v6.7-A 大体系 50k-100k 原子 WebGL 性能压测基准单元测试
import { describe, expect, test } from 'bun:test'
import {
  BENCHMARK_TIER_ATOMS,
  buildBenchmarkMarkdown,
  evaluateBenchmarkGate,
  generateSyntheticComplex,
  summarizeFrameSamples,
  type PerfBenchmarkReport,
} from '../perf-benchmark'

describe('perf-benchmark (v6.7-A)', () => {
  test('generateSyntheticComplex builds exact 10k and 50k multi-chain complexes with valid bonds', () => {
    const s10 = generateSyntheticComplex(BENCHMARK_TIER_ATOMS['10k'])
    expect(s10.atoms.count).toBe(10_000)
    expect(s10.residues.length).toBe(2_000)
    expect(s10.chains.length).toBe(10)
    // 每残基 4 键 + 每链 199 肽键 = 2000*4 + 10*199 = 9990
    expect(s10.bonds.count).toBe(9_990)
    expect(s10.bbox.radius).toBeGreaterThan(10)

    const s50 = generateSyntheticComplex(BENCHMARK_TIER_ATOMS['50k'])
    expect(s50.atoms.count).toBe(50_000)
    expect(s50.chains.length).toBe(50)
  })

  test('summarizeFrameSamples computes accurate meanFps, minFps, and p95FrameMs', () => {
    const samples = [16, 16, 16, 16, 16, 16, 16, 16, 16, 20, 20, 20, 20, 20, 20, 20, 20, 20, 33, 50]
    const stats = summarizeFrameSamples(
      samples,
      { drawCalls: 12, triangles: 480_000, geometries: 60, textures: 4, pressure: 'elevated' },
      true,
      1000,
      128.4,
    )
    expect(stats.framesSampled).toBe(20)
    expect(stats.meanFps).toBeGreaterThan(45)
    expect(stats.minFps).toBeCloseTo(20, 1)
    expect(stats.p95FrameMs).toBe(50)
    expect(stats.jsHeapMB).toBe(128.4)
  })

  test('evaluateBenchmarkGate applies tier thresholds and computes LOD speedup', () => {
    const lodOn = summarizeFrameSamples(
      [25, 25, 25, 25], // 40 FPS
      { drawCalls: 15, triangles: 900_000, geometries: 120, textures: 5, pressure: 'elevated' },
      true,
      2000,
    )
    const lodOff = summarizeFrameSamples(
      [50, 50, 50, 50], // 20 FPS
      { drawCalls: 15, triangles: 900_000, geometries: 120, textures: 5, pressure: 'elevated' },
      false,
      2000,
    )
    const gate50 = evaluateBenchmarkGate('50k', lodOn, lodOff)
    expect(gate50.pass).toBe(true)
    expect(gate50.lodSpeedup).toBeCloseTo(2.0, 2)
    expect(gate50.verdict).toContain('PASS')

    const gate10Fail = evaluateBenchmarkGate('10k', lodOff)
    expect(gate10Fail.pass).toBe(false)
    expect(gate10Fail.verdict).toContain('WARN')

    const report: PerfBenchmarkReport = {
      tier: '50k',
      targetAtoms: 50_000,
      actualAtoms: 50_000,
      chainCount: 50,
      generateMs: 35,
      mountMs: 140,
      lodOn,
      lodOff,
      gate: gate50,
      timestamp: '2026-12-24T13:30:00.000Z',
    }
    const md = buildBenchmarkMarkdown(report)
    expect(md).toContain('50,000 atoms')
    expect(md).toContain('| LOD ON |')
    expect(md).toContain('| LOD OFF |')
  })
})

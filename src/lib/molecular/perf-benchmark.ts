// MolVision v6.7-A 大体系 50k–100k 原子 WebGL2 性能压测基准舱（零外部依赖、离线确定性）
// 内置 10k / 50k / 100k 原子多亚基 α-螺旋复合物合成器、LOD 开/关双轮 FPS/P95/GPU 显存采样运行器、分级门禁与 Markdown/JSON 报告导出。
import * as THREE from 'three'
import { create } from 'zustand'
import { SpatialGrid, type Chain, type Residue, type StructureData } from './parser'
import { dataRegistry, engineRef, useMolStore } from './store'
import type { GpuPressureLevel, GpuTelemetry } from './perf-lod'
import { estimateImpostorTriangleSavings, type ImpostorSavingsEstimate } from './impostor-shader'
import { benchmarkSyntheticMarchingCubes, type IsosurfaceBenchResult } from './mc-worker'
import { buildCartoon, buildSpheres } from './representations'
import { buildBackboneTracePreview, buildSurfacePointPreview } from './rep-worker'

export type BenchmarkTier = '10k' | '50k' | '100k'

export const BENCHMARK_TIER_ATOMS: Record<BenchmarkTier, number> = {
  '10k': 10_000,
  '50k': 50_000,
  '100k': 100_000,
}

export const BENCHMARK_TIER_MIN_FPS: Record<BenchmarkTier, number> = {
  '10k': 45,
  '50k': 30,
  '100k': 20,
}

export interface BenchmarkSampleStats {
  lodEnabled: boolean
  framesSampled: number
  durationMs: number
  meanFps: number
  minFps: number
  p95FrameMs: number
  drawCalls: number
  triangles: number
  geometries: number
  textures: number
  pressure: GpuPressureLevel
  jsHeapMB: number | null
}

export interface BenchmarkGateResult {
  pass: boolean
  thresholdFps: number
  lodSpeedup: number | null
  verdict: string
}

/** v7.3-Phase3：连续 20× 加载/卸载显存泄漏防线基准结果 */
export interface MemoryChurnBenchResult {
  cycles: number
  atomsPerCycle: number
  baselineGeometries: number
  finalGeometries: number
  geometryDelta: number
  baselineTextures: number
  finalTextures: number
  textureDelta: number
  durationMs: number
  pass: boolean
  verdict: string
}

export interface PerfBenchmarkReport {
  tier: BenchmarkTier
  targetAtoms: number
  actualAtoms: number
  chainCount: number
  generateMs: number
  mountMs: number
  lodOn: BenchmarkSampleStats
  lodOff?: BenchmarkSampleStats
  gate: BenchmarkGateResult
  /** v7.0-C：Instanced Sphere Impostor 三角形与显存降幅评估 */
  impostorEstimate?: ImpostorSavingsEstimate
  /** v7.0-C：渐进式 Marching Cubes（Coarse stride=2 vs Fine stride=1）耗时基准 */
  isosurfaceBench?: IsosurfaceBenchResult
  /** v7.3-Phase3：连续 20× 加载/释放显存泄漏检测 */
  memoryChurn?: MemoryChurnBenchResult
  timestamp: string
}

const CHAIN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

function chainLabel(idx: number): string {
  if (idx < CHAIN_ALPHABET.length) return CHAIN_ALPHABET[idx]
  const hi = Math.floor(idx / CHAIN_ALPHABET.length) - 1
  const lo = idx % CHAIN_ALPHABET.length
  return `${CHAIN_ALPHABET[hi % CHAIN_ALPHABET.length]}${CHAIN_ALPHABET[lo]}`
}

/**
 * 确定性离线生成指定原子规模的多链 α-螺旋大复合物（每残基 5 原子：N, CA, C, O, CB）
 * 10k = 2,000 残基 (10 链) · 50k = 10,000 残基 (50 链) · 100k = 20,000 残基 (100 链)
 */
export function generateSyntheticComplex(targetAtoms: number, id = ''): StructureData {
  const atomsPerRes = 5
  const resCount = Math.max(20, Math.floor(targetAtoms / atomsPerRes))
  const atomCount = resCount * atomsPerRes
  const resPerChain = 200
  const chainCount = Math.max(1, Math.ceil(resCount / resPerChain))

  const positions = new Float32Array(atomCount * 3)
  const serial = new Int32Array(atomCount)
  const names = new Array<string>(atomCount)
  const elements = new Array<string>(atomCount)
  const resNames = new Array<string>(atomCount)
  const resSeqs = new Int32Array(atomCount)
  const iCodes = new Array<string>(atomCount).fill('')
  const chainIds = new Array<string>(atomCount)
  const bfactors = new Float32Array(atomCount)
  const occupancies = new Float32Array(atomCount).fill(1)
  const hetero = new Uint8Array(atomCount)
  const atomResidue = new Int32Array(atomCount)
  const atomChain = new Int32Array(atomCount)

  const residues: Residue[] = new Array(resCount)
  const chains: Chain[] = []

  // 每个残基 4 根残基内键 + 链内相邻残基 1 根肽键
  const maxBonds = resCount * 5
  const bondA = new Int32Array(maxBonds)
  const bondB = new Int32Array(maxBonds)
  let bondCount = 0

  // 多链在 3D 立方晶格中排布，形成核糖体/衣壳级球状大复合物
  const gridDim = Math.max(1, Math.ceil(Math.cbrt(chainCount)))
  const spacingXY = 16.0
  const spacingZ = 38.0

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  let rGlobal = 0
  for (let c = 0; c < chainCount; c++) {
    const cid = chainLabel(c)
    const gx = c % gridDim
    const gy = Math.floor(c / gridDim) % gridDim
    const gz = Math.floor(c / (gridDim * gridDim))
    const ox = (gx - (gridDim - 1) / 2) * spacingXY
    const oy = (gy - (gridDim - 1) / 2) * spacingXY
    const oz = (gz - (gridDim - 1) / 2) * spacingZ

    const chainStartAtom = rGlobal * atomsPerRes
    const chainResIdx: number[] = []
    const localLen = Math.min(resPerChain, resCount - rGlobal)

    for (let lr = 0; lr < localLen; lr++) {
      const ri = rGlobal
      const a0 = ri * atomsPerRes
      const theta = lr * (100 * Math.PI) / 180
      const cosT = Math.cos(theta)
      const sinT = Math.sin(theta)
      const caX = ox + 2.3 * cosT
      const caY = oy + 2.3 * sinT
      const caZ = oz + lr * 1.5

      // N, CA, C, O, CB 局部几何
      const coords: [number, number, number][] = [
        [caX - 0.8 * cosT - 0.6 * sinT, caY - 0.8 * sinT + 0.6 * cosT, caZ - 0.6],
        [caX, caY, caZ],
        [caX + 0.7 * cosT + 0.5 * sinT, caY + 0.7 * sinT - 0.5 * cosT, caZ + 0.75],
        [caX + 1.4 * cosT + 0.8 * sinT, caY + 1.4 * sinT - 0.8 * cosT, caZ + 1.15],
        [caX + 1.5 * cosT, caY + 1.5 * sinT, caZ - 0.25],
      ]
      const atomNames = ['N', 'CA', 'C', 'O', 'CB']
      const atomElems = ['N', 'C', 'C', 'O', 'C']
      const bf = 18 + (lr % 25) * 1.2

      for (let k = 0; k < atomsPerRes; k++) {
        const ai = a0 + k
        const [x, y, z] = coords[k]
        positions[ai * 3] = x
        positions[ai * 3 + 1] = y
        positions[ai * 3 + 2] = z
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (z < minZ) minZ = z
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
        if (z > maxZ) maxZ = z

        serial[ai] = ai + 1
        names[ai] = atomNames[k]
        elements[ai] = atomElems[k]
        resNames[ai] = 'ALA'
        resSeqs[ai] = lr + 1
        chainIds[ai] = cid
        bfactors[ai] = bf
        atomResidue[ai] = ri
        atomChain[ai] = c
      }

      // 残基内键：N-CA, CA-C, C-O, CA-CB
      bondA[bondCount] = a0; bondB[bondCount] = a0 + 1; bondCount++
      bondA[bondCount] = a0 + 1; bondB[bondCount] = a0 + 2; bondCount++
      bondA[bondCount] = a0 + 2; bondB[bondCount] = a0 + 3; bondCount++
      bondA[bondCount] = a0 + 1; bondB[bondCount] = a0 + 4; bondCount++
      if (lr > 0) {
        // 肽键：前残基 C -> 本残基 N
        bondA[bondCount] = a0 - atomsPerRes + 2
        bondB[bondCount] = a0
        bondCount++
      }

      residues[ri] = {
        chainId: cid,
        resSeq: lr + 1,
        iCode: '',
        resName: 'ALA',
        start: a0,
        end: a0 + atomsPerRes,
        ss: 'H',
        polymer: true,
        water: false,
        hetero: false,
      }
      chainResIdx.push(ri)
      rGlobal++
    }

    chains.push({
      id: cid,
      type: 'protein',
      start: chainStartAtom,
      end: rGlobal * atomsPerRes,
      residueIdx: chainResIdx,
    })
  }

  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const cz = (minZ + maxZ) / 2
  const dx = maxX - minX
  const dy = maxY - minY
  const dz = maxZ - minZ
  const radius = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2

  const structId = id || `bench_${Math.round(atomCount / 1000)}k`
  const name = `BENCH_${Math.round(atomCount / 1000)}K`

  return {
    id: structId,
    name,
    format: 'pdb',
    atoms: {
      count: atomCount,
      positions,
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
    chains,
    bonds: {
      a: bondA.subarray(0, bondCount),
      b: bondB.subarray(0, bondCount),
      count: bondCount,
    },
    atomResidue,
    atomChain,
    molecules: [],
    atomMolecule: new Int32Array(atomCount).fill(-1),
    meta: {
      title: `Synthetic ${atomCount.toLocaleString()}-atom Cryo-EM Benchmark Complex`,
      method: 'SYNTHETIC-BENCHMARK',
      resolution: 2.5,
      pdbId: null,
    },
    ssFromRecords: true,
    hasHydrogens: false,
    grid: new SpatialGrid(positions, atomCount, 8),
    bbox: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      center: [cx, cy, cz],
      radius,
    },
  }
}

/** 汇总单轮帧耗时样本与 GPU 遥测统计 */
export function summarizeFrameSamples(
  frameTimesMs: number[],
  telemetry: Pick<GpuTelemetry, 'drawCalls' | 'triangles' | 'geometries' | 'textures' | 'pressure'>,
  lodEnabled: boolean,
  durationMs: number,
  jsHeapMB: number | null = null,
): BenchmarkSampleStats {
  const valid = frameTimesMs.filter((dt) => Number.isFinite(dt) && dt > 0)
  if (valid.length === 0) {
    return {
      lodEnabled,
      framesSampled: 0,
      durationMs: Math.round(durationMs),
      meanFps: 0,
      minFps: 0,
      p95FrameMs: 0,
      drawCalls: telemetry.drawCalls,
      triangles: telemetry.triangles,
      geometries: telemetry.geometries,
      textures: telemetry.textures,
      pressure: telemetry.pressure,
      jsHeapMB,
    }
  }
  const sorted = valid.slice().sort((a, b) => a - b)
  const avgMs = valid.reduce((a, b) => a + b, 0) / valid.length
  const maxMs = sorted[sorted.length - 1]
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))
  const p95Ms = sorted[p95Idx]

  return {
    lodEnabled,
    framesSampled: valid.length,
    durationMs: Math.round(durationMs),
    meanFps: Math.round((1000 / avgMs) * 10) / 10,
    minFps: Math.round((1000 / maxMs) * 10) / 10,
    p95FrameMs: Math.round(p95Ms * 10) / 10,
    drawCalls: telemetry.drawCalls,
    triangles: telemetry.triangles,
    geometries: telemetry.geometries,
    textures: telemetry.textures,
    pressure: telemetry.pressure,
    jsHeapMB,
  }
}

/** 评估大体系压测验收门禁 */
export function evaluateBenchmarkGate(
  tier: BenchmarkTier,
  lodOn: BenchmarkSampleStats,
  lodOff?: BenchmarkSampleStats,
): BenchmarkGateResult {
  const thresholdFps = BENCHMARK_TIER_MIN_FPS[tier]
  const pass = lodOn.meanFps >= thresholdFps
  const lodSpeedup =
    lodOff && lodOff.meanFps > 0
      ? Math.round((lodOn.meanFps / lodOff.meanFps) * 100) / 100
      : null
  const verdict = pass
    ? `PASS (${lodOn.meanFps.toFixed(1)} FPS ≥ ${thresholdFps} FPS gate${lodSpeedup ? ` · LOD ${lodSpeedup.toFixed(2)}×` : ''})`
    : `WARN (${lodOn.meanFps.toFixed(1)} FPS < ${thresholdFps} FPS gate)`
  return { pass, thresholdFps, lodSpeedup, verdict }
}

function readJsHeapMB(): number | null {
  if (typeof performance === 'undefined') return null
  const mem = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory
  if (!mem || typeof mem.usedJSHeapSize !== 'number') return null
  return Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10
}

/** 在真实浏览器 WebGL2 引擎中执行一轮连续旋转压测采样 */
async function sampleOrbitPass(lodEnabled: boolean, durationMs: number): Promise<BenchmarkSampleStats> {
  const eng = engineRef.current
  if (!eng || typeof requestAnimationFrame === 'undefined') {
    return summarizeFrameSamples(
      [],
      { drawCalls: 0, triangles: 0, geometries: 0, textures: 0, pressure: 'ok' },
      lodEnabled,
      0,
      readJsHeapMB(),
    )
  }

  eng.setInteractiveLodEnabled(lodEnabled)
  const frameTimes: number[] = []
  const tStart = performance.now()
  let lastT = tStart

  await new Promise<void>((resolve) => {
    const step = (now: number) => {
      const dt = now - lastT
      if (dt > 0 && dt < 2000) frameTimes.push(dt)
      lastT = now
      eng.turnCamera('y', 1.4)
      if (now - tStart >= durationMs) {
        resolve()
        return
      }
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })

  const tele = eng.getGpuTelemetry()
  return summarizeFrameSamples(frameTimes, tele, lodEnabled, performance.now() - tStart, readJsHeapMB())
}

/** 运行完整的 MolVision WebGL2 大体系压测（支持 10k / 50k / 100k） */
export async function runLiveWebglBenchmark(
  tier: BenchmarkTier = '50k',
  options?: { durationMs?: number; compareLodOff?: boolean; cleanup?: boolean },
): Promise<PerfBenchmarkReport> {
  const targetAtoms = BENCHMARK_TIER_ATOMS[tier]
  const durationMs = Math.max(800, Math.min(options?.durationMs ?? 2400, 10_000))
  const compareLodOff = options?.compareLodOff ?? true
  const cleanup = options?.cleanup ?? true

  const tGen0 = performance.now()
  const synth = generateSyntheticComplex(targetAtoms)
  const generateMs = Math.max(1, Math.round(performance.now() - tGen0))

  const tMount0 = performance.now()
  const sid = useMolStore.getState().addStructure(synth, synth.name, generateMs)
  // 等待首帧几何体构建完成
  await new Promise((r) => setTimeout(r, 120))
  const mountMs = Math.max(1, Math.round(performance.now() - tMount0))

  const prevLod = engineRef.current?.getGpuTelemetry().lodEnabled ?? true
  const lodOn = await sampleOrbitPass(true, durationMs)
  const lodOff = compareLodOff ? await sampleOrbitPass(false, durationMs) : undefined
  engineRef.current?.setInteractiveLodEnabled(prevLod)

  if (cleanup && dataRegistry.has(sid)) {
    useMolStore.getState().removeStructure(sid)
  }

  const gate = evaluateBenchmarkGate(tier, lodOn, lodOff)
  const impostorEstimate = estimateImpostorTriangleSavings(synth.atoms.count)
  const isosurfaceBench = benchmarkSyntheticMarchingCubes(48, 0.45)
  const memoryChurn = benchmarkMemoryChurn(20, 150)
  const report: PerfBenchmarkReport = {
    tier,
    targetAtoms,
    actualAtoms: synth.atoms.count,
    chainCount: synth.chains.length,
    generateMs,
    mountMs,
    lodOn,
    lodOff,
    gate,
    impostorEstimate,
    isosurfaceBench,
    memoryChurn,
    timestamp: new Date().toISOString(),
  }

  useBenchmarkStore.getState().record(report)
  return report
}

/**
 * v7.3-Phase3：连续 N×（默认 20×）结构构建/挂载/释放显存泄漏检测。
 * 浏览器环境下读取 WebGLRenderer 真实 geometries/textures 计数；离线/单测环境统计未释放的 Geometry 句柄数。
 */
export function benchmarkMemoryChurn(
  cycles = 20,
  atomsPerCycle = 200,
  hooks?: { getMemorySnapshot?: () => { geometries: number; textures: number } },
): MemoryChurnBenchResult {
  const nCycles = Math.max(1, Math.min(cycles, 100))
  const t0 = performance.now()
  const readSnap = hooks?.getMemorySnapshot ?? (engineRef.current
    ? () => {
        const t = engineRef.current!.getGpuTelemetry()
        return { geometries: t.geometries, textures: t.textures }
      }
    : null)

  const baseline = readSnap ? readSnap() : { geometries: 0, textures: 0 }
  let activeGeometries = 0
  const stage = new THREE.Group()

  for (let c = 0; c < nCycles; c++) {
    const synth = generateSyntheticComplex(atomsPerCycle, `churn_${c}`)
    const n = synth.atoms.count
    const atomIdx = Array.from({ length: n }, (_, i) => i)
    const mask = new Uint8Array(n).fill(1)
    const colors = new Float32Array(n * 3).fill(0.55)

    const builds = [
      buildSpheres(synth, atomIdx, colors, 'fixed', 0.25, { quality: 'low' }),
      buildCartoon(synth, mask, colors, 1.0, { quality: 'low' }),
      buildBackboneTracePreview(synth, mask, colors),
      buildSurfacePointPreview(synth, atomIdx, colors, 0.8, false, 64),
    ]
    const trackedGeos = new Set<THREE.BufferGeometry>()
    for (const b of builds) {
      stage.add(b.group)
      b.group.traverse((o) => {
        const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined
        if (g && !trackedGeos.has(g)) {
          trackedGeos.add(g)
          activeGeometries++
          const origDispose = g.dispose.bind(g)
          let disposed = false
          g.dispose = () => {
            if (!disposed) {
              disposed = true
              activeGeometries--
            }
            origDispose()
          }
        }
      })
    }
    for (const b of builds) {
      stage.remove(b.group)
      b.dispose()
    }
  }

  const finalSnap = readSnap ? readSnap() : { geometries: activeGeometries, textures: 0 }
  const geometryDelta = finalSnap.geometries - baseline.geometries
  const textureDelta = finalSnap.textures - baseline.textures
  const durationMs = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10)
  const pass = geometryDelta <= 0 && textureDelta <= 0 && activeGeometries === 0
  const verdict = pass
    ? `PASS (${nCycles}× churn · Δgeo=${geometryDelta}, Δtex=${textureDelta} in ${durationMs} ms)`
    : `LEAK (Δgeo=${geometryDelta}, Δtex=${textureDelta}, activeGeo=${activeGeometries})`

  return {
    cycles: nCycles,
    atomsPerCycle,
    baselineGeometries: baseline.geometries,
    finalGeometries: finalSnap.geometries,
    geometryDelta,
    baselineTextures: baseline.textures,
    finalTextures: finalSnap.textures,
    textureDelta,
    durationMs,
    pass,
    verdict,
  }
}

/** 输出 Markdown 格式压测成绩单 */
export function buildBenchmarkMarkdown(report: PerfBenchmarkReport): string {
  const rows = [
    `| LOD ON | ${report.lodOn.meanFps.toFixed(1)} | ${report.lodOn.minFps.toFixed(1)} | ${report.lodOn.p95FrameMs.toFixed(1)} ms | ${report.lodOn.drawCalls} | ${report.lodOn.triangles.toLocaleString()} | ${report.lodOn.geometries} | ${report.lodOn.pressure} |`,
  ]
  if (report.lodOff) {
    rows.push(
      `| LOD OFF | ${report.lodOff.meanFps.toFixed(1)} | ${report.lodOff.minFps.toFixed(1)} | ${report.lodOff.p95FrameMs.toFixed(1)} ms | ${report.lodOff.drawCalls} | ${report.lodOff.triangles.toLocaleString()} | ${report.lodOff.geometries} | ${report.lodOff.pressure} |`,
    )
  }
  const extra: string[] = []
  if (report.impostorEstimate) {
    const imp = report.impostorEstimate
    extra.push(
      `- **WebGL2 Sphere Impostor**: ${imp.meshTriangles.toLocaleString()} → ${imp.impostorTriangles.toLocaleString()} tris (−${imp.reductionPct}%, ~${imp.estimatedVramSavedMB} MB VRAM saved)`,
    )
  }
  if (report.isosurfaceBench) {
    const iso = report.isosurfaceBench
    extra.push(
      `- **Progressive Marching Cubes (${iso.gridDim}³)**: Coarse ${iso.coarseMs} ms (${iso.coarseTriangles.toLocaleString()} tris) vs Fine ${iso.fineMs} ms (${iso.fineTriangles.toLocaleString()} tris) · ${iso.speedup}× faster preview`,
    )
  }
  if (report.memoryChurn) {
    const mc = report.memoryChurn
    extra.push(
      `- **${mc.cycles}× Load/Dispose Memory Guard**: ${mc.verdict}`,
    )
  }
  return [
    `### MolVision WebGL2 Benchmark (${report.tier.toUpperCase()} · ${report.actualAtoms.toLocaleString()} atoms, ${report.chainCount} chains)`,
    `- **Verdict**: ${report.gate.verdict}`,
    `- **Synthesis / Mount**: ${report.generateMs} ms / ${report.mountMs} ms`,
    ...extra,
    `- **Timestamp**: ${report.timestamp}`,
    '',
    '| Mode | Mean FPS | Min FPS | P95 Frame | Draw Calls | Triangles | Geometries | Pressure |',
    '|---|---:|---:|---:|---:|---:|---:|---|',
    ...rows,
  ].join('\n')
}

interface BenchmarkStoreState {
  running: boolean
  history: PerfBenchmarkReport[]
  latest: PerfBenchmarkReport | null
  setRunning: (v: boolean) => void
  record: (rep: PerfBenchmarkReport) => void
  clear: () => void
}

export const useBenchmarkStore = create<BenchmarkStoreState>((set) => ({
  running: false,
  history: [],
  latest: null,
  setRunning: (running) => set({ running }),
  record: (rep) => set((s) => ({ latest: rep, history: [rep, ...s.history].slice(0, 12) })),
  clear: () => set({ latest: null, history: [] }),
}))

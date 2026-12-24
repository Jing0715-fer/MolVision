// Cryo-EM 逐残基 Q-score（Pintilie et al. Nature Methods 2020 球壳高斯相关）与未建模正残差密度峰检测引擎
// 复用 engineRef.current.sampleMapSigmaAtPoints、WebWorker 计算池与 heavy-scheduler 异步帧让渡，零额外依赖
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { useMapStore } from './map-store'
import { runHeavyTask } from './heavy-scheduler'
import { runWorkerKernel } from './worker-pool'
import type { StructureData } from './parser'

export interface ResidueQScore {
  resIdx: number
  chainId: string
  resName: string
  resSeq: number
  label: string
  qScore: number
  backboneQ: number | null
  sidechainQ: number | null
  /** 主链有明显密度（>=0.35）但侧链 Q-score 极低（<0.20）的悬空侧链假阳性 */
  danglingSidechain: boolean
  heavyCount: number
  center: [number, number, number]
}

export interface UnmodeledDensityPeak {
  id: number
  x: number
  y: number
  z: number
  sigma: number
  nearestResidue: string
  nearestDistA: number
}

export interface QScoreReport {
  structureId: string
  structureName: string
  mapName: string
  resolutionA: number | null
  expectedQ: number | null
  meanQ: number
  meanBackboneQ: number
  meanSidechainQ: number
  danglingCount: number
  lowQCount: number
  totalResidues: number
  residues: ResidueQScore[]
  worstResidues: ResidueQScore[]
  peaks: UnmodeledDensityPeak[]
  ms: number
  inWorker?: boolean
}

// Pintilie Q-score 球壳采样方向（6 轴正负方向，共 25 点 = 原点 + 4 壳层 × 6 方向）
const SHELL_RADII = [0.0, 0.5, 1.0, 1.5, 2.0] as const
const SHELL_DIRS: ReadonlyArray<[number, number, number]> = [
  [1, 0, 0], [-1, 0, 0],
  [0, 1, 0], [0, -1, 0],
  [0, 0, 1], [0, 0, -1],
]
const REF_SIGMA = 0.6

// 预计算 25 个偏移量与高斯参考向量 g(r) = exp(-r^2 / (2 * 0.6^2))
const OFFSETS: Array<[number, number, number]> = [[0, 0, 0]]
const REF_G: number[] = [1.0]
for (let si = 1; si < SHELL_RADII.length; si++) {
  const r = SHELL_RADII[si]
  const g = Math.exp(-(r * r) / (2 * REF_SIGMA * REF_SIGMA))
  for (const [dx, dy, dz] of SHELL_DIRS) {
    OFFSETS.push([dx * r, dy * r, dz * r])
    REF_G.push(g)
  }
}
const PTS_PER_ATOM = OFFSETS.length // 25
const REF_MEAN = REF_G.reduce((a, b) => a + b, 0) / PTS_PER_ATOM
const REF_NORM = Math.sqrt(REF_G.reduce((a, g) => a + (g - REF_MEAN) * (g - REF_MEAN), 0))

const BACKBONE_NAMES = new Set(['N', 'CA', 'C', 'O', 'P', 'OP1', 'OP2', "O5'", "C5'", "C4'", "C3'", "O3'"])

/** 根据 EMDB 标称分辨率估算经验参考 Q-score（Pintilie 2020 经验拟合曲线） */
export function expectedQForResolution(resA: number | null | undefined): number | null {
  if (!resA || !Number.isFinite(resA) || resA <= 0) return null
  // 2.0Å -> ~0.77, 2.5Å -> ~0.68, 3.0Å -> ~0.58, 3.5Å -> ~0.48, 4.0Å -> ~0.38
  const est = 1.15 - 0.19 * resA
  return Number(Math.max(0.15, Math.min(0.88, est)).toFixed(2))
}

function pearsonWithRef(vals: Float32Array, offset: number): number {
  let sum = 0
  let valid = 0
  for (let k = 0; k < PTS_PER_ATOM; k++) {
    const v = vals[offset + k]
    if (!Number.isFinite(v)) return NaN
    sum += v
    valid++
  }
  if (valid < PTS_PER_ATOM) return NaN
  const mean = sum / PTS_PER_ATOM
  let cov = 0
  let varV = 0
  for (let k = 0; k < PTS_PER_ATOM; k++) {
    const dv = vals[offset + k] - mean
    const dg = REF_G[k] - REF_MEAN
    cov += dv * dg
    varV += dv * dv
  }
  const denom = Math.sqrt(varV) * REF_NORM
  if (denom < 1e-6) return 0
  return Math.max(-1, Math.min(1, cov / denom))
}

/** 扫描结构包围盒周边 3.5–7.5 Å 内的未建模正残差密度峰（非极大值抑制，Top 15） */
function detectUnmodeledPeaks(data: StructureData, minSigma: number): UnmodeledDensityPeak[] {
  const engine = engineRef.current
  if (!engine) return []
  const snap = engine.getMapLayerSnapshot()
  if (!snap || snap.rms <= 1e-8) return []

  const pos = data.atoms.positions
  const els = data.atoms.elements
  const heavyIndices: number[] = []
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < data.atoms.count; i++) {
    if (els[i] === 'H' || els[i] === 'D') continue
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    heavyIndices.push(i)
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  if (!heavyIndices.length) return []

  // 在原子外扩 4.5 Å 范围内以 1.8 Å 粗步长采样，避免大盒子超时
  const pad = 4.5
  const spanX = Math.max(1, maxX - minX + pad * 2)
  const spanY = Math.max(1, maxY - minY + pad * 2)
  const spanZ = Math.max(1, maxZ - minZ + pad * 2)
  const step = Math.max(1.8, Math.cbrt((spanX * spanY * spanZ) / 22000))

  const probeCoords: number[] = []
  for (let x = minX - pad; x <= maxX + pad; x += step) {
    for (let y = minY - pad; y <= maxY + pad; y += step) {
      for (let z = minZ - pad; z <= maxZ + pad; z += step) {
        probeCoords.push(x, y, z)
      }
    }
  }
  if (!probeCoords.length) return []

  const sigmas = engine.sampleMapSigmaAtPoints(new Float32Array(probeCoords))
  if (!sigmas) return []

  const rawCandidates: Array<{ x: number; y: number; z: number; sigma: number }> = []
  for (let i = 0; i < sigmas.length; i++) {
    const s = sigmas[i]
    if (Number.isFinite(s) && s >= minSigma) {
      rawCandidates.push({
        x: probeCoords[i * 3],
        y: probeCoords[i * 3 + 1],
        z: probeCoords[i * 3 + 2],
        sigma: s,
      })
    }
  }
  rawCandidates.sort((a, b) => b.sigma - a.sigma)

  const accepted: UnmodeledDensityPeak[] = []
  for (const cand of rawCandidates) {
    if (accepted.length >= 15) break
    // 跳过与已保留峰距离 < 2.8 Å 的局部重复点
    let tooCloseToPeak = false
    for (const p of accepted) {
      if (Math.hypot(cand.x - p.x, cand.y - p.y, cand.z - p.z) < 2.8) {
        tooCloseToPeak = true
        break
      }
    }
    if (tooCloseToPeak) continue

    // 计算距最近重原子距离：要求 > 2.4 Å（未建模）且 <= 6.5 Å（在模型周边有效区域）
    let minD2 = Infinity
    let nearestAtom = -1
    for (let k = 0; k < heavyIndices.length; k++) {
      const ai = heavyIndices[k]
      const dx = pos[ai * 3] - cand.x
      const dy = pos[ai * 3 + 1] - cand.y
      const dz = pos[ai * 3 + 2] - cand.z
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 < minD2) {
        minD2 = d2
        nearestAtom = ai
        if (d2 < 2.4 * 2.4) break
      }
    }
    const minD = Math.sqrt(minD2)
    if (minD >= 2.4 && minD <= 6.5 && nearestAtom >= 0) {
      const ri = data.atomResidue[nearestAtom]
      const res = data.residues[ri]
      accepted.push({
        id: accepted.length + 1,
        x: Number(cand.x.toFixed(2)),
        y: Number(cand.y.toFixed(2)),
        z: Number(cand.z.toFixed(2)),
        sigma: Number(cand.sigma.toFixed(2)),
        nearestResidue: res ? `${res.resName}${res.resSeq}:${res.chainId}` : '?',
        nearestDistA: Number(minD.toFixed(2)),
      })
    }
  }
  return accepted
}

interface QScoreBatchAccum {
  resSumAll: Float64Array
  resCntAll: Int32Array
  resSumBb: Float64Array
  resCntBb: Int32Array
  resSumSc: Float64Array
  resCntSc: Int32Array
}

/** 计算当前激活结构与当前密度图的逐残基 Q-score 与未建模差异密度峰 */
export async function computeQScoreReport(structureId: string): Promise<QScoreReport | null> {
  const data = dataRegistry.get(structureId)
  const engine = engineRef.current
  const mapInfo = useMapStore.getState().info
  if (!data || !engine || !mapInfo) return null

  const t0 = performance.now()
  const pos = data.atoms.positions
  const els = data.atoms.elements
  const names = data.atoms.names

  // 收集全部非水残基的重原子索引
  const heavyAtoms: number[] = []
  const atomResSlot: number[] = []
  const atomIsBackbone: number[] = []
  const targetResidues: number[] = []

  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (r.water) continue
    const slot = targetResidues.length
    let added = 0
    for (let ai = r.start; ai < r.end; ai++) {
      if (els[ai] === 'H' || els[ai] === 'D') continue
      heavyAtoms.push(ai)
      atomResSlot.push(slot)
      atomIsBackbone.push(BACKBONE_NAMES.has(names[ai].trim().toUpperCase()) ? 1 : 0)
      added++
    }
    if (added > 0) targetResidues.push(ri)
  }
  if (!heavyAtoms.length) return null

  // 分批调用 sampleMapSigmaAtPoints 防止单次大数组内存峰值过高，并将球壳高斯相关卸载至 WebWorker 池
  const BATCH_ATOMS = 2000
  const resCount = targetResidues.length
  const resSumAll = new Float64Array(resCount)
  const resCntAll = new Int32Array(resCount)
  const resSumBb = new Float64Array(resCount)
  const resCntBb = new Int32Array(resCount)
  const resSumSc = new Float64Array(resCount)
  const resCntSc = new Int32Array(resCount)
  let usedWorker = false

  for (let start = 0; start < heavyAtoms.length; start += BATCH_ATOMS) {
    const end = Math.min(heavyAtoms.length, start + BATCH_ATOMS)
    const count = end - start
    const coords = new Float32Array(count * PTS_PER_ATOM * 3)
    const batchResSlot = new Int32Array(count)
    const batchIsBb = new Uint8Array(count)
    for (let i = 0; i < count; i++) {
      const ai = heavyAtoms[start + i]
      batchResSlot[i] = atomResSlot[start + i]
      batchIsBb[i] = atomIsBackbone[start + i]
      const ax = pos[ai * 3], ay = pos[ai * 3 + 1], az = pos[ai * 3 + 2]
      const base = i * PTS_PER_ATOM * 3
      for (let k = 0; k < PTS_PER_ATOM; k++) {
        const [ox, oy, oz] = OFFSETS[k]
        coords[base + k * 3] = ax + ox
        coords[base + k * 3 + 1] = ay + oy
        coords[base + k * 3 + 2] = az + oz
      }
    }
    const sampled = engine.sampleMapSigmaAtPoints(coords)
    if (!sampled) return null

    const batchRes = await runWorkerKernel<QScoreBatchAccum>(
      'qscore-pearson',
      {
        sampled,
        ptsPerAtom: PTS_PER_ATOM,
        refG: REF_G,
        refMean: REF_MEAN,
        refNorm: REF_NORM,
        atomResSlot: batchResSlot,
        atomIsBackbone: batchIsBb,
        resCount,
      },
      () => {
        const bSumAll = new Float64Array(resCount)
        const bCntAll = new Int32Array(resCount)
        const bSumBb = new Float64Array(resCount)
        const bCntBb = new Int32Array(resCount)
        const bSumSc = new Float64Array(resCount)
        const bCntSc = new Int32Array(resCount)
        for (let i = 0; i < count; i++) {
          const q = pearsonWithRef(sampled, i * PTS_PER_ATOM)
          if (!Number.isFinite(q)) continue
          const slot = batchResSlot[i]
          bSumAll[slot] += q
          bCntAll[slot]++
          if (batchIsBb[i]) {
            bSumBb[slot] += q
            bCntBb[slot]++
          } else {
            bSumSc[slot] += q
            bCntSc[slot]++
          }
        }
        return {
          resSumAll: bSumAll,
          resCntAll: bCntAll,
          resSumBb: bSumBb,
          resCntBb: bCntBb,
          resSumSc: bSumSc,
          resCntSc: bCntSc,
        }
      },
    )
    if (batchRes.inWorker) usedWorker = true
    const acc = batchRes.data
    for (let s = 0; s < resCount; s++) {
      resSumAll[s] += acc.resSumAll[s]
      resCntAll[s] += acc.resCntAll[s]
      resSumBb[s] += acc.resSumBb[s]
      resCntBb[s] += acc.resCntBb[s]
      resSumSc[s] += acc.resSumSc[s]
      resCntSc[s] += acc.resCntSc[s]
    }
  }

  return runHeavyTask(() => {
    const residues: ResidueQScore[] = []
    let sumQ = 0, sumBb = 0, cntBb = 0, sumSc = 0, cntSc = 0
    let danglingCount = 0, lowQCount = 0

    for (let slot = 0; slot < targetResidues.length; slot++) {
      if (resCntAll[slot] === 0) continue
      const ri = targetResidues[slot]
      const r = data.residues[ri]
      const qScore = Number((resSumAll[slot] / resCntAll[slot]).toFixed(3))
      const backboneQ = resCntBb[slot] > 0 ? Number((resSumBb[slot] / resCntBb[slot]).toFixed(3)) : null
      const sidechainQ = resCntSc[slot] > 0 ? Number((resSumSc[slot] / resCntSc[slot]).toFixed(3)) : null
      const danglingSidechain = backboneQ !== null && sidechainQ !== null && backboneQ >= 0.35 && sidechainQ < 0.2
      if (danglingSidechain) danglingCount++
      if (qScore < 0.3) lowQCount++

      let cx = 0, cy = 0, cz = 0, cnt = 0
      for (let ai = r.start; ai < r.end; ai++) {
        if (els[ai] === 'H' || els[ai] === 'D') continue
        cx += pos[ai * 3]; cy += pos[ai * 3 + 1]; cz += pos[ai * 3 + 2]; cnt++
      }
      if (cnt > 0) { cx /= cnt; cy /= cnt; cz /= cnt }

      residues.push({
        resIdx: ri,
        chainId: r.chainId,
        resName: r.resName,
        resSeq: r.resSeq,
        label: `${r.resName}${r.resSeq}:${r.chainId}`,
        qScore,
        backboneQ,
        sidechainQ,
        danglingSidechain,
        heavyCount: resCntAll[slot],
        center: [cx, cy, cz],
      })
      sumQ += qScore
      if (backboneQ !== null) { sumBb += backboneQ; cntBb++ }
      if (sidechainQ !== null) { sumSc += sidechainQ; cntSc++ }
    }

    const worstResidues = [...residues]
      .sort((a, b) => Number(b.danglingSidechain) - Number(a.danglingSidechain) || a.qScore - b.qScore)
      .slice(0, 30)

    const peakThreshold = Math.max(3.5, (mapInfo.iso || 1.5) * 1.45)
    const peaks = detectUnmodeledPeaks(data, peakThreshold)
    const resolutionA = mapInfo.emdbResolution ?? null

    return {
      structureId,
      structureName: data.name,
      mapName: mapInfo.name,
      resolutionA,
      expectedQ: expectedQForResolution(resolutionA),
      meanQ: residues.length ? Number((sumQ / residues.length).toFixed(3)) : 0,
      meanBackboneQ: cntBb ? Number((sumBb / cntBb).toFixed(3)) : 0,
      meanSidechainQ: cntSc ? Number((sumSc / cntSc).toFixed(3)) : 0,
      danglingCount,
      lowQCount,
      totalResidues: residues.length,
      residues,
      worstResidues,
      peaks,
      ms: Math.round(performance.now() - t0),
      inWorker: usedWorker,
    }
  })
}

/** 导出 Coot / Phenix / ChimeraX 待修残基与未建模密度峰清单 */
export function buildQScoreChecklistText(report: QScoreReport): string {
  const lines = [
    `# MolVision Cryo-EM Q-score & Unmodeled Density Peak Checklist`,
    `# Structure: ${report.structureName} | Map: ${report.mapName}`,
    `# Mean Q-score: ${report.meanQ.toFixed(3)} (Backbone ${report.meanBackboneQ.toFixed(3)} | Sidechain ${report.meanSidechainQ.toFixed(3)})${report.expectedQ !== null ? ` | Expected @ ${report.resolutionA}A: ~${report.expectedQ.toFixed(2)}` : ''}`,
    ``,
    `## Low-Q & Dangling Sidechain Residues (${report.worstResidues.length})`,
    `Residue,Chain,ResSeq,Q_Total,Q_Backbone,Q_Sidechain,Flag,ChimeraX_Cmd`,
    ...report.worstResidues.map((r) =>
      `${r.resName},${r.chainId},${r.resSeq},${r.qScore.toFixed(3)},${r.backboneQ?.toFixed(3) ?? ''},${r.sidechainQ?.toFixed(3) ?? ''},${r.danglingSidechain ? 'DANGLING_SC' : r.qScore < 0.3 ? 'LOW_Q' : 'OK'},"view /${r.chainId}:${r.resSeq}"`,
    ),
    ``,
    `## Unmodeled Positive Density Peaks (${report.peaks.length})`,
    `Peak,X,Y,Z,Sigma,NearestResidue,Dist_A`,
    ...report.peaks.map((p) => `P${p.id},${p.x},${p.y},${p.z},${p.sigma},${p.nearestResidue},${p.nearestDistA}`),
  ]
  return lines.join('\n')
}

interface QScoreStoreState {
  report: QScoreReport | null
  computing: boolean
  overlayVisible: boolean
  compute: () => Promise<QScoreReport | null>
  setOverlayVisible: (visible: boolean) => void
  colorByQScore: () => boolean
  clear: () => void
}

function qScoreColorHex(q: number): string {
  if (q >= 0.65) return '#0d9488'
  if (q >= 0.45) return '#38bdf8'
  if (q >= 0.25) return '#f59e0b'
  return '#e11d48'
}

function syncQScoreOverlay(report: QScoreReport | null, visible: boolean): void {
  if (!report || !visible) {
    engineRef.current?.setQScoreOverlay(null)
    return
  }
  const outliers = report.worstResidues
    .filter((r) => r.danglingSidechain || r.qScore < 0.3)
    .slice(0, 20)
    .map((r) => ({ x: r.center[0], y: r.center[1], z: r.center[2], q: r.qScore, dangling: r.danglingSidechain }))
  engineRef.current?.setQScoreOverlay({
    outliers,
    peaks: report.peaks.map((p) => ({ x: p.x, y: p.y, z: p.z, sigma: p.sigma })),
  })
}

export const useQScoreStore = create<QScoreStoreState>()((set, get) => ({
  report: null,
  computing: false,
  overlayVisible: true,

  compute: async () => {
    const activeId = useMolStore.getState().activeId
    if (!activeId) return null
    set({ computing: true })
    try {
      const rep = await computeQScoreReport(activeId)
      set({ report: rep, computing: false })
      syncQScoreOverlay(rep, get().overlayVisible)
      return rep
    } catch {
      set({ computing: false })
      return null
    }
  },

  setOverlayVisible: (visible) => {
    set({ overlayVisible: visible })
    syncQScoreOverlay(get().report, visible)
  },

  colorByQScore: () => {
    const rep = get().report
    if (!rep) return false
    const data = dataRegistry.get(rep.structureId)
    if (!data) return false
    const store = useMolStore.getState()
    store.setActive(rep.structureId)
    const buckets: Record<string, number[]> = { '#0d9488': [], '#38bdf8': [], '#f59e0b': [], '#e11d48': [] }
    for (const r of rep.residues) {
      const res = data.residues[r.resIdx]
      if (!res) continue
      const hex = qScoreColorHex(r.qScore)
      for (let ai = res.start; ai < res.end; ai++) buckets[hex].push(ai)
    }
    for (const [hex, indices] of Object.entries(buckets)) {
      if (!indices.length) continue
      store.setSelection(rep.structureId, indices)
      store.applyColor(hex)
    }
    return true
  },

  clear: () => {
    set({ report: null })
    engineRef.current?.setQScoreOverlay(null)
  },
}))

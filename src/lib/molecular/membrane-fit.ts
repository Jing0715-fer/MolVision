// 膜蛋白自动膜平面拟合引擎（OPM / PPM 启发式，纯 TypeScript 零依赖）：
// 结合跨膜螺旋疏水矩（Kyte-Doolittle）与 Trp/Tyr 芳香族界面环，在半球方向网格上优化膜法向量、中心与厚度，
// 并将全部残基定量划分为 胞外区 (Extracellular) / 跨膜区 (Transmembrane) / 胞内区 (Intracellular) 三区，支持一键选区。
import { create } from 'zustand'
import type { StructureData } from './parser'
import { poreAxis } from './pore'

export type MembraneZone = 'extracellular' | 'transmembrane' | 'intracellular'

export interface MembraneFitResult {
  structureId: string
  structureName: string
  /** 单位法向量（指向胞外侧 +Z） */
  normal: [number, number, number]
  /** 拟合膜平面中心（世界坐标 Å） */
  center: [number, number, number]
  /** 拟合疏水核心厚度（Å，通常 24–36 Å） */
  thickness: number
  /** 跨膜区 / 胞外区 / 胞内区残基数 */
  tmResidues: number
  extraResidues: number
  intraResidues: number
  /** 位于膜边界 ±5 Å 界面环上的 Trp/Tyr 残基数 */
  aromaticBeltCount: number
  /** 跨膜区平均 Kyte-Doolittle 疏水性 */
  tmMeanHydropathy: number
  /** 拟合质量分（0–100） */
  confidence: number
  /** 三区原子索引（供一键选区与着色） */
  tmAtomIndices: number[]
  extraAtomIndices: number[]
  intraAtomIndices: number[]
  ms: number
  version: number
}

interface MembraneFitState {
  fit: MembraneFitResult | null
  setFit: (fit: MembraneFitResult | null) => void
  clear: () => void
}

export const useMembraneFitStore = create<MembraneFitState>()(set => ({
  fit: null,
  setFit: fit => set({ fit }),
  clear: () => set({ fit: null }),
}))

const KD: Record<string, number> = {
  ILE: 4.5, VAL: 4.2, LEU: 3.8, PHE: 2.8, CYS: 2.5, MET: 1.9, ALA: 1.8,
  GLY: -0.4, THR: -0.7, SER: -0.8, TRP: -0.9, TYR: -1.3, PRO: -1.6,
  HIS: -3.2, GLU: -3.5, GLN: -3.5, ASP: -3.5, ASN: -3.5, LYS: -3.9, ARG: -4.5,
}
const CHARGED = new Set(['ARG', 'LYS', 'ASP', 'GLU'])
const BELT_AROM = new Set(['TRP', 'TYR'])

let fitVersionSeq = 1

function generateFibonacciHemisphere(count: number): [number, number, number][] {
  const dirs: [number, number, number][] = []
  const golden = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i++) {
    const z = (i + 0.5) / count // [0, 1] 半球
    const r = Math.sqrt(Math.max(0, 1 - z * z))
    const theta = golden * i
    dirs.push([Math.cos(theta) * r, Math.sin(theta) * r, z])
  }
  return dirs
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}

export function fitMembranePlane(
  structureId: string,
  data: StructureData,
): { ok: true; fit: MembraneFitResult } | { ok: false; error: string } {
  const t0 = performance.now()
  const pos = data.atoms.positions
  const names = data.atoms.names

  // 提取所有蛋白残基的 Cα（或首个重原子）坐标与理化权重
  const caPts: Array<{
    x: number; y: number; z: number
    kd: number; isBelt: boolean; isCharged: boolean; isHelix: boolean; isStrand: boolean
    start: number; end: number
  }> = []

  let cx = 0, cy = 0, cz = 0
  let helixCnt = 0, strandCnt = 0
  for (const r of data.residues) {
    if (!r.polymer || r.water) continue
    let pick = -1
    for (let i = r.start; i < r.end; i++) {
      if (names[i].trim().toUpperCase() === 'CA') { pick = i; break }
    }
    if (pick < 0) pick = r.start
    const x = pos[pick * 3], y = pos[pick * 3 + 1], z = pos[pick * 3 + 2]
    const rn = r.resName.trim().toUpperCase()
    const isHelix = r.ss === 'H'
    const isStrand = r.ss === 'E'
    if (isHelix) helixCnt++
    if (isStrand) strandCnt++
    caPts.push({
      x, y, z,
      kd: KD[rn] ?? 0,
      isBelt: BELT_AROM.has(rn),
      isCharged: CHARGED.has(rn),
      isHelix,
      isStrand,
      start: r.start,
      end: r.end,
    })
    cx += x; cy += y; cz += z
  }

  if (caPts.length < 20) {
    return { ok: false, error: 'Too few polymer residues for membrane plane fitting' }
  }
  cx /= caPts.length; cy /= caPts.length; cz /= caPts.length
  const isBetaBarrel = strandCnt > helixCnt && strandCnt >= 40

  // 候选法向量：现有孔道/对称轴 + 160 个 Fibonacci 半球均匀采样方向
  const baseAxis = poreAxis(data)
  const symDir = normalize3(baseAxis.dir[0], baseAxis.dir[1], baseAxis.dir[2])
  const hasSymAxis = baseAxis.method === 'symmetry' || baseAxis.method === 'bio'
  const candidates: [number, number, number][] = [
    symDir,
    [0, 0, 1], [0, 1, 0], [1, 0, 0],
    ...generateFibonacciHemisphere(160),
  ]

  const nPts = caPts.length
  const proj = new Float32Array(nPts)

  const evalDirection = (
    nx: number, ny: number, nz: number,
    thicknesses: number[],
    zStep: number,
  ) => {
    let minZ = Infinity, maxZ = -Infinity
    for (let i = 0; i < nPts; i++) {
      const p = caPts[i]
      const z = (p.x - cx) * nx + (p.y - cy) * ny + (p.z - cz) * nz
      proj[i] = z
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    let bestScore = -Infinity
    let bestZc = 0
    let bestT = 30
    const zStart = minZ + 10
    const zEnd = maxZ - 10
    const lo = zStart < zEnd ? zStart : (minZ + maxZ) * 0.5
    const hi = zStart < zEnd ? zEnd : lo

    for (const T of thicknesses) {
      const halfT = T * 0.5
      for (let zc = lo; zc <= hi + 0.001; zc += zStep) {
        let hydroSum = 0
        let beltBonus = 0
        let chargedPen = 0
        let tmCnt = 0
        for (let i = 0; i < nPts; i++) {
          const dz = Math.abs(proj[i] - zc)
          const p = caPts[i]
          if (dz <= halfT) {
            tmCnt++
            // 跨膜核心疏水残基正向贡献（α-螺旋束或 β-桶均加权）
            const w = p.isHelix ? 1.15 : (isBetaBarrel && p.isStrand ? 1.05 : 0.9)
            hydroSum += p.kd * w
            if (p.isCharged && dz < halfT - 3.5) {
              // β-桶 porin 孔道内壁含大量极性/带电残基，降低惩罚避免膜板斜切桶身
              chargedPen += isBetaBarrel ? 1.6 : 4.2
            }
          }
          // Trp / Tyr 界面锚定环集中在膜边界 ±4.5 Å 处（外膜 β-桶芳香族箍环信号极强）
          if (p.isBelt) {
            const dEdge = Math.abs(dz - halfT)
            if (dEdge <= 4.5) {
              beltBonus += (1 - dEdge / 4.5) * (isBetaBarrel ? 5.2 : 3.8)
            }
          }
        }
        if (tmCnt < 12) continue
        // 对极端偏离标准厚度的解施加先验正则；若存在 Cn 生物/晶体学对称轴则奖励法向对齐
        const targetT = isBetaBarrel ? 26 : 30
        const prior = -Math.abs(T - targetT) * 1.2
        const symBonus = hasSymAxis ? Math.abs(nx * symDir[0] + ny * symDir[1] + nz * symDir[2]) * 18 : 0
        const score = hydroSum + beltBonus - chargedPen + prior + symBonus
        if (score > bestScore) {
          bestScore = score
          bestZc = zc
          bestT = T
        }
      }
    }
    return { score: bestScore, zc: bestZc, T: bestT }
  }

  // 第一阶段：粗扫方向 × 厚度 × 中心
  let bestDir: [number, number, number] = candidates[0]
  let bestRes = { score: -Infinity, zc: 0, T: 30 }
  for (const d of candidates) {
    const r = evalDirection(d[0], d[1], d[2], [26, 30, 34], 3.0)
    if (r.score > bestRes.score) {
      bestRes = r
      bestDir = d
    }
  }

  // 第二阶段：在最优法向量 ±10° 锥内精细优化法向量、厚度（24–36 Å 步长 2 Å）与中心（步长 1 Å）
  const up: [number, number, number] = Math.abs(bestDir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const u1 = normalize3(
    bestDir[1] * up[2] - bestDir[2] * up[1],
    bestDir[2] * up[0] - bestDir[0] * up[2],
    bestDir[0] * up[1] - bestDir[1] * up[0],
  )
  const u2 = normalize3(
    bestDir[1] * u1[2] - bestDir[2] * u1[1],
    bestDir[2] * u1[0] - bestDir[0] * u1[2],
    bestDir[0] * u1[1] - bestDir[1] * u1[0],
  )

  let finalDir = bestDir
  let finalRes = evalDirection(bestDir[0], bestDir[1], bestDir[2], [24, 26, 28, 30, 32, 34, 36], 1.0)
  for (const tiltDeg of [3, 6, 9]) {
    const rad = (tiltDeg * Math.PI) / 180
    const s = Math.sin(rad)
    const c = Math.cos(rad)
    for (let k = 0; k < 8; k++) {
      const phi = (k * Math.PI) / 4
      const dx = Math.cos(phi) * s
      const dy = Math.sin(phi) * s
      const cand = normalize3(
        bestDir[0] * c + u1[0] * dx + u2[0] * dy,
        bestDir[1] * c + u1[1] * dx + u2[1] * dy,
        bestDir[2] * c + u1[2] * dx + u2[2] * dy,
      )
      const r = evalDirection(cand[0], cand[1], cand[2], [24, 26, 28, 30, 32, 34, 36], 1.0)
      if (r.score > finalRes.score) {
        finalRes = r
        finalDir = cand
      }
    }
  }

  // 计算最终中心坐标与三区（胞外 / 跨膜 / 胞内）原子索引
  const halfT = finalRes.T * 0.5
  const center: [number, number, number] = [
    cx + finalDir[0] * finalRes.zc,
    cy + finalDir[1] * finalRes.zc,
    cz + finalDir[2] * finalRes.zc,
  ]

  const tmAtomIndices: number[] = []
  const extraAtomIndices: number[] = []
  const intraAtomIndices: number[] = []
  let tmResidues = 0, extraResidues = 0, intraResidues = 0
  let aromaticBeltCount = 0
  let tmKdSum = 0

  for (const p of caPts) {
    const z = (p.x - center[0]) * finalDir[0] + (p.y - center[1]) * finalDir[1] + (p.z - center[2]) * finalDir[2]
    if (p.isBelt && Math.abs(Math.abs(z) - halfT) <= 5.0) {
      aromaticBeltCount++
    }
    if (Math.abs(z) <= halfT) {
      tmResidues++
      tmKdSum += p.kd
      for (let i = p.start; i < p.end; i++) tmAtomIndices.push(i)
    } else if (z > halfT) {
      extraResidues++
      for (let i = p.start; i < p.end; i++) extraAtomIndices.push(i)
    } else {
      intraResidues++
      for (let i = p.start; i < p.end; i++) intraAtomIndices.push(i)
    }
  }

  const tmMeanHydropathy = tmResidues > 0 ? Number((tmKdSum / tmResidues).toFixed(2)) : 0
  // 综合跨膜疏水性与芳香环锚定数估算 0–100 置信度
  const rawConf = Math.round(
    Math.max(15, Math.min(99, 45 + tmMeanHydropathy * 18 + Math.min(25, aromaticBeltCount * 2.5))),
  )

  const fit: MembraneFitResult = {
    structureId,
    structureName: data.name,
    normal: [Number(finalDir[0].toFixed(4)), Number(finalDir[1].toFixed(4)), Number(finalDir[2].toFixed(4))],
    center: [Number(center[0].toFixed(2)), Number(center[1].toFixed(2)), Number(center[2].toFixed(2))],
    thickness: finalRes.T,
    tmResidues,
    extraResidues,
    intraResidues,
    aromaticBeltCount,
    tmMeanHydropathy,
    confidence: rawConf,
    tmAtomIndices,
    extraAtomIndices,
    intraAtomIndices,
    ms: Math.round(performance.now() - t0),
    version: fitVersionSeq++,
  }
  useMembraneFitStore.getState().setFit(fit)
  return { ok: true, fit }
}

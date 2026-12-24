// 口袋水分子桥连网络与金属配位几何诊断引擎（纯 TypeScript，零外部依赖）
import { create } from 'zustand'
import type { StructureData } from './parser'

export interface WaterBridge {
  waterAtomIndex: number
  waterLabel: string
  pos: [number, number, number]
  bfactor: number
  proteinPartners: Array<{ label: string; atomIndex: number; pos: [number, number, number]; distance: number }>
  ligandPartners: Array<{ label: string; atomIndex: number; pos: [number, number, number]; distance: number }>
  kind: 'ligand-bridge' | 'chain-bridge' | 'pocket-ordered'
  conservedScore: number // 0-100（越低 B-factor 且多伙伴越高）
}

export interface MetalDonor {
  atomIndex: number
  label: string
  element: string
  pos: [number, number, number]
  distance: number
  idealDistance: number
  deviation: number
}

export interface MetalSite {
  metalAtomIndex: number
  element: string
  label: string
  pos: [number, number, number]
  coordinationNumber: number
  geometry: 'Tetrahedral' | 'Octahedral' | 'Square Planar' | 'Trigonal' | 'Linear' | 'Irregular'
  meanDistance: number
  idealDistance: number
  rmsdDistance: number
  meanAngleErrorDeg: number
  status: 'ok' | 'warn' | 'bad'
  donors: MetalDonor[]
  shellAtomIndices: number[]
}

export interface WaterMetalReport {
  structureId: string
  structureName: string
  totalWaters: number
  bridgingWaters: WaterBridge[]
  orderedPocketWaters: WaterBridge[]
  metalSites: MetalSite[]
  allBridgeAtomIndices: number[]
  allMetalShellAtomIndices: number[]
  ms: number
}

const METAL_IDEAL: Record<string, { ideal: number; cutoff: number }> = {
  ZN: { ideal: 2.08, cutoff: 2.65 },
  MG: { ideal: 2.08, cutoff: 2.70 },
  CA: { ideal: 2.38, cutoff: 2.95 },
  FE: { ideal: 2.10, cutoff: 2.65 },
  MN: { ideal: 2.18, cutoff: 2.70 },
  CU: { ideal: 2.05, cutoff: 2.65 },
  CO: { ideal: 2.08, cutoff: 2.65 },
  NI: { ideal: 2.08, cutoff: 2.65 },
  NA: { ideal: 2.42, cutoff: 2.95 },
  K:  { ideal: 2.80, cutoff: 3.30 },
  CD: { ideal: 2.28, cutoff: 2.85 },
  HG: { ideal: 2.35, cutoff: 2.90 },
  PT: { ideal: 2.05, cutoff: 2.65 },
}

const POLAR_EL = new Set(['N', 'O', 'S', 'F'])
const DONOR_EL = new Set(['N', 'O', 'S'])

function atomLabel(data: StructureData, ai: number): string {
  return `${data.atoms.chainIds[ai]}:${data.atoms.resNames[ai]}${data.atoms.resSeqs[ai]}.${data.atoms.names[ai]}`
}

function atomPos(data: StructureData, ai: number): [number, number, number] {
  const o = ai * 3
  return [data.atoms.positions[o], data.atoms.positions[o + 1], data.atoms.positions[o + 2]]
}

function classifyMetalGeometry(
  metalPos: [number, number, number],
  donors: MetalDonor[],
): { geometry: MetalSite['geometry']; meanAngleErrorDeg: number } {
  const n = donors.length
  if (n < 2) return { geometry: 'Irregular', meanAngleErrorDeg: 0 }

  // 计算配位向量与两两 L-M-L 夹角
  const vecs = donors.map((d) => {
    const dx = d.pos[0] - metalPos[0]
    const dy = d.pos[1] - metalPos[1]
    const dz = d.pos[2] - metalPos[2]
    const len = Math.hypot(dx, dy, dz) || 1
    return [dx / len, dy / len, dz / len] as [number, number, number]
  })

  const angles: number[] = []
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dot = Math.max(-1, Math.min(1, vecs[i][0] * vecs[j][0] + vecs[i][1] * vecs[j][1] + vecs[i][2] * vecs[j][2]))
      angles.push((Math.acos(dot) * 180) / Math.PI)
    }
  }

  if (n === 2) {
    const err = Math.abs(angles[0] - 180)
    return { geometry: err <= 25 ? 'Linear' : 'Irregular', meanAngleErrorDeg: Math.round(err * 10) / 10 }
  }
  if (n === 3) {
    const err = angles.reduce((s, a) => s + Math.abs(a - 120), 0) / angles.length
    return { geometry: err <= 22 ? 'Trigonal' : 'Irregular', meanAngleErrorDeg: Math.round(err * 10) / 10 }
  }
  if (n === 4) {
    const tetErr = angles.reduce((s, a) => s + Math.abs(a - 109.5), 0) / angles.length
    const sorted = [...angles].sort((a, b) => a - b)
    // 平面四方：4 个 90° + 2 个 180°
    const sqErr =
      (sorted.slice(0, 4).reduce((s, a) => s + Math.abs(a - 90), 0) +
        sorted.slice(4).reduce((s, a) => s + Math.abs(a - 180), 0)) /
      6
    if (sqErr < tetErr && sqErr <= 18) {
      return { geometry: 'Square Planar', meanAngleErrorDeg: Math.round(sqErr * 10) / 10 }
    }
    if (tetErr <= 22) {
      return { geometry: 'Tetrahedral', meanAngleErrorDeg: Math.round(tetErr * 10) / 10 }
    }
    return { geometry: 'Irregular', meanAngleErrorDeg: Math.round(Math.min(tetErr, sqErr) * 10) / 10 }
  }
  if (n === 6) {
    const sorted = [...angles].sort((a, b) => a - b)
    // 八面体：12 个 90° + 3 个 180°
    const octErr =
      (sorted.slice(0, 12).reduce((s, a) => s + Math.abs(a - 90), 0) +
        sorted.slice(12).reduce((s, a) => s + Math.abs(a - 180), 0)) /
      15
    return { geometry: octErr <= 20 ? 'Octahedral' : 'Irregular', meanAngleErrorDeg: Math.round(octErr * 10) / 10 }
  }

  // 其他配位数（如 5 / 7 / 8）以 90° 近似衡量规整度
  const err = angles.reduce((s, a) => s + Math.min(Math.abs(a - 90), Math.abs(a - 180)), 0) / angles.length
  return { geometry: 'Irregular', meanAngleErrorDeg: Math.round(err * 10) / 10 }
}

/** 执行口袋水分子桥连网络与金属配位几何诊断 */
export function analyzeWaterAndMetals(structureId: string, data: StructureData): WaterMetalReport {
  const t0 = performance.now()
  const { atoms, residues } = data
  const pos = atoms.positions
  const els = atoms.elements

  const waterAtoms: number[] = []
  const metalAtoms: number[] = []
  const proteinPolar: number[] = []
  const ligandPolar: number[] = []
  const allDonors: number[] = []

  // 计算平均 B-factor 用于水分子保守性评分
  let bSum = 0
  let bCnt = 0
  for (let i = 0; i < atoms.count; i++) {
    const b = atoms.bfactors[i]
    if (b > 0) { bSum += b; bCnt++ }
  }
  const meanB = bCnt > 0 ? bSum / bCnt : 30

  for (let ri = 0; ri < residues.length; ri++) {
    const r = residues[ri]
    if (!r) continue
    if (r.water) {
      for (let ai = r.start; ai < r.end; ai++) {
        if (els[ai].toUpperCase() === 'O') {
          waterAtoms.push(ai)
          allDonors.push(ai)
        }
      }
      continue
    }
    if (r.polymer) {
      for (let ai = r.start; ai < r.end; ai++) {
        const el = els[ai].toUpperCase()
        if (POLAR_EL.has(el)) proteinPolar.push(ai)
        if (DONOR_EL.has(el)) allDonors.push(ai)
      }
      continue
    }
    // 非聚合物非水：区分金属离子与有机配体
    let heavy = 0
    for (let ai = r.start; ai < r.end; ai++) {
      const el = els[ai].toUpperCase()
      if (el !== 'H') heavy++
      if (METAL_IDEAL[el]) metalAtoms.push(ai)
    }
    if (heavy >= 4) {
      for (let ai = r.start; ai < r.end; ai++) {
        const el = els[ai].toUpperCase()
        if (POLAR_EL.has(el)) ligandPolar.push(ai)
        if (DONOR_EL.has(el)) allDonors.push(ai)
      }
    }
  }

  // 1. 水分子桥连网络分析（氢键阈值 3.5 Å）
  const hbCut2 = 3.5 * 3.5
  const bridgingWaters: WaterBridge[] = []
  const orderedPocketWaters: WaterBridge[] = []
  const bridgeAtomSet = new Set<number>()

  for (const wi of waterAtoms) {
    const wo = wi * 3
    const wx = pos[wo], wy = pos[wo + 1], wz = pos[wo + 2]

    const ligP: WaterBridge['ligandPartners'] = []
    for (let k = 0; k < ligandPolar.length; k++) {
      const ai = ligandPolar[k]
      const ao = ai * 3
      const dx = wx - pos[ao], dy = wy - pos[ao + 1], dz = wz - pos[ao + 2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= hbCut2 && d2 > 1.2) {
        ligP.push({ label: atomLabel(data, ai), atomIndex: ai, pos: atomPos(data, ai), distance: Math.round(Math.sqrt(d2) * 100) / 100 })
      }
    }

    const protP: WaterBridge['proteinPartners'] = []
    for (let k = 0; k < proteinPolar.length; k++) {
      const ai = proteinPolar[k]
      const ao = ai * 3
      const dx = wx - pos[ao], dy = wy - pos[ao + 1], dz = wz - pos[ao + 2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= hbCut2 && d2 > 1.2) {
        protP.push({ label: atomLabel(data, ai), atomIndex: ai, pos: atomPos(data, ai), distance: Math.round(Math.sqrt(d2) * 100) / 100 })
      }
    }

    if (protP.length === 0 && ligP.length === 0) continue

    protP.sort((a, b) => a.distance - b.distance)
    ligP.sort((a, b) => a.distance - b.distance)

    const bf = atoms.bfactors[wi] ?? meanB
    const bScore = Math.max(0, Math.min(60, Math.round(60 * (1 - bf / Math.max(20, meanB * 1.8)))))
    const partnerScore = Math.min(40, (protP.length + ligP.length * 2) * 10)
    const conservedScore = Math.min(100, bScore + partnerScore)

    const distinctChains = new Set(protP.map((p) => data.atoms.chainIds[p.atomIndex]))
    let kind: WaterBridge['kind'] | null = null
    if (ligP.length > 0 && protP.length > 0) {
      kind = 'ligand-bridge'
    } else if (distinctChains.size >= 2) {
      kind = 'chain-bridge'
    } else if (ligP.length > 0 || (protP.length >= 3 && bf <= meanB)) {
      kind = 'pocket-ordered'
    }

    if (!kind) continue
    const entry: WaterBridge = {
      waterAtomIndex: wi,
      waterLabel: `${atoms.chainIds[wi]}:HOH${atoms.resSeqs[wi]}`,
      pos: [wx, wy, wz],
      bfactor: Math.round(bf * 10) / 10,
      proteinPartners: protP.slice(0, 4),
      ligandPartners: ligP.slice(0, 4),
      kind,
      conservedScore,
    }

    if (kind === 'ligand-bridge' || kind === 'chain-bridge') {
      bridgingWaters.push(entry)
      bridgeAtomSet.add(wi)
      for (const p of entry.proteinPartners) bridgeAtomSet.add(p.atomIndex)
      for (const l of entry.ligandPartners) bridgeAtomSet.add(l.atomIndex)
    } else {
      orderedPocketWaters.push(entry)
    }
  }

  bridgingWaters.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'ligand-bridge' ? -1 : 1
    return b.conservedScore - a.conservedScore
  })
  orderedPocketWaters.sort((a, b) => b.conservedScore - a.conservedScore)

  // 2. 金属配位几何诊断
  const metalSites: MetalSite[] = []
  const metalShellSet = new Set<number>()

  for (const mi of metalAtoms) {
    const el = els[mi].toUpperCase()
    const spec = METAL_IDEAL[el]
    if (!spec) continue
    const mo = mi * 3
    const mx = pos[mo], my = pos[mo + 1], mz = pos[mo + 2]
    const cut2 = spec.cutoff * spec.cutoff

    const donors: MetalDonor[] = []
    for (let k = 0; k < allDonors.length; k++) {
      const ai = allDonors[k]
      if (ai === mi) continue
      const ao = ai * 3
      const dx = mx - pos[ao], dy = my - pos[ao + 1], dz = mz - pos[ao + 2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= cut2 && d2 > 0.8) {
        const d = Math.sqrt(d2)
        donors.push({
          atomIndex: ai,
          label: atomLabel(data, ai),
          element: els[ai].toUpperCase(),
          pos: [pos[ao], pos[ao + 1], pos[ao + 2]],
          distance: Math.round(d * 100) / 100,
          idealDistance: spec.ideal,
          deviation: Math.round((d - spec.ideal) * 100) / 100,
        })
      }
    }

    donors.sort((a, b) => a.distance - b.distance)
    const meanDist = donors.length > 0 ? donors.reduce((s, d) => s + d.distance, 0) / donors.length : 0
    const rmsdDist =
      donors.length > 0
        ? Math.sqrt(donors.reduce((s, d) => s + (d.distance - spec.ideal) ** 2, 0) / donors.length)
        : 0
    const { geometry, meanAngleErrorDeg } = classifyMetalGeometry([mx, my, mz], donors)

    let status: MetalSite['status'] = 'ok'
    if (donors.length === 0 || rmsdDist > 0.35 || meanAngleErrorDeg > 25) status = 'bad'
    else if (rmsdDist > 0.20 || meanAngleErrorDeg > 15 || geometry === 'Irregular') status = 'warn'

    const shellAtomIndices = [mi, ...donors.map((d) => d.atomIndex)]
    for (const idx of shellAtomIndices) metalShellSet.add(idx)

    metalSites.push({
      metalAtomIndex: mi,
      element: el,
      label: `${atoms.chainIds[mi]}:${atoms.resNames[mi]}${atoms.resSeqs[mi]}`,
      pos: [mx, my, mz],
      coordinationNumber: donors.length,
      geometry,
      meanDistance: Math.round(meanDist * 100) / 100,
      idealDistance: spec.ideal,
      rmsdDistance: Math.round(rmsdDist * 100) / 100,
      meanAngleErrorDeg,
      status,
      donors,
      shellAtomIndices,
    })
  }

  return {
    structureId,
    structureName: data.name || structureId,
    totalWaters: waterAtoms.length,
    bridgingWaters: bridgingWaters.slice(0, 60),
    orderedPocketWaters: orderedPocketWaters.slice(0, 40),
    metalSites,
    allBridgeAtomIndices: Array.from(bridgeAtomSet),
    allMetalShellAtomIndices: Array.from(metalShellSet),
    ms: Math.round(performance.now() - t0),
  }
}

export function exportWaterMetalCsv(report: WaterMetalReport): string {
  const lines: string[] = []
  lines.push('# Bridging & Conserved Pocket Waters')
  lines.push('Water,Kind,Bfactor,ConservedScore,ProteinPartners,LigandPartners')
  for (const w of [...report.bridgingWaters, ...report.orderedPocketWaters]) {
    lines.push([
      w.waterLabel,
      w.kind,
      w.bfactor.toFixed(1),
      w.conservedScore,
      `"${w.proteinPartners.map((p) => `${p.label}(${p.distance}A)`).join('; ')}"`,
      `"${w.ligandPartners.map((l) => `${l.label}(${l.distance}A)`).join('; ')}"`,
    ].join(','))
  }
  lines.push('')
  lines.push('# Metal Coordination Sites')
  lines.push('Metal,Element,CN,Geometry,MeanDist_A,IdealDist_A,RmsdDist_A,AngleErr_Deg,Status,Donors')
  for (const m of report.metalSites) {
    lines.push([
      m.label,
      m.element,
      m.coordinationNumber,
      m.geometry,
      m.meanDistance.toFixed(2),
      m.idealDistance.toFixed(2),
      m.rmsdDistance.toFixed(2),
      m.meanAngleErrorDeg.toFixed(1),
      m.status,
      `"${m.donors.map((d) => `${d.label}(${d.distance}A)`).join('; ')}"`,
    ].join(','))
  }
  return lines.join('\n')
}

interface WaterMetalState {
  report: WaterMetalReport | null
  showOverlay: boolean
  setReport: (report: WaterMetalReport | null) => void
  setShowOverlay: (show: boolean) => void
  clear: () => void
}

export const useWaterMetalStore = create<WaterMetalState>((set) => ({
  report: null,
  showOverlay: true,
  setReport: (report) => set({ report }),
  setShowOverlay: (showOverlay) => set({ showOverlay }),
  clear: () => set({ report: null }),
}))

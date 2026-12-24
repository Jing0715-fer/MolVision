// MolVision v6.0-B/C 药化多配体同口袋 SAR 对比工作台引擎（WebWorker 批量 IFP + 活性表匹配 + 保守水置换 + Activity Cliff 差分）
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { useDockingStore } from './docking'
import { useAnnotationStore } from './annotations'
import { emitSarExportToHost } from './bridge'
import { runWorkerKernel } from './worker-pool'

export const IFP_HBOND = 1
export const IFP_HALOGEN = 2
export const IFP_SALT = 4
export const IFP_HYDROPHOBIC = 8
export const IFP_COVALENT = 16

export interface SarPocketResidue {
  resIdx: number
  label: string
  chainId: string
  resName: string
  resSeq: number
  charged: boolean
  hitCount: number
}

export interface SarLigandEntry {
  id: string
  name: string
  source: 'docking' | 'structure'
  structureId?: string
  poseIndex?: number
  affinityKcal: number | null
  ic50nM: number | null
  pIC50: number | null
  totalInteractions: number
  hbondCount: number
  halogenCount: number
  covalentCount: number
  displacedWaters: string[]
}

export interface SarReport {
  receptorId: string
  receptorName: string
  source: 'docking' | 'structures'
  ligands: SarLigandEntry[]
  residues: SarPocketResidue[]
  /** 按 ligandIdx * residues.length + resColIdx 索引的位掩码 */
  masks: Uint8Array
  minDists: Float32Array
  waterLabels: string[]
  ms: number
  inWorker: boolean
}

export interface SarCliffDiff {
  refName: string
  cmpName: string
  deltaPic50: number | null
  deltaAffinity: number | null
  gained: Array<{ residueLabel: string; types: string[] }>
  lost: Array<{ residueLabel: string; types: string[] }>
  newlyDisplacedWaters: string[]
}

const CHARGED_RES = new Set(['ASP', 'GLU', 'LYS', 'ARG', 'HIS', 'HIP'])

export function decodeIfpMask(mask: number): string[] {
  const out: string[] = []
  if (mask & IFP_COVALENT) out.push('Cov')
  if (mask & IFP_HBOND) out.push('H')
  if (mask & IFP_HALOGEN) out.push('X')
  if (mask & IFP_SALT) out.push('S')
  if (mask & IFP_HYDROPHOBIC) out.push('Φ')
  return out
}

/** 解析用户粘贴的活性 CSV（支持 Name,IC50_nM 或 Name,pIC50 或 Name,IC50_nM,pIC50） */
export function parseActivityCsv(csvText: string): Map<string, { ic50nM: number | null; pIC50: number | null }> {
  const map = new Map<string, { ic50nM: number | null; pIC50: number | null }>()
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return map

  let hasHeader = false
  let ic50Col = 1
  let pic50Col = -1
  const firstCols = lines[0].split(/[,\t;]+/).map((s) => s.trim().toLowerCase())
  if (firstCols.some((c) => c.includes('name') || c.includes('ligand') || c.includes('ic50') || c.includes('pic50') || c.includes('id'))) {
    hasHeader = true
    const i1 = firstCols.findIndex((c) => c.includes('ic50') && !c.includes('pic50'))
    const i2 = firstCols.findIndex((c) => c.includes('pic50') || c.includes('pki'))
    if (i1 >= 0) ic50Col = i1
    if (i2 >= 0) pic50Col = i2
  }

  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const cols = lines[i].split(/[,\t;]+/).map((s) => s.trim().replace(/^"|"$/g, ''))
    const key = (cols[0] ?? '').toLowerCase()
    if (!key) continue
    let ic50nM: number | null = null
    let pIC50: number | null = null
    if (pic50Col >= 0 && cols[pic50Col]) {
      const v = parseFloat(cols[pic50Col])
      if (Number.isFinite(v)) pIC50 = Number(v.toFixed(2))
    }
    if (ic50Col >= 0 && cols[ic50Col]) {
      const v = parseFloat(cols[ic50Col])
      if (Number.isFinite(v) && v > 0) {
        if (pic50Col < 0 && v <= 14 && v >= 3 && firstCols[1]?.includes('pic50')) {
          pIC50 = Number(v.toFixed(2))
        } else {
          ic50nM = v
          if (pIC50 === null) pIC50 = Number((9 - Math.log10(v)).toFixed(2))
        }
      }
    }
    map.set(key, { ic50nM, pIC50 })
  }
  return map
}

interface SarWorkerResult {
  masks: Uint8Array
  minDists: Float32Array
  displacedWaters: number[][]
}

function runSarIfpFallback(
  ligands: Array<{ coords: Float32Array; elements: string[] }>,
  residues: Array<{ coords: Float32Array; elements: string[]; charged: boolean; cysSgIdx: number }>,
  waterCoords: Float32Array,
): SarWorkerResult {
  const nLig = ligands.length
  const nRes = residues.length
  const masks = new Uint8Array(nLig * nRes)
  const minDists = new Float32Array(nLig * nRes)
  minDists.fill(99.9)
  const displacedWaters: number[][] = []
  const isPolar = (el: string) => el === 'N' || el === 'O' || el === 'S' || el === 'F'
  const isHalogen = (el: string) => el === 'CL' || el === 'BR' || el === 'I'

  for (let li = 0; li < nLig; li++) {
    const lc = ligands[li].coords
    const le = ligands[li].elements
    for (let ri = 0; ri < nRes; ri++) {
      const res = residues[ri]
      const rc = res.coords
      const re = res.elements
      let mask = 0
      let bestD2 = 9999
      for (let a = 0; a < le.length; a++) {
        const lx = lc[a * 3], ly = lc[a * 3 + 1], lz = lc[a * 3 + 2]
        const ela = le[a]
        const laPol = isPolar(ela)
        const laHal = isHalogen(ela)
        const laCar = ela === 'C'
        for (let b = 0; b < re.length; b++) {
          const dx = lx - rc[b * 3], dy = ly - rc[b * 3 + 1], dz = lz - rc[b * 3 + 2]
          const d2 = dx * dx + dy * dy + dz * dz
          if (d2 > 17.64) continue
          if (d2 < bestD2) bestD2 = d2
          const elb = re[b]
          if (b === res.cysSgIdx && d2 <= 12.25) mask |= IFP_COVALENT
          if (laPol && isPolar(elb) && d2 <= 12.25) mask |= IFP_HBOND
          if (laHal && (elb === 'O' || elb === 'N' || elb === 'S') && d2 <= 13.69) mask |= IFP_HALOGEN
          if (res.charged && laPol && (elb === 'N' || elb === 'O') && d2 <= 17.64) mask |= IFP_SALT
          if ((laCar || laHal) && elb === 'C' && d2 <= 16.0) mask |= IFP_HYDROPHOBIC
        }
      }
      masks[li * nRes + ri] = mask
      minDists[li * nRes + ri] = bestD2 < 9999 ? Math.sqrt(bestD2) : 99.9
    }
    const disp: number[] = []
    const nW = Math.floor(waterCoords.length / 3)
    for (let wi = 0; wi < nW; wi++) {
      const wx = waterCoords[wi * 3], wy = waterCoords[wi * 3 + 1], wz = waterCoords[wi * 3 + 2]
      for (let a = 0; a < le.length; a++) {
        const dx = lc[a * 3] - wx, dy = lc[a * 3 + 1] - wy, dz = lc[a * 3 + 2] - wz
        if (dx * dx + dy * dy + dz * dz < 4.84) { disp.push(wi); break }
      }
    }
    displacedWaters.push(disp)
  }
  return { masks, minDists, displacedWaters }
}

/** 计算当前多配体同口袋 SAR 交互指纹矩阵（优先消费 Docking Poses，否则聚合所有已加载结构中的有机配体） */
export async function computeSarMatrix(activityCsv = ''): Promise<SarReport | null> {
  const t0 = performance.now()
  const molStore = useMolStore.getState()
  const receptorId = molStore.activeId ?? molStore.structures[0]?.id
  if (!receptorId) return null
  const receptor = dataRegistry.get(receptorId)
  if (!receptor) return null

  const activityMap = parseActivityCsv(activityCsv)
  const rawLigands: Array<{
    id: string
    name: string
    source: 'docking' | 'structure'
    structureId?: string
    poseIndex?: number
    affinityKcal: number | null
    sdIc50nM?: number | null
    sdPic50?: number | null
    coords: Float32Array
    elements: string[]
  }> = []

  // 1. 优先采集 Docking 多构象位姿
  const dock = useDockingStore.getState()
  let source: 'docking' | 'structures' = 'structures'
  if (dock.poses.length > 0) {
    source = 'docking'
    for (const p of dock.poses.slice(0, 30)) {
      const heavy = p.atoms.filter((a) => a.element.toUpperCase() !== 'H')
      if (!heavy.length) continue
      const coords = new Float32Array(heavy.length * 3)
      const elements: string[] = []
      for (let i = 0; i < heavy.length; i++) {
        coords[i * 3] = heavy[i].x
        coords[i * 3 + 1] = heavy[i].y
        coords[i * 3 + 2] = heavy[i].z
        elements.push(heavy[i].element.toUpperCase())
      }
      rawLigands.push({
        id: `pose-${p.index}`,
        name: p.title || `Pose_${p.index + 1}`,
        source: 'docking',
        poseIndex: p.index,
        affinityKcal: p.affinityKcal,
        sdIc50nM: p.ic50nM ?? null,
        sdPic50: p.pIC50 ?? null,
        coords,
        elements,
      })
    }
  } else {
    // 2. 否则采集所有已加载结构中的非水有机配体（>= 4 重原子）
    for (const s of molStore.structures) {
      const d = dataRegistry.get(s.id)
      if (!d) continue
      for (let ri = 0; ri < d.residues.length; ri++) {
        const r = d.residues[ri]
        if (!r || r.polymer || r.water) continue
        const cArr: number[] = []
        const eArr: string[] = []
        for (let ai = r.start; ai < r.end; ai++) {
          const el = d.atoms.elements[ai].toUpperCase()
          if (el === 'H' || el === 'D') continue
          cArr.push(d.atoms.positions[ai * 3], d.atoms.positions[ai * 3 + 1], d.atoms.positions[ai * 3 + 2])
          eArr.push(el)
        }
        if (eArr.length < 4) continue
        rawLigands.push({
          id: `${s.id}:${r.chainId}:${r.resName}${r.resSeq}`,
          name: molStore.structures.length > 1 ? `${s.name.replace(/\.[^.]+$/, '')}:${r.resName}` : `${r.resName}${r.resSeq}:${r.chainId}`,
          source: 'structure',
          structureId: s.id,
          affinityKcal: null,
          coords: new Float32Array(cArr),
          elements: eArr,
        })
        if (rawLigands.length >= 30) break
      }
      if (rawLigands.length >= 30) break
    }
  }

  if (rawLigands.length === 0) return null

  // 计算全部配体并集包围盒 + 6.0 Å 预筛口袋残基与参考晶体水
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (const lig of rawLigands) {
    for (let i = 0; i < lig.coords.length; i += 3) {
      const x = lig.coords[i], y = lig.coords[i + 1], z = lig.coords[i + 2]
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }
  }
  const pad = 6.0
  minX -= pad; minY -= pad; minZ -= pad
  maxX += pad; maxY += pad; maxZ += pad

  const pocketPayload: Array<{
    resIdx: number
    label: string
    chainId: string
    resName: string
    resSeq: number
    charged: boolean
    cysSgIdx: number
    coords: Float32Array
    elements: string[]
  }> = []

  const waterCoordsList: number[] = []
  const waterLabels: string[] = []
  const pos = receptor.atoms.positions
  const els = receptor.atoms.elements
  const names = receptor.atoms.names

  for (let ri = 0; ri < receptor.residues.length; ri++) {
    const r = receptor.residues[ri]
    if (!r) continue
    if (r.water) {
      for (let ai = r.start; ai < r.end; ai++) {
        if (els[ai].toUpperCase() === 'H') continue
        const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
        if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) {
          waterCoordsList.push(x, y, z)
          waterLabels.push(`W${r.resSeq}:${r.chainId}`)
        }
        break
      }
      continue
    }
    if (!r.polymer) continue
    let inBox = false
    const cArr: number[] = []
    const eArr: string[] = []
    let cysSgIdx = -1
    for (let ai = r.start; ai < r.end; ai++) {
      const el = els[ai].toUpperCase()
      if (el === 'H' || el === 'D') continue
      const x = pos[ai * 3], y = pos[ai * 3 + 1], z = pos[ai * 3 + 2]
      if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) inBox = true
      if (r.resName === 'CYS' && names[ai].trim().toUpperCase() === 'SG') cysSgIdx = eArr.length
      cArr.push(x, y, z)
      eArr.push(el)
    }
    if (!inBox || eArr.length === 0) continue
    pocketPayload.push({
      resIdx: ri,
      label: `${r.resName}${r.resSeq}:${r.chainId}`,
      chainId: r.chainId,
      resName: r.resName,
      resSeq: r.resSeq,
      charged: CHARGED_RES.has(r.resName),
      cysSgIdx,
      coords: new Float32Array(cArr),
      elements: eArr,
    })
  }

  if (pocketPayload.length === 0) return null
  const waterCoords = new Float32Array(waterCoordsList)

  const workerRes = await runWorkerKernel<SarWorkerResult>(
    'sar-ifp',
    {
      ligands: rawLigands.map((l) => ({ coords: l.coords, elements: l.elements })),
      residues: pocketPayload.map((r) => ({ coords: r.coords, elements: r.elements, charged: r.charged, cysSgIdx: r.cysSgIdx })),
      waters: { coords: waterCoords },
    },
    () => runSarIfpFallback(rawLigands, pocketPayload, waterCoords),
  )

  // 仅保留至少与 1 个配体发生接触的口袋残基列，按命中次数降序取前 24 列
  const nLig = rawLigands.length
  const nRawRes = pocketPayload.length
  const colOrder: Array<{ rawCol: number; hits: number }> = []
  for (let rc = 0; rc < nRawRes; rc++) {
    let hits = 0
    for (let li = 0; li < nLig; li++) {
      if (workerRes.data.masks[li * nRawRes + rc] !== 0) hits++
    }
    if (hits > 0) colOrder.push({ rawCol: rc, hits })
  }
  colOrder.sort((a, b) => b.hits - a.hits)
  const keptCols = colOrder.slice(0, 24)
  const nRes = keptCols.length

  const residues: SarPocketResidue[] = keptCols.map(({ rawCol, hits }) => ({
    resIdx: pocketPayload[rawCol].resIdx,
    label: pocketPayload[rawCol].label,
    chainId: pocketPayload[rawCol].chainId,
    resName: pocketPayload[rawCol].resName,
    resSeq: pocketPayload[rawCol].resSeq,
    charged: pocketPayload[rawCol].charged,
    hitCount: hits,
  }))

  const compactMasks = new Uint8Array(nLig * nRes)
  const compactDists = new Float32Array(nLig * nRes)
  const ligands: SarLigandEntry[] = rawLigands.map((lig, li) => {
    let totalInteractions = 0
    let hbondCount = 0
    let halogenCount = 0
    let covalentCount = 0
    for (let ci = 0; ci < nRes; ci++) {
      const rawIdx = li * nRawRes + keptCols[ci].rawCol
      const m = workerRes.data.masks[rawIdx]
      compactMasks[li * nRes + ci] = m
      compactDists[li * nRes + ci] = workerRes.data.minDists[rawIdx]
      if (m !== 0) totalInteractions++
      if (m & IFP_HBOND) hbondCount++
      if (m & IFP_HALOGEN) halogenCount++
      if (m & IFP_COVALENT) covalentCount++
    }
    const act = activityMap.get(lig.name.toLowerCase()) ?? activityMap.get(lig.id.toLowerCase())
    const dispLabels = (workerRes.data.displacedWaters[li] ?? []).map((wi) => waterLabels[wi]).filter(Boolean)
    return {
      id: lig.id,
      name: lig.name,
      source: lig.source,
      structureId: lig.structureId,
      poseIndex: lig.poseIndex,
      affinityKcal: lig.affinityKcal,
      ic50nM: act?.ic50nM ?? lig.sdIc50nM ?? null,
      pIC50: act?.pIC50 ?? lig.sdPic50 ?? null,
      totalInteractions,
      hbondCount,
      halogenCount,
      covalentCount,
      displacedWaters: dispLabels,
    }
  })

  return {
    receptorId,
    receptorName: receptor.name,
    source,
    ligands,
    residues,
    masks: compactMasks,
    minDists: compactDists,
    waterLabels,
    ms: Math.round(performance.now() - t0),
    inWorker: workerRes.inWorker,
  }
}

/** 计算两个配体间的 Activity Cliff 交互差分 */
export function computeSarCliffDiff(report: SarReport, refIdx: number, cmpIdx: number): SarCliffDiff | null {
  const refLig = report.ligands[refIdx]
  const cmpLig = report.ligands[cmpIdx]
  if (!refLig || !cmpLig || refIdx === cmpIdx) return null
  const nRes = report.residues.length
  const gained: Array<{ residueLabel: string; types: string[] }> = []
  const lost: Array<{ residueLabel: string; types: string[] }> = []

  for (let c = 0; c < nRes; c++) {
    const rm = report.masks[refIdx * nRes + c]
    const cm = report.masks[cmpIdx * nRes + c]
    const gainBits = cm & ~rm
    const lossBits = rm & ~cm
    if (gainBits) gained.push({ residueLabel: report.residues[c].label, types: decodeIfpMask(gainBits) })
    if (lossBits) lost.push({ residueLabel: report.residues[c].label, types: decodeIfpMask(lossBits) })
  }
  const refW = new Set(refLig.displacedWaters)
  const newlyDisplacedWaters = cmpLig.displacedWaters.filter((w) => !refW.has(w))

  return {
    refName: refLig.name,
    cmpName: cmpLig.name,
    deltaPic50: refLig.pIC50 !== null && cmpLig.pIC50 !== null ? Number((cmpLig.pIC50 - refLig.pIC50).toFixed(2)) : null,
    deltaAffinity: refLig.affinityKcal !== null && cmpLig.affinityKcal !== null ? Number((cmpLig.affinityKcal - refLig.affinityKcal).toFixed(2)) : null,
    gained,
    lost,
    newlyDisplacedWaters,
  }
}

/** 导出完整 SAR IFP 矩阵为 CSV */
export function buildSarCsv(report: SarReport): string {
  const header = ['Ligand', 'IC50_nM', 'pIC50', 'Affinity_kcal', 'DisplacedWaters', ...report.residues.map((r) => r.label)]
  const rows = [header.join(',')]
  const nRes = report.residues.length
  for (let li = 0; li < report.ligands.length; li++) {
    const l = report.ligands[li]
    const cells = [
      `"${l.name.replace(/"/g, '""')}"`,
      l.ic50nM ?? '',
      l.pIC50 ?? '',
      l.affinityKcal ?? '',
      `"${l.displacedWaters.join(';')}"`,
      ...report.residues.map((_, c) => decodeIfpMask(report.masks[li * nRes + c]).join('+')),
    ]
    rows.push(cells.join(','))
  }
  return rows.join('\n')
}

interface SarWorkbenchState {
  report: SarReport | null
  computing: boolean
  activityCsv: string
  refIndex: number
  cmpIndex: number
  setActivityCsv: (csv: string) => void
  setRefIndex: (idx: number) => void
  setCmpIndex: (idx: number) => void
  run: () => Promise<SarReport | null>
  focusCell: (ligandIdx: number, resColIdx: number) => void
  pinDiffToReview: () => boolean
  clear: () => void
}

export const useSarWorkbenchStore = create<SarWorkbenchState>()((set, get) => ({
  report: null,
  computing: false,
  activityCsv: '',
  refIndex: 0,
  cmpIndex: 1,

  setActivityCsv: (activityCsv) => set({ activityCsv }),
  setRefIndex: (refIndex) => set({ refIndex }),
  setCmpIndex: (cmpIndex) => set({ cmpIndex }),

  run: async () => {
    set({ computing: true })
    try {
      const rep = await computeSarMatrix(get().activityCsv)
      set({
        report: rep,
        computing: false,
        refIndex: 0,
        cmpIndex: rep && rep.ligands.length > 1 ? 1 : 0,
      })
      return rep
    } catch {
      set({ computing: false })
      return null
    }
  },

  focusCell: (ligandIdx, resColIdx) => {
    const rep = get().report
    if (!rep) return
    const lig = rep.ligands[ligandIdx]
    const resMeta = rep.residues[resColIdx]
    if (!lig || !resMeta) return

    if (lig.source === 'docking' && lig.poseIndex !== undefined) {
      useDockingStore.getState().setActiveIndex(lig.poseIndex)
    } else if (lig.structureId) {
      useMolStore.getState().setActive(lig.structureId)
    }

    const receptor = dataRegistry.get(rep.receptorId)
    const r = receptor?.residues[resMeta.resIdx]
    if (r) {
      const indices: number[] = []
      for (let ai = r.start; ai < r.end; ai++) indices.push(ai)
      useMolStore.getState().setSelection(rep.receptorId, indices)
      engineRef.current?.fitView([{ structureId: rep.receptorId, indices }])
    }
  },

  pinDiffToReview: () => {
    const rep = get().report
    if (!rep) return false
    const diff = computeSarCliffDiff(rep, get().refIndex, get().cmpIndex)
    if (!diff) return false
    const gainedTxt = diff.gained.map((g) => `${g.residueLabel}(${g.types.join('+')})`).join(', ') || 'None'
    const lostTxt = diff.lost.map((l) => `${l.residueLabel}(${l.types.join('+')})`).join(', ') || 'None'
    const body = [
      diff.deltaPic50 !== null ? `ΔpIC50: ${diff.deltaPic50 > 0 ? '+' : ''}${diff.deltaPic50}` : null,
      diff.deltaAffinity !== null ? `ΔScore: ${diff.deltaAffinity > 0 ? '+' : ''}${diff.deltaAffinity} kcal/mol` : null,
      `+Gained: ${gainedTxt}`,
      `-Lost: ${lostTxt}`,
      diff.newlyDisplacedWaters.length ? `Displaced H2O: ${diff.newlyDisplacedWaters.join(', ')}` : null,
    ].filter(Boolean).join(' | ')

    const created = useAnnotationStore.getState().addPinFromCurrent({
      title: `SAR Cliff: ${diff.cmpName} vs ${diff.refName}`,
      body,
      category: 'hotspot',
      severity: 'P1',
    })
    emitSarExportToHost({ receptor: rep.receptorName, diff, exportedAt: new Date().toISOString() })
    return !!created
  },

  clear: () => set({ report: null }),
}))

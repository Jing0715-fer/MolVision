// 全蛋白分子内/界面稳定化相互作用网络分析引擎（零外部依赖）：
// 自动探测二硫键（S–S）、盐桥（Asp/Glu ↔ Lys/Arg/His）与芳香族 π-π 堆积（Phe/Tyr/His/Trp），
// 区分链内（intra）与链间界面（inter），供 3D 渲染叠加层、AnalysisPanel 筛选统计与命令行共用。
import { create } from 'zustand'
import type { StructureData } from './parser'

export type StabilizingType = 'disulfide' | 'salt_bridge' | 'pi_stack'
export type StabilizingScope = 'all' | 'intra' | 'inter'

export interface StabilizingInteraction {
  id: string
  type: StabilizingType
  scope: 'intra' | 'inter'
  resA: number
  resB: number
  chainA: string
  chainB: string
  resLabelA: string
  resLabelB: string
  atomLabelA: string
  atomLabelB: string
  distance: number
  /** π-π 堆积平面法线锐角（度：0°=平行面对面，90°=T型边对面） */
  angle?: number
  piMode?: 'parallel' | 't_shaped'
  posA: [number, number, number]
  posB: [number, number, number]
  selectExpr: string
}

export interface StabilizingCounts {
  total: number
  disulfide: number
  salt_bridge: number
  pi_stack: number
  intra: number
  inter: number
}

export interface StabilizingNetworkReport {
  structureId: string
  structureName: string
  interactions: StabilizingInteraction[]
  counts: StabilizingCounts
  ssCutoff: number
  saltCutoff: number
  piCutoff: number
  includeHis: boolean
  ms: number
}

interface StabilizingNetState {
  report: StabilizingNetworkReport | null
  visible3D: boolean
  typeFilter: Record<StabilizingType, boolean>
  scopeFilter: StabilizingScope
  setReport: (report: StabilizingNetworkReport | null, visible3D?: boolean) => void
  setVisible3D: (visible3D: boolean) => void
  toggleType: (t: StabilizingType) => void
  setOnlyType: (t: StabilizingType | 'all') => void
  setScopeFilter: (scope: StabilizingScope) => void
  clear: () => void
}

export const useStabilizingNetStore = create<StabilizingNetState>()(set => ({
  report: null,
  visible3D: true,
  typeFilter: { disulfide: true, salt_bridge: true, pi_stack: true },
  scopeFilter: 'all',
  setReport: (report, visible3D = true) => set({ report, visible3D }),
  setVisible3D: visible3D => set({ visible3D }),
  toggleType: t => set(s => ({ typeFilter: { ...s.typeFilter, [t]: !s.typeFilter[t] } })),
  setOnlyType: t => set({
    typeFilter: t === 'all'
      ? { disulfide: true, salt_bridge: true, pi_stack: true }
      : { disulfide: t === 'disulfide', salt_bridge: t === 'salt_bridge', pi_stack: t === 'pi_stack' },
  }),
  setScopeFilter: scopeFilter => set({ scopeFilter }),
  clear: () => set({ report: null, visible3D: false }),
}))

export interface StabilizingScanOptions {
  /** 二硫键 S–S 最大键长（Å，默认 2.4） */
  ssCutoff?: number
  /** 盐桥重原子最大距离（Å，默认 4.0） */
  saltCutoff?: number
  /** π-π 堆积环心最大距离（Å，默认 5.5） */
  piCutoff?: number
  /** 是否将 HIS 侧链咪唑环计入潜在正电盐桥供体（默认 true） */
  includeHis?: boolean
}

const ACIDIC_ATOMS: Record<string, Set<string>> = {
  ASP: new Set(['OD1', 'OD2']),
  GLU: new Set(['OE1', 'OE2']),
}

const BASIC_ATOMS: Record<string, Set<string>> = {
  LYS: new Set(['NZ']),
  ARG: new Set(['NH1', 'NH2', 'NE']),
}

const HIS_BASIC_ATOMS = new Set(['ND1', 'NE2'])

const AROMATIC_RINGS: Record<string, string[]> = {
  PHE: ['CG', 'CD1', 'CD2', 'CE1', 'CE2', 'CZ'],
  TYR: ['CG', 'CD1', 'CD2', 'CE1', 'CE2', 'CZ'],
  HIS: ['CG', 'ND1', 'CD2', 'CE1', 'NE2'],
  // TRP 取 6 元苯环部分，法线与质心定义稳定
  TRP: ['CD2', 'CE2', 'CE3', 'CZ2', 'CZ3', 'CH2'],
}

function dist3(a: [number, number, number], b: [number, number, number]): number {
  const dx = a[0] - b[0]
  const dy = a[1] - b[1]
  const dz = a[2] - b[2]
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function makeResLabel(chainId: string, resName: string, resSeq: number): string {
  return `${chainId || '_'}:${resName}${resSeq}`
}

function makePairExpr(chainA: string, seqA: number, chainB: string, seqB: number): string {
  const cA = chainA ? `chain ${chainA} and ` : ''
  const cB = chainB ? `chain ${chainB} and ` : ''
  return `(${cA}resi ${seqA}) or (${cB}resi ${seqB})`
}

/** 计算芳香环质心与单位法线向量 */
function computeRingGeometry(
  data: StructureData,
  start: number,
  end: number,
  atomNames: string[],
): { center: [number, number, number]; normal: [number, number, number] } | null {
  const pos = data.atoms.positions
  const wanted = new Set(atomNames)
  const pts: [number, number, number][] = []
  for (let i = start; i < end; i++) {
    const nm = data.atoms.names[i]
    if (wanted.has(nm)) {
      pts.push([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]])
    }
  }
  if (pts.length < 4) return null
  let cx = 0, cy = 0, cz = 0
  for (const p of pts) {
    cx += p[0]; cy += p[1]; cz += p[2]
  }
  cx /= pts.length; cy /= pts.length; cz /= pts.length

  // 取前 3 个非共线点叉积近似环平面法线
  const v1: [number, number, number] = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]]
  let nx = 0, ny = 0, nz = 0
  for (let k = 2; k < pts.length; k++) {
    const v2: [number, number, number] = [pts[k][0] - pts[0][0], pts[k][1] - pts[0][1], pts[k][2] - pts[0][2]]
    const tx = v1[1] * v2[2] - v1[2] * v2[1]
    const ty = v1[2] * v2[0] - v1[0] * v2[2]
    const tz = v1[0] * v2[1] - v1[1] * v2[0]
    const len = Math.sqrt(tx * tx + ty * ty + tz * tz)
    if (len > 0.25) {
      nx = tx / len; ny = ty / len; nz = tz / len
      break
    }
  }
  if (nx === 0 && ny === 0 && nz === 0) return null
  return { center: [cx, cy, cz], normal: [nx, ny, nz] }
}

/** 扫描全蛋白分子内/链间界面二硫键、盐桥与 π-π 堆积网络 */
export function computeStabilizingNetwork(
  data: StructureData,
  opts: StabilizingScanOptions = {},
): StabilizingNetworkReport {
  const t0 = performance.now()
  const ssCutoff = opts.ssCutoff ?? 2.4
  const saltCutoff = opts.saltCutoff ?? 4.0
  const piCutoff = opts.piCutoff ?? 5.5
  const includeHis = opts.includeHis ?? true

  const pos = data.atoms.positions
  const names = data.atoms.names

  const sgAtoms: Array<{ resIdx: number; chainId: string; resName: string; resSeq: number; atomName: string; pos: [number, number, number] }> = []
  const acidAtoms: Array<{ resIdx: number; chainId: string; resName: string; resSeq: number; atomName: string; pos: [number, number, number] }> = []
  const baseAtoms: Array<{ resIdx: number; chainId: string; resName: string; resSeq: number; atomName: string; pos: [number, number, number] }> = []
  const rings: Array<{ resIdx: number; chainId: string; resName: string; resSeq: number; center: [number, number, number]; normal: [number, number, number] }> = []

  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer) continue
    const rn = r.resName.toUpperCase()
    const cid = r.chainId || 'A'

    if (rn === 'CYS' || rn === 'SEC' || rn === 'CYX') {
      for (let i = r.start; i < r.end; i++) {
        const nm = names[i]
        if (nm === 'SG' || nm === 'SE') {
          sgAtoms.push({ resIdx: ri, chainId: cid, resName: rn, resSeq: r.resSeq, atomName: nm, pos: [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] })
          break
        }
      }
    }

    const acidSet = ACIDIC_ATOMS[rn]
    if (acidSet) {
      for (let i = r.start; i < r.end; i++) {
        const nm = names[i]
        if (acidSet.has(nm)) {
          acidAtoms.push({ resIdx: ri, chainId: cid, resName: rn, resSeq: r.resSeq, atomName: nm, pos: [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] })
        }
      }
    }

    const baseSet = BASIC_ATOMS[rn] ?? (includeHis && (rn === 'HIS' || rn === 'HID' || rn === 'HIE' || rn === 'HIP') ? HIS_BASIC_ATOMS : undefined)
    if (baseSet) {
      for (let i = r.start; i < r.end; i++) {
        const nm = names[i]
        if (baseSet.has(nm)) {
          baseAtoms.push({ resIdx: ri, chainId: cid, resName: rn, resSeq: r.resSeq, atomName: nm, pos: [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] })
        }
      }
    }

    const ringSpec = AROMATIC_RINGS[rn] ?? (rn === 'HID' || rn === 'HIE' || rn === 'HIP' ? AROMATIC_RINGS.HIS : undefined)
    if (ringSpec) {
      const geom = computeRingGeometry(data, r.start, r.end, ringSpec)
      if (geom) {
        rings.push({ resIdx: ri, chainId: cid, resName: rn, resSeq: r.resSeq, center: geom.center, normal: geom.normal })
      }
    }
  }

  const interactions: StabilizingInteraction[] = []

  // 1. 二硫键（S–S / S–Se）
  for (let i = 0; i < sgAtoms.length; i++) {
    const a = sgAtoms[i]
    for (let j = i + 1; j < sgAtoms.length; j++) {
      const b = sgAtoms[j]
      if (a.resIdx === b.resIdx) continue
      const d = dist3(a.pos, b.pos)
      if (d >= 1.6 && d <= ssCutoff) {
        const scope = a.chainId === b.chainId ? 'intra' : 'inter'
        interactions.push({
          id: `ss-${a.resIdx}-${b.resIdx}`,
          type: 'disulfide',
          scope,
          resA: a.resIdx,
          resB: b.resIdx,
          chainA: a.chainId,
          chainB: b.chainId,
          resLabelA: makeResLabel(a.chainId, a.resName, a.resSeq),
          resLabelB: makeResLabel(b.chainId, b.resName, b.resSeq),
          atomLabelA: a.atomName,
          atomLabelB: b.atomName,
          distance: d,
          posA: a.pos,
          posB: b.pos,
          selectExpr: makePairExpr(a.chainId, a.resSeq, b.chainId, b.resSeq),
        })
      }
    }
  }

  // 2. 盐桥（按残基对去重，保留最近的一对带电重原子）
  const saltBest = new Map<string, StabilizingInteraction>()
  for (const a of acidAtoms) {
    for (const b of baseAtoms) {
      if (a.resIdx === b.resIdx) continue
      const d = dist3(a.pos, b.pos)
      if (d > saltCutoff) continue
      const lo = a.resIdx < b.resIdx ? a : b
      const hi = a.resIdx < b.resIdx ? b : a
      const key = `${lo.resIdx}:${hi.resIdx}`
      const prev = saltBest.get(key)
      if (!prev || d < prev.distance) {
        const scope = lo.chainId === hi.chainId ? 'intra' : 'inter'
        saltBest.set(key, {
          id: `sb-${lo.resIdx}-${hi.resIdx}`,
          type: 'salt_bridge',
          scope,
          resA: lo.resIdx,
          resB: hi.resIdx,
          chainA: lo.chainId,
          chainB: hi.chainId,
          resLabelA: makeResLabel(lo.chainId, lo.resName, lo.resSeq),
          resLabelB: makeResLabel(hi.chainId, hi.resName, hi.resSeq),
          atomLabelA: lo.atomName,
          atomLabelB: hi.atomName,
          distance: d,
          posA: lo.pos,
          posB: hi.pos,
          selectExpr: makePairExpr(lo.chainId, lo.resSeq, hi.chainId, hi.resSeq),
        })
      }
    }
  }
  for (const it of saltBest.values()) interactions.push(it)

  // 3. 芳香族 π-π 堆积（平行面对面 ≤ 35° / T型边对面 ≥ 55°）
  for (let i = 0; i < rings.length; i++) {
    const a = rings[i]
    for (let j = i + 1; j < rings.length; j++) {
      const b = rings[j]
      const d = dist3(a.center, b.center)
      if (d < 2.8 || d > piCutoff) continue
      const dot = Math.abs(a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1] + a.normal[2] * b.normal[2])
      const angle = Math.acos(Math.min(1, dot)) * (180 / Math.PI)
      let piMode: 'parallel' | 't_shaped' | undefined
      if (angle <= 35) piMode = 'parallel'
      else if (angle >= 55) piMode = 't_shaped'
      if (!piMode) continue

      const scope = a.chainId === b.chainId ? 'intra' : 'inter'
      interactions.push({
        id: `pi-${a.resIdx}-${b.resIdx}`,
        type: 'pi_stack',
        scope,
        resA: a.resIdx,
        resB: b.resIdx,
        chainA: a.chainId,
        chainB: b.chainId,
        resLabelA: makeResLabel(a.chainId, a.resName, a.resSeq),
        resLabelB: makeResLabel(b.chainId, b.resName, b.resSeq),
        atomLabelA: 'ring',
        atomLabelB: 'ring',
        distance: d,
        angle,
        piMode,
        posA: a.center,
        posB: b.center,
        selectExpr: makePairExpr(a.chainId, a.resSeq, b.chainId, b.resSeq),
      })
    }
  }

  // 排序：二硫键 → 盐桥 → π-π；同类内界面优先，再按距离升序
  const typeRank: Record<StabilizingType, number> = { disulfide: 0, salt_bridge: 1, pi_stack: 2 }
  interactions.sort((a, b) => {
    const tr = typeRank[a.type] - typeRank[b.type]
    if (tr !== 0) return tr
    if (a.scope !== b.scope) return a.scope === 'inter' ? -1 : 1
    return a.distance - b.distance
  })

  const counts: StabilizingCounts = {
    total: interactions.length,
    disulfide: 0,
    salt_bridge: 0,
    pi_stack: 0,
    intra: 0,
    inter: 0,
  }
  for (const it of interactions) {
    counts[it.type]++
    counts[it.scope]++
  }

  return {
    structureId: data.id,
    structureName: data.name,
    interactions,
    counts,
    ssCutoff,
    saltCutoff,
    piCutoff,
    includeHis,
    ms: Math.round(performance.now() - t0),
  }
}

export function filterStabilizingInteractions(
  report: StabilizingNetworkReport,
  typeFilter: Record<StabilizingType, boolean>,
  scopeFilter: StabilizingScope,
): StabilizingInteraction[] {
  return report.interactions.filter(it => {
    if (!typeFilter[it.type]) return false
    if (scopeFilter !== 'all' && it.scope !== scopeFilter) return false
    return true
  })
}

export function getInteractionAtomIndices(data: StructureData, items: StabilizingInteraction[]): number[] {
  const seenRes = new Set<number>()
  for (const it of items) {
    seenRes.add(it.resA)
    seenRes.add(it.resB)
  }
  const out: number[] = []
  for (const ri of seenRes) {
    const r = data.residues[ri]
    if (!r) continue
    for (let i = r.start; i < r.end; i++) out.push(i)
  }
  return out
}

/** 导出 UTF-8 BOM CSV 相互作用明细表 */
export function exportStabilizingNetCsv(
  report: StabilizingNetworkReport,
  items: StabilizingInteraction[],
): { filename: string; rows: number } {
  const header = ['Type', 'Scope', 'ResidueA', 'AtomA', 'ResidueB', 'AtomB', 'Distance_A', 'Angle_deg', 'Mode', 'SelectExpr']
  const esc = (v: string | number) => {
    const s = String(v)
    return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines = [header.join(',')]
  for (const it of items) {
    lines.push([
      it.type,
      it.scope,
      it.resLabelA,
      it.atomLabelA,
      it.resLabelB,
      it.atomLabelB,
      it.distance.toFixed(2),
      it.angle !== undefined ? it.angle.toFixed(1) : '',
      it.piMode ?? '',
      it.selectExpr,
    ].map(esc).join(','))
  }
  const safeName = (report.structureName || 'structure').replace(/[^a-zA-Z0-9._-]+/g, '_')
  const filename = `${safeName}_stabilizing_net.csv`
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { filename, rows: items.length }
}

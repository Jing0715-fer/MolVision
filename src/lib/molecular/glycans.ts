// N/O-糖基化 SNFG 3D 符号识别与糖链拓扑分析引擎（零外部依赖，对标 ChimeraX glycans / SNFG 标准）
import { create } from 'zustand'
import type { StructureData } from './parser'

export type SnfgShape = 'cube' | 'sphere' | 'cone' | 'diamond'

export interface SnfgSpec {
  shortName: string
  shape: SnfgShape
  color: string
}

export const SNFG_MAP: Record<string, SnfgSpec> = {
  NAG: { shortName: 'GlcNAc', shape: 'cube', color: '#0072bc' },
  NDG: { shortName: 'GlcNAc', shape: 'cube', color: '#0072bc' },
  BMA: { shortName: 'Man', shape: 'sphere', color: '#00a651' },
  MAN: { shortName: 'Man', shape: 'sphere', color: '#00a651' },
  FUC: { shortName: 'Fuc', shape: 'cone', color: '#ed1c24' },
  FUL: { shortName: 'Fuc', shape: 'cone', color: '#ed1c24' },
  GAL: { shortName: 'Gal', shape: 'sphere', color: '#ffd400' },
  GLA: { shortName: 'Gal', shape: 'sphere', color: '#ffd400' },
  GLB: { shortName: 'Gal', shape: 'sphere', color: '#ffd400' },
  GLC: { shortName: 'Glc', shape: 'sphere', color: '#0072bc' },
  BGC: { shortName: 'Glc', shape: 'sphere', color: '#0072bc' },
  SIA: { shortName: 'Neu5Ac', shape: 'diamond', color: '#a54399' },
  NAN: { shortName: 'Neu5Ac', shape: 'diamond', color: '#a54399' },
  SLB: { shortName: 'Neu5Ac', shape: 'diamond', color: '#a54399' },
  NGA: { shortName: 'GalNAc', shape: 'cube', color: '#ffd400' },
  A2G: { shortName: 'GalNAc', shape: 'cube', color: '#ffd400' },
  XYS: { shortName: 'Xyl', shape: 'diamond', color: '#f47920' },
  XYP: { shortName: 'Xyl', shape: 'diamond', color: '#f47920' },
}

export interface GlycanNode {
  residueIndex: number
  chainId: string
  resName: string
  resSeq: number
  shortName: string
  shape: SnfgShape
  color: string
  center: [number, number, number]
  atomIndices: number[]
}

export interface GlycanLink {
  from: [number, number, number]
  to: [number, number, number]
  kind: 'glycosidic' | 'protein-link'
}

export interface GlycanTree {
  id: string
  linkageType: 'N-linked' | 'O-linked' | 'Free'
  anchorLabel: string | null
  anchorAtomIndices: number[]
  nodes: GlycanNode[]
  composition: string
  allAtomIndices: number[]
}

export interface GlycanReport {
  structureId: string
  structureName: string
  nodes: GlycanNode[]
  links: GlycanLink[]
  trees: GlycanTree[]
  allGlycanAtomIndices: number[]
  ms: number
}

function minHeavyDist(
  data: StructureData,
  startA: number,
  endA: number,
  startB: number,
  endB: number,
): number {
  const pos = data.atoms.positions
  const els = data.atoms.elements
  let best2 = Infinity
  for (let i = startA; i < endA; i++) {
    if (els[i] === 'H') continue
    const io = i * 3
    const ix = pos[io], iy = pos[io + 1], iz = pos[io + 2]
    for (let j = startB; j < endB; j++) {
      if (els[j] === 'H') continue
      const jo = j * 3
      const d2 = (ix - pos[jo]) ** 2 + (iy - pos[jo + 1]) ** 2 + (iz - pos[jo + 2]) ** 2
      if (d2 < best2) best2 = d2
    }
  }
  return Math.sqrt(best2)
}

/** 识别全部单糖残基、糖苷键、N/O-连接蛋白位点与糖链树 */
export function analyzeGlycans(structureId: string, data: StructureData): GlycanReport {
  const t0 = performance.now()
  const { atoms, residues } = data
  const pos = atoms.positions
  const els = atoms.elements

  const nodes: GlycanNode[] = []
  const allGlycanAtoms: number[] = []

  for (let ri = 0; ri < residues.length; ri++) {
    const r = residues[ri]
    if (!r || r.water) continue
    const spec = SNFG_MAP[r.resName.toUpperCase()]
    if (!spec) continue

    let sx = 0, sy = 0, sz = 0, cnt = 0
    const atomIndices: number[] = []
    for (let ai = r.start; ai < r.end; ai++) {
      atomIndices.push(ai)
      allGlycanAtoms.push(ai)
      if (els[ai] !== 'H') {
        const o = ai * 3
        sx += pos[o]; sy += pos[o + 1]; sz += pos[o + 2]
        cnt++
      }
    }
    if (cnt === 0) continue
    nodes.push({
      residueIndex: ri,
      chainId: r.chainId,
      resName: r.resName,
      resSeq: r.resSeq,
      shortName: spec.shortName,
      shape: spec.shape,
      color: spec.color,
      center: [sx / cnt, sy / cnt, sz / cnt],
      atomIndices,
    })
  }

  const n = nodes.length
  const adj: number[][] = Array.from({ length: n }, () => [])
  const links: GlycanLink[] = []

  // 1. 糖-糖共价糖苷键（重原子最小距 ≤ 2.15 Å）
  for (let i = 0; i < n; i++) {
    const ra = residues[nodes[i].residueIndex]
    for (let j = i + 1; j < n; j++) {
      const rb = residues[nodes[j].residueIndex]
      const cdist2 =
        (nodes[i].center[0] - nodes[j].center[0]) ** 2 +
        (nodes[i].center[1] - nodes[j].center[1]) ** 2 +
        (nodes[i].center[2] - nodes[j].center[2]) ** 2
      if (cdist2 > 64) continue // 质心 > 8 Å 直接跳过
      if (minHeavyDist(data, ra.start, ra.end, rb.start, rb.end) <= 2.15) {
        adj[i].push(j)
        adj[j].push(i)
        links.push({ from: nodes[i].center, to: nodes[j].center, kind: 'glycosidic' })
      }
    }
  }

  // 2. 检测每个糖残基是否共价连接至蛋白 ASN (N-linked) 或 SER/THR (O-linked)
  const anchorByNode = new Map<number, { type: 'N-linked' | 'O-linked'; label: string; center: [number, number, number]; atomIndices: number[] }>()
  for (let i = 0; i < n; i++) {
    const rn = residues[nodes[i].residueIndex]
    let bestDist = 2.2
    let bestHit: { type: 'N-linked' | 'O-linked'; label: string; center: [number, number, number]; atomIndices: number[] } | null = null

    for (let pri = 0; pri < residues.length; pri++) {
      const pr = residues[pri]
      if (!pr || !pr.polymer) continue
      const pName = pr.resName.toUpperCase()
      if (pName !== 'ASN' && pName !== 'SER' && pName !== 'THR') continue
      // 用蛋白残基首个重原子快筛 10 Å
      const po = pr.start * 3
      const pd2 =
        (pos[po] - nodes[i].center[0]) ** 2 +
        (pos[po + 1] - nodes[i].center[1]) ** 2 +
        (pos[po + 2] - nodes[i].center[2]) ** 2
      if (pd2 > 144) continue
      const d = minHeavyDist(data, rn.start, rn.end, pr.start, pr.end)
      if (d <= bestDist) {
        bestDist = d
        // 找连接点坐标（ASN ND2 或 SER/THR OG/OG1，兜底质心）
        let ax = pos[po], ay = pos[po + 1], az = pos[po + 2]
        const pAtoms: number[] = []
        for (let ai = pr.start; ai < pr.end; ai++) {
          pAtoms.push(ai)
          const nm = atoms.names[ai].toUpperCase()
          if (nm === 'ND2' || nm === 'OG' || nm === 'OG1') {
            ax = pos[ai * 3]; ay = pos[ai * 3 + 1]; az = pos[ai * 3 + 2]
          }
        }
        bestHit = {
          type: pName === 'ASN' ? 'N-linked' : 'O-linked',
          label: `${pr.chainId}:${pName}${pr.resSeq}`,
          center: [ax, ay, az],
          atomIndices: pAtoms,
        }
      }
    }

    if (bestHit) {
      anchorByNode.set(i, bestHit)
      links.push({ from: bestHit.center, to: nodes[i].center, kind: 'protein-link' })
    }
  }

  // 3. BFS 连通分量聚合为独立糖链树
  const visited = new Uint8Array(n)
  const trees: GlycanTree[] = []
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue
    const queue = [i]
    visited[i] = 1
    const comp: number[] = []
    while (queue.length > 0) {
      const u = queue.shift()!
      comp.push(u)
      for (const v of adj[u]) {
        if (!visited[v]) { visited[v] = 1; queue.push(v) }
      }
    }

    let anchor: { type: 'N-linked' | 'O-linked'; label: string; atomIndices: number[] } | null = null
    for (const idx of comp) {
      const hit = anchorByNode.get(idx)
      if (hit) { anchor = hit; break }
    }

    const compNodes = comp.map((idx) => nodes[idx])
    const counts = new Map<string, number>()
    for (const nd of compNodes) counts.set(nd.shortName, (counts.get(nd.shortName) ?? 0) + 1)
    const composition = Array.from(counts.entries())
      .map(([k, v]) => (v > 1 ? `${k}×${v}` : k))
      .join(' + ')

    trees.push({
      id: anchor ? anchor.label : `Free-${trees.length + 1}`,
      linkageType: anchor ? anchor.type : 'Free',
      anchorLabel: anchor ? anchor.label : null,
      anchorAtomIndices: anchor ? anchor.atomIndices : [],
      nodes: compNodes,
      composition,
      allAtomIndices: [
        ...(anchor ? anchor.atomIndices : []),
        ...compNodes.flatMap((nd) => nd.atomIndices),
      ],
    })
  }

  trees.sort((a, b) => b.nodes.length - a.nodes.length)

  return {
    structureId,
    structureName: data.name || structureId,
    nodes,
    links,
    trees,
    allGlycanAtomIndices: allGlycanAtoms,
    ms: Math.round(performance.now() - t0),
  }
}

interface GlycanState {
  report: GlycanReport | null
  showSnfg: boolean
  setReport: (report: GlycanReport | null) => void
  setShowSnfg: (show: boolean) => void
  clear: () => void
}

export const useGlycanStore = create<GlycanState>((set) => ({
  report: null,
  showSnfg: true,
  setReport: (report) => set({ report }),
  setShowSnfg: (showSnfg) => set({ showSnfg }),
  clear: () => set({ report: null }),
}))

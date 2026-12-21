// 纯 TypeScript Apo / 无配体表面空腔与结合口袋探测器（LIGSITE 风格 14 射线包埋 + 6 连通聚类，零外部依赖）：
// 仅基于聚合物重原子扫描蛋白表面口袋，对无配体（Apo）和有配体（Holo）结构均适用。
import { elementInfo } from './chemistry'
import type { StructureData } from './parser'

export interface PocketLiningResidue {
  residue: string
  chain: string
  resName: string
  resSeq: number
  minDistAngstrom: number
  hydrophobic: boolean
}

export interface DetectedPocket {
  rank: number
  volumeAngstrom3: number
  voxelCount: number
  centroid: [number, number, number]
  buriedness: number
  hydrophobicFraction: number
  druggabilityHint: 'high' | 'moderate' | 'low'
  liningResidueCount: number
  liningResidues: PocketLiningResidue[]
  /** 可直接喂给 MolVision zoom / color / show surface 的选择表达式 */
  selectExpr: string
}

export interface PocketDetectionResult {
  structure: string
  gridSpacingAngstrom: number
  polymerHeavyAtoms: number
  totalPocketsFound: number
  pockets: DetectedPocket[]
  computeMs: number
}

const HYDROPHOBIC_AA = new Set(['ALA', 'VAL', 'ILE', 'LEU', 'MET', 'PHE', 'TRP', 'PRO'])

// 14 条射线方向（6 轴向 + 8 体对角线，归一化步长权重）
const RAY_DIRS: Array<[number, number, number, number]> = [
  [1, 0, 0, 1], [-1, 0, 0, 1],
  [0, 1, 0, 1], [0, -1, 0, 1],
  [0, 0, 1, 1], [0, 0, -1, 1],
  [1, 1, 1, 1.732], [-1, 1, 1, 1.732], [1, -1, 1, 1.732], [-1, -1, 1, 1.732],
  [1, 1, -1, 1.732], [-1, 1, -1, 1.732], [1, -1, -1, 1.732], [-1, -1, -1, 1.732],
]

/** 扫描蛋白聚合物重原子表面口袋（Apo/Holo 通用） */
export function detectProteinPockets(
  data: StructureData,
  options: {
    chain?: string
    spacing?: number
    minVolume?: number
    maxPockets?: number
    minBuriedRays?: number
  } = {},
): PocketDetectionResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const chainFilter = options.chain?.trim().toUpperCase()
  const minVolume = Math.max(40, Math.min(2000, Number(options.minVolume) || 100))
  const maxPockets = Math.max(1, Math.min(10, Number(options.maxPockets) || 5))
  const minBuriedRays = Math.max(6, Math.min(13, Number(options.minBuriedRays) || 9))
  const probeR = 1.4
  const maxRayDist = 10.5

  const pos = data.atoms.positions
  const els = data.atoms.elements

  // 1. 收集聚合物重原子及包围盒
  const atomIdxList: number[] = []
  const atomVdw: number[] = []
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (!r.polymer || r.water) continue
    if (chainFilter && r.chainId.trim().toUpperCase() !== chainFilter) continue
    for (let i = r.start; i < r.end; i++) {
      const el = els[i].toUpperCase()
      if (el === 'H' || el === 'D') continue
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
      const vdw = elementInfo(el).vdw || 1.7
      atomIdxList.push(i)
      atomVdw.push(vdw)
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }
  }

  if (atomIdxList.length < 20) {
    return {
      structure: data.name,
      gridSpacingAngstrom: 1.6,
      polymerHeavyAtoms: atomIdxList.length,
      totalPocketsFound: 0,
      pockets: [],
      computeMs: 0,
    }
  }

  // 2. 自适应网格步长（限制总格点数 ≤ 180,000，确保浏览器端 <150ms）
  const pad = 2.0
  minX -= pad; minY -= pad; minZ -= pad
  maxX += pad; maxY += pad; maxZ += pad
  const spanX = maxX - minX, spanY = maxY - minY, spanZ = maxZ - minZ
  let spacing = Math.max(1.2, Math.min(2.5, Number(options.spacing) || 1.6))
  while ((spanX / spacing + 1) * (spanY / spacing + 1) * (spanZ / spacing + 1) > 180_000 && spacing < 3.0) {
    spacing += 0.2
  }
  spacing = Number(spacing.toFixed(2))

  const nx = Math.ceil(spanX / spacing) + 1
  const ny = Math.ceil(spanY / spacing) + 1
  const nz = Math.ceil(spanZ / spacing) + 1
  const totalVoxels = nx * ny * nz
  const strideY = nz
  const strideX = ny * nz

  // grid: 0 = 自由溶剂, 1 = 蛋白占据, 2 = 口袋候选体素
  const grid = new Uint8Array(totalVoxels)
  const burialHits = new Uint8Array(totalVoxels)

  // 3. 栅格化蛋白分子（vdW + probeR）
  for (let k = 0; k < atomIdxList.length; k++) {
    const i = atomIdxList[k]
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    const rad = atomVdw[k] + probeR
    const rad2 = rad * rad
    const ix0 = Math.max(0, Math.floor((x - rad - minX) / spacing))
    const ix1 = Math.min(nx - 1, Math.ceil((x + rad - minX) / spacing))
    const iy0 = Math.max(0, Math.floor((y - rad - minY) / spacing))
    const iy1 = Math.min(ny - 1, Math.ceil((y + rad - minY) / spacing))
    const iz0 = Math.max(0, Math.floor((z - rad - minZ) / spacing))
    const iz1 = Math.min(nz - 1, Math.ceil((z + rad - minZ) / spacing))

    for (let ix = ix0; ix <= ix1; ix++) {
      const dx = minX + ix * spacing - x
      const dx2 = dx * dx
      if (dx2 > rad2) continue
      const ox = ix * strideX
      for (let iy = iy0; iy <= iy1; iy++) {
        const dy = minY + iy * spacing - y
        const dxy2 = dx2 + dy * dy
        if (dxy2 > rad2) continue
        const oxy = ox + iy * strideY
        for (let iz = iz0; iz <= iz1; iz++) {
          const dz = minZ + iz * spacing - z
          if (dxy2 + dz * dz <= rad2) grid[oxy + iz] = 1
        }
      }
    }
  }

  // 4. LIGSITE 14 射线包埋度扫描
  const pocketVoxels: number[] = []
  for (let ix = 1; ix < nx - 1; ix++) {
    const ox = ix * strideX
    for (let iy = 1; iy < ny - 1; iy++) {
      const oxy = ox + iy * strideY
      for (let iz = 1; iz < nz - 1; iz++) {
        const idx = oxy + iz
        if (grid[idx] !== 0) continue

        let hits = 0
        let axialHits = 0
        for (let d = 0; d < RAY_DIRS.length; d++) {
          const [rx, ry, rz, stepLen] = RAY_DIRS[d]
          const maxSteps = Math.floor(maxRayDist / (spacing * stepLen))
          let cx = ix + rx, cy = iy + ry, cz = iz + rz
          for (let s = 1; s <= maxSteps; s++) {
            if (cx < 0 || cx >= nx || cy < 0 || cy >= ny || cz < 0 || cz >= nz) break
            if (grid[cx * strideX + cy * strideY + cz] === 1) {
              hits++
              if (d < 6) axialHits++
              break
            }
            cx += rx; cy += ry; cz += rz
          }
          // 剪枝：剩余射线全命中也不够阈值则提前退出
          if (hits + (RAY_DIRS.length - 1 - d) < minBuriedRays) break
        }
        if (hits >= minBuriedRays && axialHits >= 4) {
          grid[idx] = 2
          burialHits[idx] = hits
          pocketVoxels.push(idx)
        }
      }
    }
  }

  // 5. 6 连通 BFS 聚类形成独立空腔
  const voxelVol = spacing * spacing * spacing
  const minVoxels = Math.max(4, Math.ceil(minVolume / voxelVol))
  const visited = new Uint8Array(totalVoxels)
  const clusters: number[][] = []
  const queue = new Int32Array(Math.max(1, pocketVoxels.length))

  for (const startIdx of pocketVoxels) {
    if (visited[startIdx]) continue
    visited[startIdx] = 1
    let head = 0, tail = 0
    queue[tail++] = startIdx
    const cluster: number[] = []

    while (head < tail) {
      const cur = queue[head++]
      cluster.push(cur)
      const ix = Math.floor(cur / strideX)
      const rem = cur - ix * strideX
      const iy = Math.floor(rem / strideY)
      const iz = rem - iy * strideY

      const neighbors = [
        ix > 0 ? cur - strideX : -1,
        ix + 1 < nx ? cur + strideX : -1,
        iy > 0 ? cur - strideY : -1,
        iy + 1 < ny ? cur + strideY : -1,
        iz > 0 ? cur - 1 : -1,
        iz + 1 < nz ? cur + 1 : -1,
      ]
      for (const nb of neighbors) {
        if (nb >= 0 && grid[nb] === 2 && !visited[nb]) {
          visited[nb] = 1
          queue[tail++] = nb
        }
      }
    }

    if (cluster.length >= minVoxels) clusters.push(cluster)
  }

  clusters.sort((a, b) => b.length - a.length)

  // 6. 为前 maxPockets 个口袋提取质心、包埋度、衬里残基与成药性提示
  const topClusters = clusters.slice(0, maxPockets)
  const pockets: DetectedPocket[] = topClusters.map((cluster, idx) => {
    let sx = 0, sy = 0, sz = 0, burySum = 0
    let pMinX = Infinity, pMinY = Infinity, pMinZ = Infinity
    let pMaxX = -Infinity, pMaxY = -Infinity, pMaxZ = -Infinity
    const vCoords: Array<[number, number, number]> = []

    for (const v of cluster) {
      const ix = Math.floor(v / strideX)
      const rem = v - ix * strideX
      const iy = Math.floor(rem / strideY)
      const iz = rem - iy * strideY
      const x = minX + ix * spacing
      const y = minY + iy * spacing
      const z = minZ + iz * spacing
      sx += x; sy += y; sz += z
      burySum += burialHits[v] / RAY_DIRS.length
      if (x < pMinX) pMinX = x; if (x > pMaxX) pMaxX = x
      if (y < pMinY) pMinY = y; if (y > pMaxY) pMaxY = y
      if (z < pMinZ) pMinZ = z; if (z > pMaxZ) pMaxZ = z
      vCoords.push([x, y, z])
    }

    const nV = cluster.length
    const cx = sx / nV, cy = sy / nV, cz = sz / nV
    const vol = Number((nV * voxelVol).toFixed(0))
    const buriedness = Number((burySum / nV).toFixed(2))

    // 找距离口袋任意体素 ≤ 4.5 Å 的衬里聚合物残基
    const padL = 4.6
    const liningDist = new Map<number, number>()
    for (let k = 0; k < atomIdxList.length; k++) {
      const ai = atomIdxList[k]
      const ax = pos[ai * 3], ay = pos[ai * 3 + 1], az = pos[ai * 3 + 2]
      if (ax < pMinX - padL || ax > pMaxX + padL || ay < pMinY - padL || ay > pMaxY + padL || az < pMinZ - padL || az > pMaxZ + padL) {
        continue
      }
      let best2 = padL * padL
      // 大空腔下步长抽样体素（确保 O(atoms) 极速）
      const step = vCoords.length > 160 ? Math.ceil(vCoords.length / 160) : 1
      for (let vi = 0; vi < vCoords.length; vi += step) {
        const [vx, vy, vz] = vCoords[vi]
        const d2 = (ax - vx) ** 2 + (ay - vy) ** 2 + (az - vz) ** 2
        if (d2 < best2) best2 = d2
      }
      if (best2 < padL * padL) {
        const ri = data.atomResidue[ai]
        const d = Math.sqrt(best2)
        const prev = liningDist.get(ri)
        if (prev === undefined || d < prev) liningDist.set(ri, d)
      }
    }

    const allLining = [...liningDist.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([ri, dist]): PocketLiningResidue => {
        const r = data.residues[ri]
        return {
          residue: `${r.resName}${r.resSeq}:${r.chainId}`,
          chain: r.chainId,
          resName: r.resName,
          resSeq: r.resSeq,
          minDistAngstrom: Number(dist.toFixed(2)),
          hydrophobic: HYDROPHOBIC_AA.has(r.resName.toUpperCase()),
        }
      })

    const hydroCount = allLining.filter(r => r.hydrophobic).length
    const hydrophobicFraction = allLining.length > 0 ? Number((hydroCount / allLining.length).toFixed(2)) : 0
    const druggabilityHint: 'high' | 'moderate' | 'low' =
      vol >= 240 && vol <= 2500 && buriedness >= 0.72 && hydrophobicFraction >= 0.35
        ? 'high'
        : vol >= 120 && buriedness >= 0.64
          ? 'moderate'
          : 'low'

    // 构造按链分组的 MolVision 选择表达式（最多取前 18 个核心衬里残基）
    const byChain = new Map<string, number[]>()
    for (const r of allLining.slice(0, 18)) {
      let arr = byChain.get(r.chain)
      if (!arr) { arr = []; byChain.set(r.chain, arr) }
      if (!arr.includes(r.resSeq)) arr.push(r.resSeq)
    }
    const selectExpr = [...byChain.entries()]
      .map(([ch, seqs]) => `(chain ${ch} and resi ${seqs.sort((a, b) => a - b).join('+')})`)
      .join(' or ') || 'polymer'

    return {
      rank: idx + 1,
      volumeAngstrom3: vol,
      voxelCount: nV,
      centroid: [Number(cx.toFixed(1)), Number(cy.toFixed(1)), Number(cz.toFixed(1))],
      buriedness,
      hydrophobicFraction,
      druggabilityHint,
      liningResidueCount: allLining.length,
      liningResidues: allLining.slice(0, 16),
      selectExpr,
    }
  })

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  return {
    structure: data.name,
    gridSpacingAngstrom: spacing,
    polymerHeavyAtoms: atomIdxList.length,
    totalPocketsFound: clusters.length,
    pockets,
    computeMs: Math.round(t1 - t0),
  }
}

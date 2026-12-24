// 分子对接多构象浏览器引擎：支持 .sdf / .mol2 / Vina .pdbqt 解析、实时蛋白-配体互作评分、3D 切换与复合物 .pdb 导出（零外部依赖）
import { create } from 'zustand'
import type { StructureData } from './parser'
import { structureToPdbText } from './pdbwriter'

export interface DockingAtom {
  name: string
  element: string
  x: number
  y: number
  z: number
}

export interface DockingPose {
  index: number
  title: string
  affinityKcal: number | null
  /** v6.1-C：从 .sdf 属性标签自动解析的活性值（nM / pIC50）与原始 SD 标签字典 */
  ic50nM?: number | null
  pIC50?: number | null
  sdProps?: Record<string, string>
  rmsdToFirst: number
  atoms: DockingAtom[]
  bonds: Array<[number, number]>
  hbonds: Array<{ from: [number, number, number]; to: [number, number, number]; receptorLabel: string; distance: number }>
  hydrophobicCount: number
  clashes: Array<{ from: [number, number, number]; to: [number, number, number]; receptorLabel: string; distance: number }>
}

const POLAR_EL = new Set(['N', 'O', 'S', 'F'])

function inferBondsByDistance(atoms: DockingAtom[]): Array<[number, number]> {
  const bonds: Array<[number, number]> = []
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]
    for (let j = i + 1; j < atoms.length; j++) {
      const b = atoms[j]
      const d2 = (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2
      const maxD = a.element === 'H' || b.element === 'H' ? 1.25 : 1.92
      if (d2 > 0.35 && d2 <= maxD * maxD) bonds.push([i, j])
    }
  }
  return bonds
}

/** v6.1-C：解析单个 SDF 分子块中的 > <TAG> 属性，自动识别 DockingScore/Affinity、IC50(nM/uM) 与 pIC50/pKi */
export function extractSdfProperties(lines: string[], startIdx = 0): {
  affinityKcal: number | null
  ic50nM: number | null
  pIC50: number | null
  sdProps: Record<string, string>
} {
  let affinityKcal: number | null = null
  let ic50nM: number | null = null
  let pIC50: number | null = null
  const sdProps: Record<string, string> = {}

  for (let li = startIdx; li < lines.length - 1; li++) {
    const m = lines[li].match(/^>\s*<([^>]+)>/)
    if (!m) continue
    const tagName = m[1].trim()
    const rawVal = (lines[li + 1] ?? '').trim()
    if (!rawVal) continue
    sdProps[tagName] = rawVal
    const num = parseFloat(rawVal.replace(/^[<>~≈=\s]+/, ''))
    if (!Number.isFinite(num)) continue

    if (affinityKcal === null && /(score|affinity|vina|energy|kcal|docking|glide|smina)/i.test(tagName)) {
      affinityKcal = Math.round(num * 100) / 100
    } else if (pIC50 === null && /(pic50|pki|pkd|pec50)/i.test(tagName)) {
      pIC50 = Number(num.toFixed(2))
    } else if (ic50nM === null && /(ic50|ec50|\bki\b|\bkd\b)/i.test(tagName) && num > 0) {
      let nM = num
      if (/(um|µm|μm)/i.test(tagName) || /(um|µm|μm)/i.test(rawVal)) nM = num * 1000
      else if (/mm/i.test(tagName) || /mm/i.test(rawVal)) nM = num * 1e6
      ic50nM = Number(nM.toFixed(3))
    }
  }
  if (pIC50 === null && ic50nM !== null && ic50nM > 0) {
    pIC50 = Number((9 - Math.log10(ic50nM)).toFixed(2))
  }
  return { affinityKcal, ic50nM, pIC50, sdProps }
}

interface RawParsedPose {
  title: string
  affinityKcal: number | null
  ic50nM?: number | null
  pIC50?: number | null
  sdProps?: Record<string, string>
  atoms: DockingAtom[]
  bonds: Array<[number, number]>
}

function parseSdf(text: string): RawParsedPose[] {
  const blocks = text.split(/\$\$\$\$/).map((b) => b.trim()).filter(Boolean)
  const out: RawParsedPose[] = []
  for (let bi = 0; bi < blocks.length; bi++) {
    const lines = blocks[bi].split(/\r?\n/)
    if (lines.length < 5) continue
    const title = lines[0].trim() || `Pose_${bi + 1}`
    const countsLine = lines[3] ?? ''
    const nAtoms = parseInt(countsLine.slice(0, 3).trim(), 10)
    const nBonds = parseInt(countsLine.slice(3, 6).trim(), 10)
    if (!Number.isFinite(nAtoms) || nAtoms <= 0) continue

    const atoms: DockingAtom[] = []
    for (let i = 0; i < nAtoms && 4 + i < lines.length; i++) {
      const l = lines[4 + i]
      const x = parseFloat(l.slice(0, 10).trim())
      const y = parseFloat(l.slice(10, 20).trim())
      const z = parseFloat(l.slice(20, 30).trim())
      const el = l.slice(31, 34).trim().replace(/[^A-Za-z]/g, '') || 'C'
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue
      atoms.push({ name: `${el}${i + 1}`, element: el.toUpperCase(), x, y, z })
    }

    const bonds: Array<[number, number]> = []
    const bondStart = 4 + nAtoms
    for (let i = 0; i < (Number.isFinite(nBonds) ? nBonds : 0) && bondStart + i < lines.length; i++) {
      const l = lines[bondStart + i]
      const a1 = parseInt(l.slice(0, 3).trim(), 10) - 1
      const a2 = parseInt(l.slice(3, 6).trim(), 10) - 1
      if (a1 >= 0 && a2 >= 0 && a1 < atoms.length && a2 < atoms.length) bonds.push([a1, a2])
    }

    const props = extractSdfProperties(lines, bondStart)

    if (atoms.length > 0) {
      out.push({
        title,
        affinityKcal: props.affinityKcal,
        ic50nM: props.ic50nM,
        pIC50: props.pIC50,
        sdProps: Object.keys(props.sdProps).length > 0 ? props.sdProps : undefined,
        atoms,
        bonds: bonds.length > 0 ? bonds : inferBondsByDistance(atoms),
      })
    }
  }
  return out
}

function parsePdbqt(text: string): Array<{ title: string; affinityKcal: number | null; atoms: DockingAtom[]; bonds: Array<[number, number]> }> {
  const rawModels = text.includes('MODEL') ? text.split(/^MODEL\b.*$/m).slice(1) : [text]
  const out: Array<{ title: string; affinityKcal: number | null; atoms: DockingAtom[]; bonds: Array<[number, number]> }> = []

  for (let mi = 0; mi < rawModels.length; mi++) {
    const lines = rawModels[mi].split(/\r?\n/)
    let affinityKcal: number | null = null
    const atoms: DockingAtom[] = []

    for (const l of lines) {
      if (l.startsWith('ENDMDL')) break
      const mVina = l.match(/REMARK\s+VINA\s+RESULT:\s*([-\d.]+)/i)
      if (mVina) {
        const v = parseFloat(mVina[1])
        if (Number.isFinite(v)) affinityKcal = Math.round(v * 100) / 100
      }
      if (l.startsWith('ATOM') || l.startsWith('HETATM')) {
        const x = parseFloat(l.slice(30, 38).trim())
        const y = parseFloat(l.slice(38, 46).trim())
        const z = parseFloat(l.slice(46, 54).trim())
        const name = l.slice(12, 16).trim() || 'C'
        // PDBQT 第 77-79 列为 AutoDock 原子类型（如 OA, NA, HD, A, C）
        const adType = l.slice(76, 79).trim().toUpperCase()
        let el = adType.replace(/[^A-Z]/g, '')
        if (el === 'A' || el === 'CA') el = 'C'
        else if (el === 'OA') el = 'O'
        else if (el === 'NA') el = 'N'
        else if (el === 'SA') el = 'S'
        else if (el === 'HD' || el === 'HS') el = 'H'
        else if (!el) el = name.replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase() || 'C'
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          atoms.push({ name, element: el, x, y, z })
        }
      }
    }

    if (atoms.length > 0) {
      out.push({ title: `Pose_${mi + 1}`, affinityKcal, atoms, bonds: inferBondsByDistance(atoms) })
    }
  }
  return out
}

function parseMol2(text: string): Array<{ title: string; affinityKcal: number | null; atoms: DockingAtom[]; bonds: Array<[number, number]> }> {
  const blocks = text.split(/@<TRIPOS>MOLECULE/).slice(1)
  const out: Array<{ title: string; affinityKcal: number | null; atoms: DockingAtom[]; bonds: Array<[number, number]> }> = []

  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]
    const firstLine = b.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || `Pose_${bi + 1}`
    const atomSec = b.match(/@<TRIPOS>ATOM([\s\S]*?)(?=@<TRIPOS>|$)/)?.[1] ?? ''
    const bondSec = b.match(/@<TRIPOS>BOND([\s\S]*?)(?=@<TRIPOS>|$)/)?.[1] ?? ''

    const atoms: DockingAtom[] = []
    for (const l of atomSec.split(/\r?\n/)) {
      const p = l.trim().split(/\s+/)
      if (p.length < 6) continue
      const name = p[1]
      const x = parseFloat(p[2]), y = parseFloat(p[3]), z = parseFloat(p[4])
      const el = (p[5].split('.')[0] || 'C').toUpperCase()
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        atoms.push({ name, element: el, x, y, z })
      }
    }

    const bonds: Array<[number, number]> = []
    for (const l of bondSec.split(/\r?\n/)) {
      const p = l.trim().split(/\s+/)
      if (p.length < 4) continue
      const a1 = parseInt(p[1], 10) - 1
      const a2 = parseInt(p[2], 10) - 1
      if (a1 >= 0 && a2 >= 0 && a1 < atoms.length && a2 < atoms.length) bonds.push([a1, a2])
    }

    if (atoms.length > 0) {
      out.push({ title: firstLine, affinityKcal: null, atoms, bonds: bonds.length > 0 ? bonds : inferBondsByDistance(atoms) })
    }
  }
  return out
}

function heavyRmsd(a: DockingAtom[], b: DockingAtom[]): number {
  const ha = a.filter((x) => x.element !== 'H')
  const hb = b.filter((x) => x.element !== 'H')
  const n = Math.min(ha.length, hb.length)
  if (n === 0) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    sum += (ha[i].x - hb[i].x) ** 2 + (ha[i].y - hb[i].y) ** 2 + (ha[i].z - hb[i].z) ** 2
  }
  return Math.round(Math.sqrt(sum / n) * 100) / 100
}

/** 针对当前受体结构实时评分单个对接位姿的氢键、疏水接触与空间碰撞 */
export function scorePoseAgainstReceptor(
  raw: RawParsedPose,
  index: number,
  refAtoms: DockingAtom[],
  receptor: StructureData | null,
): DockingPose {
  const hbonds: DockingPose['hbonds'] = []
  const clashes: DockingPose['clashes'] = []
  let hydrophobicCount = 0

  if (receptor && raw.atoms.length > 0) {
    const pos = receptor.atoms.positions
    const els = receptor.atoms.elements
    const heavyLig = raw.atoms.filter((a) => a.element !== 'H')

    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    for (const a of heavyLig) {
      if (a.x < minX) minX = a.x; if (a.x > maxX) maxX = a.x
      if (a.y < minY) minY = a.y; if (a.y > maxY) maxY = a.y
      if (a.z < minZ) minZ = a.z; if (a.z > maxZ) maxZ = a.z
    }
    const pad = 4.2
    minX -= pad; minY -= pad; minZ -= pad
    maxX += pad; maxY += pad; maxZ += pad

    for (const r of receptor.residues) {
      if (!r || !r.polymer) continue
      for (let ai = r.start; ai < r.end; ai++) {
        const rel = els[ai].toUpperCase()
        if (rel === 'H') continue
        const o = ai * 3
        const rx = pos[o], ry = pos[o + 1], rz = pos[o + 2]
        if (rx < minX || rx > maxX || ry < minY || ry > maxY || rz < minZ || rz > maxZ) continue
        const rLabel = `${receptor.atoms.chainIds[ai]}:${receptor.atoms.resNames[ai]}${receptor.atoms.resSeqs[ai]}.${receptor.atoms.names[ai]}`

        for (const la of heavyLig) {
          const dx = rx - la.x, dy = ry - la.y, dz = rz - la.z
          const d2 = dx * dx + dy * dy + dz * dz
          if (d2 > 16.0) continue
          const d = Math.sqrt(d2)
          if (d < 2.2) {
            clashes.push({ from: [la.x, la.y, la.z], to: [rx, ry, rz], receptorLabel: rLabel, distance: Math.round(d * 100) / 100 })
          } else if (d <= 3.5 && POLAR_EL.has(rel) && POLAR_EL.has(la.element)) {
            hbonds.push({ from: [la.x, la.y, la.z], to: [rx, ry, rz], receptorLabel: rLabel, distance: Math.round(d * 100) / 100 })
          } else if (d <= 4.0 && rel === 'C' && la.element === 'C') {
            hydrophobicCount++
          }
        }
      }
    }
  }

  return {
    index,
    title: raw.title,
    affinityKcal: raw.affinityKcal,
    ...(raw.ic50nM !== undefined ? { ic50nM: raw.ic50nM } : {}),
    ...(raw.pIC50 !== undefined ? { pIC50: raw.pIC50 } : {}),
    ...(raw.sdProps ? { sdProps: raw.sdProps } : {}),
    rmsdToFirst: index === 0 ? 0 : heavyRmsd(raw.atoms, refAtoms),
    atoms: raw.atoms,
    bonds: raw.bonds,
    hbonds: hbonds.slice(0, 24),
    hydrophobicCount,
    clashes: clashes.slice(0, 24),
  }
}

/** 解析多构象对接文件（.sdf / .mol2 / .pdbqt）并对当前受体实时打分 */
export function parseDockingFile(
  fileName: string,
  text: string,
  receptor: StructureData | null,
): DockingPose[] {
  const lower = fileName.toLowerCase()
  const rawList = lower.endsWith('.pdbqt')
    ? parsePdbqt(text)
    : lower.endsWith('.mol2')
      ? parseMol2(text)
      : parseSdf(text)

  if (rawList.length === 0) return []
  const refAtoms = rawList[0].atoms
  return rawList.map((raw, idx) => scorePoseAgainstReceptor(raw, idx, refAtoms, receptor))
}

/** 基于当前结构内置配体生成 6 组演示对接位姿（便于无外部文件时即点即试） */
export function generateDemoDockingPoses(receptor: StructureData): DockingPose[] {
  const ligRes = receptor.residues.find((r) => !r.polymer && !r.water && r.end - r.start >= 5)
  const baseAtoms: DockingAtom[] = []
  if (ligRes) {
    for (let ai = ligRes.start; ai < ligRes.end; ai++) {
      const o = ai * 3
      baseAtoms.push({
        name: receptor.atoms.names[ai],
        element: receptor.atoms.elements[ai].toUpperCase(),
        x: receptor.atoms.positions[o],
        y: receptor.atoms.positions[o + 1],
        z: receptor.atoms.positions[o + 2],
      })
    }
  } else {
    // 若为 Apo 蛋白，在结构中心生成一个 7 原子芳香演示配体
    let cx = 0, cy = 0, cz = 0
    const n = Math.max(1, receptor.atoms.count)
    for (let i = 0; i < receptor.atoms.count; i++) {
      cx += receptor.atoms.positions[i * 3]
      cy += receptor.atoms.positions[i * 3 + 1]
      cz += receptor.atoms.positions[i * 3 + 2]
    }
    cx /= n; cy /= n; cz /= n
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3
      baseAtoms.push({ name: `C${k + 1}`, element: k === 0 ? 'N' : 'C', x: cx + 1.4 * Math.cos(a), y: cy + 1.4 * Math.sin(a), z: cz })
    }
    baseAtoms.push({ name: 'O1', element: 'O', x: cx + 2.7, y: cy, z: cz })
  }

  let cx = 0, cy = 0, cz = 0
  for (const a of baseAtoms) { cx += a.x; cy += a.y; cz += a.z }
  cx /= baseAtoms.length; cy /= baseAtoms.length; cz /= baseAtoms.length

  const presets = [
    { aff: -9.4, dx: 0.0, dy: 0.0, dz: 0.0, ang: 0.0 },
    { aff: -8.9, dx: 0.35, dy: -0.25, dz: 0.2, ang: 0.14 },
    { aff: -8.4, dx: -0.5, dy: 0.4, dz: -0.3, ang: -0.24 },
    { aff: -7.8, dx: 0.75, dy: 0.55, dz: 0.4, ang: 0.38 },
    { aff: -7.2, dx: -0.9, dy: -0.6, dz: 0.65, ang: -0.52 },
    { aff: -6.5, dx: 1.2, dy: -0.8, dz: -0.7, ang: 0.75 },
  ]

  const baseBonds = inferBondsByDistance(baseAtoms)
  const rawList = presets.map((p, idx) => {
    const ca = Math.cos(p.ang), sa = Math.sin(p.ang)
    const atoms = baseAtoms.map((a) => {
      const rx = a.x - cx, ry = a.y - cy, rz = a.z - cz
      return {
        ...a,
        x: cx + rx * ca - ry * sa + p.dx,
        y: cy + rx * sa + ry * ca + p.dy,
        z: cz + rz + p.dz,
      }
    })
    return {
      title: ligRes ? `${ligRes.resName}_pose_${idx + 1}` : `DemoLig_pose_${idx + 1}`,
      affinityKcal: p.aff,
      atoms,
      bonds: baseBonds,
    }
  })

  return rawList.map((raw, idx) => scorePoseAgainstReceptor(raw, idx, rawList[0].atoms, receptor))
}

/** 导出当前受体 + 选中对接位姿的合并复合物 .pdb 文本 */
export function exportDockedComplexPdb(receptor: StructureData, pose: DockingPose): string {
  const basePdb = structureToPdbText(receptor).replace(/\nEND\s*$/m, '')
  const lines: string[] = [
    `REMARK   1 MOLVISION DOCKED COMPLEX: ${pose.title} (Affinity: ${pose.affinityKcal ?? 'N/A'} kcal/mol)`,
    basePdb,
  ]
  let serial = receptor.atoms.count + 1
  for (const a of pose.atoms) {
    const serStr = String(serial++).padStart(5, ' ')
    const nameStr = a.name.slice(0, 4).padEnd(4, ' ')
    const x = a.x.toFixed(3).padStart(8, ' ')
    const y = a.y.toFixed(3).padStart(8, ' ')
    const z = a.z.toFixed(3).padStart(8, ' ')
    const el = a.element.slice(0, 2).padStart(2, ' ')
    lines.push(`HETATM${serStr} ${nameStr} LIG Z   1    ${x}${y}${z}  1.00 20.00          ${el}`)
  }
  lines.push('END')
  return lines.join('\n') + '\n'
}

interface DockingState {
  fileName: string | null
  poses: DockingPose[]
  activeIndex: number
  showOverlay: boolean
  setPoses: (fileName: string, poses: DockingPose[]) => void
  setActiveIndex: (idx: number) => void
  setShowOverlay: (show: boolean) => void
  clear: () => void
}

export const useDockingStore = create<DockingState>((set) => ({
  fileName: null,
  poses: [],
  activeIndex: 0,
  showOverlay: true,
  setPoses: (fileName, poses) => set({ fileName, poses, activeIndex: 0, showOverlay: true }),
  setActiveIndex: (activeIndex) => set({ activeIndex }),
  setShowOverlay: (showOverlay) => set({ showOverlay }),
  clear: () => set({ fileName: null, poses: [], activeIndex: 0 }),
}))

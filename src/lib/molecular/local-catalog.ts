// MolVision v7.6 纯本地零上传资产目录索引器（Local Structure Catalog）
// 复用 File System Access API 目录授权（含非 Chromium FileList 回退），
// 仅做轻量头解析（PDB / mmCIF / MRC 1024B），零后端上传、零外部依赖，
// 支持按配体/分辨率/关键词秒级检索，并一键多选联动 RMSD 矩阵、MedChem SAR 或 3D Revision Diff。
import { create } from 'zustand'
import { parseStructure } from './parser'
import { useMolStore } from './store'
import { textRegistry } from './text-registry'
import { useRevisionDiffStore } from './revision-diff'
import { isFileSystemWatchSupported, naturalCompareNames } from './refinement-watch'

export const CATALOG_MAX_DEPTH = 3
export const CATALOG_MAX_ENTRIES = 500
export const CATALOG_MAX_SELECT = 8
export const CATALOG_MRC_HEADER_BYTES = 1024

const STRUCTURE_EXT_RE = /\.(pdb|ent|cif|mmcif)$/i
const MAP_EXT_RE = /\.(mrc|map|ccp4)$/i
const IGNORED_FILE_RE = /(^\.|\.(tmp|bak|swp|part|crdownload)$|~$)/i

const STANDARD_RESIDUES = new Set([
  // 20 标准氨基酸 + 常见修饰
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
  'MSE', 'SEC', 'PYL', 'SEP', 'TPO', 'PTR', 'HYP',
  // 核酸
  'A', 'C', 'G', 'U', 'I', 'DA', 'DC', 'DG', 'DT', 'DI',
  // 水与常见缓冲液/盐离子
  'HOH', 'WAT', 'DOD', 'SOL', 'TIP', 'TIP3',
  'NA', 'CL', 'K', 'MG', 'CA', 'ZN', 'FE', 'FE2', 'MN', 'CU', 'NI', 'CO', 'CD', 'BA', 'SR',
  'SO4', 'PO4', 'NO3', 'CO3', 'EDO', 'GOL', 'PEG', 'PGE', 'DMS', 'DMSO',
  'ACT', 'ACY', 'TRS', 'MES', 'EPE', 'FMT', 'CIT', 'MPD', 'BME', 'DTT', 'UNX', 'UNL',
])

export type CatalogFileKind = 'structure' | 'map'
export type CatalogFileFormat = 'pdb' | 'cif' | 'mrc'
export type CatalogSortBy = 'mtime' | 'name' | 'resolution' | 'atoms' | 'size'
export type CatalogSortDir = 'asc' | 'desc'
export type CatalogStatus = 'idle' | 'scanning' | 'ready' | 'error'
export type CatalogLoadMode = 'viewport' | 'rmsd' | 'sar' | 'diff'

/** 兼容浏览器 File、FileSystemFileHandle.getFile() 与单测 Mock 的最小文件对象 */
export interface CatalogFileLike {
  name: string
  size: number
  lastModified: number
  webkitRelativePath?: string
  text: () => Promise<string>
  arrayBuffer: () => Promise<ArrayBuffer>
  slice?: (start?: number, end?: number) => { arrayBuffer: () => Promise<ArrayBuffer>; text: () => Promise<string> }
}

/** 兼容浏览器 FileSystemFileHandle 与单测 Mock */
export interface CatalogFileHandleLike {
  kind: 'file'
  name: string
  getFile: () => Promise<CatalogFileLike>
}

/** 兼容浏览器 FileSystemDirectoryHandle 与单测 Mock（支持递归子目录） */
export interface CatalogDirectoryHandleLike {
  kind: 'directory'
  name: string
  values: () => AsyncIterable<CatalogFileHandleLike | CatalogDirectoryHandleLike | { kind: string; name: string }>
}

export interface SniffedMetadata {
  title: string | null
  method: string | null
  resolution: number | null
  chains: string[]
  ligands: string[]
  atomCount: number
  mapDims: [number, number, number] | null
  voxelSize: number | null
}

export interface CatalogEntry extends SniffedMetadata {
  path: string
  name: string
  kind: CatalogFileKind
  format: CatalogFileFormat
  size: number
  lastModified: number
}

export interface CatalogFilter {
  query: string
  kind: 'all' | CatalogFileKind
  ligand: string
  maxResolution: number | null
  sortBy: CatalogSortBy
  sortDir: CatalogSortDir
}

export interface CatalogFacets {
  ligands: Array<{ id: string; count: number }>
  structureCount: number
  mapCount: number
  minRes: number | null
  maxRes: number | null
}

export const DEFAULT_CATALOG_FILTER: CatalogFilter = {
  query: '',
  kind: 'all',
  ligand: '',
  maxResolution: null,
  sortBy: 'mtime',
  sortDir: 'desc',
}

// ---------- 纯函数分类与快速头解析器（零 DOM 依赖，可直接单测） ----------

export function classifyCatalogFile(name: string): { kind: CatalogFileKind; format: CatalogFileFormat } | null {
  const clean = name.trim()
  if (!clean || IGNORED_FILE_RE.test(clean)) return null
  if (STRUCTURE_EXT_RE.test(clean)) {
    return {
      kind: 'structure',
      format: /\.(cif|mmcif)$/i.test(clean) ? 'cif' : 'pdb',
    }
  }
  if (MAP_EXT_RE.test(clean)) {
    return { kind: 'map', format: 'mrc' }
  }
  return null
}

export function isCatalogFile(name: string): boolean {
  return classifyCatalogFile(name) !== null
}

export function isNonSolventLigand(resName: string): boolean {
  const id = resName.trim().toUpperCase()
  if (!id || id === '.' || id === '?') return false
  return !STANDARD_RESIDUES.has(id)
}

function emptyMeta(): SniffedMetadata {
  return {
    title: null,
    method: null,
    resolution: null,
    chains: [],
    ligands: [],
    atomCount: 0,
    mapDims: null,
    voxelSize: null,
  }
}

function normalizeMethod(raw: string | null): string | null {
  if (!raw) return null
  const clean = raw.replace(/^['"]|['"]$/g, '').trim()
  if (!clean || clean === '.' || clean === '?') return null
  const upper = clean.toUpperCase()
  if (upper.includes('ELECTRON MICROSCOPY') || upper.includes('CRYO-EM')) return 'Cryo-EM'
  if (upper.includes('X-RAY')) return 'X-ray'
  if (upper.includes('NMR')) return 'NMR'
  if (upper.includes('NEUTRON')) return 'Neutron'
  return clean.slice(0, 32)
}

/** 快速解析 PDB 头部元信息与链/配体/原子数（单遍线性扫描，不构造 3D 对象） */
export function sniffPdbHeader(text: string): SniffedMetadata {
  const meta = emptyMeta()
  const titleParts: string[] = []
  const chains = new Set<string>()
  const ligands = new Set<string>()
  let atomCount = 0

  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.length < 4) continue
    const rec = line.slice(0, 6)

    if (rec === 'ATOM  ') {
      atomCount++
      const ch = line.length > 21 ? line[21].trim() : ''
      if (ch) chains.add(ch)
      continue
    }
    if (rec === 'HETATM') {
      atomCount++
      const ch = line.length > 21 ? line[21].trim() : ''
      if (ch) chains.add(ch)
      const resName = line.slice(17, 20).trim().toUpperCase()
      if (isNonSolventLigand(resName)) ligands.add(resName)
      continue
    }
    if (rec === 'TITLE ') {
      const part = line.slice(10).trim()
      if (part) titleParts.push(part)
      continue
    }
    if (rec === 'EXPDTA' && !meta.method) {
      meta.method = normalizeMethod(line.slice(10).trim())
      continue
    }
    if (rec === 'REMARK' && meta.resolution === null && line.startsWith('REMARK   2 RESOLUTION.')) {
      const m = line.match(/RESOLUTION\.\s+(\d+(?:\.\d+)?)\s+ANGSTROMS/i)
      if (m) {
        const val = parseFloat(m[1])
        if (Number.isFinite(val) && val > 0 && val < 100) {
          meta.resolution = Math.round(val * 100) / 100
        }
      }
      continue
    }
    if (rec === 'ENDMDL') {
      // 多模型 NMR/轨迹文件仅统计首帧原子数，避免虚高
      if (atomCount > 0) break
    }
  }

  meta.title = titleParts.length > 0 ? titleParts.join(' ').replace(/\s+/g, ' ').slice(0, 140) : null
  meta.chains = Array.from(chains).sort(naturalCompareNames)
  meta.ligands = Array.from(ligands).sort(naturalCompareNames)
  meta.atomCount = atomCount
  return meta
}

function tokenizeCifRow(line: string): string[] {
  const tokens: string[] = []
  let i = 0
  const n = line.length
  while (i < n) {
    while (i < n && (line[i] === ' ' || line[i] === '\t')) i++
    if (i >= n) break
    const ch = line[i]
    if (ch === '#') break
    if (ch === "'" || ch === '"') {
      const quote = ch
      i++
      const start = i
      while (i < n && !(line[i] === quote && (i + 1 === n || line[i + 1] === ' ' || line[i + 1] === '\t'))) {
        i++
      }
      tokens.push(line.slice(start, i))
      if (i < n) i++
    } else {
      const start = i
      while (i < n && line[i] !== ' ' && line[i] !== '\t') i++
      tokens.push(line.slice(start, i))
    }
  }
  return tokens
}

function parsePositiveFloat(raw: string | undefined): number | null {
  if (!raw || raw === '.' || raw === '?') return null
  const val = parseFloat(raw)
  return Number.isFinite(val) && val > 0 && val < 100 ? Math.round(val * 100) / 100 : null
}

/** 快速解析 mmCIF 头部元信息与 _atom_site 链/配体/原子数 */
export function sniffCifHeader(text: string): SniffedMetadata {
  const meta = emptyMeta()
  const chains = new Set<string>()
  const ligands = new Set<string>()
  let atomCount = 0
  let emRes: number | null = null
  let refineRes: number | null = null
  let reflnRes: number | null = null

  const lines = text.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }

    // 关键单值标量项
    if (trimmed.startsWith('_struct.title')) {
      const tokens = tokenizeCifRow(trimmed)
      if (tokens.length >= 2) {
        meta.title = tokens.slice(1).join(' ').trim().slice(0, 140) || null
      } else if (i + 1 < lines.length && lines[i + 1].startsWith(';')) {
        const parts: string[] = [lines[i + 1].slice(1).trim()]
        i += 2
        while (i < lines.length && !lines[i].startsWith(';')) {
          parts.push(lines[i].trim())
          i++
        }
        meta.title = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 140) || null
      }
      i++
      continue
    }

    if (trimmed.startsWith('_exptl.method') && !meta.method) {
      const tokens = tokenizeCifRow(trimmed)
      if (tokens.length >= 2) meta.method = normalizeMethod(tokens.slice(1).join(' '))
      i++
      continue
    }
    if (trimmed.startsWith('_em_3d_reconstruction.resolution') && emRes === null) {
      const tokens = tokenizeCifRow(trimmed)
      emRes = parsePositiveFloat(tokens[1])
      i++
      continue
    }
    if (trimmed.startsWith('_refine.ls_d_res_high') && refineRes === null) {
      const tokens = tokenizeCifRow(trimmed)
      refineRes = parsePositiveFloat(tokens[1])
      i++
      continue
    }
    if (trimmed.startsWith('_reflns.d_resolution_high') && reflnRes === null) {
      const tokens = tokenizeCifRow(trimmed)
      reflnRes = parsePositiveFloat(tokens[1])
      i++
      continue
    }

    // loop_ 块解析：仅关注 _exptl、_em_3d_reconstruction、_refine 与 _atom_site
    if (trimmed === 'loop_') {
      i++
      const cols: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('_')) {
        cols.push(lines[i].trim())
        i++
      }
      if (cols.length === 0) continue

      const isAtomSite = cols[0].startsWith('_atom_site.')
      const isExptl = cols.some((c) => c === '_exptl.method')
      const isEm = cols.some((c) => c === '_em_3d_reconstruction.resolution')
      const isRefine = cols.some((c) => c === '_refine.ls_d_res_high')

      if (isAtomSite) {
        const idxGroup = cols.indexOf('_atom_site.group_PDB')
        const idxComp = cols.indexOf('_atom_site.auth_comp_id') !== -1
          ? cols.indexOf('_atom_site.auth_comp_id')
          : cols.indexOf('_atom_site.label_comp_id')
        const idxChain = cols.indexOf('_atom_site.auth_asym_id') !== -1
          ? cols.indexOf('_atom_site.auth_asym_id')
          : cols.indexOf('_atom_site.label_asym_id')
        const idxModel = cols.indexOf('_atom_site.pdbx_PDB_model_num')
        let firstModel: string | null = null

        while (i < lines.length) {
          const rowLine = lines[i].trim()
          if (!rowLine || rowLine.startsWith('#') || rowLine === 'loop_' || rowLine.startsWith('_') || rowLine.startsWith('data_')) {
            break
          }
          const tokens = tokenizeCifRow(rowLine)
          if (tokens.length < cols.length) {
            i++
            continue
          }
          if (idxModel !== -1) {
            const m = tokens[idxModel]
            if (firstModel === null) firstModel = m
            else if (m !== firstModel) {
              i++
              continue
            }
          }
          const grp = idxGroup !== -1 ? tokens[idxGroup] : 'ATOM'
          if (grp === 'ATOM' || grp === 'HETATM') {
            atomCount++
            if (idxChain !== -1) {
              const ch = tokens[idxChain]
              if (ch && ch !== '.' && ch !== '?') chains.add(ch)
            }
            if (grp === 'HETATM' && idxComp !== -1) {
              const comp = tokens[idxComp].toUpperCase()
              if (isNonSolventLigand(comp)) ligands.add(comp)
            }
          }
          i++
        }
        continue
      }

      if (isExptl || isEm || isRefine) {
        const idxMethod = cols.indexOf('_exptl.method')
        const idxEmRes = cols.indexOf('_em_3d_reconstruction.resolution')
        const idxRefRes = cols.indexOf('_refine.ls_d_res_high')
        while (i < lines.length) {
          const rowLine = lines[i].trim()
          if (!rowLine || rowLine.startsWith('#') || rowLine === 'loop_' || rowLine.startsWith('_') || rowLine.startsWith('data_')) {
            break
          }
          const tokens = tokenizeCifRow(rowLine)
          if (idxMethod !== -1 && !meta.method && tokens[idxMethod]) {
            meta.method = normalizeMethod(tokens[idxMethod])
          }
          if (idxEmRes !== -1 && emRes === null) emRes = parsePositiveFloat(tokens[idxEmRes])
          if (idxRefRes !== -1 && refineRes === null) refineRes = parsePositiveFloat(tokens[idxRefRes])
          i++
        }
        continue
      }
      continue
    }

    i++
  }

  meta.resolution = emRes ?? refineRes ?? reflnRes
  meta.chains = Array.from(chains).sort(naturalCompareNames)
  meta.ligands = Array.from(ligands).sort(naturalCompareNames)
  meta.atomCount = atomCount
  return meta
}

/** 快速解析 MRC/CCP4 密度图 1024 字节头（零体素解码，支持大小端自动检测） */
export function sniffMrcHeader(buffer: ArrayBuffer): SniffedMetadata {
  const meta = emptyMeta()
  meta.method = 'MRC/CCP4'
  if (buffer.byteLength < 224) return meta

  const u8 = new Uint8Array(buffer)
  const magic = String.fromCharCode(u8[208], u8[209], u8[210], u8[211])
  const littleEndian = magic === 'MAP ' ? true : (magic === ' PAM' || magic === 'PAM ') ? false : true
  const dv = new DataView(buffer)

  const nx = dv.getInt32(0, littleEndian)
  const ny = dv.getInt32(4, littleEndian)
  const nz = dv.getInt32(8, littleEndian)
  const mx = dv.getInt32(28, littleEndian)
  const a = dv.getFloat32(40, littleEndian)

  if (nx > 0 && nx <= 4096 && ny > 0 && ny <= 4096 && nz > 0 && nz <= 4096) {
    meta.mapDims = [nx, ny, nz]
    const denom = mx > 0 ? mx : nx
    if (Number.isFinite(a) && a > 0 && denom > 0) {
      meta.voxelSize = Math.round((a / denom) * 1000) / 1000
    }
  }
  return meta
}

/** 多维过滤与排序（纯函数） */
export function filterAndSortCatalog(
  entries: readonly CatalogEntry[],
  filter: CatalogFilter,
): CatalogEntry[] {
  const q = filter.query.trim().toLowerCase()
  const lig = filter.ligand.trim().toUpperCase()
  const maxRes = filter.maxResolution !== null && Number.isFinite(filter.maxResolution) && filter.maxResolution > 0
    ? filter.maxResolution
    : null

  const filtered = entries.filter((e) => {
    if (filter.kind !== 'all' && e.kind !== filter.kind) return false
    if (lig && !e.ligands.some((l) => l === lig || l.includes(lig))) return false
    if (maxRes !== null) {
      if (e.resolution === null || e.resolution > maxRes) return false
    }
    if (q) {
      const hay = [
        e.path,
        e.name,
        e.title ?? '',
        e.method ?? '',
        e.ligands.join(' '),
        e.chains.join(' '),
      ].join(' ').toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  const dir = filter.sortDir === 'asc' ? 1 : -1
  filtered.sort((a, b) => {
    let cmp = 0
    switch (filter.sortBy) {
      case 'name':
        cmp = naturalCompareNames(a.path, b.path)
        break
      case 'resolution': {
        const ra = a.resolution ?? Number.POSITIVE_INFINITY
        const rb = b.resolution ?? Number.POSITIVE_INFINITY
        if (ra === rb) cmp = naturalCompareNames(a.path, b.path)
        else cmp = ra - rb
        break
      }
      case 'atoms':
        cmp = a.atomCount - b.atomCount
        break
      case 'size':
        cmp = a.size - b.size
        break
      case 'mtime':
      default:
        cmp = a.lastModified - b.lastModified
        break
    }
    return cmp !== 0 ? cmp * dir : naturalCompareNames(a.path, b.path)
  })
  return filtered
}

/** 汇总当前索引目录的配体分布与分辨率范围 */
export function collectCatalogFacets(entries: readonly CatalogEntry[]): CatalogFacets {
  const ligCounts = new Map<string, number>()
  let structureCount = 0
  let mapCount = 0
  let minRes: number | null = null
  let maxRes: number | null = null

  for (const e of entries) {
    if (e.kind === 'structure') structureCount++
    else mapCount++
    if (e.resolution !== null) {
      minRes = minRes === null ? e.resolution : Math.min(minRes, e.resolution)
      maxRes = maxRes === null ? e.resolution : Math.max(maxRes, e.resolution)
    }
    for (const l of e.ligands) {
      ligCounts.set(l, (ligCounts.get(l) ?? 0) + 1)
    }
  }

  const ligands = Array.from(ligCounts.entries())
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || naturalCompareNames(a.id, b.id))

  return { ligands, structureCount, mapCount, minRes, maxRes }
}

// ---------- 非响应式文件句柄缓存（不进入 Zustand 序列化） ----------

let activeCatalogDirHandle: CatalogDirectoryHandleLike | null = null
const entryFileSources = new Map<string, () => Promise<CatalogFileLike>>()

const CATALOG_MAX_VISITED = 5000
const CATALOG_MAX_SNIFF_TEXT_BYTES = 4 * 1024 * 1024

async function collectDirectoryFiles(
  dir: CatalogDirectoryHandleLike,
  prefix: string,
  depth: number,
  maxDepth: number,
  out: Array<{ path: string; name: string; kind: CatalogFileKind; format: CatalogFileFormat; getFile: () => Promise<CatalogFileLike> }>,
  state = { visited: 0 },
): Promise<{ truncated: boolean }> {
  let truncated = false
  try {
    for await (const entry of dir.values()) {
      state.visited++
      if (out.length >= CATALOG_MAX_ENTRIES || state.visited > CATALOG_MAX_VISITED) {
        truncated = true
        break
      }
      if (entry.kind === 'directory') {
        if (depth < maxDepth && !entry.name.startsWith('.')) {
          const subPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
          const sub = await collectDirectoryFiles(
            entry as CatalogDirectoryHandleLike,
            subPrefix,
            depth + 1,
            maxDepth,
            out,
            state,
          )
          if (sub.truncated) {
            truncated = true
            break
          }
        }
        continue
      }
      if (entry.kind !== 'file') continue
      const cls = classifyCatalogFile(entry.name)
      if (!cls) continue
      const fh = entry as CatalogFileHandleLike
      const relPath = prefix ? `${prefix}/${fh.name}` : fh.name
      out.push({
        path: relPath,
        name: fh.name,
        kind: cls.kind,
        format: cls.format,
        getFile: () => fh.getFile(),
      })
    }
  } catch {
    // 单个受限或权限不足子目录跳过，避免中断整棵目录索引
  }
  return { truncated }
}

async function sniffCatalogFile(
  path: string,
  name: string,
  kind: CatalogFileKind,
  format: CatalogFileFormat,
  file: CatalogFileLike,
): Promise<CatalogEntry> {
  let meta: SniffedMetadata
  if (kind === 'map') {
    const buf = file.slice
      ? await file.slice(0, CATALOG_MRC_HEADER_BYTES).arrayBuffer()
      : await file.arrayBuffer()
    meta = sniffMrcHeader(buf)
  } else {
    // 超过 4 MB 的超大结构文件仅嗅探头部片段，防止批量扫描 500 个大文件触发浏览器 OOM
    let text: string
    if (file.size > CATALOG_MAX_SNIFF_TEXT_BYTES && file.slice) {
      const headBuf = await file.slice(0, CATALOG_MAX_SNIFF_TEXT_BYTES).arrayBuffer()
      text = new TextDecoder().decode(headBuf)
    } else {
      text = await file.text()
    }
    meta = format === 'cif' ? sniffCifHeader(text) : sniffPdbHeader(text)
  }
  return {
    path,
    name,
    kind,
    format,
    size: file.size,
    lastModified: file.lastModified,
    ...meta,
  }
}

// ---------- Zustand Store ----------

interface LocalCatalogState {
  status: CatalogStatus
  supported: boolean
  dirName: string | null
  entries: CatalogEntry[]
  selectedPaths: string[]
  filter: CatalogFilter
  progress: { scanned: number; total: number }
  truncated: boolean
  lastScannedAt: string | null
  lastError: string | null

  indexDirectory: (opts?: {
    dirHandle?: CatalogDirectoryHandleLike
    maxDepth?: number
  }) => Promise<{ ok: boolean; count: number; error?: string }>
  indexFileList: (
    files: readonly CatalogFileLike[],
    dirName?: string,
  ) => Promise<{ ok: boolean; count: number; error?: string }>
  refresh: () => Promise<{ ok: boolean; count: number; error?: string }>
  setFilter: (patch: Partial<CatalogFilter>) => void
  resetFilter: () => void
  toggleSelect: (path: string) => void
  selectPaths: (paths: readonly string[]) => void
  clearSelection: () => void
  loadSelected: (mode?: CatalogLoadMode) => Promise<{ loadedIds: string[]; skippedMaps: number; error?: string }>
  clearCatalog: () => void
}

export const useLocalCatalogStore = create<LocalCatalogState>()((set, get) => ({
  status: 'idle',
  supported: isFileSystemWatchSupported(),
  dirName: null,
  entries: [],
  selectedPaths: [],
  filter: { ...DEFAULT_CATALOG_FILTER },
  progress: { scanned: 0, total: 0 },
  truncated: false,
  lastScannedAt: null,
  lastError: null,

  indexDirectory: async (opts) => {
    try {
      let dirHandle = opts?.dirHandle ?? null
      if (!dirHandle) {
        if (!isFileSystemWatchSupported()) {
          const msg = 'File System Access API (showDirectoryPicker) is not supported in this browser'
          set({ status: 'error', supported: false, lastError: msg })
          return { ok: false, count: 0, error: msg }
        }
        const picker = (window as unknown as {
          showDirectoryPicker: (o: { mode: 'read' }) => Promise<CatalogDirectoryHandleLike>
        }).showDirectoryPicker
        dirHandle = await picker({ mode: 'read' })
      }

      activeCatalogDirHandle = dirHandle
      entryFileSources.clear()
      set({
        status: 'scanning',
        supported: true,
        dirName: dirHandle.name,
        selectedPaths: [],
        progress: { scanned: 0, total: 0 },
        lastError: null,
      })

      const maxDepth = Math.max(0, Math.min(5, Math.round(opts?.maxDepth ?? CATALOG_MAX_DEPTH)))
      const discovered: Array<{
        path: string
        name: string
        kind: CatalogFileKind
        format: CatalogFileFormat
        getFile: () => Promise<CatalogFileLike>
      }> = []
      const { truncated } = await collectDirectoryFiles(dirHandle, '', 0, maxDepth, discovered)

      set({ progress: { scanned: 0, total: discovered.length }, truncated })

      const entries: CatalogEntry[] = []
      for (let i = 0; i < discovered.length; i++) {
        const item = discovered[i]
        try {
          const file = await item.getFile()
          const entry = await sniffCatalogFile(item.path, item.name, item.kind, item.format, file)
          entries.push(entry)
          entryFileSources.set(item.path, item.getFile)
        } catch {
          // 跳过被占用或不可读文件
        }
        if ((i + 1) % 8 === 0 || i + 1 === discovered.length) {
          set({ progress: { scanned: i + 1, total: discovered.length } })
        }
      }

      set({
        status: 'ready',
        entries,
        truncated,
        lastScannedAt: new Date().toISOString(),
        lastError: null,
      })
      return { ok: true, count: entries.length }
    } catch (e) {
      const errName = e instanceof Error ? e.name : ''
      if (errName === 'AbortError') {
        set({ status: get().entries.length > 0 ? 'ready' : 'idle' })
        return { ok: false, count: get().entries.length, error: 'Cancelled' }
      }
      const msg = e instanceof Error ? e.message : 'Failed to index local folder'
      set({ status: 'error', lastError: msg })
      return { ok: false, count: 0, error: msg }
    }
  },

  indexFileList: async (files, dirName) => {
    activeCatalogDirHandle = null
    entryFileSources.clear()

    const eligible: Array<{ path: string; name: string; kind: CatalogFileKind; format: CatalogFileFormat; file: CatalogFileLike }> = []
    let truncated = false
    for (const f of files) {
      if (eligible.length >= CATALOG_MAX_ENTRIES) {
        truncated = true
        break
      }
      const cls = classifyCatalogFile(f.name)
      if (!cls) continue
      const rel = f.webkitRelativePath?.trim() || f.name
      eligible.push({ path: rel, name: f.name, kind: cls.kind, format: cls.format, file: f })
    }

    const inferredDir =
      dirName ??
      (eligible[0]?.path.includes('/') ? eligible[0].path.split('/')[0] : 'Local Folder')

    set({
      status: 'scanning',
      dirName: inferredDir,
      selectedPaths: [],
      progress: { scanned: 0, total: eligible.length },
      truncated,
      lastError: null,
    })

    const entries: CatalogEntry[] = []
    for (let i = 0; i < eligible.length; i++) {
      const item = eligible[i]
      try {
        const entry = await sniffCatalogFile(item.path, item.name, item.kind, item.format, item.file)
        entries.push(entry)
        entryFileSources.set(item.path, async () => item.file)
      } catch {
        // ignore unreadable file
      }
      if ((i + 1) % 8 === 0 || i + 1 === eligible.length) {
        set({ progress: { scanned: i + 1, total: eligible.length } })
      }
    }

    set({
      status: 'ready',
      entries,
      truncated,
      lastScannedAt: new Date().toISOString(),
      lastError: null,
    })
    return { ok: true, count: entries.length }
  },

  refresh: async () => {
    if (!activeCatalogDirHandle) {
      return { ok: false, count: get().entries.length, error: 'No active directory handle to refresh' }
    }
    return get().indexDirectory({ dirHandle: activeCatalogDirHandle })
  },

  setFilter: (patch) => {
    set({ filter: { ...get().filter, ...patch } })
  },

  resetFilter: () => {
    set({ filter: { ...DEFAULT_CATALOG_FILTER } })
  },

  toggleSelect: (path) => {
    const cur = get().selectedPaths
    if (cur.includes(path)) {
      set({ selectedPaths: cur.filter((p) => p !== path) })
    } else if (cur.length < CATALOG_MAX_SELECT) {
      set({ selectedPaths: [...cur, path] })
    }
  },

  selectPaths: (paths) => {
    const valid = new Set(get().entries.map((e) => e.path))
    const unique: string[] = []
    for (const p of paths) {
      if (valid.has(p) && !unique.includes(p)) {
        unique.push(p)
        if (unique.length >= CATALOG_MAX_SELECT) break
      }
    }
    set({ selectedPaths: unique })
  },

  clearSelection: () => {
    set({ selectedPaths: [] })
  },

  loadSelected: async (mode = 'viewport') => {
    const { selectedPaths, entries } = get()
    if (selectedPaths.length === 0) {
      return { loadedIds: [], skippedMaps: 0, error: 'No entries selected' }
    }

    const entryByPath = new Map(entries.map((e) => [e.path, e]))
    const loadedIds: string[] = []
    let skippedMaps = 0

    for (const path of selectedPaths) {
      const entry = entryByPath.get(path)
      const loader = entryFileSources.get(path)
      if (!entry || !loader) continue
      if (entry.kind === 'map') {
        skippedMaps++
        continue
      }
      try {
        const file = await loader()
        const text = await file.text()
        const t0 = performance.now()
        const data = parseStructure(text, entry.name, entry.format === 'cif' ? 'cif' : 'pdb')
        const id = useMolStore.getState().addStructure(data, entry.name, Math.round(performance.now() - t0))
        textRegistry.set(id, text)
        loadedIds.push(id)
      } catch {
        // 单个文件解析失败不影响其余批量加载
      }
    }

    if (loadedIds.length === 0) {
      return { loadedIds, skippedMaps, error: skippedMaps > 0 ? 'Only map files were selected' : 'Failed to load selected structures' }
    }

    if (mode === 'rmsd' || mode === 'sar') {
      useMolStore.getState().setUi({ panel: 'analysis' })
    } else if (mode === 'diff' && loadedIds.length >= 2) {
      useRevisionDiffStore.getState().run(loadedIds[0], loadedIds[1])
      useMolStore.getState().setUi({ panel: 'analysis' })
    }

    return { loadedIds, skippedMaps }
  },

  clearCatalog: () => {
    activeCatalogDirHandle = null
    entryFileSources.clear()
    set({
      status: 'idle',
      dirName: null,
      entries: [],
      selectedPaths: [],
      filter: { ...DEFAULT_CATALOG_FILTER },
      progress: { scanned: 0, total: 0 },
      truncated: false,
      lastScannedAt: null,
      lastError: null,
    })
  },
}))

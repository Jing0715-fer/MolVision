// MolVision v7.7 确定性科研复现锁（.mvlock.json）与期刊 Methods 参数表自动生成器
// 零外部依赖：基于原生 WebCrypto SHA-256 指纹 + 全场景渲染/相机/切层/密度图/Figure Composer 配方，
// 实现跨时间、跨设备的确定性重渲染审计与 Nature/Cell/Science/eLife 规范 Methods 参数表导出。
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { textRegistry } from './text-registry'
import { useMapStore } from './map-store'
import { setMapLook } from './map-load'
import { useLocResStore, type LocResPalette } from './locres'
import { useMapFilterStore, type MapFilterMode } from './map-filter'
import {
  FIGURE_GRID_LAYOUTS,
  parseFigureRecipe,
  serializeFigureRecipe,
  useFigureGridStore,
  type FigureCameraRecipe,
  type FigureRecipeBundleV1,
} from './figure-grid'
import type { RepConfig, RigidTransform, Settings } from './types'

export const REPRO_LOCK_SCHEMA = 'molvision-repro-lock/v1' as const
export const REPRO_LOCK_VERSION = '7.7.0'
export const MAP_FULL_HASH_MAX_BYTES = 64 * 1024 * 1024

export type MethodsTableFormat = 'markdown' | 'latex' | 'html'

export interface ReproLockStructureEntry {
  name: string
  format: 'pdb' | 'cif'
  pdbId: string | null
  method: string
  resolution: number | null
  atomCount: number
  residueCount: number
  chains: string[]
  sha256: string
  hashSource: 'text' | 'positions'
  visible: boolean
  hiddenChains?: number[]
  transform?: RigidTransform
  symmetry?: { radius: number; count: number }
  reps: RepConfig[]
  colorOverridesCount: number
}

export interface ReproLockMapEntry {
  name: string
  source: 'sf' | 'file' | 'emdb'
  pdbId?: string
  emdbId?: string
  emdbResolution?: number
  kind?: string
  dims: [number, number, number]
  voxel: [number, number, number]
  mean: number
  rms: number
  sha256: string
  hashMode: 'full' | 'strided-64mb'
  iso: number
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  difference: boolean
  color: string
  negColor: string
  opacity: number
  visible: boolean
  dualContour: boolean
  outerIso: number
  outerColor: string
  outerOpacity: number
  zone: { radius: number; label: string; atomCount: number } | null
  colorZone: {
    radius: number
    label: string
    atomCount: number
    mode: 'chain' | 'model' | 'custom'
    baseColor: string
  } | null
  localRes: {
    mapName: string
    minA: number
    maxA: number
    palette: LocResPalette
  } | null
  filterMode: MapFilterMode
}

export interface ReproLockRenderingSettings {
  background: string
  backgroundPinned: boolean
  fog: boolean
  fogStrength: number
  fov: number
  ortho: boolean
  slab: boolean
  slabThickness: number
  slabOffset: number
  slabAxis: 'camera' | 'x' | 'y' | 'z'
  slabInvert: boolean
  slabCap: boolean
  capColor: string
  capShading: boolean
  hideHydrogens: boolean
  hideWater: boolean
  quality: 'low' | 'medium' | 'high'
  showHBonds: boolean
  hbondMaxDist: number
  hbondIncludeWater: boolean
  hbondSelOnly: boolean
  ssao: boolean
  ssaoIntensity: number
  ssaoRadius: number
  lightAmbient: number
  lightKey: number
  lightFill: number
  specular: boolean
  outline: boolean
  outlineStrength: number
  outlineThickness: number
  showMembrane: boolean
  membraneThickness: number
  showCell: boolean
}

export interface MolVisionLockV1 {
  schema: typeof REPRO_LOCK_SCHEMA
  molvisionVersion: string
  createdAt: string
  title: string
  lockDigestSha256: string
  activeStructureName: string | null
  structures: ReproLockStructureEntry[]
  densityMap: ReproLockMapEntry | null
  camera: FigureCameraRecipe | null
  rendering: ReproLockRenderingSettings
  figure: FigureRecipeBundleV1
}

export interface ReproLockAssetCheck {
  kind: 'structure' | 'map'
  name: string
  status: 'exact' | 'drifted' | 'missing'
  expectedSha256: string
  actualSha256: string | null
  detail: string
}

export interface ReproLockVerifyReport {
  status: 'verified' | 'drift-warning' | 'missing-assets'
  checkedAt: string
  exactCount: number
  driftedCount: number
  missingCount: number
  checks: ReproLockAssetCheck[]
}

export interface ReproLockApplyResult {
  ok: boolean
  verify: ReproLockVerifyReport
  restoredStructures: number
  mapRestored: boolean
  figureSlotsUpdated: number
}

// ---------- 纯函数工具（零 DOM 依赖，安全转义与 WebCrypto SHA-256） ----------

export function shortHash(hex: string, len = 12): string {
  const clean = hex.trim().toLowerCase()
  if (!clean) return '—'
  return clean.length > len ? clean.slice(0, len) : clean
}

export function escapeMarkdownCell(raw: string): string {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .trim()
}

const LATEX_ESCAPE_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '&': '\\&',
  '%': '\\%',
  '$': '\\$',
  '#': '\\#',
  '_': '\\_',
  '{': '\\{',
  '}': '\\}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
}

export function escapeLatex(raw: string): string {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/[\\&%$#_{}~^]/g, (ch) => LATEX_ESCAPE_MAP[ch] ?? ch)
    .trim()
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 使用原生 WebCrypto 计算 SHA-256 十六进制摘要（兼容浏览器与 Bun） */
export async function computeSha256Hex(input: string | Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is required for SHA-256 provenance hashing')
  }
  const src = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const buf = new Uint8Array(src.byteLength)
  buf.set(src)
  const digest = await subtle.digest('SHA-256', buf.buffer)
  const bytes = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

/** 计算密度图体素数组的确定性 SHA-256（超过 64 MB 自动采用确定性等步长抽样避免主线程卡顿） */
export async function hashDensityGrid(
  grid: Float32Array,
  metaHeader: string,
): Promise<{ sha256: string; hashMode: 'full' | 'strided-64mb' }> {
  const headerBytes = new TextEncoder().encode(metaHeader)
  const byteLen = grid.byteLength
  if (byteLen <= MAP_FULL_HASH_MAX_BYTES) {
    const rawGrid = new Uint8Array(grid.buffer, grid.byteOffset, byteLen)
    const combined = new Uint8Array(headerBytes.byteLength + rawGrid.byteLength)
    combined.set(headerBytes, 0)
    combined.set(rawGrid, headerBytes.byteLength)
    return { sha256: await computeSha256Hex(combined), hashMode: 'full' }
  }

  // 超大体量密度图：按确定性固定步长抽取 1M 个 float32 样本 + 维度头字节拼接哈希
  const sampleCount = 1_048_576
  const stride = Math.max(1, Math.floor(grid.length / sampleCount))
  const sampled = new Float32Array(Math.ceil(grid.length / stride))
  let w = 0
  for (let i = 0; i < grid.length; i += stride) {
    sampled[w++] = grid[i]
  }
  const sampleBytes = new Uint8Array(sampled.buffer, sampled.byteOffset, w * 4)
  const combined = new Uint8Array(headerBytes.byteLength + sampleBytes.byteLength)
  combined.set(headerBytes, 0)
  combined.set(sampleBytes, headerBytes.byteLength)
  return { sha256: await computeSha256Hex(combined), hashMode: 'strided-64mb' }
}

export function extractRenderingSettings(s: Settings): ReproLockRenderingSettings {
  return {
    background: s.background,
    backgroundPinned: s.backgroundPinned,
    fog: s.fog,
    fogStrength: s.fogStrength,
    fov: s.fov,
    ortho: s.ortho,
    slab: s.slab,
    slabThickness: s.slabThickness,
    slabOffset: s.slabOffset,
    slabAxis: s.slabAxis ?? 'camera',
    slabInvert: Boolean(s.slabInvert),
    slabCap: s.slabCap,
    capColor: s.capColor,
    capShading: s.capShading,
    hideHydrogens: s.hideHydrogens,
    hideWater: s.hideWater,
    quality: s.quality,
    showHBonds: s.showHBonds,
    hbondMaxDist: s.hbondMaxDist,
    hbondIncludeWater: s.hbondIncludeWater,
    hbondSelOnly: s.hbondSelOnly,
    ssao: s.ssao,
    ssaoIntensity: s.ssaoIntensity,
    ssaoRadius: s.ssaoRadius,
    lightAmbient: s.lightAmbient,
    lightKey: s.lightKey,
    lightFill: s.lightFill,
    specular: s.specular,
    outline: s.outline,
    outlineStrength: s.outlineStrength,
    outlineThickness: s.outlineThickness,
    showMembrane: s.showMembrane,
    membraneThickness: s.membraneThickness,
    showCell: s.showCell,
  }
}

async function hashStructureAsset(structureId: string): Promise<{ sha256: string; hashSource: 'text' | 'positions' }> {
  const rawText = textRegistry.get(structureId)
  if (typeof rawText === 'string' && rawText.length > 0) {
    return { sha256: await computeSha256Hex(rawText), hashSource: 'text' }
  }
  const data = dataRegistry.get(structureId)
  if (data && data.atoms.positions.length > 0) {
    const pos = data.atoms.positions
    const bytes = new Uint8Array(pos.buffer, pos.byteOffset, pos.byteLength)
    return { sha256: await computeSha256Hex(bytes), hashSource: 'positions' }
  }
  return { sha256: await computeSha256Hex(`empty:${structureId}`), hashSource: 'text' }
}

/** 采集当前工作台完整确定性状态，生成 .mvlock.json 锁对象 */
export async function buildReproLock(opts?: { title?: string }): Promise<MolVisionLockV1> {
  const mol = useMolStore.getState()
  const fg = useFigureGridStore.getState()
  const mapInfo = useMapStore.getState().info
  const locRes = useLocResStore.getState()
  const mapFilter = useMapFilterStore.getState()
  const eng = engineRef.current

  const structures: ReproLockStructureEntry[] = []
  for (const entry of mol.structures) {
    const { sha256, hashSource } = await hashStructureAsset(entry.id)
    structures.push({
      name: entry.name,
      format: entry.format,
      pdbId: entry.meta.pdbId,
      method: entry.meta.method,
      resolution: entry.meta.resolution,
      atomCount: entry.summary.atoms,
      residueCount: entry.summary.residues,
      chains: entry.chains.map((c) => c.id),
      sha256,
      hashSource,
      visible: entry.visible,
      ...(entry.hiddenChains && entry.hiddenChains.length > 0 ? { hiddenChains: [...entry.hiddenChains] } : {}),
      ...(entry.transform
        ? {
            transform: {
              quat: [...entry.transform.quat] as [number, number, number, number],
              translation: [...entry.transform.translation] as [number, number, number],
            },
          }
        : {}),
      ...(entry.symmetry ? { symmetry: { ...entry.symmetry } } : {}),
      reps: entry.reps.map((r) => ({
        ...r,
        ...(r.excludeSelections ? { excludeSelections: [...r.excludeSelections] } : {}),
      })),
      colorOverridesCount: Object.keys(entry.colorOverrides).length,
    })
  }

  let densityMap: ReproLockMapEntry | null = null
  if (mapInfo) {
    const snap = eng?.getMapLayerSnapshot?.()
    const header = `${mapInfo.name}|${mapInfo.dims.join('x')}|${mapInfo.mean.toFixed(6)}|${mapInfo.rms.toFixed(6)}`
    const hashed = snap && snap.grid.length > 0
      ? await hashDensityGrid(snap.grid, header)
      : { sha256: await computeSha256Hex(header), hashMode: 'full' as const }

    densityMap = {
      name: mapInfo.name,
      source: mapInfo.source,
      ...(mapInfo.pdbId ? { pdbId: mapInfo.pdbId } : {}),
      ...(mapInfo.emdbId ? { emdbId: mapInfo.emdbId } : {}),
      ...(typeof mapInfo.emdbResolution === 'number' ? { emdbResolution: mapInfo.emdbResolution } : {}),
      ...(mapInfo.kind ? { kind: mapInfo.kind } : {}),
      dims: [...mapInfo.dims] as [number, number, number],
      voxel: [...mapInfo.voxel] as [number, number, number],
      mean: mapInfo.mean,
      rms: mapInfo.rms,
      sha256: hashed.sha256,
      hashMode: hashed.hashMode,
      iso: mapInfo.iso,
      isoNeg: mapInfo.isoNeg,
      mode: mapInfo.mode,
      difference: mapInfo.difference,
      color: mapInfo.color,
      negColor: mapInfo.negColor,
      opacity: mapInfo.opacity,
      visible: mapInfo.visible,
      dualContour: mapInfo.dualContour,
      outerIso: mapInfo.outerIso,
      outerColor: mapInfo.outerColor,
      outerOpacity: mapInfo.outerOpacity,
      zone: mapInfo.zone ? { ...mapInfo.zone } : null,
      colorZone: mapInfo.colorZone ? { ...mapInfo.colorZone } : null,
      localRes: locRes.active
        ? {
            mapName: locRes.mapName,
            minA: locRes.minA,
            maxA: locRes.maxA,
            palette: locRes.palette,
          }
        : null,
      filterMode: mapFilter.mode,
    }
  }

  const cam = eng?.getCameraState?.()
  const camera: FigureCameraRecipe | null = cam
    ? {
        pos: [...cam.pos],
        target: [...cam.target],
        up: [...cam.up],
        fov: cam.fov,
        ortho: cam.ortho,
      }
    : null

  const activeEntry = mol.structures.find((s) => s.id === mol.activeId) ?? mol.structures[0] ?? null
  const figure = serializeFigureRecipe({
    layout: fg.layout,
    title: fg.title,
    footnote: fg.footnote,
    theme: fg.theme,
    labelStyle: fg.labelStyle,
    slots: fg.slots,
  })
  const rendering = extractRenderingSettings(mol.settings)
  const createdAt = new Date().toISOString()
  const title = opts?.title?.trim() || fg.title.trim() || activeEntry?.name || 'MolVision Reproducibility Lock'

  const corePayload = {
    schema: REPRO_LOCK_SCHEMA,
    molvisionVersion: REPRO_LOCK_VERSION,
    title,
    activeStructureName: activeEntry?.name ?? null,
    structures,
    densityMap,
    camera,
    rendering,
    figure,
  }
  const lockDigestSha256 = await computeSha256Hex(JSON.stringify(corePayload))

  return {
    ...corePayload,
    createdAt,
    lockDigestSha256,
  }
}

/** 解析并校验 .mvlock.json 文件 */
export function parseReproLock(
  raw: unknown,
): { ok: true; lock: MolVisionLockV1 } | { ok: false; error: string } {
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return { ok: false, error: '无效的 .mvlock.json 文件（JSON 解析失败）' }
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: '锁文件根节点必须为 JSON 对象' }
  }
  const rec = obj as Partial<MolVisionLockV1>
  if (rec.schema !== REPRO_LOCK_SCHEMA) {
    return { ok: false, error: `不支持的锁文件 schema（需要 ${REPRO_LOCK_SCHEMA}）` }
  }
  if (!Array.isArray(rec.structures)) {
    return { ok: false, error: '锁文件缺少 structures 数组' }
  }
  if (!rec.rendering || typeof rec.rendering !== 'object') {
    return { ok: false, error: '锁文件缺少 rendering 参数配置' }
  }
  const figParsed = parseFigureRecipe(rec.figure)
  if (!figParsed.ok) {
    return { ok: false, error: `锁文件内嵌组图配方无效：${figParsed.error}` }
  }

  const validCam =
    rec.camera &&
    Array.isArray(rec.camera.pos) &&
    rec.camera.pos.length === 3 &&
    Array.isArray(rec.camera.target) &&
    rec.camera.target.length === 3 &&
    Array.isArray(rec.camera.up) &&
    rec.camera.up.length === 3
      ? {
          pos: rec.camera.pos.map(Number),
          target: rec.camera.target.map(Number),
          up: rec.camera.up.map(Number),
          fov: typeof rec.camera.fov === 'number' && Number.isFinite(rec.camera.fov) ? rec.camera.fov : 45,
          ortho: Boolean(rec.camera.ortho),
        }
      : null

  const structures: ReproLockStructureEntry[] = rec.structures
    .filter((s): s is ReproLockStructureEntry => Boolean(s && typeof s.name === 'string' && typeof s.sha256 === 'string'))
    .map((s) => ({
      name: s.name,
      format: s.format === 'cif' ? 'cif' : 'pdb',
      pdbId: typeof s.pdbId === 'string' ? s.pdbId : null,
      method: typeof s.method === 'string' ? s.method : '',
      resolution: typeof s.resolution === 'number' && Number.isFinite(s.resolution) ? s.resolution : null,
      atomCount: typeof s.atomCount === 'number' ? s.atomCount : 0,
      residueCount: typeof s.residueCount === 'number' ? s.residueCount : 0,
      chains: Array.isArray(s.chains) ? s.chains.filter((c): c is string => typeof c === 'string') : [],
      sha256: s.sha256,
      hashSource: s.hashSource === 'positions' ? 'positions' : 'text',
      visible: s.visible !== false,
      ...(Array.isArray(s.hiddenChains) ? { hiddenChains: s.hiddenChains.filter((n) => typeof n === 'number') } : {}),
      ...(s.transform ? { transform: s.transform } : {}),
      ...(s.symmetry ? { symmetry: s.symmetry } : {}),
      reps: Array.isArray(s.reps) ? s.reps : [],
      colorOverridesCount: typeof s.colorOverridesCount === 'number' ? s.colorOverridesCount : 0,
    }))

  return {
    ok: true,
    lock: {
      schema: REPRO_LOCK_SCHEMA,
      molvisionVersion: typeof rec.molvisionVersion === 'string' ? rec.molvisionVersion : REPRO_LOCK_VERSION,
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
      title: typeof rec.title === 'string' ? rec.title : 'MolVision Reproducibility Lock',
      lockDigestSha256: typeof rec.lockDigestSha256 === 'string' ? rec.lockDigestSha256 : '',
      activeStructureName: typeof rec.activeStructureName === 'string' ? rec.activeStructureName : null,
      structures,
      densityMap: rec.densityMap && typeof rec.densityMap.name === 'string' ? rec.densityMap : null,
      camera: validCam,
      rendering: rec.rendering as ReproLockRenderingSettings,
      figure: figParsed.bundle,
    },
  }
}

/** 校验当前已加载的结构与密度图是否与锁文件 SHA-256 指纹精确一致 */
export async function verifyReproLock(lock: MolVisionLockV1): Promise<ReproLockVerifyReport> {
  const mol = useMolStore.getState()
  const mapInfo = useMapStore.getState().info
  const eng = engineRef.current
  const checks: ReproLockAssetCheck[] = []

  // 预计算当前所有已加载结构的 SHA-256
  const loadedHashes = new Map<string, string>()
  for (const s of mol.structures) {
    const h = await hashStructureAsset(s.id)
    loadedHashes.set(s.id, h.sha256)
  }

  const usedIds = new Set<string>()
  for (const expected of lock.structures) {
    const match =
      mol.structures.find((s) => !usedIds.has(s.id) && s.name === expected.name) ??
      (expected.pdbId
        ? mol.structures.find(
            (s) => !usedIds.has(s.id) && s.meta.pdbId?.toUpperCase() === expected.pdbId?.toUpperCase(),
          )
        : undefined) ??
      (lock.structures.length === 1 && mol.structures.length === 1 && !usedIds.has(mol.structures[0].id)
        ? mol.structures[0]
        : undefined)

    if (!match) {
      checks.push({
        kind: 'structure',
        name: expected.name,
        status: 'missing',
        expectedSha256: expected.sha256,
        actualSha256: null,
        detail: `Structure "${expected.name}" is not loaded in workspace`,
      })
      continue
    }

    usedIds.add(match.id)
    const actual = loadedHashes.get(match.id) ?? ''
    if (actual === expected.sha256) {
      checks.push({
        kind: 'structure',
        name: expected.name,
        status: 'exact',
        expectedSha256: expected.sha256,
        actualSha256: actual,
        detail: `Exact SHA-256 match (${shortHash(actual)})`,
      })
    } else {
      checks.push({
        kind: 'structure',
        name: expected.name,
        status: 'drifted',
        expectedSha256: expected.sha256,
        actualSha256: actual,
        detail: `Data drift on "${match.name}": expected ${shortHash(expected.sha256)}, got ${shortHash(actual)}`,
      })
    }
  }

  if (lock.densityMap) {
    if (!mapInfo) {
      checks.push({
        kind: 'map',
        name: lock.densityMap.name,
        status: 'missing',
        expectedSha256: lock.densityMap.sha256,
        actualSha256: null,
        detail: `Density map "${lock.densityMap.name}" is not loaded`,
      })
    } else {
      const snap = eng?.getMapLayerSnapshot?.()
      const header = `${mapInfo.name}|${mapInfo.dims.join('x')}|${mapInfo.mean.toFixed(6)}|${mapInfo.rms.toFixed(6)}`
      const actual = snap && snap.grid.length > 0
        ? (await hashDensityGrid(snap.grid, header)).sha256
        : await computeSha256Hex(header)
      if (actual === lock.densityMap.sha256) {
        checks.push({
          kind: 'map',
          name: lock.densityMap.name,
          status: 'exact',
          expectedSha256: lock.densityMap.sha256,
          actualSha256: actual,
          detail: `Exact map SHA-256 match (${shortHash(actual)})`,
        })
      } else {
        checks.push({
          kind: 'map',
          name: lock.densityMap.name,
          status: 'drifted',
          expectedSha256: lock.densityMap.sha256,
          actualSha256: actual,
          detail: `Density map drift ("${mapInfo.name}"): expected ${shortHash(lock.densityMap.sha256)}, got ${shortHash(actual)}`,
        })
      }
    }
  }

  const exactCount = checks.filter((c) => c.status === 'exact').length
  const driftedCount = checks.filter((c) => c.status === 'drifted').length
  const missingCount = checks.filter((c) => c.status === 'missing').length
  const status: ReproLockVerifyReport['status'] =
    driftedCount > 0 ? 'drift-warning' : missingCount > 0 ? 'missing-assets' : 'verified'

  return {
    status,
    checkedAt: new Date().toISOString(),
    exactCount,
    driftedCount,
    missingCount,
    checks,
  }
}

/** 按 .mvlock.json 确定性还原工作台渲染设置、表示法、相机、密度图外观与组图配方（先校验 SHA-256 指纹） */
export async function applyReproLock(
  lock: MolVisionLockV1,
  opts?: { rerenderFigure?: boolean },
): Promise<ReproLockApplyResult> {
  const verify = await verifyReproLock(lock)
  const mol = useMolStore.getState()

  // 1. 还原全局视觉设置
  mol.updateSettings({ ...lock.rendering })

  // 2. 还原匹配结构的表示法、可见性与链隔离
  let restoredStructures = 0
  const matchedEntries = new Map<string, ReproLockStructureEntry>()
  const usedIds = new Set<string>()
  for (const sLock of lock.structures) {
    const match =
      mol.structures.find((s) => !usedIds.has(s.id) && s.name === sLock.name) ??
      (sLock.pdbId
        ? mol.structures.find(
            (s) => !usedIds.has(s.id) && s.meta.pdbId?.toUpperCase() === sLock.pdbId?.toUpperCase(),
          )
        : undefined) ??
      (lock.structures.length === 1 && mol.structures.length === 1 && !usedIds.has(mol.structures[0].id)
        ? mol.structures[0]
        : undefined)
    if (match) {
      usedIds.add(match.id)
      matchedEntries.set(match.id, sLock)
      restoredStructures++
    }
  }

  if (matchedEntries.size > 0) {
    useMolStore.setState((st) => ({
      structures: st.structures.map((entry) => {
        const sLock = matchedEntries.get(entry.id)
        if (!sLock) return entry
        return {
          ...entry,
          visible: sLock.visible,
          hiddenChains: sLock.hiddenChains && sLock.hiddenChains.length > 0 ? [...sLock.hiddenChains] : undefined,
          reps: sLock.reps.length > 0
            ? sLock.reps.map((r) => ({
                ...r,
                ...(r.excludeSelections ? { excludeSelections: [...r.excludeSelections] } : {}),
              }))
            : entry.reps,
          rev: entry.rev + 1,
          repsRev: entry.repsRev + 1,
          colorRev: entry.colorRev + 1,
        }
      }),
      visualRev: st.visualRev + 1,
    }))
    if (lock.activeStructureName) {
      const targetActive = useMolStore.getState().structures.find((s) => s.name === lock.activeStructureName)
      if (targetActive) useMolStore.getState().setActive(targetActive.id)
    }
  }

  // 3. 还原密度图等值面与外观参数
  let mapRestored = false
  if (lock.densityMap && engineRef.current?.getMapInfo?.()) {
    setMapLook({
      iso: lock.densityMap.iso,
      isoNeg: lock.densityMap.isoNeg,
      mode: lock.densityMap.mode,
      color: lock.densityMap.color,
      negColor: lock.densityMap.negColor,
      opacity: lock.densityMap.opacity,
      visible: lock.densityMap.visible,
      dualContour: lock.densityMap.dualContour,
      outerIso: lock.densityMap.outerIso,
      outerColor: lock.densityMap.outerColor,
      outerOpacity: lock.densityMap.outerOpacity,
    })
    mapRestored = true
  }

  // 4. 还原相机位姿与投影（同步切换 ortho）
  if (lock.camera && engineRef.current) {
    engineRef.current.setCameraState(lock.camera)
  }

  // 5. 还原 Figure Composer 槽位配方并按需批量重拍
  const figRes = useFigureGridStore
    .getState()
    .applyRecipeBundle(lock.figure, { autoRerender: opts?.rerenderFigure !== false })

  return {
    ok: true,
    verify,
    restoredStructures,
    mapRestored,
    figureSlotsUpdated: figRes.updated,
  }
}

// ---------- 期刊规范《渲染与等值面 Methods 参数表》自动生成 ----------

interface MethodsRow {
  section: string
  parameter: string
  value: string
}

function collectMethodsRows(lock: MolVisionLockV1): MethodsRow[] {
  const rows: MethodsRow[] = []
  const r = lock.rendering

  // 1. Software & Provenance
  rows.push({
    section: 'Software & Lock',
    parameter: 'Visualization Engine',
    value: `MolVision v${lock.molvisionVersion} (WebGL2, deterministic lock ${REPRO_LOCK_SCHEMA})`,
  })
  rows.push({
    section: 'Software & Lock',
    parameter: 'Reproducibility Lock SHA-256',
    value: `${shortHash(lock.lockDigestSha256, 16)} (${lock.createdAt.slice(0, 19)}Z)`,
  })

  // 2. Atomic Models
  if (lock.structures.length === 0) {
    rows.push({ section: 'Atomic Models', parameter: 'Loaded Structures', value: 'None' })
  } else {
    lock.structures.forEach((s, idx) => {
      const idTag = s.pdbId ? `PDB: ${s.pdbId}` : s.format.toUpperCase()
      const resTag = s.resolution !== null ? `${s.resolution.toFixed(2)} Å` : 'N/A'
      const repDesc = s.reps
        .filter((rep) => rep.visible)
        .map((rep) => `${rep.type}(${rep.selection}, ${rep.colorScheme})`)
        .join('; ') || 'Hidden'
      rows.push({
        section: 'Atomic Models',
        parameter: `Model #${idx + 1}: ${s.name}`,
        value: `${idTag} · ${s.method || 'Model'} (${resTag}) · ${s.chains.length} chain(s) [${s.chains.join(',') || '-'}] · ${s.atomCount.toLocaleString()} atoms / ${s.residueCount.toLocaleString()} res · SHA-256 ${shortHash(s.sha256)}`,
      })
      rows.push({
        section: 'Atomic Models',
        parameter: `Model #${idx + 1} Representations`,
        value: `${repDesc}${s.hiddenChains && s.hiddenChains.length > 0 ? ` · hiddenChainIdx=[${s.hiddenChains.join(',')}]` : ''}`,
      })
    })
  }

  // 3. Density Map & Isosurface
  if (lock.densityMap) {
    const m = lock.densityMap
    const absLevel = m.mean + m.iso * m.rms
    const srcTag = m.emdbId
      ? `EMDB ${m.emdbId}${m.emdbResolution ? ` (${m.emdbResolution.toFixed(2)} Å)` : ''}`
      : m.pdbId
        ? `RCSB SF ${m.pdbId} (${m.kind ?? '2fofc'})`
        : 'Local CCP4/MRC'
    rows.push({
      section: 'Density Map & Isosurface',
      parameter: 'Map Source & Grid',
      value: `${m.name} (${srcTag}) · dims ${m.dims.join('×')} · voxel ${m.voxel.map((v) => v.toFixed(2)).join('×')} Å · SHA-256 ${shortHash(m.sha256)} (${m.hashMode})`,
    })
    rows.push({
      section: 'Density Map & Isosurface',
      parameter: 'Contour Level (Isosurface)',
      value: m.difference
        ? `+${m.iso.toFixed(2)} σ / -${m.isoNeg.toFixed(2)} σ (Fo-Fc difference, mode=${m.mode}, opacity=${m.opacity.toFixed(2)})`
        : `${m.iso.toFixed(2)} σ (abs ${absLevel.toFixed(4)}, mean=${m.mean.toFixed(4)}, rms=${m.rms.toFixed(4)}, mode=${m.mode}, opacity=${m.opacity.toFixed(2)})${m.dualContour ? ` · dual outer ${m.outerIso.toFixed(2)} σ (opacity ${m.outerOpacity.toFixed(2)})` : ''}`,
    })
    const extras: string[] = []
    if (m.zone) extras.push(`Zone carve ${m.zone.radius.toFixed(1)} Å (${m.zone.label})`)
    if (m.colorZone) extras.push(`Color zone ${m.colorZone.mode} ${m.colorZone.radius.toFixed(1)} Å`)
    if (m.localRes) extras.push(`LocalRes ${m.localRes.minA.toFixed(1)}–${m.localRes.maxA.toFixed(1)} Å (${m.localRes.palette})`)
    if (m.filterMode !== 'raw') extras.push(`Filter=${m.filterMode}`)
    if (extras.length > 0) {
      rows.push({
        section: 'Density Map & Isosurface',
        parameter: 'Map Carving & Filtering',
        value: extras.join(' · '),
      })
    }
  }

  // 4. Camera, Clipping & Lighting
  if (lock.camera) {
    const c = lock.camera
    rows.push({
      section: 'Camera & Lighting',
      parameter: 'Projection & Camera Pose',
      value: `${c.ortho ? 'Orthographic' : `Perspective (FOV ${c.fov.toFixed(1)}°)`} · pos=[${c.pos.map((v) => v.toFixed(2)).join(', ')}] · target=[${c.target.map((v) => v.toFixed(2)).join(', ')}] · up=[${c.up.map((v) => v.toFixed(3)).join(', ')}]`,
    })
  }
  rows.push({
    section: 'Camera & Lighting',
    parameter: 'Lighting & Shading',
    value: `Background ${r.background} · Ambient ${r.lightAmbient.toFixed(2)} / Key ${r.lightKey.toFixed(2)} / Fill ${r.lightFill.toFixed(2)} · Specular ${r.specular ? 'On' : 'Off'} · GTAO/SSAO ${r.ssao ? `On (r=${r.ssaoRadius} Å, i=${r.ssaoIntensity})` : 'Off'} · Outline ${r.outline ? `On (strength=${r.outlineStrength}, width=${r.outlineThickness}px)` : 'Off'}`,
  })
  rows.push({
    section: 'Camera & Lighting',
    parameter: 'Clipping Slab & Overlays',
    value: `Slab ${r.slab ? `On (${r.slabThickness.toFixed(1)} Å, offset=${r.slabOffset.toFixed(1)} Å, axis=${r.slabAxis}, cap=${r.slabCap ? 'On' : 'Off'})` : 'Off'} · H-bonds ${r.showHBonds ? `≤${r.hbondMaxDist.toFixed(1)} Å` : 'Off'} · H hidden=${r.hideHydrogens ? 'Yes' : 'No'} · Water hidden=${r.hideWater ? 'Yes' : 'No'}`,
  })

  // 5. Multi-Panel Figure Layout
  const figSpec = FIGURE_GRID_LAYOUTS[lock.figure.layout]
  const filledSlots = lock.figure.slots.slice(0, figSpec.slotCount).filter((sl) => sl.kind !== 'empty')
  if (filledSlots.length > 0) {
    rows.push({
      section: 'Multi-Panel Figure',
      parameter: `Layout (${figSpec.labelEn})`,
      value: `${filledSlots.length}/${figSpec.slotCount} panels · Theme=${lock.figure.theme} · Panels: ${filledSlots
        .map((sl) => `${sl.id}:${sl.title || sl.kind}${sl.recipe?.map ? ` (${sl.recipe.map.iso.toFixed(2)}σ)` : ''}`)
        .join('; ')}`,
    })
  }

  return rows
}

/** 生成符合期刊规范的《渲染与等值面 Methods 参数表》（Markdown / LaTeX booktabs / HTML） */
export function buildMethodsParameterTable(
  lock: MolVisionLockV1,
  format: MethodsTableFormat,
): { content: string; fileName: string; mime: string; rowCount: number } {
  const rows = collectMethodsRows(lock)
  const date = lock.createdAt.slice(0, 10)

  if (format === 'markdown') {
    const lines = [
      `### Structural Visualization & Isosurface Methods Parameters`,
      ``,
      `| Category | Parameter | Value |`,
      `| --- | --- | --- |`,
      ...rows.map(
        (r) =>
          `| ${escapeMarkdownCell(r.section)} | ${escapeMarkdownCell(r.parameter)} | ${escapeMarkdownCell(r.value)} |`,
      ),
      ``,
      `_Reproducibility lock: \`${REPRO_LOCK_SCHEMA}\` · digest \`${shortHash(lock.lockDigestSha256, 16)}\`_`,
    ]
    return {
      content: lines.join('\n'),
      fileName: `molvision-methods-${date}.md`,
      mime: 'text/markdown;charset=utf-8',
      rowCount: rows.length,
    }
  }

  if (format === 'latex') {
    const lines = [
      `% Generated by MolVision v${escapeLatex(lock.molvisionVersion)} (${escapeLatex(REPRO_LOCK_SCHEMA)})`,
      `% Requires \\usepackage{booktabs}`,
      `\\begin{table}[htbp]`,
      `  \\centering`,
      `  \\caption{${escapeLatex(lock.title || 'Molecular Visualization and Isosurface Rendering Parameters')}}`,
      `  \\label{tab:molvision-rendering-params}`,
      `  \\begin{tabular}{lll}`,
      `    \\toprule`,
      `    Category & Parameter & Value \\\\`,
      `    \\midrule`,
      ...rows.map(
        (r) => `    ${escapeLatex(r.section)} & ${escapeLatex(r.parameter)} & ${escapeLatex(r.value)} \\\\`,
      ),
      `    \\bottomrule`,
      `  \\end{tabular}`,
      `\\end{table}`,
    ]
    return {
      content: lines.join('\n'),
      fileName: `molvision-methods-${date}.tex`,
      mime: 'application/x-tex;charset=utf-8',
      rowCount: rows.length,
    }
  }

  // format === 'html'
  const trHtml = rows
    .map(
      (r) =>
        `      <tr><td>${escapeHtml(r.section)}</td><td>${escapeHtml(r.parameter)}</td><td>${escapeHtml(r.value)}</td></tr>`,
    )
    .join('\n')
  const html = [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `  <meta charset="utf-8" />`,
    `  <title>${escapeHtml(lock.title)} — Methods Rendering Parameters</title>`,
    `  <style>`,
    `    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; margin: 24px; }`,
    `    h1 { font-size: 16px; margin-bottom: 6px; }`,
    `    p.meta { font-size: 12px; color: #475569; margin-top: 0; }`,
    `    table { border-collapse: collapse; width: 100%; font-size: 12px; }`,
    `    th, td { border-top: 1px solid #cbd5e1; border-bottom: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; vertical-align: top; }`,
    `    th { background: #f8fafc; font-weight: 600; border-top: 2px solid #0f172a; border-bottom: 1.5px solid #0f172a; }`,
    `    tr:last-child td { border-bottom: 2px solid #0f172a; }`,
    `  </style>`,
    `</head>`,
    `<body>`,
    `  <h1>${escapeHtml(lock.title)} — Methods Rendering &amp; Isosurface Parameters</h1>`,
    `  <p class="meta">Schema: ${escapeHtml(REPRO_LOCK_SCHEMA)} &middot; Lock SHA-256: <code>${escapeHtml(shortHash(lock.lockDigestSha256, 16))}</code></p>`,
    `  <table>`,
    `    <thead><tr><th>Category</th><th>Parameter</th><th>Value</th></tr></thead>`,
    `    <tbody>`,
    trHtml,
    `    </tbody>`,
    `  </table>`,
    `</body>`,
    `</html>`,
  ].join('\n')
  return {
    content: html,
    fileName: `molvision-methods-${date}.html`,
    mime: 'text/html;charset=utf-8',
    rowCount: rows.length,
  }
}

// ---------- Zustand Store ----------

interface ReproLockState {
  lastLock: MolVisionLockV1 | null
  lastVerify: ReproLockVerifyReport | null
  methodsFormat: MethodsTableFormat
  busy: boolean
  setMethodsFormat: (fmt: MethodsTableFormat) => void
  captureLock: (opts?: { title?: string }) => Promise<MolVisionLockV1>
  verifyCurrentLock: (lock?: MolVisionLockV1) => Promise<ReproLockVerifyReport | null>
  importAndApplyLock: (
    raw: unknown,
    opts?: { rerenderFigure?: boolean },
  ) => Promise<{ ok: true; lock: MolVisionLockV1; result: ReproLockApplyResult } | { ok: false; error: string }>
  clear: () => void
}

export const useReproLockStore = create<ReproLockState>()((set, get) => ({
  lastLock: null,
  lastVerify: null,
  methodsFormat: 'markdown',
  busy: false,

  setMethodsFormat: (methodsFormat) => set({ methodsFormat }),

  captureLock: async (opts) => {
    set({ busy: true })
    try {
      const lock = await buildReproLock(opts)
      const verify = await verifyReproLock(lock)
      set({ lastLock: lock, lastVerify: verify, busy: false })
      return lock
    } catch (e) {
      set({ busy: false })
      throw e
    }
  },

  verifyCurrentLock: async (lock) => {
    const target = lock ?? get().lastLock
    if (!target) return null
    set({ busy: true })
    try {
      const verify = await verifyReproLock(target)
      set({ lastVerify: verify, busy: false })
      return verify
    } catch (e) {
      set({ busy: false })
      throw e
    }
  },

  importAndApplyLock: async (raw, opts) => {
    const parsed = parseReproLock(raw)
    if (!parsed.ok) return parsed
    set({ busy: true })
    try {
      const result = await applyReproLock(parsed.lock, opts)
      set({ lastLock: parsed.lock, lastVerify: result.verify, busy: false })
      return { ok: true, lock: parsed.lock, result }
    } catch (e) {
      set({ busy: false })
      return { ok: false, error: e instanceof Error ? e.message : 'Failed to apply reproducibility lock' }
    }
  },

  clear: () => set({ lastLock: null, lastVerify: null, busy: false }),
}))

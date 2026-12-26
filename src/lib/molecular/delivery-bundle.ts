// MolVision v6.3-B / v7.4 一键只读 3D 审阅交付包（V1 .molvision-delivery.json 与 V2 ≤15MB 离线 3D 审阅包 .molvision-delivery.gz）与专家签收回执引擎（零外部依赖）
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { textRegistry } from './text-registry'
import { parseStructure } from './parser'
import { orthoMatrix, type CrystalCell } from './symmetry'
import type { DensityMapDef } from './engine-map-layer'
import { useAnnotationStore, type ReviewAnnotation } from './annotations'
import { useAutoQcStore, type AutoQcReceiptV1 } from './auto-qc'
import { useRevisionDiffStore, type RevisionDiffReport } from './revision-diff'

export type SignOffDecision = 'approved' | 'changes-requested'

/** V2 离线审阅包硬预算上限：15 MB（Gzip 压缩后字节数） */
export const DELIVERY_V2_MAX_BYTES = 15 * 1024 * 1024
/** V2 密度图 ROI 裁剪默认外扩半径（Å） */
export const DELIVERY_V2_DEFAULT_ROI_RADIUS = 12
/** V2 密度图体素安全上限（超出时自动降采样步长以严守 15 MB 预算） */
export const DELIVERY_V2_MAX_VOXELS = 4_000_000
/** V2 Uint8 量化默认 σ 裁剪区间（[-3σ, +12σ]：单步长约 0.059σ ≤ 0.1σ 视觉无损） */
export const DELIVERY_V2_DEFAULT_SIGMA_RANGE: [number, number] = [-3, 12]

export interface DeliverySignOffReceiptV1 {
  format: 'molvision-signoff'
  version: 1
  signedAt: string
  reviewer: string
  decision: SignOffDecision
  comment: string
  projectTitle: string
  autoQcVerdict: 'pass' | 'warn' | 'fail' | null
  diffSummary: {
    baseName: string
    headName: string
    globalCaRmsd: number
    regressedCount: number
    fixedCount: number
    movedCount: number
    approvedHunks: number
    totalHunks: number
  } | null
  pinStats: {
    total: number
    open: number
    resolved: number
    draftsRemaining: number
  }
}

export interface MolVisionDeliveryV1 {
  format: 'molvision-delivery'
  version: 1
  createdAt: string
  title: string
  readOnly: boolean
  structures: Array<{
    id: string
    name: string
    atoms: number
    residues: number
    chains: number
  }>
  autoQc: AutoQcReceiptV1 | null
  revisionDiff: RevisionDiffReport | null
  approvedHunkIds: string[]
  annotations: ReviewAnnotation[]
  signOff: DeliverySignOffReceiptV1 | null
}

/** 密度图快照输入（兼容 MolEngine.getMapLayerSnapshot() 与 DensityMapDef） */
export interface DensityMapSnapshot {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number
  rms: number
  min: number
  max: number
  iso: number
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  difference: boolean
  color: string
  negColor: string
  opacity: number
  visible: boolean
}

export interface EmbeddedStructureV2 {
  id: string
  name: string
  format: 'pdb' | 'cif'
  text: string
  atoms: number
  residues: number
  chains: number
}

export interface PackedDensityMapV2 {
  name: string
  origDims: [number, number, number]
  dims: [number, number, number]
  stride: number
  roiRadiusA: number | null
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number
  rms: number
  min: number
  max: number
  qMin: number
  qMax: number
  quantStepSigma: number
  iso: number
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  difference: boolean
  color: string
  negColor: string
  opacity: number
  visible: boolean
  /** Base64 编码的 Uint8Array 量化体素（长度 = dims[0]*dims[1]*dims[2]） */
  voxelsBase64: string
}

export interface MolVisionDeliveryV2 {
  format: 'molvision-delivery'
  version: 2
  createdAt: string
  title: string
  readOnly: boolean
  /** 离线嵌入的原子坐标源文本（PDB / mmCIF） */
  embeddedStructures: EmbeddedStructureV2[]
  /** ROI 子体积裁剪 + Uint8 量化后的离线密度图（可选） */
  densityMap: PackedDensityMapV2 | null
  structures: MolVisionDeliveryV1['structures']
  autoQc: AutoQcReceiptV1 | null
  revisionDiff: RevisionDiffReport | null
  approvedHunkIds: string[]
  annotations: ReviewAnnotation[]
  signOff: DeliverySignOffReceiptV1 | null
  manifest: {
    maxBudgetBytes: number
    hasOfflineStructures: boolean
    hasOfflineMap: boolean
    roiCropped: boolean
    mapQuantStepSigma: number | null
    mapVoxelCount: number
    encrypted?: boolean
    watermarkLabel?: string
  }
}

export interface OfflineWatermarkInfo {
  title: string
  createdAt: string
  encrypted: boolean
  structureCount: number
  hasOfflineMap: boolean
  roiCropped: boolean
  label?: string
}

export interface PackDeliveryV2Options {
  title?: string
  readOnly?: boolean
  maxBudgetBytes?: number
  roiRadiusA?: number
  roiCenters?: Float32Array | Array<[number, number, number]>
  sigmaRange?: [number, number]
  maxVoxels?: number
  /** 可选 AES-GCM-256 加密口令（使用原生 Web Crypto PBKDF2-SHA256 派生密钥；留空不加密） */
  passphrase?: string
  /** 可选自定义离线只读水印标签（如课题组/项目代号/保密级别） */
  watermarkLabel?: string
  /** 测试或离线调用时可显式注入，缺省从当前工作台 textRegistry / engineRef 采集 */
  embeddedStructures?: EmbeddedStructureV2[]
  densityMap?: DensityMapSnapshot | null
  includeMap?: boolean
}

export interface PackDeliveryV2Stats {
  rawBytes: number
  compressedBytes: number
  compressionRatio: number
  withinBudget: boolean
  budgetBytes: number
  encrypted: boolean
}

/** V2 AES-GCM 加密封装魔数 "MV2E" + 版本 1 + 4B 迭代次数 + 16B Salt + 12B IV（共 37 字节头） */
export const DELIVERY_V2_ENC_MAGIC = new Uint8Array([0x4d, 0x56, 0x32, 0x45])
export const DELIVERY_V2_PBKDF2_ITERATIONS = 210_000
const ENC_HEADER_BYTES = 4 + 1 + 4 + 16 + 12

/** 检测二进制载荷是否为 MV2E AES-GCM 加密封装 */
export function isEncryptedDeliveryV2(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= ENC_HEADER_BYTES + 16 &&
    bytes[0] === DELIVERY_V2_ENC_MAGIC[0] &&
    bytes[1] === DELIVERY_V2_ENC_MAGIC[1] &&
    bytes[2] === DELIVERY_V2_ENC_MAGIC[2] &&
    bytes[3] === DELIVERY_V2_ENC_MAGIC[3] &&
    bytes[4] === 1
  )
}

async function deriveAesGcmKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto API (crypto.subtle) is not available in this runtime')
  const keyMaterial = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** 使用原生 Web Crypto PBKDF2-SHA256 + AES-GCM-256 加密 Gzip 字节流（零外部依赖） */
export async function encryptDeliveryPayload(
  plainBytes: Uint8Array,
  passphrase: string,
  iterations = DELIVERY_V2_PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto API (crypto.subtle) is not available in this runtime')
  const cleanPass = passphrase.trim()
  if (!cleanPass) throw new Error('Passphrase must not be empty')
  const safeIter = Math.max(10_000, Math.min(1_000_000, Math.round(iterations)))
  const salt = new Uint8Array(16)
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(salt)
  globalThis.crypto.getRandomValues(iv)
  const key = await deriveAesGcmKey(cleanPass, salt, safeIter)
  const plainCopy = new Uint8Array(plainBytes.byteLength)
  plainCopy.set(plainBytes)
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plainCopy)
  const cipher = new Uint8Array(cipherBuf)

  const out = new Uint8Array(ENC_HEADER_BYTES + cipher.byteLength)
  out.set(DELIVERY_V2_ENC_MAGIC, 0)
  out[4] = 1
  new DataView(out.buffer).setUint32(5, safeIter, false)
  out.set(salt, 9)
  out.set(iv, 25)
  out.set(cipher, ENC_HEADER_BYTES)
  return out
}

/** 解密 MV2E AES-GCM-256 载荷；口令错误或密文被篡改时抛出认证错误 */
export async function decryptDeliveryPayload(encrypted: Uint8Array, passphrase: string): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('Web Crypto API (crypto.subtle) is not available in this runtime')
  if (!isEncryptedDeliveryV2(encrypted)) throw new Error('Invalid MV2E encrypted delivery header')
  const cleanPass = passphrase.trim()
  if (!cleanPass) throw new Error('Passphrase required')
  const view = new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength)
  const rawIter = view.getUint32(5, false)
  const safeIter = Math.max(10_000, Math.min(1_000_000, rawIter))
  const salt = new Uint8Array(16)
  salt.set(encrypted.subarray(9, 25))
  const iv = new Uint8Array(12)
  iv.set(encrypted.subarray(25, ENC_HEADER_BYTES))
  const cipher = new Uint8Array(encrypted.byteLength - ENC_HEADER_BYTES)
  cipher.set(encrypted.subarray(ENC_HEADER_BYTES))

  const key = await deriveAesGcmKey(cleanPass, salt, safeIter)
  const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher)
  return new Uint8Array(plainBuf)
}

// ---------- Base64 与原生 Gzip 工具（零外部依赖） ----------

export function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function base64ToUint8(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
}

const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024

async function readAllStreamChunks(stream: ReadableStream<Uint8Array>, maxBytes = MAX_DECOMPRESSED_BYTES): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw new Error(`Decompressed payload exceeds safety ceiling (${Math.round(maxBytes / 1048576)} MB)`)
      }
      chunks.push(value)
    }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return merged
}

/** 原生 Web Streams Gzip 压缩（零 npm 依赖，兼容现代浏览器、Bun 与 Node 18+） */
export async function gzipCompress(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream is not available in this runtime')
  }
  const cs = new CompressionStream('gzip')
  const writer = cs.writable.getWriter()
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  const writePromise = writer.write(copy).then(() => writer.close())
  const [compressed] = await Promise.all([readAllStreamChunks(cs.readable), writePromise])
  return compressed
}

/** 原生 Web Streams Gzip 解压 */
export async function gzipDecompress(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime')
  }
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  const writePromise = writer.write(copy).then(() => writer.close())
  const [decompressed] = await Promise.all([readAllStreamChunks(ds.readable), writePromise])
  return decompressed
}

// ---------- ROI 子体积裁剪与 Uint8 量化 ----------

/**
 * 将三维电子密度体按 ROI 锚点世界坐标（Å）外扩 radius Å 裁剪，
 * 并在 [mean + sigmaMin*rms, mean + sigmaMax*rms] 区间执行线性 Uint8 量化。
 * 若裁剪后体素数仍超过 maxVoxels，自动执行整数步长降采样。
 */
export function cropAndQuantizeDensityMap(
  map: DensityMapSnapshot,
  opts?: {
    roiCenters?: Float32Array | Array<[number, number, number]>
    roiRadiusA?: number
    sigmaRange?: [number, number]
    maxVoxels?: number
  },
): PackedDensityMapV2 {
  const [nx, ny, nz] = map.dims
  const roiRadiusA = opts?.roiRadiusA ?? DELIVERY_V2_DEFAULT_ROI_RADIUS
  const sigmaRange = opts?.sigmaRange ?? DELIVERY_V2_DEFAULT_SIGMA_RANGE
  const maxVoxels = opts?.maxVoxels ?? DELIVERY_V2_MAX_VOXELS

  let x0 = 0, x1 = nx - 1
  let y0 = 0, y1 = ny - 1
  let z0 = 0, z1 = nz - 1
  let usedRoiRadius: number | null = null

  // 若提供 ROI 中心点，将外扩后的世界空间包围盒 8 顶点映射到分数网格索引
  const centers = opts?.roiCenters
  const centerCount = centers
    ? centers instanceof Float32Array
      ? Math.floor(centers.length / 3)
      : centers.length
    : 0

  if (centerCount > 0 && centers) {
    let wMinX = Infinity, wMinY = Infinity, wMinZ = Infinity
    let wMaxX = -Infinity, wMaxY = -Infinity, wMaxZ = -Infinity
    if (centers instanceof Float32Array) {
      for (let i = 0; i < centerCount; i++) {
        const x = centers[i * 3], y = centers[i * 3 + 1], z = centers[i * 3 + 2]
        if (x < wMinX) wMinX = x; if (x > wMaxX) wMaxX = x
        if (y < wMinY) wMinY = y; if (y > wMaxY) wMaxY = y
        if (z < wMinZ) wMinZ = z; if (z > wMaxZ) wMaxZ = z
      }
    } else {
      for (const [x, y, z] of centers) {
        if (x < wMinX) wMinX = x; if (x > wMaxX) wMaxX = x
        if (y < wMinY) wMinY = y; if (y > wMaxY) wMaxY = y
        if (z < wMinZ) wMinZ = z; if (z > wMaxZ) wMaxZ = z
      }
    }
    wMinX -= roiRadiusA; wMinY -= roiRadiusA; wMinZ -= roiRadiusA
    wMaxX += roiRadiusA; wMaxY += roiRadiusA; wMaxZ += roiRadiusA

    const { oi } = orthoMatrix(map.cell)
    let fMinX = Infinity, fMinY = Infinity, fMinZ = Infinity
    let fMaxX = -Infinity, fMaxY = -Infinity, fMaxZ = -Infinity
    const xs = [wMinX, wMaxX], ys = [wMinY, wMaxY], zs = [wMinZ, wMaxZ]
    for (const cx of xs) {
      for (const cy of ys) {
        for (const cz of zs) {
          const fx = oi[0] * cx + oi[1] * cy + oi[2] * cz
          const fy = oi[3] * cx + oi[4] * cy + oi[5] * cz
          const fz = oi[6] * cx + oi[7] * cy + oi[8] * cz
          if (fx < fMinX) fMinX = fx; if (fx > fMaxX) fMaxX = fx
          if (fy < fMinY) fMinY = fy; if (fy > fMaxY) fMaxY = fy
          if (fz < fMinZ) fMinZ = fz; if (fz > fMaxZ) fMaxZ = fz
        }
      }
    }

    const gx0 = Math.floor((fMinX - map.fracOrigin[0]) / map.fracStep[0])
    const gx1 = Math.ceil((fMaxX - map.fracOrigin[0]) / map.fracStep[0])
    const gy0 = Math.floor((fMinY - map.fracOrigin[1]) / map.fracStep[1])
    const gy1 = Math.ceil((fMaxY - map.fracOrigin[1]) / map.fracStep[1])
    const gz0 = Math.floor((fMinZ - map.fracOrigin[2]) / map.fracStep[2])
    const gz1 = Math.ceil((fMaxZ - map.fracOrigin[2]) / map.fracStep[2])

    const cx0 = Math.max(0, Math.min(nx - 1, gx0))
    const cx1 = Math.max(0, Math.min(nx - 1, gx1))
    const cy0 = Math.max(0, Math.min(ny - 1, gy0))
    const cy1 = Math.max(0, Math.min(ny - 1, gy1))
    const cz0 = Math.max(0, Math.min(nz - 1, gz0))
    const cz1 = Math.max(0, Math.min(nz - 1, gz1))

    // 仅当 ROI 包围盒与体数据有效相交（至少 2×2×2 体素）时启用裁剪
    if (cx1 > cx0 && cy1 > cy0 && cz1 > cz0) {
      x0 = cx0; x1 = cx1
      y0 = cy0; y1 = cy1
      z0 = cz0; z1 = cz1
      usedRoiRadius = roiRadiusA
    }
  }

  const spanX = x1 - x0 + 1
  const spanY = y1 - y0 + 1
  const spanZ = z1 - z0 + 1
  const rawVoxels = spanX * spanY * spanZ
  const stride = rawVoxels > maxVoxels ? Math.max(2, Math.ceil(Math.cbrt(rawVoxels / maxVoxels))) : 1

  const outNx = Math.max(1, Math.ceil(spanX / stride))
  const outNy = Math.max(1, Math.ceil(spanY / stride))
  const outNz = Math.max(1, Math.ceil(spanZ / stride))

  let qMin = map.min
  let qMax = map.max
  if (map.rms > 1e-12) {
    const sMin = map.mean + sigmaRange[0] * map.rms
    const sMax = map.mean + sigmaRange[1] * map.rms
    qMin = Math.max(map.min, sMin)
    qMax = Math.min(map.max, sMax)
    if (qMax <= qMin + 1e-9) {
      qMin = map.min
      qMax = map.max
    }
  }
  const range = qMax - qMin
  const invRange = range > 1e-12 ? 255 / range : 0
  const quantStepSigma = map.rms > 1e-12 && range > 1e-12 ? range / (255 * map.rms) : 0

  const voxels = new Uint8Array(outNx * outNy * outNz)
  const src = map.grid
  let dstIdx = 0
  for (let oz = 0; oz < outNz; oz++) {
    const sz = Math.min(z1, z0 + oz * stride)
    const zBase = sz * ny * nx
    for (let oy = 0; oy < outNy; oy++) {
      const sy = Math.min(y1, y0 + oy * stride)
      const yBase = zBase + sy * nx
      for (let ox = 0; ox < outNx; ox++) {
        const sx = Math.min(x1, x0 + ox * stride)
        const val = src[yBase + sx]
        if (invRange === 0) {
          voxels[dstIdx++] = 0
        } else {
          const scaled = (val - qMin) * invRange
          voxels[dstIdx++] = scaled <= 0 ? 0 : scaled >= 255 ? 255 : Math.round(scaled)
        }
      }
    }
  }

  return {
    name: map.name,
    origDims: [nx, ny, nz],
    dims: [outNx, outNy, outNz],
    stride,
    roiRadiusA: usedRoiRadius,
    fracOrigin: [
      map.fracOrigin[0] + x0 * map.fracStep[0],
      map.fracOrigin[1] + y0 * map.fracStep[1],
      map.fracOrigin[2] + z0 * map.fracStep[2],
    ],
    fracStep: [
      map.fracStep[0] * stride,
      map.fracStep[1] * stride,
      map.fracStep[2] * stride,
    ],
    cell: { ...map.cell },
    mean: map.mean,
    rms: map.rms,
    min: map.min,
    max: map.max,
    qMin,
    qMax,
    quantStepSigma,
    iso: map.iso,
    isoNeg: map.isoNeg,
    mode: map.mode,
    difference: map.difference,
    color: map.color,
    negColor: map.negColor,
    opacity: map.opacity,
    visible: map.visible,
    voxelsBase64: uint8ToBase64(voxels),
  }
}

/** 将 V2 量化子体积无损反量化还原为可直接送入 engine.setDensityMap 的 DensityMapDef */
export function dequantizeDensityMap(packed: PackedDensityMapV2): DensityMapDef {
  const bytes = base64ToUint8(packed.voxelsBase64)
  const expected = packed.dims[0] * packed.dims[1] * packed.dims[2]
  if (bytes.length !== expected) {
    throw new Error(`Density map voxel length mismatch: expected ${expected}, got ${bytes.length}`)
  }
  const grid = new Float32Array(expected)
  const scale = (packed.qMax - packed.qMin) / 255
  const qMin = packed.qMin
  for (let i = 0; i < expected; i++) {
    grid[i] = qMin + bytes[i] * scale
  }
  return {
    name: packed.name,
    grid,
    dims: [...packed.dims] as [number, number, number],
    fracOrigin: [...packed.fracOrigin] as [number, number, number],
    fracStep: [...packed.fracStep] as [number, number, number],
    cell: { ...packed.cell },
    mean: packed.mean,
    rms: packed.rms,
    min: packed.min,
    max: packed.max,
    iso: packed.iso,
    isoNeg: packed.isoNeg,
    mode: packed.mode,
    difference: packed.difference,
    color: packed.color,
    negColor: packed.negColor,
    opacity: packed.opacity,
    visible: packed.visible,
  }
}

// ---------- V1 交付包（保持完全向后兼容） ----------

/** 打包当前工作台为单文件只读 3D 审阅交付包（V1 轻量元数据版） */
export function buildDeliveryBundle(opts?: { title?: string; readOnly?: boolean }): MolVisionDeliveryV1 {
  const st = useMolStore.getState()
  const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0] ?? null
  const autoQc = useAutoQcStore.getState().receipt
  const rd = useRevisionDiffStore.getState()
  const annotations = useAnnotationStore.getState().annotations
  const signOff = useDeliveryStore.getState().lastSignOff

  return {
    format: 'molvision-delivery',
    version: 1,
    createdAt: new Date().toISOString(),
    title: opts?.title || (active ? `MolVision Delivery — ${active.name}` : 'MolVision 3D Review Delivery'),
    readOnly: opts?.readOnly ?? true,
    structures: st.structures.map((s) => ({
      id: s.id,
      name: s.name,
      atoms: s.summary.atoms,
      residues: s.summary.residues,
      chains: s.summary.chains,
    })),
    autoQc,
    revisionDiff: rd.report,
    approvedHunkIds: [...rd.approvedIds],
    annotations: [...annotations],
    signOff,
  }
}

/** 严格解析并校验 V1 .molvision-delivery.json */
export function parseDeliveryBundle(
  jsonText: string,
): { ok: true; bundle: MolVisionDeliveryV1 } | { ok: false; error: string } {
  try {
    const raw = JSON.parse(jsonText) as Partial<MolVisionDeliveryV1>
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'Invalid JSON object' }
    }
    if (raw.format !== 'molvision-delivery' || raw.version !== 1) {
      return { ok: false, error: 'Unsupported delivery bundle format or version' }
    }
    if (!Array.isArray(raw.annotations)) {
      return { ok: false, error: 'Missing annotations array in delivery bundle' }
    }
    return {
      ok: true,
      bundle: {
        format: 'molvision-delivery',
        version: 1,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'MolVision 3D Review Delivery',
        readOnly: raw.readOnly !== false,
        structures: Array.isArray(raw.structures) ? raw.structures : [],
        autoQc: raw.autoQc ?? null,
        revisionDiff: raw.revisionDiff ?? null,
        approvedHunkIds: Array.isArray(raw.approvedHunkIds) ? raw.approvedHunkIds : [],
        annotations: raw.annotations,
        signOff: raw.signOff ?? null,
      },
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'JSON parse error' }
  }
}

// ---------- V2 离线 3D 审阅包（≤15 MB ROI 子体积 Uint8 量化 + 原生 Gzip） ----------

function collectAutoRoiCenters(annotations: readonly ReviewAnnotation[]): Array<[number, number, number]> {
  const pts: Array<[number, number, number]> = []
  for (const a of annotations) {
    if (Array.isArray(a.anchorPos) && a.anchorPos.length === 3) {
      pts.push([a.anchorPos[0], a.anchorPos[1], a.anchorPos[2]])
    }
  }
  if (pts.length > 0) return pts

  // 若无 3D 批注，退回当前选中原子的世界坐标
  const sel = useMolStore.getState().selection
  if (sel.structureId && sel.indices.length > 0) {
    const data = dataRegistry.get(sel.structureId)
    if (data) {
      const step = Math.max(1, Math.floor(sel.indices.length / 256))
      for (let i = 0; i < sel.indices.length; i += step) {
        const ai = sel.indices[i]
        pts.push([data.atoms.positions[ai * 3], data.atoms.positions[ai * 3 + 1], data.atoms.positions[ai * 3 + 2]])
      }
    }
  }
  return pts
}

/** 构造 MolVisionDeliveryV2 对象（含嵌入结构坐标与 ROI 量化密度子体积） */
export function buildDeliveryBundleV2(opts?: PackDeliveryV2Options): MolVisionDeliveryV2 {
  const base = buildDeliveryBundle({ title: opts?.title, readOnly: opts?.readOnly })
  const st = useMolStore.getState()

  const embeddedStructures: EmbeddedStructureV2[] = opts?.embeddedStructures
    ? opts.embeddedStructures
    : st.structures.flatMap((s) => {
        const text = textRegistry.get(s.id)
        if (!text) return []
        const format: 'pdb' | 'cif' = text.includes('data_') || text.includes('_atom_site.') ? 'cif' : 'pdb'
        return [
          {
            id: s.id,
            name: s.name,
            format,
            text,
            atoms: s.summary.atoms,
            residues: s.summary.residues,
            chains: s.summary.chains,
          },
        ]
      })

  const rawMap =
    opts?.includeMap === false
      ? null
      : opts?.densityMap !== undefined
        ? opts.densityMap
        : engineRef.current?.getMapLayerSnapshot() ?? null

  const roiCenters = opts?.roiCenters ?? collectAutoRoiCenters(base.annotations)
  const packedMap = rawMap
    ? cropAndQuantizeDensityMap(rawMap, {
        roiCenters,
        roiRadiusA: opts?.roiRadiusA ?? DELIVERY_V2_DEFAULT_ROI_RADIUS,
        sigmaRange: opts?.sigmaRange ?? DELIVERY_V2_DEFAULT_SIGMA_RANGE,
        maxVoxels: opts?.maxVoxels ?? DELIVERY_V2_MAX_VOXELS,
      })
    : null

  const roiCropped =
    packedMap !== null &&
    (packedMap.dims[0] < packedMap.origDims[0] ||
      packedMap.dims[1] < packedMap.origDims[1] ||
      packedMap.dims[2] < packedMap.origDims[2])

  return {
    format: 'molvision-delivery',
    version: 2,
    createdAt: base.createdAt,
    title: base.title,
    readOnly: base.readOnly,
    embeddedStructures,
    densityMap: packedMap,
    structures:
      base.structures.length > 0
        ? base.structures
        : embeddedStructures.map((s) => ({
            id: s.id,
            name: s.name,
            atoms: s.atoms,
            residues: s.residues,
            chains: s.chains,
          })),
    autoQc: base.autoQc,
    revisionDiff: base.revisionDiff,
    approvedHunkIds: base.approvedHunkIds,
    annotations: base.annotations,
    signOff: base.signOff,
    manifest: {
      maxBudgetBytes: opts?.maxBudgetBytes ?? DELIVERY_V2_MAX_BYTES,
      hasOfflineStructures: embeddedStructures.length > 0,
      hasOfflineMap: packedMap !== null,
      roiCropped,
      mapQuantStepSigma: packedMap ? packedMap.quantStepSigma : null,
      mapVoxelCount: packedMap ? packedMap.dims[0] * packedMap.dims[1] * packedMap.dims[2] : 0,
      encrypted: Boolean(opts?.passphrase?.trim()),
      watermarkLabel: opts?.watermarkLabel?.trim() || undefined,
    },
  }
}

/**
 * 将当前工作台或显式输入打包为原生 Gzip 压缩（及可选 AES-GCM-256 加密）的 .molvision-delivery.gz 离线审阅包，
 * 并强制校验 15 MB 预算上限；超预算且含密度图时自动降采样重试一次。
 */
export async function packOfflineDeliveryV2(
  opts?: PackDeliveryV2Options,
): Promise<
  | { ok: true; bytes: Uint8Array; bundle: MolVisionDeliveryV2; stats: PackDeliveryV2Stats }
  | { ok: false; error: string; stats: PackDeliveryV2Stats }
> {
  const budgetBytes = opts?.maxBudgetBytes ?? DELIVERY_V2_MAX_BYTES
  const passphrase = opts?.passphrase?.trim() ?? ''
  const encrypted = passphrase.length > 0
  const encoder = new TextEncoder()

  let bundle = buildDeliveryBundleV2(opts)
  let rawBytes = encoder.encode(JSON.stringify(bundle))
  let compressed = await gzipCompress(rawBytes)
  let payload = encrypted ? await encryptDeliveryPayload(compressed, passphrase) : compressed

  // 若超预算且包含密度图，自动收紧 maxVoxels 降采样重试一次以尽量落入 15 MB 内
  if (payload.byteLength > budgetBytes && bundle.densityMap) {
    const curVoxels = bundle.manifest.mapVoxelCount
    const tighterMax = Math.max(8_000, Math.floor(curVoxels / 4))
    bundle = buildDeliveryBundleV2({ ...opts, maxVoxels: tighterMax })
    rawBytes = encoder.encode(JSON.stringify(bundle))
    compressed = await gzipCompress(rawBytes)
    payload = encrypted ? await encryptDeliveryPayload(compressed, passphrase) : compressed
  }

  const stats: PackDeliveryV2Stats = {
    rawBytes: rawBytes.byteLength,
    compressedBytes: payload.byteLength,
    compressionRatio: rawBytes.byteLength > 0 ? payload.byteLength / rawBytes.byteLength : 1,
    withinBudget: payload.byteLength <= budgetBytes,
    budgetBytes,
    encrypted,
  }

  if (!stats.withinBudget) {
    return {
      ok: false,
      error: `Offline delivery bundle exceeds budget (${(stats.compressedBytes / (1024 * 1024)).toFixed(2)} MB > ${(budgetBytes / (1024 * 1024)).toFixed(2)} MB)`,
      stats,
    }
  }

  return { ok: true, bytes: payload, bundle, stats }
}

/** 解包并严格校验 .molvision-delivery.gz（自动支持 MV2E AES-GCM 加密、Gzip 二进制、UTF-8 字节或纯 JSON 字符串） */
export async function unpackOfflineDeliveryV2(
  input: Uint8Array | ArrayBuffer | string,
  opts?: { passphrase?: string },
): Promise<
  | { ok: true; bundle: MolVisionDeliveryV2; encrypted: boolean }
  | { ok: false; error: string; needsPassphrase?: boolean }
> {
  try {
    let jsonText: string
    let wasEncrypted = false
    if (typeof input === 'string') {
      jsonText = input
    } else {
      let bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
      if (isEncryptedDeliveryV2(bytes)) {
        wasEncrypted = true
        const pass = opts?.passphrase?.trim() ?? ''
        if (!pass) {
          return {
            ok: false,
            error: 'Passphrase required to decrypt this offline delivery bundle',
            needsPassphrase: true,
          }
        }
        try {
          bytes = await decryptDeliveryPayload(bytes, pass)
        } catch {
          return {
            ok: false,
            error: 'Invalid passphrase or corrupted encrypted delivery bundle',
            needsPassphrase: true,
          }
        }
      }
      const plain = isGzipBytes(bytes) ? await gzipDecompress(bytes) : bytes
      jsonText = new TextDecoder().decode(plain)
    }

    const raw = JSON.parse(jsonText) as Partial<MolVisionDeliveryV2>
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'Invalid JSON object in V2 delivery bundle' }
    }
    if (raw.format !== 'molvision-delivery' || raw.version !== 2) {
      return { ok: false, error: 'Unsupported V2 delivery bundle format or version' }
    }
    if (!Array.isArray(raw.annotations) || !Array.isArray(raw.embeddedStructures)) {
      return { ok: false, error: 'Missing annotations or embeddedStructures in V2 delivery bundle' }
    }
    if (raw.densityMap !== null && raw.densityMap !== undefined) {
      const m = raw.densityMap
      const validDims = Array.isArray(m.dims)
        && m.dims.length === 3
        && m.dims.every((d) => typeof d === 'number' && Number.isInteger(d) && d > 0 && d <= 512)
        && (m.dims[0] * m.dims[1] * m.dims[2] <= DELIVERY_V2_MAX_VOXELS)
      if (
        !validDims ||
        typeof m.voxelsBase64 !== 'string' ||
        typeof m.qMin !== 'number' || !Number.isFinite(m.qMin) ||
        typeof m.qMax !== 'number' || !Number.isFinite(m.qMax)
      ) {
        return { ok: false, error: 'Malformed quantized densityMap in V2 delivery bundle' }
      }
    }

    const packedMap = raw.densityMap ?? null
    const bundle: MolVisionDeliveryV2 = {
      format: 'molvision-delivery',
      version: 2,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'MolVision 3D Offline Delivery',
      readOnly: raw.readOnly !== false,
      embeddedStructures: raw.embeddedStructures,
      densityMap: packedMap,
      structures: Array.isArray(raw.structures) ? raw.structures : [],
      autoQc: raw.autoQc ?? null,
      revisionDiff: raw.revisionDiff ?? null,
      approvedHunkIds: Array.isArray(raw.approvedHunkIds) ? raw.approvedHunkIds : [],
      annotations: raw.annotations,
      signOff: raw.signOff ?? null,
      manifest: {
        maxBudgetBytes: raw.manifest?.maxBudgetBytes ?? DELIVERY_V2_MAX_BYTES,
        hasOfflineStructures: raw.manifest?.hasOfflineStructures ?? raw.embeddedStructures.length > 0,
        hasOfflineMap: raw.manifest?.hasOfflineMap ?? packedMap !== null,
        roiCropped: raw.manifest?.roiCropped ?? false,
        mapQuantStepSigma: raw.manifest?.mapQuantStepSigma ?? (packedMap ? packedMap.quantStepSigma : null),
        mapVoxelCount: raw.manifest?.mapVoxelCount ?? (packedMap ? packedMap.dims[0] * packedMap.dims[1] * packedMap.dims[2] : 0),
        encrypted: wasEncrypted || Boolean(raw.manifest?.encrypted),
        watermarkLabel: raw.manifest?.watermarkLabel,
      },
    }
    return { ok: true, bundle, encrypted: wasEncrypted }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Failed to unpack V2 delivery bundle' }
  }
}

/** 生成专家签收回执（汇总当前 Auto-QC 结论、Diff 核销进度与 3D Pin 统计） */
export function buildSignOffReceipt(opts: {
  reviewer: string
  decision: SignOffDecision
  comment?: string
  title?: string
}): DeliverySignOffReceiptV1 {
  const st = useMolStore.getState()
  const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0] ?? null
  const autoQc = useAutoQcStore.getState().receipt
  const rd = useRevisionDiffStore.getState()
  const pins = useAnnotationStore.getState().annotations

  return {
    format: 'molvision-signoff',
    version: 1,
    signedAt: new Date().toISOString(),
    reviewer: opts.reviewer.trim() || 'Reviewer',
    decision: opts.decision,
    comment: (opts.comment ?? '').trim(),
    projectTitle: opts.title || (active ? `MolVision Delivery — ${active.name}` : 'MolVision 3D Review Delivery'),
    autoQcVerdict: autoQc ? autoQc.verdict : null,
    diffSummary: rd.report
      ? {
          baseName: rd.report.baseName,
          headName: rd.report.headName,
          globalCaRmsd: rd.report.globalCaRmsd,
          regressedCount: rd.report.regressedCount,
          fixedCount: rd.report.fixedCount,
          movedCount: rd.report.movedCount,
          approvedHunks: rd.approvedIds.length,
          totalHunks: rd.report.hunks.length,
        }
      : null,
    pinStats: {
      total: pins.length,
      open: pins.filter((p) => p.status === 'open').length,
      resolved: pins.filter((p) => p.status === 'resolved').length,
      draftsRemaining: pins.filter((p) => p.draft).length,
    },
  }
}

interface DeliveryState {
  readOnlyReview: boolean
  offlineWatermark: OfflineWatermarkInfo | null
  lastSignOff: DeliverySignOffReceiptV1 | null
  setReadOnlyReview: (v: boolean) => void
  submitSignOff: (opts: { reviewer: string; decision: SignOffDecision; comment?: string; title?: string }) => DeliverySignOffReceiptV1
  importDeliveryJson: (jsonText: string) => { ok: boolean; error?: string; pinCount?: number }
  importDeliveryV2: (
    input: Uint8Array | ArrayBuffer | string,
    opts?: { passphrase?: string },
  ) => Promise<{
    ok: boolean
    error?: string
    needsPassphrase?: boolean
    pinCount?: number
    structureCount?: number
    mapRestored?: boolean
    encrypted?: boolean
  }>
  clearSignOff: () => void
}

export const useDeliveryStore = create<DeliveryState>()((set) => ({
  readOnlyReview: false,
  offlineWatermark: null,
  lastSignOff: null,

  setReadOnlyReview: (readOnlyReview) => {
    set((s) => ({
      readOnlyReview,
      offlineWatermark: readOnlyReview ? s.offlineWatermark : null,
    }))
    if (readOnlyReview) {
      useAnnotationStore.getState().setReviewMode(true)
    }
  },

  submitSignOff: (opts) => {
    const receipt = buildSignOffReceipt(opts)
    set({ lastSignOff: receipt })
    return receipt
  },

  importDeliveryJson: (jsonText) => {
    const parsed = parseDeliveryBundle(jsonText)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const { bundle } = parsed

    // 1. 还原 3D 批注（走现有安全校验通道）
    if (bundle.annotations.length > 0) {
      const reviewPkg = JSON.stringify({
        format: 'molvision-review',
        version: 1,
        exportedAt: bundle.createdAt,
        annotations: bundle.annotations,
      })
      useAnnotationStore.getState().importReviewPackage(reviewPkg, 'replace')
    }
    // 2. 还原 Auto-QC 收据与 Revision Diff 报告
    if (bundle.autoQc) {
      useAutoQcStore.setState({ receipt: bundle.autoQc })
    }
    if (bundle.revisionDiff) {
      useRevisionDiffStore.setState({
        baseId: bundle.revisionDiff.baseId,
        headId: bundle.revisionDiff.headId,
        report: bundle.revisionDiff,
        approvedIds: bundle.approvedHunkIds,
      })
    }
    // 3. 切入评审导览与只读状态
    useAnnotationStore.getState().setReviewMode(true)
    set({
      readOnlyReview: bundle.readOnly,
      lastSignOff: bundle.signOff,
    })
    return { ok: true, pinCount: bundle.annotations.length }
  },

  importDeliveryV2: async (input, opts) => {
    const unpacked = await unpackOfflineDeliveryV2(input, opts)
    if (!unpacked.ok) {
      return { ok: false, error: unpacked.error, needsPassphrase: unpacked.needsPassphrase }
    }
    const { bundle, encrypted } = unpacked

    // 1. 离线还原嵌入结构（PDB / mmCIF）
    let structureCount = 0
    for (const s of bundle.embeddedStructures) {
      if (!s.text) continue
      const t0 = performance.now()
      const data = parseStructure(s.text, s.name, s.format)
      const newId = useMolStore.getState().addStructure(data, s.name, Math.round(performance.now() - t0))
      textRegistry.set(newId, s.text)
      structureCount++
    }

    // 2. 离线反量化还原 ROI 密度子体积
    let mapRestored = false
    if (bundle.densityMap && engineRef.current) {
      const def = dequantizeDensityMap(bundle.densityMap)
      engineRef.current.setDensityMap(def)
      mapRestored = true
    }

    // 3. 还原 3D 批注、Auto-QC、Revision Diff 与签收状态
    if (bundle.annotations.length > 0) {
      const reviewPkg = JSON.stringify({
        format: 'molvision-review',
        version: 1,
        exportedAt: bundle.createdAt,
        annotations: bundle.annotations,
      })
      useAnnotationStore.getState().importReviewPackage(reviewPkg, 'replace')
    }
    if (bundle.autoQc) {
      useAutoQcStore.setState({ receipt: bundle.autoQc })
    }
    if (bundle.revisionDiff) {
      useRevisionDiffStore.setState({
        baseId: bundle.revisionDiff.baseId,
        headId: bundle.revisionDiff.headId,
        report: bundle.revisionDiff,
        approvedIds: bundle.approvedHunkIds,
      })
    }
    useAnnotationStore.getState().setReviewMode(true)
    set({
      readOnlyReview: bundle.readOnly,
      offlineWatermark: bundle.readOnly
        ? {
            title: bundle.title,
            createdAt: bundle.createdAt,
            encrypted: encrypted || Boolean(bundle.manifest.encrypted),
            structureCount: bundle.embeddedStructures.length,
            hasOfflineMap: bundle.densityMap !== null,
            roiCropped: bundle.manifest.roiCropped,
            label: bundle.manifest.watermarkLabel,
          }
        : null,
      lastSignOff: bundle.signOff,
    })
    return {
      ok: true,
      pinCount: bundle.annotations.length,
      structureCount,
      mapRestored,
      encrypted,
    }
  },

  clearSignOff: () => set({ lastSignOff: null }),
}))

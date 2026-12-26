import { NextResponse } from 'next/server'
import { gunzipSync } from 'node:zlib'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_GZ_BYTES = 128 * 1024 * 1024   // 压缩态 .map.gz 上限 128 MB
const MAX_RAW_BYTES = 384 * 1024 * 1024  // 解压后原始 MRC 上限 384 MB
const MAX_CACHE_ENTRY_BYTES = 24 * 1024 * 1024
const CACHE_LIMIT = 4
const UPSTREAM_TIMEOUT_MS = 45_000
const META_TIMEOUT_MS = 6_000

const EMDB_API_BASE = 'https://www.ebi.ac.uk/emdb/api'
const RCSB_FILES_BASE = 'https://files.rcsb.org'

interface EmdbMeta {
  contour?: number
  resolution?: number
  pdbId?: string
  title?: string
}

interface CacheEntry {
  body: Uint8Array
  origDims: [number, number, number]
  outDims: [number, number, number]
  downsample: number
  meta: EmdbMeta
  source: string
  ts: number
}

const emdbCache = new Map<string, CacheEntry>()

function getCached(key: string): CacheEntry | null {
  const hit = emdbCache.get(key)
  if (!hit) return null
  emdbCache.delete(key)
  emdbCache.set(key, hit)
  return hit
}

function setCached(key: string, entry: CacheEntry) {
  if (entry.body.byteLength > MAX_CACHE_ENTRY_BYTES) return
  if (emdbCache.has(key)) emdbCache.delete(key)
  emdbCache.set(key, entry)
  while (emdbCache.size > CACHE_LIMIT) {
    const oldest = emdbCache.keys().next().value
    if (oldest !== undefined) emdbCache.delete(oldest)
    else break
  }
}

/** 规范化 EMDB 编号：支持 EMD-8194 / emd_8194 / 8194 → { num: "8194", id: "EMD-8194" } */
function normalizeEmdbId(raw: string): { num: string; id: string } | null {
  let decoded: string
  try { decoded = decodeURIComponent(raw) } catch { return null }
  const cleaned = decoded.trim().toUpperCase()
  const m = cleaned.match(/^(?:EMD[-_:]?)?(\d{4,6})$/)
  if (!m) return null
  return { num: m[1], id: `EMD-${m[1]}` }
}

/** 流式限长读取二进制响应体，防止超大 Cryo-EM 文件撑爆内存 */
async function readBinaryCapped(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; buf: Buffer } | { ok: false; bytes: number }> {
  if (!res.body) {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) return { ok: false, bytes: ab.byteLength }
    return { ok: true, buf: Buffer.from(ab) }
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    received += value.byteLength
    if (received > maxBytes) {
      try { await reader.cancel() } catch { /* ignore */ }
      return { ok: false, bytes: received }
    }
    chunks.push(value)
  }
  return { ok: true, buf: Buffer.concat(chunks, received) }
}

/** 尽力拉取 EMDB 条目元数据（推荐等值面阈值、分辨率、标题、拟合 PDB ID） */
async function fetchEmdbMeta(emdbId: string): Promise<EmdbMeta> {
  try {
    const res = await fetch(`${EMDB_API_BASE}/entry/${encodeURIComponent(emdbId)}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'MolVision/5.0' },
      signal: AbortSignal.timeout(META_TIMEOUT_MS),
    })
    if (!res.ok) return {}
    const j = await res.json() as Record<string, unknown>
    const meta: EmdbMeta = {}

    const admin = j.admin as Record<string, unknown> | undefined
    if (typeof admin?.title === 'string' && admin.title.trim()) {
      meta.title = admin.title.trim().slice(0, 140)
    }

    const mapObj = j.map as Record<string, unknown> | undefined
    const contourList = mapObj?.contour_list as Record<string, unknown> | undefined
    const contours = contourList?.contour as Array<Record<string, unknown>> | undefined
    const primaryContour = contours?.find(c => c.primary) ?? contours?.[0]
    const rawLevel = primaryContour?.level
    if (typeof rawLevel === 'number' && Number.isFinite(rawLevel)) {
      meta.contour = rawLevel
    } else if (typeof rawLevel === 'string' && Number.isFinite(parseFloat(rawLevel))) {
      meta.contour = parseFloat(rawLevel)
    }

    const sdList = j.structure_determination_list as Record<string, unknown> | undefined
    const sds = sdList?.structure_determination as Array<Record<string, unknown>> | undefined
    const ips = sds?.[0]?.image_processing as Array<Record<string, unknown>> | undefined
    const fr = ips?.[0]?.final_reconstruction as Record<string, unknown> | undefined
    const resObj = fr?.resolution as Record<string, unknown> | number | undefined
    const rawRes = typeof resObj === 'number' ? resObj : resObj?.valueOf_
    if (typeof rawRes === 'number' && Number.isFinite(rawRes) && rawRes > 0) {
      meta.resolution = rawRes
    } else if (typeof rawRes === 'string' && Number.isFinite(parseFloat(rawRes))) {
      meta.resolution = parseFloat(rawRes)
    }

    const xrefs = j.crossreferences as Record<string, unknown> | undefined
    const pdbList = xrefs?.pdb_list as Record<string, unknown> | undefined
    const pdbRefs = pdbList?.pdb_reference as Array<Record<string, unknown>> | undefined
    const firstPdb = pdbRefs?.[0]?.pdb_id
    if (typeof firstPdb === 'string' && /^[0-9][A-Za-z0-9]{3}$/.test(firstPdb.trim())) {
      meta.pdbId = firstPdb.trim().toUpperCase()
    }

    return meta
  } catch {
    return {}
  }
}

/**
 * 服务端 MRC2014 整数步长下采样：
 * 当原始密度图尺寸超过 maxDim（或指定 explicitStride > 1）时，在服务端直接跨步抽样并输出规范 (x,y,z) float32 MRC2014，
 * 显著降低传输体积与浏览器内存占用，同时保持精确的 Å 体素间距与笛卡尔原点。
 */
function downsampleMrcBuffer(
  raw: Buffer,
  maxDim: number,
  explicitStride: number | null,
): {
  body: Uint8Array
  origDims: [number, number, number]
  outDims: [number, number, number]
  downsample: number
} {
  if (raw.byteLength < 1024) {
    return { body: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), origDims: [0, 0, 0], outDims: [0, 0, 0], downsample: 1 }
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const tag0 = raw[208], tag1 = raw[209], tag2 = raw[210], tag3 = raw[211]
  const isMapLe = tag0 === 0x4d && tag1 === 0x41 && tag2 === 0x50 && tag3 === 0x20
  const isPamRev = tag0 === 0x20 && tag1 === 0x50 && tag2 === 0x41 && tag3 === 0x4d
  const isPamLit = tag0 === 0x50 && tag1 === 0x41 && tag2 === 0x4d && tag3 === 0x20
  if (!isMapLe && !isPamRev && !isPamLit) {
    return { body: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), origDims: [0, 0, 0], outDims: [0, 0, 0], downsample: 1 }
  }
  const le = isMapLe
  const i32 = (w: number) => dv.getInt32((w - 1) * 4, le)
  const f32 = (w: number) => dv.getFloat32((w - 1) * 4, le)

  const nStor: [number, number, number] = [i32(1), i32(2), i32(3)]
  const mode = i32(4)
  const startS: [number, number, number] = [i32(5), i32(6), i32(7)]
  const mCry: [number, number, number] = [i32(8), i32(9), i32(10)]
  const cell: [number, number, number, number, number, number] = [
    f32(11), f32(12), f32(13), f32(14), f32(15), f32(16),
  ]
  const mapc = i32(17), mapr = i32(18), maps = i32(19)
  const ispg = i32(23)
  const nsymbt = i32(24)
  const originCart: [number, number, number] = [f32(50), f32(51), f32(52)]
  const arms = f32(55)

  const axOf: [number, number, number] = [mapc - 1, mapr - 1, maps - 1]
  const validAxes =
    axOf[0] >= 0 && axOf[0] <= 2 &&
    axOf[1] >= 0 && axOf[1] <= 2 &&
    axOf[2] >= 0 && axOf[2] <= 2 &&
    ((1 << axOf[0]) | (1 << axOf[1]) | (1 << axOf[2])) === 0b111
  const bps = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 0
  const dataOffset = 1024 + nsymbt

  if (
    !validAxes || !bps || nsymbt < 0 ||
    nStor[0] <= 0 || nStor[1] <= 0 || nStor[2] <= 0 ||
    raw.byteLength < dataOffset + nStor[0] * nStor[1] * nStor[2] * bps
  ) {
    return { body: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), origDims: [0, 0, 0], outDims: [0, 0, 0], downsample: 1 }
  }

  const posOf: [number, number, number] = [0, 0, 0]
  posOf[axOf[0]] = 0
  posOf[axOf[1]] = 1
  posOf[axOf[2]] = 2
  const origDims: [number, number, number] = [nStor[posOf[0]], nStor[posOf[1]], nStor[posOf[2]]]
  const startCry: [number, number, number] = [startS[posOf[0]], startS[posOf[1]], startS[posOf[2]]]
  const m: [number, number, number] = [
    mCry[0] > 0 ? mCry[0] : origDims[0],
    mCry[1] > 0 ? mCry[1] : origDims[1],
    mCry[2] > 0 ? mCry[2] : origDims[2],
  ]

  let step = 1
  if (explicitStride && explicitStride >= 1) {
    step = Math.min(8, Math.max(1, Math.floor(explicitStride)))
  } else if (maxDim > 0) {
    const maxOrig = Math.max(origDims[0], origDims[1], origDims[2])
    if (maxOrig > maxDim) {
      step = Math.min(8, Math.ceil(maxOrig / maxDim))
    }
  }

  if (step <= 1) {
    return {
      body: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      origDims,
      outDims: origDims,
      downsample: 1,
    }
  }

  const outDims: [number, number, number] = [
    Math.ceil(origDims[0] / step),
    Math.ceil(origDims[1] / step),
    Math.ceil(origDims[2] / step),
  ]
  const outNvox = outDims[0] * outDims[1] * outDims[2]
  const outBuf = new ArrayBuffer(1024 + outNvox * 4)
  const outDv = new DataView(outBuf)
  const outF32 = new Float32Array(outBuf, 1024, outNvox)

  const outStor: [number, number, number] = [
    Math.ceil(nStor[0] / step),
    Math.ceil(nStor[1] / step),
    Math.ceil(nStor[2] / step),
  ]
  const outStride = [1, outDims[0], outDims[0] * outDims[1]]
  const sm = [outStride[axOf[0]], outStride[axOf[1]], outStride[axOf[2]]]
  const colStepB = step * bps
  const rowStepB = step * nStor[0] * bps
  const secStepB = step * nStor[1] * nStor[0] * bps

  let vmin = Infinity
  let vmax = -Infinity
  let sum = 0
  let secB = dataOffset
  for (let sec = 0; sec < outStor[2]; sec++) {
    const base2 = sec * sm[2]
    let rowB = secB
    for (let row = 0; row < outStor[1]; row++) {
      const base1 = base2 + row * sm[1]
      let inB = rowB
      for (let col = 0; col < outStor[0]; col++) {
        let v: number
        if (mode === 0) v = dv.getInt8(inB)
        else if (mode === 1) v = dv.getInt16(inB, le)
        else v = dv.getFloat32(inB, le)
        outF32[base1 + col * sm[0]] = v
        if (v < vmin) vmin = v
        if (v > vmax) vmax = v
        sum += v
        inB += colStepB
      }
      rowB += rowStepB
    }
    secB += secStepB
  }

  const [a, b, c, alphaD, betaD, gammaD] = cell
  const rad = Math.PI / 180
  const ca = Math.cos(alphaD * rad)
  const cb = Math.cos(betaD * rad)
  const cg = Math.cos(gammaD * rad)
  const sg = Math.sin(gammaD * rad)
  const cX = c * cb
  const cY = sg > 1e-9 ? (c * (ca - cb * cg)) / sg : 0
  const cZ = Math.sqrt(Math.max(1e-9, c * c - cX * cX - cY * cY))
  const fx0 = startCry[0] / m[0]
  const fy0 = startCry[1] / m[1]
  const fz0 = startCry[2] / m[2]
  const baseOx = Number.isFinite(originCart[0]) ? originCart[0] : 0
  const baseOy = Number.isFinite(originCart[1]) ? originCart[1] : 0
  const baseOz = Number.isFinite(originCart[2]) ? originCart[2] : 0
  const totalOx = baseOx + a * fx0 + b * cg * fy0 + cX * fz0
  const totalOy = baseOy + b * sg * fy0 + cY * fz0
  const totalOz = baseOz + cZ * fz0

  const setI = (w: number, v: number) => outDv.setInt32((w - 1) * 4, v, true)
  const setF = (w: number, v: number) => outDv.setFloat32((w - 1) * 4, v, true)
  setI(1, outDims[0])
  setI(2, outDims[1])
  setI(3, outDims[2])
  setI(4, 2)
  setI(5, 0)
  setI(6, 0)
  setI(7, 0)
  setI(8, outDims[0])
  setI(9, outDims[1])
  setI(10, outDims[2])
  setF(11, a * (outDims[0] * step) / m[0])
  setF(12, b * (outDims[1] * step) / m[1])
  setF(13, c * (outDims[2] * step) / m[2])
  setF(14, alphaD)
  setF(15, betaD)
  setF(16, gammaD)
  setI(17, 1)
  setI(18, 2)
  setI(19, 3)
  setF(20, Number.isFinite(vmin) ? vmin : 0)
  setF(21, Number.isFinite(vmax) ? vmax : 0)
  setF(22, outNvox > 0 ? sum / outNvox : 0)
  setI(23, ispg)
  setI(24, 0)
  setF(50, totalOx)
  setF(51, totalOy)
  setF(52, totalOz)
  outDv.setUint32(208, 0x2050414d, true)
  outDv.setUint32(212, 0x00004144, true)
  setF(55, Number.isFinite(arms) && arms > 0 ? arms : 0)
  setI(56, 0)

  return {
    body: new Uint8Array(outBuf),
    origDims,
    outDims,
    downsample: step,
  }
}

function buildResponseHeaders(entry: CacheEntry, emdbId: string, cacheStatus: 'HIT' | 'MISS'): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'public, max-age=86400',
    'X-MolVision-Cache': cacheStatus,
    'X-MolVision-Source': entry.source,
    'X-MolVision-Emdb-Id': emdbId,
    'X-MolVision-Orig-Dims': entry.origDims.join(','),
    'X-MolVision-Out-Dims': entry.outDims.join(','),
    'X-MolVision-Downsample': String(entry.downsample),
  }
  if (entry.meta.contour !== undefined) headers['X-MolVision-Emdb-Contour'] = String(entry.meta.contour)
  if (entry.meta.resolution !== undefined) headers['X-MolVision-Emdb-Resolution'] = String(entry.meta.resolution)
  if (entry.meta.pdbId) headers['X-MolVision-Emdb-Pdb'] = entry.meta.pdbId
  if (entry.meta.title) headers['X-MolVision-Emdb-Title'] = encodeURIComponent(entry.meta.title)
  return headers
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const norm = normalizeEmdbId(id ?? '')
  if (!norm) {
    return NextResponse.json(
      { error: '无效的 EMDB 编号格式（示例：EMD-8194 或 EMD-20026）' },
      { status: 400 },
    )
  }

  const urlObj = new URL(req.url)
  const rawMaxDim = urlObj.searchParams.get('maxDim')
  const rawStride = urlObj.searchParams.get('stride')

  let maxDim = 128
  if (rawMaxDim !== null) {
    const parsed = parseInt(rawMaxDim, 10)
    if (Number.isFinite(parsed)) {
      maxDim = parsed <= 0 ? 0 : Math.min(512, Math.max(32, parsed))
    }
  }

  let explicitStride: number | null = null
  if (rawStride !== null) {
    const parsed = parseInt(rawStride, 10)
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 8) {
      explicitStride = parsed
    }
  }

  const cacheKey = `${norm.id}|m${maxDim}|s${explicitStride ?? 0}`
  const cached = getCached(cacheKey)
  if (cached) {
    return new NextResponse(Buffer.from(cached.body), {
      status: 200,
      headers: buildResponseHeaders(cached, norm.id, 'HIT'),
    })
  }

  const metaPromise = fetchEmdbMeta(norm.id)

  const candidates: Array<{ source: string; url: string }> = [
    {
      source: 'rcsb-emdb',
      url: `${RCSB_FILES_BASE}/pub/emdb/structures/${norm.id}/map/emd_${norm.num}.map.gz`,
    },
    {
      source: 'ebi-emdb-api',
      url: `${EMDB_API_BASE}/entry/map/${norm.id}`,
    },
  ]

  let lastStatus = 502
  let lastError = `EMDB 暂未找到 ${norm.id} 的密度图`

  for (const cand of candidates) {
    try {
      const res = await fetch(cand.url, {
        headers: {
          Accept: 'application/octet-stream, application/gzip, */*',
          'User-Agent': 'MolVision/5.0',
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })

      if (!res.ok) {
        lastStatus = res.status
        lastError = res.status === 404
          ? `EMDB 未收录 ${norm.id} 的 Cryo-EM 密度图`
          : `EMDB 上游返回 HTTP ${res.status}`
        continue
      }

      const contentLength = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(contentLength) && contentLength > MAX_GZ_BYTES) {
        void res.body?.cancel().catch(() => {})
        return NextResponse.json(
          { error: `${norm.id} 压缩地图体积超过上限（${Math.round(contentLength / 1024 / 1024)} MB > 128 MB）` },
          { status: 413 },
        )
      }

      const read = await readBinaryCapped(res, MAX_GZ_BYTES)
      if (!read.ok) {
        return NextResponse.json(
          { error: `${norm.id} 压缩地图体积超过 128 MB 上限` },
          { status: 413 },
        )
      }

      let rawBuf: Buffer
      try {
        if (read.buf.byteLength >= 2 && read.buf[0] === 0x1f && read.buf[1] === 0x8b) {
          rawBuf = gunzipSync(read.buf, { maxOutputLength: MAX_RAW_BYTES })
        } else {
          rawBuf = read.buf
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return NextResponse.json(
          { error: `${norm.id} 地图解压失败或超过 384 MB 上限：${msg}` },
          { status: 413 },
        )
      }

      const ds = downsampleMrcBuffer(rawBuf, maxDim, explicitStride)
      const meta = await metaPromise
      const entry: CacheEntry = {
        body: ds.body,
        origDims: ds.origDims,
        outDims: ds.outDims,
        downsample: ds.downsample,
        meta,
        source: cand.source,
        ts: Date.now(),
      }
      setCached(cacheKey, entry)

      return new NextResponse(Buffer.from(entry.body), {
        status: 200,
        headers: buildResponseHeaders(entry, norm.id, 'MISS'),
      })
    } catch (e) {
      lastError = e instanceof Error ? e.message : '无法连接 EMDB 服务器'
    }
  }

  return NextResponse.json(
    { error: lastError },
    { status: lastStatus === 404 ? 404 : 502 },
  )
}

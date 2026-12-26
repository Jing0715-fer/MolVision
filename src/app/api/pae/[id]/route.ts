import { NextResponse } from 'next/server'
import { readResponseCapped } from '@/lib/api/read-body'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_PAE_BYTES = 32 * 1024 * 1024 // 32 MB 上限（大型蛋白 PAE 矩阵约 10–25 MB）
const CACHE_LIMIT = 12
const UPSTREAM_TIMEOUT_MS = 20_000

interface CacheEntry {
  body: string
  version: string
  ts: number
}

const paeCache = new Map<string, CacheEntry>()

function getCached(key: string): CacheEntry | null {
  const hit = paeCache.get(key)
  if (!hit) return null
  // LRU 刷新
  paeCache.delete(key)
  paeCache.set(key, hit)
  return hit
}

function setCached(key: string, entry: CacheEntry) {
  if (paeCache.has(key)) paeCache.delete(key)
  paeCache.set(key, entry)
  while (paeCache.size > CACHE_LIMIT) {
    const oldest = paeCache.keys().next().value
    if (oldest !== undefined) paeCache.delete(oldest)
    else break
  }
}

/**
 * 规范化 UniProt Accession：支持 `P00533`、`AF-P00533-F1`、`AF-P00533-F1-model_v4` 等输入。
 */
function normalizeAccession(raw: string): string | null {
  let decoded: string
  try { decoded = decodeURIComponent(raw) } catch { return null }
  const cleaned = decoded.trim().toUpperCase()
  const afMatch = cleaned.match(/^AF-([A-Z0-9]{6,10})(?:-F\d+)?/)
  const acc = afMatch ? afMatch[1] : cleaned
  if (!/^[A-Z0-9]{6,10}$/.test(acc)) return null
  return acc
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const acc = normalizeAccession(id ?? '')
  if (!acc) {
    return NextResponse.json(
      { error: '无效的 AlphaFold / UniProt 编号格式（示例：P00533 或 AF-P00533-F1）' },
      { status: 400 },
    )
  }

  const cached = getCached(acc)
  if (cached) {
    return new NextResponse(cached.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-MolVision-Cache': 'HIT',
        'X-MolVision-Pae-Version': cached.version,
      },
    })
  }

  const candidates: Array<{ version: string; url: string }> = [
    {
      version: 'v6',
      url: `https://alphafold.ebi.ac.uk/files/AF-${acc}-F1-predicted_aligned_error_v6.json`,
    },
    {
      version: 'v4',
      url: `https://alphafold.ebi.ac.uk/files/AF-${acc}-F1-predicted_aligned_error_v4.json`,
    },
  ]

  let lastStatus = 502
  let lastError = 'AlphaFold DB 暂未找到对应的 PAE 数据'

  for (const cand of candidates) {
    try {
      const res = await fetch(cand.url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'MolVision/5.0',
        },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })

      if (!res.ok) {
        lastStatus = res.status
        if (res.status === 404) {
          lastError = `AlphaFold DB 未收录 ${acc} 的 PAE 矩阵`
        } else {
          lastError = `AlphaFold DB 上游返回 HTTP ${res.status}`
        }
        continue
      }

      const contentLength = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(contentLength) && contentLength > MAX_PAE_BYTES) {
        void res.body?.cancel().catch(() => {})
        return NextResponse.json(
          { error: `PAE 文件体积超过上限（${Math.round(contentLength / 1024 / 1024)} MB > 32 MB）` },
          { status: 413 },
        )
      }

      const read = await readResponseCapped(res, MAX_PAE_BYTES)
      if (!read.ok) {
        return NextResponse.json(
          { error: 'PAE 文件体积超过 32 MB 上限' },
          { status: 413 },
        )
      }

      const trimmed = read.text.trim()
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        lastStatus = 502
        lastError = '上游返回了非 JSON 格式的 PAE 响应'
        continue
      }

      setCached(acc, { body: trimmed, version: cand.version, ts: Date.now() })

      return new NextResponse(trimmed, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
          'X-MolVision-Cache': 'MISS',
          'X-MolVision-Pae-Version': cand.version,
        },
      })
    } catch (err) {
      lastStatus = 504
      lastError =
        err instanceof Error && err.name === 'TimeoutError'
          ? '请求 AlphaFold DB 超时，请稍后重试或直接上传本地 PAE JSON'
          : '无法连接 AlphaFold DB，可尝试上传本地 PAE JSON'
    }
  }

  return NextResponse.json(
    { error: lastError },
    { status: lastStatus === 404 ? 404 : lastStatus },
  )
}

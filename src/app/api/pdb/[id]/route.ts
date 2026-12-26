// RCSB / PDBe / AlphaFold 结构代理（多镜像容错 + 重试 + 内存热缓存，避免 CORS 与单点网络抖动）
import { NextResponse } from 'next/server'
import { LOCALE_COOKIE, type Locale } from '@/i18n/locales'
import { readResponseCapped } from '@/lib/api/read-body'

/** 请求级语言检测（cookie > Accept-Language；与 agent 路由同款局部实现，服务端安全零客户端依赖） */
function detectLocale(req: Request): Locale {
  try {
    const cookie = req.headers.get('cookie') ?? ''
    const m = cookie.match(new RegExp(`(?:^|;\\s*)${LOCALE_COOKIE}=([^;]+)`))
    if (m && m[1] === 'en') return 'en'
    const al = req.headers.get('accept-language') ?? ''
    if (/^\s*en\b/i.test(al)) return 'en'
  } catch { /* 沙箱头缺失兜底 */ }
  return 'zh'
}

function errText(locale: Locale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

// ---------- 大结构体积护栏（r65 OOM 事故实锤：核糖体级 PDB 文本可 >40MB，一次入网拖垮 4GB 容器） ----------
const MAX_BYTES = 48 * 1048576
const MAX_CACHE_BYTES = 6 * 1048576
const MAX_CACHE_ENTRIES = 24

// 进程内轻量热缓存（同会话/切模板秒开，避免重复击打上游）
const hotCache = new Map<string, { text: string; fmt: 'pdb' | 'cif'; source: string }>()
function setHotCache(key: string, val: { text: string; fmt: 'pdb' | 'cif'; source: string }) {
  if (val.text.length > MAX_CACHE_BYTES) return
  if (hotCache.has(key)) hotCache.delete(key)
  hotCache.set(key, val)
  while (hotCache.size > MAX_CACHE_ENTRIES) {
    const first = hotCache.keys().next().value
    if (first !== undefined) hotCache.delete(first)
    else break
  }
}

/** 413 双语拒绝（携带实际体量；content-length 预检命中时不读 body，直接 cancel 释放连接） */
function oversize(locale: Locale, gotBytes: number, what: string): NextResponse {
  const mb = (gotBytes / 1048576).toFixed(1)
  return NextResponse.json({ error: errText(locale,
    `${what}过大（${mb} MB，上限 48 MB）——核糖体等超大体系请改用较小的条目或桌面软件处理`,
    `${what} too large (${mb} MB, limit 48 MB) — for huge systems like ribosomes use a smaller entry or desktop software`) }, { status: 413 })
}

type FetchCandidate = { url: string; fmt: 'pdb' | 'cif'; source: string }

/** 按镜像优先级依次尝试拉取（单源网络失败/5xx 自动切换下一镜像，404 跳过） */
async function fetchFromMirrors(
  candidates: FetchCandidate[],
  headers: Record<string, string>,
  timeoutMs: number,
  locale: Locale,
): Promise<{ ok: true; text: string; fmt: 'pdb' | 'cif'; source: string } | { ok: false; response: NextResponse }> {
  let sawNotFound = false
  let lastNetworkErr: unknown = null

  for (const c of candidates) {
    try {
      const res = await fetch(c.url, { headers, cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok) {
        const cl = Number(res.headers.get('content-length') ?? '0')
        if (Number.isFinite(cl) && cl > MAX_BYTES) {
          if (res.body) void res.body.cancel().catch(() => {})
          return { ok: false, response: oversize(locale, cl, '文件') }
        }
        const read = await readResponseCapped(res, MAX_BYTES)
        if (!read.ok) return { ok: false, response: oversize(locale, read.bytes, '文件') }
        if (read.text.length >= 100) {
          return { ok: true, text: read.text, fmt: c.fmt, source: c.source }
        }
      } else if (res.status === 404) {
        sawNotFound = true
      } else {
        lastNetworkErr = new Error(`${c.source} HTTP ${res.status}`)
      }
    } catch (e) {
      lastNetworkErr = e
    }
  }

  if (lastNetworkErr) {
    const isTimeout = lastNetworkErr instanceof Error && (lastNetworkErr.name === 'TimeoutError' || lastNetworkErr.name === 'AbortError')
    return {
      ok: false,
      response: NextResponse.json({
        error: errText(
          locale,
          isTimeout ? `上游结构库响应超时（${timeoutMs / 1000}s）——请稍后重试` : `上游错误：${lastNetworkErr instanceof Error ? lastNetworkErr.message : 'fetch failed'}`,
          isTimeout ? `Upstream structure server timed out (${timeoutMs / 1000}s) — please retry` : `Upstream error: ${lastNetworkErr instanceof Error ? lastNetworkErr.message : 'fetch failed'}`,
        ),
      }, { status: 502 }),
    }
  }

  return {
    ok: false,
    response: NextResponse.json({
      error: errText(
        locale,
        sawNotFound ? '未在 RCSB / PDBe 上找到该结构条目' : '结构获取失败',
        sawNotFound ? 'Structure entry not found on RCSB / PDBe' : 'Failed to fetch structure',
      ),
    }, { status: 404 }),
  }
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const locale = detectLocale(req)
  const rawId = id.trim().toUpperCase()
  const afMatch = rawId.match(/^AF[-:]([A-Z0-9]{6,10})$/)
  const isPdb = /^[0-9][A-Z0-9]{3}$/.test(rawId)
  if (!isPdb && !afMatch) {
    return NextResponse.json({ error: errText(locale, '无效的结构 ID（支持 4 位 PDB ID 如 4HHB，或 AlphaFold ID 如 AF-P69905）', 'Invalid structure ID (expected 4-char PDB ID like 4HHB, or AlphaFold ID like AF-P69905)') }, { status: 400 })
  }

  const cacheKey = afMatch ? `AF-${afMatch[1]}` : rawId
  const cached = hotCache.get(cacheKey)
  if (cached) {
    return new NextResponse(cached.text, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'x-mol-format': cached.fmt,
        'x-mol-source': `${cached.source}-cache`,
      },
    })
  }

  const headers = { 'User-Agent': 'MolVision/1.0 (molecular viewer)' }
  const UPSTREAM_TIMEOUT = 15_000

  // AlphaFold DB 预测结构拉取（AF-<UNIPROT>）
  if (afMatch) {
    const uniprot = afMatch[1]
    let pdbUrl = `https://alphafold.ebi.ac.uk/files/AF-${uniprot}-F1-model_v6.pdb`
    let cifUrl = `https://alphafold.ebi.ac.uk/files/AF-${uniprot}-F1-model_v6.cif`
    try {
      const metaRes = await fetch(`https://alphafold.ebi.ac.uk/api/prediction/${encodeURIComponent(uniprot)}`, {
        headers: { ...headers, Accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      })
      if (metaRes.ok) {
        const metaRead = await readResponseCapped(metaRes, 1024 * 1024)
        if (metaRead.ok) {
          const metaJson = JSON.parse(metaRead.text) as Array<{ pdbUrl?: string; cifUrl?: string }>
          if (Array.isArray(metaJson) && metaJson[0]) {
            if (typeof metaJson[0].pdbUrl === 'string' && metaJson[0].pdbUrl.startsWith('https://alphafold.ebi.ac.uk/')) {
              pdbUrl = metaJson[0].pdbUrl
            }
            if (typeof metaJson[0].cifUrl === 'string' && metaJson[0].cifUrl.startsWith('https://alphafold.ebi.ac.uk/')) {
              cifUrl = metaJson[0].cifUrl
            }
          }
        }
      }
    } catch {
      // 元数据探测失败时直接回退默认 v6/v4 文件地址
    }

    const afCandidates: FetchCandidate[] = [
      { url: pdbUrl, fmt: 'pdb', source: 'alphafold-ebi' },
      { url: cifUrl, fmt: 'cif', source: 'alphafold-ebi' },
      { url: `https://alphafold.ebi.ac.uk/files/AF-${uniprot}-F1-model_v4.pdb`, fmt: 'pdb', source: 'alphafold-ebi-v4' },
    ]
    const out = await fetchFromMirrors(afCandidates, headers, UPSTREAM_TIMEOUT, locale)
    if (!out.ok) return out.response
    setHotCache(cacheKey, { text: out.text, fmt: out.fmt, source: out.source })
    return new NextResponse(out.text, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'x-mol-format': out.fmt,
        'x-mol-source': out.source,
      },
    })
  }

  // PDB 多镜像容错：优先 RCSB PDB → PDBe PDB → RCSB mmCIF → PDBe mmCIF
  const pdbId = rawId
  const pdbLower = pdbId.toLowerCase()
  const pdbCandidates: FetchCandidate[] = [
    { url: `https://files.rcsb.org/download/${pdbId}.pdb`, fmt: 'pdb', source: 'rcsb-pdb' },
    { url: `https://www.ebi.ac.uk/pdbe/entry-files/download/pdb${pdbLower}.ent`, fmt: 'pdb', source: 'pdbe-pdb' },
    { url: `https://files.rcsb.org/download/${pdbId}.cif`, fmt: 'cif', source: 'rcsb-cif' },
    { url: `https://www.ebi.ac.uk/pdbe/entry-files/download/${pdbLower}.cif`, fmt: 'cif', source: 'pdbe-cif' },
  ]
  const out = await fetchFromMirrors(pdbCandidates, headers, UPSTREAM_TIMEOUT, locale)
  if (!out.ok) return out.response
  setHotCache(cacheKey, { text: out.text, fmt: out.fmt, source: out.source })
  return new NextResponse(out.text, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'x-mol-format': out.fmt,
      'x-mol-source': out.source,
    },
  })
}

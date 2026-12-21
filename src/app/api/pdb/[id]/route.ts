// RCSB PDB 代理（避免浏览器 CORS 限制）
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

/** 413 双语拒绝（携带实际体量；content-length 预检命中时不读 body，直接 cancel 释放连接） */
function oversize(locale: Locale, gotBytes: number, what: string): NextResponse {
  const mb = (gotBytes / 1048576).toFixed(1)
  return NextResponse.json({ error: errText(locale,
    `${what}过大（${mb} MB，上限 48 MB）——核糖体等超大体系请改用较小的条目或桌面软件处理`,
    `${what} too large (${mb} MB, limit 48 MB) — for huge systems like ribosomes use a smaller entry or desktop software`) }, { status: 413 })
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
  const headers = { 'User-Agent': 'MolVision/1.0 (molecular viewer)' }
  // r98：出站 fetch 超时——旧版两个 RCSB fetch 均不带中止信号，上游停响应时挂到
  // undici 默认 ~300s（被调用最多的代理反而是全 API 面唯一没设超时的出站请求）
  const UPSTREAM_TIMEOUT = 20_000
  try {
    // AlphaFold DB 预测结构拉取（AF-<UNIPROT>）
    if (afMatch) {
      const uniprot = afMatch[1]
      let pdbUrl = `https://alphafold.ebi.ac.uk/files/AF-${uniprot}-F1-model_v6.pdb`
      let cifUrl = `https://alphafold.ebi.ac.uk/files/AF-${uniprot}-F1-model_v6.cif`
      try {
        const metaRes = await fetch(`https://alphafold.ebi.ac.uk/api/prediction/${encodeURIComponent(uniprot)}`, {
          headers: { ...headers, Accept: 'application/json' },
          cache: 'no-store',
          signal: AbortSignal.timeout(12_000),
        })
        if (metaRes.ok) {
          const metaJson = await metaRes.json() as Array<{ pdbUrl?: string; cifUrl?: string }>
          if (Array.isArray(metaJson) && metaJson[0]) {
            if (metaJson[0].pdbUrl) pdbUrl = metaJson[0].pdbUrl
            if (metaJson[0].cifUrl) cifUrl = metaJson[0].cifUrl
          }
        }
      } catch {
        // 元数据探测失败时直接回退默认 v4 文件地址
      }
      for (const [url, fmt] of [[pdbUrl, 'pdb'], [cifUrl, 'cif']] as const) {
        const afRes = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) })
        if (afRes.ok) {
          const cl = Number(afRes.headers.get('content-length') ?? '0')
          if (Number.isFinite(cl) && cl > MAX_BYTES) {
            if (afRes.body) void afRes.body.cancel().catch(() => {})
            return oversize(locale, cl, '文件')
          }
          const read = await readResponseCapped(afRes, MAX_BYTES)
          if (!read.ok) return oversize(locale, read.bytes, '文件')
          return new NextResponse(read.text, {
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'x-mol-format': fmt,
            },
          })
        }
      }
      return NextResponse.json({ error: errText(locale, `AlphaFold DB 上未找到 ${uniprot}`, `AlphaFold model for ${uniprot} not found on EBI`) }, { status: 404 })
    }

    const pdbId = rawId
    // 优先 PDB 传统格式（含 HELIX/SHEET 二级结构记录）；大结构可超 Next.js 2MB data cache 上限，显式 no-store
    let res = await fetch(`https://files.rcsb.org/download/${pdbId}.pdb`, { headers, cache: 'no-store', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) })
    if (res.ok) {
      // 体积预检：content-length 命中即拒；chunked 无头时由 readResponseCapped 流式限长防 OOM
      const cl = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(cl) && cl > MAX_BYTES) {
        if (res.body) void res.body.cancel().catch(() => {})
        return oversize(locale, cl, '文件')
      }
      const read = await readResponseCapped(res, MAX_BYTES)
      if (!read.ok) return oversize(locale, read.bytes, '文件')
      return new NextResponse(read.text, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'x-mol-format': 'pdb',
        },
      })
    }
    // 回退 mmCIF（超大结构）
    res = await fetch(`https://files.rcsb.org/download/${pdbId}.cif`, { headers, cache: 'no-store', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) })
    if (res.ok) {
      const cl = Number(res.headers.get('content-length') ?? '0')
      if (Number.isFinite(cl) && cl > MAX_BYTES) {
        if (res.body) void res.body.cancel().catch(() => {})
        return oversize(locale, cl, '文件')
      }
      const read = await readResponseCapped(res, MAX_BYTES)
      if (!read.ok) return oversize(locale, read.bytes, '文件')
      return new NextResponse(read.text, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'x-mol-format': 'cif',
        },
      })
    }
    return NextResponse.json({ error: errText(locale, `RCSB 上未找到 ${pdbId}`, `PDB ${pdbId} not found on RCSB`) }, { status: 404 })
  } catch (e) {
    // r98：超时中止给出可读文案（TimeoutError 不是网络错误，旧版透传英文底息）
    const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
    return NextResponse.json({ error: errText(locale,
      isTimeout ? `RCSB 响应超时（${UPSTREAM_TIMEOUT / 1000}s）——请稍后重试` : `上游错误：${e instanceof Error ? e.message : '未知'}`,
      isTimeout ? `RCSB timed out (${UPSTREAM_TIMEOUT / 1000}s) — please retry` : `Upstream error: ${e instanceof Error ? e.message : 'unknown'}`) }, { status: 502 })
  }
}

// RCSB 结构因子（SF mmCIF）代理 —— 网络重试 + 内存热缓存（电子密度图计算数据源）
import { NextResponse } from 'next/server'
import { cookies, headers } from 'next/headers'
import { LOCALE_COOKIE, type Locale } from '@/i18n/locales'
import { readResponseCapped } from '@/lib/api/read-body'

/** 请求级语言检测（与 layout 同规则）：cookie > Accept-Language —— 错误文案随界面语言 */
async function detectLocale(): Promise<Locale> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value
  if (stored === 'en' || stored === 'zh') return stored
  const accept = (await headers()).get('accept-language')?.toLowerCase() ?? ''
  return accept.startsWith('en') ? 'en' : 'zh'
}

const errText = (locale: Locale, zh: string, en: string) => (locale === 'en' ? en : zh)

// ---------- 体积护栏（与 /api/pdb 同款：SF mmCIF 大衍射数据集可超 100MB） ----------
const MAX_BYTES = 64 * 1048576
const MAX_CACHE_BYTES = 12 * 1048576
const MAX_CACHE_ENTRIES = 8

const sfHotCache = new Map<string, string>()
function setSfCache(key: string, text: string) {
  if (text.length > MAX_CACHE_BYTES) return
  if (sfHotCache.has(key)) sfHotCache.delete(key)
  sfHotCache.set(key, text)
  while (sfHotCache.size > MAX_CACHE_ENTRIES) {
    const first = sfHotCache.keys().next().value
    if (first !== undefined) sfHotCache.delete(first)
    else break
  }
}

function oversize(locale: Locale, gotBytes: number): NextResponse {
  const mb = (gotBytes / 1048576).toFixed(1)
  return NextResponse.json({ error: errText(locale,
    `结构因子文件过大（${mb} MB，上限 64 MB）——大晶胞高分辨率衍射数据请改用桌面软件下载处理`,
    `Structure-factor file too large (${mb} MB, limit 64 MB) — download large high-resolution datasets with desktop software instead`) }, { status: 413 })
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const locale = await detectLocale()
  const { id } = await params
  const pdbId = id.trim().toUpperCase()
  if (!/^[0-9][A-Z0-9]{3}$/.test(pdbId)) {
    return NextResponse.json({ error: errText(locale, '无效的 PDB 编号', 'Invalid PDB ID') }, { status: 400 })
  }

  const cached = sfHotCache.get(pdbId)
  if (cached) {
    return new NextResponse(cached, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'x-mol-source': 'rcsb-sf-cache',
      },
    })
  }

  const headers_ = { 'User-Agent': 'MolVision/1.0 (molecular viewer)' }
  const UPSTREAM_TIMEOUT = 25_000
  const url = `https://files.rcsb.org/download/${pdbId}-sf.cif`

  let lastErr: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers: headers_, cache: 'no-store', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) })
      if (res.ok) {
        const cl = Number(res.headers.get('content-length') ?? '0')
        if (Number.isFinite(cl) && cl > MAX_BYTES) {
          if (res.body) void res.body.cancel().catch(() => {})
          return oversize(locale, cl)
        }
        const read = await readResponseCapped(res, MAX_BYTES)
        if (!read.ok) return oversize(locale, read.bytes)
        const text = read.text
        if (text.length < 200 || !text.includes('_refln')) {
          return NextResponse.json({ error: errText(locale, `PDB ${pdbId} 结构因子文件无反射数据`, `PDB ${pdbId} structure-factor file has no reflection data`) }, { status: 422 })
        }
        setSfCache(pdbId, text)
        return new NextResponse(text, {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'x-mol-source': 'rcsb-sf' },
        })
      }
      if (res.status === 404) {
        return NextResponse.json({ error: errText(locale, `PDB ${pdbId} 未沉积结构因子（老条目或 EM 结构）`, `PDB ${pdbId} has no deposited structure factors (legacy entry or EM structure)`) }, { status: 404 })
      }
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await new Promise(r => setTimeout(r, 500))
        continue
      }
      return NextResponse.json({ error: errText(locale, `RCSB 返回 ${res.status}`, `RCSB returned ${res.status}`) }, { status: res.status })
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise(r => setTimeout(r, 450))
    }
  }

  const isTimeout = lastErr instanceof Error && (lastErr.name === 'TimeoutError' || lastErr.name === 'AbortError')
  return NextResponse.json({ error: errText(locale,
    isTimeout ? `RCSB 结构因子响应超时（${UPSTREAM_TIMEOUT / 1000}s）——请稍后重试` : `上游错误：${lastErr instanceof Error ? lastErr.message : 'fetch failed'}`,
    isTimeout ? `RCSB structure-factor download timed out (${UPSTREAM_TIMEOUT / 1000}s) — please retry` : `Upstream error: ${lastErr instanceof Error ? lastErr.message : 'fetch failed'}`) }, { status: 502 })
}

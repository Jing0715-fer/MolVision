// AlphaFold PAE (Predicted Aligned Error) 解析、色标映射、自动结构域划分与拉取工具
export interface PaeMatrix {
  /** 矩阵边长（残基数 N） */
  length: number
  /** 扁平化 N×N PAE 值（单位 Å，row * N + col） */
  values: Float32Array
  /** 最大误差量程（通常 30–31.75 Å） */
  maxPae: number
  /** 来源标签（如 AF-P69905 / 本地文件名） */
  source: string
  /** 可选：AF3 / Multimer JSON 自带的逐 token/残基链 ID（长度 N） */
  chainIds?: string[]
}

export interface PaeDomain {
  /** 0-based 起始残基索引（含） */
  start: number
  /** 0-based 结束残基索引（含） */
  end: number
  /** 域内平均 PAE（Å） */
  meanPae: number
}

/** 从结构名或 PDB ID 中提取可能的 AlphaFold UniProt 编号 */
export function detectAlphaFoldAccession(name?: string, pdbId?: string): string | null {
  for (const raw of [pdbId, name]) {
    if (!raw) continue
    const s = raw.trim().toUpperCase()
    const af = s.match(/AF[-:]([A-Z0-9]{6,10})/)
    if (af) return af[1]
    // 标准 UniProt 6 位 / 10 位访问号正则
    if (/^[OPQ][0-9][A-Z0-9]{3}[0-9]$/.test(s) || /^[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2}$/.test(s)) {
      return s
    }
  }
  return null
}

/**
 * 解析 AlphaFold DB v4/v6、AlphaFold 3、ColabFold 以及旧版 v2/v3 PAE JSON。
 */
export function parsePaeJson(raw: unknown, source: string): PaeMatrix {
  const root = Array.isArray(raw) ? raw[0] : raw
  if (!root || typeof root !== 'object') {
    throw new Error('无效的 PAE JSON 格式')
  }
  const obj = root as Record<string, unknown>

  // 1. 现代二维数组格式：predicted_aligned_error / pae
  const mat2d = (obj.predicted_aligned_error ?? obj.pae) as unknown
  if (Array.isArray(mat2d) && mat2d.length > 0 && Array.isArray(mat2d[0])) {
    const n = mat2d.length
    const values = new Float32Array(n * n)
    let maxFound = 0
    for (let r = 0; r < n; r++) {
      const row = mat2d[r] as number[]
      const off = r * n
      for (let c = 0; c < n; c++) {
        const v = Number(row[c]) || 0
        values[off + c] = v
        if (v > maxFound) maxFound = v
      }
    }
    const maxPae = typeof obj.max_predicted_aligned_error === 'number' && obj.max_predicted_aligned_error > 0
      ? obj.max_predicted_aligned_error
      : Math.max(30, maxFound)
    const rawChains = obj.token_chain_ids ?? obj.chain_ids
    const chainIds = Array.isArray(rawChains) && rawChains.length === n
      ? rawChains.map(c => String(c || 'A'))
      : undefined
    return { length: n, values, maxPae, source, chainIds }
  }

  // 2. 旧版 AFDB 扁平三数组格式：residue1 / residue2 / distance
  if (Array.isArray(obj.residue1) && Array.isArray(obj.residue2) && Array.isArray(obj.distance)) {
    const r1 = obj.residue1 as number[]
    const r2 = obj.residue2 as number[]
    const dist = obj.distance as number[]
    let n = 0
    for (let i = 0; i < r1.length; i++) {
      if (r1[i] > n) n = r1[i]
      if (r2[i] > n) n = r2[i]
    }
    if (n <= 0 || n > 8000) throw new Error('PAE 矩阵尺寸超出范围')
    const values = new Float32Array(n * n)
    let maxFound = 0
    const len = Math.min(r1.length, r2.length, dist.length)
    for (let i = 0; i < len; i++) {
      const ri = r1[i] - 1
      const ci = r2[i] - 1
      if (ri >= 0 && ri < n && ci >= 0 && ci < n) {
        const v = Number(dist[i]) || 0
        values[ri * n + ci] = v
        if (v > maxFound) maxFound = v
      }
    }
    const maxPae = typeof obj.max_predicted_aligned_error === 'number' && obj.max_predicted_aligned_error > 0
      ? obj.max_predicted_aligned_error
      : Math.max(30, maxFound)
    return { length: n, values, maxPae, source }
  }

  throw new Error('未识别的 PAE JSON 结构（需含 predicted_aligned_error 或 pae 二维数组）')
}

/** AlphaFold 官方 PAE 绿→浅绿→白 配色（0 Å 深绿 → 30 Å 纯白） */
export function paeColorRgb(err: number, maxPae = 30): [number, number, number] {
  const t = Math.max(0, Math.min(1, err / Math.max(1, maxPae)))
  // 0.0 -> (0, 77, 61)  |  0.35 -> (45, 157, 120)  |  0.7 -> (167, 227, 201)  |  1.0 -> (255, 255, 255)
  if (t <= 0.35) {
    const u = t / 0.35
    return [Math.round(45 * u), Math.round(77 + 80 * u), Math.round(61 + 59 * u)]
  }
  if (t <= 0.7) {
    const u = (t - 0.35) / 0.35
    return [Math.round(45 + 122 * u), Math.round(157 + 70 * u), Math.round(120 + 81 * u)]
  }
  const u = (t - 0.7) / 0.3
  return [Math.round(167 + 88 * u), Math.round(227 + 28 * u), Math.round(201 + 54 * u)]
}

/** 计算 PAE 矩形区块 [r1..r2] × [c1..c2] 的平均误差（Å） */
export function blockMeanPae(pae: PaeMatrix, r1: number, r2: number, c1: number, c2: number): number {
  const n = pae.length
  const loR = Math.max(0, Math.min(r1, r2))
  const hiR = Math.min(n - 1, Math.max(r1, r2))
  const loC = Math.max(0, Math.min(c1, c2))
  const hiC = Math.min(n - 1, Math.max(c1, c2))
  let sum = 0
  let cnt = 0
  // 超大矩阵下做步长抽样保证拖拽交互 60fps
  const stepR = Math.max(1, Math.floor((hiR - loR + 1) / 80))
  const stepC = Math.max(1, Math.floor((hiC - loC + 1) / 80))
  for (let r = loR; r <= hiR; r += stepR) {
    const off = r * n
    for (let c = loC; c <= hiC; c += stepC) {
      sum += pae.values[off + c]
      cnt++
    }
  }
  return cnt > 0 ? sum / cnt : 0
}

/**
 * 轻量化自动结构域划分：沿着对角线贪心扩张低 PAE 紧致块，过滤短于 minLen 的柔性片段。
 */
export function detectPaeDomains(pae: PaeMatrix, threshold = 6.5, minLen = 22): PaeDomain[] {
  const n = pae.length
  if (n < minLen) return n > 0 ? [{ start: 0, end: n - 1, meanPae: blockMeanPae(pae, 0, n - 1, 0, n - 1) }] : []
  const domains: PaeDomain[] = []
  let i = 0
  const win = 8
  while (i < n) {
    // 跳过局部自身 PAE 都很高的无序区
    const probeEnd = Math.min(n - 1, i + win)
    if (blockMeanPae(pae, i, probeEnd, i, probeEnd) > threshold * 1.15) {
      i += 4
      continue
    }
    const start = i
    let end = probeEnd
    // 贪心向右扩展：新加入的片段与当前域的交叉 PAE 低于阈值则并入
    while (end + 1 < n) {
      const nextEnd = Math.min(n - 1, end + 6)
      const cross1 = blockMeanPae(pae, start, end, end + 1, nextEnd)
      const cross2 = blockMeanPae(pae, end + 1, nextEnd, start, end)
      if ((cross1 + cross2) * 0.5 <= threshold) {
        end = nextEnd
      } else {
        break
      }
    }
    if (end - start + 1 >= minLen) {
      domains.push({ start, end, meanPae: blockMeanPae(pae, start, end, start, end) })
    }
    i = end + 1
  }
  return domains
}

/** 从服务端代理（含客户端直连兜底）拉取 AlphaFold PAE 矩阵 */
export async function fetchPaeForAccession(accession: string): Promise<PaeMatrix> {
  const acc = accession.trim().toUpperCase().replace(/^AF[-:]/, '').replace(/-F\d+.*$/, '')
  if (!/^[A-Z0-9]{6,10}$/.test(acc)) {
    throw new Error(`无效的 UniProt / AlphaFold 编号：${accession}`)
  }
  // 优先走本机代理路由（免 CORS + 热缓存）
  try {
    const res = await fetch(`/api/pae/${encodeURIComponent(acc)}`, { cache: 'no-store' })
    if (res.ok) {
      const json = await res.json()
      return parsePaeJson(json, `AF-${acc}`)
    }
  } catch { /* 回退直连 */ }

  // 客户端直连 AlphaFold DB 兜底
  for (const ver of ['v6', 'v4']) {
    try {
      const res = await fetch(`https://alphafold.ebi.ac.uk/files/AF-${acc}-F1-predicted_aligned_error_${ver}.json`)
      if (res.ok) {
        const json = await res.json()
        return parsePaeJson(json, `AF-${acc}`)
      }
    } catch { /* 继续下一版本 */ }
  }
  throw new Error(`未找到 ${acc} 的 AlphaFold PAE 数据，可点击「上传 JSON」加载本地 PAE 文件`)
}

/** 统一 PAE 结构域配色板（与 PAE 矩阵面板、命令行与 AI Agent 共用） */
export const PAE_DOMAIN_PALETTE = [
  '#0ea5e9',
  '#f59e0b',
  '#10b981',
  '#a855f7',
  '#f43f5e',
  '#14b8a6',
  '#3b82f6',
  '#f97316',
] as const

/** 按结构 ID 共享的 PAE 内存缓存（PAE 面板、CLI `pae` 命令与 Agent 工具共用，互不重复拉取） */
const sharedPaeCache = new Map<string, PaeMatrix>()
const cacheListeners = new Set<(structureId: string, mat: PaeMatrix) => void>()

export function getCachedPae(structureId: string): PaeMatrix | null {
  return sharedPaeCache.get(structureId) ?? null
}

export function setCachedPae(structureId: string, mat: PaeMatrix): void {
  sharedPaeCache.set(structureId, mat)
  for (const fn of cacheListeners) {
    try { fn(structureId, mat) } catch { /* 忽略订阅方异常 */ }
  }
}

export function subscribePaeCache(fn: (structureId: string, mat: PaeMatrix) => void): () => void {
  cacheListeners.add(fn)
  return () => { cacheListeners.delete(fn) }
}

export interface PaeInterDomainPair {
  from: number
  to: number
  meanPae: number
  relation: 'rigid' | 'moderate' | 'flexible'
}

/** 计算所有识别出的结构域两两之间的平均非对角 PAE（Å） */
export function computeInterDomainPae(pae: PaeMatrix, domains: PaeDomain[]): PaeInterDomainPair[] {
  const pairs: PaeInterDomainPair[] = []
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      const a = domains[i]
      const b = domains[j]
      const m1 = blockMeanPae(pae, a.start, a.end, b.start, b.end)
      const m2 = blockMeanPae(pae, b.start, b.end, a.start, a.end)
      const meanPae = Number(((m1 + m2) * 0.5).toFixed(2))
      const relation: PaeInterDomainPair['relation'] =
        meanPae < 6 ? 'rigid' : meanPae < 15 ? 'moderate' : 'flexible'
      pairs.push({ from: i + 1, to: j + 1, meanPae, relation })
    }
  }
  return pairs
}

export interface PaeChainSpan {
  chainId: string
  /** 0-based 起始残基索引（含） */
  start: number
  /** 0-based 结束残基索引（含） */
  end: number
  /** 链长（残基数） */
  length: number
}

export interface PaeChainInterfaceStat {
  chainA: string
  chainB: string
  spanA: PaeChainSpan
  spanB: PaeChainSpan
  /** 链间全块对称平均 PAE（Å） */
  meanPae: number
  /** 链间最小 PAE（Å，反映最紧密界面接触置信度） */
  minPae: number
  /** 界面核心平均 PAE（ipAE：低误差界面区 <10 Å 的均值，无则回退 minPae） */
  interfacePae: number
  /** 链间残基对中 PAE < 10 Å 的占比（0–100%） */
  lowErrorPct: number
  confidence: 'high' | 'medium' | 'low'
}

/**
 * 提取多链复合物（AF-Multimer / AlphaFold 3）的链边界区间：
 * 优先使用 PAE JSON 内嵌的 `token_chain_ids`，缺失时回落到当前 3D 结构的聚合物残基链号序列。
 */
export function extractPaeChains(pae: PaeMatrix, structureChainIds?: string[]): PaeChainSpan[] {
  const n = pae.length
  if (n <= 0) return []
  const rawIds =
    pae.chainIds && pae.chainIds.length === n
      ? pae.chainIds
      : structureChainIds && structureChainIds.length > 0
        ? structureChainIds
        : null
  if (!rawIds || rawIds.length === 0) return []

  const limit = Math.min(n, rawIds.length)
  const spans: PaeChainSpan[] = []
  let curChain = rawIds[0] || 'A'
  let start = 0
  for (let i = 1; i < limit; i++) {
    const ch = rawIds[i] || 'A'
    if (ch !== curChain) {
      spans.push({ chainId: curChain, start, end: i - 1, length: i - start })
      curChain = ch
      start = i
    }
  }
  spans.push({ chainId: curChain, start, end: limit - 1, length: limit - start })
  return spans
}

/**
 * 计算多链复合物所有链对 (A ↔ B) 的链间界面 PAE 评分统计（minPae / ipAE / meanPae / 低误差占比），
 * 按界面置信度（interfacePae 从低到高）排序。
 */
export function computeChainInterfacePae(pae: PaeMatrix, chains: PaeChainSpan[]): PaeChainInterfaceStat[] {
  if (chains.length < 2) return []
  const n = pae.length
  const stats: PaeChainInterfaceStat[] = []

  for (let i = 0; i < chains.length; i++) {
    for (let j = i + 1; j < chains.length; j++) {
      const a = chains[i]
      const b = chains[j]
      const stepA = Math.max(1, Math.floor(a.length / 96))
      const stepB = Math.max(1, Math.floor(b.length / 96))

      let sum = 0
      let cnt = 0
      let minVal = Infinity
      let lowSum = 0
      let lowCnt = 0

      for (let r = a.start; r <= a.end; r += stepA) {
        const offR = r * n
        for (let c = b.start; c <= b.end; c += stepB) {
          const v1 = pae.values[offR + c]
          const v2 = pae.values[c * n + r]
          const sym = (v1 + v2) * 0.5
          sum += sym
          cnt++
          if (sym < minVal) minVal = sym
          if (sym < 10) {
            lowSum += sym
            lowCnt++
          }
        }
      }

      const meanPae = cnt > 0 ? Number((sum / cnt).toFixed(2)) : pae.maxPae
      const minPae = Number.isFinite(minVal) ? Number(minVal.toFixed(2)) : pae.maxPae
      const interfacePae = lowCnt > 0 ? Number((lowSum / lowCnt).toFixed(2)) : minPae
      const lowErrorPct = cnt > 0 ? Number(((lowCnt / cnt) * 100).toFixed(1)) : 0
      const confidence: PaeChainInterfaceStat['confidence'] =
        minPae < 5 && interfacePae < 6.5
          ? 'high'
          : minPae < 10
            ? 'medium'
            : 'low'

      stats.push({
        chainA: a.chainId,
        chainB: b.chainId,
        spanA: a,
        spanB: b,
        meanPae,
        minPae,
        interfacePae,
        lowErrorPct,
        confidence,
      })
    }
  }

  stats.sort((x, y) => x.interfacePae - y.interfacePae || x.minPae - y.minPae)
  return stats
}

/**
 * 将 PAE 矩阵光栅化为正方形 PNG data URL（用于嵌入复合出版图 SVG，仅绘制像素热图，
 * 链边界线、结构域框与文字刻度在 SVG 侧以纯矢量叠加，确保无限缩放锐利）。
 */
export function renderPaeHeatmapDataUrl(pae: PaeMatrix, size = 256): string | undefined {
  if (typeof document === 'undefined' || pae.length <= 0) return undefined
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  const img = ctx.createImageData(size, size)
  const px = img.data
  const N = pae.length
  for (let py = 0; py < size; py++) {
    const r = Math.min(N - 1, Math.floor((py / size) * N))
    const rowOff = r * N
    for (let pxX = 0; pxX < size; pxX++) {
      const c = Math.min(N - 1, Math.floor((pxX / size) * N))
      const [R, G, B] = paeColorRgb(pae.values[rowOff + c], pae.maxPae)
      const idx = (py * size + pxX) * 4
      px[idx] = R
      px[idx + 1] = G
      px[idx + 2] = B
      px[idx + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL('image/png')
}

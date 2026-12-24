'use client'

// AlphaFold PAE (Predicted Aligned Error) 交互矩阵面板：
// - 自动识别 AlphaFold 结构并拉取 EBI PAE JSON（支持任意 UniProt 编号与本地 AF2/AF3/ColabFold JSON 上传）
// - 交互式 2D 热图：悬停十字准星读数 + 鼠标拖拽框选对角/非对角区块
// - 与 3D 视口 & 底部 SequenceBar 实时联动：框选即高亮选中，支持聚焦 3D、单/双色结构域染色、自动划域与 PNG 导出
import { useEffect, useMemo, useRef, useState } from 'react'
import { BookmarkPlus, Cpu, Crosshair, Download, Grid3x3, Loader2, MapPin, Palette, Sparkles, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { useAnnotationStore } from '@/lib/molecular/annotations'
import {
  blockMeanPae, computeChainInterfacePae, computeStructurePlddtSummary, detectAlphaFoldAccession,
  detectPaeDomainsAsync, estimateConfidenceFromPae, extractPaeChains, fetchPaeForAccession,
  getCachedPae, paeColorRgb, PAE_DOMAIN_PALETTE, parseConfidenceJson, parsePaeTextAsync,
  setCachedPae, subscribePaeCache, type PaeChainInterfaceStat, type PaeDomain, type PaeMatrix,
} from '@/lib/molecular/pae'
import { downloadDataUrl } from '@/lib/molecular/image-export'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { downloadSvg } from '@/lib/molecular/svg-export'
import { useI18n, tt } from '@/i18n'
import { SectionTitle } from '../LeftPanel'

const CANVAS_SIZE = 228
const DOMAIN_PALETTE = PAE_DOMAIN_PALETTE

interface BoxSel {
  r1: number
  r2: number
  c1: number
  c2: number
}

export function PaeMatrixSection() {
  const { t } = useI18n()
  const activeId = useMolStore(s => s.activeId)
  const structures = useMolStore(s => s.structures)
  const entry = structures.find(s => s.id === activeId) ?? null
  const data = activeId ? dataRegistry.get(activeId) : null

  const detectedAcc = useMemo(
    () => detectAlphaFoldAccession(entry?.name, entry?.meta.pdbId ?? undefined),
    [entry?.name, entry?.meta.pdbId],
  )

  // 提取当前活动结构的聚合物残基列表（与 PAE 0-based 残基索引对齐）
  const polymerResidues = useMemo(() => {
    if (!data) return []
    const out: number[] = []
    for (let ri = 0; ri < data.residues.length; ri++) {
      if (data.residues[ri].polymer) out.push(ri)
    }
    return out
  }, [data])

  const structureChainIds = useMemo(() => {
    if (!data || !polymerResidues.length) return undefined
    return polymerResidues.map(ri => data.residues[ri]?.chainId || 'A')
  }, [data, polymerResidues])

  const [accInput, setAccInput] = useState('')
  const [pae, setPae] = useState<PaeMatrix | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [box, setBox] = useState<BoxSel | null>(null)
  const [domains, setDomains] = useState<PaeDomain[]>([])
  const [hoverInfo, setHoverInfo] = useState<{ r: number; c: number; val: number } | null>(null)

  const chainSpans = useMemo(
    () => (pae ? extractPaeChains(pae, structureChainIds) : []),
    [pae, structureChainIds],
  )
  const chainInterfaces = useMemo(
    () => (pae && chainSpans.length >= 2 ? computeChainInterfacePae(pae, chainSpans) : []),
    [pae, chainSpans],
  )
  const plddtSummary = useMemo(
    () => (data && polymerResidues.length ? computeStructurePlddtSummary(data, polymerResidues) : null),
    [data, polymerResidues],
  )
  const effectiveConfidence = useMemo(
    () => (!pae ? null : pae.confidence ?? estimateConfidenceFromPae(pae, structureChainIds)),
    [pae, structureChainIds],
  )
  const chainLabelAt = (idx: number): string => {
    if (chainSpans.length < 2) return ''
    for (const sp of chainSpans) {
      if (idx >= sp.start && idx <= sp.end) return `${sp.chainId}:`
    }
    return ''
  }

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const dragAnchor = useRef<{ r: number; c: number } | null>(null)

  // 切换结构时恢复缓存或自动拉取 AlphaFold PAE
  useEffect(() => {
    setBox(null)
    setDomains([])
    setHoverInfo(null)
    setError(null)
    setAccInput(detectedAcc ?? '')
    if (!activeId) {
      setPae(null)
      return
    }
    const unsub = subscribePaeCache((sid, mat) => {
      if (sid === activeId) {
        setPae(mat)
        setError(null)
      }
    })
    const cached = getCachedPae(activeId)
    if (cached) {
      setPae(cached)
      return unsub
    }
    setPae(null)
    if (!detectedAcc) return unsub
    let cancelled = false
    setLoading(true)
    void fetchPaeForAccession(detectedAcc)
      .then(mat => {
        if (cancelled) return
        setCachedPae(activeId, mat)
        setPae(mat)
      })
      .catch(e => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true; unsub() }
  }, [activeId, detectedAcc])

  // 将 PAE 0-based 残基区间映射为 3D 原子索引数组
  const indicesForRange = (lo: number, hi: number): number[] => {
    if (!data || !polymerResidues.length) return []
    const a = Math.max(0, Math.min(lo, hi))
    const b = Math.min(polymerResidues.length - 1, Math.max(lo, hi))
    const out: number[] = []
    for (let k = a; k <= b; k++) {
      const r = data.residues[polymerResidues[k]]
      if (!r) continue
      for (let i = r.start; i < r.end; i++) out.push(i)
    }
    return out
  }

  // 把框选区域同步到 3D 视口 + SequenceBar
  const selectBoxIn3D = (b: BoxSel) => {
    if (!activeId) return
    const loR = Math.min(b.r1, b.r2), hiR = Math.max(b.r1, b.r2)
    const loC = Math.min(b.c1, b.c2), hiC = Math.max(b.c1, b.c2)
    const idxSet = new Set<number>(indicesForRange(loR, hiR))
    for (const i of indicesForRange(loC, hiC)) idxSet.add(i)
    const merged = Array.from(idxSet)
    if (!merged.length) return
    useMolStore.getState().setActive(activeId)
    useMolStore.getState().setSelection(activeId, merged)
  }

  // 绘制 2D PAE 热图 + 框选高亮 + 自动域边界
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv || !pae) return
    const ctx = cv.getContext('2d')
    if (!ctx) return
    const N = pae.length
    const img = ctx.createImageData(CANVAS_SIZE, CANVAS_SIZE)
    const px = img.data
    for (let py = 0; py < CANVAS_SIZE; py++) {
      const r = Math.min(N - 1, Math.floor((py / CANVAS_SIZE) * N))
      const rowOff = r * N
      for (let pxX = 0; pxX < CANVAS_SIZE; pxX++) {
        const c = Math.min(N - 1, Math.floor((pxX / CANVAS_SIZE) * N))
        const [R, G, B] = paeColorRgb(pae.values[rowOff + c], pae.maxPae)
        const idx = (py * CANVAS_SIZE + pxX) * 4
        px[idx] = R
        px[idx + 1] = G
        px[idx + 2] = B
        px[idx + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)

    // 轻微对角参考线
    ctx.strokeStyle = 'rgba(15,23,42,0.16)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(CANVAS_SIZE, CANVAS_SIZE)
    ctx.stroke()

    // 多链复合物（Multimer / AF3）链边界分割线与链标签
    if (chainSpans.length >= 2) {
      ctx.save()
      for (let i = 1; i < chainSpans.length; i++) {
        const pos = Math.round((chainSpans[i].start / N) * CANVAS_SIZE) + 0.5
        // 白色微描边 + 深色边界线，保证在深绿与纯白区域都清晰可见
        ctx.strokeStyle = 'rgba(255,255,255,0.75)'
        ctx.lineWidth = 2.4
        ctx.beginPath()
        ctx.moveTo(pos, 0); ctx.lineTo(pos, CANVAS_SIZE)
        ctx.moveTo(0, pos); ctx.lineTo(CANVAS_SIZE, pos)
        ctx.stroke()

        ctx.strokeStyle = 'rgba(15,23,42,0.82)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(pos, 0); ctx.lineTo(pos, CANVAS_SIZE)
        ctx.moveTo(0, pos); ctx.lineTo(CANVAS_SIZE, pos)
        ctx.stroke()
      }
      // 在每条链的对角块左上角绘制紧凑链 ID 徽标
      ctx.font = '700 9px ui-monospace, SFMono-Regular, monospace'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      for (const sp of chainSpans) {
        const spanPx = (sp.length / N) * CANVAS_SIZE
        if (spanPx < 14) continue
        const x0 = (sp.start / N) * CANVAS_SIZE + 3
        const y0 = (sp.start / N) * CANVAS_SIZE + 3
        const label = sp.chainId.slice(0, 3)
        const tw = ctx.measureText(label).width
        ctx.fillStyle = 'rgba(15,23,42,0.72)'
        ctx.fillRect(x0 - 1.5, y0 - 1, tw + 4, 11)
        ctx.fillStyle = '#f8fafc'
        ctx.fillText(label, x0 + 0.5, y0 + 0.5)
      }
      ctx.restore()
    }

    // 自动识别的结构域虚线框
    if (domains.length > 0) {
      ctx.save()
      ctx.setLineDash([3, 2])
      ctx.lineWidth = 1.25
      domains.forEach((d, idx) => {
        const x = (d.start / N) * CANVAS_SIZE
        const w = Math.max(2, ((d.end - d.start + 1) / N) * CANVAS_SIZE)
        ctx.strokeStyle = DOMAIN_PALETTE[idx % DOMAIN_PALETTE.length]
        ctx.strokeRect(x, x, w, w)
      })
      ctx.restore()
    }

    // 用户当前框选区块
    if (box) {
      const loR = Math.min(box.r1, box.r2), hiR = Math.max(box.r1, box.r2)
      const loC = Math.min(box.c1, box.c2), hiC = Math.max(box.c1, box.c2)
      const x = (loC / N) * CANVAS_SIZE
      const y = (loR / N) * CANVAS_SIZE
      const w = Math.max(2, ((hiC - loC + 1) / N) * CANVAS_SIZE)
      const h = Math.max(2, ((hiR - loR + 1) / N) * CANVAS_SIZE)
      ctx.fillStyle = 'rgba(14, 165, 233, 0.22)'
      ctx.fillRect(x, y, w, h)
      ctx.strokeStyle = '#0284c7'
      ctx.lineWidth = 1.6
      ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1)
    }

    // 悬停十字准星
    if (hoverInfo) {
      const hx = ((hoverInfo.c + 0.5) / N) * CANVAS_SIZE
      const hy = ((hoverInfo.r + 0.5) / N) * CANVAS_SIZE
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.45)'
      ctx.lineWidth = 0.8
      ctx.beginPath()
      ctx.moveTo(hx, 0); ctx.lineTo(hx, CANVAS_SIZE)
      ctx.moveTo(0, hy); ctx.lineTo(CANVAS_SIZE, hy)
      ctx.stroke()
    }
  }, [pae, box, domains, hoverInfo, chainSpans])

  const coordFromEvent = (e: React.PointerEvent<HTMLCanvasElement>): { r: number; c: number } | null => {
    if (!pae || !canvasRef.current) return null
    const rect = canvasRef.current.getBoundingClientRect()
    const nx = Math.max(0, Math.min(0.9999, (e.clientX - rect.left) / Math.max(1, rect.width)))
    const ny = Math.max(0, Math.min(0.9999, (e.clientY - rect.top) / Math.max(1, rect.height)))
    return {
      r: Math.floor(ny * pae.length),
      c: Math.floor(nx * pae.length),
    }
  }

  const handleFetch = async () => {
    const q = accInput.trim()
    if (!q || !activeId) return
    setLoading(true)
    setError(null)
    try {
      const mat = await fetchPaeForAccession(q)
      setCachedPae(activeId, mat)
      setPae(mat)
      setBox(null)
      setDomains([])
      toast.success(tt({ zh: `已加载 ${mat.source} PAE 矩阵（${mat.length}×${mat.length}）`, en: `Loaded ${mat.source} PAE matrix (${mat.length}×${mat.length})` }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      toast.error(msg)
    } finally {
      setLoading(false)
    }
  }

  const handleUploadFiles = async (fileList: FileList) => {
    if (!activeId || fileList.length === 0) return
    setLoading(true)
    setError(null)
    try {
      let nextPae: PaeMatrix | null = pae
      let mergedConf: ReturnType<typeof parseConfidenceJson> = null
      let loadedPae = false
      for (const file of Array.from(fileList)) {
        const text = await file.text()
        const lower = file.name.toLowerCase()
        // 优先尝试独立置信度文件（AF3 summary_confidences.json / Boltz confidence_*.json）
        if (lower.includes('summary_confidence') || lower.includes('confidence_') || lower.includes('scores')) {
          try {
            const c = parseConfidenceJson(JSON.parse(text) as unknown)
            if (c) { mergedConf = c; continue }
          } catch { /* 继续按 PAE 解析 */ }
        }
        try {
          const mat = await parsePaeTextAsync(text, file.name.replace(/\.json$/i, ''), structureChainIds)
          nextPae = mat
          loadedPae = true
        } catch (paeErr) {
          const c = parseConfidenceJson(JSON.parse(text) as unknown)
          if (c) {
            mergedConf = c
          } else {
            throw paeErr
          }
        }
      }
      if (nextPae && mergedConf) {
        nextPae = { ...nextPae, confidence: mergedConf }
      }
      if (!nextPae) {
        throw new Error(tt({ zh: '请先加载 PAE 矩阵文件（或与 summary_confidences.json 一起上传）', en: 'Load a PAE JSON first (or upload together with summary_confidences.json)' }))
      }
      setCachedPae(activeId, nextPae)
      setPae(nextPae)
      if (loadedPae) { setBox(null); setDomains([]) }
      const modeTag = nextPae.computedInWorker ? ` · Worker ${nextPae.parseMs ?? 0}ms` : ''
      toast.success(tt({
        zh: loadedPae
          ? `已导入 PAE（${nextPae.length}×${nextPae.length}${modeTag}）${mergedConf ? ' + 置信度摘要' : ''}`
          : `已合并 AF3/Boltz 置信度摘要（ipTM ${mergedConf?.iptm?.toFixed(2) ?? '—'} · pTM ${mergedConf?.ptm.toFixed(2) ?? '—'}）`,
        en: loadedPae
          ? `Imported PAE (${nextPae.length}×${nextPae.length}${modeTag})${mergedConf ? ' + confidence summary' : ''}`
          : `Merged AF3/Boltz confidence summary (ipTM ${mergedConf?.iptm?.toFixed(2) ?? '—'} · pTM ${mergedConf?.ptm.toFixed(2) ?? '—'})`,
      }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : tt({ zh: 'PAE / 置信度 JSON 解析失败', en: 'Failed to parse PAE / confidence JSON' }))
    } finally {
      setLoading(false)
    }
  }

  const handleAutoDomains = async () => {
    if (!pae) return
    setLoading(true)
    try {
      const res = await detectPaeDomainsAsync(pae, 6.5, Math.min(22, Math.max(10, Math.floor(pae.length * 0.08))))
      setDomains(res.domains)
      if (!res.domains.length) {
        toast.info(tt({ zh: '未检测到明显的低误差刚性域（整体可能较柔性）', en: 'No compact low-PAE domains detected' }))
      } else {
        toast.success(tt({
          zh: `自动识别 ${res.domains.length} 个低误差结构域（${res.inWorker ? 'Worker' : 'Main'} · ${res.elapsedMs}ms）`,
          en: `Detected ${res.domains.length} compact low-PAE domain(s) (${res.inWorker ? 'Worker' : 'Main'} · ${res.elapsedMs}ms)`,
        }))
      }
    } finally {
      setLoading(false)
    }
  }

  const pinBoxToReview = () => {
    if (!activeId || !box || !boxStats) return
    selectBoxIn3D(box)
    const sel = useMolStore.getState().selection
    if (sel.structureId && sel.indices.length) {
      engineRef.current?.fitView([{ structureId: sel.structureId, indices: sel.indices }])}
    const spanLabel = boxStats.isDiagonal
      ? `Domain ${boxStats.loR + 1}-${boxStats.hiR + 1}`
      : `PAE ${boxStats.loR + 1}-${boxStats.hiR + 1} × ${boxStats.loC + 1}-${boxStats.hiC + 1}`
    const category = boxStats.mean >= 15 ? 'issue' : boxStats.mean < 5 ? 'hotspot' : 'refine'
    const severity = boxStats.mean >= 15 ? 'P0' : boxStats.mean >= 8 ? 'P1' : 'info'
    const pin = useAnnotationStore.getState().addPinFromCurrent({
      title: `${spanLabel} (PAE ${boxStats.mean.toFixed(1)}Å)`,
      body: `AF3/PAE mean=${boxStats.mean.toFixed(1)} Å${boxStats.localPlddt !== null ? ` · local pLDDT=${boxStats.localPlddt.toFixed(1)}` : ''}`,
      category,
      severity,
    })
    if (pin) {
      toast.success(tt({ zh: `已钉入 3D 评审便签：${spanLabel}`, en: `Pinned PAE region to 3D Review: ${spanLabel}` }))
    }
  }

  const pinInterfaceToReview = (item: PaeChainInterfaceStat) => {
    if (!activeId) return
    const next = { r1: item.spanA.start, r2: item.spanA.end, c1: item.spanB.start, c2: item.spanB.end }
    setBox(next)
    selectBoxIn3D(next)
    const sel = useMolStore.getState().selection
    if (sel.structureId && sel.indices.length) {
      engineRef.current?.fitView([{ structureId: sel.structureId, indices: sel.indices }])
    }
    const pin = useAnnotationStore.getState().addPinFromCurrent({
      title: `Interface ${item.chainA}↔${item.chainB} (ipAE ${item.interfacePae.toFixed(1)}Å)`,
      body: `ipAE=${item.interfacePae.toFixed(1)} Å · minPAE=${item.minPae.toFixed(1)} Å${item.iptm != null ? ` · ipTM=${item.iptm.toFixed(2)}` : ''} · <10Å=${item.lowErrorPct}%`,
      category: item.confidence === 'low' ? 'issue' : item.confidence === 'high' ? 'approved' : 'refine',
      severity: item.confidence === 'low' ? 'P0' : item.confidence === 'medium' ? 'P1' : 'info',
    })
    if (pin) {
      toast.success(tt({ zh: `已将界面 ${item.chainA}↔${item.chainB} 钉入 3D 评审`, en: `Pinned interface ${item.chainA}↔${item.chainB} to 3D Review` }))
    }
  }

  const colorAllDomainsIn3D = () => {
    if (!activeId || !domains.length) return
    const store = useMolStore.getState()
    store.setActive(activeId)
    domains.forEach((d, idx) => {
      const idxs = indicesForRange(d.start, d.end)
      if (!idxs.length) return
      store.setSelection(activeId, idxs)
      store.applyColor(DOMAIN_PALETTE[idx % DOMAIN_PALETTE.length])
    })
    toast.success(tt({ zh: `已为 ${domains.length} 个结构域在 3D 中分色`, en: `Colored ${domains.length} detected domains in 3D` }))
  }

  const sync3DPlddt = () => {
    if (!activeId || !entry) return
    const store = useMolStore.getState()
    const reps = entry.reps.filter(r => r.visible && (r.type === 'cartoon' || r.type === 'putty' || r.type === 'surface'))
    if (reps.length) {
      for (const r of reps) store.updateRep(activeId, r.id, { colorScheme: 'bfactor' })
    } else {
      store.applyColor('bfactor')
    }
    toast.success(tt({ zh: '已将 3D 视口切换为 pLDDT / B-factor 着色', en: 'Switched 3D view to pLDDT / B-factor coloring' }))
  }

  const exportPaePng = () => {
    if (!pae) return
    const pad = 42
    const grid = 600
    const off = document.createElement('canvas')
    off.width = grid + pad * 2
    off.height = grid + pad * 2 + 24
    const ctx = off.getContext('2d')
    if (!ctx) return
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, off.width, off.height)

    // 高清热图
    const tmp = document.createElement('canvas')
    tmp.width = grid
    tmp.height = grid
    const tctx = tmp.getContext('2d')
    if (tctx) {
      const img = tctx.createImageData(grid, grid)
      const N = pae.length
      for (let py = 0; py < grid; py++) {
        const r = Math.min(N - 1, Math.floor((py / grid) * N))
        const rowOff = r * N
        for (let pxX = 0; pxX < grid; pxX++) {
          const c = Math.min(N - 1, Math.floor((pxX / grid) * N))
          const [R, G, B] = paeColorRgb(pae.values[rowOff + c], pae.maxPae)
          const idx = (py * grid + pxX) * 4
          img.data[idx] = R; img.data[idx + 1] = G; img.data[idx + 2] = B; img.data[idx + 3] = 255
        }
      }
      tctx.putImageData(img, 0, 0)
      ctx.drawImage(tmp, pad, pad)
    }

    // 多链复合物链边界分割线与链标签（同步进入高清 PNG 导出）
    if (chainSpans.length >= 2) {
      const N = pae.length
      ctx.save()
      for (let i = 1; i < chainSpans.length; i++) {
        const pos = pad + (chainSpans[i].start / N) * grid
        ctx.strokeStyle = 'rgba(255,255,255,0.85)'
        ctx.lineWidth = 3
        ctx.beginPath()
        ctx.moveTo(pos, pad); ctx.lineTo(pos, pad + grid)
        ctx.moveTo(pad, pos); ctx.lineTo(pad + grid, pos)
        ctx.stroke()

        ctx.strokeStyle = '#0f172a'
        ctx.lineWidth = 1.4
        ctx.beginPath()
        ctx.moveTo(pos, pad); ctx.lineTo(pos, pad + grid)
        ctx.moveTo(pad, pos); ctx.lineTo(pad + grid, pos)
        ctx.stroke()
      }
      ctx.font = '700 12px ui-monospace, SFMono-Regular, monospace'
      ctx.fillStyle = '#0f172a'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      for (const sp of chainSpans) {
        const mid = pad + ((sp.start + sp.end + 1) * 0.5 / N) * grid
        ctx.fillText(sp.chainId, mid, pad - 10)
        ctx.fillText(sp.chainId, pad - 12, mid)
      }
      ctx.restore()
    }

    // 边框与刻度
    ctx.strokeStyle = '#334155'
    ctx.lineWidth = 1.5
    ctx.strokeRect(pad, pad, grid, grid)
    ctx.fillStyle = '#0f172a'
    ctx.font = '700 14px ui-sans-serif, system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(`AlphaFold PAE — ${pae.source} (${pae.length} res${chainSpans.length >= 2 ? `, ${chainSpans.length} chains` : ''})`, off.width / 2, 20)
    ctx.font = '11px ui-monospace, SFMono-Regular, monospace'
    ctx.fillText('Scored residue (0 → 30 Å: dark green → white)', off.width / 2, pad + grid + 34)

    downloadDataUrl(off.toDataURL('image/png'), `${pae.source}-PAE.png`)
    toast.success(tt({ zh: 'PAE 热图已导出为高清 PNG', en: 'PAE heatmap exported as HD PNG' }))
  }

  const exportCompositeFigure = () => {
    if (!pae || !data) return
    const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? undefined
    const fig = buildCompositeFigureSvg(data, {
      title: `${entry?.name ?? pae.source} — Structural & PAE Domain Analysis`,
      viewportImage,
      pae,
    })
    downloadSvg(fig.svg, `${pae.source}-4panel-PAE`)
    toast.success(tt({ zh: '已导出 4 面板 PAE 出版级矢量图（SVG）', en: 'Exported 4-panel PAE publication SVG' }))
  }

  // 当前框选统计（含区域局部 pLDDT 均值）
  const boxStats = useMemo(() => {
    if (!pae || !box) return null
    const loR = Math.min(box.r1, box.r2), hiR = Math.max(box.r1, box.r2)
    const loC = Math.min(box.c1, box.c2), hiC = Math.max(box.c1, box.c2)
    const mean = blockMeanPae(pae, loR, hiR, loC, hiC)
    const overlap = Math.max(0, Math.min(hiR, hiC) - Math.max(loR, loC) + 1)
    const minSpan = Math.min(hiR - loR + 1, hiC - loC + 1)
    const isDiagonal = overlap / Math.max(1, minSpan) > 0.5
    let localPlddt: number | null = null
    if (data && polymerResidues.length) {
      const resSet = new Set<number>()
      for (let k = loR; k <= Math.min(hiR, polymerResidues.length - 1); k++) resSet.add(polymerResidues[k])
      for (let k = loC; k <= Math.min(hiC, polymerResidues.length - 1); k++) resSet.add(polymerResidues[k])
      const sub = computeStructurePlddtSummary(data, Array.from(resSet))
      localPlddt = sub?.mean ?? null
    }
    return { loR, hiR, loC, hiC, mean, isDiagonal, localPlddt }
  }, [pae, box, data, polymerResidues])

  if (!activeId || !data) return null

  return (
    <div className="space-y-2 border-t border-border/60 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <SectionTitle>
          <span className="flex items-center gap-1.5">
            <Grid3x3 className="h-3 w-3 text-emerald-500" />
            {t({ zh: 'AF3 / Boltz / PAE 评估台', en: 'AF3 / Boltz / PAE Workbench' })}
          </span>
        </SectionTitle>
        {pae && (
          <div className="flex items-center gap-1">
            {pae.computedInWorker && (
              <span
                title={t({ zh: '由 WebWorker 后台线程零阻塞解析', en: 'Parsed off-thread in WebWorker pool' })}
                className="flex items-center gap-0.5 rounded bg-violet-500/12 px-1 py-0.5 font-mono text-[8.5px] font-semibold text-violet-600 dark:text-violet-300"
              >
                <Cpu className="h-2.5 w-2.5" />
                {pae.parseMs ?? 0}ms
              </span>
            )}
            {chainSpans.length >= 2 && (
              <span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-sky-600 dark:text-sky-400">
                {t({ zh: `${chainSpans.length} 链`, en: `${chainSpans.length} chains` })}
              </span>
            )}
            <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-600 dark:text-emerald-400">
              {pae.length}×{pae.length}
            </span>
          </div>
        )}
      </div>

      {/* 拉取 / 上传控制栏 */}
      <div className="flex items-center gap-1">
        <input
          value={accInput}
          onChange={e => setAccInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void handleFetch() }}
          placeholder={t({ zh: 'UniProt 编号（如 P69905）', en: 'UniProt ID (e.g. P69905)' })}
          className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[11px] outline-none transition focus:border-primary/50"
        />
        <button
          type="button"
          disabled={loading || !accInput.trim()}
          onClick={() => void handleFetch()}
          className="flex h-7 shrink-0 items-center gap-1 rounded-md bg-primary px-2 text-[10px] font-semibold text-primary-foreground transition hover:opacity-90 disabled:opacity-45"
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : t({ zh: '拉取', en: 'Fetch' })}
        </button>
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
          title={t({ zh: '上传本地 AF3 / Boltz / Chai-1 / AF2 PAE JSON（可多选同时导入 summary_confidences.json）', en: 'Upload AF3 / Boltz / Chai-1 / AF2 PAE JSON (multi-select supported with summary_confidences.json)' })}
        >
          <Upload className="h-3 w-3" />
          JSON
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json"
          multiple
          className="hidden"
          onChange={e => {
            if (e.target.files?.length) void handleUploadFiles(e.target.files)
            e.target.value = ''
          }}
        />
      </div>

      {error && (
        <p className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-relaxed text-amber-700 dark:text-amber-300">
          {error}
        </p>
      )}

      {!pae && !loading && !error && (
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          {t({
            zh: '加载 AlphaFold 结构（如 load AF-P69905）将自动拉取 PAE；也可输入任意 UniProt 编号或上传本地 PAE JSON，拖拽框选结构域并与 3D/序列条联动。',
            en: 'Loading an AlphaFold model (e.g. load AF-P69905) auto-fetches PAE; or enter any UniProt ID / upload local PAE JSON to box-select domains linked with 3D & SequenceBar.',
          })}
        </p>
      )}

      {pae && (
        <div className="space-y-2 rounded-lg border border-border/80 bg-muted/20 p-2">
          {/* AF3 / Boltz / Chai-1 置信度 KPI 条 + pLDDT 分布条 */}
          {effectiveConfidence && (
            <div className="space-y-1.5 rounded-md border border-border/70 bg-background/80 p-1.5">
              <div className="grid grid-cols-4 gap-1 text-center">
                <div className="rounded bg-muted/40 px-1 py-1">
                  <div className="text-[8px] uppercase text-muted-foreground">Rank</div>
                  <div className="font-mono text-[10.5px] font-bold text-foreground">{effectiveConfidence.rankingScore.toFixed(2)}</div>
                </div>
                <div className="rounded bg-muted/40 px-1 py-1">
                  <div className="text-[8px] uppercase text-muted-foreground">ipTM</div>
                  <div className={`font-mono text-[10.5px] font-bold ${effectiveConfidence.iptm === null ? 'text-muted-foreground' : effectiveConfidence.iptm >= 0.75 ? 'text-emerald-600 dark:text-emerald-400' : effectiveConfidence.iptm >= 0.5 ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'}`}>
                    {effectiveConfidence.iptm !== null ? effectiveConfidence.iptm.toFixed(2) : '—'}
                  </div>
                </div>
                <div className="rounded bg-muted/40 px-1 py-1">
                  <div className="text-[8px] uppercase text-muted-foreground">pTM</div>
                  <div className="font-mono text-[10.5px] font-bold text-foreground">{effectiveConfidence.ptm.toFixed(2)}</div>
                </div>
                <div className="rounded bg-muted/40 px-1 py-1">
                  <div className="text-[8px] uppercase text-muted-foreground">pLDDT</div>
                  <div className="font-mono text-[10.5px] font-bold text-sky-600 dark:text-sky-400">
                    {plddtSummary ? plddtSummary.mean.toFixed(1) : '—'}
                  </div>
                </div>
              </div>
              {plddtSummary && (
                <div className="space-y-0.5">
                  <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div style={{ width: `${plddtSummary.veryHighPct}%`, backgroundColor: '#0053d6' }} title={`>90: ${plddtSummary.veryHighPct}%`} />
                    <div style={{ width: `${plddtSummary.confidentPct}%`, backgroundColor: '#65cbf3' }} title={`70-90: ${plddtSummary.confidentPct}%`} />
                    <div style={{ width: `${plddtSummary.lowPct}%`, backgroundColor: '#ffdb13' }} title={`50-70: ${plddtSummary.lowPct}%`} />
                    <div style={{ width: `${plddtSummary.veryLowPct}%`, backgroundColor: '#ff7d45' }} title={`<50: ${plddtSummary.veryLowPct}%`} />
                  </div>
                  <div className="flex items-center justify-between text-[8px] text-muted-foreground">
                    <span>&gt;90: {plddtSummary.veryHighPct}% · 70–90: {plddtSummary.confidentPct}%</span>
                    <span className="font-mono">
                      {effectiveConfidence.estimated ? t({ zh: 'PAE估算', en: 'Est.' }) : effectiveConfidence.sourceKind.toUpperCase()}
                      {effectiveConfidence.hasClash ? ' · Clash!' : ''}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* 热图画布 + 色标 */}
          <div className="flex flex-col items-center">
            <canvas
              ref={canvasRef}
              width={CANVAS_SIZE}
              height={CANVAS_SIZE}
              onPointerDown={e => {
                if (e.button !== 0) return
                const pt = coordFromEvent(e)
                if (!pt) return
                try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
                dragAnchor.current = pt
                const next = { r1: pt.r, r2: pt.r, c1: pt.c, c2: pt.c }
                setBox(next)
              }}
              onPointerMove={e => {
                const pt = coordFromEvent(e)
                if (!pt) return
                setHoverInfo({ r: pt.r, c: pt.c, val: pae.values[pt.r * pae.length + pt.c] })
                if (dragAnchor.current) {
                  setBox({ r1: dragAnchor.current.r, r2: pt.r, c1: dragAnchor.current.c, c2: pt.c })
                }
              }}
              onPointerUp={() => {
                if (!dragAnchor.current) return
                dragAnchor.current = null
                if (box) selectBoxIn3D(box)
              }}
              onPointerLeave={() => {
                if (!dragAnchor.current) setHoverInfo(null)
              }}
              className="h-[228px] w-[228px] cursor-crosshair rounded border border-border shadow-xs"
            />

            {/* 色标与悬停读数 */}
            <div className="mt-1.5 flex w-[228px] items-center justify-between gap-2 text-[9.5px] text-muted-foreground">
              <div className="flex items-center gap-1">
                <span className="font-mono">0Å</span>
                <span
                  className="h-2 w-16 rounded-full border border-border/60"
                  style={{ background: 'linear-gradient(90deg, #004d3d 0%, #2d9d78 35%, #a7e3c9 70%, #ffffff 100%)' }}
                />
                <span className="font-mono">{Math.round(pae.maxPae)}Å</span>
              </div>
              <span className="truncate font-mono tabular-nums">
                {hoverInfo
                  ? `${chainLabelAt(hoverInfo.r)}#${hoverInfo.r + 1}×${chainLabelAt(hoverInfo.c)}#${hoverInfo.c + 1} · ${hoverInfo.val.toFixed(1)}Å`
                  : t({ zh: '拖拽框选结构域', en: 'Drag to select' })}
              </span>
            </div>
          </div>

          {/* 框选区块读数与 3D 联动操作 */}
          {boxStats && (
            <div className="space-y-1.5 rounded-md border border-sky-500/35 bg-sky-500/[0.06] p-2 text-[10px]">
              <div className="flex items-center justify-between gap-1">
                <span className="font-mono font-semibold text-foreground">
                  {boxStats.isDiagonal
                    ? t({ zh: `结构域 ${boxStats.loR + 1}–${boxStats.hiR + 1}`, en: `Domain ${boxStats.loR + 1}–${boxStats.hiR + 1}` })
                    : `${boxStats.loR + 1}–${boxStats.hiR + 1} × ${boxStats.loC + 1}–${boxStats.hiC + 1}`}
                </span>
                <div className="flex items-center gap-1">
                  {boxStats.localPlddt !== null && (
                    <span className="rounded bg-sky-500/15 px-1 py-0.5 font-mono text-[8.5px] font-semibold text-sky-700 dark:text-sky-300">
                      pLDDT {boxStats.localPlddt.toFixed(0)}
                    </span>
                  )}
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-bold ${
                      boxStats.mean < 5
                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                        : boxStats.mean < 15
                          ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                          : 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    PAE {boxStats.mean.toFixed(1)} Å
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => {
                    selectBoxIn3D(box!)
                    const sel = useMolStore.getState().selection
                    if (sel.structureId && sel.indices.length) {
                      engineRef.current?.fitView([{ structureId: sel.structureId, indices: sel.indices }])
                    }
                  }}
                  className="flex h-6 items-center gap-1 rounded border border-border bg-background px-1.5 text-[10px] font-medium transition hover:bg-accent"
                >
                  <Crosshair className="h-3 w-3" />
                  {t({ zh: '聚焦 3D', en: 'Focus 3D' })}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const store = useMolStore.getState()
                    store.setActive(activeId)
                    if (boxStats.isDiagonal) {
                      const idxs = indicesForRange(boxStats.loR, boxStats.hiR)
                      store.setSelection(activeId, idxs)
                      store.applyColor('#0ea5e9')
                      toast.success(tt({ zh: `已为结构域 ${boxStats.loR + 1}–${boxStats.hiR + 1} 上色`, en: `Colored domain ${boxStats.loR + 1}–${boxStats.hiR + 1}` }))
                    } else {
                      const idxA = indicesForRange(boxStats.loR, boxStats.hiR)
                      const idxB = indicesForRange(boxStats.loC, boxStats.hiC)
                      store.setSelection(activeId, idxA)
                      store.applyColor('#38bdf8')
                      store.setSelection(activeId, idxB)
                      store.applyColor('#fb923c')
                      selectBoxIn3D(box!)
                      toast.success(tt({ zh: '已用蓝/橙双色高亮两个交互结构域', en: 'Highlighted the two domains in sky-blue & amber' }))
                    }
                  }}
                  className="flex h-6 items-center gap-1 rounded border border-primary/35 bg-primary/10 px-1.5 text-[10px] font-medium text-primary transition hover:bg-primary/18"
                >
                  <Palette className="h-3 w-3" />
                  {boxStats.isDiagonal ? t({ zh: '染结构域', en: 'Color domain' }) : t({ zh: '双色对比域', en: '2-Tone domains' })}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const sel = useMolStore.getState().selection
                    if (!sel.indices.length) return
                    const nm = `pae_${boxStats.loR + 1}_${boxStats.hiR + 1}`
                    useMolStore.getState().saveNamedSelection(nm, sel.indices, activeId)
                    toast.success(tt({ zh: `已保存到选择库：${nm}`, en: `Saved to selection library: ${nm}` }))
                  }}
                  className="flex h-6 items-center gap-1 rounded border border-border bg-background px-1.5 text-[10px] font-medium transition hover:bg-accent"
                >
                  <BookmarkPlus className="h-3 w-3" />
                  {t({ zh: '存选区', en: 'Save' })}
                </button>
                <button
                  type="button"
                  onClick={pinBoxToReview}
                  title={t({ zh: '一键将当前 PAE 区块与置信度钉入 3D 评审便签', en: 'Pin this PAE block to 3D Review annotations' })}
                  className="flex h-6 items-center gap-1 rounded border border-rose-500/35 bg-rose-500/10 px-1.5 text-[10px] font-medium text-rose-700 transition hover:bg-rose-500/20 dark:text-rose-300"
                >
                  <MapPin className="h-3 w-3" />
                  {t({ zh: '钉评审', en: 'Pin' })}
                </button>
              </div>
            </div>
          )}

          {/* 快捷工具行：自动划域 / 3D pLDDT / 导出 PNG */}
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => void handleAutoDomains()}
              className="flex h-6 items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/18 dark:text-emerald-300"
            >
              <Sparkles className="h-3 w-3" />
              {t({ zh: '自动划域', en: 'Auto domains' })}
            </button>
            <button
              type="button"
              onClick={sync3DPlddt}
              className="flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium transition hover:bg-accent"
            >
              <Palette className="h-3 w-3 text-sky-500" />
              {t({ zh: '3D pLDDT', en: '3D pLDDT' })}
            </button>
            <button
              type="button"
              onClick={exportCompositeFigure}
              className="ml-auto flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/18"
              title={t({ zh: '导出包含 3D 视口、PAE 热图、拉氏图与量化摘要的 1120×760 出版级 4 面板矢量 SVG', en: 'Export 1120×760 4-panel publication SVG (3D view + PAE heatmap + Ramachandran + summary)' })}
            >
              <Download className="h-3 w-3" />
              {t({ zh: '4面板图', en: '4-Panel' })}
            </button>
            <button
              type="button"
              onClick={exportPaePng}
              className="flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium transition hover:bg-accent"
            >
              <Download className="h-3 w-3" />
              PNG
            </button>
          </div>

          {/* 多链复合物（Multimer / AF3）链间界面 PAE 评分统计 */}
          {chainInterfaces.length > 0 && (
            <div className="space-y-1.5 rounded-md border border-border/80 bg-background/60 p-2">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[9.5px] font-semibold text-foreground">
                  {t({ zh: `链间界面 PAE（${chainSpans.length} 链 · ${chainInterfaces.length} 界面）`, en: `Inter-chain PAE (${chainSpans.length} chains · ${chainInterfaces.length} pairs)` })}
                </span>
                <span className="font-mono text-[8.5px] text-muted-foreground">
                  {t({ zh: '点击框选界面', en: 'Click to select' })}
                </span>
              </div>
              <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                {chainInterfaces.map(item => {
                  const badgeCls =
                    item.confidence === 'high'
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : item.confidence === 'medium'
                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                        : 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                  const confLabel =
                    item.confidence === 'high'
                      ? t({ zh: '高置信', en: 'High' })
                      : item.confidence === 'medium'
                        ? t({ zh: '中等', en: 'Med' })
                        : t({ zh: '低置信', en: 'Low' })
                  return (
                    <div
                      key={`${item.chainA}-${item.chainB}-${item.spanA.start}-${item.spanB.start}`}
                      className="flex items-center justify-between gap-1 rounded border border-border/70 bg-background px-1.5 py-1 text-[9.5px] transition hover:border-primary/45"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const next = {
                            r1: item.spanA.start,
                            r2: item.spanA.end,
                            c1: item.spanB.start,
                            c2: item.spanB.end,
                          }
                          setBox(next)
                          selectBoxIn3D(next)
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        title={t({
                          zh: `点击框选 ${item.chainA}×${item.chainB} 链间区域（均值 ${item.meanPae.toFixed(1)} Å，PAE<10Å 占比 ${item.lowErrorPct}%）`,
                          en: `Select ${item.chainA}×${item.chainB} inter-chain block (mean ${item.meanPae.toFixed(1)} Å, <10Å ${item.lowErrorPct}%)`,
                        })}
                      >
                        <span className="shrink-0 font-mono font-bold text-foreground">
                          {item.chainA}↔{item.chainB}
                        </span>
                        <span className={`shrink-0 rounded px-1 py-0.5 font-mono text-[8.5px] font-bold ${badgeCls}`}>
                          ipAE {item.interfacePae.toFixed(1)}Å
                        </span>
                        {item.iptm != null && (
                          <span className="shrink-0 rounded bg-sky-500/12 px-1 py-0.5 font-mono text-[8px] font-semibold text-sky-700 dark:text-sky-300">
                            ipTM {item.iptm.toFixed(2)}
                          </span>
                        )}
                        <span className="truncate font-mono text-[8.5px] text-muted-foreground">
                          {confLabel}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const store = useMolStore.getState()
                          store.setActive(activeId)
                          const idxA = indicesForRange(item.spanA.start, item.spanA.end)
                          const idxB = indicesForRange(item.spanB.start, item.spanB.end)
                          if (idxA.length) {
                            store.setSelection(activeId, idxA)
                            store.applyColor('#38bdf8')
                          }
                          if (idxB.length) {
                            store.setSelection(activeId, idxB)
                            store.applyColor('#fb923c')
                          }
                          const next = {
                            r1: item.spanA.start,
                            r2: item.spanA.end,
                            c1: item.spanB.start,
                            c2: item.spanB.end,
                          }
                          setBox(next)
                          selectBoxIn3D(next)
                          const merged = [...idxA, ...idxB]
                          if (merged.length) {
                            engineRef.current?.fitView([{ structureId: activeId, indices: merged }])
                          }
                          toast.success(tt({
                            zh: `已双色高亮并聚焦链对 ${item.chainA}↔${item.chainB}`,
                            en: `Highlighted and focused chain pair ${item.chainA}↔${item.chainB}`,
                          }))
                        }}
                        className="shrink-0 rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[8.5px] font-semibold text-primary transition hover:bg-primary/20"
                        title={t({ zh: '蓝/橙双色标记两条链并聚焦 3D 界面', en: 'Color both chains in blue/amber and focus in 3D' })}
                      >
                        {t({ zh: '聚焦', en: 'Focus' })}
                      </button>
                      <button
                        type="button"
                        onClick={() => pinInterfaceToReview(item)}
                        className="shrink-0 rounded border border-rose-500/35 bg-rose-500/10 p-0.5 text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-300"
                        title={t({ zh: '将此链间界面钉入 3D 评审便签', en: 'Pin this inter-chain interface to 3D Review' })}
                      >
                        <MapPin className="h-3 w-3" />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* 自动识别的结构域胶囊列表 */}
          {domains.length > 0 && (
            <div className="space-y-1 pt-0.5">
              <div className="flex items-center justify-between">
                <span className="text-[9.5px] font-medium text-muted-foreground">
                  {t({ zh: `检测到 ${domains.length} 个低误差域（点击联动选中）`, en: `${domains.length} compact domains (click to select)` })}
                </span>
                <button
                  type="button"
                  onClick={colorAllDomainsIn3D}
                  className="text-[9.5px] font-semibold text-primary hover:underline"
                >
                  {t({ zh: '全部域分色', en: 'Color all in 3D' })}
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {domains.map((d, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      const next = { r1: d.start, r2: d.end, c1: d.start, c2: d.end }
                      setBox(next)
                      selectBoxIn3D(next)
                    }}
                    className="flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[9.5px] transition hover:border-primary/50"
                  >
                    <span className="h-2 w-2 rounded-full" style={{ background: DOMAIN_PALETTE[idx % DOMAIN_PALETTE.length] }} />
                    <span>D{idx + 1}: {d.start + 1}–{d.end + 1}</span>
                    <span className="text-muted-foreground">({d.meanPae.toFixed(1)}Å)</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

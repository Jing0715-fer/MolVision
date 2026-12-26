// MolVision v6.6-A 轻量多面板科研组图器（Figure Composer 2.0，零外部依赖）
// 严守轻量边界：4 套期刊高频预设网格（2×2 / 1+2 / 1×3 / 2×1）+ 多 3D 视口超清快照入槽 +
// 复用现有定量图谱（3DVA 轨迹 / 2D LigPlot / AF3 PAE）+ 统一 A/B/C/D 角标 + 300 DPI PNG / 矢量 SVG 导出。
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'
import { useEnsembleStore } from './ensemble-store'
import { setMapLook } from './map-load'
import { buildTrajectorySvg, useTrajectoryStore } from './trajectory-analysis'
import { computeLigand2DPlot } from './ligand-2d'
import { getCachedPae, renderPaeHeatmapDataUrl } from './pae'

export type FigureGridLayoutId = '2x2' | '1+2' | '1x3' | '2x1'
export type FigureLabelStyle = 'corner' | 'badge'
export type FigureChartKind = 'traj' | 'ligplot' | 'pae'
export type FigureSlotId = 'A' | 'B' | 'C' | 'D'

export interface FigureSlotBox {
  id: FigureSlotId
  x: number
  y: number
  w: number
  h: number
}

export interface FigureGridLayoutSpec {
  id: FigureGridLayoutId
  labelZh: string
  labelEn: string
  width: number
  height: number
  slotCount: number
  boxes: readonly FigureSlotBox[]
}

export interface FigureCameraRecipe {
  pos: number[]
  target: number[]
  up: number[]
  fov: number
  ortho: boolean
}

export interface FigureMapRecipe {
  iso: number
  isoNeg?: number
  visible?: boolean
  mode?: 'surface' | 'mesh' | 'both'
  opacity?: number
  dualContour?: boolean
  outerIso?: number
}

export interface FigureViewportRecipe {
  camera: FigureCameraRecipe
  structureName?: string
  ensembleFrame?: number
  map?: FigureMapRecipe
  capturedAt: string
}

export interface FigureGridSlot {
  id: FigureSlotId
  kind: 'empty' | 'viewport' | 'chart'
  title: string
  subtitle?: string
  scaleBarLabel?: string
  dataUrl?: string
  sourceKind?: FigureChartKind | 'viewport'
  recipe?: FigureViewportRecipe
}

export interface FigureGridDoc {
  layout: FigureGridLayoutId
  title: string
  footnote: string
  theme: 'light' | 'dark'
  labelStyle: FigureLabelStyle
  slots: FigureGridSlot[]
}

export interface FigureRecipeBundleV1 {
  schema: 'molvision-figure-recipe/v1'
  exportedAt: string
  layout: FigureGridLayoutId
  title: string
  footnote: string
  theme: 'light' | 'dark'
  labelStyle: FigureLabelStyle
  slots: Array<Omit<FigureGridSlot, 'dataUrl'>>
}

const HEADER_H = 56
const FOOTER_H = 44
const PAD = 20
const GAP = 16

export const FIGURE_GRID_LAYOUTS: Record<FigureGridLayoutId, FigureGridLayoutSpec> = {
  '2x2': {
    id: '2x2',
    labelZh: '2×2 四宫格',
    labelEn: '2×2 Grid',
    width: 1120,
    height: 840,
    slotCount: 4,
    boxes: [
      { id: 'A', x: PAD, y: HEADER_H, w: 532, h: 362 },
      { id: 'B', x: PAD + 532 + GAP, y: HEADER_H, w: 532, h: 362 },
      { id: 'C', x: PAD, y: HEADER_H + 362 + GAP, w: 532, h: 362 },
      { id: 'D', x: PAD + 532 + GAP, y: HEADER_H + 362 + GAP, w: 532, h: 362 },
    ],
  },
  '1+2': {
    id: '1+2',
    labelZh: '1+2 主副图',
    labelEn: '1+2 Hero',
    width: 1120,
    height: 780,
    slotCount: 3,
    boxes: [
      { id: 'A', x: PAD, y: HEADER_H, w: 612, h: 680 },
      { id: 'B', x: PAD + 612 + GAP, y: HEADER_H, w: 452, h: 332 },
      { id: 'C', x: PAD + 612 + GAP, y: HEADER_H + 332 + GAP, w: 452, h: 332 },
    ],
  },
  '1x3': {
    id: '1x3',
    labelZh: '1×3 三联横排',
    labelEn: '1×3 Strip',
    width: 1200,
    height: 480,
    slotCount: 3,
    boxes: [
      { id: 'A', x: PAD, y: HEADER_H, w: 376, h: 380 },
      { id: 'B', x: PAD + 376 + GAP, y: HEADER_H, w: 376, h: 380 },
      { id: 'C', x: PAD + (376 + GAP) * 2, y: HEADER_H, w: 376, h: 380 },
    ],
  },
  '2x1': {
    id: '2x1',
    labelZh: '2×1 双图对开',
    labelEn: '2×1 Side-by-Side',
    width: 1120,
    height: 560,
    slotCount: 2,
    boxes: [
      { id: 'A', x: PAD, y: HEADER_H, w: 532, h: 460 },
      { id: 'B', x: PAD + 532 + GAP, y: HEADER_H, w: 532, h: 460 },
    ],
  },
}

/** 按期刊物理宽度（mm，如双栏 180mm / 单栏 89mm）与目标 DPI 换算输出像素尺寸 */
export function computeDpiPixelSize(
  widthMm: number,
  svgWidth: number,
  svgHeight: number,
  dpi: number,
): { widthPx: number; heightPx: number } {
  const safeW = Math.max(1, svgWidth)
  const safeH = Math.max(1, svgHeight)
  const widthPx = Math.max(320, Math.round((widthMm / 25.4) * dpi))
  const heightPx = Math.max(200, Math.round((widthPx * safeH) / safeW))
  return { widthPx, heightPx }
}

export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function wrapText(raw: string, maxChars: number, maxLines = 2): string[] {
  const text = raw.trim()
  if (!text) return []
  const lines: string[] = []
  let rest = text
  while (rest.length > 0 && lines.length < maxLines) {
    if (rest.length <= maxChars) {
      lines.push(rest)
      break
    }
    if (lines.length === maxLines - 1) {
      lines.push(`${rest.slice(0, maxChars - 1).trimEnd()}…`)
      break
    }
    let cut = rest.lastIndexOf(' ', maxChars)
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars
    lines.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  return lines
}

/** 拼装多面板出版级矢量 SVG */
export function buildFigureGridSvg(
  doc: FigureGridDoc,
  options?: { hideEmptyPlaceholders?: boolean },
): string {
  const spec = FIGURE_GRID_LAYOUTS[doc.layout] ?? FIGURE_GRID_LAYOUTS['2x2']
  const W = spec.width
  const H = spec.height
  const dark = doc.theme === 'dark'

  const bg = dark ? '#0b1120' : '#ffffff'
  const cardBg = dark ? '#111827' : '#f8fafc'
  const cardBorder = dark ? '#1e293b' : '#cbd5e1'
  const fg = dark ? '#f1f5f9' : '#0f172a'
  const muted = dark ? '#94a3b8' : '#475569'
  const badgeBg = dark ? '#f8fafc' : '#0f172a'
  const badgeFg = dark ? '#0f172a' : '#ffffff'

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">`,
    `<rect width="${W}" height="${H}" fill="${bg}"/>`,
  ]

  // 顶部主标题
  const mainTitle = doc.title.trim() || 'MolVision Multi-Panel Figure'
  parts.push(
    `<text x="${PAD}" y="34" font-size="18" font-weight="700" fill="${fg}">${escapeXml(mainTitle)}</text>`,
    `<text x="${W - PAD}" y="34" text-anchor="end" font-size="11" fill="${muted}">${escapeXml(spec.labelEn)} · MolVision</text>`,
  )

  // 各槽位渲染
  spec.boxes.forEach((box, idx) => {
    const slot = doc.slots[idx]
    const isEmpty = !slot || slot.kind === 'empty' || !slot.dataUrl
    const captionH = 28
    const imgX = box.x + 6
    const imgY = box.y + captionH
    const imgW = box.w - 12
    const imgH = box.h - captionH - 6

    if (isEmpty && options?.hideEmptyPlaceholders) {
      return
    }

    const dash = isEmpty ? ' stroke-dasharray="6 4"' : ''
    parts.push(
      `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="8" fill="${cardBg}" stroke="${cardBorder}" stroke-width="1.2"${dash}/>`,
    )

    // 面板角标 A/B/C/D
    if (doc.labelStyle === 'badge') {
      parts.push(
        `<rect x="${box.x + 8}" y="${box.y + 6}" width="20" height="20" rx="4" fill="${badgeBg}"/>`,
        `<text x="${box.x + 18}" y="${box.y + 20}" text-anchor="middle" font-size="13" font-weight="800" fill="${badgeFg}">${box.id}</text>`,
      )
    } else {
      parts.push(
        `<text x="${box.x + 12}" y="${box.y + 21}" font-size="16" font-weight="800" fill="${fg}">${box.id}</text>`,
      )
    }

    const slotTitle = slot?.title?.trim() || (isEmpty ? `Panel ${box.id} (Empty)` : `Panel ${box.id}`)
    parts.push(
      `<text x="${box.x + 36}" y="${box.y + 20}" font-size="12" font-weight="600" fill="${isEmpty ? muted : fg}">${escapeXml(slotTitle)}</text>`,
    )
    if (slot?.subtitle?.trim()) {
      parts.push(
        `<text x="${box.x + box.w - 10}" y="${box.y + 20}" text-anchor="end" font-size="10" fill="${muted}">${escapeXml(slot.subtitle.trim())}</text>`,
      )
    }

    if (isEmpty) {
      parts.push(
        `<text x="${box.x + box.w / 2}" y="${box.y + box.h / 2 + 4}" text-anchor="middle" font-size="12" fill="${muted}">Click Snap 3D or Attach Chart</text>`,
      )
    } else {
      parts.push(
        `<clipPath id="mv-clip-${box.id}"><rect x="${imgX}" y="${imgY}" width="${imgW}" height="${imgH}" rx="4"/></clipPath>`,
        `<image href="${escapeXml(slot.dataUrl!)}" x="${imgX}" y="${imgY}" width="${imgW}" height="${imgH}" preserveAspectRatio="xMidYMid meet" clip-path="url(#mv-clip-${box.id})"/>`,
      )
      // 可选比例尺角标
      if (slot.scaleBarLabel?.trim()) {
        const sbW = 68
        const sbX = imgX + imgW - sbW - 10
        const sbY = imgY + imgH - 22
        parts.push(
          `<rect x="${sbX}" y="${sbY}" width="${sbW}" height="18" rx="3" fill="${dark ? 'rgba(15,23,42,0.78)' : 'rgba(255,255,255,0.86)'}" stroke="${cardBorder}" stroke-width="0.8"/>`,
          `<line x1="${sbX + 8}" y1="${sbY + 13}" x2="${sbX + 34}" y2="${sbY + 13}" stroke="${fg}" stroke-width="2"/>`,
          `<text x="${sbX + 39}" y="${sbY + 13}" font-size="9.5" font-weight="600" fill="${fg}">${escapeXml(slot.scaleBarLabel.trim())}</text>`,
        )
      }
    }
  })

  // 底部图注
  const footLines = wrapText(doc.footnote, Math.floor((W - PAD * 2) / 6.5), 2)
  footLines.forEach((ln, i) => {
    parts.push(
      `<text x="${PAD}" y="${H - FOOTER_H + 18 + i * 14}" font-size="10.5" fill="${muted}">${escapeXml(ln)}</text>`,
    )
  })

  parts.push('</svg>')
  return parts.join('\n')
}

/** 将多面板矢量 SVG 按指定 DPI（默认 300 DPI / 180 mm 期刊双栏宽度）光栅化为 PNG 下载 */
export async function exportFigureGridPng(
  doc: FigureGridDoc,
  options?: { dpi?: 150 | 300; widthMm?: number; fileName?: string },
): Promise<{ ok: boolean; widthPx: number; heightPx: number; error?: string }> {
  const spec = FIGURE_GRID_LAYOUTS[doc.layout] ?? FIGURE_GRID_LAYOUTS['2x2']
  const dpi = options?.dpi ?? 300
  const widthMm = options?.widthMm ?? 180
  const { widthPx, heightPx } = computeDpiPixelSize(widthMm, spec.width, spec.height, dpi)

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return { ok: false, widthPx, heightPx, error: 'Browser canvas environment required' }
  }

  const svg = buildFigureGridSvg(doc, { hideEmptyPlaceholders: true })
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to decode composite SVG'))
      el.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = widthPx
    canvas.height = heightPx
    const ctx = canvas.getContext('2d')
    if (!ctx) return { ok: false, widthPx, heightPx, error: '2D canvas context unavailable' }
    ctx.fillStyle = doc.theme === 'dark' ? '#0b1120' : '#ffffff'
    ctx.fillRect(0, 0, widthPx, heightPx)
    ctx.drawImage(img, 0, 0, widthPx, heightPx)

    const pngUrl = canvas.toDataURL('image/png')
    const a = document.createElement('a')
    a.href = pngUrl
    a.download = options?.fileName ?? `molvision-figure-${doc.layout}-${dpi}dpi.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
    return { ok: true, widthPx, heightPx }
  } catch (e) {
    return { ok: false, widthPx, heightPx, error: e instanceof Error ? e.message : 'PNG export failed' }
  } finally {
    URL.revokeObjectURL(url)
  }
}

const SLOT_IDS: readonly FigureSlotId[] = ['A', 'B', 'C', 'D']

function makeInitialSlots(): FigureGridSlot[] {
  return SLOT_IDS.map((id) => ({
    id,
    kind: 'empty',
    title: '',
  }))
}

/** 序列化轻量化组图配方（剔除 Base64 图像，仅保留布局、图注与各槽位相机/构象/等值面配方） */
export function serializeFigureRecipe(doc: FigureGridDoc): FigureRecipeBundleV1 {
  return {
    schema: 'molvision-figure-recipe/v1',
    exportedAt: new Date().toISOString(),
    layout: doc.layout,
    title: doc.title,
    footnote: doc.footnote,
    theme: doc.theme,
    labelStyle: doc.labelStyle,
    slots: SLOT_IDS.map((id, idx) => {
      const sl = doc.slots[idx]
      if (!sl) return { id, kind: 'empty', title: '' }
      return {
        id,
        kind: sl.kind,
        title: sl.title,
        ...(sl.subtitle ? { subtitle: sl.subtitle } : {}),
        ...(sl.scaleBarLabel ? { scaleBarLabel: sl.scaleBarLabel } : {}),
        ...(sl.sourceKind ? { sourceKind: sl.sourceKind } : {}),
        ...(sl.recipe ? { recipe: sl.recipe } : {}),
      }
    }),
  }
}

/** 解析并校验 .molvision-fig-recipe.json */
export function parseFigureRecipe(
  raw: unknown,
): { ok: true; bundle: FigureRecipeBundleV1 } | { ok: false; error: string } {
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return { ok: false, error: '配方 JSON 格式无效' }
    }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, error: '配方对象无效' }
  const rec = obj as Partial<FigureRecipeBundleV1>
  if (rec.schema !== 'molvision-figure-recipe/v1') {
    return { ok: false, error: '不支持的配方 schema（需要 molvision-figure-recipe/v1）' }
  }
  if (!rec.layout || !FIGURE_GRID_LAYOUTS[rec.layout]) {
    return { ok: false, error: '配方包含无效的网格布局 ID' }
  }
  if (!Array.isArray(rec.slots) || rec.slots.length === 0) {
    return { ok: false, error: '配方缺少槽位列表' }
  }
  const normalizedSlots: Array<Omit<FigureGridSlot, 'dataUrl'>> = SLOT_IDS.map((id, idx) => {
    const src = rec.slots?.[idx]
    const kind = src?.kind === 'viewport' || src?.kind === 'chart' ? src.kind : 'empty'
    const validCam =
      src?.recipe?.camera &&
      Array.isArray(src.recipe.camera.pos) &&
      src.recipe.camera.pos.length === 3 &&
      Array.isArray(src.recipe.camera.target) &&
      src.recipe.camera.target.length === 3 &&
      Array.isArray(src.recipe.camera.up) &&
      src.recipe.camera.up.length === 3
    return {
      id,
      kind,
      title: typeof src?.title === 'string' ? src.title : '',
      ...(typeof src?.subtitle === 'string' ? { subtitle: src.subtitle } : {}),
      ...(typeof src?.scaleBarLabel === 'string' ? { scaleBarLabel: src.scaleBarLabel } : {}),
      ...(src?.sourceKind ? { sourceKind: src.sourceKind } : {}),
      ...(validCam && src?.recipe
        ? {
            recipe: {
              camera: {
                pos: [...src.recipe.camera.pos],
                target: [...src.recipe.camera.target],
                up: [...src.recipe.camera.up],
                fov: typeof src.recipe.camera.fov === 'number' ? src.recipe.camera.fov : 40,
                ortho: Boolean(src.recipe.camera.ortho),
              },
              ...(typeof src.recipe.structureName === 'string' ? { structureName: src.recipe.structureName } : {}),
              ...(typeof src.recipe.ensembleFrame === 'number' ? { ensembleFrame: src.recipe.ensembleFrame } : {}),
              ...(src.recipe.map && typeof src.recipe.map.iso === 'number'
                ? { map: { ...src.recipe.map } }
                : {}),
              capturedAt: typeof src.recipe.capturedAt === 'string' ? src.recipe.capturedAt : new Date().toISOString(),
            },
          }
        : {}),
    }
  })
  return {
    ok: true,
    bundle: {
      schema: 'molvision-figure-recipe/v1',
      exportedAt: typeof rec.exportedAt === 'string' ? rec.exportedAt : new Date().toISOString(),
      layout: rec.layout,
      title: typeof rec.title === 'string' ? rec.title : 'Figure 1 · Structural Analysis',
      footnote: typeof rec.footnote === 'string' ? rec.footnote : '',
      theme: rec.theme === 'dark' ? 'dark' : 'light',
      labelStyle: rec.labelStyle === 'badge' ? 'badge' : 'corner',
      slots: normalizedSlots,
    },
  }
}

interface FigureGridStoreState extends FigureGridDoc {
  setLayout: (layout: FigureGridLayoutId) => void
  setTitle: (title: string) => void
  setFootnote: (footnote: string) => void
  setTheme: (theme: 'light' | 'dark') => void
  setLabelStyle: (style: FigureLabelStyle) => void
  updateSlotMeta: (idx: number, patch: Partial<Pick<FigureGridSlot, 'title' | 'subtitle' | 'scaleBarLabel'>>) => void
  captureViewportToSlot: (idx: number, caption?: string) => { ok: boolean; error?: string }
  restoreSlotView: (idx: number) => { ok: boolean; error?: string }
  rerenderAllSlots: () => { ok: boolean; updated: number; skipped: number; error?: string }
  applyRecipeBundle: (
    bundle: FigureRecipeBundleV1,
    opts?: { autoRerender?: boolean },
  ) => { ok: boolean; updated: number; skipped: number }
  attachChartToSlot: (idx: number, kind: FigureChartKind) => { ok: boolean; error?: string }
  pushDataUrlToNextSlot: (payload: {
    kind: 'viewport' | 'chart'
    sourceKind: FigureChartKind | 'viewport'
    title: string
    subtitle?: string
    dataUrl: string
  }) => { ok: boolean; slotId?: FigureSlotId }
  swapSlots: (i: number, j: number) => void
  clearSlot: (idx: number) => void
  clearAll: () => void
  autoFillTrajectoryKeyframes: () => { ok: boolean; filled: number; error?: string }
}

export const useFigureGridStore = create<FigureGridStoreState>((set, get) => ({
  layout: '2x2',
  title: 'Figure 1 · Structural Analysis',
  footnote: 'Generated in MolVision · Publication multi-panel layout (300 DPI ready).',
  theme: 'light',
  labelStyle: 'corner',
  slots: makeInitialSlots(),

  setLayout: (layout) => set({ layout }),
  setTitle: (title) => set({ title }),
  setFootnote: (footnote) => set({ footnote }),
  setTheme: (theme) => set({ theme }),
  setLabelStyle: (labelStyle) => set({ labelStyle }),

  updateSlotMeta: (idx, patch) =>
    set((s) => ({
      slots: s.slots.map((sl, i) => (i === idx ? { ...sl, ...patch } : sl)),
    })),

  captureViewportToSlot: (idx, caption) => {
    if (idx < 0 || idx >= 4) return { ok: false, error: '无效槽位编号' }
    const eng = engineRef.current
    if (!eng) return { ok: false, error: '3D 视口尚未就绪' }
    const dataUrl = eng.capture({ scale: 2 })
    if (!dataUrl) return { ok: false, error: '截屏失败（请先加载结构）' }
    const st = useMolStore.getState()
    const active = st.structures.find((x) => x.id === st.activeId) ?? st.structures[0]
    const ens = useEnsembleStore.getState()
    const hasEnsemble = Boolean(ens.structureId && active && ens.structureId === active.id && ens.total > 1)
    const frameTag = hasEnsemble ? `Frame ${ens.frame + 1}/${ens.total}` : undefined
    const cam = eng.getCameraState()
    const mapInfo = eng.getMapInfo?.()
    const recipe: FigureViewportRecipe = {
      camera: {
        pos: [...cam.pos],
        target: [...cam.target],
        up: [...cam.up],
        fov: cam.fov,
        ortho: cam.ortho,
      },
      ...(active?.name ? { structureName: active.name } : {}),
      ...(hasEnsemble ? { ensembleFrame: ens.frame } : {}),
      ...(mapInfo
        ? {
            map: {
              iso: mapInfo.iso,
              ...(typeof mapInfo.isoNeg === 'number' ? { isoNeg: mapInfo.isoNeg } : {}),
              visible: mapInfo.visible,
              mode: mapInfo.mode,
              opacity: mapInfo.opacity,
              dualContour: mapInfo.dualContour,
              outerIso: mapInfo.outerIso,
            },
          }
        : {}),
      capturedAt: new Date().toISOString(),
    }
    set((s) => ({
      slots: s.slots.map((sl, i) =>
        i === idx
          ? {
              ...sl,
              kind: 'viewport',
              sourceKind: 'viewport',
              title: caption?.trim() || sl.title || active?.name || `3D View ${sl.id}`,
              subtitle: frameTag ?? (active ? `${active.name}` : undefined),
              dataUrl,
              recipe,
            }
          : sl,
      ),
    }))
    return { ok: true }
  },

  restoreSlotView: (idx) => {
    if (idx < 0 || idx >= 4) return { ok: false, error: '无效槽位编号' }
    const slot = get().slots[idx]
    if (!slot?.recipe) return { ok: false, error: '该面板未保存相机配方' }
    const eng = engineRef.current
    if (!eng) return { ok: false, error: '3D 视口尚未就绪' }
    eng.setCameraState(slot.recipe.camera)
    if (slot.recipe.map && eng.getMapInfo?.()) {
      setMapLook({
        iso: slot.recipe.map.iso,
        ...(typeof slot.recipe.map.isoNeg === 'number' ? { isoNeg: slot.recipe.map.isoNeg } : {}),
        ...(typeof slot.recipe.map.visible === 'boolean' ? { visible: slot.recipe.map.visible } : {}),
        ...(slot.recipe.map.mode ? { mode: slot.recipe.map.mode } : {}),
        ...(typeof slot.recipe.map.opacity === 'number' ? { opacity: slot.recipe.map.opacity } : {}),
        ...(typeof slot.recipe.map.dualContour === 'boolean' ? { dualContour: slot.recipe.map.dualContour } : {}),
        ...(typeof slot.recipe.map.outerIso === 'number' ? { outerIso: slot.recipe.map.outerIso } : {}),
      })
    }
    if (typeof slot.recipe.ensembleFrame === 'number') {
      const st = useMolStore.getState()
      const active = st.structures.find((x) => x.id === st.activeId) ?? st.structures[0]
      const ens = useEnsembleStore.getState()
      if (active && ens.structureId === active.id && ens.total > 1) {
        const clamped = Math.max(0, Math.min(slot.recipe.ensembleFrame, ens.total - 1))
        eng.setEnsembleFrame(active.id, clamped)
      }
    }
    return { ok: true }
  },

  rerenderAllSlots: () => {
    const eng = engineRef.current
    if (!eng) return { ok: false, updated: 0, skipped: 0, error: '3D 视口尚未就绪' }
    const cur = get()
    const spec = FIGURE_GRID_LAYOUTS[cur.layout]
    const st = useMolStore.getState()
    const active = st.structures.find((x) => x.id === st.activeId) ?? st.structures[0]
    const ens = useEnsembleStore.getState()
    const prevCam = eng.getCameraState()
    const prevMapInfo = eng.getMapInfo?.() ?? null
    const prevMap = prevMapInfo
      ? {
          iso: prevMapInfo.iso,
          isoNeg: prevMapInfo.isoNeg,
          visible: prevMapInfo.visible,
          mode: prevMapInfo.mode,
          opacity: prevMapInfo.opacity,
          dualContour: prevMapInfo.dualContour,
          outerIso: prevMapInfo.outerIso,
        }
      : null
    const prevFrame = ens.frame
    const prevEnsId = ens.structureId

    let updated = 0
    let skipped = 0
    try {
      for (let i = 0; i < spec.slotCount; i++) {
        const sl = get().slots[i]
        if (!sl || sl.kind === 'empty') continue
        if (sl.kind === 'viewport') {
          if (!sl.recipe) {
            skipped++
            continue
          }
          eng.setCameraState(sl.recipe.camera)
          if (sl.recipe.map && prevMap) {
            setMapLook({
              iso: sl.recipe.map.iso,
              ...(typeof sl.recipe.map.isoNeg === 'number' ? { isoNeg: sl.recipe.map.isoNeg } : {}),
              ...(typeof sl.recipe.map.visible === 'boolean' ? { visible: sl.recipe.map.visible } : {}),
              ...(sl.recipe.map.mode ? { mode: sl.recipe.map.mode } : {}),
              ...(typeof sl.recipe.map.opacity === 'number' ? { opacity: sl.recipe.map.opacity } : {}),
              ...(typeof sl.recipe.map.dualContour === 'boolean' ? { dualContour: sl.recipe.map.dualContour } : {}),
              ...(typeof sl.recipe.map.outerIso === 'number' ? { outerIso: sl.recipe.map.outerIso } : {}),
            })
          }
          let frameTag: string | undefined
          if (typeof sl.recipe.ensembleFrame === 'number' && active && ens.structureId === active.id && ens.total > 1) {
            const clamped = Math.max(0, Math.min(sl.recipe.ensembleFrame, ens.total - 1))
            eng.setEnsembleFrame(active.id, clamped)
            frameTag = `Frame ${clamped + 1}/${ens.total}`
          }
          const dataUrl = eng.capture({ scale: 2 })
          if (!dataUrl) {
            skipped++
            continue
          }
          const nextRecipe: FigureViewportRecipe = {
            ...sl.recipe,
            ...(active?.name ? { structureName: active.name } : {}),
            capturedAt: new Date().toISOString(),
          }
          set((s) => ({
            slots: s.slots.map((item, idx) =>
              idx === i
                ? {
                    ...item,
                    subtitle: frameTag ?? (active ? `${active.name}` : item.subtitle),
                    dataUrl,
                    recipe: nextRecipe,
                  }
                : item,
            ),
          }))
          updated++
        } else if (sl.kind === 'chart' && sl.sourceKind && sl.sourceKind !== 'viewport') {
          const prevTitle = sl.title
          const res = get().attachChartToSlot(i, sl.sourceKind)
          if (res.ok) {
            if (prevTitle) {
              set((s) => ({
                slots: s.slots.map((item, idx) => (idx === i ? { ...item, title: prevTitle } : item)),
              }))
            }
            updated++
          } else {
            skipped++
          }
        }
      }
    } finally {
      eng.setCameraState(prevCam)
      if (prevMap && eng.getMapInfo?.()) {
        setMapLook(prevMap)
      }
      if (prevEnsId && ens.total > 1) {
        eng.setEnsembleFrame(prevEnsId, prevFrame)
      }
    }
    return { ok: updated > 0, updated, skipped }
  },

  applyRecipeBundle: (bundle, opts) => {
    set({
      layout: bundle.layout,
      title: bundle.title,
      footnote: bundle.footnote,
      theme: bundle.theme,
      labelStyle: bundle.labelStyle,
      slots: SLOT_IDS.map((id, idx) => {
        const src = bundle.slots[idx]
        return src ? { ...src, id, dataUrl: undefined } : { id, kind: 'empty', title: '' }
      }),
    })
    if (opts?.autoRerender !== false && engineRef.current) {
      const res = get().rerenderAllSlots()
      return { ok: true, updated: res.updated, skipped: res.skipped }
    }
    return { ok: true, updated: 0, skipped: 0 }
  },

  attachChartToSlot: (idx, kind) => {
    if (idx < 0 || idx >= 4) return { ok: false, error: '无效槽位编号' }
    const st = useMolStore.getState()
    const active = st.structures.find((x) => x.id === st.activeId) ?? st.structures[0]
    const data = active ? dataRegistry.get(active.id) : undefined
    const theme = get().theme

    if (kind === 'traj') {
      const tStore = useTrajectoryStore.getState()
      const rep = tStore.report ?? tStore.analyze()
      if (!rep) return { ok: false, error: '当前没有可用的 3DVA 多构象轨迹' }
      const svg = buildTrajectorySvg(rep, { mode: tStore.chartMode, theme })
      const dataUrl = svgToDataUrl(svg)
      set((s) => ({
        slots: s.slots.map((sl, i) =>
          i === idx
            ? {
                ...sl,
                kind: 'chart',
                sourceKind: 'traj',
                title: `3DVA Trajectory (${rep.frameCount}F)`,
                subtitle: `Peak RMSD ${rep.maxRmsd.toFixed(2)} Å`,
                dataUrl,
              }
            : sl,
        ),
      }))
      return { ok: true }
    }

    if (kind === 'ligplot') {
      if (!data) return { ok: false, error: '请先加载含配体的结构' }
      const lig = data.molecules[0]
      if (!lig || lig.residues.length === 0) return { ok: false, error: '当前结构未检测到非水配体' }
      const ligAtoms: number[] = []
      const ligSet = new Set<number>()
      for (const ri of lig.residues) {
        const r = data.residues[ri]
        if (!r) continue
        for (let a = r.start; a < r.end; a++) {
          ligAtoms.push(a)
          ligSet.add(a)
        }
      }
      const targetAtoms: number[] = []
      for (let a = 0; a < data.atoms.count; a++) {
        if (!ligSet.has(a)) targetAtoms.push(a)
      }
      const plot = computeLigand2DPlot(data, ligAtoms, targetAtoms, { ligandLabel: lig.label })
      set((s) => ({
        slots: s.slots.map((sl, i) =>
          i === idx
            ? {
                ...sl,
                kind: 'chart',
                sourceKind: 'ligplot',
                title: `2D Interactions · ${plot.ligandLabel}`,
                subtitle: `${active?.name ?? ''}`,
                dataUrl: plot.dataUrl,
              }
            : sl,
        ),
      }))
      return { ok: true }
    }

    // kind === 'pae'
    if (!active) return { ok: false, error: '请先加载结构并导入 PAE 矩阵' }
    const pae = getCachedPae(active.id)
    if (!pae) return { ok: false, error: '当前结构尚未加载 PAE 矩阵' }
    const dataUrl = renderPaeHeatmapDataUrl(pae, 480)
    if (!dataUrl) return { ok: false, error: 'PAE 热图渲染失败' }
    set((s) => ({
      slots: s.slots.map((sl, i) =>
        i === idx
          ? {
              ...sl,
              kind: 'chart',
              sourceKind: 'pae',
              title: `AF3 / AlphaFold PAE`,
              subtitle: `${pae.length}×${pae.length} (${pae.source})`,
              dataUrl,
            }
          : sl,
      ),
    }))
    return { ok: true }
  },

  pushDataUrlToNextSlot: (payload) => {
    const st = get()
    const spec = FIGURE_GRID_LAYOUTS[st.layout]
    let targetIdx = st.slots.slice(0, spec.slotCount).findIndex((sl) => sl.kind === 'empty')
    if (targetIdx < 0) targetIdx = spec.slotCount - 1
    set((s) => ({
      slots: s.slots.map((sl, i) =>
        i === targetIdx
          ? {
              ...sl,
              kind: payload.kind,
              sourceKind: payload.sourceKind,
              title: payload.title,
              subtitle: payload.subtitle,
              dataUrl: payload.dataUrl,
            }
          : sl,
      ),
    }))
    return { ok: true, slotId: SLOT_IDS[targetIdx] }
  },

  swapSlots: (i, j) =>
    set((s) => {
      if (i < 0 || j < 0 || i >= s.slots.length || j >= s.slots.length || i === j) return s
      const next = s.slots.slice()
      const a = next[i]
      const b = next[j]
      next[i] = { ...b, id: SLOT_IDS[i] }
      next[j] = { ...a, id: SLOT_IDS[j] }
      return { slots: next }
    }),

  clearSlot: (idx) =>
    set((s) => ({
      slots: s.slots.map((sl, i) => (i === idx ? { id: SLOT_IDS[i], kind: 'empty', title: '' } : sl)),
    })),

  clearAll: () => set({ slots: makeInitialSlots() }),

  autoFillTrajectoryKeyframes: () => {
    const tStore = useTrajectoryStore.getState()
    const rep = tStore.report ?? tStore.analyze()
    const eng = engineRef.current
    if (!rep || !eng) return { ok: false, filled: 0, error: '请先加载含 3DVA/多构象轨迹的结构' }
    // 取最多 3 个代表帧（起始 / 峰值 / 终止）填入 A/B/C，D 填入 3DVA 曲线
    const pickedFrames: Array<{ frame: number; title: string }> = [
      { frame: 0, title: `Start (Frame 1)` },
      { frame: rep.maxRmsdFrame !== 0 && rep.maxRmsdFrame !== rep.frameCount - 1 ? rep.maxRmsdFrame : Math.floor((rep.frameCount - 1) / 2), title: `Transition (Frame ${(rep.maxRmsdFrame !== 0 && rep.maxRmsdFrame !== rep.frameCount - 1 ? rep.maxRmsdFrame : Math.floor((rep.frameCount - 1) / 2)) + 1})` },
      { frame: rep.frameCount - 1, title: `End (Frame ${rep.frameCount})` },
    ]
    const prevFrame = useEnsembleStore.getState().frame
    set({ layout: '2x2', title: `${rep.structureName} · 3DVA Conformational States` })
    let filled = 0
    for (let i = 0; i < pickedFrames.length; i++) {
      const pf = pickedFrames[i]
      eng.setEnsembleFrame(rep.structureId, pf.frame)
      const res = get().captureViewportToSlot(i, pf.title)
      if (res.ok) filled++
    }
    const chartRes = get().attachChartToSlot(3, 'traj')
    if (chartRes.ok) filled++
    eng.setEnsembleFrame(rep.structureId, prevFrame)
    return { ok: filled > 0, filled }
  },
}))

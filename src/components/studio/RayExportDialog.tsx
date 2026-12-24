'use client'

// 统一出版级图像导出对话框（Ray 高清光追 PNG + 矢量 SVG）：
// 整合高分辨率 Ray 渲染（width / supersample / transparent + 4K 内存护栏）与
// 矢量 SVG 导出（width / transparent + surface 跳过提示），内置实时画幅/透明棋盘格预览与
// 300 DPI 期刊物理尺寸估算；选项持久化 localStorage（mv-ray-opts）。
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Image as ImageIcon, PenLine, Sparkles, TriangleAlert } from 'lucide-react'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { useI18n, type DualText } from '@/i18n'
import { engineRef, useMolStore } from '@/lib/molecular/store'

/** 选项持久化键（读写均 try/catch 静默兜底） */
const OPTS_KEY = 'mv-ray-opts'

export type ExportFormat = 'ray' | 'svg'

/** Ray 导出参数面选项（width=null 即自适应：视口宽 × 2，引擎侧推导高度） */
export interface RayExportOpts {
  /** 目标宽度 px；null = 自适应（视口宽 × 2） */
  width: number | null
  /** 抗锯齿超采样倍率（1 / 1.5 / 2；内部高分辨率渲染后高质量降采样） */
  supersample: number
  /** 透明背景（出版合成用；软阴影仍作用于分子自身） */
  transparent: boolean
}

/** 矢量 SVG 导出参数 */
export interface SvgExportOpts {
  width: number
  transparent: boolean
}

interface StoredExportOpts extends RayExportOpts {
  svgWidth: number
}

/** 与引擎/命令行缺省一致：视口 2× + 1.5× 超采样 + 不透明（Toolbar 快捷「Ray 级渲染」项沿用） */
export const DEFAULT_RAY_OPTS: RayExportOpts = { width: null, supersample: 1.5, transparent: false }
export const DEFAULT_SVG_OPTS: SvgExportOpts = { width: 1600, transparent: false }

const RAY_WIDTH_CHOICES: { v: number | null; label: DualText }[] = [
  { v: null, label: { zh: '自适应 (2×)', en: 'Auto (2×)' } },
  { v: 1280, label: { zh: '1280', en: '1280' } },
  { v: 1920, label: { zh: '1920', en: '1920' } },
  { v: 2560, label: { zh: '2560', en: '2560' } },
  { v: 3840, label: { zh: '3840 (4K)', en: '3840 (4K)' } },
]

const SVG_WIDTH_CHOICES: { v: number; label: DualText }[] = [
  { v: 1280, label: { zh: '1280', en: '1280' } },
  { v: 1600, label: { zh: '1600 (默认)', en: '1600 (default)' } },
  { v: 2560, label: { zh: '2560', en: '2560' } },
  { v: 3840, label: { zh: '3840 (4K)', en: '3840 (4K)' } },
]

const SS_CHOICES: { v: number; label: DualText }[] = [
  { v: 1, label: { zh: '1×（快）', en: '1× (fast)' } },
  { v: 1.5, label: { zh: '1.5×（默认）', en: '1.5× (default)' } },
  { v: 2, label: { zh: '2×（最精细）', en: '2× (finest)' } },
]

const widthKey = (v: number | null) => (v === null ? 'auto' : String(v))

function snapChoice(v: number, choices: number[]): number {
  let best = choices[0]
  let bestD = Infinity
  for (const c of choices) {
    const d = Math.abs(c - v)
    if (d < bestD) { bestD = d; best = c }
  }
  return best
}

const LOW_MEM_GB = 4

function readDeviceMemoryGB(): number | undefined {
  if (typeof navigator === 'undefined') return undefined
  const dm = (navigator as { deviceMemory?: number }).deviceMemory
  return typeof dm === 'number' && dm > 0 ? dm : undefined
}

function loadOpts(): StoredExportOpts {
  const dm = readDeviceMemoryGB()
  const firstUse: StoredExportOpts = {
    ...DEFAULT_RAY_OPTS,
    supersample: dm !== undefined && dm <= LOW_MEM_GB ? 1 : DEFAULT_RAY_OPTS.supersample,
    svgWidth: DEFAULT_SVG_OPTS.width,
  }
  try {
    const raw = localStorage.getItem(OPTS_KEY)
    if (!raw) return firstUse
    const p = JSON.parse(raw) as Partial<StoredExportOpts>
    const w = p.width
    return {
      width: w === null ? null : typeof w === 'number' && w >= 320 && w <= 4096 ? snapChoice(w, [1280, 1920, 2560, 3840]) : null,
      supersample: typeof p.supersample === 'number' && p.supersample >= 1 && p.supersample <= 2 ? snapChoice(p.supersample, [1, 1.5, 2]) : 1.5,
      transparent: typeof p.transparent === 'boolean' ? p.transparent : false,
      svgWidth: typeof p.svgWidth === 'number' && p.svgWidth >= 320 && p.svgWidth <= 4096 ? snapChoice(p.svgWidth, [1280, 1600, 2560, 3840]) : 1600,
    }
  } catch {
    return firstUse
  }
}

/** 棋盘格 CSS 背景（用于透明导出预览） */
const CHECKERBOARD_STYLE: CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, rgba(148,163,184,0.22) 25%, transparent 25%), ' +
    'linear-gradient(-45deg, rgba(148,163,184,0.22) 25%, transparent 25%), ' +
    'linear-gradient(45deg, transparent 75%, rgba(148,163,184,0.22) 75%), ' +
    'linear-gradient(-45deg, transparent 75%, rgba(148,163,184,0.22) 75%)',
  backgroundSize: '12px 12px',
  backgroundPosition: '0 0, 0 6px, 6px -6px, -6px 0px',
}

/** 表单体挂 DialogContent 内：Radix 关闭即卸载 → useState 惰性读 localStorage 只在客户端真正打开时执行 */
function PublicationExportForm({
  initialFormat = 'ray',
  onOpenChange,
  onRender,
  onExportSvg,
}: {
  initialFormat?: ExportFormat
  onOpenChange: (v: boolean) => void
  onRender: (opts: RayExportOpts) => void
  onExportSvg?: (opts: SvgExportOpts) => void
}) {
  const { t } = useI18n()
  const [format, setFormat] = useState<ExportFormat>(initialFormat)
  const [opts, setOpts] = useState<StoredExportOpts>(() => loadOpts())
  const [deviceMem] = useState<number | undefined>(() => readDeviceMemoryGB())
  const lowMem = deviceMem !== undefined && deviceMem <= LOW_MEM_GB

  const structures = useMolStore(s => s.structures)
  const sceneBg = useMolStore(s => s.settings.background || '#ffffff')

  // 统计当前可见的 surface 表示法数量（用于矢量 SVG 模式提示）
  const visibleSurfaceCount = useMemo(() => {
    let n = 0
    for (const st of structures) {
      if (!st.visible) continue
      for (const r of st.reps) {
        if (r.visible && r.type === 'surface') n++
      }
    }
    return n
  }, [structures])

  // 读取真实视口尺寸，计算精确输出像素与 300 DPI 期刊物理尺寸
  const [viewportSize] = useState(() => {
    const eng = engineRef.current
    const cw = eng?.canvas.clientWidth || 1280
    const ch = eng?.canvas.clientHeight || 720
    return { cw, ch }
  })

  // 实时低分辨率预览图（随透明开关刷新）
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      const eng = engineRef.current
      if (!eng || !eng.hasStructures) {
        setPreviewUrl(null)
        return
      }
      try {
        const url = eng.capture({ scale: 0.45, transparent: opts.transparent })
        setPreviewUrl(url || null)
      } catch {
        setPreviewUrl(null)
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [opts.transparent, structures.length])

  // 每次变更即持久化
  useEffect(() => {
    try { localStorage.setItem(OPTS_KEY, JSON.stringify(opts)) } catch { /* 隐私模式等忽略 */ }
  }, [opts])

  const aspect = viewportSize.cw / Math.max(1, viewportSize.ch)
  const targetW = format === 'ray'
    ? (opts.width ?? Math.min(4096, Math.max(640, Math.round(viewportSize.cw * 2))))
    : opts.svgWidth
  const targetH = Math.max(240, Math.round(targetW / Math.max(0.25, aspect)))

  // 300 DPI 期刊印刷物理尺寸
  const mmW = Math.round((targetW / 300) * 25.4)
  const mmH = Math.round((targetH / 300) * 25.4)
  const inW = (targetW / 300).toFixed(2)
  const inH = (targetH / 300).toFixed(2)

  // 显存估算（仅 Ray 模式）
  const estW = Math.round(targetW * opts.supersample)
  const estH = Math.round(targetH * opts.supersample)
  const estMB = Math.round((estW * estH * 4 * 2) / 1048576)

  const journalTag = targetW <= 1350
    ? t({ zh: '期刊单栏 (~89–108 mm)', en: 'Single-column (~89–108 mm)' })
    : targetW <= 2700
      ? t({ zh: '期刊双栏 (~183–217 mm)', en: 'Double-column (~183–217 mm)' })
      : t({ zh: '4K 封面 / 海报级', en: '4K cover / poster' })

  const handleSubmit = () => {
    onOpenChange(false)
    if (format === 'svg' && onExportSvg) {
      onExportSvg({ width: opts.svgWidth, transparent: opts.transparent })
    } else {
      onRender({ width: opts.width, supersample: opts.supersample, transparent: opts.transparent })
    }
  }

  return (
    <>
      <DialogHeader className="gap-1.5 border-b border-border px-4 pb-2.5 pt-3.5">
        <DialogTitle className="flex items-center gap-2 text-sm">
          {format === 'ray'
            ? <Sparkles className="h-4 w-4 text-amber-500" aria-hidden />
            : <PenLine className="h-4 w-4 text-violet-500" aria-hidden />}
          {t({ zh: '出版级图像导出', en: 'Publication image export' })}
          <span className="mol-micro ml-auto mr-9 text-muted-foreground">
            {format === 'ray' ? 'RAY PNG' : 'VECTOR SVG'}
          </span>
        </DialogTitle>
        <DialogDescription className="text-xs">
          {t({
            zh: '统一管理 Ray 高清光追静帧与矢量 SVG 导出，支持透明背景合成与 300 DPI 尺寸预览。',
            en: 'Unified Ray soft-shadow PNG and lossless Vector SVG export with alpha transparency and 300 DPI size preview.',
          })}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3.5 px-4 py-3.5 text-xs">
        {/* 导出格式切换（Ray PNG vs 矢量 SVG） */}
        <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border/80 bg-muted/40 p-1">
          <button
            type="button"
            onClick={() => setFormat('ray')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
              format === 'ray'
                ? 'bg-background text-foreground shadow-sm ring-1 ring-border/70'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-amber-500" />
            <span>{t({ zh: 'Ray 高清 PNG', en: 'Ray HD PNG' })}</span>
          </button>
          <button
            type="button"
            onClick={() => setFormat('svg')}
            className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
              format === 'svg'
                ? 'bg-background text-foreground shadow-sm ring-1 ring-border/70'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <PenLine className="h-3.5 w-3.5 text-violet-500" />
            <span>{t({ zh: '矢量 SVG（可入稿）', en: 'Vector SVG (editable)' })}</span>
          </button>
        </div>

        {/* 实时构图与尺寸预览卡 */}
        <div className="flex items-stretch gap-3 rounded-lg border border-border bg-muted/25 p-2.5">
          {/* 缩略图画框（透明模式自动切换棋盘格） */}
          <div
            className="relative flex h-[84px] w-[132px] shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/80"
            style={opts.transparent ? CHECKERBOARD_STYLE : { backgroundColor: sceneBg }}
          >
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={t({ zh: '当前视口导出预览', en: 'Viewport export preview' })}
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="flex flex-col items-center gap-1 text-[10px] text-muted-foreground">
                <ImageIcon className="h-4 w-4 opacity-50" />
                <span>{t({ zh: '暂无结构', en: 'Empty scene' })}</span>
              </div>
            )}
            <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/65 px-1 py-0.5 font-mono text-[9px] leading-none text-white">
              {opts.transparent ? 'ALPHA' : format.toUpperCase()}
            </span>
          </div>

          {/* 尺寸 & 期刊 300 DPI 读数 */}
          <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
            <div>
              <div className="flex items-baseline gap-1.5">
                <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                  {targetW} × {targetH}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">px</span>
              </div>
              <div className="mt-0.5 text-[10px] text-muted-foreground">
                {t({
                  zh: `300 DPI 印刷：${mmW} × ${mmH} mm（${inW} × ${inH} in）`,
                  en: `300 DPI print: ${mmW} × ${mmH} mm (${inW} × ${inH} in)`,
                })}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1 pt-1">
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                {journalTag}
              </span>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {aspect.toFixed(2)}:1
              </span>
              {opts.transparent && (
                <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                  {t({ zh: '透明底', en: 'Alpha' })}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* 期刊出版快捷预设 */}
        <section className="space-y-1.5">
          <div className="mol-micro text-muted-foreground">{t({ zh: '出版快捷预设', en: 'Publication presets' })}</div>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {[
              { label: { zh: '单栏 1280', en: '1-col 1280' }, w: 1280, ss: 1.5, tr: false },
              { label: { zh: '双栏 2560', en: '2-col 2560' }, w: 2560, ss: 1.5, tr: false },
              { label: { zh: '4K 封面', en: '4K cover' }, w: 3840, ss: lowMem ? 1 : 1.5, tr: false },
              { label: { zh: '透明合成', en: 'Alpha 2560' }, w: 2560, ss: 1.5, tr: true },
            ].map((p, idx) => {
              const curW = format === 'ray' ? opts.width : opts.svgWidth
              const active = curW === p.w && opts.transparent === p.tr && (format === 'svg' || opts.supersample === p.ss)
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setOpts(o => ({
                    ...o,
                    width: p.w,
                    svgWidth: p.w,
                    supersample: p.ss,
                    transparent: p.tr,
                  }))}
                  className={`rounded-md border px-2 py-1.5 text-[11px] font-medium transition ${
                    active
                      ? 'border-primary/60 bg-primary/12 text-primary'
                      : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground'
                  }`}
                >
                  {t(p.label)}
                </button>
              )
            })}
          </div>
        </section>

        {/* 目标宽度 */}
        <section className="space-y-1.5">
          <div className="mol-micro text-muted-foreground">{t({ zh: '目标宽度', en: 'Target width' })}</div>
          {format === 'ray' ? (
            <ToggleGroup
              type="single"
              variant="outline"
              value={widthKey(opts.width)}
              onValueChange={v => { if (v) setOpts(o => ({ ...o, width: v === 'auto' ? null : parseInt(v, 10) })) }}
              aria-label={t({ zh: '目标宽度', en: 'Target width' })}
              className="flex w-full flex-wrap"
            >
              {RAY_WIDTH_CHOICES.map(w => (
                <ToggleGroupItem key={widthKey(w.v)} value={widthKey(w.v)} className="text-xs">
                  {t(w.label)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : (
            <ToggleGroup
              type="single"
              variant="outline"
              value={String(opts.svgWidth)}
              onValueChange={v => { if (v) setOpts(o => ({ ...o, svgWidth: parseInt(v, 10) })) }}
              aria-label={t({ zh: 'SVG 画板宽度', en: 'SVG viewBox width' })}
              className="flex w-full flex-wrap"
            >
              {SVG_WIDTH_CHOICES.map(w => (
                <ToggleGroupItem key={w.v} value={String(w.v)} className="text-xs">
                  {t(w.label)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
          {format === 'ray' && lowMem && opts.width === 3840 && opts.supersample >= 1.5 && (
            <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-amber-600 dark:text-amber-400">
              <TriangleAlert className="mt-px h-3 w-3 shrink-0" aria-hidden />
              <span>{t({
                zh: `低内存设备（~${deviceMem}GB）上 4K + 高超采样可能触发显存溢出，建议 1× 超采样或降一档宽度`,
                en: `On a low-memory device (~${deviceMem} GB), 4K + high supersampling may overflow VRAM — prefer 1× or a smaller width`,
              })}</span>
            </p>
          )}
        </section>

        {/* Ray 专属：抗锯齿超采样 */}
        {format === 'ray' && (
          <section className="space-y-1.5">
            <div className="mol-micro text-muted-foreground">{t({ zh: '抗锯齿超采样', en: 'Supersampling AA' })}</div>
            <ToggleGroup
              type="single"
              variant="outline"
              value={String(opts.supersample)}
              onValueChange={v => { if (v) setOpts(o => ({ ...o, supersample: parseFloat(v) })) }}
              aria-label={t({ zh: '抗锯齿超采样倍率', en: 'Supersampling factor' })}
              className="flex w-full"
            >
              {SS_CHOICES.map(s => (
                <ToggleGroupItem key={s.v} value={String(s.v)} className="text-xs">{t(s.label)}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </section>
        )}

        {/* 透明背景（Ray PNG 与矢量 SVG 通用） */}
        <section className="flex items-start gap-2.5">
          <Switch
            aria-label={t({ zh: '透明背景', en: 'Transparent background' })}
            checked={opts.transparent}
            onCheckedChange={v => setOpts(o => ({ ...o, transparent: v }))}
            className="mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">{t({ zh: '透明背景', en: 'Transparent background' })}</div>
            <p className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">
              {format === 'ray'
                ? t({ zh: '导出带 Alpha 通道的透明 PNG，软阴影仍作用于分子自身，方便 Illustrator / PPT 合成。', en: 'Exports alpha-transparent PNG while keeping soft self-shadows, ready for Illustrator or slides.' })
                : t({ zh: '移除 SVG 底层背景矩形，方便直接拖入 Illustrator / Inkscape / BioRender 排版。', en: 'Omits the background rectangle so the vector figure drops cleanly into Illustrator / Inkscape / BioRender.' })}
            </p>
          </div>
        </section>

        {/* 状态/护栏摘要条 */}
        {format === 'ray' ? (
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            <Sparkles className="mt-px h-3 w-3 shrink-0 text-amber-500" aria-hidden />
            <span>
              {t({
                zh: `内部 ${opts.supersample}× 超采样 · ≥2560px 自动升档 4096² 软阴影 · 约 ${estMB} MB 显存`,
                en: `Internal ${opts.supersample}× SSAA · 4096² soft shadows at ≥2560px · ≈ ${estMB} MB VRAM`,
              })}
            </span>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            {visibleSurfaceCount > 0 ? (
              <>
                <TriangleAlert className="mt-px h-3 w-3 shrink-0 text-amber-500" aria-hidden />
                <span className="text-amber-700 dark:text-amber-300">
                  {t({
                    zh: `检测到 ${visibleSurfaceCount} 个可见表面（Surface）表示法：矢量 SVG 仅导出卡通/棍棒/球棍/测距与标注并跳过表面；如需保留表面请切回 Ray PNG。`,
                    en: `${visibleSurfaceCount} visible Surface rep(s) detected: Vector SVG exports cartoon/sticks/ballstick/measurements/labels and skips surfaces; use Ray PNG to keep surfaces.`,
                  })}
                </span>
              </>
            ) : (
              <>
                <PenLine className="mt-px h-3 w-3 shrink-0 text-violet-500" aria-hidden />
                <span>
                  {t({
                    zh: '保留 3D 高光球体、双色圆头键、出版级描边以及测距虚线与残基标签，无限放大不失真。',
                    en: 'Preserves specular spheres, split-color bonds, publication ink outlines, 3D distance measurements and labels with infinite lossless zoom.',
                  })}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      <DialogFooter className="flex-row items-center gap-3 border-t border-border px-4 py-2.5">
        <span className="hidden text-[10px] text-muted-foreground/70 sm:inline">
          {t({ zh: '命令行：', en: 'CLI: ' })}
          <code className="rounded bg-muted px-1 font-mono">
            {format === 'ray'
              ? `ray ${opts.width ?? targetW} ${opts.supersample}${opts.transparent ? ' transparent' : ''}`
              : `svg ${opts.svgWidth}${opts.transparent ? ' transparent' : ''}`}
          </code>
        </span>
        <Button
          size="sm"
          className="ml-auto gap-1.5"
          onClick={handleSubmit}
        >
          {format === 'ray' ? <Sparkles className="h-3.5 w-3.5" aria-hidden /> : <PenLine className="h-3.5 w-3.5" aria-hidden />}
          {format === 'ray'
            ? t({ zh: '导出 Ray PNG', en: 'Export Ray PNG' })
            : t({ zh: '导出矢量 SVG', en: 'Export Vector SVG' })}
        </Button>
      </DialogFooter>
    </>
  )
}

export function RayExportDialog({
  open,
  onOpenChange,
  onRender,
  onExportSvg,
  initialFormat = 'ray',
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onRender: (opts: RayExportOpts) => void
  onExportSvg?: (opts: SvgExportOpts) => void
  initialFormat?: ExportFormat
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="mol-elevate-lg gap-0 p-0 sm:max-w-[500px]">
        <PublicationExportForm
          initialFormat={initialFormat}
          onOpenChange={onOpenChange}
          onRender={onRender}
          onExportSvg={onExportSvg}
        />
      </DialogContent>
    </Dialog>
  )
}

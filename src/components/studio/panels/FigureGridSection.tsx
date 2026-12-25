'use client'

// MolVision v6.6-A 轻量多面板科研组图器面板（Figure Composer 2.0）
// 支持 4 套期刊预设网格（2×2 / 1+2 / 1×3 / 2×1）、多 3D 视口快照入槽、复用 3DVA/LigPlot/PAE 图谱与 300 DPI PNG / SVG 导出
import { useRef, useState } from 'react'
import {
  ArrowLeftRight,
  Camera,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Download,
  FileJson,
  LayoutGrid,
  LineChart,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  buildFigureGridSvg,
  exportFigureGridPng,
  FIGURE_GRID_LAYOUTS,
  parseFigureRecipe,
  serializeFigureRecipe,
  useFigureGridStore,
  type FigureGridLayoutId,
} from '@/lib/molecular/figure-grid'
import { useTrajectoryStore } from '@/lib/molecular/trajectory-analysis'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

const LAYOUT_IDS: readonly FigureGridLayoutId[] = ['2x2', '1+2', '1x3', '2x1']

export function FigureGridSection() {
  const { t } = useI18n()
  const layout = useFigureGridStore((s) => s.layout)
  const title = useFigureGridStore((s) => s.title)
  const footnote = useFigureGridStore((s) => s.footnote)
  const theme = useFigureGridStore((s) => s.theme)
  const labelStyle = useFigureGridStore((s) => s.labelStyle)
  const slots = useFigureGridStore((s) => s.slots)

  const setLayout = useFigureGridStore((s) => s.setLayout)
  const setTitle = useFigureGridStore((s) => s.setTitle)
  const setFootnote = useFigureGridStore((s) => s.setFootnote)
  const setTheme = useFigureGridStore((s) => s.setTheme)
  const setLabelStyle = useFigureGridStore((s) => s.setLabelStyle)
  const updateSlotMeta = useFigureGridStore((s) => s.updateSlotMeta)
  const captureViewportToSlot = useFigureGridStore((s) => s.captureViewportToSlot)
  const restoreSlotView = useFigureGridStore((s) => s.restoreSlotView)
  const rerenderAllSlots = useFigureGridStore((s) => s.rerenderAllSlots)
  const applyRecipeBundle = useFigureGridStore((s) => s.applyRecipeBundle)
  const attachChartToSlot = useFigureGridStore((s) => s.attachChartToSlot)
  const swapSlots = useFigureGridStore((s) => s.swapSlots)
  const clearSlot = useFigureGridStore((s) => s.clearSlot)
  const clearAll = useFigureGridStore((s) => s.clearAll)
  const autoFillTrajectoryKeyframes = useFigureGridStore((s) => s.autoFillTrajectoryKeyframes)

  const trajReport = useTrajectoryStore((s) => s.report)
  const recipeInputRef = useRef<HTMLInputElement | null>(null)

  const [open, setOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)

  const spec = FIGURE_GRID_LAYOUTS[layout]
  const visibleSlots = slots.slice(0, spec.slotCount)
  const filledCount = visibleSlots.filter((s) => s.kind !== 'empty').length
  const rerenderableCount = visibleSlots.filter((s) => (s.kind === 'viewport' && Boolean(s.recipe)) || (s.kind === 'chart' && Boolean(s.sourceKind))).length

  const handleExportSvg = () => {
    const svg = buildFigureGridSvg(
      { layout, title, footnote, theme, labelStyle, slots },
      { hideEmptyPlaceholders: true },
    )
    downloadTextFile(`molvision-figure-${layout}.svg`, svg, 'image/svg+xml;charset=utf-8')
    setMsg(t({ zh: '已导出多面板矢量 SVG 出版图', en: 'Exported multi-panel vector SVG figure' }))
  }

  const handleExportPng = async () => {
    setExporting(true)
    const res = await exportFigureGridPng(
      { layout, title, footnote, theme, labelStyle, slots },
      { dpi: 300, widthMm: 180 },
    )
    setExporting(false)
    if (!res.ok) {
      setMsg(res.error ?? t({ zh: 'PNG 导出失败', en: 'PNG export failed' }))
      return
    }
    setMsg(
      t({
        zh: `已导出 300 DPI PNG（${res.widthPx}×${res.heightPx} px）`,
        en: `Exported 300 DPI PNG (${res.widthPx}×${res.heightPx} px)`,
      }),
    )
  }

  const handleExportRecipe = () => {
    const bundle = serializeFigureRecipe({ layout, title, footnote, theme, labelStyle, slots })
    downloadTextFile(
      `molvision-figure-${layout}.molvision-fig-recipe.json`,
      JSON.stringify(bundle, null, 2),
      'application/json;charset=utf-8',
    )
    setMsg(t({ zh: '已导出组图活体配方 JSON（不含大图，可跨版本重拍）', en: 'Exported live figure recipe JSON (re-renderable on new PDBs)' }))
  }

  const handleImportRecipe = async (file: File | null) => {
    if (!file) return
    try {
      const text = await file.text()
      const parsed = parseFigureRecipe(text)
      if (!parsed.ok) {
        setMsg(parsed.error)
        return
      }
      const res = applyRecipeBundle(parsed.bundle, { autoRerender: true })
      setMsg(
        t({
          zh: `已导入配方并按当前结构重拍 ${res.updated} 格`,
          en: `Imported recipe and re-rendered ${res.updated} panel(s)`,
        }),
      )
    } catch {
      setMsg(t({ zh: '读取配方文件失败', en: 'Failed to read recipe file' }))
    }
  }

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
          )}
          <LayoutGrid className="h-3.5 w-3.5 text-violet-500" />
          <span>{t({ zh: '多面板科研组图器', en: 'Figure Composer 2.0' })}</span>
          <span className="rounded bg-violet-500/15 px-1 py-0.5 font-mono text-[9px] text-violet-700 dark:text-violet-300">
            {filledCount}/{spec.slotCount}
          </span>
        </button>

        {filledCount > 0 && (
          <button
            type="button"
            onClick={() => {
              clearAll()
              setMsg(t({ zh: '已清空所有面板槽位', en: 'Cleared all panel slots' }))
            }}
            className="text-[10px] text-muted-foreground hover:text-rose-500"
            title={t({ zh: '清空全部槽位', en: 'Clear all slots' })}
          >
            {t({ zh: '清空', en: 'Clear' })}
          </button>
        )}
      </div>

      {open && (
        <div className="mt-2.5 space-y-2.5">
          {/* 预设网格选择 */}
          <div className="grid grid-cols-4 gap-1">
            {LAYOUT_IDS.map((id) => {
              const def = FIGURE_GRID_LAYOUTS[id]
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setLayout(id)}
                  className={cn(
                    'rounded border px-1 py-1 text-[9.5px] font-medium transition',
                    layout === id
                      ? 'border-violet-500/60 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : 'border-border/60 bg-background/60 text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t({ zh: def.labelZh.split(' ')[0], en: def.labelEn.split(' ')[0] })}
                </button>
              )
            })}
          </div>

          {/* 主题与角标样式 + 3DVA 一键填格 */}
          <div className="flex flex-wrap items-center justify-between gap-1 text-[9.5px]">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
                className="rounded border border-border/70 px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
              >
                {theme === 'light'
                  ? t({ zh: '出版白底', en: 'Print White' })
                  : t({ zh: '暗色背景', en: 'Dark Slide' })}
              </button>
              <button
                type="button"
                onClick={() => setLabelStyle(labelStyle === 'corner' ? 'badge' : 'corner')}
                className="rounded border border-border/70 px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
              >
                {labelStyle === 'corner'
                  ? t({ zh: '角标 A', en: 'Label A' })
                  : t({ zh: '徽章 [A]', en: 'Badge [A]' })}
              </button>
            </div>
            <div className="flex items-center gap-1">
              {rerenderableCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const res = rerenderAllSlots()
                    setMsg(
                      res.ok
                        ? t({
                            zh: `已按配方一键重拍 ${res.updated} 格（保留原视角）`,
                            en: `Re-rendered ${res.updated} panel(s) from live recipes`,
                          })
                        : (res.error ?? t({ zh: '没有可重拍的活体配方槽位', en: 'No re-renderable recipe slots' })),
                    )
                  }}
                  title={t({
                    zh: '替换新版结构或调整 σ 后，按各槽位保存的相机位姿一键批量重拍',
                    en: 'Batch re-render all panels using saved camera recipes on the active structure',
                  })}
                  className="flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                >
                  <RefreshCw className="h-2.5 w-2.5" />
                  <span>{t({ zh: '一键重拍', en: 'Re-render All' })}</span>
                </button>
              )}
              {trajReport && (
              <button
                type="button"
                onClick={() => {
                  const res = autoFillTrajectoryKeyframes()
                  setMsg(
                    res.ok
                      ? t({
                          zh: `已将 3DVA 关键帧与曲线一键填入 2×2 组图（${res.filled} 格）`,
                          en: `Auto-filled ${res.filled} panels from 3DVA keyframes & curve`,
                        })
                      : (res.error ?? 'Auto-fill failed'),
                  )
                }}
                className="flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              >
                <Sparkles className="h-2.5 w-2.5" />
                <span>{t({ zh: '3DVA 一键填格', en: '3DVA Auto-Fill' })}</span>
              </button>
            )}
            </div>
          </div>

          {/* 主标题与图注 */}
          <div className="space-y-1">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t({ zh: '图主标题（如 Figure 1 · Cryo-EM Structure）', en: 'Figure title' })}
              className="w-full rounded border border-border/70 bg-background px-2 py-1 text-[10.5px] font-medium outline-none focus:border-violet-500"
            />
            <input
              type="text"
              value={footnote}
              onChange={(e) => setFootnote(e.target.value)}
              placeholder={t({ zh: '底部图注（自动折行）', en: 'Figure footnote' })}
              className="w-full rounded border border-border/60 bg-background px-2 py-1 text-[10px] text-muted-foreground outline-none focus:border-violet-500"
            />
          </div>

          {/* 槽位卡片列表 */}
          <div className="space-y-1.5">
            {visibleSlots.map((slot, idx) => (
              <div
                key={slot.id}
                className="rounded-md border border-border/60 bg-background/60 p-1.5 space-y-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-violet-500/15 font-mono text-[10px] font-bold text-violet-700 dark:text-violet-300">
                    {slot.id}
                  </span>
                  <input
                    type="text"
                    value={slot.title}
                    onChange={(e) => updateSlotMeta(idx, { title: e.target.value })}
                    placeholder={t({ zh: `面板 ${slot.id} 标题`, en: `Panel ${slot.id} caption` })}
                    className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-[10px] font-medium outline-none hover:border-border/60 focus:border-violet-500"
                  />
                  {slot.recipe && (
                    <button
                      type="button"
                      onClick={() => {
                        const res = restoreSlotView(idx)
                        setMsg(
                          res.ok
                            ? t({ zh: `已还原面板 ${slot.id} 的拍摄视角`, en: `Restored Panel ${slot.id} camera view` })
                            : (res.error ?? 'Restore failed'),
                        )
                      }}
                      title={t({ zh: `还原面板 ${slot.id} 的相机视角`, en: `Jump to Panel ${slot.id} camera view` })}
                      className="text-sky-600 hover:text-sky-500 dark:text-sky-400"
                    >
                      <Crosshair className="h-3 w-3" />
                    </button>
                  )}
                  {idx < spec.slotCount - 1 && (
                    <button
                      type="button"
                      onClick={() => swapSlots(idx, idx + 1)}
                      title={t({ zh: `与面板 ${visibleSlots[idx + 1].id} 互换`, en: `Swap with ${visibleSlots[idx + 1].id}` })}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ArrowLeftRight className="h-3 w-3" />
                    </button>
                  )}
                  {slot.kind !== 'empty' && (
                    <button
                      type="button"
                      onClick={() => clearSlot(idx)}
                      title={t({ zh: '清空该面板', en: 'Clear panel' })}
                      className="text-muted-foreground hover:text-rose-500"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>

                {slot.dataUrl && (
                  <div className="overflow-hidden rounded border border-border/50 bg-muted/30">
                    <img
                      src={slot.dataUrl}
                      alt={`Panel ${slot.id}`}
                      className="h-20 w-full object-contain"
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      const res = captureViewportToSlot(idx)
                      setMsg(
                        res.ok
                          ? t({ zh: `已抓取 3D 视口至面板 ${slot.id}`, en: `Captured 3D viewport to Panel ${slot.id}` })
                          : (res.error ?? 'Capture failed'),
                      )
                    }}
                    className="flex items-center gap-1 rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[9.5px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                  >
                    <Camera className="h-2.5 w-2.5" />
                    <span>{t({ zh: '抓 3D', en: 'Snap 3D' })}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const res = attachChartToSlot(idx, 'traj')
                      setMsg(res.ok ? `Panel ${slot.id} ← 3DVA` : (res.error ?? 'Failed'))
                    }}
                    className="flex items-center gap-0.5 rounded border border-border/70 px-1.5 py-0.5 text-[9.5px] text-muted-foreground hover:text-foreground"
                  >
                    <LineChart className="h-2.5 w-2.5" />
                    <span>3DVA</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const res = attachChartToSlot(idx, 'ligplot')
                      setMsg(res.ok ? `Panel ${slot.id} ← LigPlot` : (res.error ?? 'Failed'))
                    }}
                    className="rounded border border-border/70 px-1.5 py-0.5 text-[9.5px] text-muted-foreground hover:text-foreground"
                  >
                    LigPlot
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const res = attachChartToSlot(idx, 'pae')
                      setMsg(res.ok ? `Panel ${slot.id} ← PAE` : (res.error ?? 'Failed'))
                    }}
                    className="rounded border border-border/70 px-1.5 py-0.5 text-[9.5px] text-muted-foreground hover:text-foreground"
                  >
                    PAE
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* 导出栏 */}
          <div className="grid grid-cols-2 gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={exporting || filledCount === 0}
              onClick={handleExportPng}
              className="flex items-center justify-center gap-1 rounded border border-violet-500/45 bg-violet-500/12 px-2 py-1.5 text-[10px] font-semibold text-violet-700 transition hover:bg-violet-500/20 disabled:opacity-45 dark:text-violet-300"
            >
              <Download className="h-3 w-3" />
              <span>{exporting ? '...' : t({ zh: '300 DPI PNG', en: '300 DPI PNG' })}</span>
            </button>
            <button
              type="button"
              disabled={filledCount === 0}
              onClick={handleExportSvg}
              className="flex items-center justify-center gap-1 rounded border border-border/70 bg-background/70 px-2 py-1.5 text-[10px] font-medium hover:border-violet-500/40 hover:text-violet-600 disabled:opacity-45 dark:hover:text-violet-400"
            >
              <Download className="h-3 w-3" />
              <span>{t({ zh: '矢量 SVG', en: 'Vector SVG' })}</span>
            </button>
          </div>

          {/* 活体配方 JSON 导出 / 导入 */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={filledCount === 0}
              onClick={handleExportRecipe}
              className="flex items-center justify-center gap-1 rounded border border-border/60 bg-background/60 px-2 py-1 text-[9.5px] text-muted-foreground hover:border-sky-500/40 hover:text-foreground disabled:opacity-45"
            >
              <FileJson className="h-2.5 w-2.5" />
              <span>{t({ zh: '导出配方', en: 'Save Recipe' })}</span>
            </button>
            <button
              type="button"
              onClick={() => recipeInputRef.current?.click()}
              className="flex items-center justify-center gap-1 rounded border border-border/60 bg-background/60 px-2 py-1 text-[9.5px] text-muted-foreground hover:border-sky-500/40 hover:text-foreground"
            >
              <Upload className="h-2.5 w-2.5" />
              <span>{t({ zh: '导入并重拍', en: 'Load Recipe' })}</span>
            </button>
            <input
              ref={recipeInputRef}
              type="file"
              accept=".json,.molvision-fig-recipe.json"
              className="hidden"
              onChange={(e) => {
                void handleImportRecipe(e.target.files?.[0] ?? null)
                e.target.value = ''
              }}
            />
          </div>

          {msg && <div className="text-[10px] text-violet-600 dark:text-violet-400">{msg}</div>}
        </div>
      )}
    </div>
  )
}

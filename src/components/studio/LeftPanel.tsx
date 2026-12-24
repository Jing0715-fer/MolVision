'use client'

// 左侧面板：图标栏 + 分页面板（结构/表示/颜色/选择/测量/分析/密度图/场景/信息）
// 面板宽度可拖拽调整（右缘把手，持久化 + 双击复位）
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Boxes, Info, Palette, Ruler, Settings2, Shapes, Target, ChevronLeft, FlaskConical, Grid3x3,
} from 'lucide-react'
import { useMolStore } from '@/lib/molecular/store'
import { WORKSPACE_PRESETS, useWorkspacePresetStore } from '@/lib/molecular/workspace-preset'
import { useI18n, type DualText } from '@/i18n'
import { cn } from '@/lib/utils'
import { StructuresPanel } from './panels/StructuresPanel'
import { RepsPanel } from './panels/RepsPanel'
import { ColorsPanel } from './panels/ColorsPanel'
import { SelectionPanel } from './panels/SelectionPanel'
import { MeasurePanel } from './panels/MeasurePanel'
import { AnalysisPanel } from './panels/AnalysisPanel'
import { MapsPanel } from './panels/MapsPanel'
import { ScenePanel } from './panels/ScenePanel'
import { InfoPanel } from './panels/InfoPanel'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'

const PANELS = [
  { key: 'structures', label: { zh: '结构', en: 'Structures' }, icon: Boxes, group: 0 },
  { key: 'reps', label: { zh: '表示法', en: 'Representations' }, icon: Shapes, group: 0 },
  { key: 'colors', label: { zh: '颜色', en: 'Colors' }, icon: Palette, group: 0 },
  { key: 'selection', label: { zh: '选择', en: 'Selection' }, icon: Target, group: 1 },
  { key: 'measure', label: { zh: '测量', en: 'Measure' }, icon: Ruler, group: 1 },
  { key: 'analysis', label: { zh: '分析', en: 'Analysis' }, icon: FlaskConical, group: 1 },
  { key: 'maps', label: { zh: '密度图', en: 'Maps' }, icon: Grid3x3, group: 1 },
  { key: 'scene', label: { zh: '场景', en: 'Scene' }, icon: Settings2, group: 2 },
  { key: 'info', label: { zh: '信息', en: 'Info' }, icon: Info, group: 2 },
] as const satisfies readonly { key: string; label: DualText; icon: typeof Boxes; group: number }[]

// —— 面板宽度拖拽（持久化） ——
const PANEL_W_KEY = 'molvision-panel-w'
const PANEL_W_MIN = 232
const PANEL_W_MAX = 460
const PANEL_W_DEFAULT = 292

function loadPanelWidth(): number {
  try {
    const v = parseFloat(localStorage.getItem(PANEL_W_KEY) ?? '')
    if (isNaN(v)) return PANEL_W_DEFAULT
    return Math.min(PANEL_W_MAX, Math.max(PANEL_W_MIN, v))
  } catch {
    return PANEL_W_DEFAULT
  }
}

function clampPanelWidth(w: number): number {
  return Math.min(PANEL_W_MAX, Math.max(PANEL_W_MIN, Math.round(w)))
}

/** 水合安全挂载标志（SSR/hydration 渲染用服务端快照 false，避免 localStorage 读取造成水合不一致） */
function useMounted(): boolean {
  return useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  )
}

export function LeftPanel() {
  const { t } = useI18n()
  const ui = useMolStore(s => s.ui)
  const setUi = useMolStore(s => s.setUi)
  const preset = useWorkspacePresetStore(s => s.preset)
  const setPreset = useWorkspacePresetStore(s => s.setPreset)
  const hydratePreset = useWorkspacePresetStore(s => s.hydrate)
  const [mobileOpen, setMobileOpen] = useState(false)
  // 面板宽度：拖拽中用户值优先；否则恢复持久化宽度（水合后；首帧用默认值避免 SSR 不一致）
  const mounted = useMounted()
  const [userW, setUserW] = useState<number | null>(null)
  const panelW = userW ?? (mounted ? loadPanelWidth() : PANEL_W_DEFAULT)
  const drag = useRef<{ startX: number; startW: number } | null>(null)

  useEffect(() => {
    hydratePreset()
  }, [hydratePreset])

  const onHandleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault() // 防止拖拽中选中文本
    drag.current = { startX: e.clientX, startW: panelW }
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const onHandleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    const w = clampPanelWidth(drag.current.startW + (e.clientX - drag.current.startX))
    setUserW(w)
    try { localStorage.setItem(PANEL_W_KEY, String(w)) } catch { /* ignore */ }
  }
  const onHandleUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const resetWidth = () => {
    setUserW(null)
    try { localStorage.removeItem(PANEL_W_KEY) } catch { /* ignore */ }
  }

  const activePanelObj = PANELS.find(p => p.key === ui.panel)
  const ActivePanelIcon = activePanelObj?.icon

  const content = (inSheet: boolean) => (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/70 bg-foreground/[0.02] px-3.5">
        <span className="flex items-center gap-2 text-[11.5px] font-semibold tracking-[0.04em] text-foreground/90">
          {ActivePanelIcon && <ActivePanelIcon className="h-3.5 w-3.5 text-primary" aria-hidden />}
          {activePanelObj ? t(activePanelObj.label) : null}
        </span>
        <button
          onClick={() => {
            setUi({ panelOpen: false })
            // 抽屉内折叠：同时关 Sheet（否则抽屉悬浮在屏幕上）
            if (inSheet) setMobileOpen(false)
          }}
          aria-label={t({ zh: '折叠面板（点击左侧图标恢复）', en: 'Collapse the panel (click a left icon to reopen)' })}
          title={t({ zh: '折叠面板', en: 'Collapse panel' })}
          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      </div>
      {/* v5.9 场景工作区预设切换条（全部 / 电镜验收 / 药化 SAR / 抗体评估） */}
      <div
        role="group"
        aria-label={t({ zh: '场景工作区预设', en: 'Workspace scenario presets' })}
        className="flex shrink-0 items-center gap-1 border-b border-border/60 bg-muted/30 px-2 py-1.5 dark:bg-background/40"
      >
        {WORKSPACE_PRESETS.map((wp) => {
          const active = preset === wp.id
          return (
            <button
              key={wp.id}
              type="button"
              onClick={() => setPreset(wp.id, { switchPanel: wp.id !== 'all' })}
              title={`${t(wp.label)} — ${t(wp.desc)}`}
              className={cn(
                'flex-1 cursor-pointer rounded-md px-1.5 py-1 text-[10px] font-medium transition',
                active
                  ? 'bg-primary/15 text-primary ring-1 ring-primary/30'
                  : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
              )}
            >
              {t(wp.shortLabel)}
            </button>
          )
        })}
      </div>
      <div className="mol-scroll flex-1 overflow-y-auto">
        {ui.panel === 'structures' && <StructuresPanel />}
        {ui.panel === 'reps' && <RepsPanel />}
        {ui.panel === 'colors' && <ColorsPanel />}
        {ui.panel === 'selection' && <SelectionPanel />}
        {ui.panel === 'measure' && <MeasurePanel />}
        {ui.panel === 'analysis' && <AnalysisPanel />}
        {ui.panel === 'maps' && <MapsPanel />}
        {ui.panel === 'scene' && <ScenePanel />}
        {ui.panel === 'info' && <InfoPanel />}
      </div>
    </div>
  )

  return (
    <>
      {/* 桌面端 */}
      <aside className="hidden md:flex">
        {/* 图标栏：微沉色槽 + 分组发丝线 + 侧缘缺口激活态 */}
        <nav className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border/80 bg-muted/40 py-2.5 dark:bg-background/95">
          {PANELS.map((p, i) => {
            const showSep = i > 0 && p.group !== PANELS[i - 1].group
            const active = ui.panel === p.key && ui.panelOpen
            return (
              <div key={p.key} className="flex w-full flex-col items-center">
                {showSep && <div className="my-1.5 h-px w-5 bg-border/80" />}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={() => setUi({ panel: p.key, panelOpen: ui.panel === p.key ? !ui.panelOpen : true })}
                      aria-label={t(p.label)}
                      title={t(p.label)}
                      className={cn(
                        'relative flex h-8.5 w-8.5 cursor-pointer items-center justify-center rounded-lg transition-all duration-150 active:scale-95',
                        active
                          ? 'bg-primary/14 text-primary shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ring-1 ring-primary/25'
                          : 'text-muted-foreground hover:bg-accent/80 hover:text-foreground',
                      )}
                    >
                      {active && <span className="rail-notch" />}
                      <p.icon className="h-4 w-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right">{t(p.label)}</TooltipContent>
                </Tooltip>
              </div>
            )
          })}
          <div className="mt-auto flex flex-col items-center gap-1 pt-2">
            <div className="h-px w-5 bg-border/80" />
            <span className="mol-micro select-none text-muted-foreground/45">v5</span>
          </div>
        </nav>
        {/* 面板内容（独立于图标栏的柔和表面层次 + 宽度可拖拽） */}
        {ui.panelOpen && (
          <div className="relative shrink-0 border-r border-border/80 bg-card/65 backdrop-blur-sm dark:bg-card/40" style={{ width: panelW }}>
            {content(false)}
            {/* 拖拽把手：悬停/拖拽时高亮 */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t({ zh: '拖拽调整面板宽度（双击复位）', en: 'Drag to resize the panel (double-click to reset)' })}
              title={t({ zh: '拖拽调整宽度 · 双击复位', en: 'Drag to resize · double-click to reset' })}
              onPointerDown={onHandleDown}
              onPointerMove={onHandleMove}
              onPointerUp={onHandleUp}
              onDoubleClick={resetWidth}
              className={cn(
                'group absolute right-0 top-0 z-10 h-full w-1.5 cursor-col-resize select-none',
                'after:absolute after:right-0 after:top-1/2 after:h-10 after:w-[3px] after:-translate-y-1/2 after:rounded-full after:bg-transparent after:transition-colors',
                'hover:after:bg-primary/60 active:after:bg-primary',
              )}
            />
          </div>
        )}
      </aside>

      {/* 移动端抽屉入口 FAB：右下角 44px 触达标准（避让左上角 REC 录制徽章） */}
        <button
          onClick={() => setMobileOpen(true)}
          aria-label={t({ zh: '打开控制面板', en: 'Open the control panel' })}
          className="absolute bottom-24 right-4 z-20 flex h-11 w-11 items-center justify-center rounded-lg border border-border bg-card mol-elevate transition md:hidden"
        >
          <Boxes className="h-5 w-5" />
        </button>
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-[300px] p-0">
          <SheetTitle className="sr-only">{t({ zh: '控制面板', en: 'Control panel' })}</SheetTitle>
          {content(true)}
        </SheetContent>
      </Sheet>
    </>
  )
}

export function PanelHint({ children }: { children: React.ReactNode }) {
  return (
    <p className="mx-3 mb-2.5 rounded-lg border border-border/60 bg-muted/45 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground dark:bg-foreground/[0.03]">
      {children}
    </p>
  )
}

/** 分区标题：primary 刻线锚点 + 大写微标签（与工具栏/仪表条同一仪器语言） */
export function SectionTitle({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-3 pt-3.5 pb-1.5">
      <h3 className="mol-micro flex items-center gap-1.5 text-foreground/70">
        <span className="h-2.5 w-[2.5px] rounded-full bg-primary" aria-hidden />
        {children}
      </h3>
      {right}
    </div>
  )
}

export { }

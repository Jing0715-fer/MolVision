'use client'

// MolVision 欢迎页 V5「分子工作室」重构（方案 A）：
// ─────────────────────────────────────────────────────────────────────────────
// 结构（明暗双主题：深海石板蓝灰灯箱 / Nature 明净宣纸工作台）：
//   顶栏：品牌 + v5.0 胶囊 + 语言切换 + 明暗主题切换 + GitHub
//   Hero（左右非对称 7:5 工作室布局）：
//     左：状态胶囊 + 大标题 + 导语 + 智能命令条（PDB / 分享链接）+ 3 列快捷功能卡
//         （热门示例试玩 · 本地结构拖放 · AI 分子助手）+ 会话恢复条
//     右：交互式「精选论文图版橱窗」（4 支代表模板轮播/手选 + 渲染参数标签 + 一键复现主 CTA）
//   编辑精选 Bento（1 大 + 4 小高频科研场景，打破 56 卡片平铺单调）
//   全部 56 套论文图式图鉴（sticky 分类胶囊 + 实时关键词搜索 + 4 列灯箱装裱卡片）
//   页脚（待机遥测）+ 悬浮 AI 助手入口 + 全页拖放遮罩
// ─────────────────────────────────────────────────────────────────────────────
import { useEffect, useRef, useState } from 'react'
import { useTheme } from 'next-themes'
import { toast } from 'sonner'
import {
  ArrowLeft, ArrowRight, ArrowUpRight, BookOpenText, ChevronRight,
  FileUp, FolderOpen, Github, ImagePlus, Layers, Link2, Loader2, Moon, Pencil, Play,
  Search, Sparkles, Sun, Wand2, X,
} from 'lucide-react'
import { useMolStore } from '@/lib/molecular/store'
import { useI18n, tt, type DualText } from '@/i18n'
import { fetchPdbId, loadFiles } from '@/lib/molecular/loader'
import {
  demoThenApply, FIGURE_CATEGORIES, FIGURE_TEMPLATES,
  type FigureCategory, type FigureTemplate,
} from '@/lib/molecular/figure-templates'
import { useCustomTemplates } from '@/lib/molecular/custom-templates'
import { applyShareLinkFromText } from '@/lib/molecular/share-link'
import { ACCENT, TPL_ICONS } from './FigureTemplatesDialog'
import { SessionResumeSlot } from './SessionResumeCard'
import { AgentPanel } from './AgentPanel'
import { LanguageToggle } from './LanguageToggle'
import { cn } from '@/lib/utils'

const QUICK_EXAMPLES: { id: string; label: DualText }[] = [
  { id: '4HHB', label: { zh: '血红蛋白', en: 'Hemoglobin' } },
  { id: '6LU7', label: { zh: '主蛋白酶', en: 'Mpro' } },
  { id: '1BL8', label: { zh: '钾通道', en: 'K+ Channel' } },
  { id: '1EMA', label: { zh: 'GFP', en: 'GFP' } },
]

const SHOWCASE_SPECS: { id: string; badge: string; short: DualText }[] = [
  { id: 'rainbow-overview', badge: 'FXAA · Scharr', short: { zh: '彩虹全景', en: 'Rainbow' } },
  { id: 'ligand-pocket', badge: 'Pocket · 6LU7', short: { zh: '配体口袋', en: 'Ligand Pocket' } },
  { id: 'selectivity-filter', badge: 'K+ Filter · 2.0 Å', short: { zh: '离子滤器', en: 'K+ Filter' } },
  { id: 'density-map', badge: 'Cryo-EM · Mesh', short: { zh: '密度叠加', en: 'Density Map' } },
]

const BENTO_HERO_ID = 'electrostatic-surface'
const BENTO_SUB_IDS = ['gpcr-retinal-pocket', 'pore-analysis', 'nucleosome-dna'] as const

// ── 共用缩略图（引擎真实渲染 PNG；缺图 → 强调色渐变占位；自定义模板为 dataURL） ──
function PlateImg({ tpl, alt, className }: { tpl: FigureTemplate; alt: string; className?: string }) {
  const [imgOk, setImgOk] = useState(true)
  const a = ACCENT[tpl.accent]
  if (!imgOk) {
    return (
      <span aria-hidden className={cn('absolute inset-0 flex items-center justify-center bg-gradient-to-br', a.grad)}>
        <BookOpenText className={cn('h-8 w-8 opacity-60', a.text)} />
      </span>
    )
  }
  return (
    <img
      src={tpl.custom && tpl.thumb ? tpl.thumb : `/templates/${tpl.id}.png?v=5`}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setImgOk(false)}
      className={className}
    />
  )
}

// ── 演示徽章（移动端横滚卡） ──
function DemoBadge({ demo, compact }: { demo: string; compact?: boolean }) {
  return (
    <span
      className={cn(
        'absolute bottom-2 right-2 flex items-center gap-1 rounded-full bg-zinc-950/80 px-2 font-mono text-[9px] font-semibold leading-none text-white backdrop-blur-sm',
        compact ? 'h-5' : 'h-5.5 py-0.5 text-[9.5px]',
      )}
    >
      <Play className="h-2 w-2 fill-primary text-primary" aria-hidden />
      {demo}
    </span>
  )
}

// ── 移动端分类横滚行卡片 ──
function RowCard({ tpl, delay, busy, onDemo }: {
  tpl: FigureTemplate
  delay: string
  busy: boolean
  onDemo: () => void
}) {
  const { t } = useI18n()
  const Icon = TPL_ICONS[tpl.id] ?? BookOpenText
  const a = ACCENT[tpl.accent]
  return (
    <button
      type="button"
      data-welcome-row-card={tpl.id}
      onClick={onDemo}
      disabled={busy}
      title={t({
        zh: `加载演示结构 ${tpl.demo} 并应用「${t(tpl.name)}」图式`,
        en: `Load demo structure ${tpl.demo} with the "${t(tpl.name)}" style applied`,
      })}
      className={cn(
        'rise-in welcome-card group relative w-[138px] shrink-0 cursor-pointer snap-start overflow-hidden rounded-xl text-left sm:w-[150px]',
        a.text,
      )}
      style={{ animationDelay: delay }}
    >
      <span className="plate-bezel block !p-1.5">
        <span className="plate-window block aspect-[16/10] w-full">
          <PlateImg
            tpl={tpl}
            alt={t(tpl.tagline)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
          <DemoBadge demo={tpl.demo} compact />
          {tpl.custom && (
            <span className="absolute left-1.5 top-1.5 rounded bg-violet-600/90 px-1.5 py-0.5 font-mono text-[8px] font-bold tracking-[0.1em] text-white">
              {t({ zh: '自定义', en: 'CUSTOM' })}
            </span>
          )}
          {busy && (
            <span className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[1px]">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
            </span>
          )}
        </span>
      </span>
      <span className="flex items-center gap-1.5 px-2.5 py-2">
        <Icon className={cn('h-3 w-3 shrink-0', a.text)} aria-hidden />
        <span className="truncate text-[11.5px] font-medium leading-tight text-foreground">{t(tpl.name)}</span>
      </span>
    </button>
  )
}

// ── 画廊图版卡（明暗双主题装裱托盘 + 精简元数据） ──
function GalleryCard({ tpl, index, busy, onDemo, onEdit }: {
  tpl: FigureTemplate
  index: number
  busy: boolean
  onDemo: () => void
  onEdit?: () => void
}) {
  const { t } = useI18n()
  const figLabel = t({ zh: `图 ${String(index + 1).padStart(2, '0')}`, en: `Fig. ${String(index + 1).padStart(2, '0')}` })

  return (
    <article className="rise-in group relative" style={{ animationDelay: `${Math.min(180 + index * 16, 520)}ms` }}>
      <button
        type="button"
        onClick={onDemo}
        disabled={busy}
        title={t({
          zh: `加载演示结构 ${tpl.demo} 并应用「${t(tpl.name)}」图式`,
          en: `Load demo structure ${tpl.demo} with the "${t(tpl.name)}" style applied`,
        })}
        className="welcome-card block w-full cursor-pointer overflow-hidden rounded-2xl text-left hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:pointer-events-none disabled:opacity-60 motion-reduce:hover:translate-y-0"
      >
        <span className="plate-bezel block">
          <span className="plate-window block aspect-[16/10] w-full">
            <PlateImg
              tpl={tpl}
              alt={t(tpl.tagline)}
              className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.035] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
            />
            {tpl.custom && (
              <span className="absolute left-2 top-2 rounded-md bg-violet-600/90 px-1.5 py-0.5 font-mono text-[8.5px] font-bold tracking-[0.1em] text-white shadow-sm">
                {t({ zh: '自定义', en: 'CUSTOM' })}
              </span>
            )}
            <span className={cn(
              'absolute bottom-2 right-2 flex h-6 items-center gap-1 rounded-full bg-slate-950/85 px-2.5 font-mono text-[10px] font-semibold text-white shadow-sm backdrop-blur-md transition-all duration-200',
              'opacity-100 sm:translate-y-1 sm:opacity-0 sm:group-hover:translate-y-0 sm:group-hover:opacity-100 sm:focus-within:translate-y-0 sm:focus-within:opacity-100',
            )}>
              <Play className="h-2.5 w-2.5 fill-primary text-primary" aria-hidden />
              {t({ zh: '演示', en: 'Demo' })} {tpl.demo}
            </span>
            {busy && (
              <span className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[2px]">
                <Loader2 className="h-5 w-5 animate-spin text-primary" />
              </span>
            )}
          </span>
        </span>

        <span className="block px-3.5 pb-3 pt-2.5">
          <span className="flex items-center gap-2">
            <span className="truncate text-[13.5px] font-semibold leading-tight tracking-[-0.01em] text-foreground">{t(tpl.name)}</span>
            <span className="ml-auto shrink-0 rounded-md bg-primary/12 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums leading-none text-primary">
              {tpl.demo}
            </span>
          </span>
          <span className="mt-1.5 line-clamp-2 text-[11.5px] leading-[1.5] text-muted-foreground/90" title={t(tpl.tagline)}>
            {t(tpl.tagline)}
          </span>
          <span className="mt-2 flex items-center gap-1.5 border-t border-foreground/[0.07] pt-2 font-mono text-[9.5px] text-muted-foreground/80">
            <span className="shrink-0 font-semibold uppercase tracking-[0.08em] text-foreground/65">{figLabel}</span>
            <span className="truncate">· {tpl.citation.journal} {tpl.citation.year}</span>
            <span className="ml-auto shrink-0 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[9px] text-muted-foreground">
              {tpl.commands.length} {t({ zh: '步', en: 'steps' })}
            </span>
          </span>
        </span>
      </button>

      {tpl.custom && onEdit && (
        <div
          role="group"
          aria-label={t({ zh: '自定义模板管理', en: 'Custom template management' })}
          className="mt-2 flex items-center gap-1.5 border-t border-foreground/10 pt-2"
        >
          <span className="font-mono text-[9px] font-bold uppercase tracking-[0.12em] text-violet-500/90">UGC</span>
          <span className="truncate text-[10px] text-muted-foreground">{t({ zh: '自定义模板', en: 'Custom template' })}</span>
          <button
            type="button"
            data-welcome-tpl-edit
            onClick={onEdit}
            title={t({ zh: '编辑这张模板的命令序列与元数据', en: "Edit this template's command recipe and metadata" })}
            className="ml-auto inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 text-[10.5px] font-semibold text-violet-600 transition-colors hover:text-violet-500 dark:text-violet-400 dark:hover:text-violet-300"
          >
            <Pencil className="h-3 w-3" aria-hidden />
            {t({ zh: '编辑', en: 'Edit' })}
          </button>
        </div>
      )}
    </article>
  )
}

function SectionEyebrow({ code, children }: { code: string; children: React.ReactNode }) {
  return (
    <div className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-primary">
      {code} · {children}
    </div>
  )
}

export function WelcomeScreen() {
  const { t } = useI18n()
  const { resolvedTheme, setTheme } = useTheme()
  const loading = useMolStore(s => s.loading)
  const loadingMsg = useMolStore(s => s.loadingMsg)
  const agentOpen = useMolStore(s => s.ui.agentOpen)
  const setUi = useMolStore(s => s.setUi)
  const customs = useCustomTemplates()
  const [id, setId] = useState('')
  const [tplQuery, setTplQuery] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [filter, setFilter] = useState<FigureCategory | 'all' | 'mine'>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [showcaseIdx, setShowcaseIdx] = useState(0)
  const [showcasePaused, setShowcasePaused] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const allTemplates = [...FIGURE_TEMPLATES, ...customs]
  const byCat =
    filter === 'all' ? allTemplates
    : filter === 'mine' ? customs
    : allTemplates.filter(x => x.category === filter)
  const q = tplQuery.trim().toLowerCase()
  const shown = q
    ? byCat.filter(tpl => (
      tpl.name.zh.toLowerCase().includes(q) ||
      tpl.name.en.toLowerCase().includes(q) ||
      tpl.tagline.zh.toLowerCase().includes(q) ||
      tpl.tagline.en.toLowerCase().includes(q) ||
      tpl.demo.toLowerCase().includes(q) ||
      tpl.id.toLowerCase().includes(q) ||
      tpl.tags.some(tg => tg.zh.toLowerCase().includes(q) || tg.en.toLowerCase().includes(q))
    ))
    : byCat

  // Hero 右侧橱窗精选（4 支代表图式，悬停暂停自动轮播）
  const showcaseItems = SHOWCASE_SPECS
    .map(sp => {
      const tpl = FIGURE_TEMPLATES.find(x => x.id === sp.id)
      return tpl ? { ...sp, tpl } : null
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
  const activeShowcase = showcaseItems[showcaseIdx % Math.max(showcaseItems.length, 1)]

  // 编辑精选 Bento（1 大 + 4 小）
  const bentoHero = FIGURE_TEMPLATES.find(x => x.id === BENTO_HERO_ID)
  const bentoSubs = BENTO_SUB_IDS
    .map(bid => FIGURE_TEMPLATES.find(x => x.id === bid))
    .filter((x): x is FigureTemplate => Boolean(x))

  const catRows: { key: string; label: DualText; tpls: FigureTemplate[] }[] = [
    ...FIGURE_CATEGORIES.filter(c => c.key !== 'all').map(c => ({
      key: c.key as string,
      label: c.label,
      tpls: allTemplates.filter(x => x.category === c.key),
    })),
    ...(customs.length > 0 ? [{
      key: 'mine',
      label: { zh: '我的模板', en: 'My templates' },
      tpls: customs,
    }] : []),
  ]

  const trimmed = id.trim()
  const shareDetected = /#s=/.test(trimmed)
  const pdbDetected = !shareDetected && /^[0-9][A-Za-z0-9]{3}$/.test(trimmed)
  const canSubmit = (shareDetected || pdbDetected) && !loading

  useEffect(() => {
    if (window.matchMedia('(pointer: fine)').matches) inputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (showcasePaused || showcaseItems.length < 2) return
    const timer = window.setInterval(() => {
      setShowcaseIdx(i => (i + 1) % showcaseItems.length)
    }, 6500)
    return () => window.clearInterval(timer)
  }, [showcasePaused, showcaseItems.length])

  const submitId = () => {
    const v = id.trim()
    if (!v || loading) return
    if (/#s=/.test(v)) {
      void applyShareLinkFromText(v)
      return
    }
    const up = v.toUpperCase()
    if (/^[0-9][A-Z0-9]{3}$/.test(up)) {
      void fetchPdbId(up)
      return
    }
    toast.error(tt({
      zh: '请输入 4 位 PDB 编号（如 4HHB），或粘贴 MolVision 分享链接',
      en: 'Enter a 4-character PDB ID (e.g. 4HHB) or paste a MolVision share link',
    }))
  }

  const demo = async (tpl: FigureTemplate) => {
    if (busyId || loading) return
    setBusyId(tpl.id)
    try {
      const ok = await demoThenApply(tpl)
      if (ok) {
        toast.success(tt({ zh: `演示就绪：「${t(tpl.name)}」on ${tpl.demo}`, en: `Demo ready: "${t(tpl.name)}" on ${tpl.demo}` }))
      }
    } catch {
      toast.error(tt({ zh: '演示加载失败——请稍后重试', en: 'Demo failed to load — please retry' }))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div
      className="welcome-canvas relative flex h-full w-full flex-col overflow-hidden"
      onDragOver={e => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
      }}
      onDrop={e => {
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.files?.length) loadFiles(e.dataTransfer.files)
      }}
    >
      {/* ── 顶栏：品牌 + v5.0 + 语言 + 明暗双主题切换 + GitHub ── */}
      <header
        data-welcome-topbar
        className="welcome-in relative z-30 flex h-13 shrink-0 items-center gap-2.5 border-b border-foreground/[0.08] bg-background/85 px-4 backdrop-blur-md sm:px-6"
        style={{ animationDelay: '30ms' }}
      >
        <svg viewBox="0 0 28 28" className="h-[20px] w-[20px] shrink-0" aria-hidden>
          <polygon points="14,1 25.1,7.25 25.1,20.75 14,27 2.9,20.75 2.9,7.25" className="fill-primary" />
          <g fill="none" stroke="currentColor" strokeWidth="1" className="text-primary-foreground" opacity="0.9">
            <ellipse cx="14" cy="14" rx="8" ry="3" />
            <ellipse cx="14" cy="14" rx="8" ry="3" transform="rotate(60 14 14)" />
          </g>
        </svg>
        <span className="text-[15px] font-semibold leading-none tracking-[-0.015em]">MolVision</span>
        <span className="hidden rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[9.5px] font-semibold leading-none text-primary sm:inline">
          v5.0
        </span>
        <div className="flex-1" />
        <div className="flex shrink-0 items-center gap-1.5">
          <LanguageToggle variant="default" />
          <span className="mx-0.5 h-3.5 w-px bg-foreground/12" aria-hidden />
          <button
            onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
            suppressHydrationWarning
            aria-label={t({ zh: '切换明净浅色 / 深海暗黑主题', en: 'Toggle light / dark theme' })}
            title={t({ zh: '切换明净浅色 / 深海暗黑主题', en: 'Switch between Light Editorial & Deep Slate Dark themes' })}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-foreground/[0.1] bg-card/80 px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors duration-150 hover:border-primary/45 hover:text-foreground"
          >
            <Sun className="hidden h-3.5 w-3.5 text-amber-400 dark:block" />
            <Moon className="h-3.5 w-3.5 text-slate-600 dark:hidden" />
            <span className="hidden sm:inline dark:hidden">{t({ zh: '深海暗黑', en: 'Dark' })}</span>
            <span className="hidden sm:dark:inline">{t({ zh: '明净浅色', en: 'Light' })}</span>
          </button>
          <a
            href="https://github.com/Jing0715-fer/MolVision"
            target="_blank"
            rel="noreferrer"
            aria-label={t({ zh: 'GitHub 仓库', en: 'GitHub repository' })}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <Github className="h-4 w-4" />
          </a>
        </div>
      </header>

      {/* ── 主体滚动区 ── */}
      <div className="mol-scroll relative z-10 min-h-0 flex-1 overflow-y-auto">

        {/* ══ Hero：左右非对称「分子工作室」（左控台 + 右主视觉橱窗） ══ */}
        <section className="relative overflow-hidden">
          <div aria-hidden className="hero-grid-bg pointer-events-none absolute inset-0" />
          <div aria-hidden className="hero-grid-glow pointer-events-none absolute inset-0" />
          <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-foreground/[0.12] to-transparent" />

          <div className="relative mx-auto grid w-full max-w-[1280px] grid-cols-1 items-center gap-8 px-4 pb-9 pt-8 sm:px-8 lg:grid-cols-12 lg:gap-10 lg:pb-11 lg:pt-10">

            {/* ── 左列（7/12）：品牌叙事 + 智能命令条 + 3 列功能快捷卡 ── */}
            <div className="lg:col-span-7">
              <div
                className="welcome-in inline-flex h-7 items-center gap-2 rounded-full border border-primary/25 bg-primary/[0.08] px-3"
                style={{ animationDelay: '50ms' }}
              >
                <span aria-hidden className="relative flex h-1.5 w-1.5 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-60 motion-reduce:hidden" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-primary" />
                </span>
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.13em] text-primary">
                  RCSB · AlphaFold · {t({ zh: '56 论文图式工作台', en: '56-Recipe Molecular Studio' })}
                </span>
              </div>

              <h1
                className="welcome-in mt-4 text-balance font-semibold tracking-[-0.035em] text-[clamp(32px,4.4vw,52px)] leading-[1.06] text-foreground dark:bg-gradient-to-br dark:from-white dark:via-slate-100 dark:to-slate-400 dark:bg-clip-text dark:text-transparent"
                style={{ animationDelay: '90ms' }}
              >
                {t({ zh: '看清每一个原子。', en: 'Every atom, in focus.' })}
              </h1>

              <p
                className="welcome-in mt-3.5 max-w-[560px] text-[14.5px] leading-[1.7] text-muted-foreground"
                style={{ animationDelay: '130ms' }}
              >
                {t({
                  zh: '浏览器内直连 RCSB 与 AlphaFold，一站式完成高清 3D 渲染、库仑静电势表面、19 氨基酸饱和突变扫描与顶刊论文图排版。',
                  en: 'Direct browser access to RCSB & AlphaFold — HD 3D rendering, Coulombic ESP surfaces, 19-AA saturation mutagenesis, and publication-grade figure layout.',
                })}
              </p>

              {/* 智能命令条 */}
              <form
                onSubmit={e => { e.preventDefault(); submitId() }}
                className={cn(
                  'welcome-in group mt-6 flex w-full items-center gap-2 rounded-2xl border bg-card/95 py-1.5 pl-4 pr-1.5 shadow-[0_10px_30px_-14px_rgba(15,23,42,0.14)] backdrop-blur-md transition-[border-color,box-shadow] duration-200 dark:shadow-[0_14px_38px_-14px_rgba(2,6,23,0.85)]',
                  shareDetected
                    ? 'border-emerald-500/55 focus-within:border-emerald-500/75 focus-within:ring-[3px] focus-within:ring-emerald-500/20'
                    : 'border-foreground/[0.13] focus-within:border-primary/60 focus-within:ring-[3px] focus-within:ring-primary/20',
                )}
                style={{ animationDelay: '160ms' }}
              >
                {shareDetected ? (
                  <Link2 className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
                ) : (
                  <Search className="h-4 w-4 shrink-0 text-muted-foreground/80" aria-hidden />
                )}
                <input
                  ref={inputRef}
                  value={id}
                  onChange={e => {
                    const v = e.target.value
                    setId(/^[0-9A-Za-z]{0,4}$/.test(v) ? v.toUpperCase() : v)
                  }}
                  maxLength={2048}
                  placeholder={t({ zh: '输入 4 位 PDB 编号（如 4HHB）或粘贴分享链接…', en: 'Enter a 4-char PDB ID (e.g. 4HHB) or paste a share link…' })}
                  aria-label={t({ zh: 'PDB 编号或分享链接', en: 'PDB ID or share link' })}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-11 min-w-0 flex-1 bg-transparent font-mono text-[14.5px] font-medium leading-none tracking-[0.05em] text-foreground caret-primary outline-none placeholder:font-sans placeholder:text-[13px] placeholder:font-normal placeholder:tracking-normal placeholder:text-muted-foreground/70"
                />
                {id.length === 0 ? (
                  <kbd className="hidden shrink-0 rounded-md border border-foreground/[0.1] bg-foreground/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground/75 sm:inline">
                    ⌘K
                  </kbd>
                ) : !shareDetected && /^[0-9A-Za-z]+$/.test(id) && id.length <= 4 ? (
                  <span
                    aria-hidden
                    className={cn(
                      'hidden shrink-0 font-mono text-[10.5px] tabular-nums sm:inline',
                      pdbDetected ? 'text-primary' : 'text-muted-foreground/60',
                    )}
                  >
                    {id.length}/4
                  </span>
                ) : null}
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className={cn(
                    'flex h-11 shrink-0 cursor-pointer select-none items-center gap-2 rounded-xl px-4 text-[13px] font-semibold transition-[background-color,border-color,color,translate] duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-60',
                    shareDetected
                      ? 'bg-emerald-600 text-white hover:bg-emerald-500 dark:bg-emerald-500 dark:text-emerald-950'
                      : pdbDetected
                        ? 'bg-primary text-primary-foreground shadow-sm hover:brightness-110'
                        : 'border border-foreground/[0.13] bg-foreground/[0.06] text-foreground/70',
                  )}
                >
                  {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                  {shareDetected ? t({ zh: '恢复', en: 'Restore' }) : t({ zh: '载入', en: 'Load' })}
                  {!loading && <ArrowRight className="h-3.5 w-3.5" aria-hidden />}
                </button>
              </form>

              {/* 状态反馈（有输入/加载时紧凑展示） */}
              {(loading || shareDetected || pdbDetected) && (
                <div className="mt-2 flex items-center gap-1.5 pl-1 font-mono text-[10.5px] tabular-nums">
                  {loading ? (
                    <span className="flex items-center gap-1.5 text-primary">
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                      {loadingMsg || t({ zh: '处理中…', en: 'Processing…' })}
                    </span>
                  ) : shareDetected ? (
                    <span className="text-emerald-600 dark:text-emerald-400">
                      &gt; {t({ zh: '检测到分享链接 · 回车或点击「恢复」加载完整会话', en: 'share link detected · press Restore to load session' })}
                    </span>
                  ) : (
                    <span className="text-primary">
                      &gt; {t({ zh: `待发 ${trimmed.toUpperCase()} · RCSB 实时直连`, en: `ready: fetch ${trimmed.toUpperCase()} from RCSB` })}
                    </span>
                  )}
                </div>
              )}

              {/* 3 列快捷功能入口（彻底消除孤立折行按钮） */}
              <div
                className="welcome-in mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3"
                style={{ animationDelay: '200ms' }}
              >
                {/* 卡片 1：快速试玩 */}
                <div className="rounded-xl border border-foreground/[0.09] bg-card/75 px-3 py-2.5 backdrop-blur-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                      {t({ zh: '快速试玩', en: 'Quick Load' })}
                    </span>
                    <Layers className="h-3 w-3 text-muted-foreground/60" aria-hidden />
                  </div>
                  <div className="mt-2 grid grid-cols-4 gap-1">
                    {QUICK_EXAMPLES.map(ex => (
                      <button
                        key={ex.id}
                        type="button"
                        onClick={() => void fetchPdbId(ex.id)}
                        disabled={loading}
                        title={`${ex.id} · ${t(ex.label)}`}
                        className="cursor-pointer rounded-md border border-foreground/[0.09] bg-background/70 py-0.5 text-center font-mono text-[10px] font-semibold text-foreground/85 transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-primary disabled:opacity-50"
                      >
                        {ex.id}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 卡片 2：打开本地文件 */}
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={loading}
                  className="group flex cursor-pointer flex-col justify-between rounded-xl border border-foreground/[0.09] bg-card/75 px-3 py-2.5 text-left backdrop-blur-sm transition-colors hover:border-primary/45 hover:bg-card disabled:opacity-50"
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="text-[12px] font-semibold text-foreground group-hover:text-primary">
                      {t({ zh: '打开本地结构', en: 'Open Local File' })}
                    </span>
                    <FolderOpen className="h-3.5 w-3.5 text-muted-foreground group-hover:text-primary" aria-hidden />
                  </div>
                  <span className="mt-1.5 truncate font-mono text-[10px] text-muted-foreground">
                    PDB · CIF · CCP4 · {t({ zh: '支持拖放', en: 'drag & drop' })}
                  </span>
                </button>

                {/* 卡片 3：AI 分子助手 */}
                <button
                  type="button"
                  onClick={() => setUi({ agentOpen: true })}
                  className="group flex cursor-pointer flex-col justify-between rounded-xl border border-primary/25 bg-primary/[0.07] px-3 py-2.5 text-left backdrop-blur-sm transition-colors hover:border-primary/55 hover:bg-primary/[0.12]"
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="text-[12px] font-semibold text-primary">
                      {t({ zh: 'AI 分子助手', en: 'AI Mol Studio' })}
                    </span>
                    <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />
                  </div>
                  <span className="mt-1.5 text-[10.5px] leading-snug text-muted-foreground">
                    {t({ zh: '自然语言出图 · 静电势 · 饱和突变', en: 'Prompt-to-figure · ESP · Mutagenesis' })}
                  </span>
                </button>
              </div>

              <input
                ref={fileRef}
                type="file"
                multiple
                accept=".pdb,.ent,.cif,.mmcif,.txt,.molvision,.json,.ccp4,.map,.mrc"
                className="hidden"
                onChange={e => {
                  if (e.target.files?.length) loadFiles(e.target.files)
                  e.target.value = ''
                }}
              />

              {/* 会话恢复条（有存档才渲染） */}
              <div className="mt-3">
                <SessionResumeSlot />
              </div>
            </div>

            {/* ── 右列（5/12）：交互式「精选论文图版橱窗」 ── */}
            {activeShowcase && (
              <div
                className="welcome-in showcase-halo lg:col-span-5"
                style={{ animationDelay: '150ms' }}
                onMouseEnter={() => setShowcasePaused(true)}
                onMouseLeave={() => setShowcasePaused(false)}
              >
                <div className="showcase-stage welcome-card overflow-hidden rounded-2xl">
                  {/* 顶部仪器标题条（不遮挡分子图版画面） */}
                  <div className="flex items-center justify-between border-b border-foreground/[0.07] bg-foreground/[0.025] px-3.5 py-2">
                    <div className="flex items-center gap-2">
                      <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />
                      <span className="font-mono text-[10px] font-medium tracking-[0.06em] text-muted-foreground">
                        {activeShowcase.badge}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] text-muted-foreground/75">
                        {activeShowcase.tpl.citation.journal} {activeShowcase.tpl.citation.year}
                      </span>
                      <span className="rounded-md bg-primary/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                        {activeShowcase.tpl.demo}
                      </span>
                    </div>
                  </div>

                  {/* 图版装裱区（纯净无遮挡） */}
                  <div className="plate-bezel !p-2.5">
                    <div className="plate-window relative aspect-[16/10] w-full">
                      <PlateImg
                        key={activeShowcase.tpl.id}
                        tpl={activeShowcase.tpl}
                        alt={t(activeShowcase.tpl.tagline)}
                        className="h-full w-full object-cover transition-transform duration-700 hover:scale-[1.03]"
                      />
                      {(busyId === activeShowcase.tpl.id) && (
                        <span className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[2px]">
                          <Loader2 className="h-6 w-6 animate-spin text-primary" />
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 橱窗底部信息 + 一键复现主 CTA */}
                  <div className="px-4 pb-3.5 pt-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <h2 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-foreground">
                          {t(activeShowcase.tpl.name)}
                        </h2>
                        <p className="mt-0.5 line-clamp-1 text-[11.5px] text-muted-foreground">
                          {t(activeShowcase.tpl.tagline)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void demo(activeShowcase.tpl)}
                        disabled={busyId === activeShowcase.tpl.id || loading}
                        className="inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[12px] font-semibold text-primary-foreground shadow-sm transition-all hover:brightness-110 disabled:opacity-50"
                      >
                        <Play className="h-3 w-3 fill-current" aria-hidden />
                        {t({ zh: '复现此图', en: 'Recreate' })}
                      </button>
                    </div>

                    {/* 4 枚橱窗切换胶囊 */}
                    <div className="mt-3 grid grid-cols-4 gap-1.5 border-t border-foreground/[0.07] pt-2.5">
                      {showcaseItems.map((item, idx) => {
                        const isCur = idx === showcaseIdx % showcaseItems.length
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setShowcaseIdx(idx)}
                            className={cn(
                              'cursor-pointer truncate rounded-lg px-2 py-1.5 text-center text-[10.5px] font-medium transition-all',
                              isCur
                                ? 'bg-primary/14 text-primary ring-1 ring-primary/35'
                                : 'bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground',
                            )}
                          >
                            {t(item.short)}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* ══ 模板画廊主体（编辑精选 Bento + 全部 56 套图鉴） ══ */}
        <section id="welcome-gallery" aria-label={t({ zh: '论文图模板画廊', en: 'Paper-figure template gallery' })} className="relative scroll-mt-2">
          <div className="mx-auto w-full max-w-[1280px] px-4 sm:px-8">

            {/* ── 编辑精选 Bento（仅桌面端默认态展示，打破 56 等宽卡单调感） ── */}
            {filter === 'all' && !q && bentoHero && bentoSubs.length > 0 && (
              <div className="hidden pt-8 lg:block">
                <div className="flex items-end justify-between pb-4">
                  <div>
                    <SectionEyebrow code="CURATED">{t({ zh: '高频科研场景精选', en: 'curated research workflows' })}</SectionEyebrow>
                    <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.02em]">
                      {t({ zh: '直接进入高频论文图式', en: 'Start from signature paper workflows' })}
                    </h2>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-welcome-create-template
                      onClick={() => { setUi({ templateOpen: true }); window.dispatchEvent(new CustomEvent('open-template-upload')) }}
                      className="inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-foreground/[0.12] bg-card px-3 text-[12px] font-medium text-foreground/85 transition-colors hover:border-primary/45 hover:text-foreground"
                      title={t({ zh: '上传论文图，AI 解析图式生成你的自定义模板', en: 'Upload a paper figure — the AI parses it into your custom template' })}
                    >
                      <ImagePlus className="h-3.5 w-3.5 text-primary" aria-hidden />
                      {t({ zh: '从图片创建', en: 'From image' })}
                    </button>
                    <button
                      type="button"
                      onClick={() => setUi({ templateOpen: true })}
                      className="inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                    >
                      {t({ zh: '在库中浏览', en: 'Browse library' })}
                      <ArrowUpRight className="h-3 w-3" aria-hidden />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-12 items-stretch gap-4">
                  {/* 左主推大卡（6/12，顶部仪器条 + 纯净 16:10 图版 + 配方标签） */}
                  <button
                    type="button"
                    onClick={() => void demo(bentoHero)}
                    disabled={busyId === bentoHero.id || loading}
                    className="welcome-card group col-span-6 flex cursor-pointer flex-col overflow-hidden rounded-2xl text-left hover:-translate-y-0.5 disabled:opacity-60"
                  >
                    <div className="flex items-center justify-between border-b border-foreground/[0.07] bg-foreground/[0.025] px-4 py-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-primary">
                        <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden />
                        {t({ zh: 'V5 旗舰图式 · 库仑静电势', en: 'V5 FLAGSHIP · COULOMBIC ESP' })}
                      </span>
                      <span className="rounded-md bg-primary/14 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                        {bentoHero.demo}
                      </span>
                    </div>
                    <div className="plate-bezel !p-3">
                      <div className="plate-window relative aspect-[16/10] w-full">
                        <PlateImg
                          tpl={bentoHero}
                          alt={t(bentoHero.tagline)}
                          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                        />
                        {busyId === bentoHero.id && (
                          <span className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[2px]">
                            <Loader2 className="h-6 w-6 animate-spin text-primary" />
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-1 flex-col justify-between px-4 pb-4 pt-3.5">
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[16px] font-semibold tracking-[-0.015em] text-foreground">{t(bentoHero.name)}</span>
                          <span className="font-mono text-[10.5px] text-muted-foreground">
                            {bentoHero.citation.journal} {bentoHero.citation.year}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
                          {t(bentoHero.tagline)}
                        </p>
                      </div>
                      <div className="mt-3 flex items-center justify-between border-t border-foreground/[0.08] pt-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {bentoHero.tags.slice(0, 3).map(tg => (
                            <span key={tg.en} className="rounded-md border border-foreground/[0.08] bg-foreground/[0.04] px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {t(tg)}
                            </span>
                          ))}
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] font-semibold text-primary">
                          <Play className="h-2.5 w-2.5 fill-current" aria-hidden />
                          {t({ zh: '一键复现', en: 'Recreate' })}
                        </span>
                      </div>
                    </div>
                  </button>

                  {/* 右三张宽幅横卡（6/12，固定 16:10 缩略图 + 配方标签填充，紧凑无空洞） */}
                  <div className="col-span-6 flex flex-col justify-between gap-3.5">
                    {bentoSubs.map(sub => (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => void demo(sub)}
                        disabled={busyId === sub.id || loading}
                        className="welcome-card group flex flex-1 cursor-pointer items-center gap-0 overflow-hidden rounded-2xl text-left hover:-translate-y-0.5 disabled:opacity-60"
                      >
                        <div className="plate-bezel flex h-full w-[204px] shrink-0 items-center !border-b-0 !border-r !p-2.5">
                          <div className="plate-window relative aspect-[16/10] w-full">
                            <PlateImg
                              tpl={sub}
                              alt={t(sub.tagline)}
                              className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.04]"
                            />
                            {busyId === sub.id && (
                              <span className="absolute inset-0 flex items-center justify-center bg-background/60 backdrop-blur-[2px]">
                                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col justify-between self-stretch px-4 py-3">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-foreground">{t(sub.name)}</span>
                              <span className="ml-auto shrink-0 rounded-md bg-primary/14 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-primary">
                                {sub.demo}
                              </span>
                            </div>
                            <p className="mt-1 line-clamp-2 text-[12px] leading-[1.55] text-muted-foreground">
                              {t(sub.tagline)}
                            </p>
                            <div className="mt-2 flex flex-wrap items-center gap-1">
                              {sub.tags.slice(0, 3).map(tg => (
                                <span key={tg.en} className="rounded border border-foreground/[0.07] bg-foreground/[0.035] px-1.5 py-0.5 font-mono text-[9.5px] text-muted-foreground/85">
                                  {t(tg)}
                                </span>
                              ))}
                            </div>
                          </div>
                          <div className="mt-2.5 flex items-center justify-between border-t border-foreground/[0.06] pt-2 font-mono text-[10px] text-muted-foreground/80">
                            <span className="truncate">{sub.citation.journal} {sub.citation.year} · {sub.commands.length} {t({ zh: '步', en: 'steps' })}</span>
                            <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-primary opacity-85 transition-opacity group-hover:opacity-100">
                              <Play className="h-2.5 w-2.5 fill-current" aria-hidden />
                              {t({ zh: '复现', en: 'Run' })}
                            </span>
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ── 全部 56 套论文图式图鉴标题栏 ── */}
            <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3 pb-1 pt-8">
              <div>
                <SectionEyebrow code="TPL">{t({ zh: '完整论文图式库', en: 'complete figure library' })}</SectionEyebrow>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 className="text-[20px] font-semibold leading-tight tracking-[-0.02em]">
                    {t({ zh: '一键复现论文图', en: 'Recreate paper figures in one click' })}
                  </h2>
                  <p className="text-[12px] text-muted-foreground">
                    {t({
                      zh: '全部 56 套引擎实拍图式 · 点击任意卡片加载演示结构并自动套用',
                      en: 'All 56 engine-rendered recipes · click any card to load & apply instantly',
                    })}
                  </p>
                </div>
              </div>
              {/* 移动端或过滤态下保留创建/浏览按钮 */}
              <div className={cn('flex items-center gap-2', filter === 'all' && !q ? 'lg:hidden' : '')}>
                <button
                  type="button"
                  data-welcome-create-template
                  onClick={() => { setUi({ templateOpen: true }); window.dispatchEvent(new CustomEvent('open-template-upload')) }}
                  className="inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-foreground/[0.12] bg-card px-3 text-[12px] font-medium text-foreground/85 transition-colors hover:border-primary/45 hover:text-foreground"
                >
                  <ImagePlus className="h-3.5 w-3.5 text-primary" aria-hidden />
                  {t({ zh: '从图片创建', en: 'From image' })}
                </button>
                <button
                  type="button"
                  onClick={() => setUi({ templateOpen: true })}
                  className="inline-flex h-8.5 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.04] hover:text-foreground"
                >
                  {t({ zh: '在库中浏览', en: 'Browse library' })}
                  <ArrowUpRight className="h-3 w-3" aria-hidden />
                </button>
              </div>
            </header>

            {/* 过滤胶囊 + 实时关键词搜索（sticky 毛玻璃常驻） */}
            <div
              role="group"
              aria-label={t({ zh: '画廊分类与搜索', en: 'Gallery categories and search' })}
              className="gallery-head-blur sticky top-0 z-10 mt-3 flex flex-wrap items-center gap-2 border-b border-foreground/[0.08] py-2.5"
            >
              <div className="mol-toolbar-scroll flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                {FIGURE_CATEGORIES.map(c => {
                  const n = c.key === 'all' ? allTemplates.length : allTemplates.filter(x => x.category === c.key).length
                  const active = filter === c.key
                  return (
                    <button
                      key={c.key}
                      type="button"
                      onClick={() => setFilter(c.key)}
                      aria-pressed={active}
                      data-active={active}
                      className="cat-pill cursor-pointer"
                    >
                      {t(c.label)}
                      <span className="ml-1.5 font-mono text-[9px] tabular-nums opacity-60">{n}</span>
                    </button>
                  )
                })}
                {customs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setFilter('mine')}
                    aria-pressed={filter === 'mine'}
                    data-welcome-mine-chip
                    data-active={filter === 'mine'}
                    className="cat-pill cursor-pointer"
                    style={filter === 'mine' ? { color: 'var(--color-violet-500, #8b5cf6)' } : undefined}
                  >
                    {t({ zh: '我的模板', en: 'My templates' })}
                    <span className="ml-1.5 font-mono text-[9px] tabular-nums opacity-60">{customs.length}</span>
                  </button>
                )}
              </div>
              <div className="relative w-full shrink-0 sm:w-[220px]">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" aria-hidden />
                <input
                  type="text"
                  value={tplQuery}
                  onChange={e => setTplQuery(e.target.value)}
                  placeholder={t({ zh: '筛选模板 / PDB / 关键词…', en: 'Filter templates / PDB…' })}
                  aria-label={t({ zh: '筛选论文模板', en: 'Filter templates' })}
                  className="h-8 w-full rounded-full border border-foreground/[0.11] bg-card/90 pl-8 pr-7 text-[12px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/65 focus:border-primary/55"
                />
                {tplQuery && (
                  <button
                    type="button"
                    onClick={() => setTplQuery('')}
                    aria-label={t({ zh: '清空筛选', en: 'Clear filter' })}
                    className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            {/* 移动端分类横滚行 */}
            {filter === 'all' && !q && (
              <div data-welcome-cat-rows className="pb-3 lg:hidden">
                {catRows.map(row => row.tpls.length > 0 && (
                  <div key={row.key} data-welcome-cat-row={row.key}>
                    <div className="flex items-baseline gap-2 pt-5">
                      <h3 className="text-[15px] font-semibold leading-none tracking-[-0.01em]">{t(row.label)}</h3>
                      <span className="font-mono text-[9px] font-semibold tabular-nums leading-none text-muted-foreground">{row.tpls.length}</span>
                      <button
                        type="button"
                        data-welcome-row-all={row.key}
                        onClick={() => setFilter(row.key === 'mine' ? 'mine' : row.key as FigureCategory)}
                        className={cn(
                          'ml-auto inline-flex h-6 shrink-0 cursor-pointer items-center gap-0.5 text-[10.5px] font-semibold leading-none',
                          row.key === 'mine'
                            ? 'text-violet-600 hover:text-violet-500 dark:text-violet-400'
                            : 'text-primary hover:text-primary/75',
                        )}
                      >
                        {t({ zh: '查看全部', en: 'See all' })}
                        <ChevronRight className="h-2.5 w-2.5" aria-hidden />
                      </button>
                    </div>
                    <div
                      role="list"
                      aria-label={`${t(row.label)} · ${t({ zh: '横向滑动', en: 'swipe' })}`}
                      className="mol-toolbar-scroll flex snap-x gap-2.5 overflow-x-auto pb-1.5 pt-3"
                    >
                      {row.tpls.map((tpl, i) => (
                        <RowCard
                          key={tpl.id}
                          tpl={tpl}
                          delay={`${240 + i * 20}ms`}
                          busy={busyId === tpl.id || loading}
                          onDemo={() => void demo(tpl)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* 4 列完整图鉴网格 */}
            <div className="pb-4 pt-5 lg:pb-8">
              {filter !== 'all' && (
                <button
                  type="button"
                  data-welcome-back-rows
                  onClick={() => setFilter('all')}
                  className="mb-4 inline-flex h-7 cursor-pointer items-center gap-1.5 text-[11px] font-semibold text-primary transition-colors hover:text-primary/75 lg:hidden"
                >
                  <ArrowLeft className="h-3 w-3" aria-hidden />
                  {t({ zh: '返回分类浏览', en: 'Back to categories' })}
                </button>
              )}
              <div
                key={`${filter}-${q}`}
                data-welcome-gallery
                className={cn(
                  'gap-x-5 gap-y-6',
                  filter === 'all' && !q
                    ? 'hidden grid-cols-2 lg:grid lg:grid-cols-3 xl:grid-cols-4'
                    : 'grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4',
                )}
              >
                {shown.map(tpl => (
                  <GalleryCard
                    key={tpl.id}
                    tpl={tpl}
                    index={allTemplates.indexOf(tpl)}
                    busy={busyId === tpl.id || loading}
                    onDemo={() => void demo(tpl)}
                    onEdit={tpl.custom ? () => {
                      setUi({ templateOpen: true })
                      window.dispatchEvent(new CustomEvent('open-template-edit', { detail: { id: tpl.id } }))
                    } : undefined}
                  />
                ))}
                {q && shown.length === 0 && (
                  <div className="col-span-full flex flex-col items-center gap-2 rounded-2xl border border-dashed border-foreground/15 py-12 text-center">
                    <Search className="h-6 w-6 text-muted-foreground/50" aria-hidden />
                    <p className="text-[14px] font-medium">{t({ zh: `未找到匹配「${tplQuery}」的模板`, en: `No templates matching "${tplQuery}"` })}</p>
                    <button
                      type="button"
                      onClick={() => setTplQuery('')}
                      className="mt-1 inline-flex h-8 cursor-pointer items-center gap-1 rounded-full border border-foreground/15 px-3 text-[11.5px] font-medium text-muted-foreground hover:border-primary/45 hover:text-foreground"
                    >
                      {t({ zh: '清空筛选', en: 'Clear filter' })}
                    </button>
                  </div>
                )}
                {filter === 'mine' && customs.length === 0 && !q && (
                  <div className="col-span-full flex flex-col items-center gap-2 rounded-2xl border border-dashed border-foreground/20 py-12 text-center">
                    <ImagePlus className="h-7 w-7 text-muted-foreground/50" aria-hidden />
                    <p className="text-[15px] font-medium">{t({ zh: '还没有自定义模板', en: 'No custom templates yet' })}</p>
                    <p className="max-w-sm text-[11px] leading-relaxed text-muted-foreground">
                      {t({ zh: '上传一张论文/科研分子图，AI 将解析其图式配方并生成可编辑命令模板', en: 'Upload a paper or scientific molecular figure — the AI parses its style recipe into an editable command template' })}
                    </p>
                    <button
                      type="button"
                      onClick={() => { setUi({ templateOpen: true }); window.dispatchEvent(new CustomEvent('open-template-upload')) }}
                      className="mt-1 inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-primary/45 px-3.5 text-[12px] font-medium text-primary transition-colors hover:bg-primary/10"
                    >
                      <ImagePlus className="h-3.5 w-3.5" aria-hidden />
                      {t({ zh: '上传第一张图', en: 'Upload your first image' })}
                    </button>
                  </div>
                )}
              </div>

              <p className="rise-in mt-8 flex max-w-2xl items-start gap-1.5 border-t border-foreground/10 pt-4 text-[10.5px] leading-relaxed text-muted-foreground" style={{ animationDelay: '480ms' }}>
                <Wand2 className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
                {t({
                  zh: '模板复现的是图式视觉配方（表示法·配色·视角·灯光·轮廓）与分析命令（孔道剖面/脂双层），不含论文原图；缩略图由 MolVision 引擎对代表结构真实渲染。',
                  en: 'Templates reproduce figure-style recipes (representations · coloring · camera · lighting · outlines) and analysis commands (pore profiles / bilayers), not original artwork; thumbnails are genuine MolVision engine renders.',
                })}
              </p>
            </div>
          </div>
        </section>

        <div className="h-12" aria-hidden />
      </div>

      {/* AI 助手悬浮入口 */}
      {!agentOpen && (
        <button
          onClick={() => setUi({ agentOpen: true })}
          className="welcome-in welcome-float-chip group bottom-14 right-5 z-20 flex h-9 cursor-pointer select-none items-center gap-2 rounded-full border border-primary/35 bg-card/90 px-3.5 text-foreground/90 shadow-md backdrop-blur-md transition-colors duration-200 hover:border-primary/65 hover:text-foreground"
          style={{ animationDelay: '420ms' }}
          aria-keyshortcuts="Control+J"
        >
          <span aria-hidden className="relative flex h-1.5 w-1.5 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-55 motion-reduce:hidden" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-primary" />
          </span>
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em]">{t({ zh: 'AI 助手', en: 'AI Assistant' })}</span>
        </button>
      )}

      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 z-10 bg-background/35 opacity-0 transition-opacity duration-300 motion-reduce:transition-none ${agentOpen ? 'opacity-100' : ''}`}
      />

      <AgentPanel float />

      {/* 状态页脚（左侧预留空间避免与 Next.js 开发态左下角标重叠） */}
      <footer className="relative z-30 flex h-10 shrink-0 items-center gap-3 border-t border-foreground/[0.08] bg-background/85 pl-14 pr-4 backdrop-blur-md sm:pl-16 sm:pr-6">
        <span className="font-mono text-[10.5px] font-bold tracking-wide">
          MolVision <span className="font-normal text-muted-foreground">v5.0</span>
        </span>
        <span className="h-3 w-px shrink-0 bg-foreground/15" aria-hidden />
        <span className="hidden truncate text-[11px] text-foreground/60 sm:inline">
          {t({ zh: '待机 · 等待结构加载', en: 'Standby · awaiting structure' })}
        </span>
        <span className="ml-auto shrink-0 font-mono text-[9.5px] tracking-wide text-muted-foreground/75">
          {t({ zh: '⌘K 命令面板 · ⌘J AI 助手', en: '⌘K palette · ⌘J AI assistant' })}
        </span>
      </footer>

      {/* 全页拖放遮罩 */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-background/85 backdrop-blur-sm">
          <div className="mx-4 rounded-2xl border-2 border-dashed border-primary/55 px-12 py-10 text-center">
            <FileUp className="mx-auto h-8 w-8 text-primary" aria-hidden />
            <span className="mt-4 block text-[15px] font-semibold">{t({ zh: '松开以加载文件', en: 'Drop to load files' })}</span>
            <span className="mt-2 block font-mono text-[10px] tracking-wide text-muted-foreground">
              {t({ zh: '.pdb / .cif / .ccp4 密度图 / .molvision 会话', en: '.pdb / .cif / .ccp4 maps / .molvision sessions' })}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

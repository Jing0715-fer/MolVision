'use client'

// MolVision v6.4-A 极简嵌入式 3D 卡片浮层（零侧栏、仅底角图注 + 复位/旋转/卷帘/完整工作台 4 个微按钮）
import { Columns2, ExternalLink, Maximize2, RotateCw } from 'lucide-react'
import { engineRef, useMolStore } from '@/lib/molecular/store'
import { useAutoQcStore } from '@/lib/molecular/auto-qc'
import { useRevisionDiffStore } from '@/lib/molecular/revision-diff'
import { buildFullStudioUrl, useEmbedStore } from '@/lib/molecular/embed-mode'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

export function EmbedCardOverlay() {
  const { t, locale } = useI18n()
  const embedMode = useEmbedStore((s) => s.embedMode)
  const caption = useEmbedStore((s) => s.caption)
  const hideHud = useEmbedStore((s) => s.hideHud)
  const booting = useEmbedStore((s) => s.booting)

  const structures = useMolStore((s) => s.structures)
  const activeId = useMolStore((s) => s.activeId)
  const spin = useMolStore((s) => s.settings.spin)
  const updateSettings = useMolStore((s) => s.updateSettings)

  const autoQc = useAutoQcStore((s) => s.receipt)
  const diffReport = useRevisionDiffStore((s) => s.report)
  const swipeActive = useRevisionDiffStore((s) => s.swipeActive)
  const setSwipeActive = useRevisionDiffStore((s) => s.setSwipeActive)

  if (embedMode !== 'card') return null

  const active = structures.find((s) => s.id === activeId) ?? structures[0] ?? null

  return (
    <div className="pointer-events-none absolute inset-0 z-25 select-none">
      {/* 加载态极简骨架 */}
      {structures.length === 0 && (
        <div className="flex h-full w-full items-center justify-center">
          <div className="flex items-center gap-2 rounded-full border border-white/15 bg-slate-900/80 px-3.5 py-1.5 text-[11px] text-slate-200 shadow-md backdrop-blur-md">
            <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-400/40 border-t-teal-400" />
            <span>
              {booting
                ? t({ zh: '正在载入 3D 卡片…', en: 'Loading 3D Card…' })
                : t({ zh: '等待宿主推入结构或 ?pdb= 参数', en: 'Awaiting host bundle or ?pdb= parameter' })}
            </span>
          </div>
        </div>
      )}

      {/* 底部极简图注与 4 枚微控制按钮 */}
      {!hideHud && (
        <div className="pointer-events-none absolute inset-x-2.5 bottom-2.5 flex items-center justify-between gap-2">
          {/* 左下角：单行图注 + 状态微徽章 */}
          <div className="pointer-events-auto flex max-w-[65%] items-center gap-1.5 truncate rounded-full border border-white/12 bg-slate-900/78 px-2.5 py-1 text-[10.5px] text-slate-100 shadow-sm backdrop-blur-md">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-400" />
            <span className="truncate font-semibold text-white">
              {caption || (diffReport ? `${diffReport.baseName} → ${diffReport.headName}` : active?.name || 'MolVision 3D')}
            </span>
            {active && (
              <span className="hidden shrink-0 font-mono text-[9.5px] text-slate-300 sm:inline">
                · {active.summary.atoms.toLocaleString(locale)} AT
              </span>
            )}
            {diffReport && (
              <span className="shrink-0 rounded bg-indigo-500/25 px-1.5 py-0.2 font-mono text-[9px] font-semibold text-indigo-200">
                RMSD {diffReport.globalCaRmsd.toFixed(2)} Å
              </span>
            )}
            {autoQc && (
              <span
                className={cn(
                  'shrink-0 rounded px-1.5 py-0.2 font-mono text-[9px] font-bold uppercase',
                  autoQc.verdict === 'pass'
                    ? 'bg-emerald-500/25 text-emerald-200'
                    : autoQc.verdict === 'warn'
                      ? 'bg-amber-500/25 text-amber-200'
                      : 'bg-rose-500/25 text-rose-200',
                )}
              >
                QC {autoQc.verdict}
              </span>
            )}
          </div>

          {/* 右下角：复位 / 旋转 / 卷帘 / 完整工作台 */}
          <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/12 bg-slate-900/78 p-1 text-slate-200 shadow-sm backdrop-blur-md">
            <button
              type="button"
              onClick={() => engineRef.current?.fitView()}
              title={t({ zh: '复位视角', en: 'Reset view' })}
              className="rounded-full p-1 hover:bg-white/15 hover:text-white"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => updateSettings({ spin: !spin })}
              title={t({ zh: '切换自动旋转', en: 'Toggle spin' })}
              className={cn('rounded-full p-1 transition', spin ? 'bg-teal-500/30 text-teal-200' : 'hover:bg-white/15 hover:text-white')}
            >
              <RotateCw className={cn('h-3.5 w-3.5', spin && 'animate-spin [animation-duration:3s]')} />
            </button>
            {diffReport && (
              <button
                type="button"
                onClick={() => setSwipeActive(!swipeActive)}
                title={t({ zh: '切换 3D 卷帘对比 (Base A | Head B)', en: 'Toggle 3D Swipe Compare (Base A | Head B)' })}
                className={cn('rounded-full p-1 transition', swipeActive ? 'bg-indigo-500/35 text-indigo-200' : 'hover:bg-white/15 hover:text-white')}
              >
                <Columns2 className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (typeof window === 'undefined') return
                window.open(buildFullStudioUrl(window.location.href), '_blank', 'noopener,noreferrer')
              }}
              title={t({ zh: '在完整 MolVision 工作台打开', en: 'Open in full MolVision Studio' })}
              className="rounded-full p-1 hover:bg-white/15 hover:text-white"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

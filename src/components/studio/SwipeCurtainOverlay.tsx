'use client'

// MolVision v6.2-B 3D 卷帘分屏对比浮层（可拖拽 Base A | Head B 中线）
import { useRef } from 'react'
import { GripVertical, X } from 'lucide-react'
import { useRevisionDiffStore } from '@/lib/molecular/revision-diff'
import { useI18n } from '@/i18n'

export function SwipeCurtainOverlay() {
  const { t } = useI18n()
  const swipeActive = useRevisionDiffStore((s) => s.swipeActive)
  const swipeSplit = useRevisionDiffStore((s) => s.swipeSplit)
  const report = useRevisionDiffStore((s) => s.report)
  const setSwipeSplit = useRevisionDiffStore((s) => s.setSwipeSplit)
  const setSwipeActive = useRevisionDiffStore((s) => s.setSwipeActive)
  const containerRef = useRef<HTMLDivElement>(null)

  if (!swipeActive || !report) return null

  const updateFromClientX = (clientX: number) => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    setSwipeSplit((clientX - rect.left) / rect.width)
  }

  return (
    <div ref={containerRef} className="pointer-events-none absolute inset-0 z-25 select-none overflow-hidden">
      {/* 左右标签浮标 */}
      <div className="pointer-events-none absolute left-3 top-3 rounded-full border border-indigo-400/40 bg-slate-900/80 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-200 backdrop-blur-sm">
        Base (A): {report.baseName}
      </div>
      <div className="pointer-events-auto absolute right-3 top-3 flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-slate-900/80 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-200 backdrop-blur-sm">
        <span>Head (B): {report.headName}</span>
        <button
          type="button"
          onClick={() => setSwipeActive(false)}
          title={t({ zh: '退出 3D 卷帘对比', en: 'Exit 3D Swipe Compare' })}
          className="rounded-full p-0.5 text-slate-300 hover:bg-white/15 hover:text-white"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      {/* 可拖拽垂直分界线 */}
      <div
        style={{ left: `${swipeSplit * 100}%` }}
        onPointerDown={(e) => {
          e.stopPropagation()
          e.currentTarget.setPointerCapture(e.pointerId)
          updateFromClientX(e.clientX)
        }}
        onPointerMove={(e) => {
          if (e.buttons !== 1) return
          e.stopPropagation()
          updateFromClientX(e.clientX)
        }}
        title={t({ zh: '左右拖动对比 Base (A) 与 Head (B)', en: 'Drag horizontally to compare Base (A) vs Head (B)' })}
        className="pointer-events-auto absolute bottom-0 top-0 -ml-3 flex w-6 cursor-ew-resize items-center justify-center"
      >
        <div className="h-full w-0.5 bg-indigo-400/90 shadow-[0_0_8px_rgba(129,140,248,0.85)]" />
        <div className="absolute flex h-7 w-5 items-center justify-center rounded-full border border-indigo-300/70 bg-slate-900/90 text-indigo-200 shadow-md">
          <GripVertical className="h-3.5 w-3.5" />
        </div>
      </div>
    </div>
  )
}

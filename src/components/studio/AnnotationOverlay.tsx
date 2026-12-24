'use client'

// 3D→2D 空间投影评审便签悬浮徽章层 + 评审导览模式顶部悬浮条
import { useEffect, useState } from 'react'
import * as THREE from 'three'
import { ChevronLeft, ChevronRight, MapPin, X } from 'lucide-react'
import { engineRef } from '@/lib/molecular/store'
import { useAnnotationStore, type AnnotationCategory } from '@/lib/molecular/annotations'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

interface ProjectedPin {
  id: string
  num: number
  x: number
  y: number
  title: string
  anchorLabel: string
  category: AnnotationCategory
  status: 'open' | 'resolved'
  draft?: boolean
  active: boolean
}

const CAT_RING: Record<AnnotationCategory, string> = {
  issue: 'bg-rose-500 border-rose-200 text-white',
  refine: 'bg-amber-500 border-amber-200 text-white',
  hotspot: 'bg-teal-500 border-teal-200 text-white',
  approved: 'bg-emerald-500 border-emerald-200 text-white',
}

export function AnnotationOverlay() {
  const { t } = useI18n()
  const annotations = useAnnotationStore((s) => s.annotations)
  const showPins = useAnnotationStore((s) => s.showPins)
  const reviewMode = useAnnotationStore((s) => s.reviewMode)
  const activePinId = useAnnotationStore((s) => s.activePinId)
  const hydrate = useAnnotationStore((s) => s.hydrate)
  const setReviewMode = useAnnotationStore((s) => s.setReviewMode)
  const flyToPin = useAnnotationStore((s) => s.flyToPin)
  const stepPin = useAnnotationStore((s) => s.stepPin)

  const [pins, setPins] = useState<ProjectedPin[]>([])

  useEffect(() => {
    hydrate()
  }, [hydrate])

  useEffect(() => {
    if (!showPins || annotations.length === 0) {
      const clearId = window.requestAnimationFrame(() => setPins([]))
      return () => window.cancelAnimationFrame(clearId)
    }
    let rafId = 0
    const v = new THREE.Vector3()

    const tick = () => {
      const eng = engineRef.current
      if (eng && eng.activeCamera && eng.canvas) {
        const w = eng.canvas.clientWidth
        const h = eng.canvas.clientHeight
        if (w > 0 && h > 0) {
          const next: ProjectedPin[] = []
          for (let i = 0; i < annotations.length; i++) {
            const a = annotations[i]
            v.set(a.anchorPos[0], a.anchorPos[1], a.anchorPos[2]).project(eng.activeCamera)
            if (v.z < -1 || v.z > 1) continue
            const x = (v.x * 0.5 + 0.5) * w
            const y = (-v.y * 0.5 + 0.5) * h
            if (x < -20 || x > w + 20 || y < -20 || y > h + 20) continue
            next.push({
              id: a.id,
              num: i + 1,
              x: Math.round(x * 10) / 10,
              y: Math.round(y * 10) / 10,
              title: a.title,
              anchorLabel: a.anchorLabel,
              category: a.category,
              status: a.status,
              draft: !!a.draft,
              active: a.id === activePinId,
            })
          }
          setPins(next)
        }
      }
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [annotations, showPins, activePinId])

  const openCnt = annotations.filter((a) => a.status === 'open').length
  const activeIdx = annotations.findIndex((a) => a.id === activePinId)
  const activePin = activeIdx >= 0 ? annotations[activeIdx] : null

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {/* 只读评审导览模式顶部悬浮条 */}
      {reviewMode && (
        <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-rose-500/40 bg-slate-900/88 px-3 py-1 text-[11px] text-slate-100 shadow-lg backdrop-blur-md">
          <span className="flex items-center gap-1 font-semibold text-rose-400">
            <MapPin className="h-3.5 w-3.5" />
            {t({ zh: '评审导览模式', en: 'Review Mode' })}
          </span>
          <span className="h-3 w-px bg-white/20" />
          <span className="font-mono text-[10px] text-slate-300">
            {openCnt}/{annotations.length} {t({ zh: '待解决', en: 'open' })}
          </span>
          {annotations.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => stepPin(-1)}
                title={t({ zh: '上一条批注', en: 'Previous pin' })}
                className="rounded-full p-0.5 text-slate-200 hover:bg-white/15"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="max-w-[160px] truncate text-[10.5px] font-medium text-white">
                {activePin ? `#${activeIdx + 1} ${activePin.title}` : t({ zh: '点击切换批注', en: 'Step pins' })}
              </span>
              <button
                type="button"
                onClick={() => stepPin(1)}
                title={t({ zh: '下一条批注', en: 'Next pin' })}
                className="rounded-full p-0.5 text-slate-200 hover:bg-white/15"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setReviewMode(false)}
            title={t({ zh: '退出评审模式', en: 'Exit review mode' })}
            className="ml-0.5 rounded-full p-0.5 text-slate-400 hover:bg-white/15 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {showPins &&
        pins.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              flyToPin(p.id)
            }}
            style={{ transform: `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)` }}
            title={`#${p.num}${p.draft ? ' [Draft]' : ''} ${p.title} (${p.anchorLabel})`}
            className={cn(
              'group pointer-events-auto absolute left-0 top-0 flex h-6 w-6 items-center justify-center rounded-full border-2 font-mono text-[10px] font-bold shadow-md transition-transform hover:scale-115',
              CAT_RING[p.category],
              p.draft && 'border-dashed opacity-85',
              p.status === 'resolved' && 'opacity-50 grayscale',
              p.active && 'scale-120 ring-2 ring-white ring-offset-1 ring-offset-slate-900',
            )}
          >
            {p.draft ? `D${p.num}` : p.num}
            <span className="pointer-events-none absolute left-7 top-1/2 hidden max-w-[200px] -translate-y-1/2 truncate whitespace-nowrap rounded bg-slate-900/90 px-2 py-0.5 text-[10px] font-medium text-white shadow group-hover:block">
              {p.draft ? `[Draft] ${p.title}` : p.title}
            </span>
          </button>
        ))}
    </div>
  )
}

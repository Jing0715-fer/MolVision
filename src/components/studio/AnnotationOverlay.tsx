'use client'

// 3D→2D 空间投影评审便签悬浮徽章层 + 评审导览模式顶部悬浮条
import { useEffect, useState } from 'react'
import * as THREE from 'three'
import { CheckCircle2, ChevronLeft, ChevronRight, Download, Lock, MapPin, ShieldCheck, X } from 'lucide-react'
import { engineRef } from '@/lib/molecular/store'
import { useAnnotationStore, type AnnotationCategory } from '@/lib/molecular/annotations'
import { useDeliveryStore, type SignOffDecision } from '@/lib/molecular/delivery-bundle'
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
  const authorName = useAnnotationStore((s) => s.authorName)
  const readOnlyReview = useDeliveryStore((s) => s.readOnlyReview)
  const offlineWatermark = useDeliveryStore((s) => s.offlineWatermark)
  const lastSignOff = useDeliveryStore((s) => s.lastSignOff)
  const setReadOnlyReview = useDeliveryStore((s) => s.setReadOnlyReview)
  const submitSignOff = useDeliveryStore((s) => s.submitSignOff)

  const [pins, setPins] = useState<ProjectedPin[]>([])
  const [signOpen, setSignOpen] = useState(false)
  const [reviewer, setReviewer] = useState(authorName || 'Reviewer')
  const [decision, setDecision] = useState<SignOffDecision>('approved')
  const [signComment, setSignComment] = useState('')

  useEffect(() => {
    hydrate()
  }, [hydrate])

  useEffect(() => {
    if (!showPins || annotations.length === 0) {
      const clearId = window.requestAnimationFrame(() => setPins([]))
      return () => window.cancelAnimationFrame(clearId)
    }
    let rafId = 0
    let lastCamKey = ''
    const v = new THREE.Vector3()

    const tick = () => {
      const eng = engineRef.current
      if (eng && eng.activeCamera && eng.canvas) {
        const w = eng.canvas.clientWidth
        const h = eng.canvas.clientHeight
        if (w > 0 && h > 0) {
          const cam = eng.activeCamera
          const m = cam.matrixWorldInverse.elements
          const p = cam.projectionMatrix.elements
          const camKey = `${w}x${h}|${m[0].toFixed(4)},${m[5].toFixed(4)},${m[10].toFixed(4)},${m[12].toFixed(3)},${m[13].toFixed(3)},${m[14].toFixed(3)}|${p[0].toFixed(4)},${p[5].toFixed(4)}`
          if (camKey !== lastCamKey) {
            lastCamKey = camKey
            const next: ProjectedPin[] = []
            for (let i = 0; i < annotations.length; i++) {
              const a = annotations[i]
              v.set(a.anchorPos[0], a.anchorPos[1], a.anchorPos[2]).project(cam)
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
      {/* 只读评审导览模式顶部悬浮条 + v6.3-B 专家签收浮层 */}
      {reviewMode && (
        <div className="pointer-events-auto absolute left-1/2 top-3 z-30 flex -translate-x-1/2 flex-col items-center gap-1.5">
          <div className="flex items-center gap-2 rounded-full border border-rose-500/40 bg-slate-900/88 px-3 py-1 text-[11px] text-slate-100 shadow-lg backdrop-blur-md">
            <span className="flex items-center gap-1 font-semibold text-rose-400">
              {readOnlyReview ? <Lock className="h-3 w-3 text-teal-400" /> : <MapPin className="h-3.5 w-3.5" />}
              {readOnlyReview ? t({ zh: '只读审阅', en: 'Read-Only Review' }) : t({ zh: '评审导览模式', en: 'Review Mode' })}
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
            <span className="h-3 w-px bg-white/20" />
            <button
              type="button"
              onClick={() => setSignOpen((v) => !v)}
              className={cn(
                'flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold transition',
                lastSignOff
                  ? 'bg-emerald-500/25 text-emerald-300 hover:bg-emerald-500/35'
                  : 'bg-teal-500/25 text-teal-200 hover:bg-teal-500/35',
              )}
            >
              <CheckCircle2 className="h-3 w-3" />
              {lastSignOff
                ? (lastSignOff.decision === 'approved' ? t({ zh: '已批准', en: 'Approved' }) : t({ zh: '待修订', en: 'Changes Req' }))
                : t({ zh: '签收', en: 'Sign Off' })}
            </button>
            <button
              type="button"
              onClick={() => { setSignOpen(false); setReadOnlyReview(false); setReviewMode(false) }}
              title={t({ zh: '退出评审模式', en: 'Exit review mode' })}
              className="ml-0.5 rounded-full p-0.5 text-slate-400 hover:bg-white/15 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {signOpen && (
            <div className="w-72 rounded-lg border border-white/15 bg-slate-900/94 p-2.5 text-[11px] text-slate-100 shadow-xl backdrop-blur-md">
              <div className="mb-1.5 flex items-center justify-between font-semibold text-teal-300">
                <span>{t({ zh: '3D 交付验收签收', en: '3D Delivery Sign-Off' })}</span>
                <button type="button" onClick={() => setSignOpen(false)} className="text-slate-400 hover:text-white"><X className="h-3 w-3" /></button>
              </div>
              <div className="mb-1.5 flex gap-1">
                <button
                  type="button"
                  onClick={() => setDecision('approved')}
                  className={cn('flex-1 rounded border py-1 text-[10px] font-medium', decision === 'approved' ? 'border-emerald-400 bg-emerald-500/25 text-emerald-200' : 'border-white/15 text-slate-300')}
                >
                  {t({ zh: '批准通过', en: 'Approve' })}
                </button>
                <button
                  type="button"
                  onClick={() => setDecision('changes-requested')}
                  className={cn('flex-1 rounded border py-1 text-[10px] font-medium', decision === 'changes-requested' ? 'border-amber-400 bg-amber-500/25 text-amber-200' : 'border-white/15 text-slate-300')}
                >
                  {t({ zh: '要求修订', en: 'Request Changes' })}
                </button>
              </div>
              <input
                value={reviewer}
                onChange={(e) => setReviewer(e.target.value)}
                placeholder={t({ zh: '签收人姓名', en: 'Reviewer name' })}
                className="mb-1.5 w-full rounded border border-white/15 bg-slate-950/80 px-2 py-1 text-[10.5px] text-white outline-none focus:border-teal-400"
              />
              <input
                value={signComment}
                onChange={(e) => setSignComment(e.target.value)}
                placeholder={t({ zh: '签收备注（可选）', en: 'Sign-off note (optional)' })}
                className="mb-2 w-full rounded border border-white/15 bg-slate-950/80 px-2 py-1 text-[10.5px] text-white outline-none focus:border-teal-400"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const rec = submitSignOff({ reviewer, decision, comment: signComment })
                    const blob = new Blob([JSON.stringify(rec, null, 2)], { type: 'application/json;charset=utf-8' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = `molvision-signoff-${new Date().toISOString().slice(0, 10)}.json`
                    a.click()
                    setTimeout(() => URL.revokeObjectURL(url), 5000)
                    setSignOpen(false)
                  }}
                  className="flex flex-1 items-center justify-center gap-1 rounded bg-teal-600 px-2 py-1 text-[10.5px] font-semibold text-white hover:bg-teal-500"
                >
                  <Download className="h-3 w-3" />
                  {t({ zh: '确认签收并导出回执', en: 'Sign & Export Receipt' })}
                </button>
              </div>
            </div>
          )}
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

      {/* v7.4 离线只读审阅水印徽章（仅导入只读 V2 离线包时展示，pointer-events-none 不遮挡 3D 交互） */}
      {readOnlyReview && offlineWatermark && (
        <div
          aria-label="Offline read-only watermark"
          className="pointer-events-none absolute bottom-3 left-3 z-20 flex select-none items-center gap-2 rounded-lg border border-teal-500/35 bg-white/80 px-2.5 py-1.5 text-[10px] text-slate-800 shadow-sm backdrop-blur-md dark:border-teal-400/30 dark:bg-slate-950/75 dark:text-slate-100"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />
          <div className="flex flex-col leading-tight">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[9.5px] font-bold tracking-wide text-teal-700 dark:text-teal-300">
                {t({ zh: '离线只读审阅', en: 'OFFLINE READ-ONLY' })}
              </span>
              {offlineWatermark.encrypted && (
                <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1 py-0.2 font-mono text-[8.5px] font-semibold text-amber-700 dark:text-amber-300">
                  <Lock className="h-2.5 w-2.5" />
                  AES-GCM
                </span>
              )}
              {offlineWatermark.label && (
                <span className="max-w-[140px] truncate rounded bg-slate-500/15 px-1 py-0.2 font-mono text-[8.5px] font-medium text-slate-700 dark:text-slate-200">
                  {offlineWatermark.label}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-[9px] text-slate-600 dark:text-slate-400">
              <span className="max-w-[180px] truncate font-medium">{offlineWatermark.title}</span>
              <span>·</span>
              <span className="font-mono">{offlineWatermark.createdAt.slice(0, 10)}</span>
              {offlineWatermark.structureCount > 0 && (
                <>
                  <span>·</span>
                  <span className="font-mono">
                    {offlineWatermark.structureCount} {t({ zh: '结构', en: 'struct' })}
                    {offlineWatermark.hasOfflineMap ? (offlineWatermark.roiCropped ? ' + ROI Map' : ' + Map') : ''}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

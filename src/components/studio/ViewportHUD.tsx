'use client'

// 视口取景器 OSD 读数（相机取景框风格）：活动结构 · 原子数 · 主表示法 · 正交物理比例尺 · 旋转状态徽标
// 悬浮层不参与 ray 导出（DOM 覆盖层）；Ray/SVG 导出时由 scale-bar.ts 在导出画布直接绘制高分辨率物理比例尺
import { useEffect, useState } from 'react'
import { RotateCw, Waves } from 'lucide-react'
import { engineRef, useMolStore } from '@/lib/molecular/store'
import { REP_LABELS } from '@/lib/molecular/types'
import { COLOR_SCHEME_LABELS } from '@/lib/molecular/colors'
import { computeOrthoScaleBar, type OrthoScaleBar } from '@/lib/molecular/scale-bar'
import { useI18n } from '@/i18n'

export function ViewportHUD() {
  const { t, locale } = useI18n()
  const structures = useMolStore(s => s.structures)
  const activeId = useMolStore(s => s.activeId)
  const spin = useMolStore(s => s.settings.spin)
  const rock = useMolStore(s => s.settings.rock)
  const ortho = useMolStore(s => s.settings.ortho)
  const st = structures.find(x => x.id === activeId)

  // 正交模式下实时跟踪相机缩放，计算精确 Å 物理比例尺
  const [scaleBar, setScaleBar] = useState<OrthoScaleBar | null>(null)
  useEffect(() => {
    if (!ortho || !st) return
    const update = () => {
      const eng = engineRef.current
      if (!eng) return
      const next = computeOrthoScaleBar(eng.activeCamera, eng.canvas.clientHeight || 720)
      setScaleBar(prev => {
        if (!next && !prev) return prev
        if (next && prev && next.angstroms === prev.angstroms && Math.abs(next.barPx - prev.barPx) < 0.8) return prev
        return next
      })
    }
    const rafId = window.requestAnimationFrame(update)
    const timer = window.setInterval(update, 140)
    return () => {
      window.cancelAnimationFrame(rafId)
      window.clearInterval(timer)
    }
  }, [ortho, st])

  if (!st) return null
  const rep = st.reps.find(r => r.visible) ?? st.reps[0]
  return (
    <>
      <div
        aria-hidden
        className="pointer-events-none absolute left-4 top-4 z-10 hidden select-none items-center gap-2 rounded-full border border-slate-900/12 bg-slate-900/72 px-3 py-1 font-mono text-[9.5px] uppercase tracking-[0.09em] tabular-nums text-slate-100/90 shadow-sm backdrop-blur-md sm:flex dark:border-white/12 dark:bg-slate-950/72"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-primary" />
        <span className="font-bold text-white">{st.name.slice(0, 8)}</span>
        <span aria-hidden className="h-2.5 w-px bg-white/20" />
        <span>{st.summary.atoms.toLocaleString(locale)} AT</span>
        {rep && (
          <>
            <span aria-hidden className="h-2.5 w-px bg-white/20" />
            <span className="normal-case">{t(REP_LABELS[rep.type] ?? rep.type)}</span>
            <span className="normal-case text-slate-300/80">· {t(COLOR_SCHEME_LABELS[rep.colorScheme])}</span>
          </>
        )}
        {ortho && (
          <>
            <span aria-hidden className="h-2.5 w-px bg-white/20" />
            <span className="text-sky-300">{t({ zh: '正交', en: 'ORTHO' })}</span>
          </>
        )}
        {(spin || rock) && (
          <>
            <span aria-hidden className="h-2 w-px bg-foreground/15" />
            <span className="flex items-center gap-1 font-bold text-primary">
              {spin
                ? <><RotateCw className="h-2.5 w-2.5 animate-spin [animation-duration:2.5s]" /> {t({ zh: 'SPIN · S 停止', en: 'SPIN · S to stop' })}</>
                : <><Waves className="h-2.5 w-2.5" /> {t({ zh: 'ROCK · R 停止', en: 'ROCK · R to stop' })}</>}
            </span>
          </>
        )}
      </div>

      {/* 正交视图物理比例尺（仅正交投影下显示，实时随缩放更新；Ray PNG / 矢量 SVG 导出自动同步绘制） */}
      {ortho && scaleBar && (
        <div
          aria-hidden
          className="pointer-events-none absolute left-4 top-12 z-10 hidden select-none flex-col items-center gap-0.5 rounded-md border border-slate-900/12 bg-slate-900/68 px-2.5 py-1.5 text-slate-100 shadow-sm backdrop-blur-md sm:flex dark:border-white/12 dark:bg-slate-950/70"
        >
          <span className="font-mono text-[10px] font-bold leading-none tabular-nums tracking-tight text-white">
            {scaleBar.label}
          </span>
          <div
            className="relative h-[6px] border-x-[2px] border-b-[2px] border-white/90"
            style={{ width: `${Math.round(scaleBar.barPx)}px` }}
          />
        </div>
      )}
    </>
  )
}

'use client'

// movie 时间轴编排面板（视口底部）：视角书签关键帧的可视化编排
// - 关键帧卡片（序号徽章 + 缩略图 + 名称 + 时长）横向排列，点击连接箭头可预览单段相机插值
// - 拖拽排序（pointer capture + 发光插入指示条）+ 双击卡片即刻预览机位 + 选中栏左右微调
// - 顶部支持「+ 拍机位」一键采集当前视角、切换「平滑样条 / 逐帧驻留」插值模式
// - 一键「录 WebM」自动对齐首帧起录、跑完完整时间轴后自动停录并下载高码率 WebM 视频
import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowRight, Camera, ChevronRight, Eye, Film, GripHorizontal,
  Minus, Pause, Play, Plus, RefreshCw, Sparkles, Trash2, Video, X,
} from 'lucide-react'
import { toast } from 'sonner'
import { playMovie, stopMovie, useMovieStore, type TimelineEntry } from '@/lib/molecular/movie'
import { useViewsStore, type ViewBookmark } from '@/lib/molecular/views-store'
import { engineRef, useMolStore } from '@/lib/molecular/store'
import { useRecordStore } from '@/lib/molecular/record-store'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'
import { FadeEdge } from './FadeEdge'

/** 时长步进（ms） */
const DUR_STEP = 200
/** 拖拽位移超过该值（px）才视为排序操作（否则当作点击选择） */
const DRAG_THRESHOLD = 5

export function MovieTimeline() {
  const { t } = useI18n()
  const open = useMovieStore(s => s.timelineOpen)
  const timeline = useMovieStore(s => s.timeline)
  const loopsEdit = useMovieStore(s => s.loopsEdit)
  const smooth = useMovieStore(s => s.smooth)
  const playing = useMovieStore(s => s.playing)
  const seg = useMovieStore(s => s.seg)
  const total = useMovieStore(s => s.total)
  const hydrate = useMovieStore(s => s.hydrate)
  const setTimelineOpen = useMovieStore(s => s.setTimelineOpen)
  const setSmooth = useMovieStore(s => s.setSmooth)
  const syncTimeline = useMovieStore(s => s.syncTimeline)
  const appendEntry = useMovieStore(s => s.appendEntry)
  const reorderTimeline = useMovieStore(s => s.reorderTimeline)
  const setEntryDuration = useMovieStore(s => s.setEntryDuration)
  const removeEntry = useMovieStore(s => s.removeEntry)
  const setLoopsEdit = useMovieStore(s => s.setLoopsEdit)
  const clearTimeline = useMovieStore(s => s.clearTimeline)
  const bookmarks = useViewsStore(s => s.bookmarks)

  const [selected, setSelected] = useState<number | null>(null)
  const [renderingVideo, setRenderingVideo] = useState(false)
  // 右键菜单：作用于关键帧卡片（预览/时长/排序/移除）
  const [ctx, setCtx] = useState<{ x: number; y: number; i: number } | null>(null)
  // 拖拽状态：from = 拖起卡片下标；dx = 位移；insert = 插入槽位（0..n，n = 追加到末尾）
  const [drag, setDrag] = useState<{ from: number; dx: number; insert: number } | null>(null)
  const dragStartX = useRef(0)
  const dragMoved = useRef(false)
  const nodeRefs = useRef<(HTMLDivElement | null)[]>([])
  const rectsAtDrag = useRef<DOMRect[]>([])

  // 客户端装载 localStorage 时间轴存档
  useEffect(() => { hydrate() }, [hydrate])

  // 右键菜单打开时：任意点击/失焦即关闭
  useEffect(() => {
    if (!ctx) return
    const close = () => setCtx(null)
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
    }
  }, [ctx])

  /** 插入指示条是否画在卡片 i 之前（原位/相邻无操作时隐藏） */
  const insertBeforeSlot = (i: number): boolean => {
    if (!drag) return false
    if (drag.insert === drag.from || drag.insert === drag.from + 1) return false
    return drag.insert === i
  }
  /** 末尾追加指示条 */
  const insertAtEnd = (): boolean => {
    if (!drag) return false
    if (drag.insert === drag.from || drag.insert === drag.from + 1) return false
    return drag.insert === timeline.length
  }

  if (!open) return null

  const byId = new Map(bookmarks.map(b => [b.id, b] as const))
  const entries = timeline.map(e => ({ e, view: byId.get(e.viewId) }))
  const validEntries = entries.filter((x): x is { e: TimelineEntry; view: ViewBookmark } => !!x.view)
  const validCount = validEntries.length
  const totalMs = timeline.reduce((s, e) => s + e.duration, 0)

  // ---------- 拖拽排序 ----------
  const onNodePointerDown = (ev: React.PointerEvent, i: number) => {
    if (ev.button !== 0 || playing) return
    ev.stopPropagation()
    const el = nodeRefs.current[i]
    if (!el) return
    try { el.setPointerCapture(ev.pointerId) } catch { /* 合成事件/非活动指针：直接走元素级事件即可 */ }
    dragStartX.current = ev.clientX
    dragMoved.current = false
    rectsAtDrag.current = nodeRefs.current.map(n => n?.getBoundingClientRect() ?? new DOMRect())
    setSelected(i)
    setDrag({ from: i, dx: 0, insert: i })
  }
  const onNodePointerMove = (ev: React.PointerEvent) => {
    if (!drag) return
    ev.stopPropagation()
    const dx = ev.clientX - dragStartX.current
    if (Math.abs(dx) > DRAG_THRESHOLD) dragMoved.current = true
    // 计算插入槽位：指针越过哪些卡片中点（0 = 最前，n = 追加末尾）
    const rects = rectsAtDrag.current
    let insert = 0
    for (let k = 0; k < rects.length; k++) {
      const mid = rects[k].left + rects[k].width / 2
      if (ev.clientX > mid) insert = Math.min(k + 1, rects.length)
    }
    setDrag({ ...drag, dx, insert })
  }
  const onNodePointerUp = () => {
    if (!drag) return
    const { from, insert } = drag
    setDrag(null)
    if (dragMoved.current && insert !== from && insert !== from + 1) {
      const to = insert > from ? insert - 1 : insert
      reorderTimeline(from, to)
      setSelected(to)
    }
  }

  // ---------- 动作 ----------
  const doCaptureKeyframe = () => {
    if (timeline.length >= 12) {
      toast.error(tt({ zh: '时间轴已达 12 帧上限', en: 'Timeline reached the 12-frame limit' }))
      return
    }
    const bm = useViewsStore.getState().addBookmark()
    if (!bm) {
      toast.error(tt({ zh: '无法保存当前机位（请先加载结构或清理旧书签）', en: 'Could not capture view (load a structure or clear old bookmarks)' }))
      return
    }
    const ok = appendEntry(bm.id, 2600)
    if (ok) {
      setSelected(timeline.length)
      toast.success(tt({ zh: `已拍摄关键帧「${bm.name}」`, en: `Captured keyframe "${bm.name}"` }), {
        description: tt({ zh: '旋转/缩放视口后再点「+ 机位」即可串联下一帧', en: 'Orbit or zoom the viewport and click "+ View" again to chain the next keyframe' }),
      })
    }
  }

  const doSync = () => {
    const n = syncTimeline()
    setSelected(null)
    if (n === 0) toast.info(tt({ zh: '当前没有视角书签', en: 'No view bookmarks yet' }), { description: tt({ zh: '点「+ 机位」或按 V 键保存当前视角', en: 'Click "+ View" or press V to save the current viewpoint' }) })
    else toast.success(tt({ zh: `已同步 ${n} 个书签为关键帧`, en: `Synced ${n} bookmarks as keyframes` }), { description: tt({ zh: '拖拽卡片排序 · 双击预览机位 · 点箭头试播单段插值', en: 'Drag to reorder · double-click to preview · click an arrow to preview a single transition' }) })
  }

  const doPlay = () => {
    if (playing) { stopMovie(); return }
    void playMovie({ useTimeline: true, smooth }).then(r => {
      if (!r.ok) toast.error(r.error)
      else toast.success(tt({ zh: smooth ? '平滑样条巡航中' : '逐帧驻留播放中', en: smooth ? 'Playing smooth spline cruise' : 'Playing hold-per-keyframe movie' }), {
        description: tt({ zh: `${r.segs} 帧 · ${(totalMs * loopsEdit / 1000).toFixed(1)}s · 拖动/滚轮接管或点停止`, en: `${r.segs} frames · ${(totalMs * loopsEdit / 1000).toFixed(1)}s · drag/scroll to take over or click Stop` }),
      })
    })
  }

  const doRecordMovie = async () => {
    if (renderingVideo) { stopMovie(); return }
    const eng = engineRef.current
    if (!eng || validEntries.length < 2) return
    if (eng.isRecording) {
      toast.info(tt({ zh: '已有录制进行中，请先停止当前录制', en: 'A recording is already in progress' }))
      return
    }
    const settings = useMolStore.getState().settings
    if (settings.spin || settings.rock) {
      toast.error(tt({ zh: 'spin / rock 开启时无法录制时间轴，请先关闭自动旋转', en: 'Disable spin / rock before rendering the movie timeline' }))
      return
    }
    setRenderingVideo(true)
    // 先瞬间对齐到首帧机位，确保成片第一帧干净无跳跃
    useViewsStore.getState().restoreBookmark(validEntries[0].view.id, false)
    await new Promise<void>(r => setTimeout(r, 120))

    const started = eng.startRecording()
    if (!started) {
      setRenderingVideo(false)
      toast.error(tt({ zh: '当前浏览器不支持画布录制（MediaRecorder）', en: 'Canvas recording is not supported by this browser (MediaRecorder)' }))
      return
    }
    useRecordStore.getState().setRecording(true)
    toast.info(tt({ zh: '正在渲染电影录像…', en: 'Rendering movie video…' }), {
      description: tt({ zh: `${validCount} 帧 × ${loopsEdit} 轮 · ${smooth ? 'Catmull-Rom 平滑插值' : '逐帧驻留'} · 完成后自动下载 WebM`, en: `${validCount} frames × ${loopsEdit} loop(s) · ${smooth ? 'Catmull-Rom smooth' : 'hold'} · WebM downloads automatically` }),
    })

    try {
      const res = await playMovie({ useTimeline: true, smooth })
      if (!res.ok) toast.error(res.error)
    } finally {
      const blob = await eng.stopRecording()
      useRecordStore.getState().setRecording(false)
      setRenderingVideo(false)
      if (blob && blob.size > 0) {
        const name = useMolStore.getState().structures[0]?.name ?? 'molvision'
        const ext = blob.type.includes('mp4') ? 'mp4' : 'webm'
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${name}-movie-${validCount}f.${ext}`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
        const kb = (blob.size / 1024).toFixed(0)
        toast.success(tt({ zh: '电影录像已导出', en: 'Movie video exported' }), {
          description: tt({ zh: `${a.download} · ${kb} KB · ${validCount} 帧`, en: `${a.download} · ${kb} KB · ${validCount} frames` }),
        })
      }
    }
  }

  const previewView = (view: ViewBookmark) => {
    useViewsStore.getState().restoreBookmark(view.id, true)
  }

  /** 单段相机插值试播：先定位到起点帧，再以目标帧时长平滑过渡到终点帧 */
  const previewTransition = (fromView: ViewBookmark | undefined, toView: ViewBookmark | undefined, durMs: number) => {
    if (!fromView || !toView || playing) return
    const eng = engineRef.current
    if (!eng) return
    useViewsStore.getState().restoreBookmark(fromView.id, false)
    setTimeout(() => {
      eng.animateCameraTo(toView.camera, durMs)
    }, 60)
  }

  const moveSelected = (delta: -1 | 1) => {
    if (selected === null) return
    const target = selected + delta
    if (target < 0 || target >= timeline.length) return
    reorderTimeline(selected, target)
    setSelected(target)
  }

  const sel = selected !== null && selected < entries.length ? entries[selected] : null
  const canPlay = validCount >= 2
  const progressPct = playing && total > 0 ? Math.min(100, Math.round(((seg + 1) / total) * 100)) : 0

  return (
    <div
      className={cn(
        'absolute bottom-3 left-1/2 z-20 w-max -translate-x-1/2',
        'flex max-w-[calc(100%-24px)] flex-col gap-1.5 rounded-xl border border-border/90 bg-card/95 p-2.5 backdrop-blur-md mol-elevate',
        'sm:max-w-[min(780px,calc(100%-240px))]',
      )}
      onPointerDown={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      {/* 顶部播放进度细条 */}
      {playing && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-muted/60">
          <div
            className={cn('h-full rounded-full transition-all duration-200', renderingVideo ? 'bg-red-500' : 'bg-primary')}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      )}

      {/* 头部：标题 + 统计 + 插值模式切换 + 拍机位 / 同步 / 清空 / 关闭 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="flex h-5 w-5 items-center justify-center rounded-md bg-primary/12 text-primary">
          <Film className="h-3 w-3" />
        </span>
        <span className="text-[11px] font-semibold text-foreground">{t({ zh: 'movie 时间轴', en: 'Movie timeline' })}</span>
        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
          {t({ zh: `${validCount}/${timeline.length} 帧 · ${(totalMs / 1000).toFixed(1)}s/轮`, en: `${validCount}/${timeline.length}f · ${(totalMs / 1000).toFixed(1)}s/loop` })}
        </span>

        {/* 相机插值模式：平滑样条 vs 逐帧驻留 */}
        <div className="ml-1 flex h-6 items-center rounded-md border border-border bg-muted/40 p-0.5 text-[10px]">
          <button
            type="button"
            disabled={playing}
            onClick={() => setSmooth(true)}
            className={cn(
              'flex h-full items-center gap-1 rounded px-1.5 font-medium transition',
              smooth ? 'bg-background text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground',
            )}
            title={t({ zh: 'Catmull-Rom 连续样条插值，关键帧间速度不归零（录像最丝滑）', en: 'Catmull-Rom continuous spline interpolation, no stops between keyframes (best for video)' })}
          >
            <Sparkles className="h-2.5 w-2.5" />
            {t({ zh: '平滑样条', en: 'Smooth' })}
          </button>
          <button
            type="button"
            disabled={playing}
            onClick={() => setSmooth(false)}
            className={cn(
              'flex h-full items-center rounded px-1.5 font-medium transition',
              !smooth ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
            )}
            title={t({ zh: '每到达一个关键帧减速驻留（PyMOL 经典风格）', en: 'Ease-in-out dwell at each keyframe (classic PyMOL style)' })}
          >
            {t({ zh: '逐帧驻留', en: 'Hold' })}
          </button>
        </div>

        <div className="flex-1" />

        <button
          type="button"
          disabled={playing || timeline.length >= 12}
          onClick={doCaptureKeyframe}
          className="flex h-6 items-center gap-1 rounded-md border border-primary/35 bg-primary/10 px-2 text-[10px] font-medium text-primary transition hover:bg-primary/18 disabled:opacity-45"
          title={t({ zh: '立即保存当前 3D 视角并追加到时间轴末尾', en: 'Capture the current 3D view and append it to the timeline' })}
        >
          <Camera className="h-3 w-3" /> {t({ zh: '+ 拍机位', en: '+ View' })}
        </button>
        <button
          type="button"
          disabled={playing}
          onClick={doSync}
          className="flex h-6 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 text-[10px] font-medium text-foreground transition hover:bg-accent disabled:opacity-45"
          title={t({ zh: '用当前视角书签重建关键帧（保留已有时长设置）', en: 'Rebuild keyframes from current view bookmarks (existing durations kept)' })}
        >
          <RefreshCw className="h-3 w-3" /> {t({ zh: '同步书签', en: 'Sync' })}
        </button>
        {timeline.length > 0 && (
          <button
            type="button"
            disabled={playing}
            onClick={() => { clearTimeline(); setSelected(null) }}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition hover:bg-red-500/10 hover:text-red-500 disabled:opacity-45"
            title={t({ zh: '清空时间轴（不影响书签本体）', en: 'Clear timeline (bookmarks themselves are kept)' })}
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={() => setTimelineOpen(false)}
          className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground"
          title={t({ zh: '关闭时间轴（工具栏 Film 按钮可重新打开）', en: 'Close timeline (reopen from the toolbar Film button)' })}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 关键帧卡片带（横向滚动） */}
      {timeline.length === 0 ? (
        <div className="flex h-[78px] w-[min(580px,72vw)] flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/25 text-center">
          <span className="text-[11px] text-muted-foreground">
            {t({ zh: '点击右上角「+ 拍机位」采集多个视角，或点「同步书签」导入已有书签', en: 'Click "+ View" above to capture viewpoints, or "Sync" to import existing bookmarks' })}
          </span>
          <span className="text-[10px] text-muted-foreground/70">
            {t({ zh: '支持拖拽排序 · 单段插值试播 · 一键导出高码率 WebM 录像（上限 12 帧）', en: 'Drag to reorder · single-segment preview · 1-click WebM video render (12 frames max)' })}
          </span>
        </div>
      ) : (
        <FadeEdge className="max-w-full items-center py-1">
          {entries.map(({ e, view }, i) => {
            const isDragging = drag?.from === i
            const isActiveSeg = playing && validCount > 0 && seg % validCount === i
            const nextEntry = i < entries.length - 1 ? entries[i + 1] : null
            return (
              <div key={`${e.viewId}-${i}`} className="flex items-center">
                {/* 发光插入指示条 */}
                {insertBeforeSlot(i) && (
                  <div
                    data-insert-slot={i}
                    className="mx-1 h-14 w-[3px] shrink-0 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
                  />
                )}
                <div
                  ref={el => { nodeRefs.current[i] = el }}
                  onPointerDown={ev => onNodePointerDown(ev, i)}
                  onPointerMove={onNodePointerMove}
                  onPointerUp={onNodePointerUp}
                  onPointerCancel={onNodePointerUp}
                  onClick={() => { if (!dragMoved.current) setSelected(i) }}
                  onDoubleClick={() => { if (view && !playing) previewView(view) }}
                  onContextMenu={ev => {
                    ev.preventDefault()
                    ev.stopPropagation()
                    setCtx({ x: ev.clientX, y: ev.clientY, i })
                  }}
                  className={cn(
                    'group relative w-[74px] shrink-0 cursor-grab touch-none select-none rounded-md border bg-background p-1 transition',
                    selected === i ? 'border-primary/80 ring-1 ring-primary/35' : 'border-border hover:border-foreground/30',
                    isActiveSeg && 'border-primary bg-primary/[0.06]',
                    isDragging && 'z-10 cursor-grabbing border-primary opacity-95 mol-elevate-lg',
                  )}
                  style={isDragging ? { transform: `translateX(${drag!.dx}px) scale(1.06)` } : undefined}
                  title={t({
                    zh: `#${i + 1} ${view?.name ?? '书签已删除'} · ${(e.duration / 1000).toFixed(1)}s（拖拽排序 · 双击预览机位）`,
                    en: `#${i + 1} ${view?.name ?? 'Bookmark deleted'} · ${(e.duration / 1000).toFixed(1)}s (drag to reorder · double-click to preview)`,
                  })}
                >
                  {/* 序号角标 */}
                  <span className="pointer-events-none absolute left-1 top-1 z-[1] rounded bg-black/60 px-1 font-mono text-[8px] font-semibold leading-tight text-white">
                    #{i + 1}
                  </span>
                  {/* 悬停拖拽手柄提示 */}
                  <GripHorizontal className="pointer-events-none absolute right-1 top-1 z-[1] h-2.5 w-2.5 text-white/80 opacity-0 drop-shadow transition group-hover:opacity-100" />
                  {view?.thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={view.thumb} alt={view.name} className="h-9 w-full rounded-sm object-cover" draggable={false} />
                  ) : (
                    <div className={cn(
                      'flex h-9 w-full items-center justify-center rounded-sm text-[9px]',
                      view ? 'bg-muted/70 text-muted-foreground' : 'bg-red-500/10 text-red-600 dark:text-red-400',
                    )}>
                      {view ? t({ zh: '无缩略图', en: 'No thumb' }) : t({ zh: '已失效', en: 'Invalid' })}
                    </div>
                  )}
                  <div className="mt-0.5 truncate text-center text-[9px] font-medium leading-tight text-foreground/90">
                    {view?.name ?? t({ zh: '（失效书签）', en: '(invalid)' })}
                  </div>
                  <div className="text-center font-mono text-[9px] tabular-nums leading-tight text-primary">
                    {(e.duration / 1000).toFixed(1)}s
                  </div>
                  {/* 播放中当前段脉冲点 */}
                  {isActiveSeg && (
                    <span className={cn('absolute -right-1 -top-1 h-2.5 w-2.5 animate-pulse rounded-full', renderingVideo ? 'bg-red-500' : 'bg-primary')} />
                  )}
                </div>

                {/* 连接箭头：点击试播该段相机插值 */}
                {nextEntry && (
                  <button
                    type="button"
                    disabled={playing || !view || !nextEntry.view}
                    onClick={() => previewTransition(view, nextEntry.view, nextEntry.e.duration)}
                    className={cn(
                      'mx-0.5 flex h-5 w-4 shrink-0 items-center justify-center rounded transition disabled:opacity-35',
                      smooth
                        ? 'text-primary/70 hover:bg-primary/12 hover:text-primary'
                        : 'text-muted-foreground/60 hover:bg-accent hover:text-foreground',
                    )}
                    title={t({
                      zh: `试播此段过渡：#${i + 1} → #${i + 2}（${(nextEntry.e.duration / 1000).toFixed(1)}s）`,
                      en: `Preview transition: #${i + 1} → #${i + 2} (${(nextEntry.e.duration / 1000).toFixed(1)}s)`,
                    })}
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )
          })}
          {/* 末尾追加槽位指示条 */}
          {insertAtEnd() && (
            <div
              data-insert-end
              className="mx-1 h-14 w-[3px] shrink-0 rounded-full bg-primary shadow-[0_0_8px_var(--primary)]"
            />
          )}
        </FadeEdge>
      )}

      {/* 控制行：播放 + 一键录 WebM + 轮数 + 选中卡片编辑 */}
      <div className="flex h-8 items-center gap-1.5">
        <button
          type="button"
          onClick={doPlay}
          disabled={!canPlay || renderingVideo}
          className={cn(
            'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-semibold text-white transition active:scale-95',
            playing && !renderingVideo
              ? 'bg-amber-600 hover:bg-amber-500'
              : canPlay ? 'bg-primary hover:bg-primary/90 mol-btn-primary' : 'cursor-not-allowed bg-muted text-muted-foreground',
          )}
        >
          {playing && !renderingVideo ? <Pause className="h-3.5 w-3.5" /> : <Play className="ml-0.5 h-3.5 w-3.5" />}
          {playing && !renderingVideo ? t({ zh: '停止', en: 'Stop' }) : t({ zh: `预览 ${validCount} 帧`, en: `Play ${validCount}f` })}
        </button>

        {/* 一键渲染录像 WebM */}
        <button
          type="button"
          onClick={() => void doRecordMovie()}
          disabled={!canPlay || (playing && !renderingVideo)}
          className={cn(
            'flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-semibold transition active:scale-95 disabled:cursor-not-allowed disabled:opacity-45',
            renderingVideo
              ? 'border-red-500/60 bg-red-600 text-white hover:bg-red-500'
              : 'border-rose-500/35 bg-rose-500/10 text-rose-600 hover:bg-rose-500/18 dark:text-rose-400',
          )}
          title={t({ zh: '自动回到首帧起录、按当前时间轴与插值模式跑完并导出 WebM 视频', en: 'Snap to frame #1, record the full timeline, and download WebM automatically' })}
        >
          <Video className={cn('h-3.5 w-3.5', renderingVideo && 'animate-pulse')} />
          {renderingVideo ? t({ zh: '停止录制', en: 'Stop rec' }) : t({ zh: '录 WebM', en: 'Render WebM' })}
        </button>

        {/* 轮数 stepper */}
        <div className="flex h-7 shrink-0 items-center rounded-md border border-border bg-muted/40 pl-2 pr-1">
          <span className="text-[10px] text-muted-foreground">{t({ zh: '轮数', en: 'Loops' })}</span>
          <button
            type="button"
            disabled={playing}
            onClick={() => setLoopsEdit(loopsEdit - 1)}
            className="mx-0.5 flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40"
            title={t({ zh: '减少循环轮数', en: 'Fewer loops' })}
          >
            <Minus className="h-3 w-3" />
          </button>
          <span className="w-4 text-center font-mono text-[11px] font-bold tabular-nums text-foreground">{loopsEdit}</span>
          <button
            type="button"
            disabled={playing}
            onClick={() => setLoopsEdit(loopsEdit + 1)}
            className="mx-0.5 flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40"
            title={t({ zh: '增加循环轮数', en: 'More loops' })}
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>

        {/* 选中卡片编辑（含左右微调排序 + 时长 + 预览 + 删除） */}
        {sel && sel.view ? (
          <div className="flex h-7 min-w-0 items-center gap-1 overflow-x-auto rounded-md border border-border bg-muted/40 px-2">
            <span className="max-w-20 shrink-0 truncate text-[10px] font-medium text-foreground/90">
              #{selected! + 1} {sel.view.name}
            </span>
            <button
              type="button"
              disabled={playing || selected === 0}
              onClick={() => moveSelected(-1)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-30"
              title={t({ zh: '前移一位', en: 'Move earlier' })}
            >
              <ArrowLeft className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={playing || selected === timeline.length - 1}
              onClick={() => moveSelected(1)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-30"
              title={t({ zh: '后移一位', en: 'Move later' })}
            >
              <ArrowRight className="h-3 w-3" />
            </button>
            <span className="mx-0.5 h-3 w-px bg-border" />
            <button
              type="button"
              disabled={playing}
              onClick={() => setEntryDuration(selected!, timeline[selected!].duration - DUR_STEP)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40"
              title={t({ zh: '减少 0.2s', en: 'Decrease by 0.2s' })}
            >
              <Minus className="h-3 w-3" />
            </button>
            <span className="w-9 shrink-0 text-center font-mono text-[10px] font-bold tabular-nums text-primary">
              {(timeline[selected!].duration / 1000).toFixed(1)}s
            </span>
            <button
              type="button"
              disabled={playing}
              onClick={() => setEntryDuration(selected!, timeline[selected!].duration + DUR_STEP)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40"
              title={t({ zh: '增加 0.2s', en: 'Increase by 0.2s' })}
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={playing}
              onClick={() => previewView(sel.view!)}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-40"
              title={t({ zh: '预览此机位（平滑过渡）', en: 'Preview this view (smooth transition)' })}
            >
              <Eye className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={playing}
              onClick={() => { removeEntry(selected!); setSelected(null) }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-red-500/10 hover:text-red-500 disabled:opacity-40"
              title={t({ zh: '从时间轴移除此关键帧', en: 'Remove this keyframe from the timeline' })}
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <span className="truncate text-[10px] text-muted-foreground/80">
            {timeline.length
              ? t({ zh: '拖拽排序 · 双击预览机位 · 点帧间箭头试播单段插值', en: 'Drag to reorder · double-click to preview · click arrow to preview segment' })
              : t({ zh: '先拍 2+ 个机位，即可平滑巡航并一键导出 WebM', en: 'Capture 2+ views to preview smooth cruise and render WebM' })}
          </span>
        )}
      </div>

      {/* 关键帧卡片右键菜单 */}
      {ctx && ctx.i < timeline.length && (() => {
        const entry = entries[ctx.i]
        const last = timeline.length - 1
        return (
          <div
            className="fixed z-50 min-w-44 overflow-hidden rounded-md border border-border bg-popover p-1 mol-elevate-lg"
            style={{
              left: Math.max(8, Math.min(ctx.x, (typeof window !== 'undefined' ? window.innerWidth : 9999) - 200)),
              top: Math.max(8, Math.min(ctx.y, (typeof window !== 'undefined' ? window.innerHeight : 9999) - 300)),
            }}
            onClick={e => e.stopPropagation()}
            role="menu"
          >
            <div className="border-b border-border px-2 py-1.5 text-[10px] font-medium text-muted-foreground">
              <span className="block truncate">#{ctx.i + 1} {entry.view?.name ?? t({ zh: '（失效书签）', en: '(invalid bookmark)' })}</span>
              <span className="font-mono">{t({ zh: `${(entry.e.duration / 1000).toFixed(1)}s · 第 ${ctx.i + 1}/${timeline.length} 帧`, en: `${(entry.e.duration / 1000).toFixed(1)}s · frame ${ctx.i + 1}/${timeline.length}` })}</span>
            </div>
            <TlItem onClick={() => { if (entry.view) previewView(entry.view); setCtx(null) }} disabled={!entry.view}>{t({ zh: '预览此机位（平滑过渡）', en: 'Preview this view (smooth transition)' })}</TlItem>
            <TlItem onClick={() => { setEntryDuration(ctx.i, timeline[ctx.i].duration - DUR_STEP); setCtx(null) }}>{t({ zh: '时长 −0.2s', en: 'Duration −0.2s' })}</TlItem>
            <TlItem onClick={() => { setEntryDuration(ctx.i, timeline[ctx.i].duration + DUR_STEP); setCtx(null) }}>{t({ zh: '时长 +0.2s', en: 'Duration +0.2s' })}</TlItem>
            <div className="-mx-1 my-1 h-px bg-border" />
            <TlItem onClick={() => { if (ctx.i > 0) { reorderTimeline(ctx.i, 0); setSelected(0) }; setCtx(null) }} disabled={ctx.i === 0}>{t({ zh: '移到最前', en: 'Move to front' })}</TlItem>
            <TlItem onClick={() => { if (ctx.i < last) { reorderTimeline(ctx.i, last); setSelected(last) }; setCtx(null) }} disabled={ctx.i === last}>{t({ zh: '移到最后', en: 'Move to end' })}</TlItem>
            <div className="-mx-1 my-1 h-px bg-border" />
            <TlItem danger onClick={() => { removeEntry(ctx.i); setSelected(null); setCtx(null) }}>{t({ zh: '从时间轴移除', en: 'Remove from timeline' })}</TlItem>
          </div>
        )
      })()}
    </div>
  )
}

/** 时间轴右键菜单项：原生 button 实现（disabled 置灰；danger 红色） */
function TlItem({ children, onClick, disabled, danger }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex w-full select-none items-center rounded-sm px-2 py-1.5 text-left text-xs outline-none transition',
        disabled
          ? 'cursor-not-allowed text-muted-foreground/40'
          : danger
            ? 'cursor-pointer text-red-600 hover:bg-red-500/10 dark:text-red-400'
            : 'cursor-pointer hover:bg-accent focus:bg-accent focus:outline-none',
      )}
    >
      {children}
    </button>
  )
}

export type { TimelineEntry }

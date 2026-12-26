'use client'

// 底部状态栏 —— 墨色仪表读数条（精密仪器设计语言）
// 墨底 + 等宽数字读数 + 大写微标签分区；语义色只保留高亮点与真警示（性能降级/低帧率/测量进行中）
// r99-f4：订阅粒度改造——五个整店订阅（hbond/ensemble/contact/sasa/perf 任何字段变化
// 整条页脚重渲）拆成下方窄订阅徽章子组件：ensemble 播放时只有帧号小组件按帧重渲，
// 页脚其余部分（15 个读数 + LanguageToggle）不重渲；perf 保留整订（引擎 500ms 一拍
// 受控上报，重渲收敛在小组件内）。视觉输出完全不变（纯订阅粒度改造）
import { Ruler, Triangle, Rotate3d, Layers, Gauge, Cpu, X } from 'lucide-react'
import { useMolStore } from '@/lib/molecular/store'
import { useHoverStore } from '@/lib/molecular/hover-store'
import { useHBondStore } from '@/lib/molecular/hbond-store'
import { useEnsembleStore } from '@/lib/molecular/ensemble-store'
import { useContactStore } from '@/lib/molecular/contacts-store'
import { useSasaStore } from '@/lib/molecular/sasa-store'
import { useMapStore } from '@/lib/molecular/map-store'
import { usePerfStore } from '@/lib/molecular/perf-store'
import { estimateCylinderImpostorTriangleSavings, estimateImpostorTriangleSavings, useImpostorStore } from '@/lib/molecular/impostor-shader'
import { useRepWorkerStore } from '@/lib/molecular/rep-worker'
import { useRefinementWatchStore } from '@/lib/molecular/refinement-watch'
import { useI18n } from '@/i18n'
import { LanguageToggle } from './LanguageToggle'
import { cn } from '@/lib/utils'

/** 语义色小圆点（仪表高亮：在墨底上用 400 级亮度；led-dot 顶部内高光 = 硬件 LED 质感） */
function Dot({ tone, pulse }: { tone: string; pulse?: boolean }) {
  return <span className={cn('led-dot h-1.5 w-1.5 shrink-0 rounded-full', tone, pulse && 'animate-pulse')} aria-hidden />
}

/** 仪表分区：微标签 + 读数 */
function Readout({ label, children }: { label?: string; children: React.ReactNode }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {label && <span className="status-micro hidden xl:inline">{label}</span>}
      {children}
    </span>
  )
}

/** 氢键网络徽章（可点击关闭：就地取消途径——用户反馈「取消不掉」后补充的最短路径）。
 *  r99-f4：窄订阅——visible/computing/count/waterCount 各自原始值比较，
 *  store 其余字段（pairs 表格数据等）变化零重渲 */
function HBondBadge() {
  const { t, locale } = useI18n()
  const visible = useHBondStore(s => s.visible)
  const computing = useHBondStore(s => s.computing)
  const count = useHBondStore(s => s.count)
  const waterCount = useHBondStore(s => s.waterCount)
  if (!visible) return null
  return (
    <button
      type="button"
      onClick={() => useMolStore.getState().updateSettings({ showHBonds: false })}
      title={t({ zh: '氢键网络显示中 · 点击关闭（按 B 重新开启）', en: 'H-bond network shown · click to hide (press B to re-enable)' })}
      aria-label={t({ zh: '关闭氢键网络', en: 'Hide H-bond network' })}
      className="status-val flex shrink-0 cursor-pointer items-center gap-1.5 transition-opacity hover:opacity-80"
    >
      {computing
        ? <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        : <Dot tone="bg-teal-400" />}
      <span style={{ color: 'var(--status-fg)' }}>{computing ? t({ zh: '氢键计算中…', en: 'Computing H-bonds…' }) : t({ zh: `${count.toLocaleString(locale)} 氢键`, en: `${count.toLocaleString(locale)} H-bonds` })}</span>
      {!computing && waterCount > 0 && <span style={{ color: 'var(--status-dim)' }}>{t({ zh: `（含水 ${waterCount}）`, en: `(${waterCount} via water)` })}</span>}
      <X className="h-2.5 w-2.5 opacity-50" aria-hidden />
    </button>
  )
}

/** 接触界面分析徽章。r99-f4：窄订阅——structureId/cutoff/visible + pairs.length（原始值比较） */
function ContactBadge({ activeId }: { activeId: string | null }) {
  const { t, locale } = useI18n()
  const structureId = useContactStore(s => s.structureId)
  const cutoff = useContactStore(s => s.cutoff)
  const visible = useContactStore(s => s.visible)
  const pairCount = useContactStore(s => s.pairs.length)
  if (!(structureId === activeId && pairCount > 0)) return null
  return (
    <span className="status-val hidden shrink-0 items-center gap-1.5 md:flex" style={{ color: 'var(--status-dim)' }}>
      <Dot tone={visible ? 'bg-orange-400' : 'bg-white/20'} />
      {pairCount.toLocaleString(locale)} {t({ zh: '接触', en: 'contacts' })}
      <span className="text-[9px]">≤{cutoff.toFixed(1)}Å</span>
    </span>
  )
}

/** 跨结构接触徽章。r99-f4：窄订阅——cross 对象引用（setCrossResult 才换）+ crossPairs.length + visible */
function CrossContactBadge() {
  const { t, locale } = useI18n()
  const cross = useContactStore(s => s.cross)
  const crossCount = useContactStore(s => s.crossPairs.length)
  const visible = useContactStore(s => s.visible)
  if (!(cross && crossCount > 0)) return null
  return (
    <span className="status-val hidden shrink-0 items-center gap-1.5 md:flex" style={{ color: 'var(--status-dim)' }}>
      <Dot tone={visible ? 'bg-violet-400' : 'bg-white/20'} />
      {cross.labelA}↔{cross.labelB} {crossCount.toLocaleString(locale)}
      <span className="text-[9px]">≤{cross.cutoff.toFixed(1)}Å</span>
    </span>
  )
}

/** SASA 分析结果徽章。r99-f4：窄订阅——structureId/computing/total（原始值比较；
 *  topResidues/buried 等面板字段变化零重渲） */
function SasaBadge({ activeId }: { activeId: string | null }) {
  const { t, locale } = useI18n()
  const structureId = useSasaStore(s => s.structureId)
  const computing = useSasaStore(s => s.computing)
  const total = useSasaStore(s => s.total)
  if (!(structureId === activeId && (computing || total > 0))) return null
  return (
    <span className="status-val hidden shrink-0 items-center gap-1.5 md:flex" style={{ color: 'var(--status-dim)' }}>
      {computing
        ? <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
        : <Dot tone="bg-cyan-400" />}
      {computing ? t({ zh: 'SASA 计算中…', en: 'Computing SASA…' }) : `SASA ${total.toLocaleString(locale, { maximumFractionDigits: 0 })} Å²`}
    </span>
  )
}

/** NMR ensemble 徽章。r99-f4：窄订阅——structureId/total/playing + frame（各自原始值
 *  比较）：播放中 setFrame 每帧只重渲本小组件，页脚其余部分（15 个读数 +
 *  LanguageToggle）零参与 */
function EnsembleBadge() {
  const { t } = useI18n()
  const structureId = useEnsembleStore(s => s.structureId)
  const playing = useEnsembleStore(s => s.playing)
  const frame = useEnsembleStore(s => s.frame)
  const total = useEnsembleStore(s => s.total)
  if (!(structureId && total >= 2)) return null
  return (
    <span className="status-val hidden shrink-0 items-center gap-1.5 sm:flex" style={{ color: 'var(--status-dim)' }}>
      <Dot tone="bg-violet-400" pulse={playing} />
      {playing ? t({ zh: `构象 ${frame + 1}/${total}`, en: `Frame ${frame + 1}/${total}` }) : t({ zh: `ensemble ${total} 帧`, en: `ensemble ${total} frames` })}
    </span>
  )
}

/** 性能读数（降级徽章 + FPS 仪表）。r99-f4：整订保留（引擎仅在 fps 开启时 500ms 一拍
 *  受控上报）——重渲收敛在本小组件内，页脚其余部分不受影响 */
/** v7.3-Phase2：后台表示法构网徽章（窄订阅：空闲时零重渲，仅在大结构首帧预览期间脉冲提示） */
function RepWorkerBadge() {
  const { t } = useI18n()
  const pendingCount = useRepWorkerStore(s => s.pendingCount)
  const surfacePending = useRepWorkerStore(s => s.surfacePending)
  const cartoonPending = useRepWorkerStore(s => s.cartoonPending)
  if (pendingCount <= 0) return null
  const detail = surfacePending > 0 && cartoonPending > 0
    ? t({ zh: '首帧预览 · 表面/飘带精修中', en: 'Preview · Refining surface/ribbon' })
    : surfacePending > 0
      ? t({ zh: '首帧预览 · 表面构网中', en: 'Preview · Building surface' })
      : t({ zh: '首帧预览 · 飘带构网中', en: 'Preview · Building ribbon' })
  return (
    <span
      className="status-val hidden shrink-0 items-center gap-1.5 font-medium text-teal-400 md:flex"
      title={t({ zh: '大结构已启用零等待首帧预览，后台 Web Worker 正在生成高精度网格并将在就绪后无缝替换', en: 'Zero-wait first-frame preview active while background Web Worker builds high-precision geometry' })}
    >
      <Dot tone="bg-teal-400" pulse />
      {detail}
    </span>
  )
}

/** v7.5–v7.7：本地精修目录热监听、退化红线脉冲告警与收敛就绪徽章（窄订阅：空闲且无历史时零渲染零重渲） */
function RefinementWatchBadge() {
  const { t } = useI18n()
  const status = useRefinementWatchStore(s => s.status)
  const dirName = useRefinementWatchStore(s => s.dirName)
  const latest = useRefinementWatchStore(s => s.history[0] ?? null)
  const converged = useRefinementWatchStore(s => s.convergence.converged)
  const convergeReason = useRefinementWatchStore(s => s.convergence.reason)
  if (status === 'idle' && !latest) return null
  const isWatching = status === 'watching'
  const isError = status === 'error'
  const hasRedline = Boolean(latest?.delta.hasRedlineAlert)
  const firstBreach = latest?.delta.redlineBreaches[0]?.label ?? ''
  const deltaTag = hasRedline
    ? ` · ⚠ ${firstBreach}`
    : converged
      ? ` · ${t({ zh: '✓ 已收敛可沉积', en: '✓ Ready for Deposition' })}`
      : latest
        ? latest.delta.clashscoreDelta !== null
          ? ` · ΔClash ${latest.delta.clashscoreDelta > 0 ? '+' : ''}${latest.delta.clashscoreDelta.toFixed(1)}`
          : latest.delta.globalCaRmsd !== null
            ? ` · RMSD ${latest.delta.globalCaRmsd.toFixed(2)}Å`
            : ''
        : ''
  const toneText = isError || hasRedline
    ? 'text-rose-400'
    : converged || isWatching
      ? 'text-emerald-400'
      : 'text-amber-400'
  const dotTone = isError || hasRedline
    ? 'bg-rose-500'
    : converged || isWatching
      ? 'bg-emerald-400'
      : 'bg-amber-400'
  return (
    <button
      type="button"
      onClick={() => {
        const st = useRefinementWatchStore.getState()
        if (st.status === 'watching') st.pauseWatch()
        else if (st.status === 'paused') st.resumeWatch()
        else useMolStore.getState().setUi({ panel: 'analysis', panelOpen: true })
      }}
      title={t({
        zh: hasRedline
          ? `精修退化红线告警：${latest?.delta.redlineBreaches.map(b => b.label).join('；')}（点击打开评审面板查看退化残基队列）`
          : converged
            ? `精修已收敛（${convergeReason}）· Ready for Deposition`
            : isWatching
              ? '本地精修目录实时监听中（点击暂停）'
              : isError
                ? '精修目录监听出错（可在评审面板重启）'
                : '精修目录监听已暂停（点击恢复）',
        en: hasRedline
          ? `Refinement redline alert: ${latest?.delta.redlineBreaches.map(b => b.label).join('; ')} (click to inspect regressed queue)`
          : converged
            ? `Refinement Converged (${convergeReason}) · Ready for Deposition`
            : isWatching
              ? 'Live refinement folder watch active (click to pause)'
              : isError
                ? 'Refinement folder watch error (restart in Review panel)'
                : 'Refinement folder watch paused (click to resume)',
      })}
      className={cn(
        'status-val hidden shrink-0 cursor-pointer items-center gap-1.5 font-medium transition-opacity hover:opacity-80 md:flex',
        toneText,
      )}
    >
      <Dot tone={dotTone} pulse={hasRedline || isWatching} />
      <span className="max-w-[260px] truncate">
        {t({ zh: '精修', en: 'Watch' })}: {latest ? latest.fileName : (dirName ?? 'folder')}{deltaTag}
      </span>
    </button>
  )
}

function PerfBadges() {
  const { t } = useI18n()
  const showFps = useMolStore(s => s.settings.showFps)
  const perf = usePerfStore(s => s)
  const impostorMode = useImpostorStore(s => s.mode)
  const impostorActive = useImpostorStore(s => s.active)
  const impostorAtoms = useImpostorStore(s => s.activeAtoms)
  const impostorBonds = useImpostorStore(s => s.activeBonds)
  const sphereEst = impostorActive && impostorAtoms > 0 ? estimateImpostorTriangleSavings(impostorAtoms) : null
  const cylEst = impostorActive && impostorBonds > 0 ? estimateCylinderImpostorTriangleSavings(impostorBonds) : null
  const fmtK = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n)
  const impostorLabel = impostorActive
    ? impostorAtoms > 0 && impostorBonds > 0
      ? ` ${fmtK(impostorAtoms)}/${fmtK(impostorBonds)}`
      : impostorAtoms > 0
        ? ` ${fmtK(impostorAtoms)}`
        : impostorBonds > 0
          ? ` ${fmtK(impostorBonds)}b`
          : ' ON'
    : ' ON'
  return (
    <>
      <RepWorkerBadge />
      <RefinementWatchBadge />
      {/* 自动性能模式降级徽章（琥珀警示：后处理已临时关闭、像素比 ×0.6） */}
      {perf.degraded && (
        <span
          className="status-val hidden shrink-0 items-center gap-1.5 font-semibold text-amber-400 md:flex"
          title={t({ zh: '自动性能模式：帧率持续偏低，后处理已临时关闭、分辨率已降低；帧率恢复或 perf off 时自动还原（perf status 查看）', en: 'Auto performance mode: sustained low FPS — post-processing temporarily disabled and resolution reduced; restores automatically when FPS recovers or perf off (see perf status)' })}
        >
          <Cpu className="h-3 w-3" /> {t({ zh: '性能', en: 'Perf' })}
        </span>
      )}

      {/* v6.3-A：交互期动态 LOD 徽章（拖拽/滚轮时临时旁路后处理与高像素比，松手 150ms 无损恢复） */}
      {perf.lodActive && (
        <span
          className="status-val hidden shrink-0 items-center gap-1 font-semibold text-sky-400 md:flex"
          title={t({ zh: '交互动态 LOD 已激活：拖拽期间临时旁路后处理并限幅像素比，松手 150ms 后自动恢复全画质（perf lod off 可关闭）', en: 'Interactive LOD active: post-processing bypassed & pixel ratio capped while dragging; restores 150ms after release (perf lod off to disable)' })}
        >
          LOD
        </span>
      )}

      {/* v7.0-C / v7.2：WebGL2 Instanced Sphere & Cylinder Impostor 状态徽章 */}
      {(impostorActive || impostorMode === 'on') && (
        <span
          className={cn(
            'status-val hidden shrink-0 items-center gap-1 font-semibold md:flex',
            impostorActive ? 'text-cyan-400' : 'text-cyan-400/70',
          )}
          title={sphereEst || cylEst
            ? t({
                zh: `WebGL2 Impostor 已激活（模式 ${impostorMode.toUpperCase()}${sphereEst ? ` · ${impostorAtoms.toLocaleString()} 球体 −${sphereEst.reductionPct}%` : ''}${cylEst ? ` · ${impostorBonds.toLocaleString()} 键柱 −${cylEst.reductionPct}%` : ''} · perf impostor auto|on|off）`,
                en: `WebGL2 Impostor active (${impostorMode.toUpperCase()}${sphereEst ? ` · ${impostorAtoms.toLocaleString()} spheres −${sphereEst.reductionPct}%` : ''}${cylEst ? ` · ${impostorBonds.toLocaleString()} bonds −${cylEst.reductionPct}%` : ''} · perf impostor auto|on|off)`,
              })
            : t({
                zh: 'WebGL2 Sphere/Cylinder Impostor 已强制开启（切换至 spacefill / sticks / ballstick 表示后自动生效 · perf impostor auto|off）',
                en: 'WebGL2 Sphere/Cylinder Impostor armed ON (applies automatically to spacefill / sticks / ballstick · perf impostor auto|off)',
              })}
        >
          <Dot tone={impostorActive ? 'bg-cyan-400' : 'bg-cyan-400/50'} />
          Impostor{impostorLabel}
        </span>
      )}

      {/* 性能指示器（FPS 分级配色：≥55 绿 / ≥30 琥珀 / <30 红 —— 真实仪表语义，保留分级色） */}
      {showFps && perf.fps > 0 && (
        <span
          className={cn(
            'status-val hidden shrink-0 items-center gap-1.5 font-semibold md:flex',
            perf.fps >= 55 ? 'text-emerald-400'
              : perf.fps >= 30 ? 'text-amber-400'
                : 'text-red-400',
          )}
          title={t({ zh: `帧耗时 ${perf.frameMs.toFixed(1)}ms · 几何体 ${perf.geometries} · 纹理 ${perf.textures} · 原子 ${perf.totalAtoms.toLocaleString()} · 负载 ${perf.pressure}（fps on|off 切换）`, en: `Frame time ${perf.frameMs.toFixed(1)}ms · ${perf.geometries} geometries · ${perf.textures} textures · ${perf.totalAtoms.toLocaleString()} atoms · load ${perf.pressure} (toggle with fps on|off)` })}
        >
          <Gauge className="h-3 w-3" />
          {perf.fps < 10 ? perf.fps.toFixed(1) : perf.fps.toFixed(0)} fps
          <span className="font-normal opacity-60">{perf.drawCalls.toFixed(0)} calls</span>
          <span className="hidden font-normal opacity-60 lg:inline">
            {perf.triangles >= 1e6 ? `${(perf.triangles / 1e6).toFixed(1)}M` : `${(perf.triangles / 1e3).toFixed(0)}k`} tri
          </span>
        </span>
      )}
    </>
  )
}

export function StatusBar() {
  const { t, locale } = useI18n()
  const hoverText = useHoverStore(s => s.text)
  const structures = useMolStore(s => s.structures)
  const activeId = useMolStore(s => s.activeId)
  const selection = useMolStore(s => s.selection)
  const measureMode = useMolStore(s => s.measureMode)
  const measurePicks = useMolStore(s => s.measurePicks)
  const settings = useMolStore(s => s.settings)
  const mapInfo = useMapStore(s => s.info)
  const mapComputing = useMapStore(s => s.computing)
  // 性能指示（引擎仅在开启时上报 → 关闭时无重渲染；开启时 500ms 一次受控刷新）
  const showFps = useMolStore(s => s.settings.showFps)
  const outlineOn = useMolStore(s => s.settings.outline)

  const st = structures.find(x => x.id === activeId)
  const symCount = structures.reduce((acc, x) => acc + (x.symmetry?.count ?? 0), 0)
  const need = measureMode === 'distance' ? 2 : measureMode === 'angle' ? 3 : measureMode === 'dihedral' ? 4 : 0
  // 密度图徽章文案（差图正负独立 σ 时着色 +x/−y）
  const mapLabel = (() => {
    if (!mapInfo) return null
    const trunc = mapInfo.truncated ? '+' : ''
    if (!mapInfo.difference) return <>{t({ zh: '密度', en: 'Map' })} {mapInfo.iso.toFixed(1)}σ{trunc}</>
    if (Math.abs(mapInfo.iso - mapInfo.isoNeg) < 1e-6) return <>{t({ zh: '差图', en: 'Diff' })} {mapInfo.iso.toFixed(1)}σ{trunc}</>
    return <>{t({ zh: '差图', en: 'Diff' })} <span className="text-emerald-400">+{mapInfo.iso.toFixed(1)}</span>/<span className="text-red-400">−{mapInfo.isoNeg.toFixed(1)}</span>σ{trunc}</>
  })()

  return (
    <footer className="instrument-bar flex h-8 shrink-0 items-center gap-2.5 pl-14 pr-3 sm:pl-16">
      {/* 结构读数（主分区：名称等宽加粗 + 统计） */}
      {st ? (
        <Readout label={t({ zh: '结构', en: 'structure' })}>
          <span className="status-val font-bold tracking-tight" style={{ color: 'var(--status-hot)' }}>{st.name}</span>
          <span className="status-val opacity-80" style={{ color: 'var(--status-dim)' }}>
            {st.summary.atoms.toLocaleString(locale)} {t({ zh: '原子', en: 'atoms' })} · {st.summary.residues.toLocaleString(locale)} {t({ zh: '残基', en: 'res' })} · {st.summary.chains} {t({ zh: '链', en: 'ch' })}
          </span>
        </Readout>
      ) : (
        <Readout label={t({ zh: '状态', en: 'status' })}>
          <span className="status-val" style={{ color: 'var(--status-dim)' }}>{t({ zh: 'READY — 等待加载结构', en: 'READY — awaiting structure' })}</span>
        </Readout>
      )}

      <span className="status-sep" />

      {/* 悬停读数（坐标仪：等宽） */}
      <span className="status-val hidden min-w-0 flex-1 truncate lg:block" style={{ color: 'var(--status-dim)' }}>
        {hoverText ?? '\u00A0'}
      </span>
      <span className="flex-1 lg:hidden" />

      {/* 选择读数（核心状态：高亮 + 语义点） */}
      {selection.indices.length > 0 && (
        <Readout label={t({ zh: '选择', en: 'selection' })}>
          <Dot tone="bg-primary" />
          <span className="status-val font-semibold" style={{ color: 'var(--status-hot)' }}>
            {selection.indices.length.toLocaleString(locale)} {t({ zh: '已选', en: 'selected' })}
          </span>
        </Readout>
      )}

      {/* 显示过滤提示 */}
      {(settings.hideHydrogens || settings.hideWater) && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 sm:flex" style={{ color: 'var(--status-dim)' }}>
          <Layers className="h-3 w-3" />
          {settings.hideHydrogens && 'H'}
          {settings.hideHydrogens && settings.hideWater && '+'}
          {settings.hideWater && 'H₂O'} {t({ zh: '已隐藏', en: 'hidden' })}
        </span>
      )}

      {/* 环境光遮蔽 */}
      {settings.ssao && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 md:flex" title={t({ zh: `环境光遮蔽半径 ${settings.ssaoRadius.toFixed(0)}Å`, en: `Ambient occlusion radius ${settings.ssaoRadius.toFixed(0)}Å` })} style={{ color: 'var(--status-dim)' }}>
          <Dot tone="bg-amber-400" />
          AO {settings.ssaoRadius.toFixed(0)}Å
        </span>
      )}

      {/* 氢键网络（窄订阅子组件：store 任一字段变化只重渲本徽章） */}
      <HBondBadge />

      {/* 接触界面分析（窄订阅子组件） */}
      <ContactBadge activeId={activeId} />

      {/* 跨结构接触（窄订阅子组件） */}
      <CrossContactBadge />

      {/* SASA 分析结果（窄订阅子组件） */}
      <SasaBadge activeId={activeId} />

      {/* 红蓝立体 */}
      {settings.stereo && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 sm:flex" style={{ color: 'var(--status-dim)' }}>
          <Dot tone="bg-rose-400" />
          {t({ zh: '立体', en: 'Stereo' })}
        </span>
      )}

      {/* 对称伴侣 */}
      {symCount > 0 && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 sm:flex" style={{ color: 'var(--status-dim)' }}>
          <Dot tone="bg-violet-400" />
          {t({ zh: `${symCount} 对称伴侣`, en: `${symCount} symmetry mates` })}
        </span>
      )}

      {/* 电子密度图 */}
      {(mapInfo || mapComputing) && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 sm:flex" style={{ color: 'var(--status-dim)' }}>
          {mapComputing
            ? <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
            : <Dot tone="bg-sky-400" />}
          {mapComputing ? t({ zh: '密度图计算中…', en: 'Computing map…' }) : mapLabel}
        </span>
      )}

      {/* NMR ensemble（窄订阅子组件：播放中按帧重渲的帧号读数） */}
      <EnsembleBadge />

      {/* 轮廓线开启提示（与 FPS 指示互斥位置：均在测量模式前） */}
      {outlineOn && !showFps && (
        <span className="status-val hidden shrink-0 items-center gap-1.5 md:flex" title={t({ zh: '轮廓描边开启（outline on/off）', en: 'Outline shading on (outline on/off)' })} style={{ color: 'var(--status-dim)' }}>
          <Dot tone="bg-fuchsia-400" />
          {t({ zh: '描边', en: 'Outline' })}
        </span>
      )}

      {/* 性能读数（降级徽章 + FPS 仪表：整订收敛在本小组件内） */}
      <PerfBadges />

      {/* 测量模式（进行中操作：保留琥珀提示 + Esc 退出） */}
      {measureMode !== 'off' && (
        <span className="status-val flex shrink-0 items-center gap-1.5 font-semibold text-amber-400">
          {measureMode === 'distance' && <Ruler className="h-3 w-3" />}
          {measureMode === 'angle' && <Triangle className="h-3 w-3" />}
          {measureMode === 'dihedral' && <Rotate3d className="h-3 w-3" />}
          {measureMode === 'distance' ? t({ zh: '测距', en: 'Distance' }) : measureMode === 'angle' ? t({ zh: '测角', en: 'Angle' }) : t({ zh: '二面角', en: 'Dihedral' })}
          {measurePicks ? ` ${measurePicks.atoms.length}/${need}` : ` 0/${need}`}
          <span className="font-normal opacity-60">{t({ zh: 'Esc 退出', en: 'Esc to exit' })}</span>
        </span>
      )}

      {/* 语言切换（国际化）：尾部常驻入口 */}
      <LanguageToggle variant="status" />
    </footer>
  )
}

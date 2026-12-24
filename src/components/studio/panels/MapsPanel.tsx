'use client'

// 密度图面板：电子密度 2Fo−Fc / Fo−Fc 差图合成（结构因子→FFT，Web Worker）+ CCP4/MRC 文件 + isomesh/isosurface 控制
// 差图正/负峰 σ 独立滑块（对标 PyMOL 双 isolevel 对象工作流）
import { useEffect, useRef, useState } from 'react'
import { Activity, BarChart3, Box, Crosshair, Download, Grid3x3, Layers, LayoutGrid, Loader2, Palette, RotateCcw, Scissors, Target, Trash2, Upload, Zap, Eye, EyeOff, Plus, Minus } from 'lucide-react'
import { toast } from 'sonner'
import { useMapStore } from '@/lib/molecular/map-store'
import { useClashStore } from '@/lib/molecular/clash-store'
import { runFitInMap, useFitInMapStore, runLocalRealSpaceFit, revertLocalRealSpaceFit, useLocalFitStore } from '@/lib/molecular/fit-in-map'
import { MapOrthoSliceSection } from './MapOrthoSliceSection'
import { QScoreSection } from './QScoreSection'
import { useMapDiffStore } from '@/lib/molecular/map-diff'
import { useMapFilterStore, type MapFilterMode } from '@/lib/molecular/map-filter'
import { useLocResStore, locResCssGradient, type LocResPalette } from '@/lib/molecular/locres'
import { fetchAndComputeMap, fetchAndLoadEmdbMap, removeMap, setMapLook, loadMapBuffer, loadAndComputeMapDiff, restoreBaseMapFromDiff, loadLocalResolutionMap, updateLocalResolutionStyle, clearLocalResolutionMap, getActiveLocResMapData, setMapZoneFromIndices, clearMapZone, setMapColorZoneFromStructure, clearMapColorZone, evaluateMapModelFit, applyMapFitColoring, setMapFitColorMetric, clearMapFit, exportMapFitCsv } from '@/lib/molecular/map-load'
import { buildCompositeFigureSvg } from '@/lib/molecular/figure-composer'
import { downloadSvg } from '@/lib/molecular/svg-export'
import { mapFitCssColor } from '@/lib/molecular/colors'
import type { MapKind } from '@/lib/molecular/sffourier'
import { useMolStore, dataRegistry, engineRef } from '@/lib/molecular/store'
import { useI18n, tt, type DualText } from '@/i18n'
import { SectionTitle, PanelHint } from '../LeftPanel'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

const MODES: { key: 'mesh' | 'surface' | 'both'; label: DualText; icon: typeof Grid3x3 }[] = [
  { key: 'mesh', label: { zh: '网格', en: 'Mesh' }, icon: Grid3x3 },
  { key: 'surface', label: { zh: '面', en: 'Surface' }, icon: Box },
  { key: 'both', label: { zh: '叠加', en: 'Both' }, icon: Layers },
]

const KINDS: { key: MapKind; label: string; hint: DualText }[] = [
  { key: '2fofc', label: '2Fo−Fc', hint: { zh: '常规电子密度（骨架走向）', en: 'Conventional electron density (backbone trace)' } },
  { key: 'fofc', label: 'Fo−Fc', hint: { zh: '差图（模型缺失/错位诊断）', en: 'Difference map (diagnoses missing/misplaced model)' } },
]

/** σ 滑块节流 hook：等值面重建需重跑 marching cubes（裁剪网格 ~0.5-2s），
 *  拖动中至多每 250ms 重建一次，尾部值延时补发；drag 本地值让拇指即时跟手
 *  （setMapLook 同步更新镜像 store → 触发后立即清 drag 回落到镜像值，无需 effect 对账）
 *  —— 面板与视口图例卡（MapLegend）共用 */
export function useIsoThrottle(key: 'iso' | 'isoNeg' | 'outerIso') {
  const last = useRef(0)
  const timer = useRef<number | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const fire = (v: number) => {
    last.current = performance.now()
    setMapLook(key === 'iso' ? { iso: v } : key === 'isoNeg' ? { isoNeg: v } : { outerIso: v })
    setDrag(null)
  }
  const onDrag = (v: number) => {
    setDrag(v)
    const now = performance.now()
    if (now - last.current > 250) {
      fire(v)
    } else {
      if (timer.current) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => fire(v), 250)
    }
  }
  // 卸载时清理尾部定时器
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current) }, [])
  return { drag, onDrag }
}

export function MapsPanel() {
  const { t, locale } = useI18n()
  const info = useMapStore(s => s.info)
  const computing = useMapStore(s => s.computing)
  const computeMsg = useMapStore(s => s.computeMsg)
  const fitReport = useMapStore(s => s.fitReport)
  const fitInMapResult = useFitInMapStore(s => s.lastResult)
  const localFitResult = useLocalFitStore(s => s.lastResult)
  const localFitSnapshot = useLocalFitStore(s => s.snapshot)
  const activeDiff = useMapDiffStore(s => s.activeDiff)
  const diffNormMode = useMapDiffStore(s => s.normMode)
  const setDiffNormMode = useMapDiffStore(s => s.setNormMode)
  const diffFileRef = useRef<HTMLInputElement>(null)
  const locRes = useLocResStore()
  const locResInputRef = useRef<HTMLInputElement>(null)
  const structures = useMolStore(s => s.structures)
  const activeId = useMolStore(s => s.activeId)
  const selection = useMolStore(s => s.selection)
  const [idInput, setIdInput] = useState('')
  const [kind, setKind] = useState<MapKind>('2fofc')
  const [zoneRadius, setZoneRadius] = useState(3.5)
  const [czRadius, setCzRadius] = useState(4.0)
  const [rsccCutoff, setRsccCutoff] = useState(0.6)
  const [filterLowRsccOnly, setFilterLowRsccOnly] = useState(false)
  const [dsMode, setDsMode] = useState<'auto' | '1' | '2' | '4'>('auto')
  const fileRef = useRef<HTMLInputElement>(null)
  const posIso = useIsoThrottle('iso')
  const negIso = useIsoThrottle('isoNeg')
  const outerIso = useIsoThrottle('outerIso')

  const activeEntry = structures.find(x => x.id === activeId)
  const activePdbId = activeEntry?.meta.pdbId
  const activeHasCrystal = activeId ? !!dataRegistry.get(activeId)?.crystal : false
  const activeFit = fitReport && fitReport.structureId === activeId ? fitReport : null
  const isEmdbInput = /^EMD[-_:]?\d{4,6}$/i.test(idInput.trim())
  const fittedLoaded = Boolean(
    info?.emdbPdb && structures.some(s => (s.meta.pdbId ?? '').toUpperCase() === info.emdbPdb?.toUpperCase()),
  )

  const dsOpts = dsMode === 'auto'
    ? { maxDim: 128 }
    : dsMode === '1'
      ? { maxDim: 0, stride: 1, downsample: 1 }
      : { stride: Number(dsMode), downsample: Number(dsMode) }

  const doFetchEmdb = (target: string, withModel: boolean) => {
    const base = dsMode === 'auto' ? { maxDim: 128 } : dsMode === '1' ? { maxDim: 0 } : { stride: Number(dsMode) }
    void fetchAndLoadEmdbMap(target, { ...base, withModel })
  }

  const doFetch = (id: string, k: MapKind) => {
    const target = (id || activePdbId || '').trim()
    if (!target) return
    if (/^EMD[-_:]?\d{4,6}$/i.test(target)) {
      doFetchEmdb(target, false)
      return
    }
    void fetchAndComputeMap(target, k)
  }

  const onFile = (file: File) => {
    void file.arrayBuffer().then(buf => {
      loadMapBuffer(buf, file.name.replace(/\.[^.]+$/, ''), dsMode === 'auto' ? { maxDim: 128 } : { downsample: dsOpts.downsample })
    })
  }

  return (
    <div className="pb-4">
      <SectionTitle>{t({ zh: '电子密度图', en: 'Electron density map' })}</SectionTitle>
      <div className="space-y-2.5 px-3">
        {/* 图类型选择 */}
        <div className="flex h-8 items-center rounded-md border border-border bg-background p-0.5">
          {KINDS.map(k => (
            <button
              key={k.key}
              onClick={() => {
                // 已激活类型重跑 no-op（避免同类型重复触发合成）
                if (kind === k.key) return
                setKind(k.key)
                // 已有图时切换类型 → 直接用当前/输入 ID 重算
                if (idInput || activePdbId) doFetch(idInput || activePdbId || '', k.key)
              }}
              title={t(k.hint)}
              className={cn(
                'flex h-7 flex-1 items-center justify-center gap-1 rounded font-mono text-[11px] font-semibold transition',
                kind === k.key
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {k.key === 'fofc' && <Plus className="h-3 w-3" />}
              {k.key === 'fofc' && <Minus className="h-3 w-3 -ml-2" />}
              <span>{k.label}</span>
            </button>
          ))}
        </div>

        <div className="flex gap-1.5">
          <input
            value={idInput}
            onChange={e => setIdInput(e.target.value.toUpperCase())}
            onKeyDown={e => {
              // IME 组合中（中文输入法候选确认的 Enter）不触发合成
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') doFetch(idInput, kind)
            }}
            placeholder={t({ zh: 'PDB 或 EMDB（如 3EKJ / EMD-8194）', en: 'PDB or EMDB (e.g. 3EKJ / EMD-8194)' })}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 font-mono text-xs uppercase tracking-wider outline-none transition focus:border-ring focus:ring-2 focus:ring-ring/25"
            aria-label={t({ zh: 'PDB 或 EMDB 编号', en: 'PDB or EMDB ID' })}
          />
          <button
            onClick={() => doFetch(idInput, kind)}
            disabled={computing || (!idInput && !activePdbId)}
            className="mol-btn-primary flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-40"
          >
            {computing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">{/^EMD[-_:]?\d{4,6}$/i.test(idInput.trim()) ? t({ zh: '拉取', en: 'Fetch' }) : t({ zh: '合成', en: 'Compute' })}</span>
          </button>
        </div>
        {isEmdbInput && (
          <button
            onClick={() => doFetchEmdb(idInput.trim(), true)}
            disabled={computing}
            className="w-full rounded-md border border-dashed border-primary/50 bg-primary/5 px-2 py-1.5 text-left text-[11px] text-primary transition hover:bg-primary/10 disabled:opacity-50"
          >
            <Layers className="mr-1.5 inline h-3.5 w-3.5" />
            {t({ zh: `拉取 ${idInput.trim().toUpperCase()} 并同步叠加关联拟合 PDB 模型`, en: `Fetch ${idInput.trim().toUpperCase()} + overlay fitted PDB model` })}
          </button>
        )}
        {activePdbId && !idInput && (
          <button
            onClick={() => doFetch(activePdbId, kind)}
            disabled={computing}
            className="w-full rounded-md border border-dashed border-border bg-muted/50 px-2 py-1.5 text-left text-[11px] text-muted-foreground transition hover:border-primary/50 hover:text-foreground disabled:opacity-50"
          >
            {t({ zh: '用当前结构 ', en: 'Compute ' })}<span className="font-mono font-semibold text-foreground">{activePdbId}</span>{t({ zh: ` 的结构因子合成 ${kind === 'fofc' ? 'Fo−Fc 差图' : '2Fo−Fc 图'}`, en: ` from its structure factors — ${kind === 'fofc' ? 'Fo−Fc difference map' : '2Fo−Fc map'}` })}
          </button>
        )}
        {/* 大体积 MRC / EMDB 体素下采样设置 */}
        <div className="flex items-center justify-between gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-[10px]">
          <span className="shrink-0 text-muted-foreground">{t({ zh: 'MRC/EMDB 采样', en: 'MRC/EMDB binning' })}</span>
          <div className="flex items-center gap-0.5">
            {([
              { key: 'auto', label: t({ zh: '自动≤128³', en: 'Auto≤128³' }) },
              { key: '1', label: '1×' },
              { key: '2', label: '2×' },
              { key: '4', label: '4×' },
            ] as const).map(opt => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setDsMode(opt.key)}
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono transition',
                  dsMode === opt.key
                    ? 'bg-primary text-primary-foreground font-semibold'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <button
          onClick={() => fileRef.current?.click()}
          className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <Upload className="mr-1.5 inline h-3.5 w-3.5" />
          {t({ zh: '导入 CCP4 / MRC 地图文件…', en: 'Import CCP4 / MRC map file…' })}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".ccp4,.map,.mrc,.dsn6,.omap"
          className="hidden"
          onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = '' }}
        />
        {computing && (
          <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-600 dark:text-amber-400">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span className="truncate">{computeMsg || t({ zh: '计算中…', en: 'Computing…' })}</span>
          </div>
        )}
        {!info && !computing && (
          <PanelHint>
            {t({ zh: '从 RCSB 沉积的结构因子（SF mmCIF）实时计算电子密度：原子模型提供相位，观测振幅提供强度，3D FFT 合成后以等值面/网格叠加在结构上（对标 PyMOL isomesh / ChimeraX volume）。', en: 'Computes electron density live from RCSB-deposited structure factors (SF mmCIF): the atomic model supplies phases, observed amplitudes supply magnitudes; a 3D FFT synthesis is overlaid on the structure as isosurface/mesh (à la PyMOL isomesh / ChimeraX volume).' })}
            <span className="mt-1 block">{t({ zh: '2Fo−Fc 看骨架走向；', en: '2Fo−Fc shows the backbone trace; ' })}<span className="font-medium text-primary">{t({ zh: 'Fo−Fc 差图', en: 'Fo−Fc difference map' })}</span>{t({ zh: '诊断模型问题——绿峰=密度有而模型缺（该建而未建），红峰=模型有而密度无（放错位置）。计算在 Web Worker 中进行，页面不卡顿。', en: 'diagnoses model problems — green peaks = density without model (should be built), red peaks = model without density (misplaced). Computation runs in a Web Worker; the page stays responsive.' })}</span>
            {t({ zh: '需要结构有沉积结构因子（3EKJ / 1AKI / 5NIT 等均可）。', en: 'The structure needs deposited structure factors (3EKJ / 1AKI / 5NIT all work).' })}
          </PanelHint>
        )}
      </div>

      {info && (
        <>
          <SectionTitle right={
            <div className="flex items-center gap-1">
              <button
                onClick={() => setMapLook({ visible: !info.visible })}
                className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
                title={info.visible ? t({ zh: '隐藏密度图', en: 'Hide map' }) : t({ zh: '显示密度图', en: 'Show map' })}
                aria-label={info.visible ? t({ zh: '隐藏密度图', en: 'Hide map' }) : t({ zh: '显示密度图', en: 'Show map' })}
              >
                {info.visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </button>
              <button
                onClick={() => removeMap()}
                className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive"
                title={t({ zh: '移除密度图', en: 'Remove map' })}
                aria-label={t({ zh: '移除密度图', en: 'Remove map' })}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          }>
            {info.name}
          </SectionTitle>
          <div className="space-y-3 px-3">
            {/* 差图图例（正负独立 σ 时显示 +x/−y） */}
            {info.difference && (
              <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[10px]">
                <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full" style={{ background: info.color }} />{t({ zh: '正峰 · 模型缺失', en: 'Positive · model missing' })}</span>
                <span className="flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full" style={{ background: info.negColor }} />{t({ zh: '负峰 · 模型多余', en: 'Negative · model surplus' })}</span>
                <span className="ml-auto font-mono tabular-nums text-muted-foreground">
                  {Math.abs(info.iso - info.isoNeg) < 1e-6
                    ? `±${info.iso.toFixed(1)}σ`
                    : `+${info.iso.toFixed(1)}/−${info.isoNeg.toFixed(1)}σ`}
                </span>
              </div>
            )}

            {/* 信息卡 */}
            <div className="grid grid-cols-2 gap-1 rounded-md border border-border bg-muted/40 p-2 text-[10px] tabular-nums leading-relaxed">
              <div className="text-muted-foreground">{t({ zh: '来源', en: 'Source' })}</div>
              <div className="text-right font-medium">
                {info.source === 'sf'
                  ? (info.difference ? t({ zh: '结构因子 Fo−Fc', en: 'Structure factors Fo−Fc' }) : t({ zh: '结构因子 2Fo−Fc', en: 'Structure factors 2Fo−Fc' }))
                  : info.source === 'emdb'
                    ? `EMDB Cryo-EM${info.emdbResolution ? ` (${info.emdbResolution.toFixed(2)} Å)` : ''}`
                    : t({ zh: 'CCP4 / MRC 文件', en: 'CCP4 / MRC file' })}
              </div>
              {info.source === 'emdb' && info.emdbPdb && (
                <>
                  <div className="text-muted-foreground">{t({ zh: '拟合模型', en: 'Fitted PDB' })}</div>
                  <div className="flex items-center justify-end gap-1.5">
                    <span className="font-mono font-semibold text-foreground">{info.emdbPdb}</span>
                    {fittedLoaded ? (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-600 dark:text-emerald-400">
                        {t({ zh: '已叠加', en: 'Loaded' })}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void import('@/lib/molecular/loader').then(m => m.fetchPdbId(info.emdbPdb!))}
                        className="rounded bg-primary/15 px-1.5 py-0.5 text-[9px] font-medium text-primary transition hover:bg-primary/25"
                      >
                        {t({ zh: '一键叠加', en: 'Overlay' })}
                      </button>
                    )}
                  </div>
                </>
              )}
              <div className="text-muted-foreground">{t({ zh: '网格', en: 'Grid' })}</div>
              <div className="text-right font-mono">
                {info.dims.map(d => d.toLocaleString(locale)).join('×')}
                {info.downsample && info.downsample > 1 ? ` (${info.downsample}×)` : ''}
              </div>
              {info.downsample && info.downsample > 1 && info.origDims && (
                <>
                  <div className="text-muted-foreground">{t({ zh: '原始网格', en: 'Original grid' })}</div>
                  <div className="text-right font-mono text-muted-foreground">{info.origDims.map(d => d.toLocaleString(locale)).join('×')}</div>
                </>
              )}
              <div className="text-muted-foreground">{t({ zh: '体素', en: 'Voxel' })}</div>
              <div className="text-right font-mono">{info.voxel.map(v => v.toFixed(2)).join('×')} Å</div>
              <div className="text-muted-foreground">{t({ zh: '三角形', en: 'Triangles' })}</div>
              <div className="text-right font-mono">{info.triangles.toLocaleString(locale)}{info.truncated ? '+' : ''}</div>
              <div className="text-muted-foreground">rms</div>
              <div className="text-right font-mono">{info.rms.toFixed(4)}</div>
              <div className="text-muted-foreground">{t({ zh: '计算耗时', en: 'Compute time' })}</div>
              <div className="text-right font-mono">{info.ms.toFixed(0)} ms</div>
            </div>

            {/* σ 级别（差图：正/负峰独立双滑块；常规：单滑块） */}
            {info.difference ? (
              <div className="space-y-2.5">
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px]">
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span className="h-2 w-2 rounded-full" style={{ background: info.color }} />
                      {t({ zh: '正峰 σ（模型缺失）', en: 'Positive σ (model missing)' })}
                    </span>
                    <span className="font-mono font-semibold tabular-nums" style={{ color: info.color }}>+{(posIso.drag ?? info.iso).toFixed(2)}</span>
                  </div>
                  <Slider
                    value={[posIso.drag ?? info.iso]}
                    min={1} max={8} step={0.05}
                    onValueChange={v => posIso.onDrag(v[0])}
                    aria-label={t({ zh: '正峰 σ 级别', en: 'Positive σ level' })}
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px]">
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span className="h-2 w-2 rounded-full" style={{ background: info.negColor }} />
                      {t({ zh: '负峰 σ（模型多余）', en: 'Negative σ (model surplus)' })}
                    </span>
                    <span className="font-mono font-semibold tabular-nums" style={{ color: info.negColor }}>−{(negIso.drag ?? info.isoNeg).toFixed(2)}</span>
                  </div>
                  <Slider
                    value={[negIso.drag ?? info.isoNeg]}
                    min={1} max={8} step={0.05}
                    onValueChange={v => negIso.onDrag(v[0])}
                    aria-label={t({ zh: '负峰 σ 级别', en: 'Negative σ level' })}
                  />
                </div>
                <div className="flex items-center gap-1">
                  {[2.5, 3.0, 4.0, 5.0].map(lvl => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setMapLook({ iso: lvl, isoNeg: lvl })}
                      className={cn(
                        'flex-1 rounded border py-0.5 font-mono text-[10px] transition',
                        Math.abs(info.iso - lvl) < 0.06 && Math.abs(info.isoNeg - lvl) < 0.06
                          ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                          : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                      )}
                    >
                      ±{lvl.toFixed(1)}σ
                    </button>
                  ))}
                </div>
                <p className="text-[9px] leading-relaxed text-muted-foreground/60">
                  {t({ zh: '拖动已节流（250ms 重建）；正负峰可分开调级（命令 ', en: 'Dragging is throttled (250 ms rebuilds); positive/negative levels adjust independently (command ' })}<code className="rounded bg-muted px-1">map isolevel pos 3 / neg 2.5</code>{t({ zh: '）。', en: ').' })}
                </p>
              </div>
            ) : (
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">
                    {info.dualContour
                      ? t({ zh: '核心高阈值（σ · 实心）', en: 'Core high level (σ · solid)' })
                      : t({ zh: '等值面级别（σ）', en: 'Isosurface level (σ)' })}
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-foreground">{(posIso.drag ?? info.iso).toFixed(2)} σ</span>
                </div>
                <Slider
                  value={[posIso.drag ?? info.iso]}
                  min={0.3} max={5} step={0.05}
                  aria-label={t({ zh: '等值面 σ 级别', en: 'Isosurface σ level' })}
                  onValueChange={v => posIso.onDrag(v[0])}
                />
                <div className="mt-1.5 flex items-center gap-1">
                  {[1.0, 1.5, 2.0, 3.0].map(lvl => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setMapLook({ iso: lvl })}
                      className={cn(
                        'flex-1 rounded border py-0.5 font-mono text-[10px] transition',
                        Math.abs(info.iso - lvl) < 0.06
                          ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                          : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                      )}
                    >
                      {lvl.toFixed(1)}σ
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[9px] text-muted-foreground/60">{t({ zh: '拖动已节流（250ms 重建一次等值面）', en: 'Dragging is throttled (one isosurface rebuild per 250 ms)' })}</p>
              </div>
            )}

            {/* 显示模式 */}
            <div className="flex h-8 items-center rounded-md border border-border bg-background p-0.5">
              {MODES.map(m => (
                <button
                  key={m.key}
                  onClick={() => setMapLook({ mode: m.key })}
                  className={cn(
                    'flex h-7 flex-1 items-center justify-center gap-1 rounded text-xs transition',
                    info.mode === m.key
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                  )}
                >
                  <m.icon className="h-3.5 w-3.5" />
                  {t(m.label)}
                </button>
              ))}
            </div>

            {/* 颜色 + 不透明度 */}
            <div className="flex items-center gap-2.5">
              <input
                type="color"
                value={info.color}
                onChange={e => setMapLook({ color: e.target.value })}
                className="h-7 w-10 shrink-0 cursor-pointer rounded-md border border-border bg-background p-0.5"
                title={info.difference ? t({ zh: '正峰颜色（绿）', en: 'Positive peak color (green)' }) : t({ zh: '密度图颜色', en: 'Map color' })}
                aria-label={info.difference ? t({ zh: '正峰颜色', en: 'Positive peak color' }) : t({ zh: '密度图颜色', en: 'Map color' })}
              />
              {info.difference && (
                <input
                  type="color"
                  value={info.negColor}
                  onChange={e => setMapLook({ negColor: e.target.value })}
                  className="h-7 w-10 shrink-0 cursor-pointer rounded-md border border-border bg-background p-0.5"
                  title={t({ zh: '负峰颜色（红）', en: 'Negative peak color (red)' })}
                  aria-label={t({ zh: '负峰颜色', en: 'Negative peak color' })}
                />
              )}
              <div className="flex-1">
                <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
                  <span>{t({ zh: '不透明度', en: 'Opacity' })}</span><span className="font-mono tabular-nums">{Math.round(info.opacity * 100)}%</span>
                </div>
                <Slider
                  value={[info.opacity]}
                  min={0.05} max={1} step={0.05}
                  aria-label={t({ zh: '不透明度', en: 'Opacity' })}
                  onValueChange={v => setMapLook({ opacity: v[0] })}
                />
              </div>
            </div>

            {/* Cryo-EM 双层多阈值嵌套包络（低阈值半透明外包络 + 高阈值实心核心） */}
            {!info.difference && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Layers className="h-3.5 w-3.5 text-primary" />
                    {t({ zh: '双层嵌套等值面（核心 + 外包络）', en: 'Dual nested contours (core + envelope)' })}
                  </span>
                  <Switch
                    checked={info.dualContour}
                    onCheckedChange={v => {
                      if (v) {
                        const autoOuter = Math.max(0.3, Math.round(Math.min(info.iso * 0.5, Math.max(0.3, info.iso - 0.8)) * 20) / 20)
                        setMapLook({
                          dualContour: true,
                          mode: 'surface',
                          opacity: 0.95,
                          outerIso: info.outerIso < info.iso ? info.outerIso : autoOuter,
                          outerOpacity: info.outerOpacity || 0.18,
                        })
                      } else {
                        setMapLook({ dualContour: false, opacity: 0.38 })
                      }
                    }}
                    aria-label={t({ zh: '双层嵌套等值面开关', en: 'Toggle dual nested contours' })}
                  />
                </div>
                {info.dualContour ? (
                  <div className="space-y-2">
                    <div>
                      <div className="mb-1 flex items-center justify-between text-[10px]">
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <span className="h-2 w-2 rounded-full border border-border" style={{ background: info.outerColor }} />
                          {t({ zh: '外包络低阈值（σ · 半透明）', en: 'Outer envelope level (σ · translucent)' })}
                        </span>
                        <span className="font-mono font-semibold tabular-nums text-foreground">{(outerIso.drag ?? info.outerIso).toFixed(2)} σ</span>
                      </div>
                      <Slider
                        value={[outerIso.drag ?? info.outerIso]}
                        min={0.2} max={4.0} step={0.05}
                        onValueChange={v => outerIso.onDrag(v[0])}
                        aria-label={t({ zh: '外包络低阈值 σ', en: 'Outer envelope σ level' })}
                      />
                      <div className="mt-1 flex items-center gap-1">
                        {[0.5, 0.8, 1.0, 1.5].map(lvl => (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => setMapLook({ outerIso: lvl })}
                            className={cn(
                              'flex-1 rounded border py-0.5 font-mono text-[10px] transition',
                              Math.abs(info.outerIso - lvl) < 0.06
                                ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                                : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                            )}
                          >
                            {lvl.toFixed(1)}σ
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <input
                        type="color"
                        value={info.outerColor}
                        onChange={e => setMapLook({ outerColor: e.target.value })}
                        className="h-7 w-10 shrink-0 cursor-pointer rounded-md border border-border bg-background p-0.5"
                        title={t({ zh: '外包络颜色', en: 'Outer envelope color' })}
                        aria-label={t({ zh: '外包络颜色', en: 'Outer envelope color' })}
                      />
                      <div className="flex-1">
                        <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
                          <span>{t({ zh: '外包络不透明度', en: 'Envelope opacity' })}</span>
                          <span className="font-mono tabular-nums">{Math.round(info.outerOpacity * 100)}%</span>
                        </div>
                        <Slider
                          value={[info.outerOpacity]}
                          min={0.05} max={0.65} step={0.01}
                          onValueChange={v => setMapLook({ outerOpacity: v[0] })}
                          aria-label={t({ zh: '外包络不透明度', en: 'Envelope opacity' })}
                        />
                      </div>
                    </div>
                    <p className="text-[9px] leading-relaxed text-muted-foreground/70">
                      {t({ zh: '核心高阈值实心渲染 + 低阈值半透明外包络（命令 ', en: 'Solid high-σ core + translucent low-σ outer shell (command ' })}
                      <code className="rounded bg-muted px-1">map dual 0.8 2.5</code>
                      {t({ zh: '）。', en: ').' })}
                    </p>
                  </div>
                ) : (
                  <p className="text-[9px] leading-relaxed text-muted-foreground/70">
                    {t({ zh: '开启后同时渲染高阈值实心核心（清晰二级结构）与低阈值半透明外包络（柔性区域/胶束轮廓）。', en: 'Render a solid high-threshold inner core together with a translucent low-threshold outer envelope.' })}
                  </p>
                )}
              </div>
            )}

            <div className="flex items-center justify-between rounded-md border border-border px-2.5 py-2">
              <span className="text-xs text-muted-foreground">{t({ zh: '可见（map show / hide）', en: 'Visible (map show / hide)' })}</span>
              {/* r98-f3：无文本 Switch 补可访问名称 */}
              <Switch
                checked={info.visible}
                onCheckedChange={v => setMapLook({ visible: v })}
                aria-label={t({ zh: '密度图可见', en: 'Map visible' })}
              />
            </div>

            {/* ChimeraX 风格按模型/链逐顶点着色（Color Zone） */}
            {!info.difference && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Palette className="h-3.5 w-3.5 text-primary" />
                    {t({ zh: '按模型着色（Color Zone）', en: 'Color zone (by model)' })}
                  </span>
                  <span className="font-mono text-[10px] font-semibold tabular-nums text-primary">
                    {(info.colorZone?.radius ?? czRadius).toFixed(1)} Å
                  </span>
                </div>

                {info.colorZone && (
                  <div className="flex items-center justify-between gap-1.5 rounded bg-primary/10 px-2 py-1 text-[10px] text-primary">
                    <span className="truncate font-medium">
                      {info.colorZone.label}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <input
                        type="color"
                        value={info.colorZone.baseColor}
                        onChange={e => setMapLook({ colorZoneBaseColor: e.target.value })}
                        className="h-4 w-5 cursor-pointer rounded border border-border bg-background p-0"
                        title={t({ zh: '未建模区域底色', en: 'Unmodeled region color' })}
                        aria-label={t({ zh: '未建模区域底色', en: 'Unmodeled region color' })}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          clearMapColorZone()
                          toast.success(tt({ zh: '已清除 Color Zone 分色，恢复纯色密度', en: 'Cleared Color Zone; restored uniform map color' }))
                        }}
                        className="rounded px-1.5 py-0.5 text-[9.5px] font-semibold underline hover:bg-primary/15"
                      >
                        {t({ zh: '清除', en: 'Clear' })}
                      </button>
                    </div>
                  </div>
                )}

                <div>
                  <Slider
                    value={[info.colorZone?.radius ?? czRadius]}
                    min={1.5}
                    max={12}
                    step={0.5}
                    aria-label={t({ zh: 'Color Zone 着色距离半径（Å）', en: 'Color Zone distance radius (Å)' })}
                    onValueChange={v => {
                      const r = v[0]
                      setCzRadius(r)
                      if (info.colorZone) setMapLook({ colorZoneRadius: r })
                    }}
                  />
                  <div className="mt-1.5 flex items-center gap-1">
                    {[3.0, 4.0, 5.0, 7.0].map(r => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => {
                          setCzRadius(r)
                          if (info.colorZone) setMapLook({ colorZoneRadius: r })
                        }}
                        className={cn(
                          'flex-1 rounded border py-0.5 font-mono text-[10px] transition',
                          Math.abs((info.colorZone?.radius ?? czRadius) - r) < 0.06
                            ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                            : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                        )}
                      >
                        {r.toFixed(1)}Å
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-1">
                  <button
                    type="button"
                    disabled={!activeId}
                    onClick={() => {
                      if (!activeId) return
                      const res = setMapColorZoneFromStructure(activeId, { mode: 'chain', radius: info.colorZone?.radius ?? czRadius })
                      if (!res.ok) toast.error(res.error)
                      else toast.success(tt({ zh: `密度图已${res.label}（${res.radius.toFixed(1)} Å）`, en: `Map colored: ${res.label} (${res.radius.toFixed(1)} Å)` }))
                    }}
                    className="rounded border border-border bg-background px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:bg-primary/5 disabled:opacity-40"
                  >
                    {t({ zh: '按链分色', en: 'By chain' })}
                  </button>
                  <button
                    type="button"
                    disabled={!activeId}
                    onClick={() => {
                      if (!activeId) return
                      const res = setMapColorZoneFromStructure(activeId, { mode: 'model', radius: info.colorZone?.radius ?? czRadius })
                      if (!res.ok) toast.error(res.error)
                      else toast.success(tt({ zh: `已同步模型颜色着色（${res.radius.toFixed(1)} Å）`, en: `Map colored to match model (${res.radius.toFixed(1)} Å)` }))
                    }}
                    className="rounded border border-border bg-background px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:bg-primary/5 disabled:opacity-40"
                  >
                    {t({ zh: '同步模型色', en: 'Match model' })}
                  </button>
                  <button
                    type="button"
                    disabled={!selection.structureId || !selection.indices.length}
                    onClick={() => {
                      if (!selection.structureId || !selection.indices.length) return
                      const res = setMapColorZoneFromStructure(selection.structureId, {
                        mode: 'custom',
                        indices: selection.indices,
                        color: '#f59e0b',
                        radius: info.colorZone?.radius ?? czRadius,
                        label: tt({ zh: '当前选区', en: 'Selection' }),
                      })
                      if (!res.ok) toast.error(res.error)
                      else toast.success(tt({ zh: `已高亮当前选区周围 ${res.radius.toFixed(1)} Å 密度`, en: `Highlighted density within ${res.radius.toFixed(1)} Å of selection` }))
                    }}
                    className="rounded border border-border bg-background px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:bg-primary/5 disabled:opacity-40"
                  >
                    {t({ zh: '选区高亮', en: 'Selection' })}
                  </button>
                </div>
                <p className="text-[9px] leading-relaxed text-muted-foreground/70">
                  {t({ zh: '按最近原子颜色给密度面逐顶点上色，未建模区保持浅灰（命令 ', en: 'Colors density vertices by nearest atom; unmodeled areas stay neutral (command ' })}
                  <code className="rounded bg-muted px-1">map colorzone chain 4</code>
                  {t({ zh: '）。', en: ').' })}
                </p>
              </div>
            )}

            {/* 选区局部裁剪（Cryo-EM / 晶体学 Zone Carve） */}
            <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                  <Scissors className="h-3.5 w-3.5 text-primary" />
                  {t({ zh: '局部密度裁剪（Zone Carve）', en: 'Density zone carve' })}
                </span>
                <span className="font-mono text-[10px] font-semibold tabular-nums text-primary">
                  {(info.zone?.radius ?? zoneRadius).toFixed(1)} Å
                </span>
              </div>

              {info.zone && (
                <div className="flex items-center justify-between gap-1.5 rounded bg-primary/10 px-2 py-1 text-[10px] text-primary">
                  <span className="truncate font-medium">
                    {t({ zh: `已裁剪：${info.zone.label}（${info.zone.atomCount} 原子）`, en: `Carved: ${info.zone.label} (${info.zone.atomCount} atoms)` })}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      clearMapZone()
                      toast.success(tt({ zh: '已清除局部裁剪，恢复全图密度', en: 'Cleared zone carve, restored full map' }))
                    }}
                    className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold underline hover:bg-primary/15"
                  >
                    {t({ zh: '恢复全图', en: 'Full map' })}
                  </button>
                </div>
              )}

              <div>
                <Slider
                  value={[info.zone?.radius ?? zoneRadius]}
                  min={1.5}
                  max={10}
                  step={0.5}
                  aria-label={t({ zh: '局部裁剪半径（Å）', en: 'Zone carve radius (Å)' })}
                  onValueChange={v => {
                    const r = v[0]
                    setZoneRadius(r)
                    if (info.zone) setMapLook({ zoneRadius: r })
                  }}
                />
                <div className="mt-1.5 flex items-center gap-1">
                  {[2.5, 3.5, 5.0, 7.0].map(r => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => {
                        setZoneRadius(r)
                        if (info.zone) setMapLook({ zoneRadius: r })
                      }}
                      className={cn(
                        'flex-1 rounded border py-0.5 font-mono text-[10px] transition',
                        Math.abs((info.zone?.radius ?? zoneRadius) - r) < 0.06
                          ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                          : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                      )}
                    >
                      {r.toFixed(1)}Å
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!selection.structureId || !selection.indices.length}
                  onClick={() => {
                    if (!selection.structureId || !selection.indices.length) return
                    const r = setMapZoneFromIndices(
                      selection.structureId,
                      selection.indices,
                      zoneRadius,
                      tt({ zh: '当前选区', en: 'Selection' }),
                    )
                    if (!r.ok) {
                      toast.error(r.error)
                    } else {
                      engineRef.current?.fitView([{ structureId: selection.structureId, indices: selection.indices }])
                      toast.success(tt({
                        zh: `已按当前选区周围 ${r.radius.toFixed(1)} Å 裁剪密度（${r.triangles.toLocaleString(locale)} 三角形）`,
                        en: `Carved map ${r.radius.toFixed(1)} Å around selection (${r.triangles.toLocaleString(locale)} triangles)`,
                      }))
                    }
                  }}
                  className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10.5px] font-medium text-primary transition hover:bg-primary/20 disabled:opacity-40"
                >
                  <Crosshair className="h-3 w-3" />
                  {selection.indices.length
                    ? t({ zh: `裁剪选区 (${selection.indices.length})`, en: `Carve sel (${selection.indices.length})` })
                    : t({ zh: '先选中残基/配体', en: 'Select atoms first' })}
                </button>
                <button
                  type="button"
                  disabled={!activeId}
                  onClick={() => {
                    if (!activeId) return
                    const d = dataRegistry.get(activeId)
                    if (!d) return
                    const lig = d.residues.find(res => !res.water && !res.polymer && res.hetero && (res.end - res.start) >= 4)
                    if (!lig) {
                      toast.info(tt({ zh: '当前结构未检出小分子配体，请先在 3D 或序列条选中目标残基', en: 'No ligand found in active structure; select target residues in 3D or SequenceBar' }))
                      return
                    }
                    const idxs: number[] = []
                    for (let i = lig.start; i < lig.end; i++) idxs.push(i)
                    const label = `${lig.resName}${lig.resSeq} (${lig.chainId})`
                    const r = setMapZoneFromIndices(activeId, idxs, zoneRadius, label)
                    if (!r.ok) {
                      toast.error(r.error)
                    } else {
                      engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                      toast.success(tt({
                        zh: `已裁剪配体 ${label} 周围 ${r.radius.toFixed(1)} Å 密度`,
                        en: `Carved map ${r.radius.toFixed(1)} Å around ligand ${label}`,
                      }))
                    }
                  }}
                  className="flex h-7 shrink-0 items-center justify-center rounded-md border border-border bg-background px-2 text-[10.5px] font-medium text-foreground transition hover:bg-accent disabled:opacity-40"
                  title={t({ zh: '自动定位第一个配体并裁剪其周围密度', en: 'Auto-carve density around first ligand' })}
                >
                  {t({ zh: '裁剪配体', en: 'Carve ligand' })}
                </button>
              </div>
            </div>

            {/* 双 MRC/CCP4 密度图局部差分（Map Diff: A − B，正绿/负红双等值面） */}
            <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                  <Layers className="h-3.5 w-3.5 text-primary" />
                  {t({ zh: '双图差分 (Map Diff)', en: 'Dual map diff (A − B)' })}
                </span>
                <div className="flex items-center gap-1">
                  {(['zscore', 'raw'] as const).map(m => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setDiffNormMode(m)}
                      className={cn(
                        'rounded border px-1.5 py-0.5 font-mono text-[9px] transition',
                        diffNormMode === m
                          ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {m === 'zscore' ? 'Z-σ' : 'Raw'}
                    </button>
                  ))}
                </div>
              </div>
              <input
                ref={diffFileRef}
                type="file"
                accept=".mrc,.ccp4,.map,.rec"
                className="hidden"
                onChange={async e => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (!file) return
                  const buf = await file.arrayBuffer()
                  loadAndComputeMapDiff(buf, file.name, { normMode: diffNormMode, ...dsOpts })
                }}
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => diffFileRef.current?.click()}
                  className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10.5px] font-medium text-primary transition hover:bg-primary/20"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {activeDiff
                    ? t({ zh: '更换对比图 B', en: 'Replace map B' })
                    : t({ zh: '上传对比图 B 做差', en: 'Upload map B to diff' })}
                </button>
                {activeDiff && (
                  <button
                    type="button"
                    onClick={() => restoreBaseMapFromDiff()}
                    className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-medium text-foreground transition hover:bg-accent"
                    title={t({ zh: '还原差分前的原始密度图 A', en: 'Restore original base map A' })}
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t({ zh: '还原 A', en: 'Restore A' })}
                  </button>
                )}
              </div>
              {activeDiff && (
                <div className="space-y-1 rounded border border-border/60 bg-background/80 p-1.5 text-[9px]">
                  <div className="truncate font-mono font-medium text-foreground">
                    {activeDiff.baseName} − {activeDiff.otherName}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 text-muted-foreground">
                    <span>
                      {activeDiff.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}
                      {activeDiff.resampled ? t({ zh: ' · 已重采样', en: ' · resampled' }) : ''}
                      {` · ${t({ zh: '重合', en: 'overlap' })} ${activeDiff.overlapPct}%`}
                    </span>
                    <span className="font-mono">
                      <span className="text-emerald-600 dark:text-emerald-400">+{activeDiff.posPeakVoxels.toLocaleString()}</span>
                      {' / '}
                      <span className="text-rose-600 dark:text-rose-400">−{activeDiff.negPeakVoxels.toLocaleString()}</span>
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Cryo-EM 局部分辨率图着色（locres.mrc / .ccp4 按 Å 逐顶点上色） */}
            {!info.difference && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Palette className="h-3.5 w-3.5 text-sky-500" />
                    {t({ zh: '局部分辨率着色 (LocRes)', en: 'Local Resolution Coloring' })}
                  </span>
                  {locRes.active && (
                    <button
                      type="button"
                      onClick={() => {
                        clearLocalResolutionMap()
                        toast.success(tt({ zh: '已清除局部分辨率着色', en: 'Cleared local resolution coloring' }))
                      }}
                      className="flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      {t({ zh: '清除', en: 'Clear' })}
                    </button>
                  )}
                </div>

                <input
                  ref={locResInputRef}
                  type="file"
                  accept=".mrc,.ccp4,.map"
                  className="hidden"
                  onChange={async e => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (!file) return
                    const buf = await file.arrayBuffer()
                    const res = loadLocalResolutionMap(buf, file.name)
                    if (res.ok) toast.success(res.message)
                    else toast.error(res.error)
                  }}
                />

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={locRes.busy}
                    onClick={() => locResInputRef.current?.click()}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded border border-border bg-background px-2 py-1 text-[10.5px] font-medium text-foreground transition hover:border-sky-500/50 hover:text-sky-600 dark:hover:text-sky-400 disabled:opacity-50"
                  >
                    {locRes.busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
                    {locRes.active
                      ? t({ zh: '更换 locres.mrc', en: 'Replace locres.mrc' })
                      : t({ zh: '上传 locres.mrc / .ccp4', en: 'Upload locres.mrc / .ccp4' })}
                  </button>
                  {locRes.active && (
                    <button
                      type="button"
                      onClick={() => updateLocalResolutionStyle({ minA: locRes.p5A, maxA: locRes.p95A })}
                      title={t({ zh: '自动重置为 P5–P95 分辨率范围', en: 'Auto-fit P5–P95 Å range' })}
                      className="rounded border border-border bg-background px-2 py-1 text-[10px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                    >
                      P5–P95
                    </button>
                  )}
                </div>

                {locRes.active && (
                  <div className="space-y-1.5 rounded border border-border/60 bg-background/70 p-2 text-[10px]">
                    <div className="truncate font-medium text-foreground" title={locRes.mapName}>
                      {locRes.mapName}
                    </div>
                    <div className="h-2 w-full rounded-sm border border-border/50" style={{ background: locResCssGradient(locRes.palette) }} />
                    <div className="flex items-center justify-between font-mono text-[9.5px] text-muted-foreground">
                      <span>{locRes.minA.toFixed(1)} Å</span>
                      <span>{((locRes.minA + locRes.maxA) / 2).toFixed(1)} Å</span>
                      <span>{locRes.maxA.toFixed(1)} Å</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                      <label className="flex items-center justify-between gap-1 rounded border border-border/60 bg-background px-1.5 py-0.5">
                        <span className="text-[9.5px] text-muted-foreground">Min Å</span>
                        <input
                          type="number"
                          step="0.2"
                          min="0.5"
                          max="40"
                          value={locRes.minA}
                          onChange={e => {
                            const v = parseFloat(e.target.value)
                            if (Number.isFinite(v) && v >= 0.5) updateLocalResolutionStyle({ minA: v })
                          }}
                          className="w-12 bg-transparent text-right font-mono text-[10px] text-foreground outline-none"
                        />
                      </label>
                      <label className="flex items-center justify-between gap-1 rounded border border-border/60 bg-background px-1.5 py-0.5">
                        <span className="text-[9.5px] text-muted-foreground">Max Å</span>
                        <input
                          type="number"
                          step="0.2"
                          min="0.6"
                          max="45"
                          value={locRes.maxA}
                          onChange={e => {
                            const v = parseFloat(e.target.value)
                            if (Number.isFinite(v) && v > locRes.minA) updateLocalResolutionStyle({ maxA: v })
                          }}
                          className="w-12 bg-transparent text-right font-mono text-[10px] text-foreground outline-none"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {(['chimerax', 'rainbow', 'viridis', 'rdbu'] as LocResPalette[]).map(pk => (
                        <button
                          key={pk}
                          type="button"
                          onClick={() => updateLocalResolutionStyle({ palette: pk })}
                          className={cn(
                            'rounded border px-1 py-0.5 text-[9.5px] font-medium transition',
                            locRes.palette === pk
                              ? 'border-sky-500/70 bg-sky-500/15 text-sky-600 dark:text-sky-400'
                              : 'border-border/70 bg-background text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {pk === 'chimerax' ? 'CX' : pk === 'rainbow' ? 'RGB' : pk === 'viridis' ? 'Vir' : 'RdBu'}
                        </button>
                      ))}
                    </div>
                    <div className="grid grid-cols-3 gap-1 pt-0.5 text-center font-mono text-[9.5px]">
                      <div className="rounded bg-muted/40 py-0.5">
                        <div className="text-[8.5px] text-muted-foreground">P5</div>
                        <div className="font-semibold text-sky-600 dark:text-sky-400">{locRes.p5A} Å</div>
                      </div>
                      <div className="rounded bg-muted/40 py-0.5">
                        <div className="text-[8.5px] text-muted-foreground">{t({ zh: '均值', en: 'Mean' })}</div>
                        <div className="font-semibold text-foreground">{locRes.meanA} Å</div>
                      </div>
                      <div className="rounded bg-muted/40 py-0.5">
                        <div className="text-[8.5px] text-muted-foreground">P95</div>
                        <div className="font-semibold text-rose-600 dark:text-rose-400">{locRes.p95A} Å</div>
                      </div>
                    </div>
                    {activeEntry && (
                      <button
                        type="button"
                        onClick={() => {
                          const d = dataRegistry.get(activeEntry.id)
                          const lrMap = getActiveLocResMapData()
                          if (!d || !lrMap) return
                          const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? null
                          const fig = buildCompositeFigureSvg(d, {
                            title: `${d.name} — Cryo-EM Local Resolution`,
                            viewportImage,
                            locRes: { map: lrMap, minA: locRes.minA, maxA: locRes.maxA, palette: locRes.palette },
                          })
                          downloadSvg(fig.svg, `${d.name.replace(/\.[^.]+$/, '')}-locres-figure.svg`)
                          toast.success(tt({ zh: '已导出 4 面板局部分辨率出版级 SVG', en: 'Exported 4-panel local resolution SVG' }))
                        }}
                        className="flex w-full items-center justify-center gap-1 rounded border border-sky-500/35 bg-sky-500/10 py-1 text-[10px] font-medium text-sky-700 transition hover:bg-sky-500/20 dark:text-sky-300"
                      >
                        <LayoutGrid className="h-3 w-3" />
                        {t({ zh: '4 面板出版级 SVG', en: '4-Panel SVG Figure' })}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 刚体 Fit-in-Map 自动对齐精修（6-DOF 最大化重原子平均 σ 密度） */}
            {activeEntry && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Target className="h-3.5 w-3.5 text-primary" />
                    {t({ zh: '刚体自动对齐 (Fit-in-Map)', en: 'Rigid Fit-in-Map' })}
                  </span>
                  {activeEntry.transform && (
                    <button
                      type="button"
                      onClick={() => {
                        const res = engineRef.current?.resetTransform(activeEntry.id)
                        if (res?.ok) {
                          useFitInMapStore.getState().setLastResult(null)
                          if (useMapStore.getState().fitReport?.structureId === activeEntry.id) {
                            evaluateMapModelFit(activeEntry.id, { applyColor: false })
                          }
                          toast.success(tt({ zh: '已撤销刚体变换并恢复原始位姿', en: 'Reverted rigid transform to original pose' }))
                        }
                      }}
                      className="flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      {t({ zh: '撤销', en: 'Revert' })}
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const res = runFitInMap(activeEntry.id)
                      if (!res.ok) {
                        toast.error(res.error)
                        return
                      }
                      const r = res.result
                      const dSig = r.afterMeanSigma - r.beforeMeanSigma
                      toast.success(tt({
                        zh: `Fit-in-Map 完成（${r.ms}ms）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· 位移 ${r.deltaTranslation.toFixed(1)}Å · 旋转 ${r.deltaAngleDeg.toFixed(1)}°`,
                        en: `Fit-in-Map (${r.ms}ms): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · Δt ${r.deltaTranslation.toFixed(1)}Å · Δθ ${r.deltaAngleDeg.toFixed(1)}°`,
                      }))
                    }}
                    className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10.5px] font-medium text-primary transition hover:bg-primary/20"
                  >
                    <Target className="h-3.5 w-3.5" />
                    {t({ zh: '自动精修', en: 'Auto refine' })}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const res = runFitInMap(activeEntry.id, { centerFirst: true })
                      if (!res.ok) {
                        toast.error(res.error)
                        return
                      }
                      const r = res.result
                      toast.success(tt({
                        zh: `质心居中并精修完成（${r.ms}ms）：均 σ ${r.afterMeanSigma.toFixed(2)} · 位移 ${r.deltaTranslation.toFixed(1)}Å`,
                        en: `Centered & fitted (${r.ms}ms): mean σ ${r.afterMeanSigma.toFixed(2)} · Δt ${r.deltaTranslation.toFixed(1)}Å`,
                      }))
                    }}
                    className="flex h-7 shrink-0 items-center justify-center rounded-md border border-border bg-background px-2 text-[10px] font-medium text-foreground transition hover:bg-accent"
                    title={t({ zh: '先将原子模型质心移至密度图正密度质心，再执行 6-DOF 刚体精修', en: 'Move model centroid to map positive-density centroid, then run 6-DOF refinement' })}
                  >
                    {t({ zh: '居中精修', en: 'Center & fit' })}
                  </button>
                </div>
                {fitInMapResult && fitInMapResult.structureId === activeEntry.id && (
                  <div className="grid grid-cols-3 gap-1 rounded border border-border/60 bg-background/80 p-1.5 text-center text-[9px]">
                    <div>
                      <div className="text-muted-foreground">{t({ zh: '平均 σ', en: 'Mean σ' })}</div>
                      <div className="font-mono font-bold text-foreground">
                        {fitInMapResult.beforeMeanSigma.toFixed(2)}→<span className="text-emerald-600 dark:text-emerald-400">{fitInMapResult.afterMeanSigma.toFixed(2)}</span>
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">{t({ zh: '等值面内', en: 'In contour' })}</div>
                      <div className="font-mono font-bold text-foreground">
                        {fitInMapResult.beforeInContourPct.toFixed(0)}→{fitInMapResult.afterInContourPct.toFixed(0)}%
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">{t({ zh: 'Δt / Δθ', en: 'Δt / Δθ' })}</div>
                      <div className="font-mono font-bold text-foreground">
                        {fitInMapResult.deltaTranslation.toFixed(1)}Å/{fitInMapResult.deltaAngleDeg.toFixed(1)}°
                      </div>
                    </div>
                  </div>
                )}

                {/* 配体 / 单残基局部实空间拟合（Local Real-Space Fit） */}
                <div className="space-y-1.5 border-t border-border/60 pt-2">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="text-[10.5px] font-semibold text-foreground">
                      {t({ zh: '局部实空间拟合 (配体 / 单残基)', en: 'Local Real-Space Fit (Ligand / Residue)' })}
                    </span>
                    {localFitSnapshot && localFitSnapshot.structureId === activeEntry.id && (
                      <button
                        type="button"
                        onClick={() => {
                          if (revertLocalRealSpaceFit()) {
                            toast.success(tt({ zh: '已撤销局部拟合，恢复原坐标', en: 'Reverted local real-space fit' }))
                          }
                        }}
                        className="flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[9px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        {t({ zh: '撤销局部', en: 'Undo local' })}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const selIdx = selection.structureId === activeEntry.id && selection.indices.length > 0 ? selection.indices : undefined
                      const res = runLocalRealSpaceFit(activeEntry.id, selIdx)
                      if (!res.ok) {
                        toast.error(res.error)
                        return
                      }
                      const r = res.result
                      const dSig = r.afterMeanSigma - r.beforeMeanSigma
                      toast.success(tt({
                        zh: `局部拟合完成 [${r.targetLabel}]（${r.ms}ms）：σ ${r.beforeMeanSigma.toFixed(2)}→${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· Clash ${r.beforeClashes}→${r.afterClashes}`,
                        en: `Local fit [${r.targetLabel}] (${r.ms}ms): σ ${r.beforeMeanSigma.toFixed(2)}→${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · Clashes ${r.beforeClashes}→${r.afterClashes}`,
                      }))
                    }}
                    className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
                  >
                    <Crosshair className="h-3 w-3" />
                    {selection.structureId === activeEntry.id && selection.indices.length > 0
                      ? t({ zh: `拟合当前选区 (${selection.indices.length} 原子)`, en: `Fit selection (${selection.indices.length} atoms)` })
                      : t({ zh: '自动拟合首个配体 (6-DOF)', en: 'Auto-fit first ligand (6-DOF)' })}
                  </button>
                  {localFitResult && localFitResult.structureId === activeEntry.id && (
                    <div className="space-y-1 rounded border border-border/60 bg-background/80 p-1.5 text-[9px]">
                      <div className="flex items-center justify-between font-mono text-[9.5px] font-semibold text-foreground">
                        <span className="truncate">{localFitResult.targetLabel}</span>
                        <span className="text-muted-foreground">
                          {localFitResult.mode === 'sidechain'
                            ? `χ1 ${localFitResult.deltaChi1Deg ?? 0}°${localFitResult.deltaChi2Deg !== undefined ? ` / χ2 ${localFitResult.deltaChi2Deg}°` : ''}`
                            : `${localFitResult.deltaTranslation?.toFixed(1) ?? 0}Å / ${localFitResult.deltaAngleDeg?.toFixed(1) ?? 0}°`}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1 text-center">
                        <div>
                          <div className="text-muted-foreground">σ</div>
                          <div className="font-mono font-bold text-foreground">
                            {localFitResult.beforeMeanSigma.toFixed(2)}→<span className="text-emerald-600 dark:text-emerald-400">{localFitResult.afterMeanSigma.toFixed(2)}</span>
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">RSCC</div>
                          <div className="font-mono font-bold text-foreground">
                            {Number.isFinite(localFitResult.beforeRscc) ? localFitResult.beforeRscc.toFixed(2) : '—'}→{Number.isFinite(localFitResult.afterRscc) ? localFitResult.afterRscc.toFixed(2) : '—'}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground">Clash</div>
                          <div className="font-mono font-bold text-foreground">
                            {localFitResult.beforeClashes}→<span className={localFitResult.afterClashes <= localFitResult.beforeClashes ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}>{localFitResult.afterClashes}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* v5.9 Cryo-EM 密度图锐化 / 模糊快速切换（近似 B-factor Sharpen / Blur） */}
            <div className="space-y-1.5 rounded-md border border-border/80 bg-muted/25 p-2">
              <div className="flex items-center justify-between text-[10.5px]">
                <span className="font-semibold text-foreground/90">
                  {t({ zh: '密度滤波 (B-factor)', en: 'Map filter (B-factor)' })}
                </span>
                <span className="font-mono text-[9.5px] text-muted-foreground">
                  {useMapFilterStore.getState().lastMs > 0 ? `${useMapFilterStore.getState().lastMs}ms` : ''}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(['raw', 'sharpen', 'blur'] as MapFilterMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      const res = useMapFilterStore.getState().apply(m)
                      if (!res.ok) toast.error(res.error || t({ zh: '滤波失败', en: 'Filter failed' }))
                    }}
                    className={cn(
                      'cursor-pointer rounded border px-1.5 py-1 text-[10px] font-medium transition',
                      'border-border/70 bg-background/60 text-foreground/85 hover:border-primary/50 hover:text-primary',
                    )}
                  >
                    {m === 'raw' ? t({ zh: '原图', en: 'Raw' }) : m === 'sharpen' ? t({ zh: '锐化', en: 'Sharpen' }) : t({ zh: '模糊', en: 'Blur' })}
                  </button>
                ))}
              </div>
            </div>

            {/* 2D 正交密度切片器（XY / XZ / YZ Ortho-Slice） */}
            <MapOrthoSliceSection />
            <QScoreSection />

            {/* 残基级 Map-to-Model 电子密度拟合打分与弱密度定位 */}
            {activeEntry && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Activity className="h-3.5 w-3.5 text-primary" />
                    {t({ zh: '残基密度拟合打分 (Map Fit)', en: 'Residue map-to-model fit' })}
                  </span>
                  {activeFit && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          if (!activeId) return
                          const data = dataRegistry.get(activeId)
                          if (!data) return
                          const viewportImage = engineRef.current?.capture({ scale: 1 }) ?? undefined
                          const clashRep = useClashStore.getState().report
                          const fig = buildCompositeFigureSvg(data, {
                            title: `${data.name} — Cryo-EM Map-to-Model & Validation`,
                            viewportImage,
                            mapFit: activeFit,
                            clashReport: clashRep?.structureId === activeId ? clashRep : undefined,
                          })
                          downloadSvg(fig.svg, `${data.name}-4panel-cryoem-rscc`)
                          toast.success(tt({
                            zh: '已导出 4 面板 Cryo-EM RSCC 出版级矢量图（SVG）',
                            en: 'Exported 4-panel Cryo-EM RSCC publication SVG',
                          }))
                        }}
                        className="flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                        title={t({ zh: '导出 4 面板出版级矢量图（含 3D 视口、按链 RSCC 柱状图、拉氏图 + MolProbity 质检汇总）', en: 'Export 4-panel publication SVG (3D view, per-chain RSCC bar chart, Ramachandran + MolProbity summary)' })}
                      >
                        <LayoutGrid className="h-2.5 w-2.5" />
                        {t({ zh: '4面板图', en: '4-Panel' })}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const res = exportMapFitCsv(activeFit, { rsccCutoff })
                          if (!res.ok) toast.error(res.error)
                          else toast.success(tt({
                            zh: `已导出 ${res.rows} 个残基拟合打分表：${res.filename}`,
                            en: `Exported ${res.rows} residue fit scores: ${res.filename}`,
                          }))
                        }}
                        className="flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                        title={t({ zh: '导出残基级 CSV 打分表（含链、残基、平均σ、RSCC、主链σ、侧链σ、拟合优度）', en: 'Export residue-level CSV report (chain, residue, mean σ, RSCC, backbone/sidechain σ, fit score)' })}
                      >
                        <Download className="h-2.5 w-2.5" />
                        CSV
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          clearMapFit()
                          toast.success(tt({ zh: '已清除密度拟合打分', en: 'Cleared map-to-model fit scores' }))
                        }}
                        className="rounded px-1.5 py-0.5 text-[9.5px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        {t({ zh: '清除', en: 'Clear' })}
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    if (!activeId) return
                    const res = evaluateMapModelFit(activeId, { applyColor: true })
                    if (!res.ok) {
                      toast.error(res.error)
                      return
                    }
                    const r = res.report
                    toast.success(tt({
                      zh: `拟合打分完成（${r.ms}ms）：均值 ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · 弱密度 ${r.weakCount} 个`,
                      en: `Fit scored (${r.ms}ms): mean ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · ${r.weakCount} weak`,
                    }))
                  }}
                  className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-2 text-[10.5px] font-medium text-primary transition hover:bg-primary/20"
                >
                  <Activity className="h-3 w-3" />
                  {activeFit
                    ? t({ zh: '重新计算 σ / RSCC 并着色', en: 'Re-score σ / RSCC & color' })
                    : t({ zh: '计算残基 σ / RSCC 拟合打分', en: 'Score residue σ / RSCC fit' })}
                </button>

                {activeFit && (
                  <div className="space-y-2">
                    {/* 着色与排序指标切换：平均 σ vs 局部相关 RSCC */}
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-[9.5px] text-muted-foreground">{t({ zh: '着色与排序指标', en: 'Color & sort metric' })}</span>
                      <div className="flex rounded border border-border bg-background p-0.5">
                        {(['sigma', 'rscc'] as const).map(m => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => {
                              if (!activeId || activeFit.colorMetric === m) return
                              setMapFitColorMetric(activeId, m)
                            }}
                            className={cn(
                              'rounded px-2 py-0.5 text-[9.5px] font-medium transition',
                              activeFit.colorMetric === m
                                ? 'bg-primary text-primary-foreground shadow-xs'
                                : 'text-muted-foreground hover:text-foreground',
                            )}
                          >
                            {m === 'sigma' ? t({ zh: '平均 σ', en: 'Mean σ' }) : 'RSCC'}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* 4 格汇总指标卡 */}
                    <div className="grid grid-cols-2 gap-1 text-center">
                      <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                        <div className="text-[9px] text-muted-foreground">{t({ zh: '平均 σ', en: 'Mean σ' })}</div>
                        <div className="font-mono text-[11px] font-semibold tabular-nums text-foreground">
                          {Number.isFinite(activeFit.overallMeanSigma) ? `${activeFit.overallMeanSigma.toFixed(2)}σ` : '—'}
                        </div>
                      </div>
                      <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                        <div className="text-[9px] text-muted-foreground">{t({ zh: '平均 RSCC', en: 'Mean RSCC' })}</div>
                        <div className={cn(
                          'font-mono text-[11px] font-semibold tabular-nums',
                          !Number.isFinite(activeFit.overallMeanRscc)
                            ? 'text-muted-foreground'
                            : activeFit.overallMeanRscc >= 0.7
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : activeFit.overallMeanRscc >= 0.55
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-rose-600 dark:text-rose-400',
                        )}>
                          {Number.isFinite(activeFit.overallMeanRscc) ? activeFit.overallMeanRscc.toFixed(2) : '—'}
                        </div>
                      </div>
                      <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                        <div className="text-[9px] text-muted-foreground">{t({ zh: `强拟合 ≥${activeFit.isoRef.toFixed(1)}σ`, en: `Strong ≥${activeFit.isoRef.toFixed(1)}σ` })}</div>
                        <div className="font-mono text-[11px] font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                          {activeFit.inMapResidues > 0 ? `${Math.round((activeFit.strongCount / activeFit.inMapResidues) * 100)}%` : '0%'}
                        </div>
                      </div>
                      <div className="rounded border border-border/70 bg-background/70 px-1.5 py-1">
                        <div className="text-[9px] text-muted-foreground">{t({ zh: '弱密度 / 低RSCC', en: 'Weak / Low RSCC' })}</div>
                        <div className={cn(
                          'font-mono text-[11px] font-semibold tabular-nums',
                          (activeFit.weakCount > 0 || activeFit.lowRsccCount > 0) ? 'text-rose-600 dark:text-rose-400' : 'text-foreground',
                        )}>
                          {activeFit.weakCount} / {activeFit.lowRsccCount}
                        </div>
                      </div>
                    </div>

                    {/* RSCC 5 档分布直方图 */}
                    {(() => {
                      const bins = activeFit.rsccHistogram
                      const maxBin = Math.max(1, ...bins)
                      const totalRscc = bins.reduce((a, b) => a + b, 0)
                      if (totalRscc === 0) return null
                      const labels = ['<0.4', '.4-.6', '.6-.75', '.75-.85', '≥.85']
                      const barColors = ['#dc2626', '#f97316', '#94a3b8', '#38bdf8', '#1d4ed8']
                      return (
                        <div className="space-y-1 rounded border border-border/70 bg-background/60 p-1.5">
                          <div className="flex items-center justify-between text-[9px] text-muted-foreground">
                            <span className="flex items-center gap-1 font-medium">
                              <BarChart3 className="h-2.5 w-2.5 text-primary" />
                              {t({ zh: '残基 RSCC 分布', en: 'Residue RSCC distribution' })}
                            </span>
                            <span className="font-mono tabular-nums">
                              {t({ zh: `中位 ${Number.isFinite(activeFit.medianRscc) ? activeFit.medianRscc.toFixed(2) : '—'}`, en: `med ${Number.isFinite(activeFit.medianRscc) ? activeFit.medianRscc.toFixed(2) : '—'}` })}
                            </span>
                          </div>
                          <div className="grid h-14 grid-cols-5 items-end gap-1 pt-2">
                            {bins.map((cnt, idx) => {
                              const pct = Math.round((cnt / totalRscc) * 100)
                              const hPct = cnt > 0 ? Math.max(12, Math.round((cnt / maxBin) * 100)) : 4
                              return (
                                <div
                                  key={labels[idx]}
                                  className="flex h-full flex-col items-center justify-end gap-0.5"
                                  title={`RSCC ${labels[idx]}: ${cnt} (${pct}%)`}
                                >
                                  <span className="font-mono text-[8px] leading-none tabular-nums text-muted-foreground">
                                    {cnt > 0 ? cnt : ''}
                                  </span>
                                  <div
                                    className="w-full rounded-t-xs transition-all"
                                    style={{
                                      height: `${hPct}%`,
                                      backgroundColor: barColors[idx],
                                      opacity: cnt > 0 ? 0.88 : 0.18,
                                    }}
                                  />
                                  <span className="font-mono text-[7.5px] leading-none text-muted-foreground/80">
                                    {labels[idx]}
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })()}

                    {/* 按链分布柱状图统计（点击链行可在 3D 中选中并聚焦该链） */}
                    {activeFit.chainStats.length > 0 && (
                      <div className="space-y-1 rounded border border-border/70 bg-background/60 p-1.5">
                        <div className="flex items-center justify-between text-[9px] text-muted-foreground">
                          <span className="font-medium">{t({ zh: '按链分布统计（点击聚焦）', en: 'Per-chain stats (click to focus)' })}</span>
                          <span className="font-mono">{activeFit.colorMetric === 'rscc' ? 'RSCC · σ' : 'σ · RSCC'}</span>
                        </div>
                        <div className="max-h-28 space-y-1 overflow-y-auto pr-0.5">
                          {activeFit.chainStats.map(cs => {
                            const metricVal = activeFit.colorMetric === 'rscc' ? cs.meanRscc : cs.meanSigma
                            const fillPct = activeFit.colorMetric === 'rscc'
                              ? (Number.isFinite(cs.meanRscc) ? Math.max(4, Math.min(100, Math.round(cs.meanRscc * 100))) : 0)
                              : (Number.isFinite(cs.meanSigma) ? Math.max(4, Math.min(100, Math.round((cs.meanSigma / 3.0) * 100))) : 0)
                            const barCol = mapFitCssColor(metricVal, activeFit.colorMetric)
                            return (
                              <button
                                key={cs.chainId}
                                type="button"
                                onClick={() => {
                                  if (!activeId) return
                                  const d = dataRegistry.get(activeId)
                                  if (!d) return
                                  const idxs: number[] = []
                                  for (let ri = 0; ri < d.residues.length; ri++) {
                                    const r = d.residues[ri]
                                    if (r.water || r.chainId !== cs.chainId) continue
                                    for (let ai = r.start; ai < r.end; ai++) idxs.push(ai)
                                  }
                                  if (!idxs.length) return
                                  useMolStore.getState().setSelection(activeId, idxs)
                                  engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                }}
                                className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left transition hover:bg-muted/70"
                                title={t({
                                  zh: `链 ${cs.chainId}（${cs.inMapResidues}/${cs.totalResidues} 残基在图内）：均 ${Number.isFinite(cs.meanSigma) ? cs.meanSigma.toFixed(2) : '—'}σ · 均 RSCC ${Number.isFinite(cs.meanRscc) ? cs.meanRscc.toFixed(2) : '—'} · 弱密度 ${cs.weakCount} 个（点击聚焦）`,
                                  en: `Chain ${cs.chainId} (${cs.inMapResidues}/${cs.totalResidues} in map): mean ${Number.isFinite(cs.meanSigma) ? cs.meanSigma.toFixed(2) : '—'}σ · mean RSCC ${Number.isFinite(cs.meanRscc) ? cs.meanRscc.toFixed(2) : '—'} · ${cs.weakCount} weak (click to focus)`,
                                })}
                              >
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full"
                                  style={{ backgroundColor: cs.color }}
                                />
                                <span className="w-5 shrink-0 font-mono text-[9.5px] font-semibold text-foreground">
                                  {cs.chainId || '?'}
                                </span>
                                <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted/80">
                                  <div
                                    className="h-full rounded-full transition-all"
                                    style={{ width: `${fillPct}%`, backgroundColor: barCol }}
                                  />
                                </div>
                                <span className="shrink-0 font-mono text-[8.5px] tabular-nums text-muted-foreground">
                                  {activeFit.colorMetric === 'rscc'
                                    ? `${Number.isFinite(cs.meanRscc) ? cs.meanRscc.toFixed(2) : '—'} · ${Number.isFinite(cs.meanSigma) ? `${cs.meanSigma.toFixed(1)}σ` : '—'}`
                                    : `${Number.isFinite(cs.meanSigma) ? `${cs.meanSigma.toFixed(1)}σ` : '—'} · ${Number.isFinite(cs.meanRscc) ? cs.meanRscc.toFixed(2) : '—'}`}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {activeFit.outOfMapResidues > 0 && (
                      <p className="text-[9.5px] text-amber-600 dark:text-amber-400">
                        {t({
                          zh: `另有 ${activeFit.outOfMapResidues} 个残基位于当前密度图包围盒之外（灰色显示）。`,
                          en: `${activeFit.outOfMapResidues} residues lie outside the current map bounding box (shown in gray).`,
                        })}
                      </p>
                    )}

                    {/* 按 RSCC 阈值筛选、一键选中与局部裁剪低相关残基 */}
                    {(() => {
                      const lowRsccList = activeFit.residues
                        .filter(r => !r.outOfMap && Number.isFinite(r.rscc) && r.rscc < rsccCutoff)
                        .sort((a, b) => a.rscc - b.rscc)
                      const collectLowRsccIndices = () => {
                        if (!activeId) return []
                        const d = dataRegistry.get(activeId)
                        if (!d) return []
                        const idxs: number[] = []
                        for (const r of lowRsccList) {
                          const res = d.residues[r.resIdx]
                          if (!res) continue
                          for (let ai = res.start; ai < res.end; ai++) idxs.push(ai)
                        }
                        return idxs
                      }
                      const displayList = filterLowRsccOnly ? lowRsccList.slice(0, 30) : activeFit.worstResidues.slice(0, 20)
                      return (
                        <>
                          <div className="space-y-1.5 rounded border border-border/70 bg-background/60 p-1.5">
                            <div className="flex items-center justify-between gap-1 text-[9.5px]">
                              <span className="font-medium text-foreground/90">
                                {t({ zh: 'RSCC 阈值筛选', en: 'RSCC threshold filter' })}
                              </span>
                              <span className={cn(
                                'font-mono font-semibold tabular-nums',
                                lowRsccList.length > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400',
                              )}>
                                &lt; {rsccCutoff.toFixed(2)} · {lowRsccList.length} {t({ zh: '残基', en: 'res' })}
                              </span>
                            </div>
                            <Slider
                              value={[rsccCutoff]}
                              min={0.2}
                              max={0.85}
                              step={0.05}
                              aria-label={t({ zh: 'RSCC 筛选阈值', en: 'RSCC filter threshold' })}
                              onValueChange={v => setRsccCutoff(Math.round(v[0] * 100) / 100)}
                            />
                            <div className="flex items-center gap-1">
                              {[0.4, 0.5, 0.6, 0.7].map(th => (
                                <button
                                  key={th}
                                  type="button"
                                  onClick={() => setRsccCutoff(th)}
                                  className={cn(
                                    'flex-1 rounded border py-0.5 font-mono text-[9.5px] transition',
                                    Math.abs(rsccCutoff - th) < 0.01
                                      ? 'border-primary/60 bg-primary/12 font-semibold text-primary'
                                      : 'border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                                  )}
                                >
                                  &lt;{th.toFixed(1)}
                                </button>
                              ))}
                            </div>
                            <div className="grid grid-cols-2 gap-1">
                              <button
                                type="button"
                                disabled={lowRsccList.length === 0}
                                onClick={() => {
                                  if (!activeId) return
                                  const idxs = collectLowRsccIndices()
                                  if (!idxs.length) return
                                  useMolStore.getState().setSelection(activeId, idxs)
                                  engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                  toast.success(tt({
                                    zh: `已选中 ${lowRsccList.length} 个低相关残基（RSCC < ${rsccCutoff.toFixed(2)}）`,
                                    en: `Selected ${lowRsccList.length} low-RSCC residues (RSCC < ${rsccCutoff.toFixed(2)})`,
                                  }))
                                }}
                                className="flex items-center justify-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-1 text-[10px] font-medium text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
                              >
                                <Crosshair className="h-2.5 w-2.5" />
                                {t({ zh: `选中低RSCC (${lowRsccList.length})`, en: `Select (${lowRsccList.length})` })}
                              </button>
                              <button
                                type="button"
                                disabled={lowRsccList.length === 0}
                                onClick={() => {
                                  if (!activeId) return
                                  const idxs = collectLowRsccIndices()
                                  if (!idxs.length) return
                                  const label = `RSCC<${rsccCutoff.toFixed(2)} (${lowRsccList.length})`
                                  useMolStore.getState().setSelection(activeId, idxs)
                                  const z = setMapZoneFromIndices(activeId, idxs, zoneRadius, label)
                                  if (!z.ok) {
                                    toast.error(z.error)
                                  } else {
                                    engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                    toast.success(tt({
                                      zh: `已局部裁剪 ${lowRsccList.length} 个低 RSCC 残基周围 ${z.radius.toFixed(1)} Å 密度`,
                                      en: `Carved ${z.radius.toFixed(1)} Å density around ${lowRsccList.length} low-RSCC residues`,
                                    }))
                                  }
                                }}
                                className="flex items-center justify-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-1 text-[10px] font-medium text-primary transition hover:bg-primary/20 disabled:opacity-40"
                              >
                                <Scissors className="h-2.5 w-2.5" />
                                {t({ zh: '局部裁剪低RSCC', en: 'Carve low-RSCC' })}
                              </button>
                            </div>
                          </div>

                          {/* 快捷操作 */}
                          <div className="grid grid-cols-2 gap-1">
                            <button
                              type="button"
                              disabled={activeFit.weakCount === 0}
                              onClick={() => {
                                if (!activeId) return
                                const d = dataRegistry.get(activeId)
                                if (!d) return
                                const idxs: number[] = []
                                for (const r of activeFit.residues) {
                                  if (!r.isWeak) continue
                                  const res = d.residues[r.resIdx]
                                  if (!res) continue
                                  for (let ai = res.start; ai < res.end; ai++) idxs.push(ai)
                                }
                                if (!idxs.length) return
                                useMolStore.getState().setSelection(activeId, idxs)
                                engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                toast.success(tt({
                                  zh: `已选中 ${activeFit.weakCount} 个弱密度残基（< ${activeFit.weakThreshold.toFixed(2)}σ）`,
                                  en: `Selected ${activeFit.weakCount} weak-density residues (< ${activeFit.weakThreshold.toFixed(2)}σ)`,
                                }))
                              }}
                              className="rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-1 text-[10px] font-medium text-rose-600 transition hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
                            >
                              {t({ zh: `选中弱密度 (${activeFit.weakCount})`, en: `Select weak (${activeFit.weakCount})` })}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (!activeId) return
                                applyMapFitColoring(activeId)
                                toast.success(tt({ zh: '已同步 3D 模型密度拟合着色', en: 'Synced 3D model to map-fit coloring' }))
                              }}
                              className="rounded border border-border bg-background px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:bg-primary/5"
                            >
                              {t({ zh: '同步 3D 着色', en: 'Sync 3D color' })}
                            </button>
                          </div>

                          {/* 弱密度 / 低拟合残基列表（支持按 RSCC 阈值过滤 + 点击聚焦 + 一键局部裁剪） */}
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-1 text-[9.5px] text-muted-foreground">
                              <div className="flex items-center gap-1">
                                <span>{t({ zh: '最低拟合残基', en: 'Lowest-fit' })}</span>
                                <button
                                  type="button"
                                  onClick={() => setFilterLowRsccOnly(v => !v)}
                                  className={cn(
                                    'rounded border px-1 py-0.2 text-[8.5px] font-medium transition',
                                    filterLowRsccOnly
                                      ? 'border-rose-500/50 bg-rose-500/15 text-rose-600 dark:text-rose-400'
                                      : 'border-border bg-background/70 text-muted-foreground hover:text-foreground',
                                  )}
                                >
                                  {filterLowRsccOnly
                                    ? t({ zh: `仅<${rsccCutoff.toFixed(2)}`, en: `<${rsccCutoff.toFixed(2)} only` })
                                    : t({ zh: '筛选低RSCC', en: 'Filter RSCC' })}
                                </button>
                              </div>
                              <span className="font-mono">σ / RSCC</span>
                            </div>
                            <div className="max-h-36 space-y-0.5 overflow-y-auto pr-0.5">
                              {displayList.length === 0 ? (
                                <p className="py-2 text-center text-[9.5px] text-muted-foreground">
                                  {t({ zh: `当前模型无 RSCC < ${rsccCutoff.toFixed(2)} 的残基`, en: `No residues with RSCC < ${rsccCutoff.toFixed(2)}` })}
                                </p>
                              ) : displayList.map(item => {
                          const metricVal = activeFit.colorMetric === 'rscc' ? item.rscc : item.meanSigma
                          const swatch = mapFitCssColor(metricVal, activeFit.colorMetric)
                          return (
                            <div
                              key={item.resIdx}
                              className="group flex items-center justify-between gap-1 rounded border border-transparent px-1.5 py-1 text-[10px] transition hover:border-border/80 hover:bg-background/80"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  if (!activeId) return
                                  const d = dataRegistry.get(activeId)
                                  const res = d?.residues[item.resIdx]
                                  if (!d || !res) return
                                  const idxs: number[] = []
                                  for (let ai = res.start; ai < res.end; ai++) idxs.push(ai)
                                  useMolStore.getState().setSelection(activeId, idxs)
                                  engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                }}
                                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                title={t({
                                  zh: `点击选中并聚焦 ${item.chainId}:${item.resName} ${item.resSeq}（RSCC ${Number.isFinite(item.rscc) ? item.rscc.toFixed(2) : '—'} · 主链 ${Number.isFinite(item.backboneSigma) ? item.backboneSigma.toFixed(2) : '—'}σ · 侧链 ${Number.isFinite(item.sidechainSigma) ? item.sidechainSigma.toFixed(2) : '—'}σ）`,
                                  en: `Click to select & focus ${item.chainId}:${item.resName} ${item.resSeq} (RSCC ${Number.isFinite(item.rscc) ? item.rscc.toFixed(2) : '—'} · backbone ${Number.isFinite(item.backboneSigma) ? item.backboneSigma.toFixed(2) : '—'}σ · sidechain ${Number.isFinite(item.sidechainSigma) ? item.sidechainSigma.toFixed(2) : '—'}σ)`,
                                })}
                              >
                                <span
                                  className="h-2.5 w-2.5 shrink-0 rounded-xs border border-black/15"
                                  style={{ backgroundColor: swatch }}
                                />
                                <span className="truncate font-mono font-medium text-foreground">
                                  {item.chainId}:{item.resName} {item.resSeq}{item.iCode}
                                </span>
                              </button>
                              <div className="flex shrink-0 items-center gap-1.5 font-mono text-[9.5px] tabular-nums">
                                <span className={cn(
                                  item.outOfMap
                                    ? 'text-muted-foreground'
                                    : item.isWeak
                                      ? 'font-semibold text-rose-600 dark:text-rose-400'
                                      : 'text-foreground/80',
                                )}>
                                  {item.outOfMap ? t({ zh: '图外', en: 'out' }) : `${item.meanSigma.toFixed(2)}σ`}
                                </span>
                                <span className={cn(
                                  'w-8 text-right',
                                  Number.isFinite(item.rscc) && item.rscc < rsccCutoff
                                    ? 'font-semibold text-rose-600 dark:text-rose-400'
                                    : 'text-muted-foreground',
                                )}>
                                  {Number.isFinite(item.rscc) ? item.rscc.toFixed(2) : '—'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!activeId) return
                                    const d = dataRegistry.get(activeId)
                                    const res = d?.residues[item.resIdx]
                                    if (!d || !res) return
                                    const idxs: number[] = []
                                    for (let ai = res.start; ai < res.end; ai++) idxs.push(ai)
                                    const label = `${item.chainId}:${item.resName}${item.resSeq}`
                                    useMolStore.getState().setSelection(activeId, idxs)
                                    const z = setMapZoneFromIndices(activeId, idxs, zoneRadius, label)
                                    if (!z.ok) toast.error(z.error)
                                    else {
                                      engineRef.current?.fitView([{ structureId: activeId, indices: idxs }])
                                      toast.success(tt({ zh: `已聚焦并裁剪 ${label} 周围 ${z.radius.toFixed(1)} Å 密度`, en: `Focused & carved ${z.radius.toFixed(1)} Å density around ${label}` }))
                                    }
                                  }}
                                  className="rounded p-0.5 text-muted-foreground opacity-60 transition hover:bg-primary/15 hover:text-primary group-hover:opacity-100"
                                  title={t({ zh: '聚焦并局部裁剪该残基周围密度', en: 'Focus & carve local density around this residue' })}
                                >
                                  <Scissors className="h-2.5 w-2.5" />
                                </button>
                              </div>
                            </div>
                          )
                        })}
                            </div>
                          </div>
                        </>
                      )
                    })()}
                  </div>
                )}

                <p className="text-[9px] leading-relaxed text-muted-foreground/70">
                  {t({ zh: '三线性重原子 σ 与局部实空间相关 RSCC，无损保留原 B 因子（命令 ', en: 'Trilinear heavy-atom σ & local RSCC, preserving original B-factors (command ' })}
                  <code className="rounded bg-muted px-1">map fit lowrscc 0.6 zone</code>
                  {t({ zh: '）。', en: ').' })}
                </p>
              </div>
            )}

            {activeEntry && (
              <button
                type="button"
                onClick={() => useMolStore.getState().applyPreset('ballstick')}
                className="w-full rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-[11px] font-medium text-primary transition hover:bg-primary/20"
              >
                {t({ zh: '切到球棍模型逐残基检查密度拟合', en: 'Switch to ball-and-stick to inspect density fit' })}
              </button>
            )}
          </div>
          <PanelHint>
            {info.difference
              ? <>{t({ zh: '差图等值面为 ', en: 'The difference-map isosurface is ' })}<span className="font-medium">{t({ zh: '正/负双面', en: 'two-sided positive/negative' })}</span>{t({ zh: '（绿=mean+σ·rms、红=mean−σ·rms），σ 可分别调整——晶体学惯例正 ±3σ、负峰噪声大时常调低到 2-2.5σ 增强错位信号可见性。绿峰处应补建原子、红峰处应删移模型。切换表示法到球棍（预设 2）逐残基检查拟合。', en: ' (green = mean + σ·rms, red = mean − σ·rms) with independently adjustable σ — crystallographic convention is +3σ; noisy negative peaks are often lowered to 2–2.5σ to make misfit signals visible. Build atoms at green peaks; delete or move the model at red peaks. Switch the representation to ball-and-stick (preset 2) to check the fit residue by residue.' })}
                {activeHasCrystal ? '' : t({ zh: '当前结构无 CRYST1 晶胞记录。', en: ' This structure has no CRYST1 unit-cell record.' })}</>
              : <>{t({ zh: '等值面为绝对级别 mean + σ·rms；建议把表示法切到球棍（预设 2）并降低 σ 到 1.0–1.5 检查局部拟合。裁剪（slab）同样作用于密度图。', en: 'The isosurface is at the absolute level mean + σ·rms; switch the representation to ball-and-stick (preset 2) and lower σ to 1.0–1.5 to check the local fit. Slab clipping also applies to the map.' })}
                {activeHasCrystal ? '' : t({ zh: '当前结构无 CRYST1 晶胞记录。', en: 'This structure has no CRYST1 unit-cell record.' })}</>}
          </PanelHint>
        </>
      )}
    </div>
  )
}

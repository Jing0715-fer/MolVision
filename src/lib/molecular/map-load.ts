// 电子密度图加载：① RCSB 结构因子 → 模型相位 → 3D FFT 合成 2Fo−Fc / Fo−Fc 差图（Web Worker）；
// ② CCP4/MRC 文件直读；③ EMDB 在线拉取。引擎持有几何（setDensityMap），本模块负责取数/计算/镜像状态到 map-store。
import * as THREE from 'three'
import { toast } from 'sonner'
import { tt, loc, useI18nStore } from '@/i18n'
import { engineRef, useMolStore, dataRegistry } from './store'
import { useMapStore, type MapInfoMirror, type MapFitReport, type ResidueMapFit, type ChainMapFitStat } from './map-store'
import { parseSfCif, computeDensityMap, type ModelAtoms, type MapKind } from './sffourier'
import type { MapWorkerRequest, MapWorkerResponse } from './map-worker'
import { SlotLane } from './heavy-queue'
import { parseCcp4 } from './ccp4'
import { orthoMatrix, type CrystalCell } from './symmetry'
import type { StructureData } from './parser'
import { chainColor, computeAtomColors } from './colors'
import { apiFetch } from '@/lib/api/client-fetch'
import { computeDifferenceMap, useMapDiffStore, type DensityGridSnapshot, type MapDiffNormMode } from './map-diff'
import { useMapFilterStore } from './map-filter'
import { buildLocResMapData, useLocResStore, type LocResMapData, type LocResPalette } from './locres'

/** 双图差分前的 Map A / Map B 快照（供一键还原与实时切换 Z-score / Raw 模式重算） */
let _diffBaseMapA: DensityGridSnapshot | null = null
let _diffBaseMapB: {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number
  rms: number
} | null = null

/** 结构包围盒（Å，含边距）对应的分数范围与体素索引窗口（允许跨胞界——密度周期回绕采样） */
function cropBounds(
  n: number,
  cell: CrystalCell,
  bboxMin: readonly [number, number, number],
  bboxMax: readonly [number, number, number],
  margin: number,
): { i0: [number, number, number]; i1: [number, number, number] } {
  const oi = orthoMatrix(cell).oi
  const fmin: [number, number, number] = [0, 0, 0]
  const fmax: [number, number, number] = [0, 0, 0]
  // 8 个角点变换到分数坐标取范围（非矩形包围盒在分数空间可能倾斜）
  for (let c = 0; c < 8; c++) {
    const px = (c & 1 ? bboxMax[0] : bboxMin[0]) + (c & 1 ? margin : -margin)
    const py = (c & 2 ? bboxMax[1] : bboxMin[1]) + (c & 2 ? margin : -margin)
    const pz = (c & 4 ? bboxMax[2] : bboxMin[2]) + (c & 4 ? margin : -margin)
    const fx = oi[0] * px + oi[1] * py + oi[2] * pz
    const fy = oi[3] * px + oi[4] * py + oi[5] * pz
    const fz = oi[6] * px + oi[7] * py + oi[8] * pz
    const fc = [fx, fy, fz]
    for (let d = 0; d < 3; d++) {
      if (c === 0 || fc[d] < fmin[d]) fmin[d] = fc[d]
      if (c === 0 || fc[d] > fmax[d]) fmax[d] = fc[d]
    }
  }
  const i0 = [0, 0, 0] as [number, number, number]
  const i1 = [0, 0, 0] as [number, number, number]
  for (let d = 0; d < 3; d++) {
    const span = Math.ceil((fmax[d] - fmin[d]) * n)
    if (span >= n) {
      // 结构+边距跨满一个周期 → 取整周期窗口（任意起点，密度周期性覆盖全部）
      i0[d] = Math.floor(fmin[d] * n)
      i1[d] = i0[d] + n
    } else {
      i0[d] = Math.floor(fmin[d] * n)
      i1[d] = Math.ceil(fmax[d] * n)
    }
  }
  return { i0, i1 }
}

/** 从全晶胞密度栅格裁出结构包围盒附近子网格（周期回绕采样；跨胞界结构正确处理；无需裁剪返回 null） */
function cropGrid(
  grid: Float32Array,
  n: number,
  cell: CrystalCell,
  bbox: { min: readonly [number, number, number]; max: readonly [number, number, number] },
  margin = 6,
): { grid: Float32Array; i0: [number, number, number]; dims: [number, number, number] } | null {
  const { i0, i1 } = cropBounds(n, cell, bbox.min, bbox.max, margin)
  const dims: [number, number, number] = [i1[0] - i0[0], i1[1] - i0[1], i1[2] - i0[2]]
  // 至少裁掉 25% 才值得复制（小晶胞/满周期场景跳过）
  if (dims[0] * dims[1] * dims[2] > n * n * n * 0.75) return null
  const out = new Float32Array(dims[0] * dims[1] * dims[2])
  const wrap = (v: number) => ((v % n) + n) % n
  for (let k = 0; k < dims[2]; k++) {
    const sk = wrap(i0[2] + k)
    for (let j = 0; j < dims[1]; j++) {
      const sj = wrap(i0[1] + j)
      const srcBase = (sk * n + sj) * n
      const dstBase = (k * dims[1] + j) * dims[0]
      for (let i = 0; i < dims[0]; i++) {
        out[dstBase + i] = grid[srcBase + wrap(i0[0] + i)]
      }
    }
  }
  return { grid: out, i0, dims }
}

/** 密度图外观参数（面板/命令/会话恢复共用；差图正负峰 σ、双层嵌套外包络与 Color Zone 均可独立调节） */
export interface MapLook {
  iso?: number
  isoNeg?: number
  mode?: 'surface' | 'mesh' | 'both'
  color?: string
  negColor?: string
  opacity?: number
  visible?: boolean
  dualContour?: boolean
  outerIso?: number
  outerColor?: string
  outerOpacity?: number
  colorZoneRadius?: number
  colorZoneBaseColor?: string
}

/** 同步引擎图层 → map-store 镜像 */
function syncMapMirror(
  source: MapInfoMirror['source'],
  ms: number,
  meta?: {
    pdbId?: string
    kind?: MapKind
    emdbId?: string
    emdbResolution?: number
    emdbPdb?: string
    emdbTitle?: string
    downsample?: number
    origDims?: [number, number, number]
  },
) {
  const eng = engineRef.current
  const info = eng?.getMapInfo()
  if (!info) {
    useMapStore.getState().setInfo(null)
    return null
  }
  const mirror: MapInfoMirror = { ...info, source, ms, ...meta }
  useMapStore.getState().setInfo(mirror)
  return mirror
}

// ---------- 密度合成 Worker（单例；构造失败回退主线程） ----------

let mapWorker: Worker | null = null
let workerBroken = false
let workerReqId = 1
// 重计算并发闸：与其他 Worker 任务共享最多 2 个并发槽（防多任务满载）
const mapSlots = new SlotLane()

function ensureMapWorker(): Worker | null {
  if (workerBroken) return null
  if (mapWorker) return mapWorker
  try {
    mapWorker = new Worker(new URL('./map-worker.ts', import.meta.url))
    return mapWorker
  } catch {
    workerBroken = true
    return null
  }
}

/** Worker 内完成 文本解析 → FFT 合成（不阻塞主线程）；worker 不可用时 reject 由调用方回退 */
function computeDensityViaWorker(
  cifText: string,
  kind: MapKind,
  fallbackCell: CrystalCell | null,
  fallbackSpaceGroup: string,
  atoms: ModelAtoms,
): Promise<MapWorkerResponse> {
  return new Promise((resolve, reject) => {
    const w = ensureMapWorker()
    if (!w) {
      reject(new Error('worker-unavailable'))
      return
    }
    // 并发闸：槽位空出后再投递（排队期间用户可继续操作）
    void mapSlots.acquire(tt({ zh: '密度图合成', en: 'Density map synthesis' })).then(release => {
      const reqId = workerReqId++
      const cleanup = () => {
        w.removeEventListener('message', onMsg)
        w.removeEventListener('error', onFail)
        release()
      }
      const onMsg = (ev: MessageEvent<MapWorkerResponse>) => {
        if (!ev.data || ev.data.reqId !== reqId) return
        cleanup()
        if (ev.data.error || !ev.data.grid) reject(new Error(ev.data.error ?? tt({ zh: '空结果', en: 'Empty result' })))
        else resolve(ev.data)
      }
      const onFail = () => {
        cleanup()
        reject(new Error('worker-error'))
      }
      w.addEventListener('message', onMsg)
      w.addEventListener('error', onFail)
      const req: MapWorkerRequest = {
        type: 'compute', reqId, cifText, kind, fallbackCell, fallbackSpaceGroup, atoms,
        // 界面语言随请求线程化——worker 内错误文案用它选择双语
        locale: useI18nStore.getState().locale,
      }
      w.postMessage(req)
    })
  })
}

/**
 * 解析相位模型来源结构：① 显式 structureId（会话恢复路径）→ ② 已加载结构按 PDB 编号匹配
 * （优先活动结构）→ ③ 自动从 RCSB 加载并等待就绪（修复会话恢复缺结构时差图被跳过的问题）。
 * 返回 null = 无法获得相位模型（自动加载失败/超时）。
 */
async function resolvePhaseModel(pdbId: string, structureId?: string): Promise<{ id: string; data: StructureData } | null> {
  // ① 显式指定（会话恢复路径）
  if (structureId) {
    const d = dataRegistry.get(structureId)
    if (d) return { id: structureId, data: d }
  }
  // ② 已加载结构按编号匹配（活动结构优先，其次同名上传文件）
  const s1 = useMolStore.getState()
  const byPdb = s1.structures.find(x => x.id === s1.activeId && x.meta.pdbId?.toUpperCase() === pdbId)
    ?? s1.structures.find(x => x.meta.pdbId?.toUpperCase() === pdbId || x.name.toUpperCase() === pdbId)
  if (byPdb) {
    const d = dataRegistry.get(byPdb.id)
    if (d) return { id: byPdb.id, data: d }
  }
  // ③ 自动加载（loader ↔ map-load 有循环依赖，动态 import 解开）
  useMolStore.getState().appendLog('out', tt({ zh: `相位模型来源 ${pdbId} 未加载——自动从 RCSB 获取（密度图工作流）…`, en: `Phase-model source ${pdbId} not loaded — fetching from RCSB automatically (density map workflow)…` }))
  toast.info(tt({ zh: `正在自动加载结构 ${pdbId}`, en: `Auto-loading structure ${pdbId}` }), { description: tt({ zh: '密度图相位模型需要原子坐标，加载后自动继续计算', en: 'The density map phase model needs atomic coordinates; computation continues automatically after loading' }) })
  try {
    const { fetchPdbId } = await import('./loader')
    void fetchPdbId(pdbId)
  } catch {
    return null
  }
  const started = Date.now()
  const TIMEOUT = 45_000
  while (Date.now() - started < TIMEOUT) {
    await new Promise(r => setTimeout(r, 150))
    const st = useMolStore.getState()
    const hit = st.structures.find(x => x.meta.pdbId?.toUpperCase() === pdbId || x.name.toUpperCase() === pdbId)
    const d = hit ? dataRegistry.get(hit.id) : undefined
    if (hit && d) return { id: hit.id, data: d }
    // 加载已结束（成功/失败）但没有匹配结构 → 提前退出
    if (Date.now() - started > 1200 && !st.loading) break
  }
  return null
}

/** 从 RCSB 拉取结构因子并计算电子密度图（kind：2Fo−Fc 常规 / Fo−Fc 差图；look：会话恢复时的外观；structureId：相位模型来源，缺省活动结构） */
export async function fetchAndComputeMap(
  pdbIdRaw: string,
  kind: MapKind = '2fofc',
  look?: MapLook,
  structureId?: string,
): Promise<void> {
  const pdbId = pdbIdRaw.trim().toUpperCase()
  if (!/^[0-9][A-Z0-9]{3}$/.test(pdbId)) {
    toast.error(tt({ zh: `无效的 PDB 编号: "${pdbId}"`, en: `Invalid PDB ID: "${pdbId}"` }))
    return
  }
  const kindLabel = kind === 'fofc' ? tt({ zh: 'Fo−Fc 差图', en: 'Fo−Fc difference map' }) : '2Fo−Fc'
  useMapStore.getState().setComputing(true, tt({ zh: `正在获取 ${pdbId} 结构因子…`, en: `Fetching structure factors for ${pdbId}…` }))
  // 相位模型：显式指定 → 按编号匹配 → 自动加载（等待就绪）
  const phase = await resolvePhaseModel(pdbId, structureId)
  if (!phase) {
    useMapStore.getState().setComputing(false)
    toast.error(tt({ zh: `无法获得 ${pdbId} 的原子模型（相位来源）——自动加载失败，请先用 load ${pdbId} 加载后再试`, en: `Could not obtain the atomic model for ${pdbId} (phase source) — auto-load failed. Run load ${pdbId} first, then retry` }))
    useMolStore.getState().appendLog('err', tt({ zh: `密度图计算中止：无法获得 ${pdbId} 的原子模型（相位来源）`, en: `Density map computation aborted: could not obtain the atomic model for ${pdbId} (phase source)` }))
    return
  }
  const data = phase.data
  try {
    let text = ''
    let proxyErr: string | null = null
    try {
      const res = await apiFetch(`/api/sf/${pdbId}`)
      if (res.ok) {
        text = await res.text()
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        proxyErr = body.error || tt({ zh: `获取失败 (${res.status})`, en: `Fetch failed (${res.status})` })
        if (res.status === 400 || res.status === 404 || res.status === 413 || res.status === 422) {
          throw new Error(proxyErr)
        }
      }
    } catch (e) {
      if (proxyErr) throw e
      proxyErr = e instanceof Error ? e.message : String(e)
    }

    // 浏览器直连 CORS 容错（Node 服务端未继承系统代理导致 502/fetch failed 时自动兜底）
    if (!text || text.length < 200) {
      try {
        const r = await fetch(`https://files.rcsb.org/download/${pdbId}-sf.cif`, { mode: 'cors' })
        if (r.ok) {
          const body = await r.text()
          if (body && body.length >= 200 && body.includes('_refln')) {
            text = body
          }
        }
      } catch {
        // 保持原始 proxyErr
      }
    }

    if (!text || text.length < 200) {
      throw new Error(proxyErr || tt({ zh: '结构因子内容为空', en: 'Empty structure-factor response' }))
    }
    const t0 = performance.now()
    const model: ModelAtoms = {
      pos: data.atoms.positions,
      elements: data.atoms.elements,
      bfactors: data.atoms.bfactors,
      occupancies: data.atoms.occupancies,
      count: data.atoms.count,
    }
    const fallbackCell: CrystalCell | null = data.crystal ? { ...data.crystal } : null
    const fallbackSg = data.crystal?.spaceGroup ?? ''

    // —— Worker 路径（不阻塞 UI）；worker 不可用 → 主线程同步回退 ——
    let result: {
      grid: Float32Array; n: number; cell: CrystalCell; reflnCount: number
      mean: number; rms: number; min: number; max: number
    }
    let usedWorker = true
    useMapStore.getState().setComputing(true, tt({ zh: `FFT 合成 ${kindLabel}（Web Worker，页面可继续交互）…`, en: `FFT synthesis of ${kindLabel} (Web Worker — the page stays interactive)…` }))
    try {
      const r = await computeDensityViaWorker(text, kind, fallbackCell, fallbackSg, model)
      if (!r.grid || !r.cell) throw new Error(tt({ zh: '空结果', en: 'Empty result' }))
      result = { grid: r.grid, n: r.n, cell: r.cell, reflnCount: r.reflnCount, mean: r.mean, rms: r.rms, min: r.min, max: r.max }
    } catch (werr) {
      if (werr instanceof Error && (werr.message === 'worker-unavailable' || werr.message === 'worker-error')) {
        usedWorker = false
        // 主线程回退（罕见环境无 Worker；同步阻塞但结果一致）
        useMapStore.getState().setComputing(true, tt({ zh: `FFT 合成 ${kindLabel}（主线程回退）…`, en: `FFT synthesis of ${kindLabel} (main-thread fallback)…` }))
        await new Promise(r => setTimeout(r, 30))
        const sf = parseSfCif(text, useI18nStore.getState().locale)
        if (sf.error) throw new Error(sf.error)
        if (sf.reflns.length < 50) throw new Error(tt({ zh: `有效反射过少（${sf.reflns.length} 条）`, en: `Too few valid reflections (${sf.reflns.length})` }))
        const cell: CrystalCell | null = sf.cell ?? fallbackCell
        if (!cell) throw new Error(tt({ zh: '结构因子文件与结构均无晶胞信息', en: 'No unit-cell info in either the structure-factor file or the structure' }))
        const spaceGroup = sf.spaceGroup || fallbackSg || 'P 1'
        const r = computeDensityMap(sf.reflns, cell, spaceGroup, model, kind, useI18nStore.getState().locale)
        if (r.error) throw new Error(r.error)
        result = { grid: r.grid, n: r.n, cell: r.cell, reflnCount: sf.reflns.length, mean: r.mean, rms: r.rms, min: r.min, max: r.max }
      } else {
        throw werr
      }
    }
    const eng = engineRef.current
    if (!eng) throw new Error(tt({ zh: '渲染引擎未就绪', en: 'Render engine not ready' }))
    // 裁剪到结构包围盒 ±6 Å（全晶胞栅格 MC 三角形过多且噪声主导；小晶胞自动跳过裁剪）
    let grid = result.grid
    let dims: [number, number, number] = [result.n, result.n, result.n]
    let fracOrigin: [number, number, number] = [0, 0, 0]
    const cropped = cropGrid(result.grid, result.n, result.cell, data.bbox, 6)
    if (cropped) {
      grid = cropped.grid
      dims = cropped.dims
      // i0 可为负（跨胞界窗口）——分数原点直接取 i0/n，线性矩阵自然处理
      fracOrigin = [cropped.i0[0] / result.n, cropped.i0[1] / result.n, cropped.i0[2] / result.n]
    }
    eng.setDensityMap({
      name: `${pdbId} ${kindLabel}`,
      grid,
      dims,
      fracOrigin,
      fracStep: [1 / result.n, 1 / result.n, 1 / result.n],
      cell: result.cell,
      mean: result.mean, rms: result.rms, min: result.min, max: result.max,
      difference: kind === 'fofc',
      iso: look?.iso,
      isoNeg: look?.isoNeg,
      mode: look?.mode,
      color: look?.color,
      negColor: look?.negColor,
      opacity: look?.opacity,
      visible: look?.visible ?? true,
    })
    const ms = performance.now() - t0
    syncMapMirror('sf', ms, { pdbId, kind })
    const log = useMolStore.getState().appendLog
    if (kind === 'fofc') {
      log('out', tt({ zh: `Fo−Fc 差图就绪（${pdbId}）：${result.reflnCount.toLocaleString(loc())} 条反射 · 网格 ${cropped ? `${dims.join('×')}（自 ${result.n}³ 裁剪）` : `${result.n}³`} · ${ms.toFixed(0)} ms · 默认 ±3σ（绿=正峰 模型缺失 / 红=负峰 模型多余）`, en: `Fo−Fc difference map ready (${pdbId}): ${result.reflnCount.toLocaleString(loc())} reflections · grid ${cropped ? `${dims.join('×')} (cropped from ${result.n}³)` : `${result.n}³`} · ${ms.toFixed(0)} ms · default ±3σ (green = positive peak, model missing / red = negative peak, model redundant)` }))
    } else {
      log('out', tt({ zh: `电子密度图就绪（${pdbId} 2Fo−Fc）：${result.reflnCount.toLocaleString(loc())} 条反射 · 网格 ${cropped ? `${dims.join('×')}（自 ${result.n}³ 裁剪）` : `${result.n}³`} · ${ms.toFixed(0)} ms · 默认 2σ 等值面`, en: `Electron density map ready (${pdbId} 2Fo−Fc): ${result.reflnCount.toLocaleString(loc())} reflections · grid ${cropped ? `${dims.join('×')} (cropped from ${result.n}³)` : `${result.n}³`} · ${ms.toFixed(0)} ms · default 2σ isosurface` }))
    }
    log('out', tt({ zh: `密度合成于 ${usedWorker ? 'Web Worker（主线程零阻塞）' : '主线程回退'} 完成`, en: `Density synthesis completed on ${usedWorker ? 'Web Worker (zero main-thread blocking)' : 'main-thread fallback'}` }))
    toast.success(kind === 'fofc' ? tt({ zh: 'Fo−Fc 差图已合成', en: 'Fo−Fc difference map synthesized' }) : tt({ zh: '电子密度图已合成', en: 'Electron density map synthesized' }), {
      description: tt({ zh: `${pdbId} ${kindLabel} · ${result.reflnCount.toLocaleString(loc())} 反射 · ${result.n}³ 网格 · ${ms.toFixed(0)} ms${usedWorker ? ' · Worker' : ' · 主线程'}`, en: `${pdbId} ${kindLabel} · ${result.reflnCount.toLocaleString(loc())} reflections · ${result.n}³ grid · ${ms.toFixed(0)} ms${usedWorker ? ' · Worker' : ' · main thread'}` }),
    })
    // 视角不强制改动（用户可能在检查局部）；不 fitView
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    useMapStore.getState().setComputing(false)
    useMapStore.getState().setInfo(null)
    toast.error(tt({ zh: `密度图计算失败：${msg}`, en: `Density map computation failed: ${msg}` }))
    useMolStore.getState().appendLog('err', tt({ zh: `密度图计算失败：${msg}`, en: `Density map computation failed: ${msg}` }))
  }
}

export interface LoadMapBufferOptions {
  /** 显式整数体素下采样步长（1=原始分辨率，2/3/4=隔点采样） */
  downsample?: number
  /** 自动下采样单轴上限（默认 128；传 0 表示不限制） */
  maxDim?: number
  source?: 'file' | 'emdb'
  emdbId?: string
  emdbResolution?: number
  origDimsOverride?: [number, number, number]
  downsampleOverride?: number
  /** EMDB 推荐等值面绝对阈值（换算为 σ 级别应用） */
  recommendedContour?: number
  /** 关联拟合 PDB 提示 */
  fittedPdb?: string
  /** EMDB 条目标题 */
  emdbTitle?: string
}

/** 读取 CCP4/MRC 地图文件（ArrayBuffer）并安装为密度图层（默认对大体积 MRC 自动下采样至单轴 ≤128） */
export function loadMapBuffer(buffer: ArrayBuffer, name: string, opts?: LoadMapBufferOptions): void {
  const t0 = performance.now()
  const parseOpts = opts?.downsample
    ? { downsample: opts.downsample, allowTrailingBytes: true }
    : { maxDim: opts?.maxDim === 0 ? undefined : (opts?.maxDim ?? 128), allowTrailingBytes: true }
  const parsed = parseCcp4(buffer, parseOpts)
  if ('error' in parsed) {
    toast.error(tt({ zh: `地图文件解析失败：${parsed.error}`, en: `Map file parsing failed: ${parsed.error}` }))
    useMolStore.getState().appendLog('err', tt({ zh: `地图文件解析失败：${parsed.error}（${name}）`, en: `Map file parsing failed: ${parsed.error} (${name})` }))
    return
  }
  const eng = engineRef.current
  if (!eng) {
    toast.error(tt({ zh: '渲染引擎未就绪', en: 'Render engine not ready' }))
    return
  }
  eng.setDensityMap({
    name,
    grid: parsed.data,
    dims: parsed.dims,
    fracOrigin: parsed.fracOrigin,
    fracStep: parsed.fracStep,
    cell: { a: parsed.cell[0], b: parsed.cell[1], c: parsed.cell[2], alpha: parsed.cell[3], beta: parsed.cell[4], gamma: parsed.cell[5] },
    mean: parsed.mean, rms: parsed.rms, min: parsed.min, max: parsed.max,
  })
  // EMDB 推荐等值面阈值换算为 σ 并自动应用
  if (opts?.recommendedContour !== undefined && Number.isFinite(opts.recommendedContour) && parsed.rms > 1e-9) {
    const rawSigma = (opts.recommendedContour - parsed.mean) / parsed.rms
    if (Number.isFinite(rawSigma) && rawSigma >= 0.3 && rawSigma <= 12) {
      const clamped = Math.max(0.5, Math.min(8.0, Math.round(rawSigma * 20) / 20))
      eng.setMapAppearance({ iso: clamped })
    }
  }
  const ms = performance.now() - t0
  const effectiveDownsample = opts?.downsampleOverride ?? parsed.downsample
  const effectiveOrigDims = opts?.origDimsOverride ?? parsed.origDims
  const src = opts?.source ?? 'file'
  syncMapMirror(src, ms, {
    emdbId: opts?.emdbId,
    emdbResolution: opts?.emdbResolution,
    emdbPdb: opts?.fittedPdb,
    emdbTitle: opts?.emdbTitle,
    downsample: effectiveDownsample,
    origDims: effectiveOrigDims,
  })
  const dsTagZh = effectiveDownsample > 1
    ? `（自 ${effectiveOrigDims.join('×')} 按 ${effectiveDownsample}× 下采样）`
    : ''
  const dsTagEn = effectiveDownsample > 1
    ? ` (${effectiveDownsample}× downsampled from ${effectiveOrigDims.join('×')})`
    : ''
  const resTag = opts?.emdbResolution ? ` · ${opts.emdbResolution.toFixed(2)} Å` : ''
  const pdbHintZh = opts?.fittedPdb && !useMolStore.getState().structures.length
    ? ` · 提示：可运行 load ${opts.fittedPdb} 叠加拟合原子模型`
    : ''
  const pdbHintEn = opts?.fittedPdb && !useMolStore.getState().structures.length
    ? ` · Tip: run "load ${opts.fittedPdb}" to overlay the fitted atomic model`
    : ''
  useMolStore.getState().appendLog('out', tt({
    zh: `已加载密度图 ${name}${resTag}：${parsed.dims.join('×')} 体素${dsTagZh} · rms ${parsed.rms.toFixed(4)} · ${ms.toFixed(0)} ms${pdbHintZh}`,
    en: `Density map loaded: ${name}${resTag} · ${parsed.dims.join('×')} voxels${dsTagEn} · rms ${parsed.rms.toFixed(4)} · ${ms.toFixed(0)} ms${pdbHintEn}`,
  }))
  toast.success(tt({ zh: '密度图已加载', en: 'Density map loaded' }), {
    description: tt({
      zh: `${name}${resTag} · ${parsed.dims.join('×')} 体素${effectiveDownsample > 1 ? ` · ${effectiveDownsample}×下采样` : ''}`,
      en: `${name}${resTag} · ${parsed.dims.join('×')} voxels${effectiveDownsample > 1 ? ` · ${effectiveDownsample}× binned` : ''}`,
    }),
  })
}

/** 在线拉取 EMDB Cryo-EM 密度图（经 /api/emdb/[id] 代理，服务端自动 gunzip 并按体素下采样；withModel=true 时自动叠加关联拟合 PDB 模型） */
export async function fetchAndLoadEmdbMap(
  rawId: string,
  opts?: { maxDim?: number; stride?: number; withModel?: boolean },
): Promise<void> {
  const m = rawId.trim().toUpperCase().match(/^(?:EMD[-_:]?)?(\d{4,6})$/)
  if (!m) {
    toast.error(tt({ zh: `无效的 EMDB 编号：${rawId}（示例：EMD-8194）`, en: `Invalid EMDB ID: ${rawId} (e.g. EMD-8194)` }))
    return
  }
  const emdbId = `EMD-${m[1]}`
  const store = useMapStore.getState()
  if (store.computing) {
    toast.info(tt({ zh: '密度图加载或计算正在进行中，请稍候…', en: 'A density map load/computation is already running…' }))
    return
  }
  store.setComputing(true, tt({
    zh: `正在从 EMDB 拉取 ${emdbId} Cryo-EM 密度图并解压…`,
    en: `Fetching and decompressing ${emdbId} Cryo-EM map from EMDB…`,
  }))
  const qs = new URLSearchParams()
  if (opts?.stride && opts.stride >= 1) qs.set('stride', String(Math.floor(opts.stride)))
  else if (opts?.maxDim !== undefined) qs.set('maxDim', String(opts.maxDim))
  const url = `/api/emdb/${encodeURIComponent(emdbId)}${qs.toString() ? `?${qs.toString()}` : ''}`

  try {
    const res = await apiFetch(url)
    if (!res.ok) {
      let errMsg = `HTTP ${res.status}`
      try {
        const j = await res.json() as { error?: string }
        if (j.error) errMsg = j.error
      } catch { /* ignore */ }
      throw new Error(errMsg)
    }
    const origDimsHdr = res.headers.get('x-molvision-orig-dims')
    const dsHdr = res.headers.get('x-molvision-downsample')
    const contourHdr = res.headers.get('x-molvision-emdb-contour')
    const resHdr = res.headers.get('x-molvision-emdb-resolution')
    const pdbHdr = res.headers.get('x-molvision-emdb-pdb') ?? undefined
    const titleHdr = res.headers.get('x-molvision-emdb-title')

    let origDimsOverride: [number, number, number] | undefined
    if (origDimsHdr) {
      const parts = origDimsHdr.split(',').map(x => parseInt(x, 10))
      if (parts.length === 3 && parts.every(n => Number.isFinite(n) && n > 0)) {
        origDimsOverride = [parts[0], parts[1], parts[2]]
      }
    }
    const downsampleOverride = dsHdr && Number.isFinite(parseInt(dsHdr, 10)) ? parseInt(dsHdr, 10) : undefined
    const recommendedContour = contourHdr && Number.isFinite(parseFloat(contourHdr)) ? parseFloat(contourHdr) : undefined
    const emdbResolution = resHdr && Number.isFinite(parseFloat(resHdr)) ? parseFloat(resHdr) : undefined
    const emdbTitle = titleHdr ? decodeURIComponent(titleHdr) : undefined

    store.setComputing(true, tt({
      zh: `正在解析 ${emdbId} 体素网格并构建等值面…`,
      en: `Parsing ${emdbId} voxel grid and building isosurface…`,
    }))
    const buf = await res.arrayBuffer()
    loadMapBuffer(buf, emdbId, {
      downsample: 1,
      source: 'emdb',
      emdbId,
      emdbResolution,
      origDimsOverride,
      downsampleOverride,
      recommendedContour,
      fittedPdb: pdbHdr,
      emdbTitle,
    })
    if (opts?.withModel) {
      if (pdbHdr) {
        const alreadyLoaded = useMolStore.getState().structures.some(
          s => (s.meta.pdbId ?? '').toUpperCase() === pdbHdr.toUpperCase(),
        )
        if (alreadyLoaded) {
          useMolStore.getState().appendLog('out', tt({
            zh: `EMDB 关联拟合原子模型 ${pdbHdr} 已在场景中，直接叠加显示`,
            en: `EMDB fitted atomic model ${pdbHdr} is already loaded in the scene`,
          }))
        } else {
          useMolStore.getState().appendLog('out', tt({
            zh: `正在同步拉取 ${emdbId} 关联的拟合原子模型 ${pdbHdr} 并叠加…`,
            en: `Fetching and overlaying fitted atomic model ${pdbHdr} for ${emdbId}…`,
          }))
          const { fetchPdbId } = await import('./loader')
          void fetchPdbId(pdbHdr)
        }
      } else {
        useMolStore.getState().appendLog('out', tt({
          zh: `${emdbId} 在 EMDB 元数据中未关联拟合 PDB 原子模型，已仅加载密度图`,
          en: `No fitted PDB atomic model is linked to ${emdbId} in EMDB metadata; loaded density map only`,
        }))
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    useMapStore.getState().setComputing(false)
    toast.error(tt({ zh: `拉取 ${emdbId} 失败：${msg}`, en: `Failed to fetch ${emdbId}: ${msg}` }))
    useMolStore.getState().appendLog('err', tt({ zh: `拉取 ${emdbId} 失败：${msg}`, en: `Failed to fetch ${emdbId}: ${msg}` }))
  }
}

/** 移除密度图层 */
export function removeMap(): void {
  _diffBaseMapA = null
  _diffBaseMapB = null
  _locResMap = null
  useMapDiffStore.getState().setActiveDiff(null)
  useMapFilterStore.getState().resetCache()
  useLocResStore.getState().clear()
  engineRef.current?.removeDensityMap()
  useMapStore.getState().setInfo(null)
}

/** 上传第二张 MRC/CCP4 密度图并计算与当前图 A 的局部差分（Map A − Map B），自动切换为正绿/负红双等值面 */
export function loadAndComputeMapDiff(
  bufferB: ArrayBuffer,
  nameB: string,
  opts?: { normMode?: MapDiffNormMode; downsample?: number; maxDim?: number },
): { ok: true; message: string } | { ok: false; error: string } {
  const eng = engineRef.current
  if (!eng) return { ok: false, error: tt({ zh: '渲染引擎未就绪', en: 'Render engine not ready' }) }
  const curSnap = eng.getMapLayerSnapshot()
  if (!curSnap) {
    return { ok: false, error: tt({ zh: '请先加载基础密度图 A（EMDB 或本地 MRC/CCP4）', en: 'Load base density map A first (EMDB or local MRC/CCP4)' }) }
  }
  const baseSnap = _diffBaseMapA ?? curSnap
  const parseOpts = opts?.downsample
    ? { downsample: opts.downsample, allowTrailingBytes: true }
    : { maxDim: opts?.maxDim === 0 ? undefined : (opts?.maxDim ?? 128), allowTrailingBytes: true }
  const parsedB = parseCcp4(bufferB, parseOpts)
  if ('error' in parsedB) {
    const errMsg = tt({ zh: `对比图 B 解析失败：${parsedB.error}`, en: `Failed to parse map B: ${parsedB.error}` })
    toast.error(errMsg)
    return { ok: false, error: errMsg }
  }
  const normMode: MapDiffNormMode = opts?.normMode ?? useMapDiffStore.getState().normMode
  const diff = computeDifferenceMap(
    baseSnap,
    {
      name: nameB,
      grid: parsedB.data,
      dims: parsedB.dims,
      fracOrigin: parsedB.fracOrigin,
      fracStep: parsedB.fracStep,
      cell: {
        a: parsedB.cell[0], b: parsedB.cell[1], c: parsedB.cell[2],
        alpha: parsedB.cell[3], beta: parsedB.cell[4], gamma: parsedB.cell[5],
      },
      mean: parsedB.mean,
      rms: parsedB.rms,
    },
    { normMode },
  )
  if (!_diffBaseMapA) _diffBaseMapA = baseSnap
  _diffBaseMapB = {
    name: nameB,
    grid: parsedB.data,
    dims: parsedB.dims,
    fracOrigin: parsedB.fracOrigin,
    fracStep: parsedB.fracStep,
    cell: {
      a: parsedB.cell[0], b: parsedB.cell[1], c: parsedB.cell[2],
      alpha: parsedB.cell[3], beta: parsedB.cell[4], gamma: parsedB.cell[5],
    },
    mean: parsedB.mean,
    rms: parsedB.rms,
  }

  const diffName = `Diff: ${baseSnap.name} − ${nameB}`
  eng.setDensityMap({
    name: diffName,
    grid: diff.grid,
    dims: diff.dims,
    fracOrigin: diff.fracOrigin,
    fracStep: diff.fracStep,
    cell: diff.cell,
    mean: diff.mean,
    rms: diff.rms,
    min: diff.min,
    max: diff.max,
    difference: true,
    iso: 3.0,
    isoNeg: 3.0,
    mode: 'both',
    color: '#10b981',
    negColor: '#ef4444',
    opacity: 0.42,
    visible: true,
  })
  syncMapMirror('file', diff.ms)
  useMapDiffStore.getState().setActiveDiff({
    baseName: baseSnap.name,
    otherName: nameB,
    normMode,
    resampled: diff.resampled,
    overlapPct: diff.overlapPct,
    posPeakVoxels: diff.posPeakVoxels,
    negPeakVoxels: diff.negPeakVoxels,
    ms: diff.ms,
  })
  const msg = tt({
    zh: `Map Diff 完成（${diff.ms}ms，${normMode === 'zscore' ? 'Z-score' : 'Raw'}${diff.resampled ? '·重采样' : ''}·重合 ${diff.overlapPct}%）：+3σ ${diff.posPeakVoxels.toLocaleString()} 体素 / −3σ ${diff.negPeakVoxels.toLocaleString()} 体素`,
    en: `Map Diff (${diff.ms}ms, ${normMode === 'zscore' ? 'Z-score' : 'Raw'}${diff.resampled ? '·resampled' : ''}·overlap ${diff.overlapPct}%): +3σ ${diff.posPeakVoxels.toLocaleString()} vox / −3σ ${diff.negPeakVoxels.toLocaleString()} vox`,
  })
  useMolStore.getState().appendLog('out', msg)
  toast.success(msg)
  return { ok: true, message: msg }
}

/** 在当前激活的双图差分模式下切换归一化方式（Z-score σ / Raw）并立即重算 */
export function recomputeMapDiffNorm(
  normMode: MapDiffNormMode,
): { ok: true; message: string } | { ok: false; error: string } {
  useMapDiffStore.getState().setNormMode(normMode)
  const eng = engineRef.current
  if (!eng || !_diffBaseMapA || !_diffBaseMapB) {
    return {
      ok: true,
      message: tt({
        zh: `已将默认 Map Diff 归一化模式设为 ${normMode === 'zscore' ? 'Z-score σ' : 'Raw'}（上传对比图 B 时生效）`,
        en: `Default Map Diff mode set to ${normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (applies on next map B upload)`,
      }),
    }
  }
  const diff = computeDifferenceMap(_diffBaseMapA, _diffBaseMapB, { normMode })
  const diffName = `Diff: ${_diffBaseMapA.name} − ${_diffBaseMapB.name}`
  eng.setDensityMap({
    name: diffName,
    grid: diff.grid,
    dims: diff.dims,
    fracOrigin: diff.fracOrigin,
    fracStep: diff.fracStep,
    cell: diff.cell,
    mean: diff.mean,
    rms: diff.rms,
    min: diff.min,
    max: diff.max,
    difference: true,
    iso: 3.0,
    isoNeg: 3.0,
    mode: 'both',
    color: '#10b981',
    negColor: '#ef4444',
    opacity: 0.42,
    visible: true,
  })
  syncMapMirror('file', diff.ms)
  useMapDiffStore.getState().setActiveDiff({
    baseName: _diffBaseMapA.name,
    otherName: _diffBaseMapB.name,
    normMode,
    resampled: diff.resampled,
    overlapPct: diff.overlapPct,
    posPeakVoxels: diff.posPeakVoxels,
    negPeakVoxels: diff.negPeakVoxels,
    ms: diff.ms,
  })
  const msg = tt({
    zh: `Map Diff 已按 ${normMode === 'zscore' ? 'Z-score σ' : 'Raw'} 重算（${diff.ms}ms）：+3σ ${diff.posPeakVoxels.toLocaleString()} 体素 / −3σ ${diff.negPeakVoxels.toLocaleString()} 体素`,
    en: `Recomputed Map Diff in ${normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (${diff.ms}ms): +3σ ${diff.posPeakVoxels.toLocaleString()} vox / −3σ ${diff.negPeakVoxels.toLocaleString()} vox`,
  })
  useMolStore.getState().appendLog('out', msg)
  toast.success(msg)
  return { ok: true, message: msg }
}

/** 从双图差分模式一键还原基础密度图 A */
export function restoreBaseMapFromDiff(): boolean {
  const eng = engineRef.current
  if (!eng || !_diffBaseMapA) return false
  const a = _diffBaseMapA
  eng.setDensityMap({
    name: a.name,
    grid: a.grid,
    dims: a.dims,
    fracOrigin: a.fracOrigin,
    fracStep: a.fracStep,
    cell: a.cell,
    mean: a.mean,
    rms: a.rms,
    min: a.min,
    max: a.max,
    iso: a.iso,
    isoNeg: a.isoNeg,
    mode: a.mode,
    difference: a.difference,
    color: a.color,
    negColor: a.negColor,
    opacity: a.opacity,
    visible: a.visible,
  })
  _diffBaseMapA = null
  _diffBaseMapB = null
  useMapDiffStore.getState().setActiveDiff(null)
  syncMapMirror('file', 0)
  toast.success(tt({ zh: `已还原基础密度图：${a.name}`, en: `Restored base map: ${a.name}` }))
  return true
}

/** 密度图外观调整（面板/命令共用；差图模式 color=正峰色 negColor=负峰色，isoNeg=负峰独立 σ） */
export function setMapLook(patch: MapLook & { zoneRadius?: number }): void {
  engineRef.current?.setMapAppearance?.(patch)
  const eng = engineRef.current
  const info = eng?.getMapInfo()
  if (!info) return
  const cur = useMapStore.getState().info
  useMapStore.getState().setInfo({
    ...info,
    source: cur?.source ?? 'sf',
    ms: cur?.ms ?? 0,
    // 引擎不持有来源元信息——从当前镜像带过去（会话存档依赖）
    pdbId: cur?.pdbId,
    kind: cur?.kind,
    emdbId: cur?.emdbId,
    emdbResolution: cur?.emdbResolution,
    emdbPdb: cur?.emdbPdb,
    emdbTitle: cur?.emdbTitle,
    downsample: cur?.downsample,
    origDims: cur?.origDims,
  })
}

/** 按指定结构的原子索引设置密度图选区局部裁剪（Zone Carve），支持仅显示目标周围 radius Å 的网格与透明表面 */
export function setMapZoneFromIndices(
  structureId: string,
  indices: number[],
  radius: number,
  label: string,
): { ok: true; triangles: number; atomCount: number; radius: number } | { ok: false; error: string } {
  const eng = engineRef.current
  if (!eng || !eng.getMapInfo()) {
    return { ok: false, error: tt({ zh: '未加载电子密度图（请先加载 .mrc/.map/.ccp4 或 map fetch <PDB编号>）', en: 'No density map loaded (load a .mrc/.map/.ccp4 file or run "map fetch <PDB ID>" first)' }) }
  }
  const data = dataRegistry.get(structureId)
  if (!data || !indices.length) {
    return { ok: false, error: tt({ zh: '目标选区为空，无法执行密度裁剪', en: 'Target selection is empty; cannot carve density zone' }) }
  }
  const r = Math.max(1.0, Math.min(25.0, radius))
  const centers = new Float32Array(indices.length * 3)
  let valid = 0
  const pos = data.atoms.positions
  for (let i = 0; i < indices.length; i++) {
    const ai = indices[i]
    if (ai < 0 || ai >= data.atoms.count) continue
    centers[valid * 3] = pos[ai * 3]
    centers[valid * 3 + 1] = pos[ai * 3 + 1]
    centers[valid * 3 + 2] = pos[ai * 3 + 2]
    valid++
  }
  if (!valid) {
    return { ok: false, error: tt({ zh: '选区中未找到有效原子坐标', en: 'No valid atom coordinates in selection' }) }
  }
  const trimmed = valid === indices.length ? centers : centers.subarray(0, valid * 3)
  eng.setMapZone({ centers: trimmed, radius: r, label })
  const info = eng.getMapInfo()
  if (info) {
    const cur = useMapStore.getState().info
    useMapStore.getState().setInfo({
      ...info,
      source: cur?.source ?? 'sf',
      ms: cur?.ms ?? 0,
      pdbId: cur?.pdbId,
      kind: cur?.kind,
      emdbId: cur?.emdbId,
      emdbResolution: cur?.emdbResolution,
      emdbPdb: cur?.emdbPdb,
      emdbTitle: cur?.emdbTitle,
      downsample: cur?.downsample,
      origDims: cur?.origDims,
    })
  }
  return { ok: true, triangles: info?.triangles ?? 0, atomCount: valid, radius: r }
}

/** 清除密度图选区局部裁剪，恢复全图等值面 */
export function clearMapZone(): boolean {
  const eng = engineRef.current
  if (!eng || !eng.getMapInfo()) return false
  eng.setMapZone(null)
  const info = eng.getMapInfo()
  if (info) {
    const cur = useMapStore.getState().info
    useMapStore.getState().setInfo({
      ...info,
      source: cur?.source ?? 'sf',
      ms: cur?.ms ?? 0,
      pdbId: cur?.pdbId,
      kind: cur?.kind,
      emdbId: cur?.emdbId,
      emdbResolution: cur?.emdbResolution,
      emdbPdb: cur?.emdbPdb,
      emdbTitle: cur?.emdbTitle,
      downsample: cur?.downsample,
      origDims: cur?.origDims,
    })
  }
  return true
}

/**
 * ChimeraX 风格按模型/链/选区为密度图逐顶点着色（Color Zone）：
 * - mode='chain': 按模型链色逐顶点分色（自动排除水分子与氢原子，保留未建模区为 baseColor）
 * - mode='model': 同步模型当前主表示法着色方案（支持彩虹/pLDDT/疏水/静电势/自定义色等）
 * - mode='custom': 将指定选区周围 radius Å 的密度着为 color，其余保持 baseColor
 */
export function setMapColorZoneFromStructure(
  structureId: string,
  opts: {
    mode: 'chain' | 'model' | 'custom'
    indices?: number[]
    color?: string
    radius?: number
    baseColor?: string
    label?: string
  },
): { ok: true; atomCount: number; radius: number; label: string } | { ok: false; error: string } {
  const eng = engineRef.current
  const curInfo = eng?.getMapInfo()
  if (!eng || !curInfo) {
    return { ok: false, error: tt({ zh: '未加载电子密度图（请先加载 EMD-xxxxx 或 .mrc/.ccp4 文件）', en: 'No density map loaded (load an EMD-xxxxx or .mrc/.ccp4 file first)' }) }
  }
  if (curInfo.difference) {
    return { ok: false, error: tt({ zh: 'Color Zone 不适用于 Fo−Fc 差图（差图固定绿正/红负配色）', en: 'Color Zone does not apply to Fo−Fc difference maps' }) }
  }
  const data = dataRegistry.get(structureId)
  if (!data) {
    return { ok: false, error: tt({ zh: '未找到目标原子模型数据', en: 'Target atomic model data not found' }) }
  }
  const entry = useMolStore.getState().structures.find(s => s.id === structureId)
  const radius = Math.max(1.5, Math.min(15.0, opts.radius ?? 4.0))
  const baseColor = opts.baseColor ?? '#cbd5e1'

  let targetIndices: number[]
  if (opts.indices && opts.indices.length > 0) {
    targetIndices = opts.indices
  } else {
    targetIndices = []
    for (let i = 0; i < data.atoms.count; i++) {
      if (data.residues[data.atomResidue[i]]?.water) continue
      if (data.atoms.elements[i] === 'H') continue
      targetIndices.push(i)
    }
  }
  if (!targetIndices.length) {
    return { ok: false, error: tt({ zh: '目标模型中未找到有效非水重原子', en: 'No valid non-water heavy atoms found in target model' }) }
  }

  let atomRgb: Float32Array | null = null
  let customCol: THREE.Color | null = null
  if (opts.mode === 'custom') {
    customCol = new THREE.Color(opts.color ?? '#f59e0b')
  } else if (opts.mode === 'chain') {
    atomRgb = computeAtomColors(data, 'chain')
  } else {
    const mainRep = entry?.reps.find(r => r.visible) ?? entry?.reps[0]
    atomRgb = computeAtomColors(data, mainRep?.colorScheme ?? 'chain', {
      uniformColor: mainRep?.uniformColor,
    })
  }

  const n = targetIndices.length
  const centers = new Float32Array(n * 3)
  const colors = new Float32Array(n * 3)
  const pos = data.atoms.positions
  let valid = 0
  for (let k = 0; k < n; k++) {
    const ai = targetIndices[k]
    if (ai < 0 || ai >= data.atoms.count) continue
    centers[valid * 3] = pos[ai * 3]
    centers[valid * 3 + 1] = pos[ai * 3 + 1]
    centers[valid * 3 + 2] = pos[ai * 3 + 2]
    if (customCol) {
      colors[valid * 3] = customCol.r
      colors[valid * 3 + 1] = customCol.g
      colors[valid * 3 + 2] = customCol.b
    } else if (atomRgb) {
      colors[valid * 3] = atomRgb[ai * 3]
      colors[valid * 3 + 1] = atomRgb[ai * 3 + 1]
      colors[valid * 3 + 2] = atomRgb[ai * 3 + 2]
    }
    valid++
  }
  if (!valid) {
    return { ok: false, error: tt({ zh: '未找到有效原子坐标', en: 'No valid atom coordinates found' }) }
  }

  const chainCount = data.chains.length
  const label = opts.label ?? (
    opts.mode === 'chain'
      ? tt({ zh: `按链分色（${chainCount} 链）`, en: `By chain (${chainCount} chains)` })
      : opts.mode === 'model'
        ? tt({ zh: '同步模型着色', en: 'Match model colors' })
        : tt({ zh: '选区着色', en: 'Selection color' })
  )
  eng.setMapColorZone({
    centers: valid === n ? centers : centers.subarray(0, valid * 3),
    colors: valid === n ? colors : colors.subarray(0, valid * 3),
    radius,
    baseColor,
    label,
    mode: opts.mode,
  })
  const info = eng.getMapInfo()
  if (info) {
    const cur = useMapStore.getState().info
    useMapStore.getState().setInfo({
      ...info,
      source: cur?.source ?? 'sf',
      ms: cur?.ms ?? 0,
      pdbId: cur?.pdbId,
      kind: cur?.kind,
      emdbId: cur?.emdbId,
      emdbResolution: cur?.emdbResolution,
      emdbPdb: cur?.emdbPdb,
      emdbTitle: cur?.emdbTitle,
      downsample: cur?.downsample,
      origDims: cur?.origDims,
    })
  }
  return { ok: true, atomCount: valid, radius, label }
}

/** 清除密度图 Color Zone 逐顶点着色，恢复纯色渲染 */
export function clearMapColorZone(): boolean {
  const eng = engineRef.current
  if (!eng || !eng.getMapInfo()) return false
  eng.setMapColorZone(null)
  const info = eng.getMapInfo()
  if (info) {
    const cur = useMapStore.getState().info
    useMapStore.getState().setInfo({
      ...info,
      source: cur?.source ?? 'sf',
      ms: cur?.ms ?? 0,
      pdbId: cur?.pdbId,
      kind: cur?.kind,
      emdbId: cur?.emdbId,
      emdbResolution: cur?.emdbResolution,
      emdbPdb: cur?.emdbPdb,
      emdbTitle: cur?.emdbTitle,
      downsample: cur?.downsample,
      origDims: cur?.origDims,
    })
  }
  return true
}

const BACKBONE_ATOMS = new Set(['N', 'CA', 'C', 'O', 'P', "C4'", "O5'", "C3'", "O3'"])

/** 将指定结构的 3D 蛋白/分子表示法切换为密度拟合（mapfit）着色 */
export function applyMapFitColoring(structureId: string): boolean {
  const store = useMolStore.getState()
  const st = store.structures.find(s => s.id === structureId)
  if (!st) return false
  const targets = st.reps.filter(r => r.visible)
  if (targets.length > 0) {
    for (const rep of targets) {
      store.updateRep(structureId, rep.id, { colorScheme: 'mapfit' })
    }
  } else {
    store.applyColor('mapfit')
  }
  return true
}

/**
 * 残基级 Map-to-Model 电子密度拟合打分：
 * 对目标结构每个非水残基的重原子在当前密度图上做三线性 σ 采样，计算平均 σ、主链/侧链 σ 与 0–1 拟合优度，
 * 写入 data.mapFit（不破坏原始 B 因子 / pLDDT）与 useMapStore.fitReport，用于 3D 着色、SequenceBar 着色与弱密度定位。
 */
/** 切换当前结构的 3D 与序列条密度拟合着色指标（'sigma' | 'rscc'），无需重算体素相关性 */
export function setMapFitColorMetric(structureId: string, metric: 'sigma' | 'rscc'): boolean {
  const report = useMapStore.getState().fitReport
  const data = dataRegistry.get(structureId)
  if (!report || report.structureId !== structureId || !data) return false
  const atomMapFit = new Float32Array(data.atoms.count)
  atomMapFit.fill(Number.NaN)
  const src = metric === 'rscc' ? report.residueRscc : report.residueSigma
  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    const v = src[ri]
    for (let ai = r.start; ai < r.end; ai++) atomMapFit[ai] = v
  }
  data.mapFit = atomMapFit
  data.mapFitMode = metric
  const worstResidues = [...report.residues]
    .sort((a, b) => {
      if (a.outOfMap !== b.outOfMap) return a.outOfMap ? 1 : -1
      if (metric === 'rscc') {
        const av = Number.isFinite(a.rscc) ? a.rscc : -2
        const bv = Number.isFinite(b.rscc) ? b.rscc : -2
        return av - bv
      }
      return a.meanSigma - b.meanSigma
    })
    .slice(0, 60)
  useMapStore.getState().setFitReport({ ...report, colorMetric: metric, worstResidues })
  applyMapFitColoring(structureId)
  return true
}

export function evaluateMapModelFit(
  structureId: string,
  opts?: { weakThreshold?: number; applyColor?: boolean; colorMetric?: 'sigma' | 'rscc' },
): { ok: true; report: MapFitReport } | { ok: false; error: string } {
  const eng = engineRef.current
  const mapInfo = eng?.getMapInfo()
  if (!eng || !mapInfo) {
    return { ok: false, error: tt({ zh: '未加载电子密度图（请先加载 EMD-xxxxx 或 .mrc/.ccp4 文件）', en: 'No density map loaded (load an EMD-xxxxx or .mrc/.ccp4 file first)' }) }
  }
  const data = dataRegistry.get(structureId)
  if (!data) {
    return { ok: false, error: tt({ zh: '未找到目标原子模型数据', en: 'Target atomic model data not found' }) }
  }
  const t0 = performance.now()
  const atomSigmas = eng.sampleMapSigmaAtPoints(data.atoms.positions)
  if (!atomSigmas) {
    return { ok: false, error: tt({ zh: '密度图网格数据不可用', en: 'Density map grid data unavailable' }) }
  }
  const curMirror = useMapStore.getState().info
  const resHint = curMirror?.emdbResolution ?? data.meta.resolution ?? undefined
  const residueRscc = eng.computeResidueRscc(data.residues, data.atoms.positions, data.atoms.elements, resHint)
    ?? new Float32Array(data.residues.length).fill(Number.NaN)

  const isoRef = Math.max(0.5, mapInfo.iso)
  const weakThreshold = opts?.weakThreshold !== undefined && Number.isFinite(opts.weakThreshold)
    ? opts.weakThreshold
    : Math.round(Math.max(0.5, Math.min(1.0, isoRef * 0.65)) * 100) / 100
  const colorMetric: 'sigma' | 'rscc' = opts?.colorMetric ?? useMapStore.getState().fitReport?.colorMetric ?? 'sigma'

  const residueSigma = new Float32Array(data.residues.length)
  residueSigma.fill(Number.NaN)
  const atomMapFit = new Float32Array(data.atoms.count)
  atomMapFit.fill(Number.NaN)

  const residues: ResidueMapFit[] = []
  const inMapSigmas: number[] = []
  const validRsccs: number[] = []
  const rsccHistogram: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  let strongCount = 0
  let weakCount = 0
  let lowRsccCount = 0
  let outOfMapResidues = 0
  let sumMeanSigma = 0
  let sumRscc = 0
  let sumFitScore = 0

  const chainIndexMap = new Map<string, number>()
  data.chains.forEach((c, idx) => { if (!chainIndexMap.has(c.id)) chainIndexMap.set(c.id, idx) })
  const chainAcc = new Map<string, {
    total: number; inMap: number; strong: number; weak: number; lowRscc: number
    sumSigma: number; sumRscc: number; rsccCnt: number; sumFit: number
  }>()

  const denomAmp = Math.max(isoRef * 1.5, 1.5)
  const posCut = isoRef * 0.5

  for (let ri = 0; ri < data.residues.length; ri++) {
    const r = data.residues[ri]
    if (r.water) continue
    let heavyCount = 0
    let inMapCount = 0
    let posCount = 0
    let sum = 0
    let minS = Infinity
    let bbSum = 0
    let bbCount = 0
    let scSum = 0
    let scCount = 0

    for (let ai = r.start; ai < r.end; ai++) {
      if (data.atoms.elements[ai] === 'H') continue
      heavyCount++
      const s = atomSigmas[ai]
      if (!Number.isFinite(s)) continue
      inMapCount++
      sum += s
      if (s < minS) minS = s
      if (s >= posCut) posCount++
      const aname = data.atoms.names[ai].trim()
      if (BACKBONE_ATOMS.has(aname)) {
        bbSum += s
        bbCount++
      } else {
        scSum += s
        scCount++
      }
    }
    if (heavyCount === 0) continue

    const outOfMap = inMapCount === 0
    const meanSigma = outOfMap ? Number.NaN : sum / inMapCount
    const minSigma = outOfMap ? Number.NaN : minS
    const rscc = outOfMap ? Number.NaN : residueRscc[ri]
    const backboneSigma = bbCount > 0 ? bbSum / bbCount : Number.NaN
    const sidechainSigma = scCount > 0 ? scSum / scCount : Number.NaN
    const ampTerm = outOfMap ? 0 : Math.max(0, Math.min(1, meanSigma / denomAmp))
    const covTerm = outOfMap ? 0 : posCount / heavyCount
    const fitScore = outOfMap
      ? 0
      : Number.isFinite(rscc)
        ? Math.max(0, Math.min(1, 0.45 * ampTerm + 0.35 * Math.max(0, Math.min(1, (rscc - 0.1) / 0.8)) + 0.20 * covTerm))
        : Math.max(0, Math.min(1, 0.65 * ampTerm + 0.35 * covTerm))
    const isWeak = !outOfMap && meanSigma < weakThreshold
    const isLowRscc = Number.isFinite(rscc) && rscc < 0.6

    residueSigma[ri] = meanSigma
    const paintVal = colorMetric === 'rscc' ? rscc : meanSigma
    for (let ai = r.start; ai < r.end; ai++) {
      atomMapFit[ai] = paintVal
    }

    let acc = chainAcc.get(r.chainId)
    if (!acc) {
      acc = { total: 0, inMap: 0, strong: 0, weak: 0, lowRscc: 0, sumSigma: 0, sumRscc: 0, rsccCnt: 0, sumFit: 0 }
      chainAcc.set(r.chainId, acc)
    }
    acc.total++
    acc.sumFit += fitScore

    if (outOfMap) {
      outOfMapResidues++
    } else {
      inMapSigmas.push(meanSigma)
      sumMeanSigma += meanSigma
      acc.inMap++
      acc.sumSigma += meanSigma
      if (meanSigma >= isoRef) { strongCount++; acc.strong++ }
      if (isWeak) { weakCount++; acc.weak++ }
      if (Number.isFinite(rscc)) {
        validRsccs.push(rscc)
        sumRscc += rscc
        acc.sumRscc += rscc
        acc.rsccCnt++
        if (isLowRscc) { lowRsccCount++; acc.lowRscc++ }
        if (rscc < 0.4) rsccHistogram[0]++
        else if (rscc < 0.6) rsccHistogram[1]++
        else if (rscc < 0.75) rsccHistogram[2]++
        else if (rscc < 0.85) rsccHistogram[3]++
        else rsccHistogram[4]++
      }
    }
    sumFitScore += fitScore

    residues.push({
      resIdx: ri,
      chainId: r.chainId,
      resName: r.resName,
      resSeq: r.resSeq,
      iCode: r.iCode,
      polymer: r.polymer,
      meanSigma,
      minSigma,
      rscc,
      backboneSigma,
      sidechainSigma,
      fitScore,
      heavyCount,
      inMapCount,
      isWeak,
      outOfMap,
    })
  }

  data.mapFit = atomMapFit
  data.mapFitMode = colorMetric

  const inMapResidues = inMapSigmas.length
  const sortedSigmas = [...inMapSigmas].sort((a, b) => a - b)
  const medianSigma = sortedSigmas.length > 0
    ? sortedSigmas[Math.floor(sortedSigmas.length / 2)]
    : Number.NaN
  const overallMeanSigma = inMapResidues > 0 ? sumMeanSigma / inMapResidues : Number.NaN
  const sortedRsccs = [...validRsccs].sort((a, b) => a - b)
  const medianRscc = sortedRsccs.length > 0
    ? sortedRsccs[Math.floor(sortedRsccs.length / 2)]
    : Number.NaN
  const overallMeanRscc = validRsccs.length > 0 ? sumRscc / validRsccs.length : Number.NaN
  const overallFitScore = residues.length > 0 ? sumFitScore / residues.length : 0

  const chainStats: ChainMapFitStat[] = Array.from(chainAcc.entries()).map(([cid, a]) => {
    const cIdx = chainIndexMap.get(cid) ?? 0
    return {
      chainId: cid,
      color: '#' + chainColor(cIdx).getHexString(),
      totalResidues: a.total,
      inMapResidues: a.inMap,
      strongCount: a.strong,
      weakCount: a.weak,
      lowRsccCount: a.lowRscc,
      meanSigma: a.inMap > 0 ? a.sumSigma / a.inMap : Number.NaN,
      meanRscc: a.rsccCnt > 0 ? a.sumRscc / a.rsccCnt : Number.NaN,
      meanFitScore: a.total > 0 ? a.sumFit / a.total : 0,
    }
  })

  const worstResidues = [...residues]
    .sort((a, b) => {
      if (a.outOfMap !== b.outOfMap) return a.outOfMap ? 1 : -1
      if (colorMetric === 'rscc') {
        const av = Number.isFinite(a.rscc) ? a.rscc : -2
        const bv = Number.isFinite(b.rscc) ? b.rscc : -2
        return av - bv
      }
      return a.meanSigma - b.meanSigma
    })
    .slice(0, 60)

  const report: MapFitReport = {
    structureId,
    structureName: data.name,
    mapName: mapInfo.name,
    isoRef,
    weakThreshold,
    colorMetric,
    totalResidues: residues.length,
    inMapResidues,
    outOfMapResidues,
    weakCount,
    lowRsccCount,
    strongCount,
    overallMeanSigma,
    medianSigma,
    overallMeanRscc,
    medianRscc,
    overallFitScore,
    rsccHistogram,
    chainStats,
    residueSigma,
    residueRscc,
    residues,
    worstResidues,
    ms: Math.round(performance.now() - t0),
  }

  useMapStore.getState().setFitReport(report)
  if (opts?.applyColor !== false) {
    applyMapFitColoring(structureId)
  }
  return { ok: true, report }
}

/** 清除当前 Map-to-Model 拟合打分结果 */
export function clearMapFit(): void {
  const report = useMapStore.getState().fitReport
  if (report) {
    const data = dataRegistry.get(report.structureId)
    if (data) {
      delete data.mapFit
      delete data.mapFitMode
    }
  }
  useMapStore.getState().setFitReport(null)
}

/** 将当前残基级 Map-to-Model 电子密度拟合打分报告导出为标准 CSV 文件（UTF-8 BOM，兼容 Excel 与 pandas） */
export function exportMapFitCsv(
  report?: MapFitReport | null,
  opts?: { rsccCutoff?: number },
): { ok: true; filename: string; rows: number } | { ok: false; error: string } {
  const rep = report ?? useMapStore.getState().fitReport
  if (!rep || !rep.residues.length) {
    return { ok: false, error: tt({ zh: '暂无可导出的密度拟合打分结果，请先运行拟合打分', en: 'No map-to-model fit scores to export; run fit scoring first' }) }
  }
  const rsccCutoff = opts?.rsccCutoff ?? 0.6
  const fmt = (v: number, digits = 3) => (Number.isFinite(v) ? v.toFixed(digits) : '')
  const esc = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)

  const header = 'chain,res_name,res_seq,icode,type,mean_sigma,min_sigma,rscc,backbone_sigma,sidechain_sigma,fit_score,heavy_atoms,in_map_atoms,status'
  const lines = [header]
  for (const r of rep.residues) {
    const lowRscc = !r.outOfMap && Number.isFinite(r.rscc) && r.rscc < rsccCutoff
    const status = r.outOfMap
      ? 'out_of_map'
      : r.isWeak && lowRscc
        ? 'weak_and_low_rscc'
        : r.isWeak
          ? 'weak_sigma'
          : lowRscc
            ? 'low_rscc'
            : 'ok'
    lines.push([
      esc(r.chainId || ''),
      esc(r.resName),
      String(r.resSeq),
      esc(r.iCode || ''),
      r.polymer ? 'polymer' : 'ligand',
      fmt(r.meanSigma, 3),
      fmt(r.minSigma, 3),
      fmt(r.rscc, 4),
      fmt(r.backboneSigma, 3),
      fmt(r.sidechainSigma, 3),
      fmt(r.fitScore, 4),
      String(r.heavyCount),
      String(r.inMapCount),
      status,
    ].join(','))
  }

  const safeStruct = rep.structureName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_|_$/g, '') || 'model'
  const safeMap = rep.mapName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_|_$/g, '') || 'map'
  const filename = `${safeStruct}_${safeMap}_mapfit.csv`

  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const blob = new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return { ok: true, filename, rows: rep.residues.length }
}

/** 缓存当前加载的局部分辨率图（支持无重载调整 Å 范围与色带） */
let _locResMap: LocResMapData | null = null

/** 上传局部分辨率图（locres.mrc / .ccp4）并按局部分辨率（Å）给主密度图等值面逐顶点上色 */
export function loadLocalResolutionMap(
  buffer: ArrayBuffer,
  name: string,
  opts?: { minA?: number; maxA?: number; palette?: LocResPalette; downsample?: number; maxDim?: number },
): { ok: true; message: string } | { ok: false; error: string } {
  const eng = engineRef.current
  if (!eng || !eng.getMapInfo()) {
    return { ok: false, error: tt({ zh: '请先加载主 Cryo-EM 密度图，再上传局部分辨率图', en: 'Load a primary Cryo-EM density map first before applying a local resolution map' }) }
  }
  const info = eng.getMapInfo()
  if (info?.difference) {
    return { ok: false, error: tt({ zh: '差分图模式暂不支持局部分辨率着色，请先还原主密度图', en: 'Local resolution coloring is unavailable in difference-map mode — restore the primary map first' }) }
  }
  useLocResStore.getState().set({ busy: true, error: null })
  try {
    const parseOpts = opts?.downsample
      ? { downsample: opts.downsample, allowTrailingBytes: true }
      : { maxDim: opts?.maxDim === 0 ? undefined : (opts?.maxDim ?? 160), allowTrailingBytes: true }
    const parsed = parseCcp4(buffer, parseOpts)
    if ('error' in parsed) throw new Error(parsed.error)
    const lrMap = buildLocResMapData(parsed, name)
    _locResMap = lrMap
    const prev = useLocResStore.getState()
    const minA = opts?.minA ?? lrMap.p5A
    const maxA = opts?.maxA ?? lrMap.p95A
    const palette = opts?.palette ?? prev.palette
    eng.setMapLocalResolution({ map: lrMap, minA, maxA, palette })
    useLocResStore.getState().set({
      active: true,
      busy: false,
      error: null,
      mapName: name,
      minA,
      maxA,
      p5A: lrMap.p5A,
      p95A: lrMap.p95A,
      meanA: lrMap.meanA,
      validVoxels: lrMap.validVoxels,
      palette,
    })
    const msg = tt({
      zh: `局部分辨率着色已应用（${name}：均值 ${lrMap.meanA} Å，色条 ${minA}–${maxA} Å）`,
      en: `Local resolution coloring applied (${name}: mean ${lrMap.meanA} Å, scale ${minA}–${maxA} Å)`,
    })
    return { ok: true, message: msg }
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e)
    useLocResStore.getState().set({ busy: false, error: err })
    return { ok: false, error: err }
  }
}

/** 实时更新局部分辨率着色的分辨率范围（Å）或色带（无需重读文件） */
export function updateLocalResolutionStyle(patch: {
  minA?: number
  maxA?: number
  palette?: LocResPalette
}): boolean {
  const eng = engineRef.current
  if (!eng || !_locResMap) return false
  const cur = useLocResStore.getState()
  const minA = Math.max(0.5, patch.minA ?? cur.minA)
  const maxA = Math.max(minA + 0.1, patch.maxA ?? cur.maxA)
  const palette = patch.palette ?? cur.palette
  eng.setMapLocalResolution({ map: _locResMap, minA, maxA, palette })
  useLocResStore.getState().set({ active: true, minA, maxA, palette })
  return true
}

/** 清除局部分辨率图着色，恢复主密度图原色 */
export function clearLocalResolutionMap(): boolean {
  const eng = engineRef.current
  _locResMap = null
  useLocResStore.getState().clear()
  if (!eng || !eng.getMapInfo()) return false
  eng.setMapLocalResolution(null)
  return true
}

/** 获取当前已加载的局部分辨率体素数据（供 4 面板出版级 SVG 直方图使用） */
export function getActiveLocResMapData(): LocResMapData | null {
  return _locResMap
}

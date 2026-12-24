// Cryo-EM / X-ray 电子密度图命令域：map / volume / fitinmap
import { useMolStore, engineRef, dataRegistry, buildNamedMasks } from '../store'
import { evaluateSelection, maskToIndices } from '../selection'
import { fetchAndComputeMap, fetchAndLoadEmdbMap, removeMap, setMapLook, setMapZoneFromIndices, clearMapZone, setMapColorZoneFromStructure, clearMapColorZone, evaluateMapModelFit, setMapFitColorMetric, clearMapFit, exportMapFitCsv, restoreBaseMapFromDiff, recomputeMapDiffNorm, updateLocalResolutionStyle, clearLocalResolutionMap } from '../map-load'
import { useMapDiffStore } from '../map-diff'
import { useMapStore } from '../map-store'
import { useLocResStore, type LocResPalette } from '../locres'
import { runFitInMap, useFitInMapStore, runLocalRealSpaceFit, revertLocalRealSpaceFit } from '../fit-in-map'
import { parseCssColor } from '../colors'
import { tt, loc } from '@/i18n'
import { clampNum, type CommandContext } from './types'

const MAP_CMDS = new Set(['map', 'volume', 'vol', 'fitinmap'])

export function tryRunMapCommand(ctx: CommandContext): boolean {
  if (!MAP_CMDS.has(ctx.cmd)) return false
  const { input, parts, cmd, ok, err } = ctx
  const runCommand = ctx.runCommand ?? (() => {})
  const run = (): void => {
  if (cmd === 'map') {
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'emdb' || ((sub === 'fetch' || sub === 'load') && parts[2] && /^emd[-_:]?\d{4,6}$/i.test(parts[2]))) {
      const emdbArg = parts[2]
      if (!emdbArg || !/^(?:emd[-_:]?)?\d{4,6}$/i.test(emdbArg)) {
        return err(tt({ zh: '用法：map emdb <EMD-xxxxx> [步长 2-8 | full] [withmodel]（如 map emdb EMD-8194 withmodel）', en: 'Usage: map emdb <EMD-xxxxx> [stride 2-8 | full] [withmodel] (e.g. map emdb EMD-8194 withmodel)' }))
      }
      const flags = parts.slice(3).map(s => s.toLowerCase())
      let opts: { maxDim?: number; stride?: number; withModel?: boolean } = { maxDim: 128 }
      let stepDescZh = '自动下采样 ≤128³'
      let stepDescEn = 'auto binning ≤128³'
      for (const tok of flags) {
        if (tok === 'withmodel' || tok === 'with_model' || tok === 'model' || tok === '+model' || tok === 'pdb') {
          opts.withModel = true
        } else if (tok === 'full' || tok === 'raw' || tok === '1' || tok === '1x') {
          opts.maxDim = 0
          delete opts.stride
          stepDescZh = '全分辨率 1×'
          stepDescEn = 'full resolution 1×'
        } else if (/^[2-8]x?$/.test(tok)) {
          const s = parseInt(tok, 10)
          opts.stride = s
          delete opts.maxDim
          stepDescZh = `${s}× 下采样`
          stepDescEn = `${s}× downsampling`
        }
      }
      const normEmdb = emdbArg.toUpperCase().replace(/^(?:EMD[-_:]?)?/, 'EMD-')
      void fetchAndLoadEmdbMap(normEmdb, opts)
      return ok(tt({
        zh: `正在从 EMDB 在线拉取 ${normEmdb} Cryo-EM 密度图（${stepDescZh}${opts.withModel ? ' · 同步叠加拟合 PDB' : ''}）…`,
        en: `Fetching ${normEmdb} Cryo-EM map from EMDB (${stepDescEn}${opts.withModel ? ' · overlaying fitted PDB' : ''})…`,
      }))
    }
    const isFofc = sub === 'fofc' || sub === 'diff' || sub === 'difference'
    if (sub === 'fetch' || sub === 'load' || sub === 'calc' || sub === 'compute' || isFofc) {
      const idArg = isFofc ? parts[2] : parts[2]
      // 幂等：同编号同类型的图已加载且引擎图层仍在 → 跳过重新计算（演示可安全重放）。
      // 引擎侧必须同时确认（Fast Refresh/引擎重建会丢图层而镜像残留——此时应走重算恢复）
      const wantId = (idArg ?? useMolStore.getState().structures.find(x => x.id === useMolStore.getState().activeId)?.meta.pdbId ?? '').toUpperCase()
      const wantKind = isFofc ? 'fofc' : '2fofc'
      const cur = useMapStore.getState()
      if (wantId && !cur.computing && engineRef.current?.getMapInfo() && cur.info?.source === 'sf' && cur.info.pdbId === wantId && cur.info.kind === wantKind) {
        if (!cur.info.visible) setMapLook({ visible: true })
        return ok(tt({ zh: `密度图 ${wantId} ${isFofc ? 'Fo−Fc 差图' : '2Fo−Fc'} 已在场景中——跳过重复计算（map off 后可重新计算）`, en: `Map ${wantId} ${isFofc ? 'Fo−Fc difference map' : '2Fo−Fc'} already in the scene — skipping recompute (map off then re-run to recompute)` }))
      }
      if (idArg && /^[0-9][a-z0-9]{3}$/i.test(idArg)) {
        void fetchAndComputeMap(idArg, isFofc ? 'fofc' : '2fofc')
        return ok(isFofc
          ? tt({ zh: `正在获取 ${idArg.toUpperCase()} 结构因子并合成 Fo−Fc 差图（±σ 正绿/负红；未加载的结构会自动获取作为相位模型）…`, en: `Fetching ${idArg.toUpperCase()} structure factors and building the Fo−Fc difference map (±σ, positive green/negative red; an unloaded structure is auto-fetched as the phase model)…` })
          : tt({ zh: `正在获取 ${idArg.toUpperCase()} 结构因子并合成 2Fo−Fc 密度图（模型相位 + 3D FFT；未加载的结构会自动获取）…`, en: `Fetching ${idArg.toUpperCase()} structure factors and building the 2Fo−Fc map (model phases + 3D FFT; an unloaded structure is auto-fetched)…` }))
      }
      const s = useMolStore.getState()
      const pid = s.structures.find(x => x.id === s.activeId)?.meta.pdbId
      if (!pid) return err(tt({ zh: '用法：map fetch <PDB编号> | map fofc <PDB编号>（结构未加载时将自动从 RCSB 获取作为相位模型）', en: 'Usage: map fetch <PDB ID> | map fofc <PDB ID> (an unloaded structure is auto-fetched from RCSB as the phase model)' }))
      void fetchAndComputeMap(pid, isFofc ? 'fofc' : '2fofc')
      return ok(tt({ zh: `正在获取 ${pid} 结构因子并合成 ${isFofc ? 'Fo−Fc 差图' : '2Fo−Fc 密度图'}…`, en: `Fetching ${pid} structure factors and building the ${isFofc ? 'Fo−Fc difference map' : '2Fo−Fc map'}…` }))
    }
    if (sub === 'isolevel' || sub === 'iso' || sub === 'level') {
      // map isolevel <σ>（差图同时设正负）| map isolevel pos <σ> / neg <σ>（差图独立正负峰）
      const sideArg = (parts[2] ?? '').toLowerCase()
      const isPos = sideArg === 'pos' || sideArg === 'positive' || sideArg === '+'
      const isNeg = sideArg === 'neg' || sideArg === 'negative' || sideArg === '-'
      const v = parseFloat(isPos || isNeg ? (parts[3] ?? '') : (parts[2] ?? ''))
      if (isNaN(v) || v < 0.2 || v > 8) {
        return err(tt({ zh: '用法：map isolevel <σ 0.2-8>；差图可分开设置：map isolevel pos 3 / map isolevel neg 2.5', en: 'Usage: map isolevel <σ 0.2-8>; difference maps allow separate levels: map isolevel pos 3 / map isolevel neg 2.5' }))
      }
      const info = engineRef.current?.getMapInfo()
      if (isPos || isNeg) {
        if (!info) return err(tt({ zh: '未加载密度图（map fetch <编号> / map fofc <编号>）', en: 'No map loaded (map fetch <ID> / map fofc <ID>)' }))
        if (!info.difference) return err(tt({ zh: '正/负峰独立级别仅适用于 Fo−Fc 差图（map fofc <编号>）', en: 'Separate pos/neg levels only apply to Fo−Fc difference maps (map fofc <ID>)' }))
        setMapLook(isPos ? { iso: v } : { isoNeg: v })
        return ok(isPos
          ? tt({ zh: `差图正峰（绿）等值面 → +${v} σ`, en: `Difference map positive peak (green) isosurface → +${v} σ` })
          : tt({ zh: `差图负峰（红）等值面 → −${v} σ`, en: `Difference map negative peak (red) isosurface → −${v} σ` }))
      }
      setMapLook({ iso: v, isoNeg: v })
      return info?.difference
        ? ok(tt({ zh: `差图等值面级别 → ±${v} σ（可用 map isolevel pos/neg 分开调整正负峰）`, en: `Difference map isosurface level → ±${v} σ (map isolevel pos/neg adjusts peaks separately)` }))
        : ok(tt({ zh: `等值面级别 → ${v} σ（1σ≈噪声基准，1.5-2σ 常规骨架）`, en: `Isosurface level → ${v} σ (1σ ≈ noise baseline, 1.5–2σ for the usual backbone)` }))
    }
    if (sub === 'mesh') { setMapLook({ mode: 'mesh' }); return ok(tt({ zh: '密度图切换为网格 isomesh', en: 'Map switched to mesh (isomesh)' })) }
    if (sub === 'surface') { setMapLook({ mode: 'surface' }); return ok(tt({ zh: '密度图切换为实体面 isosurface', en: 'Map switched to solid surface (isosurface)' })) }
    if (sub === 'both') { setMapLook({ mode: 'both' }); return ok(tt({ zh: '密度图切换为网格+面叠加', en: 'Map switched to mesh + surface overlay' })) }
    if (sub === 'dual' || sub === 'nested' || sub === 'envelope') {
      const info = engineRef.current?.getMapInfo()
      if (!info) return err(tt({ zh: '未加载密度图（请先运行 load EMD-8194 或导入 .mrc/.ccp4 文件）', en: 'No density map loaded (run "load EMD-8194" or import a .mrc/.ccp4 file first)' }))
      if (info.difference) return err(tt({ zh: '双层嵌套等值面不适用于 Fo−Fc 差图（差图请用 map isolevel pos/neg）', en: 'Dual nested contours do not apply to Fo−Fc difference maps (use "map isolevel pos/neg" instead)' }))
      const a1 = (parts[2] ?? '').toLowerCase()
      if (a1 === 'off' || a1 === 'false' || a1 === '0' || a1 === 'clear') {
        setMapLook({ dualContour: false, opacity: 0.38 })
        return ok(tt({ zh: '已关闭双层嵌套等值面，恢复单层密度显示', en: 'Dual nested contours disabled; restored single-level map' }))
      }
      const n1 = parseFloat(parts[2] ?? '')
      const n2 = parseFloat(parts[3] ?? '')
      const n3 = parseFloat(parts[4] ?? '')
      if (!isNaN(n1) && !isNaN(n2)) {
        const low = clampNum(Math.min(n1, n2), 0.2, 6.0, 0.8)
        const high = clampNum(Math.max(n1, n2), 0.3, 8.0, 2.5)
        const outOp = !isNaN(n3) ? clampNum(n3, 0.05, 0.65, 0.18) : info.outerOpacity
        setMapLook({ dualContour: true, mode: 'surface', iso: high, outerIso: low, opacity: 0.95, outerOpacity: outOp })
        return ok(tt({
          zh: `已开启双层嵌套等值面：核心实心 ${high.toFixed(2)} σ + 半透明外包络 ${low.toFixed(2)} σ（不透明度 ${Math.round(outOp * 100)}%；map dual off 关闭）`,
          en: `Dual nested contours enabled: solid core ${high.toFixed(2)} σ + translucent envelope ${low.toFixed(2)} σ (${Math.round(outOp * 100)}% opacity; "map dual off" to disable)`,
        }))
      }
      if (!a1 || a1 === 'on' || a1 === 'true') {
        const autoOuter = Math.max(0.3, Math.round(Math.min(info.iso * 0.5, Math.max(0.3, info.iso - 0.8)) * 20) / 20)
        const outer = info.outerIso < info.iso ? info.outerIso : autoOuter
        setMapLook({ dualContour: true, mode: 'surface', opacity: 0.95, outerIso: outer, outerOpacity: info.outerOpacity || 0.18 })
        return ok(tt({
          zh: `已开启双层嵌套等值面：核心实心 ${info.iso.toFixed(2)} σ + 半透明外包络 ${outer.toFixed(2)} σ（可用 map dual <低σ> <高σ> [不透明度] 自定义）`,
          en: `Dual nested contours enabled: solid core ${info.iso.toFixed(2)} σ + translucent envelope ${outer.toFixed(2)} σ (customize via "map dual <lowσ> <highσ> [opacity]")`,
        }))
      }
      return err(tt({ zh: '用法：map dual [on|off|<低σ> <高σ> [外不透明度]]（如 map dual 0.8 2.5 / map dual 1.0 3.0 0.2）', en: 'Usage: map dual [on|off|<lowσ> <highσ> [outerOpacity]] (e.g. map dual 0.8 2.5 / map dual 1.0 3.0 0.2)' }))
    }
    if (
      sub === 'colorzone' || sub === 'color_zone' || sub === 'cz' ||
      (sub === 'color' && (parts[2] ?? '').toLowerCase() === 'zone')
    ) {
      const rest = input
        .slice(parts[0].length)
        .trim()
        .replace(/^(?:colorzone|color_zone|cz|color\s+zone)\s*/i, '')
        .trim()
      if (/^(off|clear|none|reset)$/i.test(rest)) {
        if (!clearMapColorZone()) return err(tt({ zh: '未加载密度图', en: 'No density map loaded' }))
        return ok(tt({ zh: '已清除 Color Zone 分色，恢复纯色密度图', en: 'Cleared Color Zone; restored uniform map color' }))
      }
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '未加载原子模型（请先 load <PDB编号> 或 load EMD-xxxxx withmodel）', en: 'No atomic model loaded (run "load <PDB ID>" or "load EMD-xxxxx withmodel" first)' }))

      let radius = 4.0
      let work = rest
      const rangeMatch = work.match(/\b(?:range|radius|distance)\s+([\d.]+)\s*$/i)
      if (rangeMatch) {
        radius = clampNum(parseFloat(rangeMatch[1]), 1.5, 15.0, 4.0)
        work = work.slice(0, rangeMatch.index).trim()
      } else {
        const tailNum = work.match(/(?:^|\s)([\d.]+)\s*$/)
        if (tailNum) {
          const parsedR = parseFloat(tailNum[1])
          if (!isNaN(parsedR)) {
            radius = clampNum(parsedR, 1.5, 15.0, 4.0)
            work = work.slice(0, tailNum.index).trim()
          }
        }
      }
      work = work.replace(/,\s*$/, '').trim()

      // 空参数或 chain → 一键按链分色；model → 同步模型当前着色
      if (!work || /^(chain|chains|bychain)$/i.test(work)) {
        const r = setMapColorZoneFromStructure(sid, { mode: 'chain', radius })
        if (!r.ok) return err(r.error)
        return ok(tt({
          zh: `密度图已按模型链逐顶点着色：${r.label} · 半径 ${r.radius.toFixed(1)} Å（${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
          en: `Density map colored by chain: ${r.label} · radius ${r.radius.toFixed(1)} Å (${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
        }))
      }
      if (/^(model|match|current)$/i.test(work)) {
        const r = setMapColorZoneFromStructure(sid, { mode: 'model', radius })
        if (!r.ok) return err(r.error)
        return ok(tt({
          zh: `密度图已同步模型当前配色逐顶点着色（半径 ${r.radius.toFixed(1)} Å · ${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
          en: `Density map colored to match active model (radius ${r.radius.toFixed(1)} Å · ${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
        }))
      }

      // 选区 [+ 可选尾部颜色]：如 map colorzone ligand #f59e0b 4.5 / volume color zone (chain A) cyan range 5
      let customColor: string | undefined
      const workTokens = work.split(/\s+/)
      if (workTokens.length >= 2) {
        const maybeColor = parseCssColor(workTokens[workTokens.length - 1].toLowerCase())
        if (maybeColor) {
          customColor = maybeColor
          work = workTokens.slice(0, -1).join(' ').replace(/,\s*$/, '').trim()
        }
      }
      const d = dataRegistry.get(sid)
      if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
      const named = buildNamedMasks(sid, d)
      const selRes = evaluateSelection(work, { structure: d, named })
      const indices = maskToIndices(selRes.mask)
      if (!indices.length) {
        return err(tt({ zh: `选择表达式 "${work}" 未匹配任何原子`, en: `Selection "${work}" matched 0 atoms` }))
      }
      const r = setMapColorZoneFromStructure(sid, {
        mode: customColor ? 'custom' : 'chain',
        indices,
        color: customColor,
        radius,
        label: customColor ? `${work} (${customColor})` : work,
      })
      if (!r.ok) return err(r.error)
      return ok(tt({
        zh: `已按「${r.label}」周围 ${r.radius.toFixed(1)} Å 对密度图逐顶点着色（${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
        en: `Colored density vertices within ${r.radius.toFixed(1)} Å of "${r.label}" (${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
      }))
    }
    if (sub === 'diff' || sub === 'mapdiff') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      const ds = useMapDiffStore.getState()
      if (arg1 === 'reset' || arg1 === 'restore' || arg1 === 'off' || arg1 === 'clear') {
        if (!restoreBaseMapFromDiff()) {
          return err(tt({ zh: '当前未处于双图差分（Map Diff）模式', en: 'Not currently in dual Map Diff mode' }))
        }
        return ok(tt({ zh: '已还原基础密度图 A', en: 'Restored base density map A' }))
      }
      if (arg1 === 'zscore' || arg1 === 'z' || arg1 === 'z-score' || arg1 === 'sigma') {
        const res = recomputeMapDiffNorm('zscore')
        return res.ok ? ok(res.message) : err(res.error)
      }
      if (arg1 === 'raw' || arg1 === 'abs') {
        const res = recomputeMapDiffNorm('raw')
        return res.ok ? ok(res.message) : err(res.error)
      }
      if (ds.activeDiff) {
        const d = ds.activeDiff
        return ok(tt({
          zh: `Map Diff：${d.baseName} − ${d.otherName}（${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·重采样' : ''}·重合 ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} 体素）`,
          en: `Map Diff: ${d.baseName} − ${d.otherName} (${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·resampled' : ''}·overlap ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} vox)`,
        }))
      }
      return ok(tt({
        zh: `Map Diff 当前模式：${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}（在 Maps 面板上传对比图 B 开始做差；支持 map diff zscore|raw|reset）`,
        en: `Map Diff mode: ${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (upload map B in Maps panel; supports "map diff zscore|raw|reset")`,
      }))
    }
    if (sub === 'locres' || sub === 'localres') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      const lr = useLocResStore.getState()
      if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
        clearLocalResolutionMap()
        return ok(tt({ zh: '已清除局部分辨率表面着色', en: 'Cleared local resolution surface coloring' }))
      }
      if (arg1 === 'range' && parts.length >= 5) {
        const lo = Number(parts[3]), hi = Number(parts[4])
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
          return err(tt({ zh: '用法：map locres range <最小Å> <最大Å>（如 map locres range 2.5 5.5）', en: 'Usage: map locres range <minA> <maxA> (e.g. map locres range 2.5 5.5)' }))
        }
        updateLocalResolutionStyle({ minA: lo, maxA: hi })
        return ok(tt({ zh: `局部分辨率色阶范围已设为 ${lo.toFixed(1)}–${hi.toFixed(1)} Å`, en: `Local resolution range set to ${lo.toFixed(1)}–${hi.toFixed(1)} Å` }))
      }
      if (arg1 === 'palette' || arg1 === 'color') {
        const p = (parts[3] ?? '').toLowerCase() as LocResPalette
        if (!['chimerax', 'rainbow', 'viridis', 'rdbu'].includes(p)) {
          return err(tt({ zh: '支持色板：chimerax | rainbow | viridis | rdbu', en: 'Supported palettes: chimerax | rainbow | viridis | rdbu' }))
        }
        updateLocalResolutionStyle({ palette: p })
        return ok(tt({ zh: `局部分辨率色板已切换为 ${p}`, en: `Local resolution palette switched to ${p}` }))
      }
      if (lr.active) {
        return ok(tt({
          zh: `局部分辨率着色（${lr.mapName}）：范围 ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · 色板 ${lr.palette}（可用 map locres range <min> <max> / palette <名> / off）`,
          en: `Local resolution (${lr.mapName}): ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · palette ${lr.palette} (use map locres range / palette / off)`,
        }))
      }
      return ok(tt({ zh: '未加载局部分辨率图——请在 Maps 面板上传 locres.mrc/.ccp4', en: 'No local resolution map loaded — upload locres.mrc/.ccp4 in Maps panel' }))
    }
    if (sub === 'fitinmap' || sub === 'align' || sub === 'dock') {
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
      const arg1 = (parts[2] ?? '').toLowerCase()
      if (arg1 === 'reset' || arg1 === 'undo') {
        const res = engineRef.current?.resetTransform(sid)
        if (!res?.ok) return err(res?.message || 'Reset failed')
        useFitInMapStore.getState().setLastResult(null)
        return ok(tt({ zh: '已撤销 Fit-in-Map 刚体变换并恢复原始位姿', en: 'Reverted Fit-in-Map rigid transform to original pose' }))
      }
      const centerFirst = arg1 === 'center'
      const res = runFitInMap(sid, { centerFirst })
      if (!res.ok) return err(res.error)
      const r = res.result
      const dSig = r.afterMeanSigma - r.beforeMeanSigma
      return ok(tt({
        zh: `Fit-in-Map 完成（${r.ms}ms，${r.iterations} 次评估）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· 等值面内 ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°（map fitinmap reset 撤销）`,
        en: `Fit-in-Map (${r.ms}ms, ${r.iterations} evals): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · in-contour ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°`,
      }))
    }
    if (sub === 'fit' || sub === 'cc' || sub === 'rscc' || sub === 'score' || sub === 'qscore') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
        clearMapFit()
        return ok(tt({ zh: '已清除残基密度拟合打分', en: 'Cleared residue map-to-model fit scores' }))
      }
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
      if (arg1 === 'export' || arg1 === 'csv') {
        let rep = useMapStore.getState().fitReport
        if (!rep || rep.structureId !== sid) {
          const res = evaluateMapModelFit(sid, { applyColor: true })
          if (!res.ok) return err(res.error)
          rep = res.report
        }
        const exp = exportMapFitCsv(rep)
        if (!exp.ok) return err(exp.error)
        return ok(tt({
          zh: `已导出 ${exp.rows} 个残基的 Map-to-Model 拟合打分表：${exp.filename}`,
          en: `Exported ${exp.rows} residue map-to-model fit scores to ${exp.filename}`,
        }))
      }
      const wantRscc = sub === 'rscc' || sub === 'cc' || arg1 === 'rscc' || arg1 === 'cc'
      const wantSigma = arg1 === 'sigma'
      const isLowRsccMode = arg1 === 'lowrscc' || arg1 === 'low_rscc' || (wantRscc && parts.slice(sub === 'fit' ? 3 : 2).some(p => /^[\d.]+$|^zone$|^carve$/i.test(p)))
      if (isLowRsccMode) {
        const extra = parts.slice(sub === 'fit' ? 3 : 2)
        let cutoff = 0.6
        let doZone = false
        let radius = 3.5
        for (let i = 0; i < extra.length; i++) {
          const tok = extra[i].toLowerCase()
          if (tok === 'zone' || tok === 'carve') {
            doZone = true
            const nextN = parseFloat(extra[i + 1] ?? '')
            if (Number.isFinite(nextN)) {
              radius = clampNum(nextN, 1.0, 25.0, 3.5)
              i++
            }
          } else {
            const n = parseFloat(tok)
            if (Number.isFinite(n)) cutoff = clampNum(n, 0.0, 0.99, 0.6)
          }
        }
        let rep = useMapStore.getState().fitReport
        if (!rep || rep.structureId !== sid) {
          const res = evaluateMapModelFit(sid, { applyColor: true, colorMetric: 'rscc' })
          if (!res.ok) return err(res.error)
          rep = res.report
        } else if (rep.colorMetric !== 'rscc') {
          setMapFitColorMetric(sid, 'rscc')
          rep = useMapStore.getState().fitReport!
        }
        const d = dataRegistry.get(sid)
        if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
        const lowList = rep.residues
          .filter(x => !x.outOfMap && Number.isFinite(x.rscc) && x.rscc < cutoff)
          .sort((a, b) => a.rscc - b.rscc)
        if (!lowList.length) {
          return ok(tt({
            zh: `未发现 RSCC < ${cutoff.toFixed(2)} 的低相关残基（整体均 RSCC ${Number.isFinite(rep.overallMeanRscc) ? rep.overallMeanRscc.toFixed(2) : '—'}）`,
            en: `No residues found with RSCC < ${cutoff.toFixed(2)} (overall mean RSCC ${Number.isFinite(rep.overallMeanRscc) ? rep.overallMeanRscc.toFixed(2) : '—'})`,
          }))
        }
        const idxs: number[] = []
        for (const item of lowList) {
          const resObj = d.residues[item.resIdx]
          if (!resObj) continue
          for (let ai = resObj.start; ai < resObj.end; ai++) idxs.push(ai)
        }
        s.setSelection(sid, idxs)
        let zoneNoteZh = ''
        let zoneNoteEn = ''
        if (doZone) {
          const z = setMapZoneFromIndices(sid, idxs, radius, `RSCC<${cutoff.toFixed(2)} (${lowList.length})`)
          if (z.ok) {
            zoneNoteZh = `，并已局部裁剪周围 ${z.radius.toFixed(1)} Å 密度`
            zoneNoteEn = ` and carved density within ${z.radius.toFixed(1)} Å`
          }
        }
        engineRef.current?.fitView([{ structureId: sid, indices: idxs }])
        const topLow = lowList.slice(0, 6).map(x => `${x.chainId}:${x.resName}${x.resSeq}(r=${x.rscc.toFixed(2)})`).join(', ')
        return ok(tt({
          zh: `已筛选并选中 ${lowList.length} 个低相关残基（RSCC < ${cutoff.toFixed(2)}）${zoneNoteZh} · 最低：${topLow}`,
          en: `Selected ${lowList.length} low-RSCC residues (RSCC < ${cutoff.toFixed(2)})${zoneNoteEn} · lowest: ${topLow}`,
        }))
      }
      if ((wantRscc || wantSigma) && setMapFitColorMetric(sid, wantRscc ? 'rscc' : 'sigma')) {
        const curRep = useMapStore.getState().fitReport!
        return ok(tt({
          zh: `已将 3D 与序列条密度拟合着色切换为「${wantRscc ? '局部相关 RSCC' : '平均 σ'}」（均 RSCC ${Number.isFinite(curRep.overallMeanRscc) ? curRep.overallMeanRscc.toFixed(2) : '—'} · 均 σ ${Number.isFinite(curRep.overallMeanSigma) ? curRep.overallMeanSigma.toFixed(2) : '—'}σ）`,
          en: `Switched 3D & sequence map-fit coloring to ${wantRscc ? 'local RSCC' : 'mean σ'} (mean RSCC ${Number.isFinite(curRep.overallMeanRscc) ? curRep.overallMeanRscc.toFixed(2) : '—'} · mean ${Number.isFinite(curRep.overallMeanSigma) ? curRep.overallMeanSigma.toFixed(2) : '—'}σ)`,
        }))
      }
      const isWeakMode = arg1 === 'weak' || arg1 === 'poor' || arg1 === 'select'
      const rawThresh = isWeakMode ? parseFloat(parts[3] ?? '') : parseFloat(parts[2] ?? '')
      const weakThreshold = Number.isFinite(rawThresh) ? rawThresh : undefined
      const res = evaluateMapModelFit(sid, {
        weakThreshold,
        applyColor: true,
        colorMetric: wantRscc ? 'rscc' : wantSigma ? 'sigma' : undefined,
      })
      if (!res.ok) return err(res.error)
      const r = res.report
      const d = dataRegistry.get(sid)
      if (isWeakMode && d) {
        const idxs: number[] = []
        for (const item of r.residues) {
          if (!item.isWeak) continue
          const resObj = d.residues[item.resIdx]
          if (!resObj) continue
          for (let ai = resObj.start; ai < resObj.end; ai++) idxs.push(ai)
        }
        if (idxs.length > 0) {
          s.setSelection(sid, idxs)
          engineRef.current?.fitView([{ structureId: sid, indices: idxs }])
        }
      }
      const topWeak = r.worstResidues
        .filter(x => !x.outOfMap)
        .slice(0, 6)
        .map(x => `${x.chainId}:${x.resName}${x.resSeq}(${x.meanSigma.toFixed(2)}σ${Number.isFinite(x.rscc) ? `/r=${x.rscc.toFixed(2)}` : ''})`)
        .join(', ')
      const chainSummary = r.chainStats.length > 1
        ? ' · ' + r.chainStats.slice(0, 6).map(c => `${c.chainId}:r=${Number.isFinite(c.meanRscc) ? c.meanRscc.toFixed(2) : '—'}`).join(' ')
        : ''
      const strongPct = r.inMapResidues > 0 ? Math.round((r.strongCount / r.inMapResidues) * 100) : 0
      return ok(tt({
        zh: `Map-to-Model 拟合（${r.ms}ms，${r.inMapResidues}/${r.totalResidues} 残基）：均 ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · 均 RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · 强拟合 ${strongPct}% · 弱密度 ${r.weakCount} / 低RSCC(<0.6) ${r.lowRsccCount}${isWeakMode ? '（已选中聚焦）' : ''}${chainSummary}${topWeak ? ` · 最低：${topWeak}` : ''}`,
        en: `Map-to-Model fit (${r.ms}ms, ${r.inMapResidues}/${r.totalResidues} res): mean ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · mean RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · strong ${strongPct}% · weak ${r.weakCount} / low-RSCC(<0.6) ${r.lowRsccCount}${isWeakMode ? ' (selected)' : ''}${chainSummary}${topWeak ? ` · lowest: ${topWeak}` : ''}`,
      }))
    }
    if (sub === 'zone' || sub === 'carve') {
      const rest = input.slice(parts[0].length).trim().replace(/^(?:zone|carve)\s*/i, '').trim()
      if (!rest || /^(off|clear|none|reset|all)$/i.test(rest)) {
        if (/^(off|clear|none|reset|all)$/i.test(rest)) {
          if (!clearMapZone()) return err(tt({ zh: '未加载密度图', en: 'No density map loaded' }))
          return ok(tt({ zh: '已清除密度图局部裁剪，恢复全图等值面', en: 'Cleared map zone carve; restored full map' }))
        }
      }
      // 解析半径（支持尾部数字，或 ChimeraX 风格 range/radius <Å>）
      let radius = 3.5
      let exprStr = rest
      const rangeMatch = exprStr.match(/\b(?:range|radius)\s+([\d.]+)\s*$/i)
      if (rangeMatch) {
        radius = clampNum(parseFloat(rangeMatch[1]), 1.0, 25.0, 3.5)
        exprStr = exprStr.slice(0, rangeMatch.index).trim()
      } else {
        const tailNum = exprStr.match(/(?:^|\s)([\d.]+)\s*$/)
        if (tailNum) {
          const parsedR = parseFloat(tailNum[1])
          if (!isNaN(parsedR)) {
            radius = clampNum(parsedR, 1.0, 25.0, 3.5)
            exprStr = exprStr.slice(0, tailNum.index).trim()
          }
        }
      }
      // 去掉 ChimeraX 常见的逗号分隔
      exprStr = exprStr.replace(/,\s*$/, '').trim()

      const s = useMolStore.getState()
      let targetSid = s.activeId
      let targetIndices: number[] = []
      let label = exprStr || tt({ zh: '当前选区', en: 'Selection' })

      if (exprStr) {
        if (!targetSid) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
        const d = dataRegistry.get(targetSid)
        if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
        const named = buildNamedMasks(targetSid, d)
        const res = evaluateSelection(exprStr, { structure: d, named })
        targetIndices = maskToIndices(res.mask)
        if (!targetIndices.length) {
          return err(tt({ zh: `选择表达式 "${exprStr}" 未匹配任何原子`, en: `Selection "${exprStr}" matched 0 atoms` }))
        }
      } else {
        if (!s.selection.structureId || !s.selection.indices.length) {
          return err(tt({
            zh: '请先选中目标残基/配体，或指定选择表达式（如 map zone ligand 3.5 / volume zone (resi 42-60) 4）',
            en: 'Select target atoms first or provide an expression (e.g. map zone ligand 3.5 / volume zone (resi 42-60) 4)',
          }))
        }
        targetSid = s.selection.structureId
        targetIndices = s.selection.indices
      }

      const r = setMapZoneFromIndices(targetSid!, targetIndices, radius, label)
      if (!r.ok) return err(r.error)
      return ok(tt({
        zh: `已按「${label}」周围 ${r.radius.toFixed(1)} Å 局部裁剪密度图（${r.atomCount} 原子 · ${r.triangles.toLocaleString(loc())} 三角形；map zone off 恢复全图）`,
        en: `Carved density map ${r.radius.toFixed(1)} Å around "${label}" (${r.atomCount} atoms · ${r.triangles.toLocaleString(loc())} triangles; "map zone off" restores full map)`,
      }))
    }
    if (sub === 'off' || sub === 'close' || sub === 'remove') { removeMap(); return ok(tt({ zh: '密度图已移除', en: 'Map removed' })) }
    if (sub === 'hide') { setMapLook({ visible: false }); return ok(tt({ zh: '密度图已隐藏（map show 恢复）', en: 'Map hidden (map show to restore)' })) }
    if (sub === 'show') { setMapLook({ visible: true }); return ok(tt({ zh: '密度图已显示', en: 'Map shown' })) }
    const info = engineRef.current?.getMapInfo()
    if (!info) {
      return err(tt({ zh: '未加载密度图。用法：map fetch <PDB编号> | map fofc <PDB编号> | isolevel <σ> | zone [<选区>] [半径Å] | zone off | mesh | surface | both | hide | show | off（未加载的结构会自动获取；也可拖入 .ccp4/.map/.mrc 文件）', en: 'No map loaded. Usage: map fetch <PDB ID> | map fofc <PDB ID> | isolevel <σ> | zone [<sel>] [radius Å] | zone off | mesh | surface | both | hide | show | off (an unloaded structure is auto-fetched; you can also drop a .ccp4/.map/.mrc file)' }))
    }
    return ok(tt({
      zh: `密度图 ${info.name}：${info.dims.join('×')} 体素 · ${info.triangles.toLocaleString(loc())} 三角形 · ${info.difference
        ? (Math.abs(info.iso - info.isoNeg) < 1e-6 ? `±${info.iso.toFixed(1)}σ 差图` : `+${info.iso.toFixed(1)}/−${info.isoNeg.toFixed(1)}σ 差图`)
        : `${info.iso.toFixed(1)} σ`} · 模式 ${info.mode}${info.zone ? ` · 裁剪 ${info.zone.label} (${info.zone.radius.toFixed(1)} Å)` : ''}${info.truncated ? '（已截断）' : ''} · rms ${info.rms.toFixed(3)}`,
      en: `Map ${info.name}: ${info.dims.join('×')} voxels · ${info.triangles.toLocaleString(loc())} triangles · ${info.difference
        ? (Math.abs(info.iso - info.isoNeg) < 1e-6 ? `±${info.iso.toFixed(1)}σ difference map` : `+${info.iso.toFixed(1)}/−${info.isoNeg.toFixed(1)}σ difference map`)
        : `${info.iso.toFixed(1)} σ`} · mode ${info.mode}${info.zone ? ` · zone ${info.zone.label} (${info.zone.radius.toFixed(1)} Å)` : ''}${info.truncated ? ' (truncated)' : ''} · rms ${info.rms.toFixed(3)}`,
    }))
  }

  if (cmd === 'volume' || cmd === 'vol') {
    // ChimeraX 兼容别名：volume zone / volume dual / volume color zone → 透传至 map
    const rest = input.slice(parts[0].length).trim()
    if (/^(?:zone|carve|dual|nested|envelope|colorzone|color_zone|cz|color\s+zone|fit|cc|rscc|score|qscore)\b/i.test(rest)) {
      return runCommand(`map ${rest}`)
    }
    if (/^(?:hide|show|mesh|surface|both|off|close|remove|isolevel|iso|level)\b/i.test(rest)) {
      return runCommand(`map ${rest}`)
    }
    return runCommand('map')
  }

  if (cmd === 'fitinmap') {
    const sid = useMolStore.getState().activeId
    if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'local') {
      const sub = (parts[2] ?? '').toLowerCase()
      if (sub === 'reset' || sub === 'undo') {
        const okRevert = revertLocalRealSpaceFit()
        return okRevert
          ? ok(tt({ zh: '已撤销局部实空间拟合坐标修改', en: 'Reverted local real-space fit coordinates' }))
          : err(tt({ zh: '当前没有可撤销的局部拟合记录', en: 'No local real-space fit to revert' }))
      }
      const res = runLocalRealSpaceFit(sid)
      if (!res.ok) return err(res.error)
      const r = res.result
      return ok(tt({
        zh: `局部实空间拟合完成（${r.targetLabel}，${r.ms}ms）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} · RSCC ${r.beforeRscc.toFixed(2)} → ${r.afterRscc.toFixed(2)} · Clash ${r.beforeClashes} → ${r.afterClashes}（fitinmap local reset 撤销）`,
        en: `Local real-space fit (${r.targetLabel}, ${r.ms}ms): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} · RSCC ${r.beforeRscc.toFixed(2)} → ${r.afterRscc.toFixed(2)} · Clashes ${r.beforeClashes} → ${r.afterClashes}`,
      }))
    }
    if (arg1 === 'reset' || arg1 === 'undo') {
      const res = engineRef.current?.resetTransform(sid)
      if (!res?.ok) return err(res?.message || 'Reset failed')
      useFitInMapStore.getState().setLastResult(null)
      return ok(tt({ zh: '已撤销 Fit-in-Map 刚体变换并恢复原始位姿', en: 'Reverted Fit-in-Map rigid transform to original pose' }))
    }
    const res = runFitInMap(sid, { centerFirst: arg1 === 'center' })
    if (!res.ok) return err(res.error)
    const r = res.result
    const dSig = r.afterMeanSigma - r.beforeMeanSigma
    return ok(tt({
      zh: `Fit-in-Map 完成（${r.ms}ms，${r.iterations} 次评估）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· 等值面内 ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°（fitinmap reset 撤销）`,
      en: `Fit-in-Map (${r.ms}ms, ${r.iterations} evals): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · in-contour ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°`,
    }))
  }
  }
  run()
  return true
}

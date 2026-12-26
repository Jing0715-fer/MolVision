// v5.2–v5.8 高阶科学分析、Cryo-EM、协作评审与脚本导出命令域处理器
// 从 commands.ts 独立拆出以降低单文件复杂度；由 runCommand 统一委托调用
import { dataRegistry, engineRef, useMolStore } from '../store'
import { copyReviewShareLinkToClipboard } from '../share-link'
import { annotateAntibody, useAntibodyStore } from '../antibody'
import { useMultiCompareStore } from '../multi-compare'
import { useMapDiffStore } from '../map-diff'
import {
  clearLocalResolutionMap,
  recomputeMapDiffNorm,
  restoreBaseMapFromDiff,
  updateLocalResolutionStyle,
} from '../map-load'
import { buildSceneChimeraXScript } from '../cxc-export'
import { buildScenePymolScript } from '../pml-export'
import { buildStructuralAssessmentHtml } from '../assessment-report'
import { analyzeWaterAndMetals, useWaterMetalStore } from '../water-metal'
import { generateDemoDockingPoses, useDockingStore } from '../docking'
import { analyzeGlycans, useGlycanStore } from '../glycans'
import { useAnnotationStore } from '../annotations'
import { buildDeliveryBundle, DELIVERY_V2_MAX_BYTES, packOfflineDeliveryV2, useDeliveryStore } from '../delivery-bundle'
import {
  buildChimeraXRefinementScript,
  buildCootRefinementScript,
  useRefinementWatchStore,
  WATCH_DEFAULT_CARVE_RADIUS_A,
} from '../refinement-watch'
import {
  buildMethodsParameterTable,
  shortHash,
  useReproLockStore,
  type MethodsTableFormat,
} from '../repro-lock'
import { collectCatalogFacets, filterAndSortCatalog, useLocalCatalogStore, type CatalogSortBy } from '../local-catalog'
import { useQScoreStore } from '../qscore'
import { buildSarCsv, useSarWorkbenchStore } from '../sar-workbench'
import { useAutoQcStore, type AutoQcProfile } from '../auto-qc'
import { parseAutoQcCliOptions } from '../qc-calibration'
import { useRevisionDiffStore } from '../revision-diff'
import { useEmbedStore } from '../embed-mode'
import { buildEmbedCardUrl, buildEmbedIframeSnippet } from '../bridge-client'
import { buildTrajectoryCsv, buildTrajectorySvg, useTrajectoryStore } from '../trajectory-analysis'
import {
  buildFigureGridSvg,
  exportFigureGridPng,
  FIGURE_GRID_LAYOUTS,
  serializeFigureRecipe,
  useFigureGridStore,
  type FigureChartKind,
  type FigureGridLayoutId,
} from '../figure-grid'
import { useLocResStore, type LocResPalette } from '../locres'
import {
  computeConservationReport,
  exportConservationCsv,
  generateDemoHomologMsa,
  useConservationStore,
  writeConservationToStructure,
} from '../conservation'
import { tt } from '@/i18n'
import { downloadTextFile } from '../agent/workflow-export'
import { getWorkspacePresetDef, parseWorkspacePreset, useWorkspacePresetStore } from '../workspace-preset'
import { useMapFilterStore, type MapFilterMode } from '../map-filter'
import type { CommandContext } from './types'

/** 解析 delivery / review deliver-v2 命令行选项（pass= / watermark= / radius= / nomap） */
export function parseDeliveryV2CliArgs(tokens: readonly string[]): {
  passphrase?: string
  watermarkLabel?: string
  roiRadiusA?: number
  includeMap: boolean
} {
  let passphrase: string | undefined
  let watermarkLabel: string | undefined
  let roiRadiusA: number | undefined
  let includeMap = true
  for (const raw of tokens) {
    const t = raw.trim()
    if (!t) continue
    const low = t.toLowerCase()
    if (low === 'nomap' || low === '--no-map') {
      includeMap = false
      continue
    }
    const eq = t.indexOf('=')
    if (eq <= 0) continue
    const k = t.slice(0, eq).toLowerCase()
    const v = t.slice(eq + 1).trim()
    if (!v) continue
    if (k === 'pass' || k === 'passphrase' || k === 'key') passphrase = v
    else if (k === 'watermark' || k === 'label' || k === 'tag') watermarkLabel = v
    else if (k === 'radius' || k === 'roi') {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0 && n <= 120) roiRadiusA = n
    }
  }
  return { passphrase, watermarkLabel, roiRadiusA, includeMap }
}

function downloadBinaryFile(filename: string, bytes: Uint8Array, mime: string) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const blob = new Blob([copy], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

function formatDeliveryStatusText(): string {
  const d = useDeliveryStore.getState()
  const pins = useAnnotationStore.getState().annotations
  const openCnt = pins.filter((p) => p.status === 'open').length
  const wm = d.offlineWatermark
  const sign = d.lastSignOff
  const budgetMb = Math.round(DELIVERY_V2_MAX_BYTES / (1024 * 1024))
  return tt({
    zh: `交付状态：只读=${d.readOnlyReview ? '开' : '关'} · 离线水印=${wm ? `${wm.title}${wm.encrypted ? ' [AES-GCM]' : ''}${wm.label ? ` (${wm.label})` : ''}` : '无'} · 签收=${sign ? `${sign.decision} (${sign.reviewer})` : '未签收'} · 便签=${openCnt}/${pins.length} · V2 预算上限=${budgetMb} MB`,
    en: `Delivery status: readOnly=${d.readOnlyReview ? 'on' : 'off'} · offlineWatermark=${wm ? `${wm.title}${wm.encrypted ? ' [AES-GCM]' : ''}${wm.label ? ` (${wm.label})` : ''}` : 'none'} · signOff=${sign ? `${sign.decision} (${sign.reviewer})` : 'pending'} · pins=${openCnt}/${pins.length} · V2 budget=${budgetMb} MB`,
  })
}

function runDeliveryV2ExportCli(optionTokens: readonly string[], ok: (msg: string) => void) {
  const parsed = parseDeliveryV2CliArgs(optionTokens)
  ok(tt({
    zh: `正在打包 ≤15 MB 离线 3D 审阅包 V2${parsed.passphrase ? '（AES-GCM 加密）' : ''}…`,
    en: `Packing ≤15 MB offline 3D review bundle V2${parsed.passphrase ? ' (AES-GCM encrypted)' : ''}…`,
  }))
  void packOfflineDeliveryV2({
    readOnly: true,
    passphrase: parsed.passphrase,
    watermarkLabel: parsed.watermarkLabel,
    roiRadiusA: parsed.roiRadiusA,
    includeMap: parsed.includeMap,
  }).then((packed) => {
    const appendLog = useMolStore.getState().appendLog
    if (!packed.ok) {
      appendLog('err', packed.error)
      return
    }
    const date = new Date().toISOString().slice(0, 10)
    const filename = packed.stats.encrypted
      ? `molvision-delivery-${date}.molvision-delivery.enc.gz`
      : `molvision-delivery-${date}.molvision-delivery.gz`
    downloadBinaryFile(filename, packed.bytes, packed.stats.encrypted ? 'application/octet-stream' : 'application/gzip')
    const mb = (packed.stats.compressedBytes / (1024 * 1024)).toFixed(2)
    const ratioPct = Math.round((1 - packed.stats.compressionRatio) * 100)
    appendLog(
      'out',
      tt({
        zh: `已导出离线 3D 审阅包 V2：${filename}（${mb} MB，压缩率 -${ratioPct}%${packed.stats.encrypted ? ' · AES-GCM 已加密' : ''}，${packed.bundle.embeddedStructures.length} 个结构${packed.bundle.densityMap ? ' + ROI 量化密度图' : ''}）`,
        en: `Exported offline 3D bundle V2: ${filename} (${mb} MB, -${ratioPct}%${packed.stats.encrypted ? ' · AES-GCM encrypted' : ''}, ${packed.bundle.embeddedStructures.length} structures${packed.bundle.densityMap ? ' + ROI quantized map' : ''})`,
      }),
    )
  })
}

/**
 * 尝试分发并执行 v5.2–v7.4 领域命令；若命中则返回 true，否则返回 false 交由主路由器继续处理。
 */
export function tryRunV5AnalysisCommand(ctx: CommandContext): boolean {
  const { cmd, parts, input, ok, err, store: s } = ctx

  if (cmd === 'mapfilter') {
    const arg1 = (parts[1] ?? '').trim().toLowerCase()
    const mode: MapFilterMode | null = arg1 === 'raw' || arg1 === 'reset' || arg1 === 'off'
      ? 'raw'
      : arg1 === 'sharpen' || arg1 === 'sharp'
        ? 'sharpen'
        : arg1 === 'blur' || arg1 === 'smooth'
          ? 'blur'
          : null
    if (!mode) {
      const cur = useMapFilterStore.getState().mode
      ok(tt({
        zh: `当前密度图滤波模式：${cur}（可选：mapfilter raw | sharpen | blur）`,
        en: `Active map filter: ${cur} (options: mapfilter raw | sharpen | blur)`,
      }))
      return true
    }
    const res = useMapFilterStore.getState().apply(mode)
    if (!res.ok) {
      err(res.error || tt({ zh: '请先加载密度图', en: 'Load a density map first' }))
      return true
    }
    ok(tt({
      zh: `密度图已切换至 ${mode.toUpperCase()} 模式（${res.ms}ms）`,
      en: `Map filter switched to ${mode.toUpperCase()} (${res.ms}ms)`,
    }))
    return true
  }

  if (cmd === 'workspace' || cmd === 'ws') {
    const arg1 = parts[1]?.trim()
    if (!arg1) {
      const cur = getWorkspacePresetDef(useWorkspacePresetStore.getState().preset)
      ok(tt({
        zh: `当前场景工作区：${cur.label.zh}（可选：workspace all | cryoem | medchem | antibody）`,
        en: `Active workspace: ${cur.label.en} (options: workspace all | cryoem | medchem | antibody)`,
      }))
      return true
    }
    const next = parseWorkspacePreset(arg1)
    if (!next) {
      err(tt({ zh: `未知工作区预设 '${arg1}'，支持 all / cryoem / medchem / antibody`, en: `Unknown workspace preset '${arg1}'; use all / cryoem / medchem / antibody` }))
      return true
    }
    useWorkspacePresetStore.getState().setPreset(next, { switchPanel: next !== 'all' })
    const def = getWorkspacePresetDef(next)
    ok(tt({
      zh: `已切换场景工作区：${def.label.zh}（${def.desc.zh}）`,
      en: `Switched workspace preset: ${def.label.en} (${def.desc.en})`,
    }))
    return true
  }

  if (cmd === 'antibody' || cmd === 'cdr') {
    const sid = s.activeId
    if (!sid) { err(tt({ zh: '没有加载结构，请先加载抗体或抗原-抗体复合物', en: 'No structure loaded; load an antibody or complex first' })); return true }
    const data = dataRegistry.get(sid)
    if (!data) { err(tt({ zh: '未找到结构数据', en: 'Structure data not found' })); return true }
    const res = annotateAntibody(sid, data)
    if (!res.ok) { err(res.error); return true }
    const rep = res.report
    useAntibodyStore.getState().setReport(rep)
    const allCdrAtoms = rep.chains.flatMap((c) => c.allCdrAtomIndices)
    if (allCdrAtoms.length > 0) s.setSelection(sid, allCdrAtoms)
    const chainSummary = rep.chains.map((c) => `${c.chainId}(${c.kind})`).join(', ')
    ok(tt({
      zh: `抗体 CDR 注释完成（${rep.ms}ms）：识别 ${chainSummary} · 抗原链 ${rep.antigenChains.join(',') || '无'} · 互补位 ${rep.paratopeResCount} / 表位 ${rep.epitopeResCount} 残基 · 估算 ΔBSA ~${rep.estimatedInterfaceBsaA2} Å²（已高亮选中全部 CDR 环）`,
      en: `Antibody CDR annotation (${rep.ms}ms): ${chainSummary} · Antigen ${rep.antigenChains.join(',') || 'none'} · Paratope ${rep.paratopeResCount} / Epitope ${rep.epitopeResCount} res · est. ΔBSA ~${rep.estimatedInterfaceBsaA2} Å² (all CDR loops selected)`,
    }))
    return true
  }

  if (cmd === 'matrix' || cmd === 'rmsdmatrix') {
    void useMultiCompareStore.getState().runAsync().then((res) => {
      if (!res) {
        err(tt({ zh: '需要同屏加载至少 2 个结构才能计算两两 RMSD 矩阵', en: 'Load at least 2 structures to compute the pairwise RMSD matrix' }))
        return
      }
      const modeTag = res.inWorker ? 'Worker' : 'Main'
      ok(tt({
        zh: `多结构对比矩阵完成（${res.ids.length} 个结构，${res.computeMs}ms · ${modeTag}）：两两 Cα RMSD 范围 ${res.minRmsd.toFixed(2)}–${res.maxRmsd.toFixed(2)} Å（均值 ${res.meanRmsd.toFixed(2)} Å），已在分析面板展开热图与口袋表`,
        en: `Multi-structure matrix (${res.ids.length} structures, ${res.computeMs}ms · ${modeTag}): pairwise Cα RMSD ${res.minRmsd.toFixed(2)}–${res.maxRmsd.toFixed(2)} Å (mean ${res.meanRmsd.toFixed(2)} Å); see Analysis panel`,
      }))
    })
    return true
  }

  if (cmd === 'mapdiff') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const ds = useMapDiffStore.getState()
    if (arg1 === 'reset' || arg1 === 'restore' || arg1 === 'off' || arg1 === 'clear') {
      if (!restoreBaseMapFromDiff()) {
        err(tt({ zh: '当前未处于双图差分（Map Diff）模式', en: 'Not currently in dual Map Diff mode' }))
        return true
      }
      ok(tt({ zh: '已还原基础密度图 A', en: 'Restored base density map A' }))
      return true
    }
    if (arg1 === 'zscore' || arg1 === 'z' || arg1 === 'z-score' || arg1 === 'sigma') {
      const res = recomputeMapDiffNorm('zscore')
      if (res.ok) ok(res.message); else err(res.error)
      return true
    }
    if (arg1 === 'raw' || arg1 === 'abs') {
      const res = recomputeMapDiffNorm('raw')
      if (res.ok) ok(res.message); else err(res.error)
      return true
    }
    if (ds.activeDiff) {
      const d = ds.activeDiff
      ok(tt({
        zh: `Map Diff：${d.baseName} − ${d.otherName}（${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·重采样' : ''}·重合 ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} 体素）`,
        en: `Map Diff: ${d.baseName} − ${d.otherName} (${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·resampled' : ''}·overlap ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} vox)`,
      }))
      return true
    }
    ok(tt({
      zh: `Map Diff 当前模式：${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}（在 Maps 面板上传对比图 B 开始做差；支持 mapdiff zscore|raw|reset）`,
      en: `Map Diff mode: ${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (upload map B in Maps panel; supports "mapdiff zscore|raw|reset")`,
    }))
    return true
  }

  if (cmd === 'cxc') {
    const rawName = parts[1]?.trim() || `${useMolStore.getState().structures[0]?.name || 'molvision'}-chimerax.cxc`
    const fileName = rawName.toLowerCase().endsWith('.cxc') ? rawName : `${rawName}.cxc`
    const { script, lineCount } = buildSceneChimeraXScript()
    downloadTextFile(fileName, script, 'text/plain;charset=utf-8')
    ok(tt({
      zh: `已导出 ChimeraX 脚本：${fileName}（${lineCount} 条有效命令）`,
      en: `Exported ChimeraX script: ${fileName} (${lineCount} commands)`,
    }))
    return true
  }

  if (cmd === 'pml') {
    const rawName = parts[1]?.trim() || `${useMolStore.getState().structures[0]?.name || 'molvision'}-pymol.pml`
    const fileName = rawName.toLowerCase().endsWith('.pml') ? rawName : `${rawName}.pml`
    const { script, lineCount } = buildScenePymolScript()
    downloadTextFile(fileName, script, 'text/plain;charset=utf-8')
    ok(tt({
      zh: `已导出 PyMOL 脚本：${fileName}（${lineCount} 条有效命令）`,
      en: `Exported PyMOL script: ${fileName} (${lineCount} commands)`,
    }))
    return true
  }

  if (cmd === 'report') {
    const { html, fileName, sectionsIncluded } = buildStructuralAssessmentHtml()
    downloadTextFile(fileName, html, 'text/html;charset=utf-8')
    ok(tt({
      zh: `已导出离线结构评估报告：${fileName}（包含 ${sectionsIncluded.join(' / ')}）`,
      en: `Exported structural assessment report: ${fileName} (${sectionsIncluded.join(' / ')})`,
    }))
    return true
  }

  if (cmd === 'water' || cmd === 'metal') {
    const sid = s.activeId
    if (!sid) { err(tt({ zh: '没有加载结构', en: 'No structure loaded' })); return true }
    const data = dataRegistry.get(sid)
    if (!data) { err(tt({ zh: '未找到结构数据', en: 'Structure data not found' })); return true }
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useWaterMetalStore.getState().clear()
      engineRef.current?.setWaterMetalOverlay(null)
      ok(tt({ zh: '已清除水分子网络与金属配位叠加层', en: 'Cleared water/metal overlay' }))
      return true
    }
    const rep = analyzeWaterAndMetals(sid, data)
    useWaterMetalStore.getState().setReport(rep)
    useWaterMetalStore.getState().setShowOverlay(true)
    ok(tt({
      zh: `水/金属配位诊断完成（${rep.ms}ms）：桥连水 ${rep.bridgingWaters.length} 个 · 有序口袋水 ${rep.orderedPocketWaters.length} 个 · 金属配位位点 ${rep.metalSites.length} 个`,
      en: `Water/Metal analysis (${rep.ms}ms): ${rep.bridgingWaters.length} bridging waters · ${rep.orderedPocketWaters.length} ordered pocket waters · ${rep.metalSites.length} metal sites`,
    }))
    return true
  }

  if (cmd === 'docking' || cmd === 'dock') {
    const sid = s.activeId
    if (!sid) { err(tt({ zh: '没有加载受体结构', en: 'No receptor structure loaded' })); return true }
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useDockingStore.getState().clear()
      engineRef.current?.setDockingPoseOverlay(null)
      ok(tt({ zh: '已清除对接位姿叠加层', en: 'Cleared docking pose overlay' }))
      return true
    }
    if (arg1 === 'demo') {
      const data = dataRegistry.get(sid)
      if (!data) { err(tt({ zh: '未找到受体数据', en: 'Receptor data not found' })); return true }
      const poses = generateDemoDockingPoses(data)
      useDockingStore.getState().setPoses(`${data.name}-demo.pdbqt`, poses)
      ok(tt({
        zh: `已生成 ${poses.length} 组演示对接位姿（#1 亲和力 ${poses[0]?.affinityKcal?.toFixed(1)} kcal/mol），可在分析面板切换与导出复合物`,
        en: `Generated ${poses.length} demo docking poses (#1: ${poses[0]?.affinityKcal?.toFixed(1)} kcal/mol); browse in Analysis panel`,
      }))
      return true
    }
    const n = parseInt(arg1, 10)
    const ds = useDockingStore.getState()
    if (Number.isFinite(n) && n >= 1 && n <= ds.poses.length) {
      ds.setActiveIndex(n - 1)
      const p = ds.poses[n - 1]
      ok(tt({
        zh: `已切换至对接位姿 #${n}（${p.title} · 亲和力 ${p.affinityKcal ?? 'N/A'} kcal/mol · 氢键 ${p.hbonds.length} · Clash ${p.clashes.length}）`,
        en: `Switched to docking pose #${n} (${p.title} · ${p.affinityKcal ?? 'N/A'} kcal/mol · HB ${p.hbonds.length} · Clashes ${p.clashes.length})`,
      }))
      return true
    }
    ok(tt({ zh: '用法：docking demo | docking <位姿编号> | docking off（或在分析面板上传 .sdf / .mol2 / .pdbqt）', en: 'Usage: docking demo | docking <pose#> | docking off (or load .sdf/.mol2/.pdbqt in Analysis panel)' }))
    return true
  }

  if (cmd === 'glycans' || cmd === 'glycan') {
    const sid = s.activeId
    if (!sid) { err(tt({ zh: '没有加载结构', en: 'No structure loaded' })); return true }
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useGlycanStore.getState().clear()
      engineRef.current?.setGlycanOverlay(null)
      ok(tt({ zh: '已关闭 SNFG 3D 糖基化符号显示', en: 'SNFG 3D glycan symbols off' }))
      return true
    }
    const data = dataRegistry.get(sid)
    if (!data) { err(tt({ zh: '未找到结构数据', en: 'Structure data not found' })); return true }
    const rep = analyzeGlycans(sid, data)
    useGlycanStore.getState().setReport(rep)
    useGlycanStore.getState().setShowSnfg(true)
    engineRef.current?.setGlycanOverlay(
      rep.nodes.length > 0
        ? { nodes: rep.nodes.map((n) => ({ center: n.center, shape: n.shape, color: n.color })), links: rep.links }
        : null,
    )
    ok(tt({
      zh: rep.nodes.length > 0
        ? `SNFG 糖基化检测完成（${rep.ms}ms）：共 ${rep.nodes.length} 个单糖残基，聚合为 ${rep.trees.length} 条糖链（${rep.trees.slice(0, 3).map((t) => t.id).join(', ')}）`
        : '当前结构未检出标准糖基化残基（如 NAG / MAN / FUC / GAL / SIA）',
      en: rep.nodes.length > 0
        ? `SNFG glycans (${rep.ms}ms): ${rep.nodes.length} monosaccharides across ${rep.trees.length} trees (${rep.trees.slice(0, 3).map((t) => t.id).join(', ')})`
        : 'No standard glycan residues detected',
    }))
    return true
  }

  if (cmd === 'pin') {
    const note = input.slice(parts[0].length).trim()
    if (!note) { err(tt({ zh: '用法：pin <批注内容>（在当前选区或结构中心钉住 3D 评审便签并保存相机快照）', en: 'Usage: pin <note> (pins a 3D review annotation with camera snapshot)' })); return true }
    const pin = useAnnotationStore.getState().addPinFromCurrent({ title: note.slice(0, 48), body: note.length > 48 ? note : '' })
    if (!pin) { err(tt({ zh: '请先加载结构再添加 3D 批注', en: 'Load a structure first before pinning' })); return true }
    ok(tt({
      zh: `已钉住 3D 评审便签至 ${pin.anchorLabel}（已保存相机与切层快照）`,
      en: `Pinned 3D review note at ${pin.anchorLabel} (camera & slab snapshot saved)`,
    }))
    return true
  }

  if (cmd === 'review') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const arg2 = (parts[2] ?? '').toLowerCase()
    const aStore = useAnnotationStore.getState()
    if (arg1 === 'clear') {
      aStore.clearAll()
      ok(tt({ zh: '已清空全部 3D 评审便签', en: 'Cleared all 3D review pins' }))
      return true
    }
    if (arg1 === 'hide' || arg1 === 'off') {
      aStore.setShowPins(false)
      ok(tt({ zh: '已隐藏 3D 评审便签徽章', en: '3D review pin badges hidden' }))
      return true
    }
    if (arg1 === 'show' || arg1 === 'on') {
      aStore.setShowPins(true)
      ok(tt({ zh: '已显示 3D 评审便签徽章', en: '3D review pin badges shown' }))
      return true
    }
    if (arg1 === 'tour') {
      const next = arg2 === 'off' ? false : arg2 === 'on' ? true : !aStore.reviewMode
      aStore.setReviewMode(next)
      if (next && aStore.annotations.length > 0 && !aStore.activePinId) {
        aStore.flyToPin(aStore.annotations[0].id)
      }
      ok(tt({
        zh: next ? '已进入 3D 评审巡检导览模式（顶部导览条可 ←/→ 逐条巡检）' : '已退出 3D 评审巡检导览模式',
        en: next ? 'Entered 3D Review Tour Mode (use top tour bar ←/→ to step pins)' : 'Exited 3D Review Tour Mode',
      }))
      return true
    }
    if (arg1 === 'share') {
      void copyReviewShareLinkToClipboard()
      ok(tt({
        zh: `已生成并复制 ?mode=review 评审分享链接（含 ${aStore.annotations.length} 条 3D 批注）`,
        en: `Copied ?mode=review share link (${aStore.annotations.length} pins included)`,
      }))
      return true
    }
    if (arg1 === 'deliver') {
      const bundle = buildDeliveryBundle({ readOnly: true })
      downloadTextFile(
        `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.json`,
        JSON.stringify(bundle, null, 2),
        'application/json;charset=utf-8',
      )
      ok(tt({
        zh: `已导出只读 3D 审阅交付包（${bundle.annotations.length} 条便签 · Auto-QC ${bundle.autoQc ? bundle.autoQc.verdict.toUpperCase() : '无'} · Diff ${bundle.revisionDiff ? `${bundle.revisionDiff.hunks.length} 处` : '无'}）`,
        en: `Exported read-only 3D delivery bundle (${bundle.annotations.length} pins · Auto-QC ${bundle.autoQc ? bundle.autoQc.verdict.toUpperCase() : 'none'} · Diff ${bundle.revisionDiff ? `${bundle.revisionDiff.hunks.length} hunks` : 'none'})`,
      }))
      return true
    }
    if (arg1 === 'deliver-v2' || arg1 === 'offline') {
      runDeliveryV2ExportCli(parts.slice(2), ok)
      return true
    }
    if (arg1 === 'status') {
      ok(formatDeliveryStatusText())
      return true
    }
    if (arg1 === 'readonly') {
      const enable = arg2 !== 'off'
      useDeliveryStore.getState().setReadOnlyReview(enable)
      ok(tt({
        zh: enable ? '已进入只读审阅签收模式（顶部导览条可点击「签收」）' : '已退出只读审阅模式',
        en: enable ? 'Entered read-only review sign-off mode (click Sign Off on the top bar)' : 'Exited read-only review mode',
      }))
      return true
    }
    if (arg1 === 'remap') {
      const res = aStore.remapPinsToActiveStructure()
      if (!res) { err(tt({ zh: '请先加载目标结构并至少保留 1 条 3D 批注', en: 'Load a target structure with at least 1 pin first' })); return true }
      ok(tt({
        zh: `已重映射至 ${res.targetName}：匹配 ${res.matched}/${res.total} 条批注（已计算 Δr / ΔB 修订差异）`,
        en: `Remapped pins to ${res.targetName}: matched ${res.matched}/${res.total} (Δr / ΔB updated)`,
      }))
      return true
    }
    if (arg1 === 'export') {
      downloadTextFile(
        `molvision-review-${new Date().toISOString().slice(0, 10)}.molvision-review.json`,
        aStore.exportReviewPackage(),
        'application/json;charset=utf-8',
      )
      ok(tt({ zh: `已导出评审包（共 ${aStore.annotations.length} 条 3D 批注）`, en: `Exported review package (${aStore.annotations.length} pins)` }))
      return true
    }
    const openCnt = aStore.annotations.filter((a) => a.status === 'open').length
    ok(tt({
      zh: `当前共 ${aStore.annotations.length} 条 3D 评审便签（待解决 ${openCnt} 条）· 可用 pin <内容> | review tour|share|deliver|deliver-v2|status|readonly|remap|export|hide|show|clear`,
      en: `${aStore.annotations.length} 3D review pins (${openCnt} open) · use pin <note> | review tour|share|deliver|deliver-v2|status|readonly|remap|export|hide|show|clear`,
    }))
    return true
  }

  if (cmd === 'delivery') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'export' || arg1 === 'v2' || arg1 === 'offline') {
      runDeliveryV2ExportCli(parts.slice(2), ok)
      return true
    }
    if (arg1 === 'v1') {
      const bundle = buildDeliveryBundle({ readOnly: true })
      downloadTextFile(
        `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.json`,
        JSON.stringify(bundle, null, 2),
        'application/json;charset=utf-8',
      )
      ok(tt({
        zh: `已导出 V1 轻量交付包（${bundle.annotations.length} 条便签）`,
        en: `Exported V1 lightweight delivery bundle (${bundle.annotations.length} pins)`,
      }))
      return true
    }
    ok(formatDeliveryStatusText())
    return true
  }

  if (cmd === 'watch') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const w = useRefinementWatchStore.getState()
    if (arg1 === 'pause') {
      w.pauseWatch()
      ok(tt({ zh: '已暂停本地精修目录热监听', en: 'Paused local refinement folder watch' }))
      return true
    }
    if (arg1 === 'resume') {
      w.resumeWatch()
      ok(tt({ zh: '已恢复本地精修目录热监听', en: 'Resumed local refinement folder watch' }))
      return true
    }
    if (arg1 === 'stop' || arg1 === 'off') {
      w.stopWatch()
      ok(tt({ zh: '已停止本地精修目录热监听', en: 'Stopped local refinement folder watch' }))
      return true
    }
    if (arg1 === 'clear') {
      w.clearHistory()
      ok(tt({ zh: '已清空精修轮次热监听历史', en: 'Cleared refinement watch history' }))
      return true
    }
    if (arg1 === 'interval') {
      const sec = Number(parts[2])
      if (!Number.isFinite(sec) || sec <= 0) {
        err(tt({ zh: '用法：watch interval <秒数 1–10>', en: 'Usage: watch interval <seconds 1–10>' }))
        return true
      }
      w.setIntervalMs(sec * 1000)
      const applied = (useRefinementWatchStore.getState().intervalMs / 1000).toFixed(1)
      ok(tt({ zh: `精修目录轮询间隔已设为 ${applied}s`, en: `Refinement watch interval set to ${applied}s` }))
      return true
    }
    if (arg1 === 'retain') {
      const n = Number(parts[2])
      if (!Number.isFinite(n) || n < 2) {
        err(tt({ zh: '用法：watch retain <保留轮数 2–10>', en: 'Usage: watch retain <cycles 2–10>' }))
        return true
      }
      w.setMaxRetained(n)
      const applied = useRefinementWatchStore.getState().maxRetained
      ok(tt({ zh: `精修显存窗口保留轮数已设为 ${applied}`, en: `Refinement watch VRAM retention set to ${applied} cycles` }))
      return true
    }
    if (arg1 === 'redline' || arg1 === 'redlines') {
      const patch: Partial<{ maxClashDelta: number; maxRamaOutlierDelta: number; minMapFitDelta: number }> = {}
      for (const tok of parts.slice(2)) {
        const eq = tok.indexOf('=')
        if (eq <= 0) continue
        const k = tok.slice(0, eq).toLowerCase()
        const v = Number(tok.slice(eq + 1))
        if (!Number.isFinite(v)) continue
        if (k === 'clash' || k === 'dclash') patch.maxClashDelta = v
        else if (k === 'rama' || k === 'drama') patch.maxRamaOutlierDelta = v
        else if (k === 'q' || k === 'rscc' || k === 'qscore' || k === 'mapfit') patch.minMapFitDelta = v
      }
      if (Object.keys(patch).length > 0) {
        w.setRedlines(patch)
      }
      const rl = useRefinementWatchStore.getState().redlines
      ok(tt({
        zh: `精修退化红线：ΔClash > +${rl.maxClashDelta.toFixed(1)} · ΔRama > ${rl.maxRamaOutlierDelta} · ΔQ/RSCC < ${rl.minMapFitDelta.toFixed(2)}（可配置 watch redline clash=2.0 rama=0 q=-0.03）`,
        en: `Refinement redlines: ΔClash > +${rl.maxClashDelta.toFixed(1)} · ΔRama > ${rl.maxRamaOutlierDelta} · ΔQ/RSCC < ${rl.minMapFitDelta.toFixed(2)} (set via watch redline clash=2.0 rama=0 q=-0.03)`,
      }))
      return true
    }
    if (arg1 === 'converge' || arg1 === 'convergence') {
      const patch: Partial<{ requiredCleanCycles: number; maxCaRmsdA: number }> = {}
      for (const tok of parts.slice(2)) {
        const eq = tok.indexOf('=')
        if (eq <= 0) continue
        const k = tok.slice(0, eq).toLowerCase()
        const v = Number(tok.slice(eq + 1))
        if (!Number.isFinite(v)) continue
        if (k === 'cycles' || k === 'n') patch.requiredCleanCycles = v
        else if (k === 'rmsd' || k === 'maxrmsd') patch.maxCaRmsdA = v
      }
      if (Object.keys(patch).length > 0) {
        w.setConvergenceConfig(patch)
      }
      const conv = useRefinementWatchStore.getState().convergence
      ok(tt({
        zh: `精修收敛状态：${conv.converged ? 'READY FOR DEPOSITION' : '未收敛'}（连续无退化 ${conv.cleanStreak}/${conv.requiredCleanCycles} 轮 · 阈值 RMSD ≤ ${conv.maxCaRmsdA.toFixed(2)} Å · ${conv.reason}）`,
        en: `Refinement convergence: ${conv.converged ? 'READY FOR DEPOSITION' : 'not converged'} (clean streak ${conv.cleanStreak}/${conv.requiredCleanCycles} · RMSD ≤ ${conv.maxCaRmsdA.toFixed(2)} Å · ${conv.reason})`,
      }))
      return true
    }
    if (arg1 === 'fly' || arg1 === 'goto') {
      const latest = w.history[0]
      const queue = latest?.regressedQueue ?? []
      if (queue.length === 0) {
        err(tt({ zh: '当前精修轮次没有待飞镜的退化残基队列', en: 'No regressed residues queued in latest refinement cycle' }))
        return true
      }
      const idxRaw = Number(parts[2] ?? '1')
      const idx = Number.isFinite(idxRaw) ? Math.max(0, Math.min(queue.length - 1, Math.round(idxRaw) - 1)) : 0
      let radius = WATCH_DEFAULT_CARVE_RADIUS_A
      for (const tok of parts.slice(2)) {
        const m = tok.match(/^radius=([0-9.]+)$/i)
        if (m) {
          const r = Number(m[1])
          if (Number.isFinite(r) && r >= 2 && r <= 25) radius = r
        }
      }
      const item = queue[idx]
      const res = w.flyToRegressedResidue(item, { carveRadiusA: radius })
      if (!res.ok) {
        err(res.error ?? tt({ zh: '退化残基飞镜失败', en: 'Failed to fly to regressed residue' }))
        return true
      }
      ok(tt({
        zh: `已飞镜至退化队列 #${idx + 1}/${queue.length} ${item.label}${res.carved ? `（已自动切出 ${radius.toFixed(1)} Å 局部密度盒）` : ''}`,
        en: `Focused regressed site #${idx + 1}/${queue.length} ${item.label}${res.carved ? ` (auto-carved ${radius.toFixed(1)} Å density box)` : ''}`,
      }))
      return true
    }
    if (arg1 === 'coot' || arg1 === 'cxc') {
      const latest = w.history[0]
      const queue = latest?.regressedQueue ?? []
      if (queue.length === 0) {
        err(tt({ zh: '当前精修轮次没有可导出的退化残基队列', en: 'No regressed residues queued for export' }))
        return true
      }
      const selArg = (parts[2] ?? 'all').toLowerCase()
      const idxNum = Number(selArg)
      const targets =
        selArg !== 'all' && Number.isFinite(idxNum) && idxNum >= 1 && idxNum <= queue.length
          ? [queue[Math.round(idxNum) - 1]]
          : queue
      if (arg1 === 'coot') {
        const script = buildCootRefinementScript(targets, { structureName: latest?.fileName })
        downloadTextFile('molvision-coot-fix-queue.py', script, 'text/x-python;charset=utf-8')
        ok(tt({
          zh: `已导出 Coot Python 定位/精修脚本（${targets.length} 处残基 · 12.0 Å 密度半径）`,
          en: `Exported Coot Python refinement script (${targets.length} site(s) · 12.0 Å map radius)`,
        }))
        return true
      }
      const script = buildChimeraXRefinementScript(targets, { structureName: latest?.fileName })
      downloadTextFile('molvision-chimerax-fix-queue.cxc', script, 'text/plain;charset=utf-8')
      ok(tt({
        zh: `已导出 ChimeraX 跳转脚本（${targets.length} 处残基 · 12.0 Å 密度裁剪命令）`,
        en: `Exported ChimeraX jump script (${targets.length} site(s) · 12.0 Å zone commands)`,
      }))
      return true
    }
    const latest = w.history[0] ?? null
    const conv = w.convergence
    const alertTag = latest?.delta.hasRedlineAlert
      ? ` · REDLINE(${latest.delta.redlineBreaches.map((b) => b.label).join(', ')})`
      : conv.converged
        ? ' · CONVERGED(Ready for Deposition)'
        : ''
    ok(tt({
      zh: `精修热监听：状态=${w.status} · 目录=${w.dirName ?? '未绑定'} · 间隔=${(w.intervalMs / 1000).toFixed(1)}s · 保留=${w.maxRetained}轮 · 历史=${w.history.length}轮${latest ? ` · 最新=${latest.fileName}` : ''}${alertTag}（可用 watch status|pause|resume|stop|interval <s>|retain <n>|redline|fly|coot|cxc|converge|clear）`,
      en: `Refinement watch: status=${w.status} · dir=${w.dirName ?? 'none'} · interval=${(w.intervalMs / 1000).toFixed(1)}s · retain=${w.maxRetained} · cycles=${w.history.length}${latest ? ` · latest=${latest.fileName}` : ''}${alertTag} (use watch status|pause|resume|stop|interval <s>|retain <n>|redline|fly|coot|cxc|converge|clear)`,
    }))
    return true
  }

  if (cmd === 'lock' || cmd === 'methods') {
    const sub = cmd === 'methods' ? 'methods' : (parts[1] ?? 'status').toLowerCase()
    const lockStore = useReproLockStore.getState()

    if (sub === 'export' || sub === 'save') {
      const customName = parts[2]?.trim()
      ok(tt({ zh: '正在计算结构与密度图 SHA-256 指纹并生成 .mvlock.json…', en: 'Computing SHA-256 fingerprints & generating .mvlock.json…' }))
      void lockStore.captureLock().then((lock) => {
        const fname = customName
          ? customName.endsWith('.json')
            ? customName
            : `${customName}.mvlock.json`
          : `molvision-repro-${lock.createdAt.slice(0, 10)}.mvlock.json`
        downloadTextFile(fname, JSON.stringify(lock, null, 2), 'application/json;charset=utf-8')
        useMolStore.getState().appendLog(
          'out',
          tt({
            zh: `已导出确定性复现锁：${fname}（SHA-256 ${shortHash(lock.lockDigestSha256)} · ${lock.structures.length} 结构${lock.densityMap ? ' + 密度图' : ''}）`,
            en: `Exported reproducibility lock: ${fname} (SHA-256 ${shortHash(lock.lockDigestSha256)} · ${lock.structures.length} structure(s)${lock.densityMap ? ' + density map' : ''})`,
          }),
        )
      })
      return true
    }

    if (sub === 'verify' || sub === 'check') {
      if (!lockStore.lastLock) {
        err(tt({ zh: '尚未捕获或导入 .mvlock.json（先执行 lock export 或在 Figure Composer 导入锁文件）', en: 'No active .mvlock.json loaded (run lock export or import a lock file in Figure Composer first)' }))
        return true
      }
      ok(tt({ zh: '正在校验当前结构与密度图 SHA-256 指纹…', en: 'Verifying SHA-256 provenance against active .mvlock.json…' }))
      void lockStore.verifyCurrentLock().then((rep) => {
        if (!rep) return
        useMolStore.getState().appendLog(
          rep.status === 'verified' ? 'out' : 'err',
          tt({
            zh: `复现锁校验结果：${rep.status.toUpperCase()}（一致 ${rep.exactCount} / 漂移 ${rep.driftedCount} / 缺失 ${rep.missingCount}）`,
            en: `Lock verify: ${rep.status.toUpperCase()} (${rep.exactCount} exact / ${rep.driftedCount} drifted / ${rep.missingCount} missing)`,
          }),
        )
      })
      return true
    }

    if (sub === 'methods' || sub === 'table') {
      const fmtToken = (cmd === 'methods' ? parts[1] : parts[2])?.toLowerCase() ?? lockStore.methodsFormat
      const actionToken = (cmd === 'methods' ? parts[2] : parts[3])?.toLowerCase() ?? 'download'
      const fmt: MethodsTableFormat =
        fmtToken === 'latex' || fmtToken === 'tex'
          ? 'latex'
          : fmtToken === 'html'
            ? 'html'
            : 'markdown'
      lockStore.setMethodsFormat(fmt)
      ok(tt({ zh: `正在生成 ${fmt.toUpperCase()} 期刊 Methods 参数表…`, en: `Generating ${fmt.toUpperCase()} journal Methods parameter table…` }))
      void lockStore.captureLock().then(async (lock) => {
        const tbl = buildMethodsParameterTable(lock, fmt)
        if (actionToken === 'copy' && typeof navigator !== 'undefined' && navigator.clipboard) {
          await navigator.clipboard.writeText(tbl.content)
          useMolStore.getState().appendLog(
            'out',
            tt({
              zh: `已复制 ${fmt.toUpperCase()} Methods 参数表到剪贴板（${tbl.rowCount} 项参数）`,
              en: `Copied ${fmt.toUpperCase()} Methods table to clipboard (${tbl.rowCount} parameters)`,
            }),
          )
          return
        }
        downloadTextFile(tbl.fileName, tbl.content, tbl.mime)
        useMolStore.getState().appendLog(
          'out',
          tt({
            zh: `已导出论文 Methods 参数表：${tbl.fileName}（${tbl.rowCount} 项参数 · Lock ${shortHash(lock.lockDigestSha256)}）`,
            en: `Exported Methods parameter table: ${tbl.fileName} (${tbl.rowCount} rows · Lock ${shortHash(lock.lockDigestSha256)})`,
          }),
        )
      })
      return true
    }

    const st = useMolStore.getState()
    const v = lockStore.lastVerify
    ok(tt({
      zh: `确定性科研复现锁：当前 ${st.structures.length} 个结构${lockStore.lastLock ? ` · 最近指纹 ${shortHash(lockStore.lastLock.lockDigestSha256)}` : ''}${v ? ` · 校验=${v.status}` : ''}（可用 lock export|verify|methods [md|latex|html] [copy|download]）`,
      en: `Reproducibility Lock: ${st.structures.length} structure(s)${lockStore.lastLock ? ` · last digest ${shortHash(lockStore.lastLock.lockDigestSha256)}` : ''}${v ? ` · verify=${v.status}` : ''} (use lock export|verify|methods [md|latex|html] [copy|download])`,
    }))
    return true
  }

  if (cmd === 'qscore') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const qs = useQScoreStore.getState()
    if (arg1 === 'off' || arg1 === 'clear') {
      qs.clear()
      ok(tt({ zh: '已清除 Cryo-EM Q-score 与未建模密度峰叠加层', en: 'Cleared Cryo-EM Q-score & unmodeled peak overlay' }))
      return true
    }
    if (arg1 === 'color') {
      if (!qs.report) { err(tt({ zh: '请先运行 qscore 计算逐残基 Q-score', en: 'Run qscore first before coloring' })); return true }
      qs.colorByQScore()
      ok(tt({ zh: '已按逐残基 Q-score 为 3D 模型着色', en: 'Colored 3D model by per-residue Q-score' }))
      return true
    }
    void qs.compute()
    ok(tt({ zh: '正在计算 Cryo-EM 逐残基 Q-score 与未建模正残差密度峰（详见 Maps 面板）', en: 'Computing per-residue Cryo-EM Q-score & unmodeled density peaks (see Maps panel)' }))
    return true
  }

  if (cmd === 'locres' || cmd === 'localres') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const lr = useLocResStore.getState()
    if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
      clearLocalResolutionMap()
      ok(tt({ zh: '已清除局部分辨率表面着色', en: 'Cleared local resolution surface coloring' }))
      return true
    }
    if (arg1 === 'range' && parts.length >= 4) {
      const lo = Number(parts[2]), hi = Number(parts[3])
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
        err(tt({ zh: '用法：locres range <最小Å> <最大Å>', en: 'Usage: locres range <minA> <maxA>' }))
        return true
      }
      updateLocalResolutionStyle({ minA: lo, maxA: hi })
      ok(tt({ zh: `局部分辨率色阶范围已设为 ${lo.toFixed(1)}–${hi.toFixed(1)} Å`, en: `Local resolution range set to ${lo.toFixed(1)}–${hi.toFixed(1)} Å` }))
      return true
    }
    if (arg1 === 'palette' || arg1 === 'color') {
      const p = (parts[2] ?? '').toLowerCase() as LocResPalette
      if (!['chimerax', 'rainbow', 'viridis', 'rdbu'].includes(p)) {
        err(tt({ zh: '支持色板：chimerax | rainbow | viridis | rdbu', en: 'Supported palettes: chimerax | rainbow | viridis | rdbu' }))
        return true
      }
      updateLocalResolutionStyle({ palette: p })
      ok(tt({ zh: `局部分辨率色板已切换为 ${p}`, en: `Local resolution palette switched to ${p}` }))
      return true
    }
    if (lr.active) {
      ok(tt({
        zh: `局部分辨率着色（${lr.mapName}）：范围 ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · 色板 ${lr.palette}`,
        en: `Local resolution (${lr.mapName}): ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · palette ${lr.palette}`,
      }))
      return true
    }
    ok(tt({ zh: '未加载局部分辨率图——请在 Maps 面板上传 locres.mrc/.ccp4', en: 'No local resolution map loaded — upload locres.mrc/.ccp4 in Maps panel' }))
    return true
  }

  if (cmd === 'conservation' || cmd === 'consurf') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const st = useMolStore.getState()
    const activeId = st.activeId
    const data = activeId ? dataRegistry.get(activeId) : undefined
    const cs = useConservationStore.getState()
    if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
      cs.clear()
      ok(tt({ zh: '已清除序列保守性分析结果', en: 'Cleared sequence conservation analysis' }))
      return true
    }
    if (!data || !activeId) { err(tt({ zh: '请先加载结构再执行 conservation', en: 'Load a structure before running conservation' })); return true }
    if (arg1 === 'demo') {
      const chainArg = parts[2]?.toUpperCase()
      const demo = generateDemoHomologMsa(data, chainArg)
      if (!demo) { err(tt({ zh: '当前结构不含蛋白链', en: 'Active structure has no protein chains' })); return true }
      const report = computeConservationReport(data, demo, {
        structureId: activeId,
        chainId: chainArg,
        metric: cs.metric,
        applyToHomologs: cs.applyToHomologs,
        sourceName: 'Synthetic Demo MSA',
      })
      writeConservationToStructure(data, report)
      cs.setResult(activeId, report)
      st.applyColor('conservation')
      ok(tt({
        zh: `已生成 16 条演示同源 MSA 并应用 color conservation：链 ${report.appliedChains.join(',')} · 均值 ${report.meanGrade.toFixed(1)}/9 · 高保守(≥8) ${report.conservedCount} 残基`,
        en: `Generated 16-seq demo MSA & applied color conservation: chain(s) ${report.appliedChains.join(',')} · mean ${report.meanGrade.toFixed(1)}/9 · conserved(≥8) ${report.conservedCount} res`,
      }))
      return true
    }
    const report = cs.structureId === activeId ? cs.report : null
    if (arg1 === 'color') {
      if (!data.conservationValues) { err(tt({ zh: '尚未计算序列保守性——请在分析面板上传 MSA 或运行 conservation demo', en: 'No conservation scores yet — upload an MSA in Analysis panel or run conservation demo' })); return true }
      st.applyColor('conservation')
      ok(tt({ zh: '已按序列保守性（ConSurf 1–9）着色', en: 'Colored by sequence conservation (ConSurf 1–9)' }))
      return true
    }
    if ((arg1 === 'conserved' || arg1 === 'variable') && report) {
      const atoms: number[] = []
      let cnt = 0
      for (const r of report.residues) {
        if (arg1 === 'conserved' ? r.grade >= 8 : r.grade <= 2) {
          cnt++
          const res = data.residues[r.resIndex]
          if (res) for (let k = res.start; k < res.end; k++) atoms.push(k)
        }
      }
      if (!atoms.length) { err(tt({ zh: '未找到符合阈值的残基', en: 'No residues match threshold' })); return true }
      st.setSelection(activeId, atoms)
      engineRef.current?.fitView([{ structureId: activeId, indices: atoms }])
      ok(tt({
        zh: arg1 === 'conserved' ? `已选中 ${cnt} 个高保守残基 (ConSurf ≥ 8)` : `已选中 ${cnt} 个高可变残基 (ConSurf ≤ 2)`,
        en: arg1 === 'conserved' ? `Selected ${cnt} conserved residues (ConSurf ≥ 8)` : `Selected ${cnt} variable residues (ConSurf ≤ 2)`,
      }))
      return true
    }
    if (arg1 === 'csv' && report) {
      downloadTextFile(
        `${data.name.replace(/\.[^.]+$/, '')}_conservation_${report.chainId}.csv`,
        exportConservationCsv(report),
        'text/csv;charset=utf-8',
      )
      ok(tt({ zh: '已导出序列保守性打分 CSV', en: 'Exported conservation CSV' }))
      return true
    }
    if (report) {
      ok(tt({
        zh: `序列保守性（${report.sourceName}，${report.msaCount} 条序列）：链 ${report.appliedChains.join(',')} · 均值 ${report.meanGrade.toFixed(1)}/9 · 高保守(≥8) ${report.conservedCount} · 高可变(≤2) ${report.variableCount}`,
        en: `Conservation (${report.sourceName}, ${report.msaCount} seqs): chain(s) ${report.appliedChains.join(',')} · mean ${report.meanGrade.toFixed(1)}/9 · conserved(≥8) ${report.conservedCount} · variable(≤2) ${report.variableCount}`,
      }))
      return true
    }
    ok(tt({ zh: '请在分析面板上传 MSA 文件（FASTA/Clustal/Stockholm），或运行 conservation demo 立即预览 ConSurf 着色', en: 'Upload an MSA (FASTA/Clustal/Stockholm) in Analysis panel, or run "conservation demo" to preview ConSurf coloring' }))
    return true
  }

  if (cmd === 'sar') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const sar = useSarWorkbenchStore.getState()
    if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
      sar.clear()
      ok(tt({ zh: '已清除药化多配体 SAR IFP 矩阵', en: 'Cleared MedChem SAR IFP matrix' }))
      return true
    }
    if (arg1 === 'csv') {
      if (!sar.report) {
        err(tt({ zh: '尚未生成 SAR 矩阵——请先运行 sar', en: 'No SAR matrix yet — run "sar" first' }))
        return true
      }
      downloadTextFile(
        `molvision-sar-${new Date().toISOString().slice(0, 10)}.csv`,
        buildSarCsv(sar.report),
        'text/csv;charset=utf-8',
      )
      ok(tt({ zh: `已导出 SAR IFP 矩阵 CSV（${sar.report.ligands.length} 配体 × ${sar.report.residues.length} 口袋残基）`, en: `Exported SAR IFP CSV (${sar.report.ligands.length} ligands × ${sar.report.residues.length} pocket residues)` }))
      return true
    }
    if (arg1 === 'pin') {
      const pinned = sar.pinDiffToReview()
      if (!pinned) {
        err(tt({ zh: '请先运行 sar 并确保至少有 2 个配体可做 Activity Cliff 差分', en: 'Run "sar" with at least 2 ligands before pinning Activity Cliff diff' }))
        return true
      }
      ok(tt({ zh: '已将当前 SAR Activity Cliff 差分写入 3D 评审批注并通知外部宿主', en: 'Pinned SAR Activity Cliff diff to 3D Review & emitted to host' }))
      return true
    }
    void sar.run().then((rep) => {
      if (!rep) {
        err(tt({ zh: 'SAR 计算未发现可对比配体——请先加载对接 Pose 或含配体的多结构', en: 'No comparable ligands found — load docking poses or multi-ligand structures first' }))
        return
      }
      ok(tt({
        zh: `SAR IFP 矩阵完成：${rep.ligands.length} 配体 × ${rep.residues.length} 口袋残基（${rep.ms} ms${rep.inWorker ? ' · Worker' : ''}）· 可用 sar csv / sar pin`,
        en: `SAR IFP matrix ready: ${rep.ligands.length} ligands × ${rep.residues.length} pocket residues (${rep.ms} ms${rep.inWorker ? ' · Worker' : ''}) · use sar csv / sar pin`,
      }))
    })
    ok(tt({ zh: '正在通过 WebWorker 计算药化多配体 SAR IFP 矩阵…', en: 'Computing MedChem SAR IFP matrix in WebWorker…' }))
    return true
  }

  if (cmd === 'autoqc') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const qc = useAutoQcStore.getState()
    if (arg1 === 'clear' || arg1 === 'off' || arg1 === 'reset') {
      qc.clear()
      ok(tt({ zh: '已清除 Auto-QC 预检结果与草稿态 3D 便签', en: 'Cleared Auto-QC receipt & draft 3D pins' }))
      return true
    }
    if (arg1 === 'export') {
      if (!qc.receipt) {
        err(tt({ zh: '尚未生成 Auto-QC 回执——请先运行 autoqc cryoem 或 autoqc medchem', en: 'No Auto-QC receipt yet — run "autoqc cryoem" or "autoqc medchem" first' }))
        return true
      }
      downloadTextFile(
        `molvision-autoqc-${qc.receipt.profile}-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(qc.receipt, null, 2),
        'application/json;charset=utf-8',
      )
      ok(tt({ zh: `已导出 Auto-QC 结构化回执 JSON（${qc.receipt.verdict.toUpperCase()} · Top-${qc.receipt.topIssues.length}）`, en: `Exported Auto-QC receipt JSON (${qc.receipt.verdict.toUpperCase()} · Top-${qc.receipt.topIssues.length})` }))
      return true
    }
    const profile: AutoQcProfile = arg1 === 'medchem' || arg1 === 'sar' ? 'medchem' : 'cryoem'
    const cliOpts = parseAutoQcCliOptions(parts.slice(arg1 === 'cryoem' || arg1 === 'medchem' || arg1 === 'sar' ? 2 : 1))
    void qc.run(profile, cliOpts).then((rep) => {
      if (!rep) {
        err(tt({ zh: '请先加载结构再运行 autoqc 预检', en: 'Load a structure before running autoqc' }))
        return
      }
      const cal = rep.calibration
      const calTag = cal
        ? ` [${cal.resolutionA !== null ? `${cal.resolutionA.toFixed(1)}Å` : 'legacy'}/${cal.regime}${cal.expectedQScore !== null ? ` ExpQ=${cal.expectedQScore.toFixed(2)}` : ''}${cal.oodWarnings.length ? ` OOD:${cal.oodWarnings.join(',')}` : ''}]`
        : ''
      ok(tt({
        zh: `Auto-QC (${rep.profile}) 完成：${rep.verdict.toUpperCase()}${calTag} · 写入 ${rep.topIssues.length}/${rep.totalDetected} 条 Draft 证据钉（${rep.ms} ms）· 可用 autoqc export`,
        en: `Auto-QC (${rep.profile}) done: ${rep.verdict.toUpperCase()}${calTag} · pinned ${rep.topIssues.length}/${rep.totalDetected} Draft pins (${rep.ms} ms) · use autoqc export`,
      }))
    })
    ok(tt({ zh: `正在运行确定性 Auto-QC (${profile}) 预检…`, en: `Running deterministic Auto-QC (${profile})…` }))
    return true
  }

  if (cmd === 'diff') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const rd = useRevisionDiffStore.getState()
    if (arg1 === 'clear' || arg1 === 'off' || arg1 === 'reset') {
      rd.clear()
      ok(tt({ zh: '已清除 3D Revision Diff 并恢复双结构显示', en: 'Cleared 3D Revision Diff & restored structure visibility' }))
      return true
    }
    if (arg1 === 'swipe') {
      if (!rd.report) { err(tt({ zh: '请先运行 diff 生成双版本对比', en: 'Run "diff" first before enabling swipe compare' })); return true }
      const arg2 = (parts[2] ?? '').toLowerCase()
      if (arg2 === 'off') {
        rd.setSwipeActive(false)
        ok(tt({ zh: '已关闭 3D 卷帘分屏对比', en: 'Disabled 3D swipe curtain compare' }))
        return true
      }
      const splitNum = Number(arg2)
      const split = Number.isFinite(splitNum) && splitNum > 0.05 && splitNum < 0.95 ? splitNum : undefined
      rd.setSwipeActive(true, split)
      ok(tt({ zh: '已开启 3D 卷帘分屏对比（拖动视口中线实时对比 Base A / Head B）', en: 'Enabled 3D swipe curtain compare (drag divider to compare Base A / Head B)' }))
      return true
    }
    if (arg1 === 'base' || arg1 === 'head' || arg1 === 'both' || arg1 === 'overlay') {
      if (!rd.report) { err(tt({ zh: '请先运行 diff 生成双版本对比', en: 'Run "diff" first before toggling visibility' })); return true }
      const mode = arg1 === 'overlay' ? 'both' : (arg1 as 'base' | 'head' | 'both')
      rd.setBlinkMode(mode)
      ok(tt({ zh: `Revision Diff 显示模式已切换为 ${mode}`, en: `Revision Diff visibility switched to ${mode}` }))
      return true
    }
    if (arg1 === 'export') {
      if (!rd.report) { err(tt({ zh: '尚未生成 Revision Diff——请先运行 diff', en: 'No Revision Diff yet — run "diff" first' })); return true }
      downloadTextFile(
        `molvision-diff-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(rd.report, null, 2),
        'application/json;charset=utf-8',
      )
      ok(tt({ zh: `已导出 3D Revision Diff JSON（${rd.report.hunks.length} 处变更）`, en: `Exported 3D Revision Diff JSON (${rd.report.hunks.length} hunks)` }))
      return true
    }
    if (arg1 === 'deliver') {
      const bundle = buildDeliveryBundle({ readOnly: true })
      downloadTextFile(
        `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.json`,
        JSON.stringify(bundle, null, 2),
        'application/json;charset=utf-8',
      )
      ok(tt({ zh: `已导出含 3D Revision Diff 的只读交付包（${bundle.revisionDiff?.hunks.length ?? 0} 处变更 · ${bundle.annotations.length} 条便签）`, en: `Exported read-only delivery bundle with Revision Diff (${bundle.revisionDiff?.hunks.length ?? 0} hunks · ${bundle.annotations.length} pins)` }))
      return true
    }
    const st = useMolStore.getState()
    let baseId: string | undefined
    let headId: string | undefined
    if (parts.length >= 3) {
      const findStruct = (q: string) => st.structures.find((s) => s.name.toLowerCase().includes(q.toLowerCase()))?.id
      baseId = findStruct(parts[1])
      headId = findStruct(parts[2])
    }
    const rep = rd.run(baseId, headId)
    if (!rep) {
      err(tt({ zh: '请先加载至少 2 个不同结构再执行 diff（用法：diff [结构A] [结构B]）', en: 'Load at least 2 distinct structures before running diff (usage: diff [base] [head])' }))
      return true
    }
    ok(tt({
      zh: `3D Revision Diff 完成（${rep.baseName} → ${rep.headName}）：Cα RMSD ${rep.globalCaRmsd.toFixed(2)} Å · Clash ${rep.clashscoreBase}→${rep.clashscoreHead} · 退化 ${rep.regressedCount} / 修复 ${rep.fixedCount} / 位移 ${rep.movedCount}（可用 diff base|head|both|export）`,
      en: `3D Revision Diff (${rep.baseName} → ${rep.headName}): Cα RMSD ${rep.globalCaRmsd.toFixed(2)} Å · Clash ${rep.clashscoreBase}→${rep.clashscoreHead} · ${rep.regressedCount} regressed / ${rep.fixedCount} fixed / ${rep.movedCount} moved`,
    }))
    return true
  }

  if (cmd === 'embed') {
    const arg1 = (parts[1] ?? 'copy').toLowerCase()
    if (arg1 === 'card' || arg1 === 'on') {
      useEmbedStore.getState().setEmbedMode('card')
      ok(tt({ zh: '已切换为极简嵌入式 3D 卡片视图（embed studio 可还原完整工作台）', en: 'Switched to minimalist 3D embed card view (run embed studio to restore full studio)' }))
      return true
    }
    if (arg1 === 'studio' || arg1 === 'off') {
      useEmbedStore.getState().setEmbedMode('studio')
      ok(tt({ zh: '已还原为完整 MolVision 工作台视图', en: 'Restored full MolVision Studio view' }))
      return true
    }
    const st = useMolStore.getState()
    const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0]
    const rd = useRevisionDiffStore.getState().report
    const origin = typeof window !== 'undefined' ? `${window.location.origin}/` : '/'
    const url = buildEmbedCardUrl(origin, rd
      ? { pdb: rd.baseName.slice(0, 4), head: rd.headName.slice(0, 4), swipe: true, caption: `${rd.baseName} → ${rd.headName}` }
      : { pdb: active?.name.slice(0, 4), spin: true, caption: active?.name })
    const snippet = buildEmbedIframeSnippet(url, { title: active?.name || 'MolVision 3D Card' })
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(snippet)
    }
    ok(tt({ zh: `已生成并复制 <iframe> 嵌入卡片代码：${url}`, en: `Copied <iframe> embed card snippet: ${url}` }))
    return true
  }

  if (cmd === 'traj') {
    const sub = (parts[1] ?? 'analyze').toLowerCase()
    const store = useTrajectoryStore.getState()
    if (sub === 'dist' || sub === 'monitor') {
      const a = parts[2]
      const b = parts[3]
      if (!a || !b) {
        err(tt({ zh: '用法：traj dist A:142 B:85', en: 'Usage: traj dist A:142 B:85' }))
        return true
      }
      const res = store.addDistanceMonitor(a, b)
      if (!res.ok || !res.report) {
        err(res.error ?? tt({ zh: '添加距离监控失败', en: 'Failed to add distance monitor' }))
        return true
      }
      const mon = res.report.customMonitors[res.report.customMonitors.length - 1]
      ok(tt({
        zh: `已监控 ${mon.label}：${mon.min.toFixed(2)}–${mon.max.toFixed(2)} Å（振幅 Δ${mon.amplitude.toFixed(2)} Å，最大张开在第 ${mon.maxFrame + 1} 帧）`,
        en: `Tracking ${mon.label}: ${mon.min.toFixed(2)}–${mon.max.toFixed(2)} Å (Δ${mon.amplitude.toFixed(2)} Å, peak at Frame ${mon.maxFrame + 1})`,
      }))
      return true
    }
    if (sub === 'frame' || sub === 'goto') {
      const rep = store.report ?? store.analyze()
      if (!rep) {
        err(tt({ zh: '当前未加载多构象/轨迹结构', en: 'No multi-frame ensemble loaded' }))
        return true
      }
      const n = Number(parts[2])
      if (!Number.isFinite(n) || n < 1 || n > rep.frameCount) {
        err(tt({ zh: `帧号应在 1–${rep.frameCount} 之间`, en: `Frame must be between 1 and ${rep.frameCount}` }))
        return true
      }
      const f = Math.round(n) - 1
      store.jumpToFrame(f)
      ok(tt({
        zh: `已跳转至 Frame ${f + 1}/${rep.frameCount}：RMSD ${rep.rmsdSeries[f].toFixed(2)} Å · Rg ${rep.rgSeries[f].toFixed(2)} Å`,
        en: `Jumped to Frame ${f + 1}/${rep.frameCount}: RMSD ${rep.rmsdSeries[f].toFixed(2)} Å · Rg ${rep.rgSeries[f].toFixed(2)} Å`,
      }))
      return true
    }
    if (sub === 'pin') {
      const rep = store.report ?? store.analyze()
      if (!rep) {
        err(tt({ zh: '当前未加载多构象/轨迹结构', en: 'No multi-frame ensemble loaded' }))
        return true
      }
      const n = parts[2] ? Number(parts[2]) - 1 : undefined
      const targetFrame = n !== undefined && Number.isFinite(n)
        ? Math.max(0, Math.min(Math.round(n), rep.frameCount - 1))
        : rep.maxRmsdFrame
      store.pinFrame(targetFrame)
      ok(tt({
        zh: `已将 Frame ${targetFrame + 1} 写入 3D Review Pin（RMSD ${rep.rmsdSeries[targetFrame].toFixed(2)} Å）`,
        en: `Pinned Frame ${targetFrame + 1} to 3D Review (RMSD ${rep.rmsdSeries[targetFrame].toFixed(2)} Å)`,
      }))
      return true
    }
    if (sub === 'export') {
      const rep = store.report ?? store.analyze()
      if (!rep) {
        err(tt({ zh: '当前未加载多构象/轨迹结构', en: 'No multi-frame ensemble loaded' }))
        return true
      }
      const fmt = (parts[2] ?? 'svg').toLowerCase()
      if (fmt === 'csv') {
        const csv = buildTrajectoryCsv(rep)
        if (typeof document !== 'undefined') {
          const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `${rep.structureName}-trajectory.csv`
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
        }
        ok(tt({ zh: `已导出 ${rep.frameCount} 帧轨迹 CSV 数据表`, en: `Exported ${rep.frameCount}-frame trajectory CSV` }))
        return true
      }
      const svg = buildTrajectorySvg(rep, { mode: store.chartMode })
      if (typeof document !== 'undefined') {
        const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${rep.structureName}-trajectory.svg`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      }
      ok(tt({ zh: `已导出 ${rep.frameCount} 帧轨迹矢量 SVG 图`, en: `Exported ${rep.frameCount}-frame trajectory SVG` }))
      return true
    }
    const rep = store.analyze()
    if (!rep) {
      err(tt({ zh: '当前未加载含多构象/轨迹的结构（请加载多 MODEL PDB/mmCIF 或先执行 morph）', en: 'No multi-frame ensemble loaded (load a multi-MODEL structure or run morph first)' }))
      return true
    }
    const topGate = rep.autoMonitors[0]
    ok(tt({
      zh: `3DVA 构象时间序列分析完成（${rep.frameCount} 帧，${rep.computedMs} ms）：峰值 RMSD ${rep.maxRmsd.toFixed(2)} Å（F${rep.maxRmsdFrame + 1}）· ΔRg ${rep.rgDelta.toFixed(2)} Å${topGate ? ` · 自动门控 ${topGate.label} Δ${topGate.amplitude.toFixed(2)} Å` : ''}`,
      en: `3DVA trajectory ready (${rep.frameCount} frames, ${rep.computedMs} ms): Peak RMSD ${rep.maxRmsd.toFixed(2)} Å (F${rep.maxRmsdFrame + 1}) · ΔRg ${rep.rgDelta.toFixed(2)} Å${topGate ? ` · Top gate ${topGate.label} Δ${topGate.amplitude.toFixed(2)} Å` : ''}`,
    }))
    return true
  }

  if (cmd === 'fig') {
    const sub = (parts[1] ?? 'status').toLowerCase()
    const fg = useFigureGridStore.getState()
    const parseSlotIdx = (token?: string): number => {
      const k = (token ?? 'A').trim().toUpperCase()
      if (k === 'A' || k === '1') return 0
      if (k === 'B' || k === '2') return 1
      if (k === 'C' || k === '3') return 2
      if (k === 'D' || k === '4') return 3
      return -1
    }

    if (sub === 'layout') {
      const id = (parts[2] ?? '').toLowerCase() as FigureGridLayoutId
      if (!FIGURE_GRID_LAYOUTS[id]) {
        err(tt({ zh: '用法：fig layout 2x2 | 1+2 | 1x3 | 2x1', en: 'Usage: fig layout 2x2 | 1+2 | 1x3 | 2x1' }))
        return true
      }
      fg.setLayout(id)
      ok(tt({ zh: `已切换多面板组图网格为 ${FIGURE_GRID_LAYOUTS[id].labelZh}`, en: `Figure Composer layout set to ${FIGURE_GRID_LAYOUTS[id].labelEn}` }))
      return true
    }

    if (sub === 'snap') {
      const idx = parseSlotIdx(parts[2])
      if (idx < 0) {
        err(tt({ zh: '用法：fig snap A|B|C|D [标题]', en: 'Usage: fig snap A|B|C|D [caption]' }))
        return true
      }
      const caption = parts.slice(3).join(' ').trim() || undefined
      const res = fg.captureViewportToSlot(idx, caption)
      if (!res.ok) {
        err(res.error ?? tt({ zh: '3D 视口抓图失败', en: 'Failed to snap 3D viewport' }))
        return true
      }
      ok(tt({ zh: `已抓取当前 3D 视口（2×）装入面板 ${['A', 'B', 'C', 'D'][idx]}`, en: `Captured 2× 3D viewport into Panel ${['A', 'B', 'C', 'D'][idx]}` }))
      return true
    }

    if (sub === 'chart') {
      const idx = parseSlotIdx(parts[2])
      const kind = (parts[3] ?? 'traj').toLowerCase() as FigureChartKind
      if (idx < 0 || !['traj', 'ligplot', 'pae'].includes(kind)) {
        err(tt({ zh: '用法：fig chart A|B|C|D traj|ligplot|pae', en: 'Usage: fig chart A|B|C|D traj|ligplot|pae' }))
        return true
      }
      const res = fg.attachChartToSlot(idx, kind)
      if (!res.ok) {
        err(res.error ?? tt({ zh: '装入图谱失败', en: 'Failed to attach chart' }))
        return true
      }
      ok(tt({ zh: `已将 ${kind.toUpperCase()} 图谱装入面板 ${['A', 'B', 'C', 'D'][idx]}`, en: `Attached ${kind.toUpperCase()} chart to Panel ${['A', 'B', 'C', 'D'][idx]}` }))
      return true
    }

    if (sub === 'jump' || sub === 'restore') {
      const idx = parseSlotIdx(parts[2])
      if (idx < 0) {
        err(tt({ zh: '用法：fig jump A|B|C|D', en: 'Usage: fig jump A|B|C|D' }))
        return true
      }
      const res = fg.restoreSlotView(idx)
      if (!res.ok) {
        err(res.error ?? tt({ zh: '还原面板视角失败', en: 'Failed to restore panel view' }))
        return true
      }
      ok(tt({ zh: `已还原面板 ${['A', 'B', 'C', 'D'][idx]} 的拍摄相机视角`, en: `Restored Panel ${['A', 'B', 'C', 'D'][idx]} camera view` }))
      return true
    }

    if (sub === 'rerender' || sub === 'refresh') {
      const res = fg.rerenderAllSlots()
      if (!res.ok) {
        err(res.error ?? tt({ zh: '没有可重拍的活体配方槽位', en: 'No re-renderable live recipe slots' }))
        return true
      }
      ok(tt({
        zh: `已按活体配方一键重拍 ${res.updated} 格（跳过 ${res.skipped} 格，原视角已恢复）`,
        en: `Re-rendered ${res.updated} panel(s) from live recipes (${res.skipped} skipped, view restored)`,
      }))
      return true
    }

    if (sub === 'recipe') {
      const bundle = serializeFigureRecipe({
        layout: fg.layout,
        title: fg.title,
        footnote: fg.footnote,
        theme: fg.theme,
        labelStyle: fg.labelStyle,
        slots: fg.slots,
      })
      if (typeof document !== 'undefined') {
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `molvision-figure-${fg.layout}.molvision-fig-recipe.json`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      }
      ok(tt({ zh: `已导出组图活体配方（${fg.layout}）`, en: `Exported live figure recipe (${fg.layout})` }))
      return true
    }

    if (sub === 'clear') {
      fg.clearAll()
      ok(tt({ zh: '已清空多面板组图器全部槽位', en: 'Cleared all Figure Composer panel slots' }))
      return true
    }

    if (sub === 'export') {
      const fmt = (parts[2] ?? 'png').toLowerCase()
      const doc = {
        layout: fg.layout,
        title: fg.title,
        footnote: fg.footnote,
        theme: fg.theme,
        labelStyle: fg.labelStyle,
        slots: fg.slots,
      }
      if (fmt === 'svg') {
        const svg = buildFigureGridSvg(doc, { hideEmptyPlaceholders: true })
        if (typeof document !== 'undefined') {
          const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `molvision-figure-${fg.layout}.svg`
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
        }
        ok(tt({ zh: `已导出多面板矢量 SVG（${fg.layout}）`, en: `Exported multi-panel vector SVG (${fg.layout})` }))
        return true
      }
      const dpi = Number(parts[3]) === 150 ? 150 : 300
      void exportFigureGridPng(doc, { dpi, widthMm: 180 })
      ok(tt({ zh: `正在导出 ${dpi} DPI 多面板出版 PNG（${fg.layout}，双栏 180 mm）`, en: `Exporting ${dpi} DPI multi-panel PNG (${fg.layout}, 180 mm double-column)` }))
      return true
    }

    const spec = FIGURE_GRID_LAYOUTS[fg.layout]
    const filled = fg.slots.slice(0, spec.slotCount).filter((s) => s.kind !== 'empty').length
    ok(tt({
      zh: `多面板组图器：${spec.labelZh}（已填 ${filled}/${spec.slotCount} 格）· 可用 fig layout|snap|jump|rerender|chart|recipe|export|clear`,
      en: `Figure Composer: ${spec.labelEn} (${filled}/${spec.slotCount} filled) · use fig layout|snap|jump|rerender|chart|recipe|export|clear`,
    }))
    return true
  }

  if (cmd === 'catalog') {
    const sub = (parts[1] ?? 'status').toLowerCase()
    const st = useLocalCatalogStore.getState()

    if (sub === 'clear') {
      st.clearCatalog()
      ok(tt({ zh: '已清空本地结构库目录索引', en: 'Cleared Local Structure Catalog index' }))
      return true
    }

    if (sub === 'reset') {
      st.resetFilter()
      ok(tt({ zh: `已重置本地结构库筛选（共 ${st.entries.length} 项）`, en: `Reset catalog filters (${st.entries.length} entries)` }))
      return true
    }

    if (sub === 'filter' || sub === 'search') {
      const query = parts.slice(2).join(' ').trim()
      st.setFilter({ query })
      const matched = filterAndSortCatalog(useLocalCatalogStore.getState().entries, useLocalCatalogStore.getState().filter)
      ok(tt({
        zh: query ? `结构库筛选 "${query}"：匹配 ${matched.length}/${st.entries.length} 项` : `已清空结构库关键词筛选（${matched.length} 项）`,
        en: query ? `Catalog filter "${query}": ${matched.length}/${st.entries.length} match(es)` : `Cleared catalog query (${matched.length} entries)`,
      }))
      return true
    }

    if (sub === 'ligand' || sub === 'lig') {
      const raw = (parts[2] ?? '').trim()
      const lig = raw.toLowerCase() === 'off' || raw.toLowerCase() === 'all' ? '' : raw.toUpperCase()
      st.setFilter({ ligand: lig })
      const matched = filterAndSortCatalog(useLocalCatalogStore.getState().entries, useLocalCatalogStore.getState().filter)
      ok(tt({
        zh: lig ? `结构库按配体 ${lig} 筛选：匹配 ${matched.length} 项` : `已清除配体筛选（${matched.length} 项）`,
        en: lig ? `Catalog ligand filter ${lig}: ${matched.length} match(es)` : `Cleared ligand filter (${matched.length} entries)`,
      }))
      return true
    }

    if (sub === 'res' || sub === 'resolution') {
      const raw = (parts[2] ?? '').trim().toLowerCase()
      if (!raw || raw === 'off' || raw === 'all') {
        st.setFilter({ maxResolution: null })
        const matched = filterAndSortCatalog(useLocalCatalogStore.getState().entries, useLocalCatalogStore.getState().filter)
        ok(tt({ zh: `已清除分辨率上限筛选（${matched.length} 项）`, en: `Cleared resolution ceiling (${matched.length} entries)` }))
        return true
      }
      const val = Number(raw)
      if (!Number.isFinite(val) || val <= 0 || val > 50) {
        err(tt({ zh: '用法：catalog res <0.5-50 Å | off>', en: 'Usage: catalog res <0.5-50 Å | off>' }))
        return true
      }
      st.setFilter({ maxResolution: val })
      const matched = filterAndSortCatalog(useLocalCatalogStore.getState().entries, useLocalCatalogStore.getState().filter)
      ok(tt({
        zh: `结构库分辨率上限设为 ≤${val} Å：匹配 ${matched.length} 项`,
        en: `Catalog resolution ceiling set to ≤${val} Å: ${matched.length} match(es)`,
      }))
      return true
    }

    if (sub === 'sort') {
      const key = (parts[2] ?? '').toLowerCase()
      const map: Record<string, CatalogSortBy> = {
        name: 'name',
        res: 'resolution',
        resolution: 'resolution',
        mtime: 'mtime',
        recent: 'mtime',
        atoms: 'atoms',
        size: 'size',
      }
      const sortBy = map[key]
      if (!sortBy) {
        err(tt({ zh: '用法：catalog sort name|res|mtime|atoms|size', en: 'Usage: catalog sort name|res|mtime|atoms|size' }))
        return true
      }
      const sortDir = sortBy === 'name' || sortBy === 'resolution' ? 'asc' : 'desc'
      st.setFilter({ sortBy, sortDir })
      ok(tt({ zh: `结构库排序已切换为 ${sortBy} (${sortDir})`, en: `Catalog sort set to ${sortBy} (${sortDir})` }))
      return true
    }

    const facets = collectCatalogFacets(st.entries)
    const matched = filterAndSortCatalog(st.entries, st.filter)
    const topLigs = facets.ligands.slice(0, 4).map((l) => `${l.id}(${l.count})`).join(', ')
    ok(tt({
      zh: `本地结构库：${st.dirName ? `目录=${st.dirName}` : '未索引'} · 条目=${matched.length}/${st.entries.length}（${facets.structureCount} 结构 / ${facets.mapCount} 密度图）${topLigs ? ` · 配体=${topLigs}` : ''} · 用法：catalog filter|ligand|res|sort|reset|clear`,
      en: `Local Catalog: ${st.dirName ? `dir=${st.dirName}` : 'idle'} · entries=${matched.length}/${st.entries.length} (${facets.structureCount} struct / ${facets.mapCount} map)${topLigs ? ` · ligands=${topLigs}` : ''} · use catalog filter|ligand|res|sort|reset|clear`,
    }))
    return true
  }

  return false
}

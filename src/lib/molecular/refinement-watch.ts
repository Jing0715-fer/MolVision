// MolVision v7.5–v7.7 本地精修目录实时热监听与主动修模闭环引擎（File System Access API，零后端、零外部依赖）
// 自动监测 Phenix / Coot / CryoSPARC 精修输出目录的新增/更新 .pdb/.cif 文件，
// 经双稳态防半写入校验后自动触发 Base→Head 3D Revision Diff + Auto-QC Delta 增量评估、
// 退化红线告警、Top-5 退化残基飞镜与 12 Å 密度盒裁剪、Coot/ChimeraX 一键回跳脚本导出与收敛状态判定。
import { create } from 'zustand'
import { parseStructure } from './parser'
import { engineRef, useMolStore } from './store'
import { textRegistry } from './text-registry'
import { useRevisionDiffStore, type RevisionDiffReport } from './revision-diff'
import { useAutoQcStore, type AutoQcProfile, type AutoQcReceiptV1, type AutoQcVerdict } from './auto-qc'
import { useMapStore } from './map-store'
import { setMapZoneFromIndices } from './map-load'

export const WATCH_DEFAULT_INTERVAL_MS = 2500
export const WATCH_MIN_INTERVAL_MS = 1000
export const WATCH_MAX_INTERVAL_MS = 10_000
export const WATCH_DEFAULT_MAX_RETAINED = 3
export const WATCH_MAX_HISTORY = 20
export const WATCH_STABLE_TICKS_REQUIRED = 2
export const WATCH_DEFAULT_REGRESSED_QUEUE_MAX = 5
export const WATCH_DEFAULT_CARVE_RADIUS_A = 12.0

export interface RefinementRedlineConfig {
  /** 允许的 Clashscore 恶化上限（ΔClash > maxClashDelta 触发红线，默认 +2.0） */
  maxClashDelta: number
  /** 允许的 Ramachandran Outlier 增量上限（ΔRama > maxRamaOutlierDelta 触发红线，默认 0） */
  maxRamaOutlierDelta: number
  /** 允许的密度图拟合度 (Q-score / RSCC) 下降下限（Δ < minMapFitDelta 触发红线，默认 -0.03） */
  minMapFitDelta: number
}

export const DEFAULT_REFINEMENT_REDLINES: RefinementRedlineConfig = {
  maxClashDelta: 2.0,
  maxRamaOutlierDelta: 0,
  minMapFitDelta: -0.03,
}

export interface RefinementRedlineBreach {
  metric: 'clash' | 'rama' | 'qscore' | 'rscc'
  delta: number
  threshold: number
  label: string
}

export interface RegressedResidueItem {
  id: string
  hunkId: string
  chainId: string
  resName: string
  resSeq: number
  endResSeq: number
  label: string
  summary: string
  severity: 'P0' | 'P1'
  caShiftA: number
  anchorPos: [number, number, number]
  headAtoms: number[]
  structureId: string
  fileName: string
}

export interface RefinementConvergenceConfig {
  /** 判定收敛所需连续无退化且低 RMSD 的有效精修轮数（默认 2） */
  requiredCleanCycles: number
  /** 收敛判定的全局 Cα RMSD 上限（Å，默认 0.15） */
  maxCaRmsdA: number
}

export const DEFAULT_CONVERGENCE_CONFIG: RefinementConvergenceConfig = {
  requiredCleanCycles: 2,
  maxCaRmsdA: 0.15,
}

export interface RefinementConvergenceState {
  converged: boolean
  cleanStreak: number
  requiredCleanCycles: number
  maxCaRmsdA: number
  lastCaRmsd: number | null
  reason: string
}

const STRUCTURE_EXT_RE = /\.(pdb|ent|cif|mmcif)$/i
const IGNORED_FILE_RE = /(^\.|\.(tmp|bak|swp|part|crdownload)$|~$)/i

/** 兼容浏览器 FileSystemFileHandle 与单测 Mock 的最小文件句柄接口 */
export interface FsFileHandleLike {
  kind: 'file'
  name: string
  getFile: () => Promise<{ name: string; size: number; lastModified: number; text: () => Promise<string> }>
}

/** 兼容浏览器 FileSystemDirectoryHandle 与单测 Mock 的最小目录句柄接口 */
export interface FsDirectoryHandleLike {
  kind: 'directory'
  name: string
  values: () => AsyncIterable<FsFileHandleLike | { kind: string; name: string }>
}

export interface WatchedFileMeta {
  name: string
  size: number
  lastModified: number
}

export interface PendingFileCandidate extends WatchedFileMeta {
  stableTicks: number
}

export interface CommittedFileEntry {
  size: number
  lastModified: number
}

export interface StabilityStepResult {
  ready: WatchedFileMeta[]
  pending: Record<string, PendingFileCandidate>
  committed: Record<string, CommittedFileEntry>
}

export interface RefinementCycleDelta {
  clashscoreDelta: number | null
  ramaOutlierDelta: number | null
  qScoreDelta: number | null
  rsccDelta: number | null
  totalIssuesDelta: number | null
  globalCaRmsd: number | null
  regressedHunks: number
  fixedHunks: number
  movedHunks: number
  verdictBefore: AutoQcVerdict | null
  verdictAfter: AutoQcVerdict | null
  improved: boolean
  redlineBreaches: RefinementRedlineBreach[]
  hasRedlineAlert: boolean
}

export interface RefinementCycleRecord {
  cycle: number
  detectedAt: string
  fileName: string
  structureId: string
  baseStructureId: string | null
  baseFileName: string | null
  atomCount: number
  residueCount: number
  delta: RefinementCycleDelta
  regressedQueue: RegressedResidueItem[]
}

export type RefinementWatchStatus = 'idle' | 'watching' | 'paused' | 'error'

// ---------- 纯函数工具（零 DOM 依赖，可直接单测） ----------

/** 判定文件名是否为可监听的原子结构文件（排除隐藏/临时/半写后缀） */
export function isWatchableStructureFile(name: string): boolean {
  const clean = name.trim()
  if (!clean || IGNORED_FILE_RE.test(clean)) return false
  return STRUCTURE_EXT_RE.test(clean)
}

export function inferStructureFormat(name: string): 'pdb' | 'cif' {
  return /\.(cif|mmcif)$/i.test(name) ? 'cif' : 'pdb'
}

/** 自然序号比较（确保 refine_2.pdb 排在 refine_10.pdb 之前） */
export function naturalCompareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

/** 将当前目录已有文件标记为已提交基线，避免启动监听时重复加载历史旧文件 */
export function seedDirectorySnapshot(scanned: readonly WatchedFileMeta[]): Record<string, CommittedFileEntry> {
  const committed: Record<string, CommittedFileEntry> = {}
  for (const f of scanned) {
    if (!isWatchableStructureFile(f.name) || f.size <= 0) continue
    committed[f.name] = { size: f.size, lastModified: f.lastModified }
  }
  return committed
}

/**
 * 双稳态防半写入状态机：
 * - 文件新增或 size/lastModified 变化时进入 pending（stableTicks = 1）
 * - 连续 requiredStableTicks 次轮询 size 与 lastModified 完全不变时释放至 ready 并写入 committed
 * - 仍在写入中的文件（size 或 lastModified 持续变动）自动重置 stableTicks = 1，防止读取截断文件
 */
export function advanceStabilityState(
  scanned: readonly WatchedFileMeta[],
  prevCommitted: Readonly<Record<string, CommittedFileEntry>>,
  prevPending: Readonly<Record<string, PendingFileCandidate>>,
  requiredStableTicks = WATCH_STABLE_TICKS_REQUIRED,
): StabilityStepResult {
  const reqTicks = Math.max(1, Math.round(requiredStableTicks))
  const committed: Record<string, CommittedFileEntry> = { ...prevCommitted }
  const nextPending: Record<string, PendingFileCandidate> = {}
  const ready: WatchedFileMeta[] = []

  for (const f of scanned) {
    if (!isWatchableStructureFile(f.name) || f.size <= 0) continue

    const done = committed[f.name]
    if (done && done.size === f.size && done.lastModified === f.lastModified) {
      continue
    }

    const prev = prevPending[f.name]
    if (prev && prev.size === f.size && prev.lastModified === f.lastModified) {
      const ticks = prev.stableTicks + 1
      if (ticks >= reqTicks) {
        ready.push({ name: f.name, size: f.size, lastModified: f.lastModified })
        committed[f.name] = { size: f.size, lastModified: f.lastModified }
      } else {
        nextPending[f.name] = { ...f, stableTicks: ticks }
      }
    } else if (reqTicks <= 1) {
      ready.push({ name: f.name, size: f.size, lastModified: f.lastModified })
      committed[f.name] = { size: f.size, lastModified: f.lastModified }
    } else {
      nextPending[f.name] = { ...f, stableTicks: 1 }
    }
  }

  ready.sort((a, b) => a.lastModified - b.lastModified || naturalCompareNames(a.name, b.name))
  return { ready, pending: nextPending, committed }
}

function readNumMetric(summary: Record<string, number | string | null> | undefined, key: string): number | null {
  if (!summary) return null
  const v = summary[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** 纯函数：依据可配置退化红线判定本轮是否存在指标恶化越界 */
export function evaluateRedlineBreaches(
  metrics: {
    clashscoreDelta: number | null
    ramaOutlierDelta: number | null
    qScoreDelta: number | null
    rsccDelta: number | null
  },
  config: RefinementRedlineConfig = DEFAULT_REFINEMENT_REDLINES,
): RefinementRedlineBreach[] {
  const breaches: RefinementRedlineBreach[] = []
  if (metrics.clashscoreDelta !== null && metrics.clashscoreDelta > config.maxClashDelta) {
    breaches.push({
      metric: 'clash',
      delta: metrics.clashscoreDelta,
      threshold: config.maxClashDelta,
      label: `ΔClash +${metrics.clashscoreDelta.toFixed(1)} (> +${config.maxClashDelta.toFixed(1)})`,
    })
  }
  if (metrics.ramaOutlierDelta !== null && metrics.ramaOutlierDelta > config.maxRamaOutlierDelta) {
    breaches.push({
      metric: 'rama',
      delta: metrics.ramaOutlierDelta,
      threshold: config.maxRamaOutlierDelta,
      label: `ΔRama +${metrics.ramaOutlierDelta} (> ${config.maxRamaOutlierDelta})`,
    })
  }
  if (metrics.qScoreDelta !== null && metrics.qScoreDelta < config.minMapFitDelta) {
    breaches.push({
      metric: 'qscore',
      delta: metrics.qScoreDelta,
      threshold: config.minMapFitDelta,
      label: `ΔQ ${metrics.qScoreDelta.toFixed(3)} (< ${config.minMapFitDelta.toFixed(2)})`,
    })
  }
  if (metrics.rsccDelta !== null && metrics.rsccDelta < config.minMapFitDelta) {
    breaches.push({
      metric: 'rscc',
      delta: metrics.rsccDelta,
      threshold: config.minMapFitDelta,
      label: `ΔRSCC ${metrics.rsccDelta.toFixed(3)} (< ${config.minMapFitDelta.toFixed(2)})`,
    })
  }
  return breaches
}

/** 结合前后两轮 Auto-QC 收据与 3D Revision Diff 报告计算精修轮次增量指标及退化红线 */
export function computeRefinementDelta(
  prevQc: AutoQcReceiptV1 | null,
  nextQc: AutoQcReceiptV1 | null,
  diff: RevisionDiffReport | null,
  opts?: {
    redlines?: RefinementRedlineConfig
    prevRscc?: number | null
    nextRscc?: number | null
  },
): RefinementCycleDelta {
  const prevClash = readNumMetric(prevQc?.summary, 'clashscore')
  const nextClash = readNumMetric(nextQc?.summary, 'clashscore')
  const clashscoreDelta =
    prevClash !== null && nextClash !== null ? Math.round((nextClash - prevClash) * 100) / 100 : null

  const prevQ = readNumMetric(prevQc?.summary, 'meanQScore')
  const nextQ = readNumMetric(nextQc?.summary, 'meanQScore')
  const qScoreDelta =
    prevQ !== null && nextQ !== null ? Math.round((nextQ - prevQ) * 1000) / 1000 : null

  const prevRscc = typeof opts?.prevRscc === 'number' && Number.isFinite(opts.prevRscc) ? opts.prevRscc : null
  const nextRscc = typeof opts?.nextRscc === 'number' && Number.isFinite(opts.nextRscc) ? opts.nextRscc : null
  const rsccDelta =
    prevRscc !== null && nextRscc !== null ? Math.round((nextRscc - prevRscc) * 1000) / 1000 : null

  const ramaOutlierDelta = diff ? diff.ramaOutlierDelta : null
  const totalIssuesDelta =
    prevQc && nextQc ? nextQc.totalDetected - prevQc.totalDetected : null
  const globalCaRmsd = diff ? diff.globalCaRmsd : null
  const regressedHunks = diff ? diff.regressedCount : 0
  const fixedHunks = diff ? diff.fixedCount : 0
  const movedHunks = diff ? diff.movedCount : 0

  const redlineBreaches = evaluateRedlineBreaches(
    { clashscoreDelta, ramaOutlierDelta, qScoreDelta, rsccDelta },
    opts?.redlines ?? DEFAULT_REFINEMENT_REDLINES,
  )
  const hasRedlineAlert = redlineBreaches.length > 0

  const improved =
    !hasRedlineAlert &&
    regressedHunks === 0 &&
    (fixedHunks > 0 ||
      (clashscoreDelta !== null && clashscoreDelta < 0) ||
      (ramaOutlierDelta !== null && ramaOutlierDelta < 0) ||
      (qScoreDelta !== null && qScoreDelta > 0.005) ||
      (rsccDelta !== null && rsccDelta > 0.005) ||
      (totalIssuesDelta !== null && totalIssuesDelta < 0))

  return {
    clashscoreDelta,
    ramaOutlierDelta,
    qScoreDelta,
    rsccDelta,
    totalIssuesDelta,
    globalCaRmsd,
    regressedHunks,
    fixedHunks,
    movedHunks,
    verdictBefore: prevQc ? prevQc.verdict : null,
    verdictAfter: nextQc ? nextQc.verdict : null,
    improved,
    redlineBreaches,
    hasRedlineAlert,
  }
}

/** 纯函数：从 Revision Diff 提取并按严重度排序 Top-N 退化残基飞镜队列 */
export function extractRegressedQueue(
  diff: RevisionDiffReport | null,
  structureId: string,
  fileName: string,
  maxItems = WATCH_DEFAULT_REGRESSED_QUEUE_MAX,
): RegressedResidueItem[] {
  if (!diff || !Array.isArray(diff.hunks)) return []
  const regressed = diff.hunks.filter((h) => h.kind === 'regressed')
  const items: RegressedResidueItem[] = regressed.map((h) => {
    const afterColon = h.label.includes(':') ? h.label.slice(h.label.indexOf(':') + 1) : h.label
    const seqStr = String(h.startSeq)
    const seqIdx = afterColon.indexOf(seqStr)
    const resName = seqIdx > 0
      ? afterColon.slice(0, seqIdx).replace(/[^A-Za-z0-9]/g, '') || 'RES'
      : 'RES'
    const hasBoth = h.summary.includes('clash') && h.summary.includes('Rama')
    const severity: 'P0' | 'P1' = hasBoth || h.maxCaShiftA >= 2.0 || h.residueCount >= 3 ? 'P0' : 'P1'
    return {
      id: `${structureId}:${h.id}`,
      hunkId: h.id,
      chainId: h.chainId,
      resName,
      resSeq: h.startSeq,
      endResSeq: h.endSeq,
      label: h.label,
      summary: h.summary,
      severity,
      caShiftA: h.maxCaShiftA,
      anchorPos: [h.anchorPos[0], h.anchorPos[1], h.anchorPos[2]],
      headAtoms: [...h.headAtoms],
      structureId,
      fileName,
    }
  })

  items.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'P0' ? -1 : 1
    if (b.caShiftA !== a.caShiftA) return b.caShiftA - a.caShiftA
    const dc = a.chainId.localeCompare(b.chainId)
    return dc !== 0 ? dc : a.resSeq - b.resSeq
  })
  return items.slice(0, Math.max(1, maxItems))
}

/** 严格白名单清洗脚本标识符（防止 Coot Python / ChimeraX .cxc 字符串逃逸与命令注入） */
export function sanitizeScriptToken(raw: string, fallback = 'model'): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 48)
  return cleaned || fallback
}

function sanitizeChainToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 4)
  return cleaned || 'A'
}

function safeCoord(n: number): string {
  return Number.isFinite(n) ? n.toFixed(3) : '0.000'
}

/** 纯函数：生成 Coot Python 定位与实空间精修辅助脚本（兼容 Coot 0.9.x 与 Coot 1.x，严格防注入） */
export function buildCootRefinementScript(
  items: readonly RegressedResidueItem[],
  opts?: { structureName?: string; zoneRadiusA?: number },
): string {
  const safeName = sanitizeScriptToken(opts?.structureName ?? items[0]?.fileName ?? 'refinement_model')
  const radius = Math.max(4, Math.min(25, opts?.zoneRadiusA ?? WATCH_DEFAULT_CARVE_RADIUS_A))
  const lines: string[] = [
    '# MolVision v7.7 -> Coot Python Refinement Action Script (.py)',
    `# Target Structure: ${safeName}`,
    `# Flagged Regressed Residues: ${items.length} · Map Radius: ${radius.toFixed(1)} A`,
    '# Usage in Coot: Calculate -> Run Script... or coot --script <this_file>.py',
    '',
    'MV_REGRESSED_QUEUE = [',
  ]
  for (const it of items) {
    const ch = sanitizeChainToken(it.chainId)
    const r0 = Number.isFinite(it.resSeq) ? Math.trunc(it.resSeq) : 1
    const r1 = Number.isFinite(it.endResSeq) ? Math.trunc(it.endResSeq) : r0
    const resn = sanitizeScriptToken(it.resName, 'RES')
    const sev = it.severity === 'P0' ? 'P0' : 'P1'
    lines.push(
      `    {"chain": "${ch}", "resno": ${r0}, "end_resno": ${r1}, "resname": "${resn}", "severity": "${sev}", "xyz": (${safeCoord(it.anchorPos[0])}, ${safeCoord(it.anchorPos[1])}, ${safeCoord(it.anchorPos[2])})},`,
    )
  }
  lines.push(
    ']',
    '',
    '_mv_cursor = 0',
    '',
    'def mv_goto(idx=0, imol=0):',
    '    """Center Coot viewport on flagged residue idx and set local density map radius."""',
    '    global _mv_cursor',
    '    if not MV_REGRESSED_QUEUE:',
    '        return',
    '    _mv_cursor = idx % len(MV_REGRESSED_QUEUE)',
    '    item = MV_REGRESSED_QUEUE[_mv_cursor]',
    '    x, y, z = item["xyz"]',
    '    try:',
    `        set_map_radius(${radius.toFixed(1)})`,
    '    except NameError:',
    '        pass',
    '    try:',
    '        set_go_to_atom_chain_residue_atom_name(item["chain"], item["resno"], "CA")',
    '    except Exception:',
    '        try:',
    '            set_rotation_centre(x, y, z)',
    '        except NameError:',
    '            pass',
    '    print("[MolVision] Focused #%d/%d: %s:%s%d (%s)" % (_mv_cursor + 1, len(MV_REGRESSED_QUEUE), item["chain"], item["resname"], item["resno"], item["severity"]))',
    '',
    'def mv_next(imol=0):',
    '    """Advance to next flagged residue in queue."""',
    '    mv_goto(_mv_cursor + 1, imol)',
    '',
    'def mv_refine_current(imol=0, imol_map=1):',
    '    """Trigger real-space sphere/zone refinement around the current flagged residue."""',
    '    if not MV_REGRESSED_QUEUE:',
    '        return',
    '    item = MV_REGRESSED_QUEUE[_mv_cursor]',
    '    r_start = max(1, item["resno"] - 1)',
    '    r_end = item["end_resno"] + 1',
    '    try:',
    '        set_imol_refinement_map(imol_map)',
    '        refine_zone(imol, item["chain"], r_start, r_end, "")',
    '    except Exception as exc:',
    '        print("[MolVision] refine_zone skipped:", exc)',
    '',
    'if MV_REGRESSED_QUEUE:',
    '    mv_goto(0)',
    '',
  )
  return lines.join('\n')
}

/** 纯函数：生成 UCSF ChimeraX 退化残基跳转与 12 Å 局部密度裁剪脚本（.cxc，严格防注入） */
export function buildChimeraXRefinementScript(
  items: readonly RegressedResidueItem[],
  opts?: { structureName?: string; zoneRadiusA?: number },
): string {
  const safeName = sanitizeScriptToken(opts?.structureName ?? items[0]?.fileName ?? 'refinement_model')
  const radius = Math.max(4, Math.min(25, opts?.zoneRadiusA ?? WATCH_DEFAULT_CARVE_RADIUS_A))
  const lines: string[] = [
    '# MolVision v7.7 -> UCSF ChimeraX Refinement Jump Script (.cxc)',
    `# Target Structure: ${safeName}`,
    `# Flagged Regressed Residues: ${items.length} · Density Zone: ${radius.toFixed(1)} A`,
    '# Open in ChimeraX via: open <this_file>.cxc (then run mv_fix_1, mv_fix_2, ...)',
    '',
  ]

  items.forEach((it, idx) => {
    const ch = sanitizeChainToken(it.chainId)
    const r0 = Number.isFinite(it.resSeq) ? Math.trunc(it.resSeq) : 1
    const r1 = Number.isFinite(it.endResSeq) ? Math.trunc(it.endResSeq) : r0
    const span = r1 > r0 ? `${r0}-${r1}` : `${r0}`
    const sel = `/${ch}:${span}`
    lines.push(
      `# #${idx + 1} [${it.severity}] ${ch}:${sanitizeScriptToken(it.resName, 'RES')}${span}`,
      `alias mv_fix_${idx + 1} select ${sel}; show ${sel} atoms; style ${sel} stick; view ${sel}; # volume zone #2 nearAtoms ${sel} range ${radius.toFixed(1)}`,
    )
  })

  if (items.length > 0) {
    const first = items[0]
    const ch = sanitizeChainToken(first.chainId)
    const r0 = Number.isFinite(first.resSeq) ? Math.trunc(first.resSeq) : 1
    const r1 = Number.isFinite(first.endResSeq) ? Math.trunc(first.endResSeq) : r0
    const sel = `/${ch}:${r1 > r0 ? `${r0}-${r1}` : `${r0}`}`
    lines.push(
      '',
      '# Focus top-ranked regressed site immediately',
      `select ${sel}`,
      `show ${sel} atoms`,
      `style ${sel} stick`,
      `view ${sel}`,
      `# Uncomment if density map is loaded as model #2:`,
      `# volume zone #2 nearAtoms ${sel} range ${radius.toFixed(1)}`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

/** 纯函数：根据最近连续 N 轮精修历史判定是否已收敛可准备 Deposition */
export function evaluateRefinementConvergence(
  history: readonly RefinementCycleRecord[],
  config: RefinementConvergenceConfig = DEFAULT_CONVERGENCE_CONFIG,
): RefinementConvergenceState {
  const reqCycles = Math.max(1, Math.min(10, Math.round(config.requiredCleanCycles)))
  const maxRmsd = Math.max(0.01, Math.min(2.0, config.maxCaRmsdA))
  // 仅统计包含上一轮基线比较（baseStructureId !== null）的精修轮次
  const diffed = history.filter((r) => r.baseStructureId !== null)
  const lastCaRmsd = diffed[0]?.delta.globalCaRmsd ?? null

  let cleanStreak = 0
  for (const rec of diffed) {
    const d = rec.delta
    const isClean =
      !d.hasRedlineAlert &&
      d.regressedHunks === 0 &&
      d.verdictAfter !== 'fail' &&
      d.globalCaRmsd !== null &&
      d.globalCaRmsd <= maxRmsd
    if (isClean) {
      cleanStreak++
    } else {
      break
    }
  }

  const converged = cleanStreak >= reqCycles
  const reason = converged
    ? `Converged (${cleanStreak}/${reqCycles} clean cycles, last ΔCα ${lastCaRmsd !== null ? lastCaRmsd.toFixed(2) : '0.00'} Å ≤ ${maxRmsd.toFixed(2)} Å)`
    : diffed.length === 0
      ? 'Awaiting next refinement cycle for Base→Head comparison'
      : diffed[0].delta.hasRedlineAlert
        ? `Blocked by redline alert (${diffed[0].delta.redlineBreaches[0]?.label ?? 'regression'})`
        : diffed[0].delta.regressedHunks > 0
          ? `Blocked by ${diffed[0].delta.regressedHunks} regressed hunk(s)`
          : diffed[0].delta.verdictAfter === 'fail'
            ? 'Blocked by Auto-QC FAIL (P0 anomaly)'
            : lastCaRmsd !== null && lastCaRmsd > maxRmsd
              ? `ΔCα RMSD ${lastCaRmsd.toFixed(2)} Å > ${maxRmsd.toFixed(2)} Å threshold`
              : `Clean streak ${cleanStreak}/${reqCycles} cycles`

  return {
    converged,
    cleanStreak,
    requiredCleanCycles: reqCycles,
    maxCaRmsdA: maxRmsd,
    lastCaRmsd,
    reason,
  }
}

/** 计算显存滑动窗口外可安全回收的旧轮次结构 ID（绝不回收当前 Base/Head） */
export function computeEvictableStructureIds(
  trackedIds: readonly string[],
  maxRetained: number,
  protectedIds: ReadonlySet<string>,
): { evict: string[]; remaining: string[] } {
  const cap = Math.max(2, Math.min(10, Math.round(maxRetained)))
  if (trackedIds.length <= cap) {
    return { evict: [], remaining: [...trackedIds] }
  }
  const evict: string[] = []
  const remaining: string[] = []
  let needEvict = trackedIds.length - cap

  for (const id of trackedIds) {
    if (needEvict > 0 && !protectedIds.has(id)) {
      evict.push(id)
      needEvict--
    } else {
      remaining.push(id)
    }
  }
  return { evict, remaining }
}

/** 检测当前浏览器是否支持 File System Access API 目录选择器 */
export function isFileSystemWatchSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as Record<string, unknown>).showDirectoryPicker === 'function'
  )
}

// ---------- 非响应式运行态句柄（不进 Zustand 序列化） ----------

let activeDirHandle: FsDirectoryHandleLike | null = null
let activeTimer: ReturnType<typeof setInterval> | null = null
let committedSnapshot: Record<string, CommittedFileEntry> = {}
let pendingCandidates: Record<string, PendingFileCandidate> = {}
let lastQcReceipt: AutoQcReceiptV1 | null = null
let lastMeanRscc: number | null = null
let pollInFlight = false

function clearWatchTimer() {
  if (activeTimer !== null) {
    clearInterval(activeTimer)
    activeTimer = null
  }
}

async function scanDirectory(
  dirHandle: FsDirectoryHandleLike,
): Promise<{ metas: WatchedFileMeta[]; handles: Map<string, FsFileHandleLike> }> {
  const metas: WatchedFileMeta[] = []
  const handles = new Map<string, FsFileHandleLike>()
  for await (const entry of dirHandle.values()) {
    if (entry.kind !== 'file' || !isWatchableStructureFile(entry.name)) continue
    const fh = entry as FsFileHandleLike
    try {
      const file = await fh.getFile()
      metas.push({ name: fh.name, size: file.size, lastModified: file.lastModified })
      handles.set(fh.name, fh)
    } catch {
      // 文件可能正在被精修程序独占锁写入，跳过本轮等待下次扫描
    }
  }
  return { metas, handles }
}

// ---------- Zustand Store ----------

interface RefinementWatchState {
  status: RefinementWatchStatus
  supported: boolean
  dirName: string | null
  intervalMs: number
  maxRetained: number
  profile: AutoQcProfile
  redlines: RefinementRedlineConfig
  convergenceConfig: RefinementConvergenceConfig
  convergence: RefinementConvergenceState
  history: RefinementCycleRecord[]
  trackedStructureIds: string[]
  lastScanAt: string | null
  lastError: string | null

  startWatch: (opts?: {
    dirHandle?: FsDirectoryHandleLike
    loadLatestBaseline?: boolean
    profile?: AutoQcProfile
  }) => Promise<{ ok: boolean; error?: string; dirName?: string }>
  pollOnce: () => Promise<{ ingested: number; error?: string }>
  ingestManualCycle: (fileName: string, text: string) => Promise<RefinementCycleRecord>
  flyToRegressedResidue: (
    item: RegressedResidueItem,
    opts?: { carveRadiusA?: number },
  ) => { ok: boolean; carved: boolean; error?: string }
  setRedlines: (patch: Partial<RefinementRedlineConfig>) => void
  setConvergenceConfig: (patch: Partial<RefinementConvergenceConfig>) => void
  pauseWatch: () => void
  resumeWatch: () => void
  stopWatch: () => void
  setIntervalMs: (ms: number) => void
  setMaxRetained: (n: number) => void
  setProfile: (profile: AutoQcProfile) => void
  clearHistory: () => void
}

let watchGen = 0

export const useRefinementWatchStore = create<RefinementWatchState>()((set, get) => {
  const scheduleTimer = () => {
    clearWatchTimer()
    const ms = get().intervalMs
    activeTimer = setInterval(() => {
      if (get().status === 'watching') {
        void get().pollOnce()
      }
    }, ms)
  }

  return {
    status: 'idle',
    supported: isFileSystemWatchSupported(),
    dirName: null,
    intervalMs: WATCH_DEFAULT_INTERVAL_MS,
    maxRetained: WATCH_DEFAULT_MAX_RETAINED,
    profile: 'cryoem',
    redlines: { ...DEFAULT_REFINEMENT_REDLINES },
    convergenceConfig: { ...DEFAULT_CONVERGENCE_CONFIG },
    convergence: evaluateRefinementConvergence([], DEFAULT_CONVERGENCE_CONFIG),
    history: [],
    trackedStructureIds: [],
    lastScanAt: null,
    lastError: null,

    startWatch: async (opts) => {
      try {
        let dirHandle = opts?.dirHandle ?? null
        if (!dirHandle) {
          if (!isFileSystemWatchSupported()) {
            const msg = 'File System Access API (showDirectoryPicker) is not supported in this browser'
            set({ status: 'error', supported: false, lastError: msg })
            return { ok: false, error: msg }
          }
          const picker = (window as unknown as {
            showDirectoryPicker: (o: { mode: 'read' }) => Promise<FsDirectoryHandleLike>
          }).showDirectoryPicker
          dirHandle = await picker({ mode: 'read' })
        }

        clearWatchTimer()
        activeDirHandle = dirHandle
        pendingCandidates = {}
        lastQcReceipt = useAutoQcStore.getState().receipt

        const { metas, handles } = await scanDirectory(dirHandle)
        committedSnapshot = seedDirectorySnapshot(metas)

        const profile = opts?.profile ?? get().profile
        set({
          status: 'watching',
          supported: true,
          dirName: dirHandle.name,
          profile,
          lastScanAt: new Date().toISOString(),
          lastError: null,
        })

        // 若工作台尚无结构且目录已有文件，按需载入最新一份作为初始基线
        if (opts?.loadLatestBaseline && useMolStore.getState().structures.length === 0 && metas.length > 0) {
          const sorted = [...metas].sort(
            (a, b) => b.lastModified - a.lastModified || naturalCompareNames(b.name, a.name),
          )
          const latest = sorted[0]
          const fh = handles.get(latest.name)
          if (fh) {
            const file = await fh.getFile()
            const text = await file.text()
            await get().ingestManualCycle(latest.name, text)
          }
        }

        scheduleTimer()
        return { ok: true, dirName: dirHandle.name }
      } catch (e) {
        // 用户主动取消目录选择框时保持 idle，不置 error
        const errName = e instanceof Error ? e.name : ''
        if (errName === 'AbortError') {
          return { ok: false, error: 'Cancelled' }
        }
        const msg = e instanceof Error ? e.message : 'Failed to open directory for watching'
        set({ status: 'error', lastError: msg })
        return { ok: false, error: msg }
      }
    },

    pollOnce: async () => {
      if (!activeDirHandle || pollInFlight) return { ingested: 0 }
      const gen = watchGen
      pollInFlight = true
      try {
        const { metas, handles } = await scanDirectory(activeDirHandle)
        if (gen !== watchGen) return { ingested: 0 }
        const step = advanceStabilityState(metas, committedSnapshot, pendingCandidates, WATCH_STABLE_TICKS_REQUIRED)
        pendingCandidates = step.pending
        set({ lastScanAt: new Date().toISOString(), lastError: null })

        let ingested = 0
        const nextCommitted: Record<string, CommittedFileEntry> = { ...committedSnapshot }
        for (const item of step.ready) {
          if (gen !== watchGen) break
          const fh = handles.get(item.name)
          if (!fh) continue
          try {
            const file = await fh.getFile()
            if (file.size > 120 * 1024 * 1024) {
              set({ lastError: `Skipped oversized refinement file (${item.name}: ${Math.round(file.size / 1048576)} MB > 120 MB)` })
              continue
            }
            const text = await file.text()
            if (gen !== watchGen) break
            await get().ingestManualCycle(item.name, text)
            nextCommitted[item.name] = { size: item.size, lastModified: item.lastModified }
            ingested++
          } catch (fileErr) {
            // 单个精修文件短暂被 Phenix/Coot 锁写时仅记录错误并保留下次重试，不终止整个监听器
            const fMsg = fileErr instanceof Error ? fileErr.message : `Failed to read ${item.name}`
            set({ lastError: `${item.name}: ${fMsg}` })
            pendingCandidates[item.name] = { ...item, stableTicks: 1 }
          }
        }
        if (gen === watchGen) {
          committedSnapshot = nextCommitted
        }
        return { ingested }
      } catch (e) {
        if (gen !== watchGen) return { ingested: 0 }
        const msg = e instanceof Error ? e.message : 'Directory poll failed'
        set({ status: 'error', lastError: msg })
        clearWatchTimer()
        return { ingested: 0, error: msg }
      } finally {
        if (gen === watchGen) pollInFlight = false
      }
    },

    ingestManualCycle: async (fileName, text) => {
      const mol = useMolStore.getState()
      const prevHead =
        mol.structures.find((s) => s.id === mol.activeId) ??
        mol.structures[mol.structures.length - 1] ??
        null
      const prevQc = lastQcReceipt ?? useAutoQcStore.getState().receipt

      const t0 = performance.now()
      const format = inferStructureFormat(fileName)
      const data = parseStructure(text, fileName, format)
      const newId = useMolStore.getState().addStructure(data, fileName, Math.round(performance.now() - t0))
      textRegistry.set(newId, text)

      // 1. 若存在上一轮基线结构，自动运行 Base→Head 3D Revision Diff
      let diffReport: RevisionDiffReport | null = null
      if (prevHead && prevHead.id !== newId) {
        diffReport = useRevisionDiffStore.getState().run(prevHead.id, newId)
      }

      // 2. 自动运行确定性 Auto-QC（仅生成 Draft，不自动签核）
      const nextQc = await useAutoQcStore.getState().run(get().profile)
      lastQcReceipt = nextQc

      // 若已载入密度图，同步计算结构级平均 RSCC 供 ΔRSCC 红线判定
      let nextRscc: number | null = null
      const eng = engineRef.current
      if (eng?.getMapInfo?.()) {
        const rsccArr = eng.computeResidueRscc?.(data.residues, data.atoms.positions, data.atoms.elements)
        if (rsccArr && rsccArr.length > 0) {
          let sum = 0
          let cnt = 0
          for (let i = 0; i < rsccArr.length; i++) {
            const v = rsccArr[i]
            if (Number.isFinite(v)) {
              sum += v
              cnt++
            }
          }
          if (cnt > 0) nextRscc = Math.round((sum / cnt) * 1000) / 1000
        } else {
          const fit = useMapStore.getState().fitReport
          if (fit && Number.isFinite(fit.overallMeanRscc)) {
            nextRscc = Math.round(fit.overallMeanRscc * 1000) / 1000
          }
        }
      }
      const prevRscc = lastMeanRscc
      lastMeanRscc = nextRscc

      const delta = computeRefinementDelta(prevQc, nextQc, diffReport, {
        redlines: get().redlines,
        prevRscc,
        nextRscc,
      })
      const regressedQueue = extractRegressedQueue(diffReport, newId, fileName, WATCH_DEFAULT_REGRESSED_QUEUE_MAX)

      // 3. 显存窗口滑动回收：超出 maxRetained 的旧中间轮次结构自动卸载，保护当前 Base/Head
      const protectedIds = new Set<string>([newId])
      if (prevHead) protectedIds.add(prevHead.id)
      const nextTracked = [...get().trackedStructureIds, newId]
      const { evict, remaining } = computeEvictableStructureIds(nextTracked, get().maxRetained, protectedIds)
      for (const oldId of evict) {
        useMolStore.getState().removeStructure(oldId)
        textRegistry.delete(oldId)
      }

      const cycleNum = (get().history[0]?.cycle ?? 0) + 1
      const record: RefinementCycleRecord = {
        cycle: cycleNum,
        detectedAt: new Date().toISOString(),
        fileName,
        structureId: newId,
        baseStructureId: prevHead ? prevHead.id : null,
        baseFileName: prevHead ? prevHead.name : null,
        atomCount: data.atoms.count,
        residueCount: data.residues.length,
        delta,
        regressedQueue,
      }

      set((s) => {
        const nextHistory = [record, ...s.history].slice(0, WATCH_MAX_HISTORY)
        return {
          history: nextHistory,
          convergence: evaluateRefinementConvergence(nextHistory, s.convergenceConfig),
          trackedStructureIds: remaining,
          lastError: null,
        }
      })
      return record
    },

    flyToRegressedResidue: (item, opts) => {
      const mol = useMolStore.getState()
      const exists = mol.structures.some((s) => s.id === item.structureId)
      if (!exists) {
        return { ok: false, carved: false, error: `Structure ${item.fileName} is no longer loaded` }
      }
      mol.setActive(item.structureId)
      if (item.headAtoms.length > 0) {
        mol.setSelection(item.structureId, item.headAtoms)
        engineRef.current?.fitView([{ structureId: item.structureId, indices: item.headAtoms }], { buffer: 3.5 })
      }
      let carved = false
      if (engineRef.current?.getMapInfo?.() && item.headAtoms.length > 0) {
        const radius = opts?.carveRadiusA ?? WATCH_DEFAULT_CARVE_RADIUS_A
        const res = setMapZoneFromIndices(item.structureId, item.headAtoms, radius, `Watch ${item.label}`)
        carved = res.ok
      }
      return { ok: true, carved }
    },

    setRedlines: (patch) =>
      set((s) => {
        const nextRedlines: RefinementRedlineConfig = {
          maxClashDelta:
            typeof patch.maxClashDelta === 'number' && Number.isFinite(patch.maxClashDelta)
              ? Math.max(0, Math.min(50, patch.maxClashDelta))
              : s.redlines.maxClashDelta,
          maxRamaOutlierDelta:
            typeof patch.maxRamaOutlierDelta === 'number' && Number.isFinite(patch.maxRamaOutlierDelta)
              ? Math.max(0, Math.min(20, Math.round(patch.maxRamaOutlierDelta)))
              : s.redlines.maxRamaOutlierDelta,
          minMapFitDelta:
            typeof patch.minMapFitDelta === 'number' && Number.isFinite(patch.minMapFitDelta)
              ? Math.max(-0.5, Math.min(0, patch.minMapFitDelta))
              : s.redlines.minMapFitDelta,
        }
        const nextHistory = s.history.map((rec) => {
          const breaches = evaluateRedlineBreaches(rec.delta, nextRedlines)
          return {
            ...rec,
            delta: {
              ...rec.delta,
              redlineBreaches: breaches,
              hasRedlineAlert: breaches.length > 0,
            },
          }
        })
        return {
          redlines: nextRedlines,
          history: nextHistory,
          convergence: evaluateRefinementConvergence(nextHistory, s.convergenceConfig),
        }
      }),

    setConvergenceConfig: (patch) =>
      set((s) => {
        const nextCfg: RefinementConvergenceConfig = {
          requiredCleanCycles:
            typeof patch.requiredCleanCycles === 'number' && Number.isFinite(patch.requiredCleanCycles)
              ? Math.max(1, Math.min(10, Math.round(patch.requiredCleanCycles)))
              : s.convergenceConfig.requiredCleanCycles,
          maxCaRmsdA:
            typeof patch.maxCaRmsdA === 'number' && Number.isFinite(patch.maxCaRmsdA)
              ? Math.max(0.01, Math.min(2.0, patch.maxCaRmsdA))
              : s.convergenceConfig.maxCaRmsdA,
        }
        return {
          convergenceConfig: nextCfg,
          convergence: evaluateRefinementConvergence(s.history, nextCfg),
        }
      }),

    pauseWatch: () => {
      if (get().status !== 'watching') return
      clearWatchTimer()
      set({ status: 'paused' })
    },

    resumeWatch: () => {
      if (get().status !== 'paused' || !activeDirHandle) return
      set({ status: 'watching', lastError: null })
      scheduleTimer()
    },

    stopWatch: () => {
      watchGen++
      clearWatchTimer()
      activeDirHandle = null
      committedSnapshot = {}
      pendingCandidates = {}
      pollInFlight = false
      set({ status: 'idle', dirName: null, lastError: null })
    },

    setIntervalMs: (ms) => {
      const clamped = Math.max(WATCH_MIN_INTERVAL_MS, Math.min(WATCH_MAX_INTERVAL_MS, Math.round(ms)))
      set({ intervalMs: clamped })
      if (get().status === 'watching') scheduleTimer()
    },

    setMaxRetained: (n) => {
      const clamped = Math.max(2, Math.min(10, Math.round(n)))
      set({ maxRetained: clamped })
    },

    setProfile: (profile) => set({ profile }),

    clearHistory: () => {
      lastQcReceipt = null
      lastMeanRscc = null
      set((s) => ({
        history: [],
        trackedStructureIds: [],
        convergence: evaluateRefinementConvergence([], s.convergenceConfig),
      }))
    },
  }
})

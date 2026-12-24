// MolVision v7.0-A 科学基准校准与 OOD 边界门控内核（纯函数、零外部依赖）
// 依据 Pintilie et al. (2020) Q-score 分辨率经验曲线、膜蛋白胶束界面带降权与局部分辨率（LocRes）守卫，
// 消除 3.8–5.0 Å 中低分辨率与膜蛋白体系的 Auto-QC 假阳性告警，同时在 2.0 Å 高分辨体系收紧门槛。
import type { MembraneFitResult } from './membrane-fit'
import type { AnnotationSeverity } from './annotations'

export type QcRegime = 'soluble' | 'membrane' | 'unknown'
export type QcRegimeInput = 'auto' | 'soluble' | 'membrane'
export type ResolutionSource = 'override' | 'emdb' | 'locres' | 'none'

export type OodWarningCode =
  | 'no-density-map'
  | 'low-res-regime'
  | 'very-low-res-regime'
  | 'membrane-belt-attenuated'
  | 'locres-heterogeneous'

export interface AutoQcRunOptions {
  /** 显式指定的全局分辨率（Å），覆盖 EMDB/LocRes 推断值 */
  resolutionA?: number | null
  /** 体系工况：auto 自动检测（复用已拟合膜平面），或强制 soluble / membrane */
  regime?: QcRegimeInput
}

export interface AdaptiveQThresholds {
  resolutionA: number | null
  expectedQ: number | null
  warnMeanQ: number
  failMeanQ: number
  residueLowQ: number
  residueCriticalQ: number
  clashWarn: number
  clashFail: number
  ramaOutlierWarnPct: number
  ramaOutlierFailPct: number
}

export interface AutoQcCalibrationSummary {
  regime: QcRegime
  resolutionA: number | null
  resolutionSource: ResolutionSource
  expectedQScore: number | null
  deltaQ: number | null
  warnThresholdQ: number
  failThresholdQ: number
  residueLowThresholdQ: number
  attenuatedBeltIssues: number
  locResAdjustedIssues: number
  oodWarnings: OodWarningCode[]
}

/** Pintilie et al. (Nature Methods 2020) 经验分辨率 (Å) -> 期望原子 Q-score 锚点表（严格单调递减） */
const Q_RES_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [1.2, 0.84],
  [1.5, 0.80],
  [2.0, 0.72],
  [2.5, 0.64],
  [3.0, 0.55],
  [3.5, 0.44],
  [4.0, 0.34],
  [4.5, 0.25],
  [5.0, 0.18],
  [6.0, 0.11],
  [8.0, 0.05],
]

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000
}

/**
 * 纯函数：根据 Cryo-EM 分辨率（Å）计算 Pintilie 期望 Q-score。
 * 越界分辨率自动钳制在 [1.2, 8.0] Å 范围内，保证单调性与数值稳定性。
 */
export function expectedQScoreForResolution(resolutionA: number): number {
  if (!Number.isFinite(resolutionA)) return 0.55
  const r = clamp(resolutionA, Q_RES_KNOTS[0][0], Q_RES_KNOTS[Q_RES_KNOTS.length - 1][0])
  for (let i = 0; i < Q_RES_KNOTS.length - 1; i++) {
    const [r0, q0] = Q_RES_KNOTS[i]
    const [r1, q1] = Q_RES_KNOTS[i + 1]
    if (r <= r1) {
      const f = r1 > r0 ? (r - r0) / (r1 - r0) : 0
      return round3(q0 + (q1 - q0) * f)
    }
  }
  return Q_RES_KNOTS[Q_RES_KNOTS.length - 1][1]
}

/** v6.1 经典无分辨率回退阈值（保证向后兼容） */
export const LEGACY_CRYOEM_THRESHOLDS: AdaptiveQThresholds = {
  resolutionA: null,
  expectedQ: null,
  warnMeanQ: 0.40,
  failMeanQ: 0.25,
  residueLowQ: 0.20,
  residueCriticalQ: 0.10,
  clashWarn: 8,
  clashFail: 15,
  ramaOutlierWarnPct: 0.5,
  ramaOutlierFailPct: 2.0,
}

/**
 * 纯函数：按分辨率与体系工况（soluble / membrane）计算自适应 Auto-QC 门控阈值。
 * - 当 resolutionA 为 null/无效时，精确回退至 v6.1 经典阈值（100% 向后兼容）。
 * - 高分辨率（≤ 2.5 Å）收紧 Q-score 门槛防止漏报；中低分辨率（≥ 3.8 Å）按曲线下调门槛防止假阳性。
 * - 膜蛋白（membrane）工况给予 0.04 胶束/脂质带 Q-score 宽容偏移。
 */
export function computeAdaptiveThresholds(
  resolutionA: number | null | undefined,
  regime: QcRegime = 'soluble',
): AdaptiveQThresholds {
  if (resolutionA === null || resolutionA === undefined || !Number.isFinite(resolutionA) || resolutionA <= 0) {
    return { ...LEGACY_CRYOEM_THRESHOLDS }
  }
  const res = Math.round(clamp(resolutionA, 1.0, 10.0) * 100) / 100
  const expectedQ = expectedQScoreForResolution(res)
  const memOffset = regime === 'membrane' ? 0.04 : 0

  const warnMeanQ = clamp(round3(expectedQ - 0.12 - memOffset), 0.08, 0.72)
  const failMeanQ = clamp(round3(expectedQ - 0.24 - memOffset), 0.04, warnMeanQ - 0.04)
  const residueLowQ = clamp(round3(expectedQ - 0.26 - memOffset), 0.05, 0.48)
  const residueCriticalQ = clamp(round3(expectedQ - 0.38 - memOffset), 0.02, residueLowQ - 0.03)

  const lowResRelax = res >= 4.0
  return {
    resolutionA: res,
    expectedQ,
    warnMeanQ,
    failMeanQ,
    residueLowQ,
    residueCriticalQ,
    clashWarn: lowResRelax ? 10 : 8,
    clashFail: lowResRelax ? 18 : 15,
    ramaOutlierWarnPct: lowResRelax ? 1.0 : 0.5,
    ramaOutlierFailPct: lowResRelax ? 2.5 : 2.0,
  }
}

/** 判定空间坐标是否落在膜蛋白胶束/脂质界面带（膜边界 ±5 Å 界面环或跨膜疏水表面区） */
export function isPointInMembraneBelt(
  pos: readonly [number, number, number],
  fit: Pick<MembraneFitResult, 'center' | 'normal' | 'thickness'>,
): boolean {
  const dx = pos[0] - fit.center[0]
  const dy = pos[1] - fit.center[1]
  const dz = pos[2] - fit.center[2]
  const signedZ = dx * fit.normal[0] + dy * fit.normal[1] + dz * fit.normal[2]
  const absZ = Math.abs(signedZ)
  const halfH = Math.max(8, fit.thickness / 2)
  // 脂质头基/胶束界面环带：[halfH - 5, halfH + 6] Å
  return absZ >= Math.max(0, halfH - 5) && absZ <= halfH + 6
}

function downgradeSeverity(sev: AnnotationSeverity): AnnotationSeverity {
  if (sev === 'P0') return 'P1'
  if (sev === 'P1') return 'info'
  return 'info'
}

export interface CalibratableIssue {
  kind: string
  severity: AnnotationSeverity
  score: number
  detail: string
  anchorPos: [number, number, number]
  metrics: Record<string, number | string>
}

/**
 * 膜蛋白胶束带降权守卫：
 * 仅针对 Q-score 类密度拟合告警（qscore-dangling / qscore-low）在界面带降权，
 * 避免胶束模糊侧链占满 Top-5 Draft 槽位；严重空间冲突（clash）与 cis-nonPro 仍保持原级。
 */
export function attenuateMembraneBeltIssue<T extends CalibratableIssue>(
  issue: T,
  fit: Pick<MembraneFitResult, 'center' | 'normal' | 'thickness'> | null | undefined,
): { issue: T; attenuated: boolean } {
  if (!fit) return { issue, attenuated: false }
  if (issue.kind !== 'qscore-dangling' && issue.kind !== 'qscore-low') {
    return { issue, attenuated: false }
  }
  if (!isPointInMembraneBelt(issue.anchorPos, fit)) {
    return { issue, attenuated: false }
  }
  return {
    attenuated: true,
    issue: {
      ...issue,
      severity: downgradeSeverity(issue.severity),
      score: Math.round(issue.score * 0.78 * 10) / 10,
      detail: `${issue.detail} [Membrane belt attenuated: micelle/headgroup zone]`,
      metrics: { ...issue.metrics, membraneBelt: 1 },
    },
  }
}

/**
 * 局部分辨率（LocRes）守卫：
 * 当某残基处局部分辨率显著差于全局分辨率（Δres ≥ 0.8 Å）且其 Q-score 处于局部期望范围内时，
 * 自动降级严重度与排序权重，防止柔性外环假阳性抢占核心区告警。
 */
export function adjustIssueForLocalResolution<T extends CalibratableIssue>(
  issue: T,
  localResA: number | null | undefined,
  globalResA: number | null | undefined,
): { issue: T; adjusted: boolean } {
  if (
    localResA === null ||
    localResA === undefined ||
    !Number.isFinite(localResA) ||
    localResA < 0.5 ||
    localResA > 45
  ) {
    return { issue, adjusted: false }
  }
  const refRes = globalResA && Number.isFinite(globalResA) ? globalResA : 3.0
  const localQ = typeof issue.metrics.qScore === 'number' ? issue.metrics.qScore : null
  const localExpected = expectedQScoreForResolution(localResA)

  if (
    (issue.kind === 'qscore-low' || issue.kind === 'qscore-dangling') &&
    localResA - refRes >= 0.8 &&
    localQ !== null &&
    localQ >= localExpected - 0.18
  ) {
    return {
      adjusted: true,
      issue: {
        ...issue,
        severity: downgradeSeverity(issue.severity),
        score: Math.round(issue.score * 0.80 * 10) / 10,
        detail: `${issue.detail} [LocRes ${localResA.toFixed(1)} Å: within local expected Q≈${localExpected.toFixed(2)}]`,
        metrics: { ...issue.metrics, localResA: Number(localResA.toFixed(2)), localExpectedQ: localExpected },
      },
    }
  }
  return {
    adjusted: false,
    issue: {
      ...issue,
      metrics: { ...issue.metrics, localResA: Number(localResA.toFixed(2)) },
    },
  }
}

/** 汇总结构化 OOD 边界提示码（供 UI 胶囊、CLI 与上游 Bridge 回执消费） */
export function collectOodWarnings(input: {
  mapLoaded: boolean
  resolutionA: number | null
  attenuatedBeltIssues: number
  locResSpanA?: number | null
}): OodWarningCode[] {
  const out: OodWarningCode[] = []
  if (!input.mapLoaded) out.push('no-density-map')
  if (input.resolutionA !== null && Number.isFinite(input.resolutionA)) {
    if (input.resolutionA >= 4.5) out.push('very-low-res-regime')
    else if (input.resolutionA >= 3.8) out.push('low-res-regime')
  }
  if (input.attenuatedBeltIssues > 0) out.push('membrane-belt-attenuated')
  if (input.locResSpanA !== null && input.locResSpanA !== undefined && Number.isFinite(input.locResSpanA) && input.locResSpanA >= 2.0) {
    out.push('locres-heterogeneous')
  }
  return out
}

/** 解析命令行中的分辨率与工况参数（支持 `res=3.8`、`--res=3.8`、`3.8A`、`membrane`、`soluble`） */
export function parseAutoQcCliOptions(args: string[]): AutoQcRunOptions {
  const opts: AutoQcRunOptions = {}
  for (const raw of args) {
    const tok = raw.trim().toLowerCase()
    if (!tok) continue
    if (tok === 'membrane' || tok === '--membrane' || tok === 'mem') {
      opts.regime = 'membrane'
      continue
    }
    if (tok === 'soluble' || tok === '--soluble' || tok === 'sol') {
      opts.regime = 'soluble'
      continue
    }
    if (tok === 'auto' || tok === '--auto') {
      opts.regime = 'auto'
      continue
    }
    const kv = tok.match(/^(?:--?)?res(?:olution)?=([0-9]+(?:\.[0-9]+)?)a?$/)
    if (kv) {
      const val = Number(kv[1])
      if (Number.isFinite(val) && val > 0 && val <= 20) opts.resolutionA = val
      continue
    }
    const bare = tok.match(/^([0-9]+(?:\.[0-9]+)?)a?$/)
    if (bare) {
      const val = Number(bare[1])
      if (Number.isFinite(val) && val >= 0.8 && val <= 15) opts.resolutionA = val
    }
  }
  return opts
}

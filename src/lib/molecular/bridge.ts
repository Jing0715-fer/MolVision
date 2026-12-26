// MolVision v6.0-A 外部平台直连嵌入协议（MolVisionBundleV1 + URL / postMessage Bridge）
// 支持上游冷冻电镜 SPA 控制台、靶点评估报告与虚拟筛选平台一键拉起 MolVision 评审视图并双向回传批注/SAR 结果
import { loadStructureText, fetchPdbId } from './loader'
import { fetchAndLoadEmdbMap, loadMapBuffer } from './map-load'
import { dataRegistry, engineRef, useMolStore } from './store'
import { evaluateSelection } from './selection'
import { useAnnotationStore, type AnnotationSeverity, type ReviewAnnotation } from './annotations'
import { useAutoQcStore, type AutoQcProfile, type AutoQcReceiptV1 } from './auto-qc'
import type { AutoQcRunOptions, QcRegimeInput } from './qc-calibration'
import { useRevisionDiffStore, type RevisionDiffReport } from './revision-diff'
import { useDeliveryStore, type DeliverySignOffReceiptV1 } from './delivery-bundle'
import { parseWorkspacePreset, useWorkspacePresetStore } from './workspace-preset'
import {
  buildMethodsParameterTable,
  buildReproLock,
  type MethodsTableFormat,
  type MolVisionLockV1,
} from './repro-lock'

export const BRIDGE_PROTOCOL = 'molvision-bridge/v1' as const
export const BRIDGE_CAPABILITIES = [
  'autoqc-v2',
  'adaptive-calibration',
  'swipe-diff',
  'signoff',
  'embed-card',
  'delivery-v2',
  'lockfile-v1',
] as const
export type BridgeCapability = (typeof BRIDGE_CAPABILITIES)[number]

export interface BundleReceptor {
  name: string
  format?: 'pdb' | 'cif'
  pdbId?: string
  url?: string
  text?: string
}

export interface BundleDensityMap {
  name?: string
  emdbId?: string
  url?: string
  iso?: number
  resolutionA?: number
}

export interface BundleLigand {
  id: string
  name: string
  format?: 'pdb' | 'cif'
  url?: string
  text?: string
  metrics?: Record<string, number | string>
}

export interface BundleInitialPin {
  title: string
  note?: string
  anchorResidue?: string // 例如 "MET793:A" 或 "chain A and resi 793"
  severity?: 'P0' | 'P1' | 'info' | 'warn' | 'blocker'
}

export interface MolVisionBundleV1 {
  version: 1
  workspace?: 'all' | 'cryoem' | 'medchem' | 'antibody' | 'review'
  /** v6.1-B：载入完成后自动运行确定性 Auto-QC 预检并回传 AUTO_QC_COMPLETED 回执 */
  autoQc?: AutoQcProfile
  /** v7.0-B：可选全局分辨率覆盖（Å），未提供时优先取 densityMap.resolutionA */
  resolutionA?: number
  /** v7.0-B：可选体系工况覆盖（auto / soluble / membrane），透传至 v7.0-A 自适应门控 */
  regime?: QcRegimeInput
  /** v6.3-C：可选 Head (B) 修订版本受体（与 receptor Base A 配对执行 3D Revision Diff） */
  headReceptor?: BundleReceptor
  /** v6.3-C：载入 Base + Head 后自动运行 3D Revision Diff 并回传 DIFF_COMPLETED */
  autoDiff?: boolean
  /** v6.3-C：完成 Diff 后自动开启 3D 卷帘分屏对比 */
  autoSwipe?: boolean
  /** v6.3-C：进入只读审阅签收模式（配合顶部签收回执回传宿主） */
  readOnly?: boolean
  receptor: BundleReceptor
  densityMap?: BundleDensityMap
  ligands?: BundleLigand[]
  initialPins?: BundleInitialPin[]
  meta?: {
    sourceApp?: string
    projectId?: string
    title?: string
  }
}

export type BridgeInboundMessage =
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'LOAD_BUNDLE'; bundle: MolVisionBundleV1 }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'FOCUS_TARGET'; selection: string; structureName?: string }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'SET_WORKSPACE'; workspace: string }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'TOGGLE_LIGANDS'; visibleIds: string[] }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'RUN_AUTO_QC'; profile: AutoQcProfile; resolutionA?: number; regime?: QcRegimeInput }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'RUN_DIFF'; baseName?: string; headName?: string; swipe?: boolean }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'SET_SWIPE'; active: boolean; split?: number }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'EXPORT_LOCKFILE'; title?: string }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'EXPORT_METHODS_TABLE'; format?: MethodsTableFormat; title?: string }

export type BridgeOutboundMessage =
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'READY'; version: 1; capabilities?: readonly BridgeCapability[] }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'BUNDLE_LOADED'; ok: boolean; receptorName: string; ligandCount: number; pinCount: number; error?: string }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'PIN_CREATED'; pin: Pick<ReviewAnnotation, 'id' | 'title' | 'body' | 'anchorLabel' | 'anchorPos' | 'severity' | 'status' | 'draft' | 'source' | 'createdAt'> }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'SAR_NOTE_EXPORTED'; payload: unknown }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'AUTO_QC_COMPLETED'; receipt: AutoQcReceiptV1; meta?: MolVisionBundleV1['meta'] | null }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'DIFF_COMPLETED'; report: RevisionDiffReport; meta?: MolVisionBundleV1['meta'] | null }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'REVIEW_SIGNED_OFF'; receipt: DeliverySignOffReceiptV1; meta?: MolVisionBundleV1['meta'] | null }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'LOCKFILE_EXPORTED'; ok: boolean; lock?: MolVisionLockV1; error?: string; meta?: MolVisionBundleV1['meta'] | null }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'METHODS_TABLE_EXPORTED'; ok: boolean; format: MethodsTableFormat; content?: string; error?: string; meta?: MolVisionBundleV1['meta'] | null }

const ALLOWED_ORIGINS_KEY = 'molvision-bridge-allowed-origins'
let lastBundleMeta: MolVisionBundleV1['meta'] | null = null
let activeLigandMap = new Map<string, string>() // bundle ligand.id -> internal structureId
let bridgeMounted = false

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i

/**
 * 纯函数：校验宿主 postMessage 来源是否在允许白名单中。
 * - 默认放行同源、本机回环跨端口（localhost / 127.0.0.1 / [::1]）与本地 file:// 演示
 * - 生产环境支持通过 NEXT_PUBLIC_BRIDGE_ALLOWED_ORIGINS 或 localStorage 自定义逗号分隔白名单
 */
export function isBridgeOriginAllowed(
  origin: string,
  opts?: { currentOrigin?: string; envAllowed?: string; localStorageAllowed?: string | null },
): boolean {
  // 拒绝空串与不透明 'null' 源（防 sandboxed iframe 绕过白名单）
  if (!origin || origin === 'null') return false
  if (opts?.currentOrigin && origin === opts.currentOrigin) return true
  // 仅当自身运行在回环地址（或单测未传 currentOrigin）时放行本机跨端口回环联调
  const currentIsLoopback = !opts?.currentOrigin || LOOPBACK_ORIGIN_RE.test(opts.currentOrigin)
  if (currentIsLoopback && LOOPBACK_ORIGIN_RE.test(origin)) return true
  const checkList = (raw?: string | null): boolean => {
    if (!raw) return false
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean)
    return items.includes('*') || items.includes(origin)
  }
  if (checkList(opts?.envAllowed)) return true
  if (checkList(opts?.localStorageAllowed)) return true
  return false
}

function isOriginAllowed(origin: string): boolean {
  if (typeof window === 'undefined') return false
  let lsRaw: string | null = null
  try {
    lsRaw = window.localStorage.getItem(ALLOWED_ORIGINS_KEY)
  } catch {
    lsRaw = null
  }
  const envRaw = typeof process !== 'undefined' ? process.env?.NEXT_PUBLIC_BRIDGE_ALLOWED_ORIGINS : undefined
  return isBridgeOriginAllowed(origin, {
    currentOrigin: window.location.origin,
    envAllowed: envRaw,
    localStorageAllowed: lsRaw,
  })
}

let verifiedHostOrigin: string | null = null

function resolveHostTargetOrigin(allowHandshakeFallback: boolean): string | null {
  if (verifiedHostOrigin && isOriginAllowed(verifiedHostOrigin)) return verifiedHostOrigin
  if (typeof document !== 'undefined' && document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin
      if (refOrigin && refOrigin !== 'null' && isOriginAllowed(refOrigin)) {
        verifiedHostOrigin = refOrigin
        return refOrigin
      }
    } catch { /* ignore invalid referrer */ }
  }
  if (typeof window !== 'undefined' && window.location.origin && window.location.origin !== 'null') {
    // 同源嵌入直接锁定自身 origin；仅握手 READY 在跨端口回环开发期允许回落
    if (allowHandshakeFallback && LOOPBACK_ORIGIN_RE.test(window.location.origin)) {
      return '*'
    }
    return window.location.origin
  }
  return null
}

function postToHost(msg: BridgeOutboundMessage): void {
  if (typeof window === 'undefined') return
  const target = window.parent && window.parent !== window ? window.parent : window.opener
  if (!target) return
  const targetOrigin = resolveHostTargetOrigin(msg.type === 'READY')
  if (!targetOrigin) return
  try {
    target.postMessage(msg, targetOrigin)
  } catch {
    // 忽略跨源受限错误
  }
}

export function getActiveBridgeMeta(): MolVisionBundleV1['meta'] | null {
  return lastBundleMeta
}

/** 供 v6.0-B/C SAR 工作台回传结构化评估矩阵至宿主系统 */
export function emitSarExportToHost(payload: unknown): void {
  postToHost({ protocol: BRIDGE_PROTOCOL, type: 'SAR_NOTE_EXPORTED', payload })
}

/** 供 v6.1-B 回传确定性 Auto-QC 结构化回执至宿主系统 */
export function emitAutoQcReceiptToHost(receipt: AutoQcReceiptV1): void {
  postToHost({ protocol: BRIDGE_PROTOCOL, type: 'AUTO_QC_COMPLETED', receipt, meta: lastBundleMeta })
}

/** 供 v6.3-C 回传 3D Revision Diff 报告至宿主系统 */
export function emitDiffReportToHost(report: RevisionDiffReport): void {
  postToHost({ protocol: BRIDGE_PROTOCOL, type: 'DIFF_COMPLETED', report, meta: lastBundleMeta })
}

/** 供 v6.3-C 回传只读审阅专家签收回执至宿主系统 */
export function emitSignOffReceiptToHost(receipt: DeliverySignOffReceiptV1): void {
  postToHost({ protocol: BRIDGE_PROTOCOL, type: 'REVIEW_SIGNED_OFF', receipt, meta: lastBundleMeta })
}

export function parseAutoQcProfile(raw: string | null | undefined): AutoQcProfile | null {
  if (!raw) return null
  const k = raw.trim().toLowerCase()
  if (k === 'cryoem' || k === 'cryo-em' || k === 'em' || k === 'qc') return 'cryoem'
  if (k === 'medchem' || k === 'sar' || k === 'drug' || k === 'ligand') return 'medchem'
  return null
}

function mapSeverity(sev?: BundleInitialPin['severity']): AnnotationSeverity {
  if (sev === 'P0' || sev === 'blocker') return 'P0'
  if (sev === 'P1' || sev === 'warn') return 'P1'
  return 'info'
}

/** 将外部传入的残基标签（如 "MET793:A"）归一化为内部选择表达式 */
function pinAnchorToSelection(anchor?: string): string | null {
  if (!anchor) return null
  const trimmed = anchor.trim()
  const m = trimmed.match(/^[A-Za-z]{3}(\d+)\s*:\s*([A-Za-z0-9])$/)
  if (m) return `chain ${m[2]} and resi ${m[1]}`
  return trimmed
}

/** 校验并解析 MolVisionBundleV1 JSON 文本 */
export function parseMolVisionBundle(input: unknown): { ok: true; bundle: MolVisionBundleV1 } | { ok: false; error: string } {
  let obj: unknown = input
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input)
    } catch (e) {
      return { ok: false, error: `Invalid bundle JSON: ${e instanceof Error ? e.message : String(e)}` }
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'Bundle must be a JSON object' }
  }
  const b = obj as Partial<MolVisionBundleV1>
  if (b.version !== 1) {
    return { ok: false, error: `Unsupported bundle version: ${String(b.version)}` }
  }
  if (!b.receptor || typeof b.receptor.name !== 'string' || !b.receptor.name.trim()) {
    return { ok: false, error: 'Bundle missing receptor.name' }
  }
  return { ok: true, bundle: b as MolVisionBundleV1 }
}

/** 将 MolVisionBundleV1 载入工作台（切换场景预设 → 载入受体/配体 → 可选密度图 → 初始 3D 批注） */
export async function applyMolVisionBundle(bundle: MolVisionBundleV1): Promise<{ ok: boolean; error?: string; ligandCount: number; pinCount: number }> {
  try {
    lastBundleMeta = bundle.meta ?? null
    activeLigandMap = new Map()

    // 1. 切换工作区场景预设与只读审阅标志
    if (bundle.readOnly) {
      useDeliveryStore.getState().setReadOnlyReview(true)
    }
    if (bundle.workspace === 'review') {
      useAnnotationStore.getState().setReviewMode(true)
    } else if (bundle.workspace) {
      const ws = parseWorkspacePreset(bundle.workspace)
      if (ws) useWorkspacePresetStore.getState().setPreset(ws, { switchPanel: ws !== 'all' })
    }

    // 2. 载入 Base 受体结构（及可选 Head 修订版本受体）
    const loadReceptorSpec = async (spec: BundleReceptor): Promise<string | null> => {
      const beforeIds = new Set(useMolStore.getState().structures.map((s) => s.id))
      if (spec.text && spec.text.trim()) {
        loadStructureText(spec.text, spec.name, spec.format)
      } else if (spec.pdbId) {
        await fetchPdbId(spec.pdbId)
      } else if (spec.url) {
        const res = await fetch(spec.url)
        if (!res.ok) throw new Error(`Receptor fetch HTTP ${res.status}`)
        const text = await res.text()
        const fmt = spec.format ?? (/\.cif$/i.test(spec.url) ? 'cif' : 'pdb')
        loadStructureText(text, spec.name, fmt)
      } else {
        throw new Error('Receptor requires text, pdbId, or url')
      }
      return useMolStore.getState().structures.find((s) => !beforeIds.has(s.id))?.id ?? useMolStore.getState().activeId
    }
    const rec = bundle.receptor
    const baseStructId = await loadReceptorSpec(rec)
    const headStructId = bundle.headReceptor ? await loadReceptorSpec(bundle.headReceptor) : null

    // 3. 批量载入可选配体结构（记录 id 映射以便 TOGGLE_LIGANDS 显隐）
    let ligandCount = 0
    for (const lig of bundle.ligands ?? []) {
      const beforeIds = new Set(useMolStore.getState().structures.map((s) => s.id))
      if (lig.text && lig.text.trim()) {
        loadStructureText(lig.text, lig.name, lig.format ?? 'pdb')
      } else if (lig.url) {
        const res = await fetch(lig.url)
        if (!res.ok) continue
        const text = await res.text()
        loadStructureText(text, lig.name, lig.format ?? (/\.cif$/i.test(lig.url) ? 'cif' : 'pdb'))
      } else {
        continue
      }
      const added = useMolStore.getState().structures.find((s) => !beforeIds.has(s.id))
      if (added) {
        activeLigandMap.set(lig.id, added.id)
        ligandCount++
      }
    }

    // 4. 载入可选密度图
    if (bundle.densityMap?.emdbId) {
      await fetchAndLoadEmdbMap(bundle.densityMap.emdbId)
    } else if (bundle.densityMap?.url) {
      const res = await fetch(bundle.densityMap.url)
      if (res.ok) {
        const buf = await res.arrayBuffer()
        await loadMapBuffer(buf, bundle.densityMap.name || 'bundle-map.mrc')
      }
    }

    // 5. 写入初始 3D 评审批注
    let pinCount = 0
    const activeId = useMolStore.getState().activeId
    const data = activeId ? dataRegistry.get(activeId) : null
    const annStore = useAnnotationStore.getState()
    for (const p of bundle.initialPins ?? []) {
      if (activeId && data && p.anchorResidue) {
        const expr = pinAnchorToSelection(p.anchorResidue)
        if (expr) {
          const res = evaluateSelection(expr, { structure: data, named: new Map() })
          const indices: number[] = []
          for (let i = 0; i < res.mask.length; i++) if (res.mask[i]) indices.push(i)
          if (indices.length > 0) {
            useMolStore.getState().setSelection(activeId, indices)
          }
        }
      }
      const created = annStore.addPinFromCurrent({
        title: p.title,
        body: p.note ?? '',
        severity: mapSeverity(p.severity),
        author: bundle.meta?.sourceApp || 'Bridge',
      })
      if (created) pinCount++
    }

    postToHost({
      protocol: BRIDGE_PROTOCOL,
      type: 'BUNDLE_LOADED',
      ok: true,
      receptorName: rec.name,
      ligandCount,
      pinCount,
    })

    if (bundle.autoDiff && baseStructId && headStructId && baseStructId !== headStructId) {
      const rd = useRevisionDiffStore.getState()
      const diffRep = rd.run(baseStructId, headStructId)
      if (diffRep && bundle.autoSwipe) {
        rd.setSwipeActive(true, 0.5)
      }
    }
    const bundleRes = typeof bundle.resolutionA === 'number' && Number.isFinite(bundle.resolutionA)
      ? bundle.resolutionA
      : (typeof bundle.densityMap?.resolutionA === 'number' && Number.isFinite(bundle.densityMap.resolutionA) ? bundle.densityMap.resolutionA : null)
    const bundleRegime = bundle.regime
    if (bundleRes !== null || bundleRegime) {
      useAutoQcStore.getState().setCalibrationOptions({
        ...(bundleRes !== null ? { resolutionOverrideA: bundleRes } : {}),
        ...(bundleRegime ? { regimeOverride: bundleRegime } : {}),
      })
    }
    if (bundle.autoQc) {
      const qcOpts: AutoQcRunOptions = {
        ...(bundleRes !== null ? { resolutionA: bundleRes } : {}),
        ...(bundleRegime ? { regime: bundleRegime } : {}),
      }
      await useAutoQcStore.getState().run(bundle.autoQc, qcOpts)
    }
    return { ok: true, ligandCount, pinCount }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    postToHost({
      protocol: BRIDGE_PROTOCOL,
      type: 'BUNDLE_LOADED',
      ok: false,
      receptorName: bundle.receptor.name,
      ligandCount: 0,
      pinCount: 0,
      error,
    })
    return { ok: false, error, ligandCount: 0, pinCount: 0 }
  }
}

/** 处理来自宿主页面的 Bridge 消息（同时兼容平铺字段与旧版 payload 包装） */
function handleInboundMessage(ev: MessageEvent): void {
  if (!isOriginAllowed(ev.origin)) return
  if (ev.origin && ev.origin !== 'null') verifiedHostOrigin = ev.origin
  const raw = ev.data as (Record<string, unknown> & { protocol?: string; type?: string; payload?: Record<string, unknown> }) | null
  if (!raw || raw.protocol !== BRIDGE_PROTOCOL || !raw.type) return
  const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : null

  if (raw.type === 'LOAD_BUNDLE') {
    const bundleCandidate = raw.bundle ?? raw.payload
    if (bundleCandidate) {
      const parsed = parseMolVisionBundle(bundleCandidate)
      if (parsed.ok) void applyMolVisionBundle(parsed.bundle)
    }
    return
  }

  if (raw.type === 'SET_WORKSPACE') {
    const workspace = typeof raw.workspace === 'string' ? raw.workspace : (typeof p?.workspace === 'string' ? p.workspace : null)
    if (workspace) {
      const ws = parseWorkspacePreset(workspace)
      if (ws) useWorkspacePresetStore.getState().setPreset(ws, { switchPanel: ws !== 'all' })
    }
    return
  }

  if (raw.type === 'FOCUS_TARGET') {
    const selection = typeof raw.selection === 'string' ? raw.selection : (typeof p?.selection === 'string' ? p.selection : null)
    const structureName = typeof raw.structureName === 'string' ? raw.structureName : (typeof p?.structureName === 'string' ? p.structureName : undefined)
    if (!selection) return
    const st = useMolStore.getState()
    const targetEntry = structureName
      ? st.structures.find((s) => s.name === structureName)
      : st.structures.find((s) => s.id === st.activeId)
    if (!targetEntry) return
    const data = dataRegistry.get(targetEntry.id)
    if (!data) return
    const res = evaluateSelection(selection, { structure: data, named: new Map() })
    const indices: number[] = []
    for (let i = 0; i < res.mask.length; i++) if (res.mask[i]) indices.push(i)
    if (indices.length > 0) {
      st.setActive(targetEntry.id)
      st.setSelection(targetEntry.id, indices)
      engineRef.current?.fitView([{ structureId: targetEntry.id, indices }])
    }
    return
  }

  if (raw.type === 'TOGGLE_LIGANDS') {
    const visibleIds = Array.isArray(raw.visibleIds) ? raw.visibleIds : (Array.isArray(p?.visibleIds) ? p.visibleIds : null)
    if (!visibleIds) return
    const visibleSet = new Set(visibleIds.map(String))
    const st = useMolStore.getState()
    for (const [ligId, structId] of activeLigandMap.entries()) {
      st.setStructureVisible(structId, visibleSet.has(ligId))
    }
    return
  }

  if (raw.type === 'RUN_AUTO_QC') {
    const rawProfile = typeof raw.profile === 'string' ? raw.profile : (typeof p?.profile === 'string' ? p.profile : null)
    const profile = parseAutoQcProfile(rawProfile)
    const resVal = typeof raw.resolutionA === 'number' ? raw.resolutionA : (typeof p?.resolutionA === 'number' ? p.resolutionA : undefined)
    const regVal = (raw.regime ?? p?.regime) as QcRegimeInput | undefined
    const opts: AutoQcRunOptions = {
      ...(resVal !== undefined && Number.isFinite(resVal) ? { resolutionA: resVal } : {}),
      ...(regVal === 'auto' || regVal === 'soluble' || regVal === 'membrane' ? { regime: regVal } : {}),
    }
    if (profile) void useAutoQcStore.getState().run(profile, opts)
    return
  }

  if (raw.type === 'RUN_DIFF') {
    const baseName = typeof raw.baseName === 'string' ? raw.baseName : (typeof p?.baseName === 'string' ? p.baseName : undefined)
    const headName = typeof raw.headName === 'string' ? raw.headName : (typeof p?.headName === 'string' ? p.headName : undefined)
    const swipe = typeof raw.swipe === 'boolean' ? raw.swipe : (typeof p?.swipe === 'boolean' ? p.swipe : false)
    const st = useMolStore.getState()
    const baseId = baseName
      ? st.structures.find((s) => s.name.toLowerCase().includes(baseName.toLowerCase()))?.id
      : undefined
    const headId = headName
      ? st.structures.find((s) => s.name.toLowerCase().includes(headName.toLowerCase()))?.id
      : undefined
    const rd = useRevisionDiffStore.getState()
    const rep = rd.run(baseId, headId)
    if (rep && swipe) rd.setSwipeActive(true, 0.5)
    return
  }

  if (raw.type === 'SET_SWIPE') {
    const active = typeof raw.active === 'boolean' ? raw.active : (typeof p?.active === 'boolean' ? p.active : null)
    const split = typeof raw.split === 'number' ? raw.split : (typeof p?.split === 'number' ? p.split : undefined)
    if (active !== null) useRevisionDiffStore.getState().setSwipeActive(active, split)
    return
  }

  if (raw.type === 'EXPORT_LOCKFILE') {
    const title = typeof raw.title === 'string' ? raw.title : (typeof p?.title === 'string' ? p.title : undefined)
    void buildReproLock(title ? { title } : undefined)
      .then((lock) => {
        postToHost({
          protocol: BRIDGE_PROTOCOL,
          type: 'LOCKFILE_EXPORTED',
          ok: true,
          lock,
          meta: lastBundleMeta,
        })
      })
      .catch((err) => {
        postToHost({
          protocol: BRIDGE_PROTOCOL,
          type: 'LOCKFILE_EXPORTED',
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to build .mvlock.json',
          meta: lastBundleMeta,
        })
      })
    return
  }

  if (raw.type === 'EXPORT_METHODS_TABLE') {
    const rawFmt = typeof raw.format === 'string' ? raw.format : (typeof p?.format === 'string' ? p.format : 'markdown')
    const format: MethodsTableFormat = rawFmt === 'latex' || rawFmt === 'html' ? rawFmt : 'markdown'
    const title = typeof raw.title === 'string' ? raw.title : (typeof p?.title === 'string' ? p.title : undefined)
    void buildReproLock(title ? { title } : undefined)
      .then((lock) => {
        const content = buildMethodsParameterTable(lock, format)
        postToHost({
          protocol: BRIDGE_PROTOCOL,
          type: 'METHODS_TABLE_EXPORTED',
          ok: true,
          format,
          content,
          meta: lastBundleMeta,
        })
      })
      .catch((err) => {
        postToHost({
          protocol: BRIDGE_PROTOCOL,
          type: 'METHODS_TABLE_EXPORTED',
          ok: false,
          format,
          error: err instanceof Error ? err.message : 'Failed to build Methods rendering table',
          meta: lastBundleMeta,
        })
      })
  }
}

/**
 * 启动期挂载 Bridge 监听器与 URL `?bundle=<url>` / `?bundle64=<b64>` 参数自动消费。
 * 返回清理函数供 React useEffect 卸载使用。
 */
export function initMolVisionBridge(): () => void {
  if (typeof window === 'undefined' || bridgeMounted) return () => {}
  bridgeMounted = true

  window.addEventListener('message', handleInboundMessage)

  // 监听新增 3D 评审批注并实时回传宿主平台
  let lastPinIds = new Set(useAnnotationStore.getState().annotations.map((a) => a.id))
  const unsubAnn = useAnnotationStore.subscribe((state) => {
    for (const a of state.annotations) {
      if (!lastPinIds.has(a.id)) {
        postToHost({
          protocol: BRIDGE_PROTOCOL,
          type: 'PIN_CREATED',
          pin: {
            id: a.id,
            title: a.title,
            body: a.body,
            anchorLabel: a.anchorLabel,
            anchorPos: a.anchorPos,
            severity: a.severity,
            status: a.status,
            draft: a.draft,
            source: a.source,
            createdAt: a.createdAt,
          },
        })
      }
    }
    lastPinIds = new Set(state.annotations.map((a) => a.id))
  })

  // 监听 Auto-QC 完成并自动向宿主回传结构化回执
  let lastReceiptTs: string | null = useAutoQcStore.getState().receipt?.generatedAt ?? null
  const unsubAutoQc = useAutoQcStore.subscribe((state) => {
    const rep = state.receipt
    if (rep && rep.generatedAt !== lastReceiptTs) {
      lastReceiptTs = rep.generatedAt
      emitAutoQcReceiptToHost(rep)
    }
  })

  // v6.3-C：监听 3D Revision Diff 完成并自动向宿主回传 DIFF_COMPLETED
  let lastDiffTs: string | null = useRevisionDiffStore.getState().report?.generatedAt ?? null
  const unsubDiff = useRevisionDiffStore.subscribe((state) => {
    const rep = state.report
    if (rep && rep.generatedAt !== lastDiffTs) {
      lastDiffTs = rep.generatedAt
      emitDiffReportToHost(rep)
    }
  })

  // v6.3-C：监听只读审阅签收完成并自动向宿主回传 REVIEW_SIGNED_OFF
  let lastSignOffTs: string | null = useDeliveryStore.getState().lastSignOff?.signedAt ?? null
  const unsubSignOff = useDeliveryStore.subscribe((state) => {
    const rec = state.lastSignOff
    if (rec && rec.signedAt !== lastSignOffTs) {
      lastSignOffTs = rec.signedAt
      emitSignOffReceiptToHost(rec)
    }
  })

  // 启动时消费 URL ?bundle=<url> / ?bundle64=<base64-json> 与可选 ?autoqc=cryoem|medchem
  void (async () => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const bundleUrl = sp.get('bundle')
      const bundle64 = sp.get('bundle64')
      const urlAutoQc = parseAutoQcProfile(sp.get('autoqc'))
      const rawRes = sp.get('res') ?? sp.get('resolution')
      const urlRes = rawRes ? Number(rawRes) : NaN
      const validUrlRes = Number.isFinite(urlRes) && urlRes > 0 && urlRes <= 20 ? urlRes : null
      const rawRegime = (sp.get('regime') ?? '').toLowerCase()
      const urlRegime: QcRegimeInput | undefined =
        rawRegime === 'membrane' || rawRegime === 'soluble' || rawRegime === 'auto' ? rawRegime : undefined
      if (validUrlRes !== null || urlRegime) {
        useAutoQcStore.getState().setCalibrationOptions({
          ...(validUrlRes !== null ? { resolutionOverrideA: validUrlRes } : {}),
          ...(urlRegime ? { regimeOverride: urlRegime } : {}),
        })
      }
      let bundleApplied = false
      if (bundle64) {
        const jsonText = decodeURIComponent(escape(atob(bundle64)))
        const parsed = parseMolVisionBundle(jsonText)
        if (parsed.ok) {
          const b: MolVisionBundleV1 = {
            ...parsed.bundle,
            ...(urlAutoQc && !parsed.bundle.autoQc ? { autoQc: urlAutoQc } : {}),
            ...(validUrlRes !== null && parsed.bundle.resolutionA === undefined ? { resolutionA: validUrlRes } : {}),
            ...(urlRegime && !parsed.bundle.regime ? { regime: urlRegime } : {}),
          }
          await applyMolVisionBundle(b)
          bundleApplied = true
        }
      } else if (bundleUrl) {
        const res = await fetch(bundleUrl)
        if (res.ok) {
          const text = await res.text()
          const parsed = parseMolVisionBundle(text)
          if (parsed.ok) {
            const b: MolVisionBundleV1 = {
              ...parsed.bundle,
              ...(urlAutoQc && !parsed.bundle.autoQc ? { autoQc: urlAutoQc } : {}),
              ...(validUrlRes !== null && parsed.bundle.resolutionA === undefined ? { resolutionA: validUrlRes } : {}),
              ...(urlRegime && !parsed.bundle.regime ? { regime: urlRegime } : {}),
            }
            await applyMolVisionBundle(b)
            bundleApplied = true
          }
        }
      }
      if (!bundleApplied && urlAutoQc && useMolStore.getState().activeId) {
        await useAutoQcStore.getState().run(urlAutoQc, {
          ...(validUrlRes !== null ? { resolutionA: validUrlRes } : {}),
          ...(urlRegime ? { regime: urlRegime } : {}),
        })
      }
    } catch {
      // 忽略无效外部参数，保持正常启动
    } finally {
      postToHost({ protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1, capabilities: BRIDGE_CAPABILITIES })
    }
  })()

  return () => {
    window.removeEventListener('message', handleInboundMessage)
    unsubAnn()
    unsubAutoQc()
    unsubDiff()
    unsubSignOff()
    bridgeMounted = false
  }
}

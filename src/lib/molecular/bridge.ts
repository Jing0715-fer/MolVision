// MolVision v6.0-A 外部平台直连嵌入协议（MolVisionBundleV1 + URL / postMessage Bridge）
// 支持上游冷冻电镜 SPA 控制台、靶点评估报告与虚拟筛选平台一键拉起 MolVision 评审视图并双向回传批注/SAR 结果
import { loadStructureText, fetchPdbId } from './loader'
import { fetchAndLoadEmdbMap, loadMapBuffer } from './map-load'
import { dataRegistry, engineRef, useMolStore } from './store'
import { evaluateSelection } from './selection'
import { useAnnotationStore, type AnnotationSeverity, type ReviewAnnotation } from './annotations'
import { useAutoQcStore, type AutoQcProfile, type AutoQcReceiptV1 } from './auto-qc'
import { parseWorkspacePreset, useWorkspacePresetStore } from './workspace-preset'

export const BRIDGE_PROTOCOL = 'molvision-bridge/v1' as const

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
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'RUN_AUTO_QC'; profile: AutoQcProfile }

export type BridgeOutboundMessage =
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'READY'; version: 1 }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'BUNDLE_LOADED'; ok: boolean; receptorName: string; ligandCount: number; pinCount: number; error?: string }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'PIN_CREATED'; pin: Pick<ReviewAnnotation, 'id' | 'title' | 'body' | 'anchorLabel' | 'anchorPos' | 'severity' | 'status' | 'draft' | 'source' | 'createdAt'> }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'SAR_NOTE_EXPORTED'; payload: unknown }
  | { protocol: typeof BRIDGE_PROTOCOL; type: 'AUTO_QC_COMPLETED'; receipt: AutoQcReceiptV1; meta?: MolVisionBundleV1['meta'] | null }

const ALLOWED_ORIGINS_KEY = 'molvision-bridge-allowed-origins'
let lastBundleMeta: MolVisionBundleV1['meta'] | null = null
let activeLigandMap = new Map<string, string>() // bundle ligand.id -> internal structureId
let bridgeMounted = false

/** 获取宿主消息来源白名单（默认允许同源；可通过 localStorage 自定义逗号分隔 origin 列表或 '*'） */
function isOriginAllowed(origin: string): boolean {
  if (typeof window === 'undefined') return false
  if (!origin || origin === 'null') return true // 本地 file:// 宿主演示兼容
  if (origin === window.location.origin) return true
  try {
    const raw = window.localStorage.getItem(ALLOWED_ORIGINS_KEY)
    if (!raw) return false
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean)
    return items.includes('*') || items.includes(origin)
  } catch {
    return false
  }
}

function postToHost(msg: BridgeOutboundMessage): void {
  if (typeof window === 'undefined') return
  const target = window.parent && window.parent !== window ? window.parent : window.opener
  if (!target) return
  try {
    target.postMessage(msg, '*')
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

    // 1. 切换工作区场景预设
    if (bundle.workspace === 'review') {
      useAnnotationStore.getState().setReviewMode(true)
    } else if (bundle.workspace) {
      const ws = parseWorkspacePreset(bundle.workspace)
      if (ws) useWorkspacePresetStore.getState().setPreset(ws, { switchPanel: ws !== 'all' })
    }

    // 2. 载入受体结构
    const rec = bundle.receptor
    if (rec.text && rec.text.trim()) {
      loadStructureText(rec.text, rec.name, rec.format)
    } else if (rec.pdbId) {
      await fetchPdbId(rec.pdbId)
    } else if (rec.url) {
      const res = await fetch(rec.url)
      if (!res.ok) throw new Error(`Receptor fetch HTTP ${res.status}`)
      const text = await res.text()
      const fmt = rec.format ?? (/\.cif$/i.test(rec.url) ? 'cif' : 'pdb')
      loadStructureText(text, rec.name, fmt)
    } else {
      throw new Error('Receptor requires text, pdbId, or url')
    }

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

    if (bundle.autoQc) {
      await useAutoQcStore.getState().run(bundle.autoQc)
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

/** 处理来自宿主页面的 Bridge 消息 */
function handleInboundMessage(ev: MessageEvent): void {
  if (!isOriginAllowed(ev.origin)) return
  const msg = ev.data as Partial<BridgeInboundMessage> | null
  if (!msg || msg.protocol !== BRIDGE_PROTOCOL || !msg.type) return

  if (msg.type === 'LOAD_BUNDLE' && msg.bundle) {
    const parsed = parseMolVisionBundle(msg.bundle)
    if (parsed.ok) void applyMolVisionBundle(parsed.bundle)
    return
  }

  if (msg.type === 'SET_WORKSPACE' && typeof msg.workspace === 'string') {
    const ws = parseWorkspacePreset(msg.workspace)
    if (ws) useWorkspacePresetStore.getState().setPreset(ws, { switchPanel: ws !== 'all' })
    return
  }

  if (msg.type === 'FOCUS_TARGET' && typeof msg.selection === 'string') {
    const st = useMolStore.getState()
    const targetEntry = msg.structureName
      ? st.structures.find((s) => s.name === msg.structureName)
      : st.structures.find((s) => s.id === st.activeId)
    if (!targetEntry) return
    const data = dataRegistry.get(targetEntry.id)
    if (!data) return
    const res = evaluateSelection(msg.selection, { structure: data, named: new Map() })
    const indices: number[] = []
    for (let i = 0; i < res.mask.length; i++) if (res.mask[i]) indices.push(i)
    if (indices.length > 0) {
      st.setActive(targetEntry.id)
      st.setSelection(targetEntry.id, indices)
      engineRef.current?.fitView([{ structureId: targetEntry.id, indices }])
    }
    return
  }

  if (msg.type === 'TOGGLE_LIGANDS' && Array.isArray(msg.visibleIds)) {
    const visibleSet = new Set(msg.visibleIds)
    const st = useMolStore.getState()
    for (const [ligId, structId] of activeLigandMap.entries()) {
      st.setStructureVisible(structId, visibleSet.has(ligId))
    }
    return
  }

  if (msg.type === 'RUN_AUTO_QC') {
    const profile = parseAutoQcProfile(msg.profile)
    if (profile) void useAutoQcStore.getState().run(profile)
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

  // 启动时消费 URL ?bundle=<url> / ?bundle64=<base64-json> 与可选 ?autoqc=cryoem|medchem
  void (async () => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const bundleUrl = sp.get('bundle')
      const bundle64 = sp.get('bundle64')
      const urlAutoQc = parseAutoQcProfile(sp.get('autoqc'))
      let bundleApplied = false
      if (bundle64) {
        const jsonText = decodeURIComponent(escape(atob(bundle64)))
        const parsed = parseMolVisionBundle(jsonText)
        if (parsed.ok) {
          const b = urlAutoQc && !parsed.bundle.autoQc ? { ...parsed.bundle, autoQc: urlAutoQc } : parsed.bundle
          await applyMolVisionBundle(b)
          bundleApplied = true
        }
      } else if (bundleUrl) {
        const res = await fetch(bundleUrl)
        if (res.ok) {
          const text = await res.text()
          const parsed = parseMolVisionBundle(text)
          if (parsed.ok) {
            const b = urlAutoQc && !parsed.bundle.autoQc ? { ...parsed.bundle, autoQc: urlAutoQc } : parsed.bundle
            await applyMolVisionBundle(b)
            bundleApplied = true
          }
        }
      }
      if (!bundleApplied && urlAutoQc && useMolStore.getState().activeId) {
        await useAutoQcStore.getState().run(urlAutoQc)
      }
    } catch {
      // 忽略无效外部参数，保持正常启动
    } finally {
      postToHost({ protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1 })
    }
  })()

  return () => {
    window.removeEventListener('message', handleInboundMessage)
    unsubAnn()
    unsubAutoQc()
    bridgeMounted = false
  }
}

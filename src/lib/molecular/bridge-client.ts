// MolVision v6.3-C 零依赖宿主接入 SDK（供 Cryo-EM SPA 控制台、Target-Eval、MedChem LIMS 等外部平台直接引入）
import {
  BRIDGE_PROTOCOL,
  type BridgeInboundMessage,
  type BridgeOutboundMessage,
  type MolVisionBundleV1,
} from './bridge'
import type { AutoQcProfile } from './auto-qc'
import type { QcRegimeInput } from './qc-calibration'

export interface BridgeWindowLike {
  postMessage: (message: unknown, targetOrigin: string) => void
}

export interface BridgeHostWindowLike {
  addEventListener: (type: 'message', listener: (ev: MessageEvent) => void) => void
  removeEventListener: (type: 'message', listener: (ev: MessageEvent) => void) => void
}

export interface MolVisionBridgeClientOptions {
  /** 允许的 MolVision 目标 origin（默认 '*'，生产环境建议传入精确 origin） */
  targetOrigin?: string
  /** 用于单测注入的宿主 window 对象（默认 globalThis.window） */
  hostWindow?: BridgeHostWindowLike
}

export interface MolVisionBridgeClient {
  waitForReady: (timeoutMs?: number) => Promise<readonly string[]>
  getCapabilities: () => readonly string[]
  onReady: (handler: (capabilities: readonly string[]) => void) => () => void
  loadBundle: (bundle: MolVisionBundleV1) => void
  runAutoQc: (profile: AutoQcProfile, opts?: { resolutionA?: number; regime?: QcRegimeInput }) => void
  runDiff: (opts?: { baseName?: string; headName?: string; swipe?: boolean }) => void
  setSwipe: (active: boolean, split?: number) => void
  setWorkspace: (workspace: string) => void
  focusTarget: (selection: string, structureName?: string) => void
  toggleLigands: (visibleIds: string[]) => void
  exportLockfile: (opts?: { title?: string }) => void
  exportMethodsTable: (opts?: { format?: 'markdown' | 'latex' | 'html'; title?: string }) => void
  on: (handler: (msg: BridgeOutboundMessage) => void) => () => void
  destroy: () => void
}

export interface EmbedCardUrlOptions {
  pdb?: string
  head?: string
  swipe?: boolean
  spin?: boolean
  caption?: string
  bg?: 'light' | 'dark'
  hideHud?: boolean
  autoqc?: AutoQcProfile
  res?: number
  regime?: QcRegimeInput
}

/** 生成极简嵌入式 3D 卡片 URL（?embed=card&pdb=...） */
export function buildEmbedCardUrl(baseUrl: string, opts: EmbedCardUrlOptions): string {
  const params = new URLSearchParams()
  params.set('embed', 'card')
  if (opts.pdb) params.set('pdb', opts.pdb)
  if (opts.head) params.set('head', opts.head)
  if (opts.swipe) params.set('swipe', '1')
  if (opts.spin) params.set('spin', '1')
  if (opts.caption) params.set('caption', opts.caption)
  if (opts.bg) params.set('bg', opts.bg)
  if (opts.hideHud) params.set('hidehud', '1')
  if (opts.autoqc) params.set('autoqc', opts.autoqc)
  if (typeof opts.res === 'number' && Number.isFinite(opts.res) && opts.res > 0) params.set('res', String(opts.res))
  if (opts.regime) params.set('regime', opts.regime)
  const sep = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${sep}${params.toString()}`
}

function sanitizeEmbedUrl(raw: string): string {
  const s = raw.trim()
  if (/^https?:\/\//i.test(s) || (/^\/(?!\/)/.test(s))) return s
  throw new Error('Unsafe embed URL scheme: only http(s) or relative / paths are allowed')
}

/** 生成可直接粘贴进 HTML 报告 / Notion / Target-Eval 的标准 <iframe> 卡片代码片段 */
export function buildEmbedIframeSnippet(
  url: string,
  opts?: { title?: string; width?: string; height?: number },
): string {
  const safeUrl = sanitizeEmbedUrl(url)
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const title = esc(opts?.title || 'MolVision 3D Card')
  const width = esc(opts?.width || '100%')
  const rawH = typeof opts?.height === 'number' && Number.isFinite(opts.height) ? opts.height : 420
  const height = Math.max(180, Math.round(rawH))
  return `<iframe src="${esc(safeUrl)}" title="${title}" width="${width}" height="${height}" style="border:1px solid rgba(148,163,184,0.28);border-radius:12px;overflow:hidden;" loading="lazy" allowfullscreen></iframe>`
}

/** 生成一键拉起 MolVision 的 `?bundle64=...` URL（可直接用于新标签页或 iframe src） */
export function buildBridgeLaunchUrl(baseUrl: string, bundle: MolVisionBundleV1): string {
  const json = JSON.stringify(bundle)
  const b64 = typeof Buffer !== 'undefined'
    ? Buffer.from(json, 'utf8').toString('base64')
    : btoa(unescape(encodeURIComponent(json)))
  const sep = baseUrl.includes('?') ? '&' : '?'
  const ro = bundle.readOnly ? '&mode=review&readonly=1' : ''
  return `${baseUrl}${sep}bundle64=${encodeURIComponent(b64)}${ro}`
}

/** 创建强类型 MolVision Bridge v1 宿主客户端 */
export function createMolVisionBridge(
  targetWindow: BridgeWindowLike,
  opts?: MolVisionBridgeClientOptions,
): MolVisionBridgeClient {
  const targetOrigin = opts?.targetOrigin ?? '*'
  const hostWin: BridgeHostWindowLike | undefined = opts?.hostWindow ?? (typeof window !== 'undefined' ? window : undefined)
  const listeners = new Set<(msg: BridgeOutboundMessage) => void>()
  const readyListeners = new Set<(caps: readonly string[]) => void>()
  let ready = false
  let capabilities: readonly string[] = []
  const readyResolvers: Array<(caps: readonly string[]) => void> = []

  const send = (msg: BridgeInboundMessage) => {
    targetWindow.postMessage(msg, targetOrigin)
  }

  const onMessage = (ev: MessageEvent) => {
    if (targetOrigin !== '*' && ev.origin !== targetOrigin) return
    const data = ev.data as Partial<BridgeOutboundMessage> | null
    if (!data || data.protocol !== BRIDGE_PROTOCOL || !data.type) return
    const outbound = data as BridgeOutboundMessage
    if (outbound.type === 'READY') {
      ready = true
      capabilities = Array.isArray(outbound.capabilities) ? outbound.capabilities : []
      while (readyResolvers.length > 0) {
        readyResolvers.shift()?.(capabilities)
      }
      for (const fn of readyListeners) {
        try { fn(capabilities) } catch { /* ignore */ }
      }
    }
    for (const fn of listeners) {
      try { fn(outbound) } catch { /* ignore */ }
    }
  }

  hostWin?.addEventListener('message', onMessage)

  return {
    waitForReady: (timeoutMs = 10_000) => {
      if (ready) return Promise.resolve(capabilities)
      return new Promise<readonly string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`MolVision Bridge READY handshake timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        readyResolvers.push((caps) => {
          clearTimeout(timer)
          resolve(caps)
        })
      })
    },
    getCapabilities: () => capabilities,
    onReady: (handler) => {
      if (ready) {
        try { handler(capabilities) } catch { /* ignore */ }
      }
      readyListeners.add(handler)
      return () => { readyListeners.delete(handler) }
    },
    loadBundle: (bundle) => send({ protocol: BRIDGE_PROTOCOL, type: 'LOAD_BUNDLE', bundle }),
    runAutoQc: (profile, qcOpts) => send({ protocol: BRIDGE_PROTOCOL, type: 'RUN_AUTO_QC', profile, ...qcOpts }),
    runDiff: (diffOpts) => send({ protocol: BRIDGE_PROTOCOL, type: 'RUN_DIFF', ...diffOpts }),
    setSwipe: (active, split) => send({ protocol: BRIDGE_PROTOCOL, type: 'SET_SWIPE', active, split }),
    setWorkspace: (workspace) => send({ protocol: BRIDGE_PROTOCOL, type: 'SET_WORKSPACE', workspace }),
    focusTarget: (selection, structureName) => send({ protocol: BRIDGE_PROTOCOL, type: 'FOCUS_TARGET', selection, structureName }),
    toggleLigands: (visibleIds) => send({ protocol: BRIDGE_PROTOCOL, type: 'TOGGLE_LIGANDS', visibleIds }),
    exportLockfile: (lockOpts) => send({ protocol: BRIDGE_PROTOCOL, type: 'EXPORT_LOCKFILE', ...lockOpts }),
    exportMethodsTable: (tblOpts) => send({ protocol: BRIDGE_PROTOCOL, type: 'EXPORT_METHODS_TABLE', ...tblOpts }),
    on: (handler) => {
      listeners.add(handler)
      return () => { listeners.delete(handler) }
    },
    destroy: () => {
      hostWin?.removeEventListener('message', onMessage)
      listeners.clear()
      readyListeners.clear()
    },
  }
}

// MolVision v6.4-A 极简嵌入式 3D 卡片模式（?embed=card）参数解析与启动引导（零外部依赖）
import { create } from 'zustand'
import { fetchPdbId } from './loader'
import { useMolStore } from './store'
import { useRevisionDiffStore } from './revision-diff'

export type EmbedMode = 'studio' | 'card'

export interface EmbedConfig {
  mode: EmbedMode
  pdb?: string
  head?: string
  swipe: boolean
  spin: boolean
  caption: string
  bg?: 'light' | 'dark'
  hideHud: boolean
}

/** 解析 URL 查询串中的 ?embed=card 参数 */
export function parseEmbedSearchParams(search: string): EmbedConfig {
  const sp = new URLSearchParams(search.startsWith('?') ? search : `?${search}`)
  const rawMode = (sp.get('embed') ?? '').trim().toLowerCase()
  const mode: EmbedMode = rawMode === 'card' || rawMode === '1' || rawMode === 'true' ? 'card' : 'studio'
  const pdb = (sp.get('pdb') ?? '').trim() || undefined
  const head = (sp.get('head') ?? '').trim() || undefined
  const swipeRaw = (sp.get('swipe') ?? '').trim().toLowerCase()
  const swipe = swipeRaw === '1' || swipeRaw === 'true' || swipeRaw === 'on'
  const spinRaw = (sp.get('spin') ?? '').trim().toLowerCase()
  const spin = spinRaw === '1' || spinRaw === 'true' || spinRaw === 'on'
  const caption = (sp.get('caption') ?? '').trim()
  const bgRaw = (sp.get('bg') ?? '').trim().toLowerCase()
  const bg: 'light' | 'dark' | undefined = bgRaw === 'light' ? 'light' : bgRaw === 'dark' ? 'dark' : undefined
  const hideRaw = (sp.get('hidehud') ?? '').trim().toLowerCase()
  const hideHud = hideRaw === '1' || hideRaw === 'true'
  return { mode, pdb, head, swipe, spin, caption, bg, hideHud }
}

/** 构造「在完整工作台打开」链接（移除 embed/hidehud 参数，保留结构、审阅与 Bundle 参数） */
export function buildFullStudioUrl(currentHref: string): string {
  try {
    const u = new URL(currentHref)
    u.searchParams.delete('embed')
    u.searchParams.delete('hidehud')
    return u.toString()
  } catch {
    return currentHref.replace(/([?&])(embed|hidehud)=[^&]*/g, '$1').replace(/[?&]$/, '')
  }
}

interface EmbedState {
  embedMode: EmbedMode
  caption: string
  hideHud: boolean
  booting: boolean
  setEmbedMode: (mode: EmbedMode) => void
  setConfig: (partial: Partial<Pick<EmbedState, 'embedMode' | 'caption' | 'hideHud' | 'booting'>>) => void
}

export const useEmbedStore = create<EmbedState>()((set) => ({
  embedMode: 'studio',
  caption: '',
  hideHud: false,
  booting: false,
  setEmbedMode: (embedMode) => set({ embedMode }),
  setConfig: (partial) => set(partial),
}))

/** 启动期消费 ?embed=card 参数（单结构直启 / 双结构自动 Diff + 卷帘） */
let embedBootConsumed = false

export async function consumeEmbedCardOnBoot(): Promise<boolean> {
  if (typeof window === 'undefined') return false
  if (embedBootConsumed) return false
  const cfg = parseEmbedSearchParams(window.location.search)
  if (cfg.mode !== 'card') return false
  embedBootConsumed = true

  useEmbedStore.getState().setConfig({
    embedMode: 'card',
    caption: cfg.caption,
    hideHud: cfg.hideHud,
  })

  if (cfg.bg) {
    useMolStore.getState().updateSettings({ background: cfg.bg === 'light' ? '#f8fafc' : '#0b1120' })
  }
  if (cfg.spin) {
    useMolStore.getState().updateSettings({ spin: true })
  }

  // 若 URL 同时携带 bundle/bundle64，由 initMolVisionBridge 接管结构加载
  const sp = new URLSearchParams(window.location.search)
  if (sp.has('bundle') || sp.has('bundle64')) return true

  if (!cfg.pdb) return true
  useEmbedStore.getState().setConfig({ booting: true })
  try {
    const beforeBase = new Set(useMolStore.getState().structures.map((s) => s.id))
    await fetchPdbId(cfg.pdb)
    const baseId = useMolStore.getState().structures.find((s) => !beforeBase.has(s.id))?.id ?? useMolStore.getState().activeId

    if (cfg.head) {
      const beforeHead = new Set(useMolStore.getState().structures.map((s) => s.id))
      await fetchPdbId(cfg.head)
      const headId = useMolStore.getState().structures.find((s) => !beforeHead.has(s.id))?.id ?? useMolStore.getState().activeId
      if (baseId && headId && baseId !== headId) {
        const rd = useRevisionDiffStore.getState()
        const rep = rd.run(baseId, headId)
        if (rep && cfg.swipe) {
          rd.setSwipeActive(true, 0.5)
        }
      }
    }
  } finally {
    useEmbedStore.getState().setConfig({ booting: false })
  }
  return true
}

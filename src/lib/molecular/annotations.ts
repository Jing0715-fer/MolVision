// 3D 空间锚定评审便签、自动缩略图、状态快照、版本核销映射与 .molvision-review.json 评审包引擎（零外部依赖）
import { create } from 'zustand'
import { dataRegistry, engineRef, useMolStore } from './store'

export type AnnotationCategory = 'issue' | 'refine' | 'hotspot' | 'approved'
export type AnnotationSeverity = 'P0' | 'P1' | 'info'
export type AnnotationSource = 'manual' | 'autoqc' | 'ai-draft'

export interface AnnotationReply {
  id: string
  author: string
  text: string
  createdAt: string
}

export interface CameraSnapshot {
  pos: number[]
  target: number[]
  up: number[]
  fov?: number
  ortho?: boolean
}

export interface SlabSnapshot {
  slab: boolean
  slabThickness: number
  slabOffset: number
  slabAxis?: 'camera' | 'x' | 'y' | 'z'
  slabInvert?: boolean
  slabCap: boolean
}

export interface RevisionDelta {
  targetName: string
  shiftA: number
  deltaB: number
  matched: boolean
}

export interface ReviewAnnotation {
  id: string
  structureId: string
  structureName: string
  anchorLabel: string
  anchorPos: [number, number, number]
  anchorBfactor?: number
  atomIndices: number[]
  title: string
  body: string
  category: AnnotationCategory
  severity: AnnotationSeverity
  status: 'open' | 'resolved'
  /** v6.1 Auto-QC 草稿态标记：必须经人工确认（Promote）后才转为正式待解决批注 */
  draft?: boolean
  source?: AnnotationSource
  metrics?: Record<string, number | string>
  author: string
  createdAt: string
  camera: CameraSnapshot | null
  slabSnapshot?: SlabSnapshot
  thumbnail?: string
  revisionDelta?: RevisionDelta
  replies: AnnotationReply[]
}

export interface ReviewPackageFile {
  format: 'molvision-review'
  version: 1
  exportedAt: string
  structures: Array<{ name: string; pdbId?: string }>
  annotations: ReviewAnnotation[]
}

const STORAGE_KEY = 'molvision-review-annotations-v1'

function loadPersisted(): ReviewAnnotation[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function persist(list: ReviewAnnotation[]) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
  } catch {
    // 若缩略图导致 localStorage 配额超限，回退剥离缩略图再存储
    try {
      const slim = list.map(({ thumbnail: _t, ...rest }) => rest)
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(slim))
    } catch {
      // 忽略
    }
  }
}

function nowIso(): string {
  return new Date().toISOString().slice(0, 16).replace('T', ' ')
}

function makeId(): string {
  return `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

/** 轻量截取当前 3D 画布缩略图（~200x120 JPEG，约 6–10 KB） */
function captureMiniThumbnail(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const raw = engineRef.current?.capture({ scale: 1 })
  if (!raw) return undefined
  try {
    const src = engineRef.current?.canvas
    if (!src || src.width === 0 || src.height === 0) return undefined
    const tw = 200
    const th = Math.max(96, Math.round((src.height / src.width) * tw))
    const c = document.createElement('canvas')
    c.width = tw
    c.height = th
    const ctx = c.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(src, 0, 0, tw, th)
    return c.toDataURL('image/jpeg', 0.68)
  } catch {
    return undefined
  }
}

/** 根据当前选中原子（或活动结构质心）计算空间锚点坐标与残基标签 */
export function resolveCurrentAnchor(): {
  structureId: string
  structureName: string
  anchorLabel: string
  anchorPos: [number, number, number]
  anchorBfactor: number
  atomIndices: number[]
} | null {
  const st = useMolStore.getState()
  const sid = st.activeId
  if (!sid) return null
  const entry = st.structures.find((x) => x.id === sid)
  const data = dataRegistry.get(sid)
  if (!entry || !data || data.atoms.count === 0) return null

  const sel = st.selection?.structureId === sid ? st.selection.indices : []
  const indices = sel.length > 0 ? sel : []
  const pos = data.atoms.positions

  let sx = 0, sy = 0, sz = 0, sb = 0
  if (indices.length > 0) {
    for (const ai of indices) {
      const o = ai * 3
      sx += pos[o]; sy += pos[o + 1]; sz += pos[o + 2]
      sb += data.atoms.bfactors[ai] ?? 0
    }
    sx /= indices.length; sy /= indices.length; sz /= indices.length; sb /= indices.length
    const first = indices[0]
    const resTag = `${data.atoms.chainIds[first]}:${data.atoms.resNames[first]}${data.atoms.resSeqs[first]}`
    const anchorLabel = indices.length <= 20 ? resTag : `${resTag} (+${indices.length} at)`
    return {
      structureId: sid,
      structureName: entry.name,
      anchorLabel,
      anchorPos: [sx, sy, sz],
      anchorBfactor: Math.round(sb * 10) / 10,
      atomIndices: indices.slice(0, 200),
    }
  }

  for (let i = 0; i < data.atoms.count; i++) {
    const o = i * 3
    sx += pos[o]; sy += pos[o + 1]; sz += pos[o + 2]
    sb += data.atoms.bfactors[i] ?? 0
  }
  const n = data.atoms.count
  return {
    structureId: sid,
    structureName: entry.name,
    anchorLabel: `${entry.name} (Center)`,
    anchorPos: [sx / n, sy / n, sz / n],
    anchorBfactor: Math.round((sb / n) * 10) / 10,
    atomIndices: [],
  }
}

interface AnnotationState {
  annotations: ReviewAnnotation[]
  showPins: boolean
  reviewMode: boolean
  activePinId: string | null
  authorName: string
  hydrate: () => void
  setShowPins: (show: boolean) => void
  setReviewMode: (on: boolean) => void
  setActivePinId: (id: string | null) => void
  setAuthorName: (name: string) => void
  hydrateAnnotationsFromShare: (list: ReviewAnnotation[]) => void
  addPinFromCurrent: (input: {
    title: string
    body?: string
    category?: AnnotationCategory
    severity?: AnnotationSeverity
    author?: string
    draft?: boolean
    source?: AnnotationSource
    metrics?: Record<string, number | string>
  }) => ReviewAnnotation | null
  addDraftPinAt: (input: {
    structureId: string
    structureName: string
    anchorLabel: string
    anchorPos: [number, number, number]
    anchorBfactor?: number
    atomIndices: number[]
    title: string
    body: string
    category?: AnnotationCategory
    severity?: AnnotationSeverity
    source?: AnnotationSource
    metrics?: Record<string, number | string>
    author?: string
  }) => ReviewAnnotation
  promoteDraft: (id: string) => void
  clearAutoQcDrafts: () => number
  toggleResolve: (id: string) => void
  addReply: (id: string, text: string, author?: string) => void
  removePin: (id: string) => void
  clearAll: () => void
  flyToPin: (id: string) => void
  stepPin: (delta: 1 | -1) => void
  remapPinsToActiveStructure: () => { matched: number; total: number; targetName: string } | null
  exportReviewPackage: () => string
  importReviewPackage: (jsonText: string, mode?: 'merge' | 'replace') => { ok: true; count: number } | { ok: false; error: string }
}

export const useAnnotationStore = create<AnnotationState>((set, get) => ({
  annotations: [],
  showPins: true,
  reviewMode: false,
  activePinId: null,
  authorName: 'Reviewer',

  hydrate: () => {
    const loaded = loadPersisted()
    if (loaded.length > 0 && get().annotations.length === 0) {
      set({ annotations: loaded })
    }
  },

  setShowPins: (showPins) => set({ showPins }),
  setReviewMode: (reviewMode) => set({ reviewMode, ...(reviewMode ? { showPins: true } : {}) }),
  setActivePinId: (activePinId) => set({ activePinId }),
  setAuthorName: (authorName) => set({ authorName: authorName.trim() || 'Reviewer' }),

  hydrateAnnotationsFromShare: (list) => {
    if (!Array.isArray(list) || list.length === 0) return
    persist(list)
    set({ annotations: list, showPins: true, activePinId: list[0]?.id ?? null })
  },

  addPinFromCurrent: ({ title, body = '', category = 'issue', severity = 'P1', author, draft = false, source = 'manual', metrics }) => {
    const anchor = resolveCurrentAnchor()
    if (!anchor) return null
    const eng = engineRef.current
    const st = useMolStore.getState()
    const cam = eng ? (eng.getCameraState() as CameraSnapshot) : null
    const thumbnail = captureMiniThumbnail()
    const slabSnapshot: SlabSnapshot = {
      slab: st.settings.slab,
      slabThickness: st.settings.slabThickness,
      slabOffset: st.settings.slabOffset,
      slabAxis: st.settings.slabAxis,
      slabInvert: st.settings.slabInvert,
      slabCap: st.settings.slabCap,
    }
    const pin: ReviewAnnotation = {
      id: makeId(),
      structureId: anchor.structureId,
      structureName: anchor.structureName,
      anchorLabel: anchor.anchorLabel,
      anchorPos: anchor.anchorPos,
      anchorBfactor: anchor.anchorBfactor,
      atomIndices: anchor.atomIndices,
      title: title.trim() || anchor.anchorLabel,
      body: body.trim(),
      category,
      severity,
      status: 'open',
      ...(draft ? { draft: true } : {}),
      source,
      ...(metrics ? { metrics } : {}),
      author: (author || get().authorName || 'Reviewer').trim(),
      createdAt: nowIso(),
      camera: cam,
      slabSnapshot,
      thumbnail,
      replies: [],
    }
    const next = [...get().annotations, pin]
    persist(next)
    set({ annotations: next, activePinId: pin.id, showPins: true })
    return pin
  },

  addDraftPinAt: ({ structureId, structureName, anchorLabel, anchorPos, anchorBfactor, atomIndices, title, body, category = 'issue', severity = 'P1', source = 'autoqc', metrics, author = 'Auto-QC' }) => {
    const eng = engineRef.current
    const st = useMolStore.getState()
    const cam = eng ? (eng.getCameraState() as CameraSnapshot) : null
    const thumbnail = captureMiniThumbnail()
    const slabSnapshot: SlabSnapshot = {
      slab: st.settings.slab,
      slabThickness: st.settings.slabThickness,
      slabOffset: st.settings.slabOffset,
      slabAxis: st.settings.slabAxis,
      slabInvert: st.settings.slabInvert,
      slabCap: st.settings.slabCap,
    }
    const pin: ReviewAnnotation = {
      id: makeId(),
      structureId,
      structureName,
      anchorLabel,
      anchorPos,
      anchorBfactor,
      atomIndices: atomIndices.slice(0, 200),
      title: title.trim() || anchorLabel,
      body: body.trim(),
      category,
      severity,
      status: 'open',
      draft: true,
      source,
      ...(metrics ? { metrics } : {}),
      author,
      createdAt: nowIso(),
      camera: cam,
      slabSnapshot,
      thumbnail,
      replies: [],
    }
    const next = [...get().annotations, pin]
    persist(next)
    set({ annotations: next, showPins: true })
    return pin
  },

  promoteDraft: (id) => {
    const next = get().annotations.map((a) =>
      a.id === id ? { ...a, draft: false } : a,
    )
    persist(next)
    set({ annotations: next })
  },

  clearAutoQcDrafts: () => {
    const prev = get().annotations
    const next = prev.filter((a) => !(a.draft && a.source === 'autoqc'))
    const removed = prev.length - next.length
    if (removed > 0) {
      persist(next)
      const activeStillExists = next.some((a) => a.id === get().activePinId)
      set({ annotations: next, activePinId: activeStillExists ? get().activePinId : null })
    }
    return removed
  },

  toggleResolve: (id) => {
    const next = get().annotations.map((a) =>
      a.id === id ? { ...a, draft: false, status: (a.status === 'open' ? 'resolved' : 'open') as 'open' | 'resolved' } : a,
    )
    persist(next)
    set({ annotations: next })
  },

  addReply: (id, text, author) => {
    const trimmed = text.trim()
    if (!trimmed) return
    const reply: AnnotationReply = {
      id: makeId(),
      author: (author || get().authorName || 'Reviewer').trim(),
      text: trimmed,
      createdAt: nowIso(),
    }
    const next = get().annotations.map((a) =>
      a.id === id ? { ...a, replies: [...a.replies, reply] } : a,
    )
    persist(next)
    set({ annotations: next })
  },

  removePin: (id) => {
    const next = get().annotations.filter((a) => a.id !== id)
    persist(next)
    set({ annotations: next, activePinId: get().activePinId === id ? null : get().activePinId })
  },

  clearAll: () => {
    persist([])
    set({ annotations: [], activePinId: null })
  },

  flyToPin: (id) => {
    const pin = get().annotations.find((a) => a.id === id)
    if (!pin) return
    set({ activePinId: id })
    const st = useMolStore.getState()
    const eng = engineRef.current
    if (pin.slabSnapshot) {
      st.updateSettings(pin.slabSnapshot)
    }
    if (pin.atomIndices.length > 0 && dataRegistry.has(pin.structureId)) {
      st.setSelection(pin.structureId, pin.atomIndices)
    }
    if (pin.camera && eng) {
      eng.animateCameraTo(pin.camera)
    } else if (pin.atomIndices.length > 0 && eng && dataRegistry.has(pin.structureId)) {
      eng.zoomTo(pin.structureId, pin.atomIndices)
    }
  },

  stepPin: (delta) => {
    const list = get().annotations
    if (list.length === 0) return
    const curIdx = list.findIndex((a) => a.id === get().activePinId)
    const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + list.length) % list.length
    get().flyToPin(list[nextIdx].id)
  },

  /** 将历史批注按 链:残基号 映射到当前活动版本结构，计算位点位移 Δr (Å) 与 ΔB 以供版本核销 */
  remapPinsToActiveStructure: () => {
    const st = useMolStore.getState()
    const sid = st.activeId
    if (!sid) return null
    const entry = st.structures.find((x) => x.id === sid)
    const data = dataRegistry.get(sid)
    if (!entry || !data) return null

    const pos = data.atoms.positions
    let matched = 0
    const next = get().annotations.map((pin) => {
      const m = pin.anchorLabel.match(/^([^:]+):([A-Za-z0-9]+?)(\d+)/)
      if (!m) {
        return {
          ...pin,
          revisionDelta: { targetName: entry.name, shiftA: 0, deltaB: 0, matched: false },
        }
      }
      const chainId = m[1]
      const resSeq = parseInt(m[3], 10)
      const targetRes = data.residues.find((r) => r.chainId === chainId && r.resSeq === resSeq)
      if (!targetRes) {
        return {
          ...pin,
          revisionDelta: { targetName: entry.name, shiftA: 0, deltaB: 0, matched: false },
        }
      }
      let sx = 0, sy = 0, sz = 0, sb = 0
      const atomIndices: number[] = []
      const cnt = Math.max(1, targetRes.end - targetRes.start)
      for (let ai = targetRes.start; ai < targetRes.end; ai++) {
        atomIndices.push(ai)
        const o = ai * 3
        sx += pos[o]; sy += pos[o + 1]; sz += pos[o + 2]
        sb += data.atoms.bfactors[ai] ?? 0
      }
      const nx = sx / cnt, ny = sy / cnt, nz = sz / cnt, nb = sb / cnt
      const shiftA = Math.round(Math.hypot(nx - pin.anchorPos[0], ny - pin.anchorPos[1], nz - pin.anchorPos[2]) * 100) / 100
      const deltaB = Math.round((nb - (pin.anchorBfactor ?? nb)) * 10) / 10
      matched++
      return {
        ...pin,
        structureId: sid,
        structureName: entry.name,
        anchorPos: [nx, ny, nz] as [number, number, number],
        anchorBfactor: Math.round(nb * 10) / 10,
        atomIndices,
        revisionDelta: { targetName: entry.name, shiftA, deltaB, matched: true },
      }
    })
    persist(next)
    set({ annotations: next, showPins: true })
    return { matched, total: next.length, targetName: entry.name }
  },

  exportReviewPackage: () => {
    const st = useMolStore.getState()
    const pkg: ReviewPackageFile = {
      format: 'molvision-review',
      version: 1,
      exportedAt: new Date().toISOString(),
      structures: st.structures.map((s) => ({ name: s.name, pdbId: s.meta.pdbId ?? undefined })),
      annotations: get().annotations,
    }
    return JSON.stringify(pkg, null, 2)
  },

  importReviewPackage: (jsonText, mode = 'merge') => {
    try {
      const parsed = JSON.parse(jsonText) as Partial<ReviewPackageFile>
      const list = Array.isArray(parsed.annotations) ? parsed.annotations : Array.isArray(parsed) ? (parsed as ReviewAnnotation[]) : null
      if (!list) return { ok: false, error: 'Invalid review package JSON' }
      const validIncoming = list.filter((a) => a && typeof a.id === 'string' && Array.isArray(a.anchorPos))
      const merged = mode === 'replace'
        ? validIncoming
        : (() => {
            const existingIds = new Set(get().annotations.map((a) => a.id))
            return [
              ...get().annotations,
              ...validIncoming.filter((a) => !existingIds.has(a.id)),
            ]
          })()
      persist(merged)
      set({ annotations: merged, showPins: true })
      return { ok: true, count: validIncoming.length }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  },
}))

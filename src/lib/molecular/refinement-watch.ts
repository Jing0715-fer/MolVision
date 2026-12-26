// MolVision v7.5 本地精修目录实时热监听引擎（File System Access API，零后端、零外部依赖）
// 自动监测 Phenix / Coot / CryoSPARC 精修输出目录的新增/更新 .pdb/.cif 文件，
// 经双稳态防半写入校验后自动触发 Base→Head 3D Revision Diff + Auto-QC Delta 增量评估与显存窗口回收。
import { create } from 'zustand'
import { parseStructure } from './parser'
import { useMolStore } from './store'
import { textRegistry } from './text-registry'
import { useRevisionDiffStore, type RevisionDiffReport } from './revision-diff'
import { useAutoQcStore, type AutoQcProfile, type AutoQcReceiptV1, type AutoQcVerdict } from './auto-qc'

export const WATCH_DEFAULT_INTERVAL_MS = 2500
export const WATCH_MIN_INTERVAL_MS = 1000
export const WATCH_MAX_INTERVAL_MS = 10_000
export const WATCH_DEFAULT_MAX_RETAINED = 3
export const WATCH_MAX_HISTORY = 20
export const WATCH_STABLE_TICKS_REQUIRED = 2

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
  totalIssuesDelta: number | null
  globalCaRmsd: number | null
  regressedHunks: number
  fixedHunks: number
  movedHunks: number
  verdictBefore: AutoQcVerdict | null
  verdictAfter: AutoQcVerdict | null
  improved: boolean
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

/** 结合前后两轮 Auto-QC 收据与 3D Revision Diff 报告计算精修轮次增量指标 */
export function computeRefinementDelta(
  prevQc: AutoQcReceiptV1 | null,
  nextQc: AutoQcReceiptV1 | null,
  diff: RevisionDiffReport | null,
): RefinementCycleDelta {
  const prevClash = readNumMetric(prevQc?.summary, 'clashscore')
  const nextClash = readNumMetric(nextQc?.summary, 'clashscore')
  const clashscoreDelta =
    prevClash !== null && nextClash !== null ? Math.round((nextClash - prevClash) * 100) / 100 : null

  const ramaOutlierDelta = diff ? diff.ramaOutlierDelta : null
  const totalIssuesDelta =
    prevQc && nextQc ? nextQc.totalDetected - prevQc.totalDetected : null
  const globalCaRmsd = diff ? diff.globalCaRmsd : null
  const regressedHunks = diff ? diff.regressedCount : 0
  const fixedHunks = diff ? diff.fixedCount : 0
  const movedHunks = diff ? diff.movedCount : 0

  const improved =
    regressedHunks === 0 &&
    (fixedHunks > 0 ||
      (clashscoreDelta !== null && clashscoreDelta < 0) ||
      (ramaOutlierDelta !== null && ramaOutlierDelta < 0) ||
      (totalIssuesDelta !== null && totalIssuesDelta < 0))

  return {
    clashscoreDelta,
    ramaOutlierDelta,
    totalIssuesDelta,
    globalCaRmsd,
    regressedHunks,
    fixedHunks,
    movedHunks,
    verdictBefore: prevQc ? prevQc.verdict : null,
    verdictAfter: nextQc ? nextQc.verdict : null,
    improved,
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

      const delta = computeRefinementDelta(prevQc, nextQc, diffReport)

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
      }

      set((s) => ({
        history: [record, ...s.history].slice(0, WATCH_MAX_HISTORY),
        trackedStructureIds: remaining,
        lastError: null,
      }))
      return record
    },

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
      set({ history: [], trackedStructureIds: [] })
    },
  }
})

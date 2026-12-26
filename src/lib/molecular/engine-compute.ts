// MolVision 异步 Web Worker 计算控制器（从 engine.ts 抽离：氢键检测 Worker、SASA / ΔSASA / 跨结构 ΔSASA Worker 与并发闸管理）
import { tt } from '@/i18n'
import type { HBond } from './hbonds'
import type { StructureData } from './parser'
import {
  computeSasa, computeBuriedSasa, computeBuriedSasaArrays, sasaStats, compileRadii,
  type SasaComputeOptions, type SasaStats, type BuriedSasaResult,
} from './sasa'
import { useSasaStore } from './sasa-store'
import { useHBondStore } from './hbond-store'
import { useContactStore } from './contacts-store'
import { useMolStore, dataRegistry } from './store'
import { SlotLane } from './heavy-queue'
import type { Settings } from './types'

export const SASA_WORKER_MIN_ATOMS = 2200
export const BSA_WORKER_MIN_ATOMS = 900

export interface ComputeHostContext {
  /** 氢键 Worker 产出的有效结果回调（引擎负责写入 hbondCache 并重渲） */
  onHBondResultReady: (structureId: string, key: string, hbonds: HBond[]) => void
}

interface XbsaMeta {
  idA: string
  idB: string
  labelA: string
  labelB: string
  heavyA: number
  heavyB: number
}

export class EngineComputeController {
  private hbondWorker: Worker | null = null
  private hbondWorkerFailed = false
  private hbondSlots = new SlotLane()
  private sasaSlots = new SlotLane()
  private hbondReqId = 0
  private hbondPending = new Map<string, string>()
  private hbondLastReq = new Map<string, number>()

  private sasaWorker: Worker | null = null
  private sasaWorkerFailed = false
  private sasaReqId = 0
  private sasaPending = new Map<string, string>()
  private buriedMeta = new Map<string, { maskA: Uint8Array; maskB: Uint8Array; atomsA: number; atomsB: number }>()
  private xbsaMeta = new Map<string, XbsaMeta>()
  private pendingSasaBake: string | null = null

  constructor(private readonly host: ComputeHostContext) {}

  private sasaPendingKey(structureId: string, key: string): string {
    const bar = key.indexOf('|')
    return `${structureId}|${bar > 0 ? key.slice(0, bar) : key}`
  }

  hasPendingHBond(): boolean {
    return this.hbondPending.size > 0
  }

  clearHBondPendingFor(structureId: string): void {
    this.hbondPending.delete(structureId)
  }

  clearAllHBondPending(): void {
    this.hbondPending.clear()
  }

  /** 结构移除时清理该结构关联的所有在飞氢键/SASA 请求与挂起烘焙状态 */
  clearStructure(structureId: string): void {
    this.hbondPending.delete(structureId)
    this.hbondLastReq.delete(structureId)
    for (const pk of [...this.sasaPending.keys()]) {
      if (pk.startsWith(structureId + '|')) this.sasaPending.delete(pk)
    }
    for (const pk of [...this.buriedMeta.keys()]) {
      if (pk.startsWith(structureId + '|')) this.buriedMeta.delete(pk)
    }
    for (const [pk, meta] of [...this.xbsaMeta.entries()]) {
      if (pk.startsWith(structureId + '|') || meta.idA === structureId || meta.idB === structureId) {
        this.xbsaMeta.delete(pk)
      }
    }
    if (this.pendingSasaBake === structureId) this.pendingSasaBake = null
  }

  /** 构象坐标变更后作废该结构在飞 SASA 请求 */
  invalidateSasaFor(structureId: string): void {
    for (const pk of [...this.sasaPending.keys()]) {
      if (pk.startsWith(structureId + '|')) this.sasaPending.delete(pk)
    }
    for (const pk of [...this.buriedMeta.keys()]) {
      if (pk.startsWith(structureId + '|')) this.buriedMeta.delete(pk)
    }
    if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
  }

  /** 挂起 color sasa 烘焙：SASA worker 完成后自动按暴露度着色 */
  queueSasaBake(structureId: string): void {
    this.pendingSasaBake = structureId
  }

  // ---------- 氢键 Web Worker ----------

  private ensureHBondWorker(): Worker | null {
    if (this.hbondWorkerFailed) return null
    if (this.hbondWorker) return this.hbondWorker
    try {
      const w = new Worker(new URL('./hbond-worker.ts', import.meta.url))
      w.onmessage = (e: MessageEvent) => this.onHBondWorkerResult(e.data)
      w.onerror = () => {
        this.hbondWorkerFailed = true
        this.hbondPending.clear()
        this.hbondSlots.releaseAll()
        useHBondStore.getState().setComputing(false)
      }
      this.hbondWorker = w
      return w
    } catch {
      this.hbondWorkerFailed = true
      return null
    }
  }

  /** 投递异步氢键检测（同 key 在飞行中则去重）；返回是否成功投递 */
  requestHBondDetect(structureId: string, detKey: string, data: StructureData, s: Settings): boolean {
    if (this.hbondPending.get(structureId) === detKey) return true
    const w = this.ensureHBondWorker()
    if (!w) return false
    const a = data.atoms
    const n = a.count
    const heteroFlag = new Uint8Array(n)
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = a.elements[i]
      if (e === 'N' || e === 'O' || e === 'S') heteroFlag[i] = 1
      else if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    const resWater = new Uint8Array(data.residues.length)
    for (let r = 0; r < data.residues.length; r++) resWater[r] = data.residues[r].water ? 1 : 0
    const reqId = ++this.hbondReqId
    this.hbondPending.set(structureId, detKey)
    this.hbondLastReq.set(structureId, reqId)
    void this.hbondSlots.acquire(tt({ zh: '氢键检测', en: 'H-bond detection' })).then(release => {
      if (this.hbondPending.get(structureId) !== detKey) { release(); return }
      this.hbondSlots.post(release)
      w.postMessage({
        type: 'detect',
        reqId,
        structureId,
        key: detKey,
        positions: a.positions,
        heteroFlag,
        isHydrogen,
        atomResidue: data.atomResidue,
        resWater,
        bondA: data.bonds.a,
        bondB: data.bonds.b,
        hasH: data.hasHydrogens,
        maxDist: Math.min(2.5, s.hbondMaxDist - 1),
        maxHeavyDist: s.hbondMaxDist,
        minAngle: 120,
        includeWater: s.hbondIncludeWater,
      })
    })
    return true
  }

  private onHBondWorkerResult(msg: {
    type: string
    reqId: number
    structureId: string
    key: string
    count: number
    triplets: Int32Array
    values: Float32Array
  }): void {
    if (!msg || msg.type !== 'result') return
    this.hbondSlots.releaseOne()
    if (this.hbondPending.get(msg.structureId) !== msg.key) return
    if (this.hbondLastReq.get(msg.structureId) !== msg.reqId) return
    this.hbondPending.delete(msg.structureId)
    this.hbondLastReq.delete(msg.structureId)
    const hbonds: HBond[] = []
    for (let i = 0; i < msg.count; i++) {
      hbonds.push({
        donor: msg.triplets[i * 3],
        hydrogen: msg.triplets[i * 3 + 1],
        acceptor: msg.triplets[i * 3 + 2],
        dist: msg.values[i * 2],
        angle: msg.values[i * 2 + 1],
      })
    }
    this.host.onHBondResultReady(msg.structureId, msg.key, hbonds)
  }

  // ---------- SASA / ΔSASA / 跨结构 ΔSASA Web Worker ----------

  requestSasa(structureId: string, opts: SasaComputeOptions = {}): { done: boolean; stats?: SasaStats } {
    const data = dataRegistry.get(structureId)
    if (!data) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const n = data.atoms.count
    const key = `full|${probe}|${nPoints}|${n}`
    if (n < SASA_WORKER_MIN_ATOMS) {
      const { perAtom, stats } = computeSasa(data, opts)
      data.sasa = perAtom
      this.applySasaResult(structureId, data, stats, probe, nPoints)
      return { done: true, stats }
    }
    if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const { perAtom, stats } = computeSasa(data, opts)
      data.sasa = perAtom
      this.applySasaResult(structureId, data, stats, probe, nPoints)
      return { done: true, stats }
    }
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = data.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    this.sasaPending.set(this.sasaPendingKey(structureId, key), key)
    useSasaStore.getState().setComputing(true)
    void this.sasaSlots.acquire(tt({ zh: 'SASA 计算', en: 'SASA computation' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId,
        key,
        kind: 'full',
        positions: data.atoms.positions,
        radii: compileRadii(data.atoms.elements),
        isHydrogen,
        probe,
        nPoints,
      })
    })
    return { done: false }
  }

  requestBuriedSasa(
    structureId: string,
    maskA: Uint8Array,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: BuriedSasaResult } {
    const data = dataRegistry.get(structureId)
    if (!data) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const n = data.atoms.count
    // 掩码快速指纹：区分不同选区的 ΔSASA 请求，并在回调中按真实提交掩码归因 A/B 两侧
    let hA = 2166136261, hB = 2166136261, atomsA = 0, atomsB = 0
    for (let i = 0; i < n; i++) {
      if (maskA[i]) { atomsA++; hA = Math.imul(hA ^ i, 16777619) }
      if (maskB[i]) { atomsB++; hB = Math.imul(hB ^ i, 16777619) }
    }
    const key = `buried|${probe}|${nPoints}|${n}|${(hA >>> 0).toString(36)}_${(hB >>> 0).toString(36)}`
    if (n < BSA_WORKER_MIN_ATOMS) {
      const result = computeBuriedSasa(data, maskA, maskB, opts)
      this.applyBuriedResult(structureId, data, result, maskA, maskB)
      return { done: true, result }
    }
    if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const result = computeBuriedSasa(data, maskA, maskB, opts)
      this.applyBuriedResult(structureId, data, result, maskA, maskB)
      return { done: true, result }
    }
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = data.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    const pk = this.sasaPendingKey(structureId, key)
    this.sasaPending.set(pk, key)
    this.buriedMeta.set(pk, { maskA: maskA.slice(), maskB: maskB.slice(), atomsA, atomsB })
    useSasaStore.getState().setBuriedComputing(true)
    void this.sasaSlots.acquire(tt({ zh: 'ΔSASA 计算', en: 'ΔSASA computation' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId,
        key,
        kind: 'buried',
        positions: data.atoms.positions,
        radii: compileRadii(data.atoms.elements),
        isHydrogen,
        probe,
        nPoints,
        maskA,
        maskB,
      })
    })
    return { done: false }
  }

  requestCrossBuriedSasa(
    idA: string,
    maskA: Uint8Array,
    idB: string,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: { buriedA: number; buriedB: number; coreA: number[]; coreB: number[]; atomsA: number; atomsB: number; ms: number } } {
    const dataA = dataRegistry.get(idA)
    const dataB = dataRegistry.get(idB)
    if (!dataA || !dataB) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const nA = dataA.atoms.count
    const nB = dataB.atoms.count
    const n = nA + nB
    if (maskA.length !== nA || maskB.length !== nB) return { done: false }
    const positions = new Float32Array(n * 3)
    positions.set(dataA.atoms.positions, 0)
    positions.set(dataB.atoms.positions, nA * 3)
    const radii = new Float32Array(n)
    radii.set(compileRadii(dataA.atoms.elements), 0)
    radii.set(compileRadii(dataB.atoms.elements), nA)
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < nA; i++) {
      const e = dataA.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    for (let i = 0; i < nB; i++) {
      const e = dataB.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[nA + i] = 1
    }
    const aMask = new Uint8Array(n)
    aMask.set(maskA, 0)
    const bMask = new Uint8Array(n)
    bMask.set(maskB, nA)
    let heavyA = 0, heavyB = 0
    for (let i = 0; i < n; i++) {
      if (aMask[i] && !isHydrogen[i]) heavyA++
      if (bMask[i] && !isHydrogen[i]) heavyB++
    }
    const store = useMolStore.getState()
    const labelA = store.structures.find(s => s.id === idA)?.meta.pdbId ?? idA
    const labelB = store.structures.find(s => s.id === idB)?.meta.pdbId ?? idB

    const key = `xburied|${idA}|${idB}|${probe}|${nPoints}|${n}`
    if (n < BSA_WORKER_MIN_ATOMS) {
      const t0 = performance.now()
      const r = computeBuriedSasaArrays(positions, radii, isHydrogen, aMask, bMask, probe, nPoints)
      this.applyCrossBuriedResult(idA, dataA, idB, dataB, r.delta, performance.now() - t0, heavyA, heavyB, labelA, labelB)
      return { done: true, result: this.crossBuriedSummary(idA, dataA, idB, dataB, r.delta) }
    }
    if (this.sasaPending.get(this.sasaPendingKey(idA, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const t0 = performance.now()
      const r = computeBuriedSasaArrays(positions, radii, isHydrogen, aMask, bMask, probe, nPoints)
      this.applyCrossBuriedResult(idA, dataA, idB, dataB, r.delta, performance.now() - t0, heavyA, heavyB, labelA, labelB)
      return { done: true, result: this.crossBuriedSummary(idA, dataA, idB, dataB, r.delta) }
    }
    this.xbsaMeta.set(this.sasaPendingKey(idA, key), { idA, idB, labelA, labelB, heavyA, heavyB })
    this.sasaPending.set(this.sasaPendingKey(idA, key), key)
    useSasaStore.getState().setBuried({
      computing: true,
      structureId: idA,
      atomsA: heavyA,
      atomsB: heavyB,
      buriedA: 0, buriedB: 0, coreA: [], coreB: [], ms: 0,
      cross: { idA, idB, labelA, labelB },
    })
    void this.sasaSlots.acquire(tt({ zh: '跨结构 ΔSASA', en: 'cross-structure ΔSASA' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(idA, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId: idA,
        key,
        kind: 'buried',
        positions,
        radii,
        isHydrogen,
        probe,
        nPoints,
        maskA: aMask,
        maskB: bMask,
      })
    })
    return { done: false }
  }

  private applySasaResult(structureId: string, data: StructureData, stats: SasaStats, probe: number, nPoints: number): void {
    const top: { resIdx: number; area: number }[] = []
    for (let r = 0; r < data.residues.length; r++) {
      const res = data.residues[r]
      if (res.water || !res.polymer) continue
      if (stats.perResidue[r] > 0) top.push({ resIdx: r, area: stats.perResidue[r] })
    }
    top.sort((a, b) => b.area - a.area)
    useSasaStore.getState().setResult({
      structureId,
      total: stats.total,
      hydrophobic: stats.hydrophobic,
      polar: stats.polar,
      het: stats.het,
      ms: stats.ms,
      probe,
      nPoints,
      topResidues: top.slice(0, 12),
    })
    const entry = useMolStore.getState().structures.find(s => s.id === structureId)
    if (entry?.reps.some(rep => rep.colorScheme === 'sasa')) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === structureId ? { ...x, colorRev: x.colorRev + 1 } : x),
        visualRev: s.visualRev + 1,
      }))
    }
    if (this.pendingSasaBake === structureId) {
      this.pendingSasaBake = null
      const store = useMolStore.getState()
      if (store.activeId === structureId) {
        store.applyColor('sasa')
        store.appendLog('out', tt({ zh: 'SASA 数据就绪——已自动完成暴露度着色（埋藏蓝紫 → 暴露橙红）', en: 'SASA data ready — exposure coloring applied automatically (buried blue-violet → exposed orange-red)' }))
      }
    }
  }

  private applyBuriedResult(structureId: string, data: StructureData, result: BuriedSasaResult, maskA: Uint8Array, maskB: Uint8Array): void {
    void data; void maskA; void maskB
    useSasaStore.getState().setBuried({
      computing: false,
      structureId,
      atomsA: result.atomsA,
      atomsB: result.atomsB,
      buriedA: result.buriedA,
      buriedB: result.buriedB,
      coreA: result.coreA,
      coreB: result.coreB,
      ms: result.ms,
      cross: null,
    })
  }

  private applyCrossBuriedResult(
    idA: string, dataA: StructureData, idB: string, dataB: StructureData,
    delta: Float32Array, ms: number, atomsA: number, atomsB: number,
    labelA: string, labelB: string,
  ): void {
    const nA = dataA.atoms.count
    const deltaA = delta.subarray(0, nA)
    const deltaB = delta.subarray(nA)
    const perResA = new Float32Array(dataA.residues.length)
    for (let i = 0; i < deltaA.length; i++) {
      if (deltaA[i] > 0) perResA[dataA.atomResidue[i]] += deltaA[i]
    }
    const perResB = new Float32Array(dataB.residues.length)
    for (let i = 0; i < deltaB.length; i++) {
      if (deltaB[i] > 0) perResB[dataB.atomResidue[i]] += deltaB[i]
    }
    let buriedA = 0, buriedB = 0
    for (let i = 0; i < deltaA.length; i++) buriedA += deltaA[i]
    for (let i = 0; i < deltaB.length; i++) buriedB += deltaB[i]
    const coreA: number[] = [], coreB: number[] = []
    for (let r = 0; r < perResA.length; r++) if (perResA[r] > 1) coreA.push(r)
    for (let r = 0; r < perResB.length; r++) if (perResB[r] > 1) coreB.push(r)
    useSasaStore.getState().setBuried({
      computing: false,
      structureId: idA,
      atomsA, atomsB, buriedA, buriedB, coreA, coreB, ms,
      cross: { idA, idB, labelA, labelB },
    })
    useMolStore.getState().appendLog('out', tt({
      zh: `跨结构 ΔSASA 完成（Web Worker）：合计 ${(buriedA + buriedB).toFixed(0)} Å²（${labelA} ${buriedA.toFixed(0)} + ${labelB} ${buriedB.toFixed(0)}）· 核心残基 ${labelA} ${coreA.length} / ${labelB} ${coreB.length} · ${ms.toFixed(0)} ms`,
      en: `Cross-structure ΔSASA complete (Web Worker): total ${(buriedA + buriedB).toFixed(0)} Å² (${labelA} ${buriedA.toFixed(0)} + ${labelB} ${buriedB.toFixed(0)}) · core residues ${labelA} ${coreA.length} / ${labelB} ${coreB.length} · ${ms.toFixed(0)} ms`,
    }))
  }

  private crossBuriedSummary(idA: string, dataA: StructureData, idB: string, dataB: StructureData, delta: Float32Array) {
    void idA; void idB
    const nA = dataA.atoms.count
    const deltaA = delta.subarray(0, nA)
    const deltaB = delta.subarray(nA)
    const perResA = new Float32Array(dataA.residues.length)
    for (let i = 0; i < deltaA.length; i++) {
      if (deltaA[i] > 0) perResA[dataA.atomResidue[i]] += deltaA[i]
    }
    const perResB = new Float32Array(dataB.residues.length)
    for (let i = 0; i < deltaB.length; i++) {
      if (deltaB[i] > 0) perResB[dataB.atomResidue[i]] += deltaB[i]
    }
    const coreA: number[] = [], coreB: number[] = []
    let buriedA = 0, buriedB = 0
    for (let i = 0; i < deltaA.length; i++) buriedA += deltaA[i]
    for (let i = 0; i < deltaB.length; i++) buriedB += deltaB[i]
    for (let r = 0; r < perResA.length; r++) if (perResA[r] > 1) coreA.push(r)
    for (let r = 0; r < perResB.length; r++) if (perResB[r] > 1) coreB.push(r)
    let heavyA = 0, heavyB = 0
    for (let i = 0; i < deltaA.length; i++) if (deltaA[i] > 0) heavyA++
    for (let i = 0; i < deltaB.length; i++) if (deltaB[i] > 0) heavyB++
    return { buriedA, buriedB, coreA, coreB, atomsA: heavyA, atomsB: heavyB, ms: 0 }
  }

  private ensureSasaWorker(): Worker | null {
    if (this.sasaWorkerFailed) return null
    if (this.sasaWorker) return this.sasaWorker
    try {
      const w = new Worker(new URL('./sasa-worker.ts', import.meta.url))
      w.onmessage = (e: MessageEvent) => this.onSasaWorkerResult(e.data)
      w.onerror = () => {
        this.sasaWorkerFailed = true
        this.sasaPending.clear()
        this.xbsaMeta.clear()
        this.sasaSlots.releaseAll()
        useSasaStore.getState().setComputing(false)
        const b = useSasaStore.getState().buried
        if (b?.computing) {
          useSasaStore.getState().setBuried(null)
          useMolStore.getState().appendLog('err', tt({ zh: 'SASA Worker 异常终止——ΔSASA 计算已取消（可重试；后续计算将回退主线程）', en: 'SASA Worker terminated abnormally — ΔSASA computation cancelled (you can retry; later computations fall back to the main thread)' }))
        }
      }
      this.sasaWorker = w
      return w
    } catch {
      this.sasaWorkerFailed = true
      return null
    }
  }

  private onSasaWorkerResult(msg: {
    type: string
    reqId: number
    structureId: string
    key: string
    kind: 'full' | 'buried'
    sasa?: Float32Array
    delta?: Float32Array
    ms: number
  }): void {
    if (!msg || msg.type !== 'result') return
    this.sasaSlots.releaseOne()
    const pendingKey = this.sasaPendingKey(msg.structureId, msg.key)
    if (this.sasaPending.get(pendingKey) !== msg.key) return
    this.sasaPending.delete(pendingKey)
    if (msg.kind === 'buried' && msg.delta && msg.key.startsWith('xburied|')) {
      const meta = this.xbsaMeta.get(pendingKey)
      this.xbsaMeta.delete(pendingKey)
      const dataA = dataRegistry.get(meta?.idA ?? '')
      const dataB = dataRegistry.get(meta?.idB ?? '')
      if (!meta || !dataA || !dataB) {
        const b = useSasaStore.getState().buried
        if (b?.computing && b.cross) useSasaStore.getState().setBuried(null)
        if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
        return
      }
      this.applyCrossBuriedResult(meta.idA, dataA, meta.idB, dataB, msg.delta, msg.ms, meta.heavyA, meta.heavyB, meta.labelA, meta.labelB)
      return
    }
    const data = dataRegistry.get(msg.structureId)
    if (!data) {
      if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
      return
    }
    if (msg.kind === 'full' && msg.sasa) {
      data.sasa = msg.sasa
      const stats = sasaStats(data, msg.sasa)
      stats.ms = msg.ms
      const probe = parseFloat(msg.key.split('|')[1]) || 1.4
      const nPoints = parseInt(msg.key.split('|')[2]) || 92
      this.applySasaResult(msg.structureId, data, stats, probe, nPoints)
      useMolStore.getState().appendLog('out', tt({
        zh: `SASA 完成（Web Worker，probe ${probe} Å，${nPoints} 点）：总计 ${stats.total.toFixed(0)} Å² · 疏水 ${stats.hydrophobic.toFixed(0)} · 极性 ${stats.polar.toFixed(0)} · ${stats.ms.toFixed(0)} ms`,
        en: `SASA complete (Web Worker, probe ${probe} Å, ${nPoints} points): total ${stats.total.toFixed(0)} Å² · hydrophobic ${stats.hydrophobic.toFixed(0)} · polar ${stats.polar.toFixed(0)} · ${stats.ms.toFixed(0)} ms`,
      }))
    } else if (msg.kind === 'buried' && msg.delta) {
      const perResidue = new Float32Array(data.residues.length)
      for (let i = 0; i < msg.delta.length; i++) {
        if (msg.delta[i] > 0) perResidue[data.atomResidue[i]] += msg.delta[i]
      }
      const coreA: number[] = [], coreB: number[] = []
      let buriedA = 0, buriedB = 0
      const pk = this.sasaPendingKey(msg.structureId, msg.key)
      const meta = this.buriedMeta.get(pk)
      this.buriedMeta.delete(pk)
      const cs = useContactStore.getState()
      let maskA: Uint8Array | null = meta?.maskA ?? null
      if (!maskA && cs.structureId === msg.structureId && cs.pairs.length) {
        maskA = new Uint8Array(data.atoms.count)
        for (const ri of cs.residuesA) {
          const res = data.residues[ri]
          for (let i = res.start; i < res.end; i++) maskA[i] = 1
        }
      }
      for (let r = 0; r < data.residues.length; r++) {
        if (perResidue[r] <= 1) continue
        const res = data.residues[r]
        if (maskA && maskA[res.start]) coreA.push(r)
        else coreB.push(r)
      }
      for (let i = 0; i < msg.delta.length; i++) {
        if (msg.delta[i] > 0) {
          if (maskA && maskA[i]) buriedA += msg.delta[i]
          else buriedB += msg.delta[i]
        }
      }
      useSasaStore.getState().setBuried({
        computing: false,
        structureId: msg.structureId,
        atomsA: meta ? meta.atomsA : (cs.structureId === msg.structureId ? cs.atomsA : 0),
        atomsB: meta ? meta.atomsB : (cs.structureId === msg.structureId ? cs.atomsB : 0),
        buriedA, buriedB, coreA, coreB, ms: msg.ms,
        cross: null,
      })
      useMolStore.getState().appendLog('out', tt({
        zh: `ΔSASA 完成（Web Worker）：合计 ${(buriedA + buriedB).toFixed(0)} Å²（A ${buriedA.toFixed(0)} + B ${buriedB.toFixed(0)}）· 界面核心残基 A ${coreA.length} / B ${coreB.length} · ${msg.ms.toFixed(0)} ms`,
        en: `ΔSASA complete (Web Worker): total ${(buriedA + buriedB).toFixed(0)} Å² (A ${buriedA.toFixed(0)} + B ${buriedB.toFixed(0)}) · interface core residues A ${coreA.length} / B ${coreB.length} · ${msg.ms.toFixed(0)} ms`,
      }))
    }
  }

  dispose(): void {
    this.hbondWorker?.terminate()
    this.sasaWorker?.terminate()
    this.hbondWorker = null
    this.sasaWorker = null
    this.hbondSlots.dispose()
    this.sasaSlots.dispose()
    this.hbondPending.clear()
    this.hbondLastReq.clear()
    this.sasaPending.clear()
    this.xbsaMeta.clear()
    this.pendingSasaBake = null
  }
}

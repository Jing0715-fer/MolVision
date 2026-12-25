// MolVision NMR Ensemble 多构象动画与构象派生缓存失效控制器（从 engine.ts 抽离）
import { invalidatePocketField } from './colors'
import { SpatialGrid, type StructureData } from './parser'
import { recomputeBbox } from './superpose'
import { useEnsembleStore } from './ensemble-store'
import { useMolStore, dataRegistry } from './store'

export interface EnsembleHostContext {
  rebuildStructureVisuals: (data: StructureData, opts?: { hbondThrottle?: boolean }) => void
  invalidateSasaFor: (structureId: string) => void
  refreshMembrane: () => void
  onPauseRefreshHBonds: (structureId: string) => void
}

export class EngineEnsembleController {
  /** ensemble 播放内部状态（插值帧号与时间戳） */
  private ensemblePlay: { frame: number; lastT: number } | null = null
  /** ensemble/morph 帧写入过坐标但派生缓存（grid/bbox/SASA/口袋场）尚未失效的结构（null = 干净）。
   *  持有 data 引用而非 id：结构被关闭后（撤销关闭闭包持有同一 data）仍能在引擎 sync 移除分支完成失效 */
  private ensembleDirty: { id: string; data: StructureData } | null = null

  constructor(private readonly host: EnsembleHostContext) {}

  /** 开始播放 ensemble（结构必须有 ensemble 数据） */
  playEnsemble(structureId: string): void {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble || data.ensemble.frames.length < 2) return
    const es = useEnsembleStore.getState()
    this.ensemblePlay = { frame: this.ensemblePlay?.frame ?? es.frame, lastT: performance.now() }
    es.setPlaying(true)
  }

  pauseEnsemble(): void {
    const sid = useEnsembleStore.getState().structureId
    this.ensemblePlay = null
    useEnsembleStore.getState().setPlaying(false)
    // 播放→停止状态切换点：坐标已定格在最后一帧，一次性重建派生缓存（r63-review-a P2-8）
    this.flushEnsembleCaches()
    // r99-f1：坐标落定点氢键强制补算——播放中 150ms 节流可能刚跳过最后一帧
    if (sid && useMolStore.getState().structures.some(x => x.id === sid)) {
      this.host.onPauseRefreshHBonds(sid)
    }
  }

  /** 跳到指定整数帧（暂停状态下拖动滑块） */
  setEnsembleFrame(structureId: string, frame: number): void {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble) return
    const f = Math.max(0, Math.min(frame, data.ensemble.frames.length - 1))
    this.ensemblePlay = null
    useEnsembleStore.getState().setPlaying(false)
    this.applyEnsembleFrame(data, f, true)
    useEnsembleStore.getState().setFrame(f)
  }

  /** 重置到第 1 帧并刷新几何 */
  resetEnsemble(structureId: string): void {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble) return
    this.ensemblePlay = null
    const es = useEnsembleStore.getState()
    es.setPlaying(false)
    this.applyEnsembleFrame(data, 0, true)
    es.setFrame(0)
  }

  /** 渲染循环驱动：推进插值帧并重建几何 */
  updateEnsemble(): void {
    const es = useEnsembleStore.getState()
    if (!es.playing || !es.structureId) return
    const data = dataRegistry.get(es.structureId)
    if (!data?.ensemble) { this.pauseEnsemble(); return }
    if (!this.ensemblePlay) this.ensemblePlay = { frame: es.frame, lastT: performance.now() }
    const ep = this.ensemblePlay
    const now = performance.now()
    const dt = Math.min((now - ep.lastT) / 1000, 0.12)
    ep.lastT = now
    const frames = data.ensemble.frames.length
    ep.frame += dt * es.fps
    if (ep.frame >= frames) {
      if (es.loop) ep.frame %= frames
      else {
        ep.frame = frames - 1
        this.applyEnsembleFrame(data, ep.frame, true)
        const store = useEnsembleStore.getState()
        store.setFrame(Math.floor(ep.frame))
        this.pauseEnsemble()
        return
      }
    }
    this.applyEnsembleFrame(data, ep.frame)
    if (Math.abs(Math.floor(ep.frame) - useEnsembleStore.getState().frame) >= 1) {
      useEnsembleStore.getState().setFrame(Math.floor(ep.frame))
    }
  }

  /** 结构从场景移除时清理 ensemble 状态与脏缓存 */
  onStructureRemoved(id: string): void {
    if (useEnsembleStore.getState().structureId === id) {
      this.ensemblePlay = null
      this.flushEnsembleCaches()
      const es = useEnsembleStore.getState()
      es.setPlaying(false)
      es.setTarget(null, 0)
    }
  }

  dispose(): void {
    this.ensemblePlay = null
    this.ensembleDirty = null
  }

  /** 应用帧（含插值）到原子坐标并增量重建该结构全部视图 */
  private applyEnsembleFrame(data: StructureData, frameF: number, invalidate = false): void {
    if (!data.ensemble) return
    const frames = data.ensemble.frames
    const n = frames.length
    const f = Math.max(0, Math.min(frameF, n - 1))
    const f0 = Math.floor(f)
    const f1 = Math.min(f0 + 1, n - 1)
    const alpha = f - f0
    const pos = data.atoms.positions
    const a = frames[f0]
    const b = frames[f1]
    if (alpha > 1e-4 && f1 !== f0) {
      for (let i = 0; i < pos.length; i++) pos[i] = a[i] + (b[i] - a[i]) * alpha
    } else {
      pos.set(a)
    }
    if (invalidate) this.invalidateDerivedCaches(data)
    else if (this.ensembleDirty?.data !== data) this.ensembleDirty = { id: data.id, data }
    this.host.rebuildStructureVisuals(data, { hbondThrottle: !invalidate })
  }

  /** 坐标突变后的派生缓存重建：SpatialGrid / bbox / sasa / pocketField */
  private invalidateDerivedCaches(data: StructureData): void {
    this.ensembleDirty = null
    data.grid = new SpatialGrid(data.atoms.positions, data.atoms.count, data.grid.cell)
    recomputeBbox(data)
    data.sasa = undefined
    this.host.invalidateSasaFor(data.id)
    invalidatePocketField(data)
  }

  /** 播放状态切换点（暂停/停止/结构移除）的统一失效入口 */
  private flushEnsembleCaches(): void {
    const dirty = this.ensembleDirty
    if (!dirty) return
    this.invalidateDerivedCaches(dirty.data)
    const entry = useMolStore.getState().structures.find(s => s.id === dirty.id)
    if (entry?.reps.some(r => r.colorScheme === 'pocket' || r.colorScheme === 'sasa')) {
      this.host.rebuildStructureVisuals(dirty.data)
    }
    if (useMolStore.getState().settings.showMembrane
      && useMolStore.getState().activeId === dirty.id) {
      this.host.refreshMembrane()
    }
  }
}

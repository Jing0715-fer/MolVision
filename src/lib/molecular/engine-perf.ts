// MolVision 性能监控、自动降级 Watchdog 与交互期动态 LOD 控制器（从 engine.ts 抽离）
import type * as THREE from 'three'
import { usePerfStore } from './perf-store'
import {
  evaluateGpuMemoryPressure,
  evaluateInteractiveLod,
  LOD_RESTORE_DELAY_MS,
  type GpuTelemetry,
  type InteractiveLodDecision,
} from './perf-lod'
import { useMolStore } from './store'
import { tt } from '@/i18n'
import type { Settings } from './types'

export interface PerfHostContext {
  getRenderer: () => THREE.WebGLRenderer
  getSettings: () => Settings | null
  getTotalAtomCount: () => number
  isSwipeActive: () => boolean
  isDisposed: () => boolean
  isPointerDragging: () => boolean
  onRequestRender: () => void
}

export interface PerfStatusSnapshot {
  autoPerf: boolean
  degraded: boolean
  fps: number
  lodEnabled: boolean
  lodActive: boolean
  geometries: number
  textures: number
  totalAtoms: number
  pressure: 'ok' | 'elevated' | 'high'
}

export class EnginePerfController {
  // 帧性能统计（500ms 窗口上报 perf-store；autoReset 关闭后帧首手动清零）
  private perfFrames = 0
  private perfLastT = 0
  private perfStatInit = false
  /** 最近一个统计窗口的帧率（perf status 显示用，与指示器无关） */
  private lastWindowFps = 0
  // 自动性能模式（watchdog）：低帧率连续窗口计数 → 降级；高帧率连续窗口 → 恢复
  private perfLowStreak = 0
  private perfHighStreak = 0
  /** 降级前用户设置基线（恢复时还原；手动接手则直接退出自动模式） */
  private perfBaseline: { ssao: boolean; outline: boolean } | null = null
  /** 降级时的像素比乘数（恢复时回 1；applySettings 统一乘入 quality 上限） */
  private perfPrFactor = 1
  /** v6.3-A：大复合物/双通道卷帘交互期动态 LOD（拖拽/滚轮临时旁路后处理并限幅像素比，松手 150ms 无损恢复） */
  private interactiveLodEnabled = true
  private interactiveLodActive = false
  private interactiveLodDecision: InteractiveLodDecision = {
    active: false,
    suppressPostFx: false,
    pixelRatioCap: 2,
    reason: 'none',
  }
  private lodRestoreTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly host: PerfHostContext) {}

  get isLodEnabled(): boolean {
    return this.interactiveLodEnabled
  }

  get shouldSuppressPostFx(): boolean {
    return this.interactiveLodActive && this.interactiveLodDecision.suppressPostFx
  }

  /** 帧首统计准备：关闭 autoReset 避免 composer 多次 render 清零，并手动重置帧计数 */
  beginFrame(now: number): void {
    const renderer = this.host.getRenderer()
    if (!this.perfStatInit) {
      renderer.info.autoReset = false
      this.perfStatInit = true
      this.perfLastT = now
    }
    renderer.info.reset()
  }

  /** 帧尾统计：500ms 窗口上报 perf-store 并驱动自动性能模式 watchdog */
  endFrame(now: number): void {
    this.perfFrames++
    const elapsed = now - this.perfLastT
    if (elapsed >= 500 && this.perfFrames >= 2) {
      const fps = (this.perfFrames * 1000) / elapsed
      this.lastWindowFps = fps
      const settings = this.host.getSettings()
      if (settings?.showFps) {
        const info = this.host.getRenderer().info
        const trisPerFrame = info.render.triangles / this.perfFrames
        const totalAtoms = this.host.getTotalAtomCount()
        const pressure = evaluateGpuMemoryPressure({
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          triangles: trisPerFrame,
          totalAtoms,
        }).level
        usePerfStore.getState().set({
          fps,
          frameMs: elapsed / this.perfFrames,
          drawCalls: info.render.calls / this.perfFrames,
          triangles: trisPerFrame,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          totalAtoms,
          pressure,
        })
      }
      // 自动性能模式 watchdog（与指示器独立运行）
      this.updateAutoPerf(fps)
      this.perfFrames = 0
      this.perfLastT = now
    } else if (elapsed >= 8000) {
      // 极端兜底：长时间无帧（标签页挂起恢复）重置窗口，避免陈旧基准
      this.perfFrames = 0
      this.perfLastT = now
    }
  }

  /** 每个统计窗口调用：低帧率连续 6 窗口（~3s）降级；降级后 ≥30fps 连续 20 窗口（~10s）恢复 */
  private updateAutoPerf(fps: number): void {
    const s = this.host.getSettings()
    if (!s?.autoPerf) {
      // 自动模式关闭：若此前由自动降级 → 立即恢复基线（手动接手场景已在 onSettingsChanged 处理并退出自动模式）
      if (this.perfBaseline) {
        this.restorePerfBaseline(
          tt({ zh: '自动性能模式已关闭，画质设置已还原', en: 'Auto performance mode off — quality settings restored' }),
        )
      }
      return
    }
    if (this.perfBaseline) {
      // 已降级：观察恢复条件（≥30fps 连续 20 窗口）
      if (fps >= 30) {
        this.perfHighStreak++
        if (this.perfHighStreak >= 20) {
          this.restorePerfBaseline(
            tt({
              zh: `帧率已稳定（${fps.toFixed(0)} fps），自动还原后处理与分辨率`,
              en: `Frame rate stabilized (${fps.toFixed(0)} fps) — post-processing and resolution restored automatically`,
            }),
          )
        }
      } else {
        this.perfHighStreak = 0
      }
      return
    }
    // 未降级：低帧率连续 6 窗口触发（无可降级项时保持饱和计数，不反复触发）
    if (fps < 15) {
      this.perfLowStreak++
      if (this.perfLowStreak < 6) return
      const heavy = s.ssao || s.outline || this.host.getRenderer().getPixelRatio() > 1.01
      if (!heavy) return
      this.perfBaseline = { ssao: s.ssao, outline: s.outline }
      this.perfPrFactor = 0.6
      this.perfHighStreak = 0
      // 立即生效：像素比直接下调；后处理经 store 走常规 sync 路径（同时写降级徽章）
      this.applyPixelRatio()
      useMolStore.getState().updateSettings({ ssao: false, outline: false })
      usePerfStore.getState().setDegraded(true)
      useMolStore.getState().appendLog(
        'out',
        tt({
          zh: `自动性能模式：帧率持续偏低（${fps.toFixed(0)} fps），已临时关闭后处理并降低分辨率（perf off 或等待恢复）`,
          en: `Auto performance mode: frame rate persistently low (${fps.toFixed(0)} fps) — post-processing temporarily disabled and resolution reduced (perf off, or wait for recovery)`,
        }),
      )
    } else {
      this.perfLowStreak = 0
    }
  }

  /** 还原降级前的用户设置（pixel ratio 因子 + ssao/outline） */
  private restorePerfBaseline(reason: string): void {
    const baseline = this.perfBaseline
    this.perfBaseline = null
    this.perfLowStreak = 0
    this.perfHighStreak = 0
    this.perfPrFactor = 1
    this.applyPixelRatio()
    if (baseline) {
      useMolStore.getState().updateSettings({ ssao: baseline.ssao, outline: baseline.outline })
    }
    usePerfStore.getState().setDegraded(false)
    useMolStore.getState().appendLog('out', reason)
  }

  /** applySettings 通知：处理降级期间手动开启后处理交还控制权，以及关闭 autoPerf 时立即还原基线 */
  onSettingsChanged(prev: Settings | null, settings: Settings): void {
    // 自动性能模式：降级期间用户重新开启后处理 → 交还控制权并退出自动模式（用户优先，避免反复覆盖手动选择）
    if (this.perfBaseline && (settings.ssao || settings.outline)) {
      this.perfBaseline = null
      this.perfLowStreak = 0
      this.perfHighStreak = 0
      this.perfPrFactor = 1
      this.applyPixelRatio()
      usePerfStore.getState().setDegraded(false)
      useMolStore.getState().appendLog(
        'out',
        tt({
          zh: '自动性能模式：检测到手动开启后处理，已交还控制权并退出（perf on 可重新开启）',
          en: 'Auto performance mode: manual post-processing detected — control handed back and mode exited (perf on to re-enable)',
        }),
      )
      useMolStore.getState().updateSettings({ autoPerf: false })
    }
    // 自动模式被关闭（perf off / 开关/会话恢复）→ 立即还原基线，不等下一个统计窗口
    if (prev && prev.autoPerf && !settings.autoPerf && this.perfBaseline) {
      this.restorePerfBaseline(
        tt({ zh: '自动性能模式已关闭，画质设置已还原', en: 'Auto performance mode off — quality settings restored' }),
      )
    }
  }

  /** 像素比统一入口：quality 上限 × 自动降级因子，并受交互期动态 LOD 钳制 */
  applyPixelRatio(): void {
    const settings = this.host.getSettings()
    const cap = settings?.quality === 'high' ? 2 : settings?.quality === 'medium' ? 1.5 : 1
    const base = settings?.quality === 'high'
      ? Math.max(window.devicePixelRatio, 1.5)
      : window.devicePixelRatio
    let pr = Math.min(base, cap) * this.perfPrFactor
    if (this.interactiveLodActive) {
      pr = Math.min(pr, this.interactiveLodDecision.pixelRatioCap)
    }
    this.host.getRenderer().setPixelRatio(Math.max(0.5, pr))
  }

  /** v6.3-A：开始交互（拖拽/滚轮）时评估是否启用临时动态 LOD */
  beginInteractiveLod(): void {
    if (this.lodRestoreTimer !== null) {
      clearTimeout(this.lodRestoreTimer)
      this.lodRestoreTimer = null
    }
    const settings = this.host.getSettings()
    const cap = settings?.quality === 'high' ? 2 : settings?.quality === 'medium' ? 1.5 : 1
    const base = settings?.quality === 'high'
      ? Math.max(window.devicePixelRatio, 1.5)
      : window.devicePixelRatio
    const decision = evaluateInteractiveLod({
      totalAtoms: this.host.getTotalAtomCount(),
      swipeActive: this.host.isSwipeActive(),
      interacting: true,
      enabled: this.interactiveLodEnabled,
      basePixelRatio: Math.min(base, cap) * this.perfPrFactor,
    })
    if (!decision.active) return
    const changed = !this.interactiveLodActive
      || this.interactiveLodDecision.reason !== decision.reason
      || this.interactiveLodDecision.pixelRatioCap !== decision.pixelRatioCap
    this.interactiveLodActive = true
    this.interactiveLodDecision = decision
    if (changed) {
      this.applyPixelRatio()
      usePerfStore.getState().setLod(true, decision.reason)
    }
  }

  /** v6.3-A：交互结束 150ms 后恢复全画质（不修改用户持久化设置） */
  scheduleInteractiveLodRestore(): void {
    if (!this.interactiveLodActive) return
    if (this.lodRestoreTimer !== null) clearTimeout(this.lodRestoreTimer)
    this.lodRestoreTimer = setTimeout(() => {
      this.lodRestoreTimer = null
      if (this.host.isDisposed() || this.host.isPointerDragging()) return
      this.interactiveLodActive = false
      this.interactiveLodDecision = { active: false, suppressPostFx: false, pixelRatioCap: 2, reason: 'none' }
      this.applyPixelRatio()
      usePerfStore.getState().setLod(false, 'none')
      this.host.onRequestRender()
    }, LOD_RESTORE_DELAY_MS)
  }

  /** 开关交互期动态 LOD（命令行 perf lod on|off） */
  setInteractiveLodEnabled(enabled: boolean): void {
    this.interactiveLodEnabled = enabled
    if (!enabled && this.interactiveLodActive) {
      if (this.lodRestoreTimer !== null) {
        clearTimeout(this.lodRestoreTimer)
        this.lodRestoreTimer = null
      }
      this.interactiveLodActive = false
      this.interactiveLodDecision = { active: false, suppressPostFx: false, pixelRatioCap: 2, reason: 'none' }
      this.applyPixelRatio()
      usePerfStore.getState().setLod(false, 'none')
      this.host.onRequestRender()
    }
  }

  /** 获取当前 GPU 渲染与显存资源快照 */
  getGpuTelemetry(): GpuTelemetry {
    const p = usePerfStore.getState()
    const info = this.host.getRenderer().info
    const totalAtoms = this.host.getTotalAtomCount()
    const pressure = evaluateGpuMemoryPressure({
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      triangles: p.triangles,
      totalAtoms,
    }).level
    return {
      fps: this.lastWindowFps || p.fps,
      frameMs: p.frameMs,
      drawCalls: p.drawCalls,
      triangles: p.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      totalAtoms,
      lodEnabled: this.interactiveLodEnabled,
      lodActive: this.interactiveLodActive,
      lodReason: this.interactiveLodDecision.reason,
      degraded: p.degraded,
      pressure,
    }
  }

  /** 命令行 perf status / 恢复入口 */
  perfStatus(): PerfStatusSnapshot {
    const tel = this.getGpuTelemetry()
    return {
      autoPerf: !!this.host.getSettings()?.autoPerf,
      degraded: tel.degraded,
      fps: tel.fps,
      lodEnabled: tel.lodEnabled,
      lodActive: tel.lodActive,
      geometries: tel.geometries,
      textures: tel.textures,
      totalAtoms: tel.totalAtoms,
      pressure: tel.pressure,
    }
  }

  /** 手动恢复（perf restore）：按基线还原 */
  perfManualRestore(): boolean {
    if (!this.perfBaseline) {
      // 无基线也重置因子，保证一致状态
      this.perfPrFactor = 1
      this.applyPixelRatio()
      usePerfStore.getState().setDegraded(false)
      return false
    }
    this.restorePerfBaseline(tt({ zh: '已手动恢复画质设置', en: 'Quality settings restored manually' }))
    return true
  }

  dispose(): void {
    if (this.lodRestoreTimer !== null) {
      clearTimeout(this.lodRestoreTimer)
      this.lodRestoreTimer = null
    }
    this.perfBaseline = null
  }
}

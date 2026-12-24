// Pi-Agent-Core 架构对齐的浏览器端有状态 Agent 运行时（MolAgentRuntime）
// 特性：
// - 原生多轮 Tool Calling（ReAct 闭环：探查 → 执行 → 观察 → 自纠错）
// - beforeToolCall 拦截器（白名单校验 + 高危破坏性命令交由 UI 确认）
// - steering 队列（运行中途插话纠偏，当前工具批结束后自动注入下一轮上下文）
// - streamProxy 经 Next.js /api/agent/proxy 转发，API Key 永不离服务端
// - 完整事件流（agent_start / turn_start / text_delta / tool_execution_start / tool_execution_end / turn_end / agent_end）
import { apiFetch } from '@/lib/api/client-fetch'
import { buildSceneContext } from './context'
import { classifyCmd } from './runner'
import { MOL_AGENT_TOOLS, resetViewportCaptureCounter, type MolAgentTool, type MolToolResult } from './mol-tools'
import type { AgentTurnMetrics, ProxyMessage, ProxyStreamEvent, ProxyToolCall, ProxyToolDef, ProxyUsage } from './protocol'

export type MolAgentEvent =
  | { type: 'agent_start' }
  | { type: 'turn_start'; turn: number }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_execution_start'; call: ProxyToolCall; displayCmd: string }
  | { type: 'tool_confirm_required'; call: ProxyToolCall; displayCmd: string; reason: string }
  | { type: 'tool_execution_end'; call: ProxyToolCall; result: MolToolResult }
  | { type: 'steering_queued'; text: string }
  | { type: 'steering_injected'; text: string }
  | { type: 'turn_end'; turn: number; stopReason: 'stop' | 'tool_use' }
  | { type: 'agent_end'; finalText: string; aborted: boolean }
  | { type: 'error'; error: string }

export type BeforeToolCallDecision =
  | undefined
  | { block: true; reason: string; status: 'confirm' | 'blocked'; displayCmd: string }

/** 当前正在运行的运行时（模块级单例引用）：欢迎页 → 工作台的 AgentPanel 卸载重挂
 *  不会中断 ReAct 运行，新挂载的面板仍可通过它 steering / abort。 */
let activeRuntime: MolAgentRuntime | null = null

/** 取得正在运行的 ReAct 运行时（无运行中任务时返回 null） */
export function getActiveMolRuntime(): MolAgentRuntime | null {
  return activeRuntime && activeRuntime.isRunning ? activeRuntime : null
}

export interface MolAgentRuntimeOptions {
  systemPrompt: string
  tools?: MolAgentTool[]
  maxTurns?: number
  proxyUrl?: string
  beforeToolCall?: (call: ProxyToolCall) => Promise<BeforeToolCallDecision> | BeforeToolCallDecision
}

/** 默认安全拦截器：对 run_mol_command 做白名单与高危命令分类 */
export function defaultBeforeToolCall(call: ProxyToolCall): BeforeToolCallDecision {
  if (call.name !== 'run_mol_command') return undefined
  const cmd = typeof call.arguments.command === 'string' ? call.arguments.command.trim() : ''
  if (!cmd) return undefined
  const cls = classifyCmd(cmd)
  if (cls === 'blocked') {
    return {
      block: true,
      status: 'blocked',
      displayCmd: cmd,
      reason: `Command "${cmd}" is not in the assistant whitelist. Ask the user to run it manually in the console.`,
    }
  }
  if (cls === 'confirm') {
    return {
      block: true,
      status: 'confirm',
      displayCmd: cmd,
      reason: `Command "${cmd}" is destructive and has been queued for explicit user confirmation in the UI. Do not retry it automatically; inform the user to click Confirm.`,
    }
  }
  return undefined
}

export class MolAgentRuntime {
  public systemPrompt: string
  public tools: MolAgentTool[]
  public maxTurns: number
  public proxyUrl: string
  public beforeToolCall: (call: ProxyToolCall) => Promise<BeforeToolCallDecision> | BeforeToolCallDecision

  private listeners = new Set<(ev: MolAgentEvent) => void>()
  private steeringQueue: string[] = []
  private abortController: AbortController | null = null
  private pendingConfirm: { callId: string; resolve: (decision: 'confirm' | 'skip') => void } | null = null
  private _isRunning = false

  constructor(opts: MolAgentRuntimeOptions) {
    this.systemPrompt = opts.systemPrompt
    this.tools = opts.tools ?? MOL_AGENT_TOOLS
    this.maxTurns = opts.maxTurns ?? 8
    this.proxyUrl = opts.proxyUrl ?? '/api/agent/proxy'
    this.beforeToolCall = opts.beforeToolCall ?? defaultBeforeToolCall
  }

  get isRunning(): boolean {
    return this._isRunning
  }

  subscribe(fn: (ev: MolAgentEvent) => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  private emit(ev: MolAgentEvent) {
    for (const fn of this.listeners) {
      try { fn(ev) } catch { /* listener error isolated */ }
    }
  }

  /** 运行中途插入纠偏指令（当前工具批结束后注入下一轮 LLM 上下文） */
  steer(text: string): void {
    const clean = text.trim()
    if (!clean) return
    this.steeringQueue.push(clean)
    this.emit({ type: 'steering_queued', text: clean })
  }

  /** 响应 UI 卡片对高危命令的确认或跳过，唤醒挂起的 ReAct 循环自动续跑 */
  resolveConfirm(callId: string, decision: 'confirm' | 'skip'): boolean {
    if (!this.pendingConfirm || this.pendingConfirm.callId !== callId) return false
    const pending = this.pendingConfirm
    this.pendingConfirm = null
    pending.resolve(decision)
    return true
  }

  abort(): void {
    if (this.pendingConfirm) {
      const pending = this.pendingConfirm
      this.pendingConfirm = null
      pending.resolve('skip')
    }
    this.abortController?.abort()
  }

  private toToolDefs(): ProxyToolDef[] {
    return this.tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  }

  /** 通过 /api/agent/proxy 消费单轮模型 NDJSON 事件流 */
  private async streamTurn(
    messages: ProxyMessage[],
    signal: AbortSignal,
  ): Promise<{ text: string; toolCalls: ProxyToolCall[]; stopReason: 'stop' | 'tool_use'; usage?: ProxyUsage; model?: string; provider?: string }> {
    const res = await apiFetch(this.proxyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemPrompt: this.systemPrompt,
        messages,
        tools: this.toToolDefs(),
      }),
      signal,
    })
    if (!res.ok || !res.body) {
      let msg = res.statusText || `HTTP ${res.status}`
      try {
        const data = (await res.json()) as { error?: string }
        if (data.error) msg = data.error
      } catch { /* non-JSON error */ }
      throw new Error(msg)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let text = ''
    const toolCalls: ProxyToolCall[] = []
    let stopReason: 'stop' | 'tool_use' = 'stop'
    let usage: ProxyUsage | undefined
    let model: string | undefined
    let provider: string | undefined
    /** 是否收到过任何有效事件（文本/思考/工具调用）——用于识别上游空响应 */
    let gotAnyEvent = false

    const handleLine = (line: string) => {
      if (!line.trim()) return
      let ev: ProxyStreamEvent
      try { ev = JSON.parse(line) as ProxyStreamEvent } catch { return }
      if (ev.type === 'thinking_delta') {
        gotAnyEvent = true
        this.emit({ type: 'thinking_delta', delta: ev.delta })
      } else if (ev.type === 'text_delta') {
        gotAnyEvent = true
        text += ev.delta
        this.emit({ type: 'text_delta', delta: ev.delta })
      } else if (ev.type === 'tool_call') {
        gotAnyEvent = true
        toolCalls.push(ev.call)
      } else if (ev.type === 'done') {
        stopReason = ev.stopReason
        usage = ev.usage
        model = ev.model
        provider = ev.provider
      } else if (ev.type === 'error') {
        throw new Error(ev.error)
      }
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const line of lines) handleLine(line)
      }
      buf += decoder.decode()
      if (buf.trim()) handleLine(buf)
    } finally {
      try { await reader.cancel() } catch { /* already closed */ }
    }

    // 上游零事件（既无文本也无思考也无工具调用）→ 显式报错：
    // 旧版把这种情况当「正常收尾」，用户只看到一个空气泡，无法判断是模型拒答还是网关异常
    if (!gotAnyEvent) {
      throw new Error('上游模型未返回任何内容（可能是所选模型不支持图片/工具调用，或上游返回空响应）')
    }

    return { text, toolCalls, stopReason: toolCalls.length > 0 ? 'tool_use' : stopReason, usage, model, provider }
  }

  /**
   * transformContext 智能压缩：保留首段场景快照与最近 6 条完整消息，
   * 压缩更早轮次的冗长 JSON 工具输出，并仅保留最新 1 张工具截图（防多轮 token 膨胀）。
   */
  private compactTranscript(transcript: ProxyMessage[]): ProxyMessage[] {
    let latestImageIdx = -1
    for (let i = transcript.length - 1; i >= 0; i--) {
      const m = transcript[i]
      if (m.role === 'tool' && m.image) { latestImageIdx = i; break }
    }
    const recentCutoff = Math.max(2, transcript.length - 6)
    return transcript.map((m, idx) => {
      if (m.role !== 'tool') return m
      const keepImg = idx === latestImageIdx ? m.image : undefined
      const compactContent = idx < recentCutoff && m.content.length > 600
        ? `${m.content.slice(0, 600)}…[compacted]`
        : m.content
      if (keepImg === m.image && compactContent === m.content) return m
      return { ...m, content: compactContent, image: keepImg }
    })
  }

  /** 执行完整的多轮 ReAct 代理循环（含 steering 注入与 beforeToolCall 拦截） */
  async run(initialMessages: ProxyMessage[]): Promise<{ finalText: string; aborted: boolean; limitReached: boolean; metrics: AgentTurnMetrics }> {
    if (this._isRunning) throw new Error('Agent runtime is already running')
    this._isRunning = true
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    activeRuntime = this
    resetViewportCaptureCounter()
    this.steeringQueue = []
    const ctrl = new AbortController()
    this.abortController = ctrl
    const t0 = performance.now()
    let turnsExecuted = 0
    let sumPrompt = 0
    let sumComp = 0
    let sumTotal = 0
    let sumCached = 0
    let hasUsage = false
    let lastModel: string | undefined
    let lastProvider: string | undefined

    // transformContext：在对话起点附带最新场景快照，保持历史紧凑
    const transcript: ProxyMessage[] = [
      { role: 'user', content: `[Live Scene Snapshot]\n${buildSceneContext().slice(0, 2400)}` },
      { role: 'assistant', content: 'Understood. Ready to inspect and operate on the current scene.' },
      ...initialMessages.slice(-16),
    ]

    let finalText = ''
    let aborted = false
    let completed = false
    let limitReached = false
    this.emit({ type: 'agent_start' })

    try {
      for (let turn = 1; turn <= this.maxTurns; turn++) {
        if (ctrl.signal.aborted) { aborted = true; break }
        this.emit({ type: 'turn_start', turn })

        const turnRes = await this.streamTurn(this.compactTranscript(transcript), ctrl.signal)
        turnsExecuted++
        if (turnRes.model) lastModel = turnRes.model
        if (turnRes.provider) lastProvider = turnRes.provider
        if (turnRes.usage) {
          hasUsage = true
          sumPrompt += turnRes.usage.promptTokens ?? 0
          sumComp += turnRes.usage.completionTokens ?? 0
          sumTotal += turnRes.usage.totalTokens ?? ((turnRes.usage.promptTokens ?? 0) + (turnRes.usage.completionTokens ?? 0))
          sumCached += turnRes.usage.cachedTokens ?? 0
        }
        if (turnRes.text) finalText = turnRes.text

        transcript.push({
          role: 'assistant',
          content: turnRes.text,
          ...(turnRes.toolCalls.length ? { toolCalls: turnRes.toolCalls } : {}),
        })

        if (!turnRes.toolCalls.length) {
          this.emit({ type: 'turn_end', turn, stopReason: 'stop' })
          // 如果此时恰好有排队的 steering，继续下一轮响应纠偏
          if (this.steeringQueue.length > 0) {
            const steerMsg = this.steeringQueue.shift()!
            transcript.push({ role: 'user', content: `[User Steering]\n${steerMsg}` })
            this.emit({ type: 'steering_injected', text: steerMsg })
            continue
          }
          completed = true
          break
        }

        // 执行本轮工具调用（默认按顺序执行以确保 3D 场景变更确定性）
        for (const call of turnRes.toolCalls) {
          if (ctrl.signal.aborted) { aborted = true; break }
          const displayCmd = call.name === 'run_mol_command' && typeof call.arguments.command === 'string'
            ? call.arguments.command.trim()
            : call.name === 'run_mol_commands' && Array.isArray(call.arguments.commands)
              ? (call.arguments.commands.filter((c): c is string => typeof c === 'string' && !!c.trim()).slice(0, 2).join(' ; ') + (call.arguments.commands.length > 2 ? ` … (+${call.arguments.commands.length - 2})` : ''))
              : `${call.name}(${JSON.stringify(call.arguments).slice(0, 80)})`

          this.emit({ type: 'tool_execution_start', call, displayCmd })

          const gate = await this.beforeToolCall(call)
          if (gate?.block) {
            if (gate.status === 'confirm') {
              this.emit({ type: 'tool_confirm_required', call, displayCmd: gate.displayCmd, reason: gate.reason })
              const decision = await new Promise<'confirm' | 'skip'>(resolve => {
                const onAbort = () => {
                  if (this.pendingConfirm?.callId === call.id) this.pendingConfirm = null
                  resolve('skip')
                }
                ctrl.signal.addEventListener('abort', onAbort, { once: true })
                this.pendingConfirm = {
                  callId: call.id,
                  resolve: d => {
                    ctrl.signal.removeEventListener('abort', onAbort)
                    resolve(d)
                  },
                }
              })
              if (ctrl.signal.aborted) { aborted = true; break }
              if (decision === 'skip') {
                const skippedRes: MolToolResult = {
                  text: `User declined/skipped destructive command "${gate.displayCmd}". Do not retry it automatically.`,
                  isError: false,
                  displayCmd: gate.displayCmd,
                  status: 'rejected',
                  summaryOutput: '用户已跳过',
                }
                this.emit({ type: 'tool_execution_end', call, result: skippedRes })
                transcript.push({
                  role: 'tool',
                  toolCallId: call.id,
                  toolName: call.name,
                  content: skippedRes.text,
                  isError: false,
                })
                continue
              }
              // decision === 'confirm'：继续往下执行真实工具并把结果喂回 LLM 自动续跑
            } else {
              const blockedRes: MolToolResult = {
                text: gate.reason,
                isError: true,
                displayCmd: gate.displayCmd,
                status: gate.status,
                summaryOutput: gate.reason,
              }
              this.emit({ type: 'tool_execution_end', call, result: blockedRes })
              transcript.push({
                role: 'tool',
                toolCallId: call.id,
                toolName: call.name,
                content: blockedRes.text,
                isError: blockedRes.isError,
              })
              continue
            }
          }

          const tool = this.tools.find(t => t.name === call.name)
          let result: MolToolResult
          if (!tool) {
            result = {
              text: `Unknown tool "${call.name}". Available tools: ${this.tools.map(t => t.name).join(', ')}`,
              isError: true,
              displayCmd,
              status: 'error',
              summaryOutput: `Unknown tool: ${call.name}`,
            }
          } else {
            try {
              result = await tool.execute(call.arguments, ctrl.signal)
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              result = {
                text: `Tool execution failed: ${msg}`,
                isError: true,
                displayCmd,
                status: 'error',
                summaryOutput: msg,
              }
            }
          }

          this.emit({ type: 'tool_execution_end', call, result })
          transcript.push({
            role: 'tool',
            toolCallId: call.id,
            toolName: call.name,
            content: result.text.slice(0, 4500),
            isError: result.isError,
            ...(result.image ? { image: result.image } : {}),
          })
        }

        this.emit({ type: 'turn_end', turn, stopReason: 'tool_use' })
        if (aborted) break

        // 工具批结束后检查是否有用户中途 steering
        while (this.steeringQueue.length > 0) {
          const steerMsg = this.steeringQueue.shift()!
          transcript.push({ role: 'user', content: `[User Steering]\n${steerMsg}` })
          this.emit({ type: 'steering_injected', text: steerMsg })
        }
      }
      // 循环走完仍未出现「无工具调用的收尾轮」→ 轮次上限耗尽（任务很可能未收尾）
      if (!completed && !aborted && !ctrl.signal.aborted) limitReached = true
    } catch (e) {
      if (ctrl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        aborted = true
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        this.emit({ type: 'error', error: msg })
        throw e
      }
    } finally {
      this._isRunning = false
      if (activeRuntime === this) activeRuntime = null
      if (this.abortController === ctrl) this.abortController = null
      this.emit({ type: 'agent_end', finalText, aborted })
    }

    const metrics: AgentTurnMetrics = {
      turns: turnsExecuted,
      durationMs: Math.round(performance.now() - t0),
      ...(hasUsage ? { promptTokens: sumPrompt, completionTokens: sumComp, totalTokens: sumTotal, ...(sumCached > 0 ? { cachedTokens: sumCached } : {}) } : {}),
      ...(lastModel ? { model: lastModel } : {}),
      ...(lastProvider ? { provider: lastProvider } : {}),
    }
    return { finalText, aborted, limitReached, metrics }
  }
}

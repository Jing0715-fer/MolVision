// Pi/ReAct 代理端点：浏览器端 Agent 运行时通过此端点调用服务端配置的模型供应商
// 职责：
// - API Key 始终留在服务端 .molvision/agent-providers.json，永不暴露给浏览器
// - 统一支持 OpenAI 兼容 / Anthropic 原生（含 Prompt Caching） / ZAI 内置 SDK
// - 以 NDJSON 流式返回 ProxyStreamEvent（text_delta / tool_call / done / error）
import { NextResponse } from 'next/server'
import { cookies, headers } from 'next/headers'
import ZAI from 'z-ai-web-dev-sdk'
import {
  chatToolsStream,
  getDefaultProviderId,
  resolveModel,
} from '@/lib/molecular/agent/providers'
import type {
  ProxyMessage,
  ProxyStreamEvent,
  ProxyToolDef,
} from '@/lib/molecular/agent/protocol'
import { readRequestCapped } from '@/lib/api/read-body'
import { LOCALE_COOKIE, type Locale } from '@/i18n/locales'

const MAX_BODY_BYTES = 10 * 1024 * 1024
const ZAI_IDLE_TIMEOUT_MS = 120_000
const DATAURL_RE = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/

async function detectReqLocale(): Promise<Locale> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value
  if (stored === 'en' || stored === 'zh') return stored
  const accept = (await headers()).get('accept-language')?.toLowerCase() ?? ''
  return accept.startsWith('en') ? 'en' : 'zh'
}

function bt(locale: Locale, zh: string, en: string): string {
  return locale === 'en' ? en : zh
}

interface ProxyRequestBody {
  systemPrompt?: string
  messages?: ProxyMessage[]
  tools?: ProxyToolDef[]
}

function isValidMessage(m: unknown): m is ProxyMessage {
  if (!m || typeof m !== 'object') return false
  const o = m as Record<string, unknown>
  if (o.role === 'user') return typeof o.content === 'string'
  if (o.role === 'assistant') return typeof o.content === 'string'
  if (o.role === 'tool') {
    if (typeof o.toolCallId !== 'string' || typeof o.toolName !== 'string' || typeof o.content !== 'string') return false
    if (o.image !== undefined) {
      if (typeof o.image !== 'string') return false
      const match = DATAURL_RE.exec(o.image)
      if (!match || match[2].length * 0.75 > 4 * 1024 * 1024) return false
    }
    return true
  }
  return false
}

function isValidTool(t: unknown): t is ProxyToolDef {
  if (!t || typeof t !== 'object') return false
  const o = t as Record<string, unknown>
  return typeof o.name === 'string' && typeof o.description === 'string' && !!o.parameters && typeof o.parameters === 'object'
}

/** ZAI 内置 SDK 的流式工具调用适配（支持标准 tool_calls 与纯文本回退） */
async function streamZaiTools(
  systemPrompt: string,
  messages: ProxyMessage[],
  tools: ProxyToolDef[],
  opts: { onEvent: (ev: ProxyStreamEvent) => void; signal: AbortSignal; locale: Locale },
): Promise<void> {
  const zai = await ZAI.create()
  const oaMessages: Record<string, unknown>[] = []
  if (systemPrompt.trim()) oaMessages.push({ role: 'system', content: systemPrompt })
  for (const m of messages) {
    if (m.role === 'user') {
      oaMessages.push({ role: 'user', content: m.content })
    } else if (m.role === 'assistant') {
      const entry: Record<string, unknown> = { role: 'assistant', content: m.content || (m.toolCalls?.length ? null : '') }
      if (m.toolCalls?.length) {
        entry.tool_calls = m.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
        }))
      }
      oaMessages.push(entry)
    } else {
      oaMessages.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        name: m.toolName,
        content: m.image
          ? `${m.content}\n[Note: Built-in ZAI text model cannot view images directly; use cameraDistance and settings metadata above.]`
          : m.content,
      })
    }
  }

  const reqPayload: Record<string, unknown> = {
    messages: oaMessages,
    stream: true,
    thinking: { type: 'disabled' },
  }
  if (tools.length) {
    reqPayload.tools = tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
    reqPayload.tool_choice = 'auto'
  }

  const timeoutErr = () => new Error(bt(opts.locale, `ZAI 响应超时（${ZAI_IDLE_TIMEOUT_MS / 1000}s 无数据）`, `ZAI response timed out (${ZAI_IDLE_TIMEOUT_MS / 1000}s idle)`))
  let createTimer: ReturnType<typeof setTimeout> | null = null
  let createTimedOut = false
  const createP = (zai.chat.completions.create as (p: Record<string, unknown>) => Promise<unknown>)(reqPayload)
  void createP.then(
    raw => {
      if (createTimedOut && raw && typeof (raw as { getReader?: unknown }).getReader === 'function') {
        void (raw as ReadableStream<Uint8Array>).getReader().cancel().catch(() => {})
      }
    },
    () => {},
  )
  const raw = await (async () => {
    try {
      return await Promise.race([
        createP,
        new Promise<never>((_, rej) => {
          createTimer = setTimeout(() => { createTimedOut = true; rej(timeoutErr()) }, ZAI_IDLE_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (createTimer !== null) clearTimeout(createTimer)
    }
  })()

  const oaTools = new Map<number, { id: string; name: string; args: string }>()
  let emittedToolCalls = 0
  const parseArgs = (s: string): Record<string, unknown> => {
    if (!s.trim()) return {}
    try {
      const p = JSON.parse(s) as unknown
      return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : { value: p }
    } catch { return { raw: s } }
  }

  if (raw instanceof ReadableStream || (raw && typeof (raw as { getReader?: unknown }).getReader === 'function')) {
    const reader = (raw as ReadableStream<Uint8Array>).getReader()
    const onAbort = () => { void reader.cancel().catch(() => {}) }
    opts.signal.addEventListener('abort', onAbort)
    const decoder = new TextDecoder()
    let buf = ''
    const drain = (ev: string) => {
      for (const line of ev.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const j = JSON.parse(data) as {
            choices?: Array<{
              delta?: {
                content?: string | null
                reasoning_content?: string | null
                tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
              }
              message?: {
                content?: string | null
                reasoning_content?: string | null
                tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
              }
            }>
          }
          const c = j.choices?.[0]
          if (c?.delta?.reasoning_content) opts.onEvent({ type: 'thinking_delta', delta: c.delta.reasoning_content })
          if (c?.delta?.content) opts.onEvent({ type: 'text_delta', delta: c.delta.content })
          if (Array.isArray(c?.delta?.tool_calls)) {
            for (const tc of c.delta.tool_calls) {
              const idx = typeof tc.index === 'number' ? tc.index : 0
              const prev = oaTools.get(idx) ?? { id: `tc_${idx}_${Date.now()}`, name: '', args: '' }
              if (tc.id) prev.id = tc.id
              if (tc.function?.name) prev.name += tc.function.name
              if (tc.function?.arguments) prev.args += tc.function.arguments
              oaTools.set(idx, prev)
            }
          }
          if (!c?.delta && c?.message?.reasoning_content) opts.onEvent({ type: 'thinking_delta', delta: c.message.reasoning_content })
          if (!c?.delta && c?.message?.content) opts.onEvent({ type: 'text_delta', delta: c.message.content })
        } catch { /* ignore malformed chunk */ }
      }
    }
    const readWithIdle = () => new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const timer = setTimeout(() => reject(timeoutErr()), ZAI_IDLE_TIMEOUT_MS)
      void reader.read().then(
        v => { clearTimeout(timer); resolve(v) },
        e => { clearTimeout(timer); reject(e) },
      )
    })
    try {
      for (;;) {
        if (opts.signal.aborted) { try { await reader.cancel() } catch {} break }
        const { done, value } = await readWithIdle()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const events = buf.split(/\r?\n\r?\n/)
        buf = events.pop() ?? ''
        for (const ev of events) drain(ev)
      }
      buf += decoder.decode()
      if (buf.trim()) drain(buf)
    } catch (e) {
      try { await reader.cancel() } catch {}
      throw e
    } finally {
      opts.signal.removeEventListener('abort', onAbort)
    }
  } else {
    const obj = raw as { choices?: Array<{ message?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }> }
    const msg = obj?.choices?.[0]?.message
    if (msg?.reasoning_content) opts.onEvent({ type: 'thinking_delta', delta: msg.reasoning_content })
    if (msg?.content) opts.onEvent({ type: 'text_delta', delta: msg.content })
    if (Array.isArray(msg?.tool_calls)) {
      msg.tool_calls.forEach((tc, idx) => {
        if (tc.function?.name) {
          oaTools.set(idx, { id: tc.id || `tc_${idx}_${Date.now()}`, name: tc.function.name, args: tc.function.arguments || '' })
        }
      })
    }
  }

  for (const [, tc] of [...oaTools.entries()].sort((a, b) => a[0] - b[0])) {
    if (!tc.name) continue
    emittedToolCalls++
    opts.onEvent({ type: 'tool_call', call: { id: tc.id, name: tc.name, arguments: parseArgs(tc.args) } })
  }
  opts.onEvent({
    type: 'done',
    stopReason: emittedToolCalls > 0 ? 'tool_use' : 'stop',
    provider: 'zai',
    model: resolveModel('zai') ?? 'glm-4.6',
  })
}

export async function POST(req: Request) {
  const locale = await detectReqLocale()
  const declaredLen = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false, error: bt(locale, '请求体超过 4MB 上限', 'Request body exceeds 4MB limit') }, { status: 413 })
  }
  const bodyText = await readRequestCapped(req, MAX_BODY_BYTES)
  if (bodyText === null) {
    return NextResponse.json({ ok: false, error: bt(locale, '请求体超过 4MB 上限', 'Request body exceeds 4MB limit') }, { status: 413 })
  }
  let body: ProxyRequestBody
  try {
    const parsed = JSON.parse(bodyText) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ ok: false, error: bt(locale, '请求体必须是 JSON 对象', 'Request body must be a JSON object') }, { status: 400 })
    }
    body = parsed as ProxyRequestBody
  } catch {
    return NextResponse.json({ ok: false, error: bt(locale, '请求体不是合法 JSON', 'Request body is not valid JSON') }, { status: 400 })
  }

  if (body.systemPrompt !== undefined && typeof body.systemPrompt !== 'string') {
    return NextResponse.json({ ok: false, error: bt(locale, 'systemPrompt 必须是字符串', 'systemPrompt must be a string') }, { status: 400 })
  }
  if (!Array.isArray(body.messages) || !body.messages.length || !body.messages.every(isValidMessage)) {
    return NextResponse.json({ ok: false, error: bt(locale, 'messages 格式非法', 'Invalid messages array') }, { status: 400 })
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(isValidTool))) {
    return NextResponse.json({ ok: false, error: bt(locale, 'tools 格式非法', 'Invalid tools array') }, { status: 400 })
  }

  const systemPrompt = (body.systemPrompt ?? '').slice(0, 32_000)
  const messages = body.messages.slice(-40)
  const tools = (body.tools ?? []).slice(0, 20)
  const providerId = getDefaultProviderId()

  const encoder = new TextEncoder()
  const upstreamAbort = new AbortController()
  const onReqAbort = () => upstreamAbort.abort()
  if (req.signal.aborted) upstreamAbort.abort()
  else req.signal.addEventListener('abort', onReqAbort)

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (ev: ProxyStreamEvent) => {
        try { controller.enqueue(encoder.encode(`${JSON.stringify(ev)}\n`)) } catch { /* stream closed */ }
      }
      const close = () => { try { controller.close() } catch { /* already closed */ } }
      try {
        if (providerId === 'zai') {
          await streamZaiTools(systemPrompt, messages, tools, { onEvent: send, signal: upstreamAbort.signal, locale })
        } else {
          await chatToolsStream(providerId, systemPrompt, messages, tools, { onEvent: send, signal: upstreamAbort.signal })
        }
      } catch (e) {
        if (!upstreamAbort.signal.aborted && !(e instanceof Error && e.name === 'AbortError')) {
          const msg = e instanceof Error ? e.message : bt(locale, '上游模型调用失败', 'Upstream model call failed')
          send({ type: 'error', error: msg })
        }
      } finally {
        close()
        req.signal.removeEventListener('abort', onReqAbort)
      }
    },
    cancel() {
      upstreamAbort.abort()
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}

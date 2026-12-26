// Agent 命令执行器：白名单校验 → runCommand 执行 → 捕获控制台输出
// 与命令行/命令面板共用 runCommand（同一条代码路径，行为一致、可审计）。
import { runCommand } from '../commands'
import { useMolStore } from '../store'
import { useHBondStore } from '../hbond-store'
import { tt } from '@/i18n'
import type { AgentCmdRecord } from './protocol'

/**
 * 自动执行的安全命令前缀（视觉/选择/分析/导出/构象类）。
 * 覆盖 commands.ts 的全部命令及其别名——自然语言可触达应用全部功能。
 * load 亦安全（只新增结构不动既有数据）。
 */
const AUTO_PREFIXES = new Set([
  // 加载与对象
  'load', 'fetch', 'create', 'split_chains', 'splitchains', 'activate', 'use',
  // 选择与表示
  'select', 'sel', 'deselect', 'desel', 'show', 'display', 'hide', 'undisplay', 'preset', 'style', 'scene',
  // 链隔离（PyMOL isolate 语义：单链配体分析）与链显隐
  'isolate', 'chains',
  // 着色
  'color', 'colour', 'util', 'reset_colors', 'recolor', 'bg', 'background',
  // 视角（focus 为 zoom 的 ChimeraX 别名，commands.ts 已改写为 zoom——必须放行，V3-A 实测曾误判 blocked）
  'zoom', 'focus', 'fit', 'orient', 'turn', 'move', 'get_view', 'set_view', 'view', 'views', 'bookmark',
  // 视觉设置（transparency 为 ChimeraX 兼容动词，commands.ts 已实现且命令速查列出——必须放行，
  // 否则 Agent 调用 transparency <0-1> 会被误判 blocked；V2-C 实测发现）
  'set', 'spin', 'rock', 'slab', 'stereo', 'axes', 'axis', 'gizmo', 'fps',
  'outline', 'edge', 'ssao', 'ao', 'gtao', 'label', 'transparency',
  // 分析
  'hbonds', 'hbond', 'hbon', 'count_atoms', 'count', 'symmetry', 'symmates',
  'contacts', 'contact', 'clash', 'interface', 'iface',
  'xcontacts', 'xcontact', 'xiface', 'sasa', 'area', 'bsa', 'buried', 'bsa-area',
  'xbsa', 'xburied', 'xbsa-area', 'dssp', 'secstr',
  // 膜与孔道（r105 补入——此前 agent 无法触达 membrane/pore，membrane-context 技能依赖）
  'membrane', 'lipid', 'bilayer', 'pore',
  // AlphaFold PAE 结构域划分与着色
  'pae',
  // V4-B：原位点突变 3D 侧链叠加与碰撞虚线预览
  'mutate', 'mut',
  'superpose', 'match', 'align', 'mm', 'untransform', 'unpose',
  // 测量
  'measure', 'dist',
  // 构象与媒体
  'morph', 'movie', 'ensemble', 'ens', 'record', 'rec',
  // 密度图与导出
  'map', 'volume', 'vol', 'save', 'png', 'ray', 'svg',
  // v7.5–v7.7：科研复现锁、Methods 参数表、组图、精修监听与本地目录
  'lock', 'methods', 'watch', 'fig', 'catalog', 'delivery',
  // 信息
  'help', 'history', 'perf',
  // PyMOL 数据动词（r60 移植：iterate 只读遍历；alter 限 b/q/name 属性白名单；cell 同 show cell）
  'iterate', 'alter', 'cell', 'spectrum', 'enable', 'disable', 'set_name',
])

/** 破坏性/高影响命令：需用户在面板上确认后才执行 */
const CONFIRM_PREFIXES = new Set(['close', 'clear', 'reset', 'delete', 'session', 'tour', 'demo'])

/** 异步命令：执行后延迟抓取输出（fetch/计算在后台落地） */
const ASYNC_PREFIXES = new Set([
  'load', 'fetch', 'map', 'sasa', 'area', 'bsa', 'buried', 'xbsa', 'xburied',
  'ray', 'svg', 'superpose', 'match', 'align', 'mm', 'contacts', 'contact', 'clash',
  'xcontacts', 'xcontact', 'xiface', 'create', 'morph', 'movie', 'ensemble', 'ens',
  'record', 'rec', 'symmetry', 'symmates', 'pae',
])

/** r108-a 计算类命令：回执常为「计算中」——有界轮询等待结果日志落地（大结构 Web Worker 可达数秒，
 *  r107 实测 700ms 单次延迟不够，报告回填拿到的是占位文案而非实测值） */
const CALC_WAIT_PREFIXES = new Set(['sasa', 'area', 'bsa', 'buried', 'bsa-area', 'xbsa', 'xburied', 'xbsa-area', 'pae'])

export type CmdClass = 'auto' | 'confirm' | 'blocked'

/** 命令分类（白名单判定） */
export function classifyCmd(rawCmd: string): CmdClass {
  const rest = rawCmd.trim().toLowerCase()
  const cmd = rest.split(/\s+/)[0] ?? ''
  if (CONFIRM_PREFIXES.has(cmd)) {
    // 细粒度豁免：session save/export/info、tour/demo stop 等非破坏子命令
    if (/^session\s+(save|export|info)\b/.test(rest)) return 'auto'
    if (/^(tour|demo)\s+stop\b/.test(rest)) return 'auto'
    return 'confirm'
  }
  if (AUTO_PREFIXES.has(cmd)) {
    // set 的破坏面有限（渲染设置），但 session 相关键不允许经 agent 修改
    if (cmd === 'set' && /^set\s+session\b/i.test(rest)) return 'blocked'
    // watch clear / watch stop 会清空精修历史或停止目录监听，归入需确认档
    if (cmd === 'watch' && /^watch\s+(clear|stop|off)\b/i.test(rest)) return 'confirm'
    return 'auto'
  }
  return 'blocked'
}

/** 去掉续行/多语句拆分：把 LLM 可能给出的多行文本拆成单条命令数组 */
export function splitCommands(text: string[]): string[] {
  const out: string[] = []
  for (const chunk of text) {
    for (const line of String(chunk).split(/[\n;]+/)) {
      const t = line.trim()
      if (t && !t.startsWith('#') && !t.startsWith('//')) out.push(t)
    }
  }
  return out
}

const sleepAbortable = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  if (signal?.aborted) { resolve(); return }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    resolve()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
})

export interface StructuredCmdResult extends AgentCmdRecord {
  /** 未过度截断的完整控制台回执（供 ReAct 工具调用观察） */
  fullOutput: string
  /** 执行耗时（ms） */
  durationMs: number
  /** 执行后已加载结构数量 */
  structureCount: number
  /** 执行后当前选中原子数量 */
  selectionCount: number
}

/**
 * 结构化命令执行器（支持 AbortSignal 与更长回执窗口，供 Pi/ReAct 工具闭环与经典模式共用）。
 * load/fetch 会轮询等待结构真正落地（最多 ~20s）；sasa/bsa/hbonds 有界等待结果日志落地。
 */
export async function execAgentCmdStructured(
  cmd: string,
  opts: { signal?: AbortSignal; maxOutputChars?: number } = {},
): Promise<StructuredCmdResult> {
  const tStart = Date.now()
  const maxChars = opts.maxOutputChars ?? 1500
  const store = useMolStore.getState()
  const seqBefore = store.consoleLog.reduce((m, l) => Math.max(m, l.seq ?? 0), 0)
  const snapMeta = () => {
    const st = useMolStore.getState()
    return {
      durationMs: Date.now() - tStart,
      structureCount: st.structures.length,
      selectionCount: st.selection.indices.length,
    }
  }
  try {
    runCommand(cmd)
  } catch (e) {
    const msg = e instanceof Error ? e.message : tt({ zh: '执行异常', en: 'Execution error' })
    return { cmd, status: 'error', output: msg.slice(0, 300), fullOutput: msg, ...snapMeta() }
  }
  const grabRaw = () => {
    const logs = useMolStore.getState().consoleLog
    const added = logs.filter(l => (l.seq ?? 0) > seqBefore && l.type !== 'in')
    return added.map(l => l.text).join('\n').slice(0, maxChars)
  }
  const hasErr = () => useMolStore.getState().consoleLog.some(l => (l.seq ?? 0) > seqBefore && l.type === 'err')
  const head = cmd.trim().toLowerCase().split(/\s+/)[0] ?? ''

  // load/fetch：轮询等待结构数量增加（最多 ~20s）；失败或取消提前退出
  if (head === 'load' || head === 'fetch') {
    const structBefore = useMolStore.getState().structures.length
    for (let i = 0; i < 66; i++) {
      if (opts.signal?.aborted) break
      await sleepAbortable(300, opts.signal)
      if (hasErr()) break
      if (useMolStore.getState().structures.length > structBefore) {
        await sleepAbortable(200, opts.signal)
        break
      }
    }
    const raw = grabRaw() || tt({ zh: '已加载', en: 'Loaded' })
    return { cmd, status: hasErr() ? 'error' : 'ok', output: raw.slice(0, 300), fullOutput: raw, ...snapMeta() }
  }

  const first = grabRaw()
  // r108-a 计算类命令有界轮询：等待 Web Worker 结果日志落地
  if (CALC_WAIT_PREFIXES.has(head) && first && /计算中|computing/i.test(first) && !hasErr()) {
    const pending = useMolStore.getState().consoleLog.find(
      l => (l.seq ?? 0) > seqBefore && l.type !== 'in' && /计算中|computing/i.test(l.text),
    )
    if (pending) {
      for (let i = 0; i < 16; i++) {
        if (opts.signal?.aborted) break
        await sleepAbortable(300, opts.signal)
        if (hasErr()) break
        const landed = useMolStore.getState().consoleLog.some(l => (l.seq ?? 0) > (pending.seq ?? 0) && l.type === 'out')
        if (landed) {
          const raw = grabRaw()
          return { cmd, status: 'ok', output: raw.slice(0, 300), fullOutput: raw, ...snapMeta() }
        }
      }
    }
  }
  // r108-b hbonds 开启类命令：轮询 hbond-store 统计落地后追加键数
  if ((head === 'hbonds' || head === 'hbond' || head === 'hbon') && !/^(off|0)$/i.test((cmd.trim().split(/\s+/)[1] ?? '').toLowerCase())) {
    await sleepAbortable(250, opts.signal)
    const t0 = Date.now()
    let statLine = ''
    while (Date.now() - t0 < 5250) {
      if (opts.signal?.aborted || hasErr()) break
      const hb = useHBondStore.getState()
      if (hb.visible && !hb.computing) {
        statLine = tt({ zh: `氢键网络当前 ${hb.count} 条（其中涉水 ${hb.waterCount}）`, en: `H-bond network: currently ${hb.count} bonds (${hb.waterCount} water-involved)` })
        break
      }
      await sleepAbortable(250, opts.signal)
    }
    if (statLine && first) {
      const combined = `${first}\n${statLine}`.slice(0, maxChars)
      return { cmd, status: hasErr() ? 'error' : 'ok', output: combined.slice(0, 300), fullOutput: combined, ...snapMeta() }
    }
  }
  if (ASYNC_PREFIXES.has(head) && !first) {
    await sleepAbortable(700, opts.signal)
    const raw = grabRaw() || tt({ zh: '已受理（后台进行中）', en: 'Accepted (running in the background)' })
    return { cmd, status: hasErr() ? 'error' : 'ok', output: raw.slice(0, 300), fullOutput: raw, ...snapMeta() }
  }
  return { cmd, status: hasErr() ? 'error' : 'ok', output: first ? first.slice(0, 300) : undefined, fullOutput: first, ...snapMeta() }
}

/** 经典模式兼容入口（返回 300 字符截断的 AgentCmdRecord） */
export async function execAgentCmd(cmd: string): Promise<AgentCmdRecord> {
  const r = await execAgentCmdStructured(cmd, { maxOutputChars: 300 })
  return { cmd: r.cmd, status: r.status, output: r.output }
}

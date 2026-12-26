// 一键复现脚本导出器（.pml）：
// 从 Agent 单轮或整段会话的命令执行记录中提取所有成功执行的 MolVision/PyMOL 命令，
// 过滤只读探查工具卡片、拆开批量命令并生成带注释的可复现脚本。
import type { AgentChatMessage, AgentCmdRecord } from './protocol'

/** 只读探查/生信/截图等非 MolVision 命令行工具的展示前缀（导出 .pml 时排除） */
const NON_CMD_TOOL_RE = /^(inspect_structure|get_ligand_contacts|query_selection_stats|analyze_interface|analyze_pae_domains|check_geometry|inspect_pore|inspect_density_map|fetch_pdb_metadata|fetch_uniprot_features|fetch_alphafold_info|fetch_emdb_info|generate_ligand_2d_plot|inspect_pockets|compare_structures|simulate_mutation|compose_figure|scan_alanine_hotspots|scan_site_saturation|load_skill_guide|capture_viewport|run_mol_commands?)\s*\(/i

/** 从单条命令卡片提取实际成功执行过的 MolVision 命令列表 */
export function extractCommandsFromRecord(rec: AgentCmdRecord): string[] {
  // 1. 优先使用结构化 executedCommands（无损还原 run_mol_commands 中成功执行的子命令）。
  //    V2-C 实测：批量命令中途某条失败（如未知颜色）时整条记录 status='error'，但 executedCommands
  //    只含 status==='ok' 的子命令——若先按 status!=='ok' 整条丢弃，.pml 会缺 superpose/高亮等关键步骤。
  if (Array.isArray(rec.executedCommands) && rec.executedCommands.length > 0) {
    return rec.executedCommands.map(c => c.trim()).filter(Boolean)
  }
  const raw = rec.cmd.trim()
  if (!raw || NON_CMD_TOOL_RE.test(raw)) return []

  // 2. 兼容历史持久化会话中被截断的批量展示（如 "preset publication ; bg #101215 … (+2)"）：
  //    只取回执中带 ✓ 的成功命令（error/blocked 记录也能安全还原成功的那部分）
  if (raw.includes('… (+') && rec.output) {
    const parsed: string[] = []
    for (const line of rec.output.split('\n')) {
      const m = line.match(/^✓\s+(.+?)(?:\s+→\s+.*)?$/)
      if (m && m[1].trim()) parsed.push(m[1].trim())
    }
    if (parsed.length > 0) return parsed
  }

  if (rec.status !== 'ok') return []

  // 3. 普通单条或 "cmd1 ; cmd2" 批量展示
  return raw
    .split(/\s*;\s*/)
    .map(c => c.trim())
    .filter(c => c.length > 0 && !c.startsWith('…'))
}

export interface ReproducibleTurnBlock {
  time: string
  goal: string
  commands: string[]
}

/** 按轮次提取消息列表中的所有可执行命令 */
export function extractSessionCommandBlocks(messages: AgentChatMessage[]): ReproducibleTurnBlock[] {
  const blocks: ReproducibleTurnBlock[] = []
  let lastUserText = ''
  for (const m of messages) {
    if (m.role === 'user') {
      lastUserText = m.content.trim().replace(/\s+/g, ' ')
      continue
    }
    if (!m.commands?.length) continue
    const cmds = m.commands.flatMap(extractCommandsFromRecord)
    if (cmds.length > 0) {
      blocks.push({
        time: m.time,
        goal: lastUserText.slice(0, 120),
        commands: cmds,
      })
    }
  }
  return blocks
}

/** 从单条消息提取所有成功执行的命令 */
export function extractMessageCommands(msg: AgentChatMessage): string[] {
  if (!msg.commands?.length) return []
  return msg.commands.flatMap(extractCommandsFromRecord)
}

/** 生成带注释与元数据的可复现 .pml 脚本 */
export function buildReproduciblePmlScript(
  messages: AgentChatMessage[],
  opts: { sessionTitle?: string; structures?: string[] } = {},
): { script: string; commandCount: number; commands: string[] } {
  const blocks = extractSessionCommandBlocks(messages)
  const allCommands = blocks.flatMap(b => b.commands)
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`

  const lines: string[] = [
    '# MolVision Reproducible Workflow Script (.pml)',
    `# Generated: ${stamp}`,
  ]
  if (opts.sessionTitle?.trim()) lines.push(`# Session: ${opts.sessionTitle.trim()}`)
  if (opts.structures?.length) lines.push(`# Active structures: ${opts.structures.join(', ')}`)
  lines.push(`# Total commands: ${allCommands.length}`)
  lines.push('# Usage: Paste into MolVision console or open in PyMOL-compatible workflow')
  lines.push('')

  blocks.forEach((b, idx) => {
    const goalPart = b.goal ? ` — ${b.goal}` : ''
    lines.push(`# --- Step Group ${idx + 1} (${b.time})${goalPart} ---`)
    for (const c of b.commands) lines.push(c)
    lines.push('')
  })

  return {
    script: lines.join('\n').trimEnd() + '\n',
    commandCount: allCommands.length,
    commands: allCommands,
  }
}

/** 浏览器端触发纯文本文件下载 */
export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  if (typeof window === 'undefined') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 轻量 Markdown → HTML（用于离线实验报告渲染：粗体/行内代码/列表/换行） */
function renderSimpleMarkdownHtml(md: string): string {
  const escaped = escapeHtml(md)
  const lines = escaped.split('\n')
  const out: string[] = []
  let inList = false
  for (const rawLine of lines) {
    const line = rawLine
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
    if (/^\s*[-*•]\s+/.test(line)) {
      if (!inList) { out.push('<ul>'); inList = true }
      out.push(`<li>${line.replace(/^\s*[-*•]\s+/, '')}</li>`)
    } else {
      if (inList) { out.push('</ul>'); inList = false }
      if (/^#{1,3}\s+/.test(line)) {
        out.push(`<h4>${line.replace(/^#{1,3}\s+/, '')}</h4>`)
      } else if (line.trim()) {
        out.push(`<p>${line}</p>`)
      }
    }
  }
  if (inList) out.push('</ul>')
  return out.join('\n')
}

/** V2-C：生成离线自包含、可打印的 HTML 实验分析报告（含 3D 视口快照、2D 矢量图、对话结论与 .pml 复现附录） */
export function buildSessionHtmlReport(
  messages: AgentChatMessage[],
  opts: { sessionTitle?: string; structures?: string[]; viewportImage?: string | null } = {},
): string {
  const { script, commandCount } = buildReproduciblePmlScript(messages, {
    sessionTitle: opts.sessionTitle,
    structures: opts.structures,
  })
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const title = opts.sessionTitle?.trim() || 'MolVision 结构分析实验报告'
  const structs = opts.structures?.length ? opts.structures.join(', ') : '—'

  let totalTokens = 0
  let totalTurns = 0
  const svgFigures: Array<{ time: string; src: string }> = []
  for (const m of messages) {
    if (m.metrics?.totalTokens) totalTokens += m.metrics.totalTokens
    if (m.metrics?.turns) totalTurns += m.metrics.turns
    const svgSrc = (m as AgentChatMessage & { plotSvg?: string }).plotSvg
      ?? (m.image?.startsWith('data:image/svg+xml') ? m.image : undefined)
    if (svgSrc) svgFigures.push({ time: m.time, src: svgSrc })
  }

  const turnCards = messages.map(m => {
    const isUser = m.role === 'user'
    const cmds = isUser ? [] : extractMessageCommands(m)
    const metaBits = m.metrics
      ? `${m.metrics.turns} 轮 · ${(m.metrics.durationMs / 1000).toFixed(1)}s${m.metrics.totalTokens ? ` · ${(m.metrics.totalTokens / 1000).toFixed(1)}k tok` : ''}`
      : ''
    return `
      <article class="card ${isUser ? 'card-user' : 'card-ai'}">
        <div class="card-head">
          <span class="badge ${isUser ? 'badge-user' : 'badge-ai'}">${isUser ? '用户指令' : 'MolVision Agent'}</span>
          <span class="meta">${escapeHtml(m.time)}${metaBits ? ` · ${escapeHtml(metaBits)}` : ''}</span>
        </div>
        <div class="card-body">${renderSimpleMarkdownHtml(m.content)}</div>
        ${cmds.length ? `<details class="cmd-box"><summary>已执行命令（${cmds.length} 条）</summary><pre>${escapeHtml(cmds.join('\n'))}</pre></details>` : ''}
      </article>`
  }).join('\n')

  const isSafeFigureSrc = (s?: string | null): s is string =>
    typeof s === 'string' && (
      /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(s)
      || /^data:image\/svg\+xml;(?:charset=utf-8,|base64,)[A-Za-z0-9%._~+/=-]+$/i.test(s)
    )
  const safeViewportImg = isSafeFigureSrc(opts.viewportImage) ? opts.viewportImage : undefined
  const safeSvgFigures = svgFigures.filter(f => isSafeFigureSrc(f.src))

  const figureSection = (safeViewportImg || safeSvgFigures.length > 0) ? `
    <section class="section">
      <h2>可视化图集</h2>
      <div class="fig-grid">
        ${safeViewportImg ? `<figure class="fig"><img src="${escapeHtml(safeViewportImg)}" alt="3D Viewport Snapshot"/><figcaption>当前 3D 视口快照（导出时刻）</figcaption></figure>` : ''}
        ${safeSvgFigures.map((f, i) => `<figure class="fig"><img src="${escapeHtml(f.src)}" alt="2D Ligand Interaction Plot ${i + 1}"/><figcaption>2D 配体-蛋白互作示意图 #${i + 1}（${escapeHtml(f.time)}）</figcaption></figure>`).join('\n')}
      </div>
    </section>` : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)} — MolVision Report</title>
<style>
  :root { color-scheme: light; --bg:#f8fafc; --card:#ffffff; --fg:#0f172a; --muted:#64748b; --border:#e2e8f0; --accent:#0f766e; }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px 20px 56px; background:var(--bg); color:var(--fg); font:14px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; }
  .wrap { max-width:960px; margin:0 auto; }
  header { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:22px 24px; margin-bottom:20px; }
  h1 { margin:0 0 8px; font-size:20px; letter-spacing:-0.01em; }
  .kpis { display:flex; flex-wrap:wrap; gap:10px; margin-top:12px; }
  .kpi { background:#f1f5f9; border-radius:8px; padding:6px 12px; font-size:12px; color:#334155; }
  .kpi b { color:var(--fg); }
  .section { margin-top:22px; }
  h2 { font-size:15px; margin:0 0 12px; color:#1e293b; border-left:3px solid var(--accent); padding-left:10px; }
  .fig-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:14px; }
  .fig { margin:0; background:var(--card); border:1px solid var(--border); border-radius:12px; padding:12px; text-align:center; }
  .fig img { max-width:100%; height:auto; border-radius:8px; border:1px solid #f1f5f9; }
  .fig figcaption { margin-top:8px; font-size:12px; color:var(--muted); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:14px 16px; margin-bottom:12px; }
  .card-user { border-left:3px solid #2563eb; background:#f8fbff; }
  .card-ai { border-left:3px solid var(--accent); }
  .card-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:8px; font-size:12px; }
  .badge { font-weight:600; padding:2px 8px; border-radius:999px; font-size:11px; }
  .badge-user { background:#dbeafe; color:#1d4ed8; }
  .badge-ai { background:#ccfbf1; color:#0f766e; }
  .meta { color:var(--muted); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; }
  .card-body p { margin:6px 0; }
  .card-body h4 { margin:10px 0 4px; font-size:13.5px; }
  .card-body ul { margin:6px 0; padding-left:20px; }
  code { background:#f1f5f9; padding:1px 5px; border-radius:4px; font-size:12px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  .cmd-box { margin-top:10px; border-top:1px dashed var(--border); padding-top:8px; font-size:12px; color:var(--muted); }
  .cmd-box summary { cursor:pointer; font-weight:500; }
  pre { background:#0f172a; color:#e2e8f0; padding:12px 14px; border-radius:8px; overflow-x:auto; font-size:12px; line-height:1.5; margin:8px 0 0; }
  .copy-btn { float:right; background:var(--accent); color:#fff; border:none; border-radius:6px; padding:4px 10px; font-size:11.5px; cursor:pointer; }
  @media print { body { background:#fff; padding:0; } .copy-btn { display:none; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div style="font-size:12px;color:var(--muted);">生成时间：${escapeHtml(stamp)} · MolVision 3D 分子可视化与结构分析工作台</div>
    <div class="kpis">
      <div class="kpi">活动结构：<b>${escapeHtml(structs)}</b></div>
      <div class="kpi">对话消息：<b>${messages.length}</b></div>
      <div class="kpi">可执行命令：<b>${commandCount}</b></div>
      ${totalTurns ? `<div class="kpi">Agent 轮次：<b>${totalTurns}</b></div>` : ''}
      ${totalTokens ? `<div class="kpi">累计 Token：<b>${(totalTokens / 1000).toFixed(1)}k</b></div>` : ''}
    </div>
  </header>
  ${figureSection}
  <section class="section">
    <h2>分析过程与结论</h2>
    ${turnCards}
  </section>
  ${commandCount > 0 ? `
  <section class="section">
    <h2>可复现脚本附录（.pml）<button class="copy-btn" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('pml-src').textContent).then(()=>{this.textContent='已复制'})">复制 .pml</button></h2>
    <pre id="pml-src">${escapeHtml(script)}</pre>
  </section>` : ''}
</div>
</body>
</html>`
}

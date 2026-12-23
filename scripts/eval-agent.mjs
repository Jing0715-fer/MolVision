#!/usr/bin/env node
/**
 * MolVision Agent 黄金回归检查脚本（零外部依赖）：
 * - 默认离线模式：静态校验核心契约（工具注册、链限定规则、批量工具引导、视觉模型识别、429 重试、生信代理校验）
 * - 实时模式（--live --url=http://localhost:3210）：实测 /api/agent/bio (RCSB 4HHB + UniProt P69905)
 *   与 /api/agent/proxy 流式 Tool-Calling NDJSON 协议。
 *
 * 用法：
 *   node scripts/eval-agent.mjs
 *   node scripts/eval-agent.mjs --live --url=http://localhost:3210
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const live = args.includes('--live')
const urlArg = args.find(a => a.startsWith('--url='))
const baseUrl = (urlArg ? urlArg.slice(6) : 'http://localhost:3000').replace(/\/+$/, '')

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function readRel(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf-8')
}

/** 生成 64×64 真彩色 PNG data URL（自造，不依赖外部资源）——
 *  1×1 极小图会被部分网关以 422 拒绝（不算模型能力问题），故用真实尺寸图片做视觉轮验证。 */
function makePngDataUrl(size = 64, rgb = [32, 48, 64]) {
  const crcTable = (() => {
    const t = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      t[n] = c
    }
    return t
  })()
  const crc32 = (buf) => {
    let c = -1
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolor
  const raw = Buffer.alloc(size * (1 + size * 3))
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 3)
    raw[rowStart] = 0 // filter: none
    for (let x = 0; x < size; x++) {
      const p = rowStart + 1 + x * 3
      raw[p] = (rgb[0] + x) % 256
      raw[p + 1] = (rgb[1] + y) % 256
      raw[p + 2] = rgb[2]
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

console.log('\n[1/2] 离线契约回归检查')
const molTools = readRel('src/lib/molecular/agent/mol-tools.ts')
const expectedTools = [
  'inspect_structure',
  'get_ligand_contacts',
  'query_selection_stats',
  'analyze_interface',
  'check_geometry',
  'inspect_pore',
  'inspect_density_map',
  'fetch_pdb_metadata',
  'fetch_uniprot_features',
  'fetch_alphafold_info',
  'fetch_emdb_info',
  'generate_ligand_2d_plot',
  'inspect_pockets',
  'compare_structures',
  'simulate_mutation',
  'compose_figure',
  'scan_alanine_hotspots',
  'load_skill_guide',
  'run_mol_command',
  'run_mol_commands',
  'capture_viewport',
]
for (const tool of expectedTools) {
  check(`工具已注册: ${tool}`, molTools.includes(`name: '${tool}'`))
}

const prompts = readRel('src/lib/molecular/agent/prompts.ts')
check('ReAct 提示词包含链限定 contacts/hbonds 规则', prompts.includes('(resn XXX and chain A) | (chain A and polymer)'))
check('ReAct 提示词引导批量命令 run_mol_commands', prompts.includes('run_mol_commands'))
check('ReAct 提示词引导生信查询 fetch_pdb_metadata / fetch_uniprot_features', prompts.includes('fetch_pdb_metadata') && prompts.includes('fetch_uniprot_features'))
check('ReAct 提示词引导 V2-A 工具（AlphaFold / EMDB / 2D / 口袋）', prompts.includes('fetch_alphafold_info') && prompts.includes('generate_ligand_2d_plot') && prompts.includes('inspect_pockets'))

const providers = readRel('src/lib/molecular/agent/providers.ts')
check('providers.ts 支持 MOLVISION_DATA_DIR 环境变量', providers.includes('MOLVISION_DATA_DIR'))
check('providers.ts 支持 visionModel 双模型路由', providers.includes('visionModel'))
check('providers.ts 包含 429/5xx 退避重试', providers.includes('TOOL_STREAM_MAX_RETRIES'))
check('providers.ts 转发 reasoning_content / thinking_delta', providers.includes('thinking_delta') && providers.includes('reasoning_content'))

const runtime = readRel('src/lib/molecular/agent/pi-runtime.ts')
check('pi-runtime.ts 支持跨重挂 activeRuntime 与 resolveConfirm', runtime.includes('getActiveMolRuntime') && runtime.includes('resolveConfirm'))
check('pi-runtime.ts 空响应显式报错（不出现空气泡）', runtime.includes('gotAnyEvent'))

const session = readRel('src/lib/molecular/session.ts')
check('session.ts 撤销走替换语义 restoreSceneSnapshot', session.includes('restoreSceneSnapshot'))
check('session.ts 支持撤销回空白场景', session.includes('emptySnapshot'))

const protocol = readRel('src/lib/molecular/agent/protocol.ts')
const chatStoreSrc = readRel('src/lib/molecular/agent/chat-store.ts')
const panelSrc = readRel('src/components/studio/AgentPanel.tsx')
check('2D 互作 SVG 使用独立字段 plotSvg（不被视口截图覆盖）', protocol.includes('plotSvg'))
check('chat-store 持久化 plotSvg（刷新后 SVG 仍在）', chatStoreSrc.includes('keepPersistableImage(plotSvg)'))
check('AgentPanel 将 SVG 缩略图分流到 plotSvg', panelSrc.includes('plotSvg: ev.result.thumbnail'))
check('V3-B 复合图 dataURL 可跨刷新持久化（>48KB 上限提升 + 配额回退）',
  chatStoreSrc.includes('PLOT_SVG_MAX_CHARS = 300_000') && chatStoreSrc.includes('PLOT_SVG_FALLBACK_CHARS'))
check('V3-B 复合图下载按钮区分四面板文件名/文案',
  panelSrc.includes('molvision-figure.svg') && panelSrc.includes('Publication%20Composite'))

const runnerSrc = readRel('src/lib/molecular/agent/runner.ts')
check('Agent 命令白名单包含 transparency（与命令速查一致）', runnerSrc.includes("'transparency'"))
check('Agent 命令白名单包含 focus（zoom 别名，与 commands.ts 一致）', runnerSrc.includes("'focus'"))
check('ReAct 提示词引导导出 HTML 报告按钮与命名选择限制', prompts.includes('导出实验分析报告 (.html)') && prompts.includes('不能直接作为后续'))
check('AgentPanel 达轮次上限时保留可见未收尾提示', panelSrc.includes('limitNote') && panelSrc.includes('res.limitReached'))
check('AgentPanel 复合任务轮次预算 32', panelSrc.includes('maxTurns: 32'))

const bio = readRel('src/app/api/agent/bio/route.ts')
check('生信代理对网络级瞬时失败重试', bio.includes('attempt < 2'))
check('生信代理携带 User-Agent 头避免上游 403', bio.includes('MolVision/1.0'))
check('生信代理支持 AlphaFold 与 EMDB 查询', bio.includes("source === 'alphafold'") && bio.includes("source === 'emdb'"))

const pdbRoute = readRel('src/app/api/pdb/[id]/route.ts')
check('PDB 结构代理支持 AlphaFold AF-<UNIPROT> 拉取', pdbRoute.includes('alphafold.ebi.ac.uk'))

const commandsTs = readRel('src/lib/molecular/commands.ts')
check('color bfactor, rainbow 自动转译为 spectrum b', commandsTs.includes('spectrum b,'))
check('capture_viewport 具备单轮次数提示防长循环', molTools.includes('resetViewportCaptureCounter') && molTools.includes('captureCountThisRun'))

const colorsTs = readRel('src/lib/molecular/colors.ts')
check('PyMOL 命名色与 gray00-99 灰度色阶解析', colorsTs.includes('tv_orange') && colorsTs.includes('gr[ae]y'))

const inspectTs = readRel('src/lib/molecular/agent/inspect.ts')
check('compareStructures 低偏移结构自动回退相对 Top-5 热点', inspectTs.includes('relative (top 5)'))

const mutationTs = readRel('src/lib/molecular/mutation.ts')
check('V3-A 点突变引擎支持 χ1 旋转异构体扫描与位阻/互作评估', mutationTs.includes('simulatePointMutation') && mutationTs.includes('clashCount') && mutationTs.includes('lostInteractions'))

const figComposerTs = readRel('src/lib/molecular/figure-composer.ts')
check('V3-B 出版级 4 面板复合矢量图合成器（3D+2D/口袋+拉氏图+摘要）', figComposerTs.includes('buildCompositeFigureSvg') && figComposerTs.includes('Panel C'))
check('V3-B Panel D 脚注支持按词双行折行与省略号', figComposerTs.includes('function wrapFootnote'))
check('V3 提示词引导点突变模拟与多面板复合图', prompts.includes('simulate_mutation') && prompts.includes('compose_figure'))
check('V3 提示词约束空互作不臆测与标签 label on / hide labels 用法', prompts.includes('不要臆测存在相互作用') && prompts.includes('hide labels'))

const alaScanTs = readRel('src/lib/molecular/alanine-scan.ts')
const engineTs = readRel('src/lib/molecular/engine.ts')
const runnerTs = readRel('src/lib/molecular/agent/runner.ts')
const agentPanelTs = readRel('src/components/studio/AgentPanel.tsx')
check('V4-A 批量丙氨酸扫描引擎与热点热图 SVG', alaScanTs.includes('runAlanineScan') && alaScanTs.includes('MolVision Alanine Scan'))
check('V4-A AgentPanel 识别丙氨酸扫描 SVG 专属下载文件名', agentPanelTs.includes('MolVision%20Alanine%20Scan') && agentPanelTs.includes('molvision-alanine-scan.svg'))
check('V4-B 突变体 3D 侧链叠加层与碰撞虚线渲染', engineTs.includes('setMutantOverlay') && mutationTs.includes('computeMutantOverlayGeometry'))
check('V4-B mutate 命令已注册并加入 Agent 自动执行白名单', commandsTs.includes("cmd === 'mutate'") && runnerTs.includes("'mutate'"))
check('V4 提示词引导批量丙氨酸扫描与 mutate 3D 叠层预览', prompts.includes('scan_alanine_hotspots') && prompts.includes('mutate <A:H58W>'))

const molCommandsTs = readRel('src/lib/molecular/commands.ts')
{
  const hideIdx = molCommandsTs.indexOf("if (cmd === 'hide' || cmd === 'undisplay')")
  const labIdx = molCommandsTs.indexOf("arg === 'labels' || arg === 'label'")
  const wipeIdx = molCommandsTs.indexOf('// hide 全部')
  check('hide labels 清除标签而非清空全部表示法', hideIdx >= 0 && labIdx > hideIdx && wipeIdx > labIdx)
}
check('label 仅接受 on/off，不再静默误标当前选择', molCommandsTs.includes('label 仅支持 label on | label off'))
check('set 命令容忍 PyMOL 逗号语法（set key, value）', molCommandsTs.includes("replace(/,+$/, '')"))
check('hide 未知表示法只报错不误清空全部表示法', molCommandsTs.includes('未知表示法 "${headWords[0]}"，场景未改动') && molCommandsTs.includes("arg === 'all' || arg === 'everything'"))
check('V4-C hide <rep> <局部选择> 支持表示法级 excludeSelections 局部隐藏与恢复', molCommandsTs.includes('excludeSelections') && engineTs.includes('rep.excludeSelections'))
check('V4-C zoom in|out 支持可选倍率参数（如 zoom out 0.75 / zoom in 1.5）', molCommandsTs.includes('/^(in|out)(?:[\\s,]+([\\d.]+))?$/'))
const surfacePotTs = readRel('src/lib/molecular/surface-potential.ts')
const colorsTs = readRel('src/lib/molecular/colors.ts')
const colorLegendTsx = readRel('src/components/studio/ColorLegend.tsx')
check('V5-A 静电势 (ESP) 与分子亲脂势 (MLP) 空间哈希场计算引擎', surfacePotTs.includes('computeSurfacePotentialField') && surfacePotTs.includes('assignAtomPartialCharge') && surfacePotTs.includes('assignAtomLipophilicity'))
check('V5-A colors.ts / ColorLegend.tsx / commands.ts 接入 esp 与 mlp 着色及自动图例卡', colorsTs.includes('ESP_STOPS') && colorsTs.includes('MLP_STOPS') && colorLegendTsx.includes('ESP_STOPS') && molCommandsTs.includes("coulombic: 'esp'") && molCommandsTs.includes("lipophilicity: 'mlp'"))
const satScanTs = readRel('src/lib/molecular/saturation-scan.ts')
check('V5-B 单点 19-AA 饱和突变扫描引擎与矢量柱状图 SVG', satScanTs.includes('runSiteSaturationScan') && satScanTs.includes('MolVision Saturation Scan'))
check('V5-B scan_site_saturation 工具已注册且 AgentPanel 识别专属下载文件名', molTools.includes("name: 'scan_site_saturation'") && agentPanelTs.includes('MolVision%20Saturation%20Scan') && agentPanelTs.includes('molvision-saturation-scan.svg'))
check('V5-B 支持多点组合突变 3D 叠层与 mutate save 导出标准 PDB', mutationTs.includes('buildMutantPdbText') && engineTs.includes('getMutantOverlays') && molCommandsTs.includes("first === 'save' || first === 'export'"))
check('V5 提示词引导 esp/mlp 表面着色、19-AA 饱和扫描与多点 mutate/save', prompts.includes('color esp') && prompts.includes('scan_site_saturation') && prompts.includes('mutate save'))
const layoutTsx = readRel('src/app/layout.tsx')
check('V4-C 构建期零 Google Fonts 外部请求（离线构建稳态）', !layoutTsx.includes('next/font/google'))
const edgeShaderTs = readRel('src/lib/molecular/edge-shader.ts')
check('渲染画质：EdgeShader 集成 FXAA 抗锯齿与 Scharr 各向同性轮廓核', edgeShaderTs.includes('fxaaDisplay') && edgeShaderTs.includes('10.0 * b21'))
const pdbRouteTs = readRel('src/app/api/pdb/[id]/route.ts')
const sfRouteTs = readRel('src/app/api/sf/[id]/route.ts')
const loaderTs = readRel('src/lib/molecular/loader.ts')
const mapLoadTs = readRel('src/lib/molecular/map-load.ts')
const shareLinkTs = readRel('src/lib/molecular/share-link.ts')
check('网络容错：/api/pdb 与 /api/sf 具备热缓存与镜像/重试兜底', pdbRouteTs.includes('fetchFromMirrors') && sfRouteTs.includes('sfHotCache'))
check('网络容错：loader / map-load / share-link 均支持 502 浏览器直连 CORS 回退', loaderTs.includes('fetchStructureTextWithFallback') && mapLoadTs.includes("mode: 'cors'") && shareLinkTs.includes('fetchStructureTextWithFallback'))
const nextConfigTs = readRel('next.config.ts')
check('网络容错：CSP connect-src 放行浏览器直连镜像域（files.rcsb.org / www.ebi.ac.uk / alphafold.ebi.ac.uk）',
  nextConfigTs.includes('connect-src') && nextConfigTs.includes('https://files.rcsb.org') && nextConfigTs.includes('https://www.ebi.ac.uk') && nextConfigTs.includes('https://alphafold.ebi.ac.uk'))
check('capture_viewport 超过 2 次自检不再返回新截图（防文本模型空转）', molTools.includes('Visual self-check limit reached (2/2 captures this run)'))

const workflowExport = readRel('src/lib/molecular/agent/workflow-export.ts')
check('V2-B 支持一键导出可复现 .pml 脚本', workflowExport.includes('buildReproduciblePmlScript') && workflowExport.includes('executedCommands'))
check('V2-C 支持一键导出离线 HTML 实验报告', workflowExport.includes('buildSessionHtmlReport'))
{
  const fnStart = workflowExport.indexOf('export function extractCommandsFromRecord')
  const fnEnd = workflowExport.indexOf('export interface ReproducibleTurnBlock')
  const fnBody = fnStart >= 0 && fnEnd > fnStart ? workflowExport.slice(fnStart, fnEnd) : ''
  check('V2-C .pml 导出保留部分成功批次（error 记录的 executedCommands 不被整条丢弃）',
    fnBody.indexOf('executedCommands') >= 0 && fnBody.indexOf('executedCommands') < fnBody.indexOf("rec.status !== 'ok'"))
}
{
  const reLine = (workflowExport.match(/const NON_CMD_TOOL_RE = \/.*\/i/) || [''])[0]
  const toolNames = (readRel('src/lib/molecular/agent/mol-tools.ts').match(/name: '([a-z_]+)'/g) || []).map(m => m.replace(/name: '/, '').replace(/'$/, ''))
  const missing = toolNames.filter(t => !reLine.includes(t))
  check('V2-C .pml 导出排除全部只读工具卡片（含 compare_structures）', missing.length === 0, missing.join(','))
}

const customSkills = readRel('src/lib/molecular/agent/custom-skills.ts')
check('V2-B 支持自定义技能持久化与 JSON 导入导出', customSkills.includes('useCustomSkillsStore') && customSkills.includes('getAllAgentSkills'))

const chatStore = readRel('src/lib/molecular/agent/chat-store.ts')
check('V2-B 多会话持久化保留轻量 2D SVG 互作图', chatStore.includes('keepPersistableImage'))

const patchScript = readRel('scripts/patch-standalone.js')
check('patch-standalone.js 同步 .molvision 目录', patchScript.includes("'.molvision'"))

// 论文模板审查与缩略图一致性回归检查
const figTpl = readRel('src/lib/molecular/figure-templates.ts')
const tplSpecs = readRel('scripts/template-specs.sh')
const genThumbs = readRel('scripts/gen-template-thumbs.sh')
const tightenThumbs = readRel('scripts/tighten-thumbs.py')
const tplIds = [...figTpl.matchAll(/^\s*id:\s*'([a-z-]+)'/gm)].map(m => m[1])
const specIds = [...tplSpecs.matchAll(/^\s*([a-z-]+):\d+:/gm)].map(m => m[1])
const pngExistsAll = tplIds.length > 0 && tplIds.every(id => fs.existsSync(path.join(root, 'public', 'templates', `${id}.png`)))
check('56 个论文模板 ID、SPECS 与缩略图 PNG 一一对齐',
  tplIds.length === 56 && specIds.length === 56 && tplIds.every((id, i) => specIds[i] === id) && pngExistsAll,
  `tpl=${tplIds.length} specs=${specIds.length} pngAll=${pngExistsAll}`)
check('模板规则⑧ hotspotMismatch 仅限定含 alter 的热点模板',
  figTpl.includes('const tplIsHotspot = tpl.commands.some') && figTpl.includes('const hotspotMismatch = tplIsHotspot &&'))
check('模板适配覆盖 interface 链色重映射与 K/CRO/RET/nucleic 降级',
  figTpl.includes('tplIsInterface') && figTpl.includes('tplPotassium') && figTpl.includes('tplCro') && figTpl.includes('tplRet') && figTpl.includes('spectrum\\b.*\\bnucleic'))
check('demoThenApply 对二次 load 命令去重防双份结构',
  figTpl.includes('const dedupedCommands = tpl.commands.filter'))
check('electrostatic-surface 升级为真库仑 ESP 且 publication-ready 无静默下载',
  figTpl.includes("commands: ['preset surface', 'hide ballstick', 'color esp'") && !figTpl.includes("'ray 1920'"))
check('缩略图生成与裁切脚本无硬编码 /home/z/my-project 路径',
  !genThumbs.includes('/home/z/my-project') && !tightenThumbs.includes('/home/z/my-project'))

if (live) {
  console.log(`\n[2/2] 实时接口回归检查 (${baseUrl})`)
  try {
    const pdbRes = await fetch(`${baseUrl}/api/agent/bio?source=pdb&id=4HHB`)
    const pdb = await pdbRes.json()
    check('RCSB PDB 4HHB 元数据返回 200', pdbRes.ok && pdb.pdbId === '4HHB', JSON.stringify(pdb).slice(0, 120))
    check('4HHB 包含 HEM 配体与 UniProt 映射', Array.isArray(pdb.ligands) && pdb.ligands.some(l => l.id === 'HEM'))
  } catch (e) {
    check('RCSB PDB 4HHB 连通性', false, String(e))
  }

  try {
    const upRes = await fetch(`${baseUrl}/api/agent/bio?source=uniprot&id=P69905`)
    const up = await upRes.json()
    check('UniProt P69905 返回 200 且含功能位点', upRes.ok && up.accession === 'P69905' && Array.isArray(up.features) && up.features.length > 0)
  } catch (e) {
    check('UniProt P69905 连通性', false, String(e))
  }

  try {
    const badRes = await fetch(`${baseUrl}/api/agent/bio?source=pdb&id=../../etc/passwd`)
    check('Bio 代理拒绝非法 PDB ID (HTTP 400)', badRes.status === 400, `status=${badRes.status}`)
  } catch (e) {
    check('Bio 代理安全校验', false, String(e))
  }

  try {
    const proxyRes = await fetch(`${baseUrl}/api/agent/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemPrompt: 'You are a concise test assistant. Reply with one short word.',
        messages: [{ role: 'user', content: 'Say OK.' }],
        tools: [],
      }),
    })
    const body = await proxyRes.text()
    const events = body.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const doneEv = events.find(e => e.type === 'done')
    check('/api/agent/proxy 流式 NDJSON 正常完成', proxyRes.ok && Boolean(doneEv), `status=${proxyRes.status} events=${events.length}`)
    check('/api/agent/proxy done 事件回传模型与 usage', Boolean(doneEv?.model) && Boolean(doneEv?.usage),
      `model=${doneEv?.model ?? '-'} usage=${JSON.stringify(doneEv?.usage ?? null)}`)

    // 视觉/文本双模型路由：带图轮次应路由到 visionModel（若已配置）
    const provRes = await fetch(`${baseUrl}/api/agent/providers`)
    const provs = await provRes.json()
    const custom = (provs.providers || []).find(p => p.id === 'custom')
    if (custom?.visionModel) {
      const px = makePngDataUrl(64)
      const imgRes = await fetch(`${baseUrl}/api/agent/proxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemPrompt: 'Reply with one short phrase.',
          messages: [
            { role: 'user', content: 'Describe this viewport.' },
            { role: 'tool', toolCallId: 'call_1', toolName: 'capture_viewport', content: 'Captured (30 A)', image: px },
          ],
          tools: [],
        }),
      })
      const imgBody = await imgRes.text()
      const imgEvents = imgBody.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      const imgDone = imgEvents.find(e => e.type === 'done')
      const imgErr = imgEvents.find(e => e.type === 'error')
      check('带图轮次路由到 visionModel', imgDone?.model === custom.visionModel,
        `model=${imgDone?.model ?? '-'} expect=${custom.visionModel}${imgErr ? ` error=${imgErr.error}` : ''}`)
    } else {
      console.log('  · 未配置 visionModel（跳过双模型路由检查）')
    }
  } catch (e) {
    check('/api/agent/proxy 连通性', false, String(e))
  }
} else {
  console.log('\n[2/2] 跳过实时检查（加 --live --url=http://localhost:3210 可运行在线端到端验证）')
}

console.log(`\n结果：${passed} 通过，${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

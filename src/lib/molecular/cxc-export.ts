// ChimeraX (.cxc) 可复现脚本导出器（零外部依赖）：
// 1. 支持将当前 MolVision 实时场景状态（已加载 PDB/AlphaFold/EMDB 结构、表示法、配色、背景、灯光/轮廓、Cryo-EM 密度图与等值面/色带/局部分辨率）导出为标准 ChimeraX .cxc 脚本；
// 2. 支持将 Agent 会话中成功执行的 MolVision/PyMOL 命令序列翻译为等价 ChimeraX .cxc 命令块。
import { useMolStore } from './store'
import { useMapStore } from './map-store'
import { useLocResStore } from './locres'
import { extractSessionCommandBlocks } from './agent/workflow-export'
import type { AgentChatMessage } from './agent/protocol'

/** 将单条 MolVision / PyMOL 命令翻译为等价的 ChimeraX 命令（无法精确等价时保留带注释的提示） */
export function translateCommandToCxc(rawCmd: string): string {
  const cmd = rawCmd.trim()
  if (!cmd) return ''
  const parts = cmd.split(/\s+/)
  const head = parts[0].toLowerCase()
  const rest = parts.slice(1).join(' ').trim()

  if (head === 'load' || head === 'fetch') {
    const id = parts[1] ?? ''
    if (!id) return `# ${cmd}`
    if (/^emd[-_]?(\d+)$/i.test(id)) {
      const num = id.replace(/^emd[-_]?/i, '')
      return `open ${num} from emdb`
    }
    if (/^af-/i.test(id)) {
      const acc = id.replace(/^af-/i, '').replace(/-F\d+.*$/i, '')
      return `alphafold fetch ${acc}`
    }
    return `open ${id}`
  }

  if (head === 'bg' || head === 'background') {
    return `set bgColor ${rest || 'white'}`
  }

  if (head === 'show' || head === 'display') {
    const rep = (parts[1] ?? '').toLowerCase()
    const target = parts.slice(2).join(' ').trim()
    const sel = target ? ` ${translateSelToCxc(target)}` : ''
    if (rep === 'cartoon' || rep === 'ribbon') return `cartoon${sel}`
    if (rep === 'sticks' || rep === 'stick' || rep === 'ballstick' || rep === 'licorice') return `show${sel} atoms; style${sel} stick`
    if (rep === 'spheres' || rep === 'sphere' || rep === 'cpk') return `show${sel} atoms; style${sel} sphere`
    if (rep === 'surface' || rep === 'surf') return `surface${sel}`
    if (rep === 'putty') return `cartoon${sel}; color bfactor${sel} palette alphafold`
    return `show${sel}`
  }

  if (head === 'hide' || head === 'undisplay') {
    const rep = (parts[1] ?? '').toLowerCase()
    const target = parts.slice(2).join(' ').trim()
    const sel = target ? ` ${translateSelToCxc(target)}` : ''
    if (rep === 'cartoon' || rep === 'ribbon') return `~cartoon${sel}`
    if (rep === 'surface' || rep === 'surf') return `~surface${sel}`
    if (rep === 'everything' || rep === 'all') return `hide atoms; ~cartoon; ~surface`
    return `hide${sel} atoms`
  }

  if (head === 'color' || head === 'colour') {
    const scheme = (parts[1] ?? '').toLowerCase().replace(/,$/, '')
    const target = parts.slice(2).join(' ').trim()
    const sel = target ? ` ${translateSelToCxc(target)}` : ''
    if (scheme === 'chain' || scheme === 'bychain') return `color bychain${sel}`
    if (scheme === 'element' || scheme === 'cpk' || scheme === 'byelement') return `color byhetero${sel}`
    if (scheme === 'spectrum' || scheme === 'rainbow') return `rainbow${sel}`
    if (scheme === 'bfactor' || scheme === 'b') return `color bfactor${sel} palette blue:white:red`
    if (scheme === 'hydrophobicity' || scheme === 'kd') return `mlp${sel}`
    if (scheme === 'esp' || scheme === 'electrostatic' || scheme === 'coulombic') return `coulombic${sel}`
    if (scheme === 'mlp' || scheme === 'lipophilicity') return `mlp${sel}`
    if (scheme === 'conservation' || scheme === 'consurf') return `color byattribute bfactor${sel} palette #10c8d1:white:#8c1d40  # ConSurf conservation`
    if (scheme === 'rmsd' || scheme === 'dca' || scheme === 'rmsf') return `color byattribute bfactor${sel} palette #e2e8f0:#38bdf8:#f59e0b:#dc2626  # ΔCα/RMSF shift`
    if (scheme === 'ss' || scheme === 'secstr') return `color helix #e2777c; color strand #e3c27c; color coil #a4adb6`
    return `color${sel || ' all'} ${scheme}`
  }

  if (head === 'preset') {
    const p = (parts[1] ?? '').toLowerCase()
    if (p === 'publication' || p === 'pub') return `preset ribbons; set bgColor white; lighting soft; graphics silhouettes true`
    if (p === 'surface') return `surface; lighting soft`
    return `preset ribbons  # MolVision preset ${p}`
  }

  if (head === 'orient' || head === 'zoom' || head === 'fit') {
    const sel = rest ? ` ${translateSelToCxc(rest)}` : ''
    return `view${sel}`
  }

  if (head === 'hbonds' || head === 'hbond') {
    if (rest.startsWith('off')) return `~hbonds`
    return `hbonds reveal true`
  }

  if (head === 'superpose' || head === 'align' || head === 'match' || head === 'mm') {
    return `matchmaker #2 to #1  # MolVision: ${cmd}`
  }

  if (head === 'outline' || head === 'edge') {
    if (rest.startsWith('off')) return `graphics silhouettes false`
    return `graphics silhouettes true width 1.5`
  }

  if (head === 'fitinmap') {
    return `fitmap #1 inMap #2`
  }

  if (head === 'map' || head === 'volume' || head === 'vol') {
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'isolevel' || sub === 'level') return `volume #2 level ${parts[2] ?? '1.5'}`
    if (sub === 'zone') return `volume zone #2 nearAtoms #1 range ${parts[3] ?? parts[2] ?? '4.0'}`
    if (sub === 'colorzone') return `color zone #2 near #1 distance ${parts[3] ?? parts[2] ?? '4.0'}`
    if (sub === 'locres' || sub === 'localres') {
      if (parts[2] === 'range' && parts[3] && parts[4]) {
        return `color sample #2 map #3 palette ${parts[3]},blue:${((Number(parts[3]) + Number(parts[4])) / 2).toFixed(1)},white:${parts[4]},red`
      }
      return `# ChimeraX local resolution: color sample #2 map #3 palette ...`
    }
    if (sub === 'emdb' && parts[2]) return `open ${parts[2].replace(/^emd[-_]?/i, '')} from emdb`
    return `# ${cmd}`
  }

  if (head === 'png' || head === 'ray') {
    const trans = /\b(transparent|t)\b/i.test(rest) ? ' transparentBackground true' : ''
    return `save molvision_render.png width 2400 supersample 3${trans}`
  }

  if (head === 'set') {
    const key = (parts[1] ?? '').toLowerCase()
    const val = (parts[2] ?? '').toLowerCase()
    if (key === 'specular') return val === 'off' || val === '0' ? 'lighting flat' : 'lighting soft'
    if (key === 'transparency') return `transparency ${Math.round(Number(val) * 100) || 50}`
    return `# ${cmd}`
  }

  return `# MolVision: ${cmd}`
}

/** 将常见 PyMOL/MolVision 选择式轻量转译为 ChimeraX 原子选择语法 */
function translateSelToCxc(expr: string): string {
  const s = expr.trim()
  const chainMatch = s.match(/^chain\s+([A-Za-z0-9]+)$/i)
  if (chainMatch) return `/${chainMatch[1]}`
  const resnMatch = s.match(/^resn\s+([A-Za-z0-9]+)$/i)
  if (resnMatch) return `:${resnMatch[1]}`
  if (/^ligand$/i.test(s)) return 'ligand'
  if (/^protein$/i.test(s)) return 'protein'
  if (/^polymer$/i.test(s)) return 'polymer'
  if (/^water$/i.test(s)) return 'solvent'
  return ''
}

/** 导出当前实时 3D 场景状态为 ChimeraX .cxc 脚本 */
export function buildSceneChimeraXScript(): { script: string; lineCount: number } {
  const st = useMolStore.getState()
  const mapInfo = useMapStore.getState().info
  const locRes = useLocResStore.getState()
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  const lines: string[] = [
    '# MolVision → UCSF ChimeraX Scene Script (.cxc)',
    `# Generated: ${stamp}`,
    '# Open in ChimeraX via: File → Open... or command `open <file>.cxc`',
    '',
    '# 1. Environment & Lighting',
    `set bgColor ${st.settings.background || '#ffffff'}`,
    st.settings.specular ? 'lighting soft' : 'lighting flat',
    st.settings.outline ? 'graphics silhouettes true width 1.5' : 'graphics silhouettes false',
    '',
  ]

  let modelIdx = 1
  if (st.structures.length > 0) {
    lines.push('# 2. Atomic Structures & Representations')
    for (const entry of st.structures) {
      const pdb = entry.meta.pdbId?.trim()
      if (pdb && /^[A-Za-z0-9]{4}$/.test(pdb)) {
        lines.push(`open ${pdb}  # #${modelIdx} ${entry.name}`)
      } else if (entry.name.toUpperCase().startsWith('AF-')) {
        const acc = entry.name.replace(/^AF-/i, '').replace(/-F\d+.*$/i, '')
        lines.push(`alphafold fetch ${acc}  # #${modelIdx} ${entry.name}`)
      } else {
        lines.push(`# open "${entry.name}"  # local file → #${modelIdx}`)
      }

      if (!entry.visible) {
        lines.push(`hide #${modelIdx} models`)
      } else {
        lines.push(`hide #${modelIdx} atoms; ~cartoon #${modelIdx}`)
        for (const rep of entry.reps) {
          if (!rep.visible) continue
          const sel = rep.selection && rep.selection !== 'all' ? translateSelToCxc(rep.selection) : ''
          const target = sel ? `#${modelIdx}${sel.startsWith('/') || sel.startsWith(':') ? sel : ` & ${sel}`}` : `#${modelIdx}`
          if (rep.type === 'cartoon' || rep.type === 'putty') lines.push(`cartoon ${target}`)
          else if (rep.type === 'sticks' || rep.type === 'ballstick') lines.push(`show ${target} atoms; style ${target} stick`)
          else if (rep.type === 'spheres') lines.push(`show ${target} atoms; style ${target} sphere`)
          else if (rep.type === 'surface') {
            lines.push(`surface ${target}`)
            if (rep.opacity < 0.98) lines.push(`transparency ${Math.round((1 - rep.opacity) * 100)} ${target} surfaces`)
          }

          if (rep.colorScheme === 'chain') lines.push(`color bychain ${target}`)
          else if (rep.colorScheme === 'element') lines.push(`color byhetero ${target}`)
          else if (rep.colorScheme === 'spectrum') lines.push(`rainbow ${target}`)
          else if (rep.colorScheme === 'bfactor') lines.push(`color bfactor ${target} palette blue:white:red`)
          else if (rep.colorScheme === 'esp') lines.push(`coulombic ${target}`)
          else if (rep.colorScheme === 'mlp' || rep.colorScheme === 'hydrophobicity') lines.push(`mlp ${target}`)
          else if (rep.colorScheme === 'conservation') lines.push(`color byattribute bfactor ${target} palette #10c8d1:white:#8c1d40  # ConSurf 1-9`)
          else if (rep.colorScheme === 'rmsd') lines.push(`color byattribute bfactor ${target} palette #e2e8f0:#38bdf8:#f59e0b:#dc2626  # ΔCα/RMSF`)
          else if (rep.colorScheme === 'ss') lines.push(`color ${target} & helix #e2777c; color ${target} & strand #e3c27c; color ${target} & coil #a4adb6`)
          else if (rep.colorScheme === 'uniform' && rep.uniformColor) lines.push(`color ${target} ${rep.uniformColor}`)
        }
      }
      modelIdx++
    }
    lines.push('')
  }

  if (mapInfo) {
    const mapModel = modelIdx
    lines.push('# 3. Cryo-EM / Electron Density Map')
    if (mapInfo.source.toUpperCase().startsWith('EMD-')) {
      lines.push(`open ${mapInfo.source.replace(/^EMD-/i, '')} from emdb  # #${mapModel}`)
    } else {
      lines.push(`# open "${mapInfo.source}"  # local map → #${mapModel}`)
    }
    lines.push(`volume #${mapModel} style ${mapInfo.style === 'wireframe' ? 'mesh' : 'surface'} level ${mapInfo.iso.toFixed(2)} color ${mapInfo.color}`)
    if (mapInfo.opacity < 0.98) {
      lines.push(`transparency ${Math.round((1 - mapInfo.opacity) * 100)} #${mapModel} surfaces`)
    }
    if (mapInfo.colorZone) {
      lines.push(`color zone #${mapModel} near #1 distance ${mapInfo.colorZone.radius.toFixed(1)}`)
    }
    if (locRes.active && locRes.fileName) {
      const mid = ((locRes.minA + locRes.maxA) / 2).toFixed(1)
      lines.push(`# open "${locRes.fileName}"  # local resolution map → #${mapModel + 1}`)
      lines.push(`color sample #${mapModel} map #${mapModel + 1} palette ${locRes.minA.toFixed(1)},blue:${mid},white:${locRes.maxA.toFixed(1)},red`)
    }
    lines.push('')
  }

  lines.push('# 4. Camera & High-Res Export')
  lines.push('view')
  lines.push('# save molvision_figure.png width 2400 supersample 3 transparentBackground true')

  const script = lines.join('\n').trimEnd() + '\n'
  return { script, lineCount: lines.filter(l => l.trim() && !l.trim().startsWith('#')).length }
}

/** 将 Agent 会话历史翻译为可复现 ChimeraX .cxc 脚本 */
export function buildReproducibleCxcScript(
  messages: AgentChatMessage[],
  opts: { sessionTitle?: string; structures?: string[] } = {},
): { script: string; commandCount: number } {
  const blocks = extractSessionCommandBlocks(messages)
  const allCommands = blocks.flatMap(b => b.commands)
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  const lines: string[] = [
    '# MolVision → UCSF ChimeraX Reproducible Workflow Script (.cxc)',
    `# Generated: ${stamp}`,
  ]
  if (opts.sessionTitle?.trim()) lines.push(`# Session: ${opts.sessionTitle.trim()}`)
  if (opts.structures?.length) lines.push(`# Active structures: ${opts.structures.join(', ')}`)
  lines.push(`# Translated commands: ${allCommands.length}`)
  lines.push('')

  blocks.forEach((b, idx) => {
    const goalPart = b.goal ? ` — ${b.goal}` : ''
    lines.push(`# --- Step Group ${idx + 1} (${b.time})${goalPart} ---`)
    for (const c of b.commands) {
      const cxc = translateCommandToCxc(c)
      if (cxc) lines.push(cxc)
    }
    lines.push('')
  })

  return {
    script: lines.join('\n').trimEnd() + '\n',
    commandCount: allCommands.length,
  }
}

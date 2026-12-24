// PyMOL (.pml) 可复现场景与工作流脚本导出器（零外部依赖）
import { useMolStore, engineRef } from './store'
import { useMapStore } from './map-store'
import { extractSessionCommandBlocks } from './agent/workflow-export'
import type { AgentChatMessage } from './agent/protocol'

function sanitizePyMolName(name: string, fallback: string): string {
  const clean = name.replace(/\.(pdb|cif|mmcif|ent|mol2|sdf)$/i, '').replace(/[^A-Za-z0-9_]+/g, '_')
  return clean && /^[A-Za-z_]/.test(clean) ? clean.slice(0, 32) : fallback
}

function cssHexToPyMol(hex: string): string {
  const m = hex.trim().match(/^#([0-9a-fA-F]{6})$/)
  return m ? `0x${m[1].toLowerCase()}` : hex.trim() || 'white'
}

/** 导出当前实时 3D 场景状态为 PyMOL .pml 脚本 */
export function buildScenePymolScript(): { script: string; lineCount: number } {
  const st = useMolStore.getState()
  const mapInfo = useMapStore.getState().info
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  const lines: string[] = [
    '# MolVision → PyMOL Scene Script (.pml)',
    `# Generated: ${stamp}`,
    '# Run in PyMOL via: File → Run Script... or `@<file>.pml`',
    '',
    '# 1. Environment & Publication Rendering Settings',
    `bg_color ${cssHexToPyMol(st.settings.background || '#ffffff')}`,
    'set antialias, 2',
    'set ray_trace_mode, 1',
    `set specular, ${st.settings.specular ? '1' : '0'}`,
    st.settings.outline ? 'set ray_trace_gain, 0.12' : 'set ray_trace_gain, 0',
    'set cartoon_fancy_helices, 1',
    'set cartoon_smooth_loops, 1',
    `set stick_radius, ${(st.structures[0]?.reps.find((r) => typeof r.stickRadius === 'number')?.stickRadius ?? 0.2).toFixed(2)}`,
    '',
  ]

  if (st.structures.length > 0) {
    lines.push('# 2. Atomic Structures & Representations')
    st.structures.forEach((entry, idx) => {
      const obj = sanitizePyMolName(entry.name, `obj_${idx + 1}`)
      const pdb = entry.meta.pdbId?.trim()
      if (pdb && /^[A-Za-z0-9]{4}$/.test(pdb)) {
        lines.push(`fetch ${pdb}, ${obj}, async=0`)
      } else {
        lines.push(`# load "${entry.name}", ${obj}  # local file`)
      }

      if (!entry.visible) {
        lines.push(`disable ${obj}`)
      } else {
        lines.push(`hide everything, ${obj}`)
        for (const rep of entry.reps) {
          if (!rep.visible) continue
          const selExpr = rep.selection && rep.selection !== 'all' ? `(${obj} and (${rep.selection}))` : obj
          if (rep.type === 'cartoon') lines.push(`show cartoon, ${selExpr}`)
          else if (rep.type === 'putty') {
            lines.push(`show cartoon, ${selExpr}`)
            lines.push(`cartoon putty, ${selExpr}`)
          } else if (rep.type === 'sticks' || rep.type === 'ballstick') {
            lines.push(`show sticks, ${selExpr}`)
          } else if (rep.type === 'spacefill') {
            lines.push(`show spheres, ${selExpr}`)
          } else if (rep.type === 'lines') {
            lines.push(`show lines, ${selExpr}`)
          } else if (rep.type === 'surface') {
            lines.push(`show surface, ${selExpr}`)
            if (rep.opacity < 0.98) {
              lines.push(`set transparency, ${(1 - rep.opacity).toFixed(2)}, ${selExpr}`)
            }
          }

          if (rep.colorScheme === 'chain') lines.push(`util.cbc ${selExpr}`)
          else if (rep.colorScheme === 'element') lines.push(`util.cbaw ${selExpr}`)
          else if (rep.colorScheme === 'spectrum') lines.push(`spectrum count, rainbow, ${selExpr}`)
          else if (rep.colorScheme === 'bfactor') lines.push(`spectrum b, blue_white_red, ${selExpr}`)
          else if (rep.colorScheme === 'conservation') lines.push(`spectrum b, cyan_white_magenta, ${selExpr}  # ConSurf 1-9`)
          else if (rep.colorScheme === 'rmsd') lines.push(`spectrum b, white_yellow_red, ${selExpr}  # ΔCα/RMSF`)
          else if (rep.colorScheme === 'ss') {
            lines.push(`color salmon, ${selExpr} and ss h`)
            lines.push(`color wheat, ${selExpr} and ss s`)
            lines.push(`color gray70, ${selExpr} and ss l+''`)
          } else if (rep.colorScheme === 'uniform' && rep.uniformColor) {
            lines.push(`color ${cssHexToPyMol(rep.uniformColor)}, ${selExpr}`)
          }
        }
      }
    })
    lines.push('')
  }

  if (mapInfo) {
    lines.push('# 3. Cryo-EM / Electron Density Map')
    if (mapInfo.source === 'emdb' && mapInfo.emdbId) {
      lines.push(`fetch ${mapInfo.emdbId.toLowerCase()}, map_vol, type=emdb, async=0`)
    } else {
      lines.push(`# load "${mapInfo.name}", map_vol`)
    }
    const isoCmd = mapInfo.mode === 'mesh' ? 'isomesh' : 'isosurface'
    lines.push(`${isoCmd} map_iso, map_vol, ${mapInfo.iso.toFixed(2)}`)
    lines.push(`color ${cssHexToPyMol(mapInfo.color)}, map_iso`)
    if (mapInfo.opacity < 0.98) {
      lines.push(`set transparency, ${(1 - mapInfo.opacity).toFixed(2)}, map_iso`)
    }
    lines.push('')
  }

  if (st.settings.slab) {
    lines.push('# 4. Clipping / Slab')
    lines.push(`clip slab, ${(st.settings.slabThickness ?? 24).toFixed(1)}`)
    if (st.settings.slabCap) {
      lines.push('set ray_interior_color, ' + cssHexToPyMol(st.settings.capColor || '#ccd2d9'))
    }
    lines.push('')
  }

  lines.push('# 5. Camera & High-Res Ray Export')
  lines.push('orient')
  if (engineRef.current) {
    lines.push('# Tip: adjust final framing or paste get_view matrix if needed')
  }
  lines.push('# ray 2400, 1800')
  lines.push('# png molvision_figure.png, dpi=300')

  const script = lines.join('\n').trimEnd() + '\n'
  return { script, lineCount: lines.filter((l) => l.trim() && !l.trim().startsWith('#')).length }
}

/** 将 Agent 会话历史翻译为可复现 PyMOL .pml 脚本 */
export function buildReproduciblePmlScript(
  messages: AgentChatMessage[],
  opts: { sessionTitle?: string; structures?: string[] } = {},
): { script: string; commandCount: number } {
  const blocks = extractSessionCommandBlocks(messages)
  const allCommands = blocks.flatMap((b) => b.commands)
  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  const lines: string[] = [
    '# MolVision → PyMOL Reproducible Session Script (.pml)',
    `# Generated: ${stamp}`,
  ]
  if (opts.sessionTitle?.trim()) lines.push(`# Session: ${opts.sessionTitle.trim()}`)
  if (opts.structures?.length) lines.push(`# Active structures: ${opts.structures.join(', ')}`)
  lines.push(`# Commands: ${allCommands.length}`)
  lines.push('')

  for (const raw of allCommands) {
    const c = raw.trim()
    if (!c) continue
    const head = c.split(/\s+/)[0].toLowerCase()
    if (head === 'load') lines.push(c.replace(/^load\s+/i, 'fetch '))
    else if (head === 'bg') lines.push(c.replace(/^bg\s+/i, 'bg_color '))
    else if (['fetch', 'show', 'hide', 'color', 'select', 'zoom', 'orient', 'set', 'clip', 'util', 'spectrum', 'align', 'superpose'].includes(head)) {
      lines.push(head === 'superpose' ? c.replace(/^superpose\s+/i, 'align ') : c)
    } else {
      lines.push(`# MolVision-specific: ${c}`)
    }
  }

  return { script: lines.join('\n').trimEnd() + '\n', commandCount: allCommands.length }
}

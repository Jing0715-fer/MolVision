// v5.9 场景工作区预设（全部 / Cryo-EM 验收 / 药化 SAR / 抗体评估）
// 将 27 个侧栏面板收束为 3 条一线科学家高频工作流，支持 URL ?workspace=... 启动与 localStorage 持久化
import { create } from 'zustand'
import { useMolStore } from './store'
import type { DualText } from '@/i18n'

export type WorkspacePresetId = 'all' | 'cryoem' | 'medchem' | 'antibody'

export type AnalysisSectionId =
  | 'sar'
  | 'ligand2d'
  | 'pae'
  | 'rama'
  | 'clash'
  | 'bfactor'
  | 'rmsd'
  | 'stabilizing'
  | 'mutagenesis'
  | 'conservation'
  | 'membrane'
  | 'antibody'
  | 'waterMetal'
  | 'docking'
  | 'glycan'
  | 'multiCompare'
  | 'revisionDiff'
  | 'trajectory'
  | 'figureGrid'
  | 'review'

export interface WorkspacePresetDef {
  id: WorkspacePresetId
  shortLabel: DualText
  label: DualText
  desc: DualText
  defaultPanel: 'analysis' | 'maps' | 'structures'
  sections: readonly AnalysisSectionId[]
}

const ALL_SECTIONS: readonly AnalysisSectionId[] = [
  'sar', 'ligand2d', 'pae', 'rama', 'clash', 'bfactor', 'rmsd',
  'stabilizing', 'mutagenesis', 'conservation', 'membrane',
  'antibody', 'waterMetal', 'docking', 'glycan', 'multiCompare', 'revisionDiff', 'trajectory', 'figureGrid', 'review',
]

export const WORKSPACE_PRESETS: readonly WorkspacePresetDef[] = [
  {
    id: 'all',
    shortLabel: { zh: '全部', en: 'All' },
    label: { zh: '完整工作台', en: 'Full Studio' },
    desc: { zh: '展开全部 20 个分析模块与密度图工具', en: 'Show all 20 analysis modules and map tools' },
    defaultPanel: 'analysis',
    sections: ALL_SECTIONS,
  },
  {
    id: 'cryoem',
    shortLabel: { zh: '电镜', en: 'Cryo-EM' },
    label: { zh: 'Cryo-EM 验收', en: 'Cryo-EM QC' },
    desc: { zh: '聚焦密度图 Q-score / 正交切片 / 碰撞与 Ramachandran 验证 / 版本 Diff / 3DVA 时间序列 / 科研组图 / 3D 评审', en: 'Focus on map Q-score, ortho-slices, clash & Ramachandran QC, Revision Diff, 3DVA, Figure Composer & 3D review' },
    defaultPanel: 'maps',
    sections: ['clash', 'rama', 'bfactor', 'pae', 'membrane', 'rmsd', 'revisionDiff', 'trajectory', 'figureGrid', 'review'],
  },
  {
    id: 'medchem',
    shortLabel: { zh: '药化', en: 'MedChem' },
    label: { zh: '药化 SAR', en: 'MedChem SAR' },
    desc: { zh: '聚焦多配体 SAR IFP 矩阵、2D-3D 配体互作、对接 Pose、水/金属配位、版本 Diff 与科研组图', en: 'Focus on multi-ligand SAR IFP matrix, 2D-3D LigPlot, docking poses, water/metal, Revision Diff & Figure Composer' },
    defaultPanel: 'analysis',
    sections: ['sar', 'ligand2d', 'docking', 'waterMetal', 'multiCompare', 'mutagenesis', 'stabilizing', 'revisionDiff', 'figureGrid', 'review'],
  },
  {
    id: 'antibody',
    shortLabel: { zh: '抗体', en: 'Antibody' },
    label: { zh: '抗体评估', en: 'Antibody' },
    desc: { zh: '聚焦 CDR/表位注释、糖链 SNFG、AF3 PAE 置信度、保守性、突变设计与科研组图', en: 'Focus on CDR/epitope annotation, SNFG glycans, AF3 PAE, conservation, mutagenesis & Figure Composer' },
    defaultPanel: 'analysis',
    sections: ['antibody', 'glycan', 'pae', 'conservation', 'mutagenesis', 'rmsd', 'figureGrid', 'review'],
  },
]

const STORAGE_KEY = 'molvision-workspace-preset'

export function parseWorkspacePreset(raw: string | null | undefined): WorkspacePresetId | null {
  if (!raw) return null
  const k = raw.trim().toLowerCase()
  if (k === 'all' || k === 'full' || k === 'studio' || k === 'default') return 'all'
  if (k === 'cryoem' || k === 'cryo-em' || k === 'em' || k === 'map' || k === 'qc') return 'cryoem'
  if (k === 'medchem' || k === 'sar' || k === 'ligand' || k === 'drug') return 'medchem'
  if (k === 'antibody' || k === 'ab' || k === 'cdr') return 'antibody'
  return null
}

export function getWorkspacePresetDef(id: WorkspacePresetId): WorkspacePresetDef {
  return WORKSPACE_PRESETS.find((p) => p.id === id) ?? WORKSPACE_PRESETS[0]
}

export function isAnalysisSectionVisible(preset: WorkspacePresetId, section: AnalysisSectionId): boolean {
  if (preset === 'all') return true
  return getWorkspacePresetDef(preset).sections.includes(section)
}

interface WorkspacePresetState {
  preset: WorkspacePresetId
  hydrated: boolean
  setPreset: (id: WorkspacePresetId, opts?: { switchPanel?: boolean }) => void
  hydrate: () => void
}

export const useWorkspacePresetStore = create<WorkspacePresetState>()((set, get) => ({
  preset: 'all',
  hydrated: false,

  setPreset: (id, opts) => {
    set({ preset: id, hydrated: true })
    try {
      if (typeof window !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, id)
      }
    } catch { /* ignore */ }
    if (opts?.switchPanel) {
      const def = getWorkspacePresetDef(id)
      useMolStore.getState().setUi({ panel: def.defaultPanel, panelOpen: true })
    }
  },

  hydrate: () => {
    if (get().hydrated || typeof window === 'undefined') return
    let next: WorkspacePresetId | null = null
    let fromUrl = false
    try {
      const sp = new URLSearchParams(window.location.search)
      const urlPreset = parseWorkspacePreset(sp.get('workspace') || sp.get('ws'))
      if (urlPreset) {
        next = urlPreset
        fromUrl = true
      } else {
        next = parseWorkspacePreset(localStorage.getItem(STORAGE_KEY))
      }
    } catch { /* ignore */ }
    const resolved = next ?? 'all'
    set({ preset: resolved, hydrated: true })
    if (fromUrl && resolved !== 'all') {
      const def = getWorkspacePresetDef(resolved)
      useMolStore.getState().setUi({ panel: def.defaultPanel, panelOpen: true })
    }
  },
}))

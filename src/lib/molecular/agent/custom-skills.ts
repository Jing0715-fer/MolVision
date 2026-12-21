// 用户自定义技能模板持久化库（localStorage + Zustand）：
// 允许用户将本课题组/个人的高频渲染与分析命令流保存为自定义技能，
// 与内置 AGENT_SKILLS 无缝融合，支持 ReAct load_skill_guide、技能选择器固定与 JSON 导入导出。
import { create } from 'zustand'
import { AGENT_SKILLS, type AgentSkill, type SkillStep } from './skills'

export const CUSTOM_SKILLS_KEY = 'molvision-custom-skills-v1'
export const CUSTOM_SKILLS_MAX = 30

export interface CustomSkillDraft {
  name: string
  description: string
  /** 每行一条 MolVision 命令（允许 # 注释与空行，保存时自动清洗） */
  commands: string[]
  /** 可选触发词（自然语言自动匹配） */
  triggers?: string[]
}

function slugId(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `custom-${base || 'skill'}-${Date.now().toString(36).slice(-4)}`
}

export function buildCustomAgentSkill(id: string, draft: CustomSkillDraft): AgentSkill {
  const title = draft.name.trim() || '自定义技能'
  const desc = draft.description.trim() || '用户自定义 MolVision 工作流'
  const cleanCmds = draft.commands
    .map(c => c.trim())
    .filter(c => c.length > 0 && !c.startsWith('#'))
    .slice(0, 20)
  const workflow: SkillStep[] = cleanCmds.map((cmd, idx) => ({
    label: { zh: `步骤 ${idx + 1}`, en: `Step ${idx + 1}` },
    cmd,
  }))
  const trig = (draft.triggers ?? []).map(s => s.trim()).filter(Boolean)
  return {
    id,
    name: { zh: title, en: title },
    description: { zh: desc, en: desc },
    triggers: {
      strong: { zh: trig, en: trig },
      weak: { zh: [], en: [] },
    },
    workflow,
    report: {
      sections: [
        {
          key: 'summary',
          label: { zh: '执行结果', en: 'Execution summary' },
          hint: { zh: '汇总本自定义流程的实测输出与视觉状态', en: 'Summarize observed outputs and visual state for this custom workflow' },
        },
        {
          key: 'advice',
          label: { zh: '后续建议', en: 'Next step' },
          hint: { zh: '基于结果的简短微调建议（≤40 字）', en: 'Brief follow-up suggestion (≤40 chars)' },
        },
      ],
    },
  }
}

function validCustomSkill(x: unknown): x is AgentSkill {
  const s = x as Partial<AgentSkill>
  return (
    typeof s?.id === 'string' &&
    s.id.startsWith('custom-') &&
    typeof s.name?.zh === 'string' &&
    typeof s.description?.zh === 'string' &&
    Array.isArray(s.workflow) &&
    s.workflow.length > 0
  )
}

function loadCustomSkills(): AgentSkill[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(CUSTOM_SKILLS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(validCustomSkill).slice(0, CUSTOM_SKILLS_MAX)
  } catch {
    return []
  }
}

function persistCustomSkills(skills: AgentSkill[]) {
  if (typeof window === 'undefined') return
  try {
    localStorage.setItem(CUSTOM_SKILLS_KEY, JSON.stringify(skills.slice(0, CUSTOM_SKILLS_MAX)))
  } catch { /* ignore quota errors */ }
}

interface CustomSkillsState {
  skills: AgentSkill[]
  addSkill: (draft: CustomSkillDraft) => AgentSkill
  updateSkill: (id: string, draft: CustomSkillDraft) => void
  deleteSkill: (id: string) => void
  importSkillsJson: (raw: string) => { added: number; error?: string }
  exportSkillsJson: () => string
}

export const useCustomSkillsStore = create<CustomSkillsState>((set, get) => ({
  skills: loadCustomSkills(),
  addSkill: draft => {
    const skill = buildCustomAgentSkill(slugId(draft.name), draft)
    const next = [skill, ...get().skills].slice(0, CUSTOM_SKILLS_MAX)
    persistCustomSkills(next)
    set({ skills: next })
    return skill
  },
  updateSkill: (id, draft) => {
    const next = get().skills.map(s => (s.id === id ? buildCustomAgentSkill(id, draft) : s))
    persistCustomSkills(next)
    set({ skills: next })
  },
  deleteSkill: id => {
    const next = get().skills.filter(s => s.id !== id)
    persistCustomSkills(next)
    set({ skills: next })
  },
  importSkillsJson: raw => {
    try {
      const parsed = JSON.parse(raw) as unknown
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const valid = list.filter(validCustomSkill)
      if (!valid.length) return { added: 0, error: '未在 JSON 中找到合法的自定义技能（id 须以 custom- 开头且含 workflow）' }
      const existing = get().skills
      const byId = new Map(existing.map(s => [s.id, s]))
      let added = 0
      for (const s of valid) {
        if (!byId.has(s.id)) added++
        byId.set(s.id, s)
      }
      const next = [...byId.values()].slice(0, CUSTOM_SKILLS_MAX)
      persistCustomSkills(next)
      set({ skills: next })
      return { added: added || valid.length }
    } catch (e) {
      return { added: 0, error: e instanceof Error ? e.message : 'JSON 解析失败' }
    }
  },
  exportSkillsJson: () => JSON.stringify(get().skills, null, 2),
}))

/** 获取全部可用技能（内置标准技能 + 用户自定义技能；SSR 安全） */
export function getAllAgentSkills(): AgentSkill[] {
  if (typeof window === 'undefined') return AGENT_SKILLS
  const custom = useCustomSkillsStore.getState().skills
  return custom.length ? [...AGENT_SKILLS, ...custom] : AGENT_SKILLS
}

/** 按 ID 查找内置或用户自定义技能 */
export function findAgentSkillById(id: string): AgentSkill | undefined {
  return getAllAgentSkills().find(s => s.id === id)
}

/** 自然语言触发匹配：优先命中用户自定义技能触发词，未命中时回退内置 matchSkill */
export function matchAllSkills(input: string, builtinMatch: (text: string) => AgentSkill | null): AgentSkill | null {
  const q = input.trim().toLowerCase()
  if (q && typeof window !== 'undefined') {
    for (const s of useCustomSkillsStore.getState().skills) {
      const words = [...s.triggers.strong.zh, ...s.triggers.strong.en]
      if (words.some(w => w.trim().length > 0 && q.includes(w.trim().toLowerCase()))) {
        return s
      }
    }
  }
  return builtinMatch(input)
}

'use client'

import { useEffect, useState } from 'react'
import { Download, Pencil, Plus, Sparkles, Trash2, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { useI18n, tt } from '@/i18n'
import { useCustomSkillsStore } from '@/lib/molecular/agent/custom-skills'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import type { AgentSkill } from '@/lib/molecular/agent/skills'

interface Props {
  open: boolean
  onClose: () => void
  /** 从某轮对话「存为技能」打开时预填命令列表与名称 */
  prefill?: { name?: string; description?: string; commands?: string[] } | null
  /** 创建/更新后可选回调（如自动固定新技能） */
  onSaved?: (skill: AgentSkill) => void
}

export function CustomSkillDialog({ open, onClose, prefill, onSaved }: Props) {
  const { t } = useI18n()
  const skills = useCustomSkillsStore(s => s.skills)
  const addSkill = useCustomSkillsStore(s => s.addSkill)
  const updateSkill = useCustomSkillsStore(s => s.updateSkill)
  const deleteSkill = useCustomSkillsStore(s => s.deleteSkill)
  const importSkillsJson = useCustomSkillsStore(s => s.importSkillsJson)
  const exportSkillsJson = useCustomSkillsStore(s => s.exportSkillsJson)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [commandsText, setCommandsText] = useState('')
  const [triggersText, setTriggersText] = useState('')

  const resetKey = open
    ? `${prefill?.name ?? ''}\0${prefill?.description ?? ''}\0${prefill?.commands?.join('\n') ?? ''}`
    : null
  const [lastResetKey, setLastResetKey] = useState<string | null>(null)
  if (resetKey !== null && resetKey !== lastResetKey) {
    setLastResetKey(resetKey)
    setEditingId(null)
    setName(prefill?.name ?? '')
    setDescription(prefill?.description ?? '')
    setCommandsText(prefill?.commands?.join('\n') ?? '')
    setTriggersText('')
  }

  if (!open) return null

  const startEdit = (s: AgentSkill) => {
    setEditingId(s.id)
    setName(s.name.zh)
    setDescription(s.description.zh)
    setCommandsText(s.workflow.map(w => w.cmd).join('\n'))
    setTriggersText(s.triggers.strong.zh.join(', '))
  }

  const resetForm = () => {
    setEditingId(null)
    setName('')
    setDescription('')
    setCommandsText('')
    setTriggersText('')
  }

  const handleSave = () => {
    const cmds = commandsText
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0 && !l.startsWith('#'))
    if (!name.trim()) {
      toast.error(tt({ zh: '请填写技能名称', en: 'Please enter a skill name' }))
      return
    }
    if (!cmds.length) {
      toast.error(tt({ zh: '请至少填写一条 MolVision 命令', en: 'Please enter at least one MolVision command' }))
      return
    }
    const triggers = triggersText
      .split(/[,，\n]/)
      .map(s => s.trim())
      .filter(Boolean)
    const draft = { name: name.trim(), description: description.trim(), commands: cmds, triggers }
    if (editingId) {
      updateSkill(editingId, draft)
      const updated = useCustomSkillsStore.getState().skills.find(s => s.id === editingId)
      toast.success(tt({ zh: `已更新自定义技能「${draft.name}」`, en: `Updated custom skill "${draft.name}"` }))
      if (updated) onSaved?.(updated)
      resetForm()
    } else {
      const created = addSkill(draft)
      toast.success(tt({ zh: `已保存自定义技能「${created.name.zh}」`, en: `Saved custom skill "${created.name.en}"` }))
      onSaved?.(created)
      resetForm()
    }
  }

  const handleImport = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,application/json'
    input.onchange = async () => {
      const f = input.files?.[0]
      if (!f) return
      const txt = await f.text()
      const res = importSkillsJson(txt)
      if (res.error) toast.error(res.error)
      else toast.success(tt({ zh: `已导入 ${res.added} 个自定义技能`, en: `Imported ${res.added} custom skill(s)` }))
    }
    input.click()
  }

  const handleExport = () => {
    if (!skills.length) {
      toast.info(tt({ zh: '暂无自定义技能可导出', en: 'No custom skills to export' }))
      return
    }
    downloadTextFile('molvision-custom-skills.json', exportSkillsJson(), 'application/json;charset=utf-8')
    toast.success(tt({ zh: `已导出 ${skills.length} 个自定义技能`, en: `Exported ${skills.length} custom skill(s)` }))
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[86vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <Sparkles className="h-4 w-4 text-primary" />
          <h2 className="text-xs font-semibold text-foreground">
            {t({ zh: '自定义技能模板', en: 'Custom Skill Templates' })}
          </h2>
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={handleImport}
              className="inline-flex h-6 items-center gap-1 rounded border border-border px-2 text-[10px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Upload className="h-3 w-3" />
              {t({ zh: '导入 JSON', en: 'Import' })}
            </button>
            <button
              type="button"
              onClick={handleExport}
              className="inline-flex h-6 items-center gap-1 rounded border border-border px-2 text-[10px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Download className="h-3 w-3" />
              {t({ zh: '导出 JSON', en: 'Export' })}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t({ zh: '关闭', en: 'Close' })}
              className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="mol-scroll flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          <div className="space-y-2 rounded-lg border border-border/80 bg-background/60 p-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-foreground">
                {editingId
                  ? t({ zh: '编辑自定义技能', en: 'Edit Custom Skill' })
                  : t({ zh: '新建自定义技能', en: 'Create Custom Skill' })}
              </span>
              {editingId && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-[10px] text-muted-foreground hover:text-foreground"
                >
                  {t({ zh: '取消编辑', en: 'Cancel edit' })}
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-[10px] text-muted-foreground">{t({ zh: '技能名称 *', en: 'Skill name *' })}</span>
                <input
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={t({ zh: '如：激酶口袋深色出版图', en: 'e.g. Dark Kinase Pocket Figure' })}
                  className="h-7 w-full rounded-md border border-border bg-background px-2 text-[11px] outline-none focus:border-primary"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[10px] text-muted-foreground">{t({ zh: '触发词（逗号分隔，可选）', en: 'Trigger keywords (optional)' })}</span>
                <input
                  value={triggersText}
                  onChange={e => setTriggersText(e.target.value)}
                  placeholder={t({ zh: '如：激酶口袋, kinase figure', en: 'e.g. kinase pocket, dark figure' })}
                  className="h-7 w-full rounded-md border border-border bg-background px-2 text-[11px] outline-none focus:border-primary"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">{t({ zh: '适用场景说明', en: 'Description' })}</span>
              <input
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder={t({ zh: '简述该工作流适用的结构与渲染目标', en: 'Describe when the agent should use this workflow' })}
                className="h-7 w-full rounded-md border border-border bg-background px-2 text-[11px] outline-none focus:border-primary"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">
                {t({ zh: '标准命令步骤（每行一条 MolVision 命令）*', en: 'Workflow commands (one per line) *' })}
              </span>
              <textarea
                value={commandsText}
                onChange={e => setCommandsText(e.target.value)}
                rows={5}
                placeholder={'preset publication\nbg #101215\noutline on 0.5 1\nview from ligand\ndeselect'}
                className="w-full rounded-md border border-border bg-background p-2 font-mono text-[11px] leading-relaxed outline-none focus:border-primary"
              />
            </label>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleSave}
                className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-3 text-[11px] font-medium text-primary-foreground transition hover:bg-primary/90"
              >
                <Plus className="h-3.5 w-3.5" />
                {editingId ? t({ zh: '保存修改', en: 'Save changes' }) : t({ zh: '保存技能', en: 'Save skill' })}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10.5px] font-medium text-muted-foreground">
              {t({ zh: `已保存的自定义技能 (${skills.length})`, en: `Saved custom skills (${skills.length})` })}
            </div>
            {skills.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-3 text-center text-[11px] text-muted-foreground/70">
                {t({ zh: '暂无自定义技能。可在上方新建，或在任意助手回复底部点「存为技能」一键提取。', en: 'No custom skills yet. Create one above or click "Save as skill" on any assistant turn.' })}
              </p>
            ) : (
              skills.map(s => (
                <div key={s.id} className="flex items-start gap-2 rounded-lg border border-border/80 bg-background/50 p-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[11px] font-semibold text-foreground">{s.name.zh}</span>
                      <span className="rounded bg-primary/10 px-1 py-px font-mono text-[9px] text-primary">
                        {s.workflow.length} {t({ zh: '步', en: 'steps' })}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">{s.description.zh}</p>
                    <p className="mt-1 truncate font-mono text-[9.5px] text-muted-foreground/80">
                      {s.workflow.map(w => w.cmd).join(' ; ')}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => startEdit(s)}
                      title={t({ zh: '编辑', en: 'Edit' })}
                      className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        deleteSkill(s.id)
                        if (editingId === s.id) resetForm()
                        toast.info(tt({ zh: `已删除「${s.name.zh}」`, en: `Deleted "${s.name.en}"` }))
                      }}
                      title={t({ zh: '删除', en: 'Delete' })}
                      className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

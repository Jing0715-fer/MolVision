'use client'

// 分子对接多构象浏览器面板（支持 .sdf / .mol2 / Vina .pdbqt 上传、演示位姿、打分表、实时 3D 切换与复合物 .pdb 导出）
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Download, Eye, EyeOff, FlaskConical, Sparkles, Trash2, Upload } from 'lucide-react'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import {
  exportDockedComplexPdb,
  generateDemoDockingPoses,
  parseDockingFile,
  useDockingStore,
} from '@/lib/molecular/docking'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

export function DockingSection() {
  const { t } = useI18n()
  const activeId = useMolStore((s) => s.activeId)

  const fileName = useDockingStore((s) => s.fileName)
  const poses = useDockingStore((s) => s.poses)
  const activeIndex = useDockingStore((s) => s.activeIndex)
  const showOverlay = useDockingStore((s) => s.showOverlay)
  const setPoses = useDockingStore((s) => s.setPoses)
  const setActiveIndex = useDockingStore((s) => s.setActiveIndex)
  const setShowOverlay = useDockingStore((s) => s.setShowOverlay)
  const clear = useDockingStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const activePose = poses[activeIndex] ?? null

  useEffect(() => {
    if (!showOverlay || !activePose) {
      engineRef.current?.setDockingPoseOverlay(null)
      return
    }
    engineRef.current?.setDockingPoseOverlay({
      atoms: activePose.atoms,
      bonds: activePose.bonds,
      hbonds: activePose.hbonds.map((h) => ({ from: h.from, to: h.to })),
      clashes: activePose.clashes.map((c) => ({ from: c.from, to: c.to })),
    })
  }, [activePose, showOverlay])

  const handleFile = async (file: File) => {
    setError(null)
    try {
      const text = await file.text()
      const receptor = activeId ? dataRegistry.get(activeId) ?? null : null
      const parsed = parseDockingFile(file.name, text, receptor)
      if (parsed.length === 0) {
        setError(t({ zh: '未能从文件中解析出有效对接构象（支持 .sdf / .mol2 / .pdbqt）', en: 'No valid docking poses found (.sdf / .mol2 / .pdbqt supported)' }))
        return
      }
      setPoses(file.name, parsed)
      setOpen(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleDemo = () => {
    setError(null)
    if (!activeId) return
    const receptor = dataRegistry.get(activeId)
    if (!receptor) return
    const demo = generateDemoDockingPoses(receptor)
    setPoses(`${receptor.name}-demo.pdbqt`, demo)
    setOpen(true)
  }

  const handleClear = () => {
    clear()
    setError(null)
    engineRef.current?.setDockingPoseOverlay(null)
  }

  const handleExportComplex = () => {
    if (!activeId || !activePose) return
    const receptor = dataRegistry.get(activeId)
    if (!receptor) return
    const pdb = exportDockedComplexPdb(receptor, activePose)
    const blob = new Blob([pdb], { type: 'chemical/x-pdb;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${receptor.name}-${activePose.title}.pdb`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="border-t border-border/50 pt-3">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/90 hover:text-foreground"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          <FlaskConical className="h-3.5 w-3.5 text-teal-500" />
          <span>{t({ zh: '对接位姿浏览器', en: 'Docking Pose Browser' })}</span>
          {poses.length > 0 && (
            <span className="rounded bg-teal-500/15 px-1 py-0.5 font-mono text-[9px] text-teal-700 dark:text-teal-300">
              {activeIndex + 1}/{poses.length}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          <input
            ref={fileRef}
            type="file"
            accept=".sdf,.sd,.mol2,.pdbqt"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void handleFile(f)
              e.target.value = ''
            }}
          />
          {poses.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowOverlay(!showOverlay)}
                title={t({ zh: '切换 3D 位姿显示', en: 'Toggle 3D pose overlay' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {showOverlay ? <Eye className="h-3 w-3 text-teal-500" /> : <EyeOff className="h-3 w-3" />}
              </button>
              <button
                type="button"
                onClick={handleExportComplex}
                title={t({ zh: '导出当前复合物 .pdb', en: 'Export docked complex .pdb' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Download className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={handleClear}
                title={t({ zh: '清除对接结果', en: 'Clear poses' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="flex items-center gap-1 rounded border border-teal-500/40 bg-teal-500/10 px-2 py-0.5 text-[10px] font-medium text-teal-700 hover:bg-teal-500/20 dark:text-teal-300"
          >
            <Upload className="h-2.5 w-2.5" />
            {t({ zh: '导入', en: 'Load' })}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2">
          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-600 dark:text-rose-300">
              {error}
            </div>
          )}

          {poses.length === 0 ? (
            <div className="space-y-1.5 rounded-md border border-dashed border-border/70 bg-muted/20 px-2.5 py-2 text-[10px] text-muted-foreground">
              <div>
                {t({
                  zh: '导入多构象 .sdf / .mol2 / AutoDock Vina .pdbqt 对接结果，实时切换位姿并统计氢键、疏水接触与空间碰撞。',
                  en: 'Load multi-pose .sdf / .mol2 / AutoDock Vina .pdbqt results to browse poses with live H-bond, hydrophobic, and clash scoring.',
                })}
              </div>
              {activeId && (
                <button
                  type="button"
                  onClick={handleDemo}
                  className="inline-flex items-center gap-1 rounded border border-teal-500/40 bg-teal-500/10 px-2 py-0.5 text-[10px] font-medium text-teal-700 hover:bg-teal-500/20 dark:text-teal-300"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  {t({ zh: '生成演示对接位姿', en: 'Generate Demo Poses' })}
                </button>
              )}
            </div>
          ) : (
            <>
              {/* 步进切换条 */}
              <div className="flex items-center justify-between rounded border border-border/60 bg-muted/25 px-2 py-1">
                <button
                  type="button"
                  disabled={activeIndex <= 0}
                  onClick={() => setActiveIndex(Math.max(0, activeIndex - 1))}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <div className="text-center">
                  <div className="font-mono text-[10.5px] font-semibold text-foreground">
                    #{activeIndex + 1} {activePose?.title}
                  </div>
                  <div className="text-[9px] text-muted-foreground">
                    {fileName} · {activePose?.affinityKcal !== null ? `${activePose?.affinityKcal?.toFixed(2)} kcal/mol` : 'No score'}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={activeIndex >= poses.length - 1}
                  onClick={() => setActiveIndex(Math.min(poses.length - 1, activeIndex + 1))}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* 当前位姿互作 KPI */}
              {activePose && (
                <div className="grid grid-cols-4 gap-1">
                  <div className="rounded border border-border/60 bg-background/60 px-1 py-1 text-center">
                    <div className="text-[8.5px] text-muted-foreground">{t({ zh: '亲和力', en: 'Score' })}</div>
                    <div className="font-mono text-[10px] font-semibold text-teal-600 dark:text-teal-400">
                      {activePose.affinityKcal !== null ? activePose.affinityKcal.toFixed(1) : '—'}
                    </div>
                  </div>
                  <div className="rounded border border-border/60 bg-background/60 px-1 py-1 text-center">
                    <div className="text-[8.5px] text-muted-foreground">{t({ zh: '氢键', en: 'H-Bond' })}</div>
                    <div className="font-mono text-[10px] font-semibold text-sky-600 dark:text-sky-400">
                      {activePose.hbonds.length}
                    </div>
                  </div>
                  <div className="rounded border border-border/60 bg-background/60 px-1 py-1 text-center">
                    <div className="text-[8.5px] text-muted-foreground">{t({ zh: '疏水', en: 'Hydro' })}</div>
                    <div className="font-mono text-[10px] font-semibold text-foreground">
                      {activePose.hydrophobicCount}
                    </div>
                  </div>
                  <div className="rounded border border-border/60 bg-background/60 px-1 py-1 text-center">
                    <div className="text-[8.5px] text-muted-foreground">Clash</div>
                    <div
                      className={cn(
                        'font-mono text-[10px] font-semibold',
                        activePose.clashes.length > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400',
                      )}
                    >
                      {activePose.clashes.length}
                    </div>
                  </div>
                </div>
              )}

              {/* 打分排序表 */}
              <div className="max-h-40 overflow-y-auto rounded border border-border/60">
                <table className="w-full border-collapse text-[9.5px]">
                  <thead>
                    <tr className="border-b border-border/50 bg-muted/40 text-left text-[8.5px] text-muted-foreground">
                      <th className="px-1.5 py-1">#</th>
                      <th className="px-1.5 py-1">kcal/mol</th>
                      <th className="px-1.5 py-1">HB</th>
                      <th className="px-1.5 py-1">Cl</th>
                      <th className="px-1.5 py-1">RMSD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40 font-mono">
                    {poses.map((p, idx) => (
                      <tr
                        key={`${p.title}-${idx}`}
                        onClick={() => setActiveIndex(idx)}
                        className={cn(
                          'cursor-pointer transition-colors hover:bg-muted/40',
                          idx === activeIndex && 'bg-teal-500/15 font-semibold',
                        )}
                      >
                        <td className="px-1.5 py-1">{idx + 1}</td>
                        <td className="px-1.5 py-1 text-teal-700 dark:text-teal-300">
                          {p.affinityKcal !== null ? p.affinityKcal.toFixed(2) : '—'}
                        </td>
                        <td className="px-1.5 py-1">{p.hbonds.length}</td>
                        <td className={cn('px-1.5 py-1', p.clashes.length > 0 && 'text-rose-600 dark:text-rose-400')}>
                          {p.clashes.length}
                        </td>
                        <td className="px-1.5 py-1 text-muted-foreground">{p.rmsdToFirst.toFixed(1)}Å</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

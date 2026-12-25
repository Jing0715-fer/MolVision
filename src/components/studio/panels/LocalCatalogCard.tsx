'use client'

// MolVision v7.6 纯本地零上传资产目录索引卡片（挂载于 StructuresPanel，不新增分析模块）
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  FolderSearch, RefreshCw, Trash2, Search, ChevronDown, ChevronRight,
  Download, GitCompare, FlaskConical, Grid3x3, FolderOpen, X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  CATALOG_MAX_SELECT,
  collectCatalogFacets,
  filterAndSortCatalog,
  useLocalCatalogStore,
  type CatalogFileLike,
  type CatalogLoadMode,
  type CatalogSortBy,
} from '@/lib/molecular/local-catalog'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

const MAX_RENDERED_ROWS = 60

export function LocalCatalogCard() {
  const { t } = useI18n()
  const status = useLocalCatalogStore((s) => s.status)
  const supported = useLocalCatalogStore((s) => s.supported)
  const dirName = useLocalCatalogStore((s) => s.dirName)
  const entries = useLocalCatalogStore((s) => s.entries)
  const selectedPaths = useLocalCatalogStore((s) => s.selectedPaths)
  const filter = useLocalCatalogStore((s) => s.filter)
  const progress = useLocalCatalogStore((s) => s.progress)
  const truncated = useLocalCatalogStore((s) => s.truncated)
  const lastError = useLocalCatalogStore((s) => s.lastError)

  const indexDirectory = useLocalCatalogStore((s) => s.indexDirectory)
  const indexFileList = useLocalCatalogStore((s) => s.indexFileList)
  const refresh = useLocalCatalogStore((s) => s.refresh)
  const setFilter = useLocalCatalogStore((s) => s.setFilter)
  const resetFilter = useLocalCatalogStore((s) => s.resetFilter)
  const toggleSelect = useLocalCatalogStore((s) => s.toggleSelect)
  const clearSelection = useLocalCatalogStore((s) => s.clearSelection)
  const loadSelected = useLocalCatalogStore((s) => s.loadSelected)
  const clearCatalog = useLocalCatalogStore((s) => s.clearCatalog)

  const [open, setOpen] = useState(true)
  const [loadingMode, setLoadingMode] = useState<CatalogLoadMode | null>(null)
  const dirInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const el = dirInputRef.current
    if (!el) return
    el.setAttribute('webkitdirectory', '')
    el.setAttribute('directory', '')
  }, [])

  const facets = useMemo(() => collectCatalogFacets(entries), [entries])
  const filtered = useMemo(() => filterAndSortCatalog(entries, filter), [entries, filter])

  const selectedStructCount = useMemo(() => {
    const map = new Map(entries.map((e) => [e.path, e.kind]))
    return selectedPaths.filter((p) => map.get(p) === 'structure').length
  }, [entries, selectedPaths])

  const handlePickDirectory = async () => {
    if (!supported) {
      dirInputRef.current?.click()
      return
    }
    const res = await indexDirectory()
    if (res.ok) {
      setOpen(true)
      toast.success(tt({
        zh: `已索引 ${res.count} 个本地结构/密度图文件`,
        en: `Indexed ${res.count} local structure/map file(s)`,
      }))
    } else if (res.error && res.error !== 'Cancelled') {
      toast.error(res.error)
    }
  }

  const handleFallbackInput = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const list: CatalogFileLike[] = Array.from(files).map((f) => ({
      name: f.name,
      size: f.size,
      lastModified: f.lastModified,
      webkitRelativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath,
      text: () => f.text(),
      arrayBuffer: () => f.arrayBuffer(),
      slice: (start?: number, end?: number) => f.slice(start, end),
    }))
    const res = await indexFileList(list)
    if (res.ok) {
      setOpen(true)
      toast.success(tt({
        zh: `已扫描 ${res.count} 个本地文件`,
        en: `Indexed ${res.count} local file(s)`,
      }))
    }
    if (dirInputRef.current) dirInputRef.current.value = ''
  }

  const handleBatchLoad = async (mode: CatalogLoadMode) => {
    setLoadingMode(mode)
    try {
      const res = await loadSelected(mode)
      if (res.error) {
        toast.error(res.error)
        return
      }
      const modeLabel =
        mode === 'rmsd' ? tt({ zh: '并切换至 RMSD 对比', en: 'for RMSD matrix' })
          : mode === 'sar' ? tt({ zh: '并切换至药化 SAR', en: 'for MedChem SAR' })
            : mode === 'diff' ? tt({ zh: '并运行 3D Revision Diff', en: 'with 3D Revision Diff' })
              : ''
      toast.success(tt({
        zh: `已加载 ${res.loadedIds.length} 个结构${modeLabel ? `，${modeLabel}` : ''}`,
        en: `Loaded ${res.loadedIds.length} structure(s)${modeLabel ? ` ${modeLabel}` : ''}`,
      }))
      clearSelection()
    } finally {
      setLoadingMode(null)
    }
  }

  const hasActiveFilter =
    Boolean(filter.query.trim()) ||
    filter.kind !== 'all' ||
    Boolean(filter.ligand.trim()) ||
    filter.maxResolution !== null

  return (
    <div className="mx-3 mt-2 rounded-xl border border-border/70 bg-foreground/[0.02] p-2.5 dark:bg-white/[0.02]">
      <input
        ref={dirInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleFallbackInput(e.target.files)}
      />

      {/* 标题栏 */}
      <div className="flex items-center justify-between gap-1">
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
        >
          {open
            ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />}
          <FolderSearch className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate text-[11px] font-semibold text-foreground">
            {t({ zh: '本地结构库', en: 'Local Catalog' })}
          </span>
          {entries.length > 0 && (
            <span className="rounded-full bg-primary/12 px-1.5 py-px font-mono text-[9.5px] font-medium tabular-nums text-primary">
              {entries.length}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {status === 'ready' && supported && (
            <button
              onClick={() => void refresh()}
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-foreground"
              title={t({ zh: '刷新目录索引', en: 'Refresh folder index' })}
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          )}
          {entries.length > 0 && (
            <button
              onClick={() => clearCatalog()}
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive"
              title={t({ zh: '清空目录索引', en: 'Clear catalog index' })}
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {open && (
        <div className="mt-2 space-y-2">
          {/* 空状态或切换目录入口 */}
          {entries.length === 0 ? (
            <div className="space-y-2">
              <p className="text-[10.5px] leading-relaxed text-muted-foreground">
                {t({
                  zh: '纯本地零上传扫描目录内 PDB / mmCIF / MRC 头部（分辨率、配体、链），支持多选直达 RMSD / SAR / Diff。',
                  en: 'Zero-upload local scanner for PDB / mmCIF / MRC headers (resolution, ligands, chains) with batch load to RMSD / SAR / Diff.',
                })}
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => void handlePickDirectory()}
                  disabled={status === 'scanning'}
                  className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-[11px] font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {status === 'scanning'
                    ? t({ zh: `扫描中 ${progress.scanned}/${progress.total || '?'}…`, en: `Scanning ${progress.scanned}/${progress.total || '?'}…` })
                    : t({ zh: '索引本地文件夹', en: 'Index Folder' })}
                </button>
                {supported && (
                  <button
                    onClick={() => dirInputRef.current?.click()}
                    disabled={status === 'scanning'}
                    className="cursor-pointer rounded-lg border border-border/75 bg-card/60 px-2 py-1.5 text-[10.5px] text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
                    title={t({ zh: '通过浏览器文件选择器导入目录（兼容回退）', en: 'Pick folder via browser file input fallback' })}
                  >
                    {t({ zh: '回退', en: 'Picker' })}
                  </button>
                )}
              </div>
              {lastError && (
                <p className="text-[10px] text-destructive">{lastError}</p>
              )}
            </div>
          ) : (
            <>
              {/* 目录摘要行 */}
              <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                <span className="truncate font-mono" title={dirName ?? ''}>
                  {dirName} · {facets.structureCount} {t({ zh: '结构', en: 'struct' })}
                  {facets.mapCount > 0 ? ` · ${facets.mapCount} ${t({ zh: '图', en: 'map' })}` : ''}
                </span>
                <button
                  onClick={() => void handlePickDirectory()}
                  className="shrink-0 cursor-pointer text-[10px] text-primary hover:underline"
                >
                  {t({ zh: '换目录', en: 'Switch' })}
                </button>
              </div>

              {/* 搜索框 */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                <input
                  value={filter.query}
                  onChange={(e) => setFilter({ query: e.target.value })}
                  placeholder={t({ zh: '搜索文件名、标题、配体…', en: 'Search filename, title, ligand…' })}
                  className="h-7 w-full rounded-lg border border-border/75 bg-background pl-6.5 pr-6 text-[10.5px] text-foreground outline-none transition focus:border-primary/60"
                />
                {hasActiveFilter && (
                  <button
                    onClick={() => resetFilter()}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                    title={t({ zh: '重置筛选', en: 'Reset filters' })}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* 类型 / 分辨率 / 排序快捷条 */}
              <div className="flex flex-wrap items-center gap-1">
                {(['all', 'structure', 'map'] as const).map((k) => (
                  <button
                    key={k}
                    onClick={() => setFilter({ kind: k })}
                    className={cn(
                      'cursor-pointer rounded-md border px-1.5 py-0.5 text-[9.5px] font-medium transition',
                      filter.kind === k
                        ? 'border-primary/50 bg-primary/14 text-primary'
                        : 'border-border/65 bg-card/50 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {k === 'all'
                      ? t({ zh: '全部', en: 'All' })
                      : k === 'structure'
                        ? 'PDB/CIF'
                        : 'MRC'}
                  </button>
                ))}
                <button
                  onClick={() =>
                    setFilter({
                      maxResolution: filter.maxResolution === 2.5 ? 3.5 : filter.maxResolution === 3.5 ? null : 2.5,
                    })
                  }
                  className={cn(
                    'cursor-pointer rounded-md border px-1.5 py-0.5 font-mono text-[9.5px] transition',
                    filter.maxResolution !== null
                      ? 'border-emerald-500/50 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                      : 'border-border/65 bg-card/50 text-muted-foreground hover:text-foreground',
                  )}
                  title={t({ zh: '点击循环切换分辨率上限（≤2.5Å / ≤3.5Å / 不限）', en: 'Cycle resolution ceiling (≤2.5Å / ≤3.5Å / Any)' })}
                >
                  {filter.maxResolution !== null ? `≤${filter.maxResolution}Å` : t({ zh: '分辨率', en: 'Res' })}
                </button>
                <select
                  value={filter.sortBy}
                  onChange={(e) => {
                    const next = e.target.value as CatalogSortBy
                    setFilter({ sortBy: next, sortDir: next === 'name' || next === 'resolution' ? 'asc' : 'desc' })
                  }}
                  className="ml-auto cursor-pointer rounded-md border border-border/65 bg-background px-1 py-0.5 text-[9.5px] text-muted-foreground outline-none"
                  aria-label={t({ zh: '排序方式', en: 'Sort order' })}
                >
                  <option value="mtime">{t({ zh: '最新', en: 'Recent' })}</option>
                  <option value="resolution">{t({ zh: '分辨率', en: 'Res Å' })}</option>
                  <option value="name">{t({ zh: '名称', en: 'Name' })}</option>
                  <option value="atoms">{t({ zh: '原子数', en: 'Atoms' })}</option>
                </select>
              </div>

              {/* 高频配体分面胶囊 */}
              {facets.ligands.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {facets.ligands.slice(0, 6).map((lg) => {
                    const active = filter.ligand.toUpperCase() === lg.id
                    return (
                      <button
                        key={lg.id}
                        onClick={() => setFilter({ ligand: active ? '' : lg.id })}
                        className={cn(
                          'flex cursor-pointer items-center gap-0.5 rounded-md border px-1.5 py-px font-mono text-[9.5px] transition',
                          active
                            ? 'border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            : 'border-border/60 bg-card/50 text-muted-foreground hover:border-amber-500/40 hover:text-foreground',
                        )}
                      >
                        <FlaskConical className="h-2.5 w-2.5 text-amber-500/80" />
                        {lg.id}
                        <span className="opacity-65">({lg.count})</span>
                      </button>
                    )
                  })}
                </div>
              )}

              {/* 文件条目列表 */}
              <div className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
                {filtered.length === 0 ? (
                  <p className="py-3 text-center text-[10.5px] text-muted-foreground">
                    {t({ zh: '没有匹配筛选条件的文件', en: 'No files match current filters' })}
                  </p>
                ) : (
                  filtered.slice(0, MAX_RENDERED_ROWS).map((entry) => {
                    const checked = selectedPaths.includes(entry.path)
                    const isMap = entry.kind === 'map'
                    return (
                      <label
                        key={entry.path}
                        className={cn(
                          'flex cursor-pointer items-start gap-1.5 rounded-lg border px-2 py-1.5 transition',
                          checked
                            ? 'border-primary/50 bg-primary/8'
                            : 'border-border/60 bg-card/50 hover:border-border',
                          isMap && 'opacity-75',
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isMap || (!checked && selectedPaths.length >= CATALOG_MAX_SELECT)}
                          onChange={() => toggleSelect(entry.path)}
                          className="mt-0.5 h-3 w-3 shrink-0 accent-primary"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate font-mono text-[10.5px] font-medium text-foreground" title={entry.path}>
                              {entry.name}
                            </span>
                            {entry.resolution !== null ? (
                              <span className="shrink-0 rounded bg-emerald-500/12 px-1 py-px font-mono text-[9px] tabular-nums text-emerald-700 dark:text-emerald-300">
                                {entry.resolution.toFixed(2)}Å
                              </span>
                            ) : entry.mapDims ? (
                              <span className="shrink-0 rounded bg-sky-500/12 px-1 py-px font-mono text-[9px] tabular-nums text-sky-700 dark:text-sky-300">
                                {entry.mapDims[0]}×{entry.mapDims[1]}×{entry.mapDims[2]}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[9.5px] text-muted-foreground">
                            {entry.method && <span>{entry.method}</span>}
                            {entry.atomCount > 0 && (
                              <span className="font-mono tabular-nums">{entry.atomCount.toLocaleString()} at</span>
                            )}
                            {entry.voxelSize !== null && (
                              <span className="font-mono tabular-nums">{entry.voxelSize} Å/px</span>
                            )}
                            {entry.ligands.slice(0, 3).map((l) => (
                              <span key={l} className="rounded bg-amber-500/12 px-1 font-mono text-[9px] text-amber-700 dark:text-amber-300">
                                {l}
                              </span>
                            ))}
                          </div>
                        </div>
                      </label>
                    )
                  })
                )}
                {(filtered.length > MAX_RENDERED_ROWS || truncated) && (
                  <p className="pt-1 text-center text-[9.5px] text-muted-foreground">
                    {t({
                      zh: `显示前 ${Math.min(filtered.length, MAX_RENDERED_ROWS)} 项（共 ${filtered.length} 项匹配）`,
                      en: `Showing first ${Math.min(filtered.length, MAX_RENDERED_ROWS)} of ${filtered.length} matches`,
                    })}
                  </p>
                )}
              </div>

              {/* 多选批量联动条 */}
              {selectedStructCount > 0 && (
                <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                  <button
                    onClick={() => void handleBatchLoad('viewport')}
                    disabled={loadingMode !== null}
                    className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md bg-primary px-2 py-1 text-[10px] font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
                  >
                    <Download className="h-3 w-3" />
                    {t({ zh: `加载 (${selectedStructCount})`, en: `Load (${selectedStructCount})` })}
                  </button>
                  {selectedStructCount >= 2 && (
                    <>
                      <button
                        onClick={() => void handleBatchLoad('rmsd')}
                        disabled={loadingMode !== null}
                        className="flex cursor-pointer items-center gap-0.5 rounded-md border border-border/75 bg-card px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                        title={t({ zh: '批量加载并切至多结构 RMSD 矩阵', en: 'Load batch and open RMSD Matrix' })}
                      >
                        <Grid3x3 className="h-3 w-3" /> RMSD
                      </button>
                      <button
                        onClick={() => void handleBatchLoad('sar')}
                        disabled={loadingMode !== null}
                        className="flex cursor-pointer items-center gap-0.5 rounded-md border border-border/75 bg-card px-1.5 py-1 text-[10px] font-medium text-foreground transition hover:border-primary/50 hover:text-primary"
                        title={t({ zh: '批量加载并切至药化 SAR 工作台', en: 'Load batch and open MedChem SAR' })}
                      >
                        <FlaskConical className="h-3 w-3" /> SAR
                      </button>
                    </>
                  )}
                  {selectedStructCount === 2 && (
                    <button
                      onClick={() => void handleBatchLoad('diff')}
                      disabled={loadingMode !== null}
                      className="flex cursor-pointer items-center gap-0.5 rounded-md border border-emerald-500/50 bg-emerald-500/12 px-1.5 py-1 text-[10px] font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
                      title={t({ zh: '加载两版结构并自动运行 3D Revision Diff', en: 'Load pair and run 3D Revision Diff' })}
                    >
                      <GitCompare className="h-3 w-3" /> Diff
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

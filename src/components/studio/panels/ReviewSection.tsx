'use client'

// 3D 异步评审便签面板：创建空间锚定批注 + 状态快照飞入 + 回复串 + .molvision-review.json 导入导出
import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  GitCompare,
  Link2,
  MapPin,
  MessageSquarePlus,
  Presentation,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
} from 'lucide-react'
import { useMolStore } from '@/lib/molecular/store'
import {
  useAnnotationStore,
  type AnnotationCategory,
  type AnnotationSeverity,
} from '@/lib/molecular/annotations'
import { useAutoQcStore, type AutoQcProfile } from '@/lib/molecular/auto-qc'
import type { OodWarningCode, QcRegimeInput } from '@/lib/molecular/qc-calibration'
import { buildDeliveryBundle, isEncryptedDeliveryV2, isGzipBytes, packOfflineDeliveryV2, useDeliveryStore } from '@/lib/molecular/delivery-bundle'
import { useRevisionDiffStore } from '@/lib/molecular/revision-diff'
import {
  buildChimeraXRefinementScript,
  buildCootRefinementScript,
  useRefinementWatchStore,
  WATCH_DEFAULT_CARVE_RADIUS_A,
} from '@/lib/molecular/refinement-watch'
import { downloadTextFile } from '@/lib/molecular/agent/workflow-export'
import { copyReviewShareLinkToClipboard } from '@/lib/molecular/share-link'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

const CAT_BADGE: Record<AnnotationCategory, { zh: string; en: string; cls: string }> = {
  issue: { zh: '问题', en: 'Issue', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
  refine: { zh: '修模', en: 'Refine', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  hotspot: { zh: '热点', en: 'Hotspot', cls: 'bg-teal-500/15 text-teal-700 dark:text-teal-300' },
  approved: { zh: '通过', en: 'Approved', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
}

export function ReviewSection() {
  const { t } = useI18n()
  const activeId = useMolStore((s) => s.activeId)

  const annotations = useAnnotationStore((s) => s.annotations)
  const showPins = useAnnotationStore((s) => s.showPins)
  const reviewMode = useAnnotationStore((s) => s.reviewMode)
  const activePinId = useAnnotationStore((s) => s.activePinId)
  const authorName = useAnnotationStore((s) => s.authorName)
  const hydrate = useAnnotationStore((s) => s.hydrate)
  const setShowPins = useAnnotationStore((s) => s.setShowPins)
  const setReviewMode = useAnnotationStore((s) => s.setReviewMode)
  const setAuthorName = useAnnotationStore((s) => s.setAuthorName)
  const addPinFromCurrent = useAnnotationStore((s) => s.addPinFromCurrent)
  const promoteDraft = useAnnotationStore((s) => s.promoteDraft)
  const clearAutoQcDrafts = useAnnotationStore((s) => s.clearAutoQcDrafts)
  const toggleResolve = useAnnotationStore((s) => s.toggleResolve)
  const addReply = useAnnotationStore((s) => s.addReply)
  const removePin = useAnnotationStore((s) => s.removePin)
  const flyToPin = useAnnotationStore((s) => s.flyToPin)
  const remapPinsToActiveStructure = useAnnotationStore((s) => s.remapPinsToActiveStructure)
  const exportReviewPackage = useAnnotationStore((s) => s.exportReviewPackage)
  const importReviewPackage = useAnnotationStore((s) => s.importReviewPackage)
  const autoQcRunning = useAutoQcStore((s) => s.running)
  const autoQcReceipt = useAutoQcStore((s) => s.receipt)
  const resolutionOverrideA = useAutoQcStore((s) => s.resolutionOverrideA)
  const regimeOverride = useAutoQcStore((s) => s.regimeOverride)
  const setCalibrationOptions = useAutoQcStore((s) => s.setCalibrationOptions)
  const runAutoQcProfile = useAutoQcStore((s) => s.run)
  const clearAutoQc = useAutoQcStore((s) => s.clear)

  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<'all' | 'open' | 'resolved'>('all')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [category, setCategory] = useState<AnnotationCategory>('issue')
  const [severity, setSeverity] = useState<AnnotationSeverity>('P1')
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [aiPolishing, setAiPolishing] = useState(false)
  const [offlineExportOpen, setOfflineExportOpen] = useState(false)
  const [exportPassphrase, setExportPassphrase] = useState('')
  const [exportWatermark, setExportWatermark] = useState('')
  const [pendingEncryptedBuf, setPendingEncryptedBuf] = useState<Uint8Array | null>(null)
  const [unlockPassphrase, setUnlockPassphrase] = useState('')
  const [watchConfigOpen, setWatchConfigOpen] = useState(false)
  const importRef = useRef<HTMLInputElement>(null)
  const manualCycleRef = useRef<HTMLInputElement>(null)

  const watchStatus = useRefinementWatchStore((s) => s.status)
  const watchSupported = useRefinementWatchStore((s) => s.supported)
  const watchDirName = useRefinementWatchStore((s) => s.dirName)
  const watchHistory = useRefinementWatchStore((s) => s.history)
  const watchRedlines = useRefinementWatchStore((s) => s.redlines)
  const watchConvergenceCfg = useRefinementWatchStore((s) => s.convergenceConfig)
  const watchConvergence = useRefinementWatchStore((s) => s.convergence)
  const watchLastError = useRefinementWatchStore((s) => s.lastError)
  const latestWatchCycle = watchHistory[0] ?? null
  const latestRegressedQueue = latestWatchCycle?.regressedQueue ?? []

  useEffect(() => {
    hydrate()
  }, [hydrate])

  const openCount = annotations.filter((a) => a.status === 'open').length
  const draftCount = annotations.filter((a) => a.draft).length
  const filtered = annotations.filter((a) => (filter === 'all' ? true : a.status === filter))

  const handleAutoQc = async (profile: AutoQcProfile) => {
    if (!activeId || autoQcRunning) return
    setOpen(true)
    const rep = await runAutoQcProfile(profile)
    if (!rep) {
      setStatusMsg(t({ zh: '请先加载结构再运行 Auto-QC 预检', en: 'Load a structure before running Auto-QC' }))
      return
    }
    setStatusMsg(
      t({
        zh: `Auto-QC (${profile}) 完成：${rep.verdict.toUpperCase()} · 写入 ${rep.topIssues.length}/${rep.totalDetected} 条 Draft 证据钉（${rep.ms} ms）`,
        en: `Auto-QC (${profile}) done: ${rep.verdict.toUpperCase()} · pinned ${rep.topIssues.length}/${rep.totalDetected} Draft pins (${rep.ms} ms)`,
      }),
    )
  }

  /** v6.1-C：默认关闭的可选 AI 润色建议草稿（强制标注 AI-assisted draft，绝不修改确定性 pass/warn/fail 判定） */
  const handleAiDraftNote = async () => {
    if (!autoQcReceipt || autoQcReceipt.topIssues.length === 0 || aiPolishing) return
    setAiPolishing(true)
    try {
      const topLines = autoQcReceipt.topIssues
        .map((i, idx) => `${idx + 1}. [${i.severity}] ${i.title} @ ${i.anchorLabel} (${JSON.stringify(i.metrics)})`)
        .join('\n')
      const prompt = `Summarize concise next-step refinement or MedChem actions (max 3 bullets, no commands) for these deterministic ${autoQcReceipt.profile} Auto-QC findings on ${autoQcReceipt.structureName} (verdict=${autoQcReceipt.verdict}):\n${topLines}`
      const res = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, scene: `Auto-QC (${autoQcReceipt.profile}): ${autoQcReceipt.structureName}` }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { reply?: string; message?: string; error?: string }
      const text = (json.reply || json.message || '').trim()
      if (!text) throw new Error(json.error || 'Empty AI response')
      addPinFromCurrent({
        title: t({ zh: `[AI 草稿] ${autoQcReceipt.profile} 修改建议`, en: `[AI Draft] ${autoQcReceipt.profile} Suggestions` }),
        body: `[AI-assisted draft · does not alter ${autoQcReceipt.verdict.toUpperCase()} verdict]\n${text}`,
        category: 'refine',
        severity: 'info',
        draft: true,
        source: 'ai-draft',
        author: 'AI Draft',
      })
      setStatusMsg(t({ zh: '已生成 AI 润色建议草稿（不改变确定性判定）', en: 'Generated AI-assisted draft note (deterministic verdict unchanged)' }))
    } catch (e) {
      setStatusMsg(t({ zh: `AI 润色跳过：未配置可用模型（${e instanceof Error ? e.message : String(e)}）`, en: `AI draft skipped: no configured model (${e instanceof Error ? e.message : String(e)})` }))
    } finally {
      setAiPolishing(false)
    }
  }

  const handleAdd = () => {
    if (!activeId) return
    const pin = addPinFromCurrent({
      title: title.trim() || t({ zh: '评审位点', en: 'Review Note' }),
      body,
      category,
      severity,
    })
    if (pin) {
      setTitle('')
      setBody('')
      setOpen(true)
      setStatusMsg(t({ zh: `已锚定至 ${pin.anchorLabel} 并保存视角快照`, en: `Pinned to ${pin.anchorLabel} with camera snapshot` }))
    }
  }

  const handleExport = () => {
    const json = exportReviewPackage()
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `molvision-review-${new Date().toISOString().slice(0, 10)}.molvision-review.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  const handleExportDelivery = () => {
    const bundle = buildDeliveryBundle({ readOnly: true })
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    setStatusMsg(t({ zh: '已导出只读 3D 审阅交付包（含 Auto-QC / Diff / 3D 便签）', en: 'Exported read-only 3D delivery bundle (Auto-QC / Diff / Pins)' }))
  }

  const handleExportOfflineV2 = async () => {
    const packed = await packOfflineDeliveryV2({
      readOnly: true,
      passphrase: exportPassphrase.trim() || undefined,
      watermarkLabel: exportWatermark.trim() || undefined,
    })
    setOpen(true)
    if (!packed.ok) {
      setStatusMsg(packed.error)
      return
    }
    const copy = new Uint8Array(packed.bytes.byteLength)
    copy.set(packed.bytes)
    const blob = new Blob([copy], { type: packed.stats.encrypted ? 'application/octet-stream' : 'application/gzip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = packed.stats.encrypted
      ? `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.enc.gz`
      : `molvision-delivery-${new Date().toISOString().slice(0, 10)}.molvision-delivery.gz`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    const mb = (packed.stats.compressedBytes / (1024 * 1024)).toFixed(2)
    setOfflineExportOpen(false)
    setExportPassphrase('')
    setStatusMsg(
      t({
        zh: `已导出离线 3D 审阅包 V2（${mb} MB${packed.stats.encrypted ? ' · AES-GCM 已加密' : ''}，${packed.bundle.embeddedStructures.length} 个结构${packed.bundle.densityMap ? ' + ROI 量化密度图' : ''}）`,
        en: `Exported offline 3D review bundle V2 (${mb} MB${packed.stats.encrypted ? ' · AES-GCM encrypted' : ''}, ${packed.bundle.embeddedStructures.length} structures${packed.bundle.densityMap ? ' + ROI quantized map' : ''})`,
      }),
    )
  }

  const handleDecryptPendingV2 = async () => {
    if (!pendingEncryptedBuf || !unlockPassphrase.trim()) return
    const v2Res = await useDeliveryStore.getState().importDeliveryV2(pendingEncryptedBuf, { passphrase: unlockPassphrase })
    setOpen(true)
    if (v2Res.ok) {
      setPendingEncryptedBuf(null)
      setUnlockPassphrase('')
      setStatusMsg(
        t({
          zh: `已解密导入离线审阅包 V2（${v2Res.structureCount ?? 0} 个结构，${v2Res.pinCount ?? 0} 条便签${v2Res.mapRestored ? '，已还原 ROI 密度图' : ''}）`,
          en: `Decrypted & imported offline bundle V2 (${v2Res.structureCount ?? 0} structures, ${v2Res.pinCount ?? 0} pins${v2Res.mapRestored ? ', ROI map restored' : ''})`,
        }),
      )
    } else {
      setStatusMsg(v2Res.error ?? t({ zh: '口令错误或文件已损坏', en: 'Invalid passphrase or corrupted bundle' }))
    }
  }

  const handleImport = async (file: File) => {
    const buf = new Uint8Array(await file.arrayBuffer())
    // 自动识别 V2 加密包（MV2E）或 Gzip 离线审阅包（.molvision-delivery.gz）
    if (isEncryptedDeliveryV2(buf)) {
      setPendingEncryptedBuf(buf)
      setUnlockPassphrase('')
      setOpen(true)
      setStatusMsg(t({ zh: '检测到 AES-GCM 加密离线审阅包，请输入口令解密', en: 'Encrypted AES-GCM offline bundle detected — enter passphrase to unlock' }))
      return
    }
    if (isGzipBytes(buf) || file.name.endsWith('.gz')) {
      const v2Res = await useDeliveryStore.getState().importDeliveryV2(buf)
      setOpen(true)
      if (!v2Res.ok && v2Res.needsPassphrase) {
        setPendingEncryptedBuf(buf)
        setUnlockPassphrase('')
      }
      setStatusMsg(
        v2Res.ok
          ? t({
              zh: `已导入离线审阅包 V2（${v2Res.structureCount ?? 0} 个结构，${v2Res.pinCount ?? 0} 条便签${v2Res.mapRestored ? '，已还原 ROI 密度图' : ''}）`,
              en: `Imported offline bundle V2 (${v2Res.structureCount ?? 0} structures, ${v2Res.pinCount ?? 0} pins${v2Res.mapRestored ? ', ROI map restored' : ''})`,
            })
          : (v2Res.error ?? 'Import V2 failed'),
      )
      return
    }
    const text = new TextDecoder().decode(buf)
    // 自动识别 .molvision-delivery.json（V1 / V2）与传统 .molvision-review.json
    if (text.includes('"molvision-delivery"')) {
      if (/"version"\s*:\s*2\b/.test(text)) {
        const v2Res = await useDeliveryStore.getState().importDeliveryV2(text)
        setOpen(true)
        setStatusMsg(
          v2Res.ok
            ? t({
                zh: `已导入离线审阅包 V2（${v2Res.structureCount ?? 0} 个结构，${v2Res.pinCount ?? 0} 条便签${v2Res.mapRestored ? '，已还原 ROI 密度图' : ''}）`,
                en: `Imported offline bundle V2 (${v2Res.structureCount ?? 0} structures, ${v2Res.pinCount ?? 0} pins${v2Res.mapRestored ? ', ROI map restored' : ''})`,
              })
            : (v2Res.error ?? 'Import V2 failed'),
        )
        return
      }
      const dRes = useDeliveryStore.getState().importDeliveryJson(text)
      setOpen(true)
      setStatusMsg(dRes.ok
        ? t({ zh: `已导入只读交付包（${dRes.pinCount ?? 0} 条便签，已进入评审导览模式）`, en: `Imported delivery bundle (${dRes.pinCount ?? 0} pins; entered Review Mode)` })
        : (dRes.error ?? 'Import failed'))
      return
    }
    const res = importReviewPackage(text)
    if (res.ok) {
      setOpen(true)
      setStatusMsg(t({ zh: `已导入 ${res.count} 条 3D 评审便签`, en: `Imported ${res.count} 3D review pins` }))
    } else {
      setStatusMsg(res.error)
    }
  }

  const handleCopyReviewLink = async () => {
    const ok = await copyReviewShareLinkToClipboard()
    setOpen(true)
    setStatusMsg(
      ok
        ? t({ zh: '已复制 Review 评审链接（含 ?mode=review 与批注快照）', en: 'Copied ?mode=review share link with pins' })
        : t({ zh: '复制失败：请检查剪贴板权限或先加载结构', en: 'Copy failed: check clipboard permissions or load a structure' }),
    )
  }

  const handleRemap = () => {
    const res = remapPinsToActiveStructure()
    setOpen(true)
    if (!res) {
      setStatusMsg(t({ zh: '请先加载目标结构并至少保留 1 条批注', en: 'Load a target structure with at least 1 pin first' }))
      return
    }
    setStatusMsg(
      t({
        zh: `已重映射至 ${res.targetName}：匹配 ${res.matched}/${res.total} 条批注（已计算 Δr / ΔB）`,
        en: `Remapped to ${res.targetName}: matched ${res.matched}/${res.total} pins (Δr / ΔB updated)`,
      }),
    )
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
          <MapPin className="h-3.5 w-3.5 text-rose-500" />
          <span>{t({ zh: '3D 评审与批注', en: '3D Review & Pins' })}</span>
          {annotations.length > 0 && (
            <span className="rounded bg-rose-500/15 px-1 py-0.5 font-mono text-[9px] text-rose-700 dark:text-rose-300">
              {openCount}/{annotations.length}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          <input
            ref={importRef}
            type="file"
            accept=".json,.gz"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void handleImport(f)
              e.target.value = ''
            }}
          />
          {annotations.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => {
                  const next = !reviewMode
                  setReviewMode(next)
                  if (next && !activePinId && annotations[0]) flyToPin(annotations[0].id)
                }}
                title={t({ zh: '切换 3D 评审巡检导览模式', en: 'Toggle 3D Review Tour Mode' })}
                className={cn(
                  'rounded border p-1 transition',
                  reviewMode
                    ? 'border-rose-500/60 bg-rose-500/15 text-rose-600 dark:text-rose-300'
                    : 'border-border/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <Presentation className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyReviewLink()}
                title={t({ zh: '复制 ?mode=review 评审分享链接', en: 'Copy ?mode=review share link' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Link2 className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={handleRemap}
                disabled={!activeId}
                title={t({ zh: '重映射至当前激活结构并计算 Δr / ΔB 修订差异', en: 'Remap pins to active structure (Δr / ΔB diff)' })}
                className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                <GitCompare className="h-3 w-3" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setShowPins(!showPins)}
            title={t({ zh: '切换 3D 便签徽章显示', en: 'Toggle 3D pin badges' })}
            className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {showPins ? <Eye className="h-3 w-3 text-rose-500" /> : <EyeOff className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={handleExportDelivery}
            title={t({ zh: '导出轻量 V1 交付包 (.molvision-delivery.json)', en: 'Export lightweight V1 delivery bundle (.molvision-delivery.json)' })}
            className="rounded border border-teal-500/40 bg-teal-500/10 px-1.5 py-0.5 text-[9px] font-medium text-teal-700 hover:bg-teal-500/20 dark:text-teal-300"
          >
            {t({ zh: '交付包', en: 'Deliver' })}
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(true)
              setOfflineExportOpen((v) => !v)
            }}
            title={t({ zh: '导出 ≤15 MB 离线 3D 审阅包 V2（支持可选 AES-GCM 口令加密与只读水印）', en: 'Export ≤15 MB offline 3D review bundle V2 (optional AES-GCM encryption & read-only watermark)' })}
            className="rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
          >
            {t({ zh: '离线包', en: 'Offline' })}
          </button>
          <button
            type="button"
            onClick={() => importRef.current?.click()}
            title={t({ zh: '导入评审包、交付包或 V2 离线包 (.json / .molvision-delivery.gz)', en: 'Import review, delivery, or V2 offline bundle (.json / .gz)' })}
            className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Upload className="h-3 w-3" />
          </button>
          {annotations.length > 0 && (
            <button
              type="button"
              onClick={handleExport}
              title={t({ zh: '导出评审包 (.molvision-review.json)', en: 'Export review package' })}
              className="rounded border border-border/60 p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Download className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {open && (
        <div className="mt-2.5 space-y-2">
          {/* v7.4 离线 3D 审阅包 V2 导出选项栏（可选 AES-GCM 口令加密 + 自定义只读水印标签） */}
          {offlineExportOpen && (
            <div className="space-y-1.5 rounded-md border border-sky-500/35 bg-sky-500/5 p-2">
              <div className="flex items-center justify-between text-[9.5px] font-medium text-sky-700 dark:text-sky-300">
                <span>{t({ zh: '导出离线 3D 审阅包 V2（≤15 MB）', en: 'Export Offline 3D Bundle V2 (≤15 MB)' })}</span>
                <button
                  type="button"
                  onClick={() => setOfflineExportOpen(false)}
                  className="text-[9px] text-muted-foreground hover:text-foreground"
                >
                  {t({ zh: '收起', en: 'Hide' })}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  type="password"
                  value={exportPassphrase}
                  onChange={(e) => setExportPassphrase(e.target.value)}
                  placeholder={t({ zh: '可选 AES-GCM 加密口令', en: 'Optional AES-GCM passphrase' })}
                  className="rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] outline-none focus:border-sky-500"
                />
                <input
                  type="text"
                  value={exportWatermark}
                  onChange={(e) => setExportWatermark(e.target.value)}
                  placeholder={t({ zh: '可选只读水印标签（如课题组）', en: 'Optional watermark tag' })}
                  className="rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] outline-none focus:border-sky-500"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleExportOfflineV2()}
                className="w-full rounded bg-sky-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-sky-500"
              >
                {exportPassphrase.trim()
                  ? t({ zh: '加密并导出 .molvision-delivery.enc.gz', en: 'Encrypt & Export .molvision-delivery.enc.gz' })
                  : t({ zh: '导出 .molvision-delivery.gz', en: 'Export .molvision-delivery.gz' })}
              </button>
            </div>
          )}

          {/* v7.4 加密离线包口令解锁栏 */}
          {pendingEncryptedBuf && (
            <div className="space-y-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-2">
              <div className="text-[9.5px] font-medium text-amber-800 dark:text-amber-300">
                {t({ zh: '输入口令以解密 AES-GCM 离线审阅包', en: 'Enter passphrase to decrypt AES-GCM offline bundle' })}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="password"
                  value={unlockPassphrase}
                  onChange={(e) => setUnlockPassphrase(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void handleDecryptPendingV2() }}
                  placeholder={t({ zh: '解密口令', en: 'Passphrase' })}
                  className="flex-1 rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] outline-none focus:border-amber-500"
                />
                <button
                  type="button"
                  onClick={() => void handleDecryptPendingV2()}
                  className="rounded bg-amber-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-amber-500"
                >
                  {t({ zh: '解密导入', en: 'Decrypt' })}
                </button>
                <button
                  type="button"
                  onClick={() => { setPendingEncryptedBuf(null); setUnlockPassphrase('') }}
                  className="rounded border border-border/60 px-1.5 py-1 text-[10px] text-muted-foreground hover:text-foreground"
                >
                  {t({ zh: '取消', en: 'Cancel' })}
                </button>
              </div>
            </div>
          )}

          {/* v7.5 本地精修目录实时热监听栏（File System Access API + 非 Chromium 手动追加降级） */}
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <input
              ref={manualCycleRef}
              type="file"
              accept=".pdb,.ent,.cif,.mmcif"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) {
                  void f.text().then(async (txt) => {
                    const rec = await useRefinementWatchStore.getState().ingestManualCycle(f.name, txt)
                    setStatusMsg(
                      t({
                        zh: `已载入第 #${rec.cycle} 轮精修（${rec.fileName}${rec.delta.globalCaRmsd !== null ? ` · RMSD ${rec.delta.globalCaRmsd.toFixed(2)}Å` : ''}）`,
                        en: `Ingested cycle #${rec.cycle} (${rec.fileName}${rec.delta.globalCaRmsd !== null ? ` · RMSD ${rec.delta.globalCaRmsd.toFixed(2)}Å` : ''})`,
                      }),
                    )
                  })
                }
                e.target.value = ''
              }}
            />
            <div className="flex items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-[9.5px] font-medium text-muted-foreground">
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    latestWatchCycle?.delta.hasRedlineAlert
                      ? 'animate-pulse bg-rose-500'
                      : watchStatus === 'watching'
                        ? 'animate-pulse bg-emerald-500'
                        : watchStatus === 'paused'
                          ? 'bg-amber-500'
                          : watchStatus === 'error'
                            ? 'bg-rose-500'
                            : watchConvergence.converged
                              ? 'bg-emerald-500'
                              : 'bg-slate-400/50',
                  )}
                />
                {t({ zh: '精修目录热监听', en: 'Refinement Live Watch' })}
                {watchDirName && <span className="max-w-[90px] truncate font-mono text-[8.5px] text-foreground/80">{watchDirName}</span>}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setWatchConfigOpen((v) => !v)}
                  title={t({ zh: '配置退化红线与收敛判定阈值', en: 'Configure redline & convergence thresholds' })}
                  className={cn(
                    'rounded border p-0.5 transition',
                    watchConfigOpen
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'border-border/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <SlidersHorizontal className="h-2.5 w-2.5" />
                </button>
                {watchStatus === 'idle' || watchStatus === 'error' ? (
                  <>
                    {watchSupported && (
                      <button
                        type="button"
                        onClick={async () => {
                          const r = await useRefinementWatchStore.getState().startWatch({ loadLatestBaseline: true })
                          if (!r.ok && r.error !== 'Cancelled') setStatusMsg(r.error ?? 'Watch failed')
                          else if (r.ok) setStatusMsg(t({ zh: `已开始监听精修目录：${r.dirName}`, en: `Watching refinement folder: ${r.dirName}` }))
                        }}
                        className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                      >
                        {t({ zh: '选择目录', en: 'Watch Folder' })}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => manualCycleRef.current?.click()}
                      title={t({ zh: '手动追加下一轮精修 .pdb/.cif 并自动计算 Diff + Auto-QC Delta', en: 'Manually ingest next refinement cycle (.pdb/.cif) for Diff + Auto-QC Delta' })}
                      className="rounded border border-border/60 px-1.5 py-0.5 text-[9px] text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {t({ zh: '+ 轮次', en: '+ Cycle' })}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const st = useRefinementWatchStore.getState()
                        if (st.status === 'watching') st.pauseWatch()
                        else st.resumeWatch()
                      }}
                      className="rounded border border-border/60 px-1.5 py-0.5 text-[9px] text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      {watchStatus === 'watching' ? t({ zh: '暂停', en: 'Pause' }) : t({ zh: '继续', en: 'Resume' })}
                    </button>
                    <button
                      type="button"
                      onClick={() => useRefinementWatchStore.getState().stopWatch()}
                      className="rounded border border-rose-500/35 px-1.5 py-0.5 text-[9px] text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                    >
                      {t({ zh: '停止', en: 'Stop' })}
                    </button>
                  </>
                )}
              </div>
            </div>
            {watchLastError && (
              <div className="text-[9px] text-rose-600 dark:text-rose-400">{watchLastError}</div>
            )}

            {/* v7.7 可配置退化红线与收敛阈值栏 */}
            {watchConfigOpen && (
              <div className="grid grid-cols-2 gap-1 rounded border border-border/50 bg-background/75 p-1.5 text-[8.5px]">
                <label className="flex items-center justify-between gap-1 text-muted-foreground">
                  <span>ΔClash &gt;</span>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max="50"
                    value={watchRedlines.maxClashDelta}
                    onChange={(e) => useRefinementWatchStore.getState().setRedlines({ maxClashDelta: Number(e.target.value) })}
                    className="w-12 rounded border border-border/60 bg-background px-1 py-0.2 font-mono text-foreground"
                  />
                </label>
                <label className="flex items-center justify-between gap-1 text-muted-foreground">
                  <span>ΔRama &gt;</span>
                  <input
                    type="number"
                    step="1"
                    min="0"
                    max="20"
                    value={watchRedlines.maxRamaOutlierDelta}
                    onChange={(e) => useRefinementWatchStore.getState().setRedlines({ maxRamaOutlierDelta: Number(e.target.value) })}
                    className="w-12 rounded border border-border/60 bg-background px-1 py-0.2 font-mono text-foreground"
                  />
                </label>
                <label className="flex items-center justify-between gap-1 text-muted-foreground">
                  <span>ΔQ/RSCC &lt;</span>
                  <input
                    type="number"
                    step="0.01"
                    min="-0.5"
                    max="0"
                    value={watchRedlines.minMapFitDelta}
                    onChange={(e) => useRefinementWatchStore.getState().setRedlines({ minMapFitDelta: Number(e.target.value) })}
                    className="w-12 rounded border border-border/60 bg-background px-1 py-0.2 font-mono text-foreground"
                  />
                </label>
                <label className="flex items-center justify-between gap-1 text-muted-foreground">
                  <span>{t({ zh: '收敛 RMSD≤', en: 'Conv ≤' })}</span>
                  <input
                    type="number"
                    step="0.05"
                    min="0.01"
                    max="2.0"
                    value={watchConvergenceCfg.maxCaRmsdA}
                    onChange={(e) => useRefinementWatchStore.getState().setConvergenceConfig({ maxCaRmsdA: Number(e.target.value) })}
                    className="w-12 rounded border border-border/60 bg-background px-1 py-0.2 font-mono text-foreground"
                  />
                </label>
              </div>
            )}

            {/* v7.7 退化红线告警横幅 或 收敛就绪绿标 */}
            {latestWatchCycle?.delta.hasRedlineAlert && (
              <div className="flex items-start gap-1.5 rounded border border-rose-500/45 bg-rose-500/12 px-2 py-1 text-[9px] text-rose-700 dark:text-rose-300">
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 animate-pulse" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{t({ zh: '检测到精修退化红线越界', en: 'Refinement Regression Redline Alert' })}</div>
                  <div className="font-mono text-[8.5px]">
                    {latestWatchCycle.delta.redlineBreaches.map((b) => b.label).join(' · ')}
                  </div>
                </div>
              </div>
            )}

            {!latestWatchCycle?.delta.hasRedlineAlert && watchConvergence.converged && (
              <div className="flex items-center gap-1.5 rounded border border-emerald-500/45 bg-emerald-500/12 px-2 py-1 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{t({ zh: 'Refinement Converged · 可准备沉积', en: 'Refinement Converged · Ready for Deposition' })}</div>
                  <div className="font-mono text-[8.5px] opacity-85">{watchConvergence.reason}</div>
                </div>
              </div>
            )}

            {watchHistory.length > 0 && (
              <div className="space-y-1">
                {watchHistory.slice(0, 4).map((c) => (
                  <button
                    key={`${c.cycle}-${c.structureId}`}
                    type="button"
                    onClick={() => {
                      if (c.baseStructureId) {
                        useRevisionDiffStore.getState().run(c.baseStructureId, c.structureId)
                      }
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-1 rounded border bg-background/60 px-1.5 py-0.5 text-left text-[9px]',
                      c.delta.hasRedlineAlert
                        ? 'border-rose-500/50 hover:border-rose-500'
                        : 'border-border/40 hover:border-emerald-500/40',
                    )}
                  >
                    <span className="max-w-[115px] truncate font-mono text-foreground">
                      #{c.cycle} {c.fileName}
                    </span>
                    <span className="flex items-center gap-1 font-mono text-[8.5px]">
                      {c.delta.globalCaRmsd !== null && (
                        <span className="text-muted-foreground">{c.delta.globalCaRmsd.toFixed(2)}Å</span>
                      )}
                      {c.delta.clashscoreDelta !== null && (
                        <span className={c.delta.clashscoreDelta <= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                          ΔC {c.delta.clashscoreDelta > 0 ? '+' : ''}{c.delta.clashscoreDelta.toFixed(1)}
                        </span>
                      )}
                      {c.delta.qScoreDelta !== null && (
                        <span className={c.delta.qScoreDelta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                          ΔQ {c.delta.qScoreDelta > 0 ? '+' : ''}{c.delta.qScoreDelta.toFixed(2)}
                        </span>
                      )}
                      {c.delta.fixedHunks > 0 && (
                        <span className="text-emerald-600 dark:text-emerald-400">-{c.delta.fixedHunks}</span>
                      )}
                      {c.delta.regressedHunks > 0 && (
                        <span className="text-rose-600 dark:text-rose-400">+{c.delta.regressedHunks}</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* v7.7 Top-5 退化残基飞镜队列 + 12 Å 自动切盒 + Coot (.py) / ChimeraX (.cxc) 一键回跳 */}
            {latestRegressedQueue.length > 0 && (
              <div className="space-y-1 rounded border border-rose-500/30 bg-background/70 p-1.5">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[9px] font-semibold text-rose-700 dark:text-rose-300">
                    {t({ zh: `退化残基飞镜队列 (Top-${latestRegressedQueue.length})`, en: `Regressed Fly-To Queue (Top-${latestRegressedQueue.length})` })}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const py = buildCootRefinementScript(latestRegressedQueue, {
                          structureName: latestWatchCycle?.fileName,
                          zoneRadiusA: WATCH_DEFAULT_CARVE_RADIUS_A,
                        })
                        downloadTextFile('molvision-coot-fix-queue.py', py, 'text/x-python;charset=utf-8')
                        setStatusMsg(t({ zh: `已导出 Coot Python 精修队列脚本（${latestRegressedQueue.length} 处残基）`, en: `Exported Coot Python script (${latestRegressedQueue.length} site(s))` }))
                      }}
                      title={t({ zh: '导出整队列 Coot Python 定位/精修脚本 (.py)', en: 'Export queue as Coot Python refinement script (.py)' })}
                      className="flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.2 font-mono text-[8.5px] font-medium text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
                    >
                      <FileCode2 className="h-2.5 w-2.5" />
                      <span>Coot .py</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const cxc = buildChimeraXRefinementScript(latestRegressedQueue, {
                          structureName: latestWatchCycle?.fileName,
                          zoneRadiusA: WATCH_DEFAULT_CARVE_RADIUS_A,
                        })
                        downloadTextFile('molvision-chimerax-fix-queue.cxc', cxc, 'text/plain;charset=utf-8')
                        setStatusMsg(t({ zh: `已导出 ChimeraX 跳转队列脚本（${latestRegressedQueue.length} 处残基）`, en: `Exported ChimeraX jump script (${latestRegressedQueue.length} site(s))` }))
                      }}
                      title={t({ zh: '导出整队列 ChimeraX 跳转脚本 (.cxc)', en: 'Export queue as ChimeraX jump script (.cxc)' })}
                      className="flex items-center gap-0.5 rounded border border-indigo-500/40 bg-indigo-500/10 px-1 py-0.2 font-mono text-[8.5px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                    >
                      <FileCode2 className="h-2.5 w-2.5" />
                      <span>.cxc</span>
                    </button>
                  </div>
                </div>
                <div className="space-y-0.5">
                  {latestRegressedQueue.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-1 rounded border border-border/50 bg-muted/20 px-1.5 py-0.5 text-[8.5px]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          const res = useRefinementWatchStore.getState().flyToRegressedResidue(item)
                          setStatusMsg(
                            res.ok
                              ? t({
                                  zh: `已飞镜至退化残基 ${item.label}${res.carved ? '（已自动切出 12 Å 局部密度盒）' : ''}`,
                                  en: `Focused regressed site ${item.label}${res.carved ? ' (auto-carved 12 Å density box)' : ''}`,
                                })
                              : (res.error ?? 'Fly-to failed'),
                          )
                        }}
                        className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-rose-600 dark:hover:text-rose-300"
                        title={t({ zh: '点击飞镜居中并自动切出 12 Å 局部密度盒', en: 'Click to fly-to residue & auto-carve 12 Å density box' })}
                      >
                        <Crosshair className="h-2.5 w-2.5 shrink-0 text-rose-500" />
                        <span className="truncate font-mono font-semibold">{item.label}</span>
                        <span className="truncate text-muted-foreground">{item.summary}</span>
                      </button>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            const py = buildCootRefinementScript([item], { structureName: item.fileName })
                            downloadTextFile(`coot-${item.chainId}-${item.resSeq}.py`, py, 'text/x-python;charset=utf-8')
                            setStatusMsg(t({ zh: `已导出 ${item.label} Coot Python 片段`, en: `Exported Coot snippet for ${item.label}` }))
                          }}
                          className="rounded border border-border/60 px-1 py-0.2 font-mono text-[8px] text-muted-foreground hover:text-foreground"
                          title={t({ zh: '导出单残基 Coot .py 片段', en: 'Export single-site Coot .py snippet' })}
                        >
                          py
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const cxc = buildChimeraXRefinementScript([item], { structureName: item.fileName })
                            downloadTextFile(`chimerax-${item.chainId}-${item.resSeq}.cxc`, cxc, 'text/plain;charset=utf-8')
                            setStatusMsg(t({ zh: `已导出 ${item.label} ChimeraX .cxc 片段`, en: `Exported ChimeraX snippet for ${item.label}` }))
                          }}
                          className="rounded border border-border/60 px-1 py-0.2 font-mono text-[8px] text-muted-foreground hover:text-foreground"
                          title={t({ zh: '导出单残基 ChimeraX .cxc 片段', en: 'Export single-site ChimeraX .cxc snippet' })}
                        >
                          cxc
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* v6.1 确定性 Auto-QC 预检栏（Top-5 Draft 证据钉，不自动签核） */}
          <div className="space-y-1 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[9.5px] font-medium text-muted-foreground">
                {t({ zh: 'Auto-QC 确定性预检 (Top-5 Draft)', en: 'Auto-QC Preflight (Top-5 Drafts)' })}
              </span>
              {autoQcReceipt && (
                <span
                  className={cn(
                    'rounded px-1.5 py-0.2 font-mono text-[8.5px] font-semibold uppercase',
                    autoQcReceipt.verdict === 'pass'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : autoQcReceipt.verdict === 'warn'
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
                  )}
                >
                  {autoQcReceipt.verdict} · {autoQcReceipt.topIssues.length}
                </span>
              )}
            </div>
            {/* v7.0-A 科学基准校准微调条（分辨率 Å + 可溶/膜蛋白工况，零新增面板） */}
            <div className="flex items-center gap-1 text-[9px]">
              <label className="flex items-center gap-1 text-muted-foreground">
                <span>{t({ zh: '分辨率', en: 'Res' })}</span>
                <input
                  type="number"
                  step="0.1"
                  min="1.0"
                  max="10.0"
                  value={resolutionOverrideA ?? ''}
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    const parsed = v ? Number(v) : null
                    setCalibrationOptions({
                      resolutionOverrideA: parsed !== null && Number.isFinite(parsed) && parsed > 0 ? parsed : null,
                    })
                  }}
                  placeholder="Auto"
                  title={t({ zh: '可选全局分辨率 (Å)，留空自动取 EMDB/LocRes', en: 'Optional global resolution (Å); blank = auto EMDB/LocRes' })}
                  className="w-12 rounded border border-border/60 bg-background px-1 py-0.5 font-mono text-[9px] text-foreground outline-none focus:border-primary/60"
                />
                <span className="font-mono">Å</span>
              </label>
              <div className="ml-auto flex items-center rounded border border-border/60 bg-background p-0.5">
                {(['auto', 'soluble', 'membrane'] as QcRegimeInput[]).map((reg) => (
                  <button
                    key={reg}
                    type="button"
                    onClick={() => setCalibrationOptions({ regimeOverride: reg })}
                    className={cn(
                      'rounded px-1.5 py-0.2 text-[8.5px] transition',
                      regimeOverride === reg
                        ? 'bg-primary/15 font-medium text-primary'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {reg === 'auto'
                      ? t({ zh: '自动', en: 'Auto' })
                      : reg === 'soluble'
                        ? t({ zh: '可溶', en: 'Sol' })
                        : t({ zh: '膜蛋白', en: 'Mem' })}
                  </button>
                ))}
              </div>
            </div>
            {autoQcReceipt?.calibration && (
              <div className="flex flex-wrap items-center gap-1 rounded border border-border/50 bg-background/70 px-1.5 py-1 font-mono text-[8.5px] text-muted-foreground">
                <span>
                  {autoQcReceipt.calibration.resolutionA !== null
                    ? `${autoQcReceipt.calibration.resolutionA.toFixed(1)}Å`
                    : t({ zh: '经典阈值', en: 'Legacy' })}
                </span>
                <span>·</span>
                <span>
                  {autoQcReceipt.calibration.regime === 'membrane'
                    ? t({ zh: '膜蛋白', en: 'Membrane' })
                    : t({ zh: '可溶蛋白', en: 'Soluble' })}
                </span>
                {autoQcReceipt.calibration.expectedQScore !== null && (
                  <>
                    <span>·</span>
                    <span>ExpQ {autoQcReceipt.calibration.expectedQScore.toFixed(2)}</span>
                  </>
                )}
                <span>·</span>
                <span>Gate ≥{autoQcReceipt.calibration.warnThresholdQ.toFixed(2)}</span>
                {autoQcReceipt.calibration.oodWarnings.map((code: OodWarningCode) => (
                  <span
                    key={code}
                    className="rounded bg-amber-500/15 px-1 py-0.2 text-[8px] text-amber-700 dark:text-amber-300"
                  >
                    {code === 'low-res-regime'
                      ? t({ zh: '中低分辨', en: 'Low-Res' })
                      : code === 'very-low-res-regime'
                        ? t({ zh: '极低分辨', en: 'Very-Low-Res' })
                        : code === 'membrane-belt-attenuated'
                          ? t({ zh: '胶束带降权', en: 'Belt-Guard' })
                          : code === 'locres-heterogeneous'
                            ? t({ zh: '局部分辨差异大', en: 'LocRes-Het' })
                            : t({ zh: '无密度图', en: 'No-Map' })}
                  </span>
                ))}
              </div>
            )}
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!activeId || autoQcRunning}
                onClick={() => void handleAutoQc('cryoem')}
                className="flex-1 rounded border border-border/60 bg-background px-1.5 py-1 text-[9.5px] font-medium text-foreground/90 transition hover:border-primary/50 hover:text-primary disabled:opacity-40"
              >
                {autoQcRunning ? t({ zh: '预检中…', en: 'Running…' }) : t({ zh: 'Cryo-EM 预检', en: 'Cryo-EM QC' })}
              </button>
              <button
                type="button"
                disabled={!activeId || autoQcRunning}
                onClick={() => void handleAutoQc('medchem')}
                className="flex-1 rounded border border-border/60 bg-background px-1.5 py-1 text-[9.5px] font-medium text-foreground/90 transition hover:border-primary/50 hover:text-primary disabled:opacity-40"
              >
                {autoQcRunning ? t({ zh: '预检中…', en: 'Running…' }) : t({ zh: '药化 SAR 预检', en: 'MedChem QC' })}
              </button>
              {draftCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const n = clearAutoQcDrafts()
                    clearAutoQc()
                    setStatusMsg(t({ zh: `已清除 ${n} 条 Auto-QC 草稿便签`, en: `Cleared ${n} Auto-QC draft pins` }))
                  }}
                  title={t({ zh: '清除全部 Auto-QC 草稿便签', en: 'Clear all Auto-QC draft pins' })}
                  className="rounded border border-border/60 px-1.5 py-1 text-[9.5px] text-muted-foreground transition hover:border-rose-500/50 hover:text-rose-500"
                >
                  {t({ zh: `清草稿(${draftCount})`, en: `Clear(${draftCount})` })}
                </button>
              )}
            </div>
            {autoQcReceipt && autoQcReceipt.topIssues.length > 0 && (
              <button
                type="button"
                disabled={aiPolishing}
                onClick={() => void handleAiDraftNote()}
                className="w-full rounded border border-dashed border-border/70 bg-background/60 px-2 py-0.5 text-[9px] text-muted-foreground transition hover:border-primary/50 hover:text-primary disabled:opacity-40"
              >
                {aiPolishing
                  ? t({ zh: 'AI 生成建议草稿中…', en: 'Generating AI draft…' })
                  : t({ zh: '可选：AI 润色修改建议草稿（不改判定）', en: 'Optional: AI-assisted suggestion draft (verdict unchanged)' })}
              </button>
            )}
          </div>

          {/* 新建便签表单 */}
          <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
            <div className="flex gap-1">
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t({ zh: '批注标题（自动锚定当前选区/中心）', en: 'Pin title (anchors to selection/center)' })}
                className="min-w-0 flex-1 rounded border border-border/60 bg-background px-2 py-1 text-[10.5px] outline-none focus:border-rose-500/60"
              />
              <input
                type="text"
                value={authorName}
                onChange={(e) => setAuthorName(e.target.value)}
                title={t({ zh: '评审人署名', en: 'Reviewer name' })}
                className="w-16 rounded border border-border/60 bg-background px-1.5 py-1 text-[10px] outline-none focus:border-rose-500/60"
              />
            </div>
            <textarea
              rows={2}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder={t({ zh: '评审意见、修模建议或成药性说明…', en: 'Review note, refinement suggestion…' })}
              className="w-full resize-none rounded border border-border/60 bg-background px-2 py-1 text-[10px] outline-none focus:border-rose-500/60"
            />
            <div className="flex items-center justify-between gap-1">
              <div className="flex gap-1">
                {(['issue', 'refine', 'hotspot', 'approved'] as AnnotationCategory[]).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    className={cn(
                      'rounded px-1.5 py-0.5 text-[9px] font-medium transition',
                      category === cat ? CAT_BADGE[cat].cls + ' ring-1 ring-current' : 'bg-muted/60 text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t(CAT_BADGE[cat])}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value as AnnotationSeverity)}
                  className="rounded border border-border/60 bg-background px-1 py-0.5 font-mono text-[9px]"
                >
                  <option value="P0">P0</option>
                  <option value="P1">P1</option>
                  <option value="info">Info</option>
                </select>
                <button
                  type="button"
                  disabled={!activeId}
                  onClick={handleAdd}
                  className={cn(
                    'flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-medium transition',
                    activeId
                      ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300'
                      : 'cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/60',
                  )}
                >
                  <MessageSquarePlus className="h-2.5 w-2.5" />
                  {t({ zh: '钉住', en: 'Pin' })}
                </button>
              </div>
            </div>
          </div>

          {statusMsg && (
            <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[9.5px] text-emerald-700 dark:text-emerald-300">
              {statusMsg}
            </div>
          )}

          {/* 状态筛选 */}
          {annotations.length > 0 && (
            <div className="flex gap-1 rounded border border-border/60 bg-muted/30 p-0.5 text-[9.5px]">
              {(['all', 'open', 'resolved'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFilter(f)}
                  className={cn(
                    'flex-1 rounded py-0.5 font-medium transition',
                    filter === f ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {f === 'all'
                    ? t({ zh: `全部 (${annotations.length})`, en: `All (${annotations.length})` })
                    : f === 'open'
                      ? t({ zh: `待解决 (${openCount})`, en: `Open (${openCount})` })
                      : t({ zh: `已解决 (${annotations.length - openCount})`, en: `Resolved (${annotations.length - openCount})` })}
                </button>
              ))}
            </div>
          )}

          {/* 批注列表 */}
          <div className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
            {filtered.map((a) => {
              const num = annotations.findIndex((x) => x.id === a.id) + 1
              const isAct = activePinId === a.id
              return (
                <div
                  key={a.id}
                  className={cn(
                    'rounded border bg-background/70 p-2 transition',
                    a.draft && 'border-dashed border-amber-500/60 bg-amber-500/5',
                    isAct ? 'border-rose-500/60 ring-1 ring-rose-500/30' : !a.draft && 'border-border/60',
                    a.status === 'resolved' && 'opacity-70',
                  )}
                >
                  <div className="flex items-start justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => flyToPin(a.id)}
                      className="min-w-0 flex-1 text-left"
                      title={t({ zh: '点击飞入该批注的 3D 视角与切层快照', en: 'Click to fly to saved 3D camera & slab snapshot' })}
                    >
                      <div className="flex items-center gap-1 text-[10.5px] font-semibold text-foreground">
                        <span className="font-mono text-rose-500">#{num}</span>
                        <span className="truncate">{a.title}</span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[8.5px]">
                        {a.draft && (
                          <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1 py-0.2 font-mono font-semibold text-amber-700 dark:text-amber-300">
                            {t({ zh: '草稿', en: 'Draft' })}
                          </span>
                        )}
                        <span className={cn('rounded px-1 py-0.2 font-medium', CAT_BADGE[a.category].cls)}>
                          {t(CAT_BADGE[a.category])}
                        </span>
                        <span className="rounded bg-muted px-1 py-0.2 font-mono text-muted-foreground">{a.severity}</span>
                        <span className="font-mono text-muted-foreground">{a.anchorLabel}</span>
                        {a.revisionDelta && (
                          <span
                            title={a.revisionDelta.targetName}
                            className={cn(
                              'rounded px-1 py-0.2 font-mono',
                              !a.revisionDelta.matched
                                ? 'bg-muted text-muted-foreground'
                                : a.revisionDelta.shiftA > 1.0
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
                            )}
                          >
                            {a.revisionDelta.matched
                              ? `Δr ${a.revisionDelta.shiftA.toFixed(2)}Å${a.revisionDelta.deltaB != null ? ` · ΔB ${a.revisionDelta.deltaB >= 0 ? '+' : ''}${a.revisionDelta.deltaB.toFixed(1)}` : ''}`
                              : t({ zh: '未匹配', en: 'Unmatched' })}
                          </span>
                        )}
                      </div>
                    </button>

                    <div className="flex items-center gap-0.5">
                      {a.draft && (
                        <button
                          type="button"
                          onClick={() => promoteDraft(a.id)}
                          title={t({ zh: '确认该 Auto-QC 草稿并转为正式待解决批注', en: 'Confirm Auto-QC draft into open review pin' })}
                          className="rounded border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 text-[8.5px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                        >
                          {t({ zh: '确认', en: 'Confirm' })}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => toggleResolve(a.id)}
                        title={a.status === 'open' ? t({ zh: '标记已解决', en: 'Mark resolved' }) : t({ zh: '重新打开', en: 'Reopen' })}
                        className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-emerald-600"
                      >
                        {a.status === 'resolved' ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" /> : <Circle className="h-3.5 w-3.5" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => removePin(a.id)}
                        title={t({ zh: '删除批注', en: 'Delete pin' })}
                        className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-rose-500"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  {a.thumbnail && (
                    <button
                      type="button"
                      onClick={() => flyToPin(a.id)}
                      className="mt-1.5 block w-full overflow-hidden rounded border border-border/50 bg-black/20 hover:border-rose-500/50"
                      title={t({ zh: '点击缩略图飞入该视角', en: 'Click thumbnail to fly to view' })}
                    >
                      <img src={a.thumbnail} alt={a.title} className="h-20 w-full object-cover" />
                    </button>
                  )}
                  {a.body && <p className="mt-1 whitespace-pre-wrap text-[10px] text-foreground/85">{a.body}</p>}
                  <div className="mt-1 text-[8.5px] text-muted-foreground">
                    {a.author} · {a.createdAt}
                  </div>

                  {/* 回复串 */}
                  {a.replies.length > 0 && (
                    <div className="mt-1.5 space-y-1 border-l-2 border-border pl-2">
                      {a.replies.map((r) => (
                        <div key={r.id} className="text-[9.5px]">
                          <span className="font-medium text-foreground">{r.author}: </span>
                          <span className="text-foreground/85">{r.text}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="mt-1.5 flex gap-1">
                    <input
                      type="text"
                      value={replyDrafts[a.id] ?? ''}
                      onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [a.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (replyDrafts[a.id] ?? '').trim()) {
                          addReply(a.id, replyDrafts[a.id])
                          setReplyDrafts((prev) => ({ ...prev, [a.id]: '' }))
                        }
                      }}
                      placeholder={t({ zh: '回复…', en: 'Reply…' })}
                      className="min-w-0 flex-1 rounded border border-border/50 bg-muted/20 px-1.5 py-0.5 text-[9.5px] outline-none focus:border-rose-500/50"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (!(replyDrafts[a.id] ?? '').trim()) return
                        addReply(a.id, replyDrafts[a.id])
                        setReplyDrafts((prev) => ({ ...prev, [a.id]: '' }))
                      }}
                      className="rounded border border-border/60 px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Send className="h-2.5 w-2.5" />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

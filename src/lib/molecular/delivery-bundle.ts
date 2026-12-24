// MolVision v6.3-B 一键只读 3D 审阅交付包（.molvision-delivery.json）与专家签收回执引擎（零外部依赖）
import { create } from 'zustand'
import { useMolStore } from './store'
import { useAnnotationStore, type ReviewAnnotation } from './annotations'
import { useAutoQcStore, type AutoQcReceiptV1 } from './auto-qc'
import { useRevisionDiffStore, type RevisionDiffReport } from './revision-diff'

export type SignOffDecision = 'approved' | 'changes-requested'

export interface DeliverySignOffReceiptV1 {
  format: 'molvision-signoff'
  version: 1
  signedAt: string
  reviewer: string
  decision: SignOffDecision
  comment: string
  projectTitle: string
  autoQcVerdict: 'pass' | 'warn' | 'fail' | null
  diffSummary: {
    baseName: string
    headName: string
    globalCaRmsd: number
    regressedCount: number
    fixedCount: number
    movedCount: number
    approvedHunks: number
    totalHunks: number
  } | null
  pinStats: {
    total: number
    open: number
    resolved: number
    draftsRemaining: number
  }
}

export interface MolVisionDeliveryV1 {
  format: 'molvision-delivery'
  version: 1
  createdAt: string
  title: string
  readOnly: boolean
  structures: Array<{
    id: string
    name: string
    atoms: number
    residues: number
    chains: number
  }>
  autoQc: AutoQcReceiptV1 | null
  revisionDiff: RevisionDiffReport | null
  approvedHunkIds: string[]
  annotations: ReviewAnnotation[]
  signOff: DeliverySignOffReceiptV1 | null
}

/** 打包当前工作台为单文件只读 3D 审阅交付包（汇聚 Auto-QC + Revision Diff + 3D Pins + 签收回执） */
export function buildDeliveryBundle(opts?: { title?: string; readOnly?: boolean }): MolVisionDeliveryV1 {
  const st = useMolStore.getState()
  const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0] ?? null
  const autoQc = useAutoQcStore.getState().receipt
  const rd = useRevisionDiffStore.getState()
  const annotations = useAnnotationStore.getState().annotations
  const signOff = useDeliveryStore.getState().lastSignOff

  return {
    format: 'molvision-delivery',
    version: 1,
    createdAt: new Date().toISOString(),
    title: opts?.title || (active ? `MolVision Delivery — ${active.name}` : 'MolVision 3D Review Delivery'),
    readOnly: opts?.readOnly ?? true,
    structures: st.structures.map((s) => ({
      id: s.id,
      name: s.name,
      atoms: s.summary.atoms,
      residues: s.summary.residues,
      chains: s.summary.chains,
    })),
    autoQc,
    revisionDiff: rd.report,
    approvedHunkIds: [...rd.approvedIds],
    annotations: [...annotations],
    signOff,
  }
}

/** 严格解析并校验 .molvision-delivery.json */
export function parseDeliveryBundle(
  jsonText: string,
): { ok: true; bundle: MolVisionDeliveryV1 } | { ok: false; error: string } {
  try {
    const raw = JSON.parse(jsonText) as Partial<MolVisionDeliveryV1>
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'Invalid JSON object' }
    }
    if (raw.format !== 'molvision-delivery' || raw.version !== 1) {
      return { ok: false, error: 'Unsupported delivery bundle format or version' }
    }
    if (!Array.isArray(raw.annotations)) {
      return { ok: false, error: 'Missing annotations array in delivery bundle' }
    }
    return {
      ok: true,
      bundle: {
        format: 'molvision-delivery',
        version: 1,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
        title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'MolVision 3D Review Delivery',
        readOnly: raw.readOnly !== false,
        structures: Array.isArray(raw.structures) ? raw.structures : [],
        autoQc: raw.autoQc ?? null,
        revisionDiff: raw.revisionDiff ?? null,
        approvedHunkIds: Array.isArray(raw.approvedHunkIds) ? raw.approvedHunkIds : [],
        annotations: raw.annotations,
        signOff: raw.signOff ?? null,
      },
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'JSON parse error' }
  }
}

/** 生成专家签收回执（汇总当前 Auto-QC 结论、Diff 核销进度与 3D Pin 统计） */
export function buildSignOffReceipt(opts: {
  reviewer: string
  decision: SignOffDecision
  comment?: string
  title?: string
}): DeliverySignOffReceiptV1 {
  const st = useMolStore.getState()
  const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0] ?? null
  const autoQc = useAutoQcStore.getState().receipt
  const rd = useRevisionDiffStore.getState()
  const pins = useAnnotationStore.getState().annotations

  return {
    format: 'molvision-signoff',
    version: 1,
    signedAt: new Date().toISOString(),
    reviewer: opts.reviewer.trim() || 'Reviewer',
    decision: opts.decision,
    comment: (opts.comment ?? '').trim(),
    projectTitle: opts.title || (active ? `MolVision Delivery — ${active.name}` : 'MolVision 3D Review Delivery'),
    autoQcVerdict: autoQc ? autoQc.verdict : null,
    diffSummary: rd.report
      ? {
          baseName: rd.report.baseName,
          headName: rd.report.headName,
          globalCaRmsd: rd.report.globalCaRmsd,
          regressedCount: rd.report.regressedCount,
          fixedCount: rd.report.fixedCount,
          movedCount: rd.report.movedCount,
          approvedHunks: rd.approvedIds.length,
          totalHunks: rd.report.hunks.length,
        }
      : null,
    pinStats: {
      total: pins.length,
      open: pins.filter((p) => p.status === 'open').length,
      resolved: pins.filter((p) => p.status === 'resolved').length,
      draftsRemaining: pins.filter((p) => p.draft).length,
    },
  }
}

interface DeliveryState {
  readOnlyReview: boolean
  lastSignOff: DeliverySignOffReceiptV1 | null
  setReadOnlyReview: (v: boolean) => void
  submitSignOff: (opts: { reviewer: string; decision: SignOffDecision; comment?: string; title?: string }) => DeliverySignOffReceiptV1
  importDeliveryJson: (jsonText: string) => { ok: boolean; error?: string; pinCount?: number }
  clearSignOff: () => void
}

export const useDeliveryStore = create<DeliveryState>()((set) => ({
  readOnlyReview: false,
  lastSignOff: null,

  setReadOnlyReview: (readOnlyReview) => {
    set({ readOnlyReview })
    if (readOnlyReview) {
      useAnnotationStore.getState().setReviewMode(true)
    }
  },

  submitSignOff: (opts) => {
    const receipt = buildSignOffReceipt(opts)
    set({ lastSignOff: receipt })
    return receipt
  },

  importDeliveryJson: (jsonText) => {
    const parsed = parseDeliveryBundle(jsonText)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const { bundle } = parsed

    // 1. 还原 3D 批注（走现有安全校验通道）
    if (bundle.annotations.length > 0) {
      const reviewPkg = JSON.stringify({
        format: 'molvision-review',
        version: 1,
        exportedAt: bundle.createdAt,
        annotations: bundle.annotations,
      })
      useAnnotationStore.getState().importReviewPackage(reviewPkg, 'replace')
    }
    // 2. 还原 Auto-QC 收据与 Revision Diff 报告
    if (bundle.autoQc) {
      useAutoQcStore.setState({ receipt: bundle.autoQc })
    }
    if (bundle.revisionDiff) {
      useRevisionDiffStore.setState({
        baseId: bundle.revisionDiff.baseId,
        headId: bundle.revisionDiff.headId,
        report: bundle.revisionDiff,
        approvedIds: bundle.approvedHunkIds,
      })
    }
    // 3. 切入评审导览与只读状态
    useAnnotationStore.getState().setReviewMode(true)
    set({
      readOnlyReview: bundle.readOnly,
      lastSignOff: bundle.signOff,
    })
    return { ok: true, pinCount: bundle.annotations.length }
  },

  clearSignOff: () => set({ lastSignOff: null }),
}))

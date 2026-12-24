// MolVision 浏览器端 Agent 工具集（Pi AgentTool 风格契约）：
// 每个工具带强类型 JSON Schema、executionMode 与浏览器端 execute 实现，直接操作 WebGL 场景与结构数据。
import {
  inspectStructure, getLigandContacts, querySelectionStats,
  analyzeInterface, checkGeometry, inspectPore, inspectDensityMap,
  generateLigand2DPlot, inspectPockets, compareStructures,
  simulateMutation, composeFigure, scanAlanineHotspots, scanSiteSaturation,
} from './inspect'
import { classifyCmd, execAgentCmdStructured } from './runner'
import { buildSkillDirective } from './skills'
import { findAgentSkillById, getAllAgentSkills } from './custom-skills'
import { useMolStore, engineRef, dataRegistry } from '../store'
import { useMapStore } from '../map-store'
import { evaluateMapModelFit, getActiveLocResMapData } from '../map-load'
import { useLocResStore } from '../locres'
import { useConservationStore } from '../conservation'
import { useClashStore } from '../clash-store'
import {
  computeEnsembleRmsf, computeMultiStructureRmsf, computePairwiseDca, useRmsdStore,
} from '../rmsd-profile'
import { computeStabilizingNetwork, useStabilizingNetStore } from '../stabilizing-net'
import {
  computeChainInterfacePae, computeInterDomainPae, detectAlphaFoldAccession, detectPaeDomains,
  extractPaeChains, fetchPaeForAccession, getCachedPae, PAE_DOMAIN_PALETTE, setCachedPae,
} from '../pae'
import { apiFetch } from '@/lib/api/client-fetch'

export interface MolToolResult {
  /** 返回给 LLM 的文本观察结果 */
  text: string
  /** 是否执行失败 */
  isError?: boolean
  /** 可选多模态截图（JPEG data URL，≤768px，送支持视觉的模型审视） */
  image?: string
  /** 可选缩略图（JPEG data URL，≤320px，用于前端对话气泡展示） */
  thumbnail?: string
  /** 供 UI 审计卡片展示的命令/状态元信息 */
  displayCmd?: string
  status?: 'ok' | 'error' | 'confirm' | 'blocked' | 'rejected'
  summaryOutput?: string
  /** V2-B：本次工具调用实际成功执行的原始 MolVision 命令列表（用于无损 .pml 导出与存为技能） */
  executedCommands?: string[]
}

export interface MolAgentTool {
  name: string
  label: string
  description: string
  executionMode: 'sequential' | 'parallel'
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<MolToolResult>
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** 单次 ReAct 运行内视口截图计数器（用于防止模型反复微调构图陷入长循环） */
let captureCountThisRun = 0
export function resetViewportCaptureCounter(): void {
  captureCountThisRun = 0
}

/** 将 WebGL 截图缩放压缩为指定最大宽度的 JPEG data URL */
async function shrinkViewportImage(dataUrl: string, maxW: number): Promise<string> {
  const img = new Image()
  img.src = dataUrl
  await new Promise<void>((res, rej) => {
    img.onload = () => res()
    img.onerror = () => rej(new Error('Failed to decode viewport screenshot'))
  })
  const scale = Math.min(1, maxW / Math.max(1, img.width))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(img.width * scale))
  c.height = Math.max(1, Math.round(img.height * scale))
  const ctx = c.getContext('2d')
  if (!ctx) return dataUrl
  ctx.drawImage(img, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.72)
}

/** 等待动态挂载的 WebGL 引擎就位（防止欢迎页刚 load 结构后立即执行视角命令丢失） */
async function ensureEngineIfLoaded(signal?: AbortSignal) {
  if (!useMolStore.getState().activeId || engineRef.current) return
  for (let i = 0; i < 40 && !engineRef.current; i++) {
    if (signal?.aborted) return
    await sleep(200)
  }
}

export const MOL_AGENT_TOOLS: MolAgentTool[] = [
  {
    name: 'inspect_structure',
    label: 'Inspect Structure',
    description: 'Read-only inspection of loaded structures, chain IDs, residue ranges, sequence snippets, ligand instances (including exact atom names), representations, camera distance, and H-bond stats. Call this before guessing chain IDs or ligand names.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        modelName: { type: 'string', description: 'Optional structure name to inspect (defaults to active structure).' },
        chain: { type: 'string', description: 'Optional single chain ID (e.g. "A") to focus residue range and sequence.' },
        includeLigands: { type: 'boolean', description: 'Include ligand instances and atom names (default true).' },
        maxSequenceLength: { type: 'number', description: 'Max residues in sequence preview (default 120, max 400).' },
      },
    },
    async execute(args) {
      const res = inspectStructure({
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        chain: typeof args.chain === 'string' ? args.chain : undefined,
        includeLigands: typeof args.includeLigands === 'boolean' ? args.includeLigands : true,
        maxSequenceLength: typeof args.maxSequenceLength === 'number' ? args.maxSequenceLength : undefined,
      })
      const text = JSON.stringify(res, null, 2).slice(0, 4000)
      const isError = typeof res.error === 'string'
      const chainCount = Array.isArray(res.chains) ? res.chains.length : 0
      return {
        text,
        isError,
        displayCmd: `inspect_structure(${typeof args.chain === 'string' ? `chain=${args.chain}` : (typeof args.modelName === 'string' ? args.modelName : 'active')})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(res.activeStructure ?? 'scene')} · ${chainCount} chain(s)`,
      }
    },
  },
  {
    name: 'get_ligand_contacts',
    label: 'Get Ligand Contacts',
    description: 'Compute exact geometric heavy-atom contact residues and closest atom-pair distances within cutoff Å between a ligand/source selection and target polymer selection (excludes H/D and directly bonded atom pairs, same criteria as the contacts command; read-only, zero side effects).',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        ligandExpr: { type: 'string', description: 'Source selection expression (default "ligand", e.g. "resn HEM and chain A").' },
        targetExpr: { type: 'string', description: 'Target environment selection (default "polymer").' },
        cutoff: { type: 'number', description: 'Distance cutoff in Angstroms (default 4.5, range 2.0-8.0).' },
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
        maxResidues: { type: 'number', description: 'Max ranked contact residues to return (default 20, max 40).' },
      },
    },
    async execute(args) {
      const res = getLigandContacts({
        ligandExpr: typeof args.ligandExpr === 'string' ? args.ligandExpr : undefined,
        targetExpr: typeof args.targetExpr === 'string' ? args.targetExpr : undefined,
        cutoff: typeof args.cutoff === 'number' ? args.cutoff : undefined,
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        maxResidues: typeof args.maxResidues === 'number' ? args.maxResidues : undefined,
      })
      const isError = typeof res.error === 'string'
      const lig = typeof args.ligandExpr === 'string' ? args.ligandExpr : 'ligand'
      const cut = typeof args.cutoff === 'number' ? args.cutoff : 4.5
      return {
        text: JSON.stringify(res, null, 2).slice(0, 4000),
        isError,
        displayCmd: `get_ligand_contacts(${lig}, ${cut}Å)`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(res.totalContactResidues ?? 0)} residues · ${String(res.totalContactPairs ?? 0)} pairs`,
      }
    },
  },
  {
    name: 'query_selection_stats',
    label: 'Query Selection Stats',
    description: 'Evaluate a PyMOL or ChimeraX selection expression without modifying the active selection; returns atom count, residue count, chains, element breakdown, B-factor min/mean/max, and centroid.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['expr'],
      properties: {
        expr: { type: 'string', description: 'Selection expression (e.g. "resn HEM and chain A", "b > 50", "byres(within 4.5 of ligand)").' },
      },
    },
    async execute(args) {
      const expr = typeof args.expr === 'string' ? args.expr : ''
      const res = querySelectionStats({ expr })
      const isError = typeof res.error === 'string'
      return {
        text: JSON.stringify(res, null, 2).slice(0, 2500),
        isError,
        displayCmd: `query_selection_stats(${expr})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(res.atomCount ?? 0)} atoms · ${String(res.residueCount ?? 0)} residues`,
      }
    },
  },
  {
    name: 'analyze_interface',
    label: 'Analyze Interface',
    description: 'Read-only protein-protein or domain-domain interface analysis: computes exact contact pairs, interface residues, buried surface area (ΔSASA / BSA), and top hotspot residues ranked by ΔSASA.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['exprA', 'exprB'],
      properties: {
        exprA: { type: 'string', description: 'Selection expression for side A (e.g. "chain A").' },
        exprB: { type: 'string', description: 'Selection expression for side B (e.g. "chain B").' },
        cutoff: { type: 'number', description: 'Contact distance cutoff in Å (default 4.5, range 2.0-8.0).' },
        computeSasa: { type: 'boolean', description: 'Whether to compute buried surface area ΔSASA (default true).' },
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
        maxResidues: { type: 'number', description: 'Max hotspot residues per side to return (default 15, max 30).' },
      },
    },
    async execute(args) {
      const exprA = typeof args.exprA === 'string' ? args.exprA : ''
      const exprB = typeof args.exprB === 'string' ? args.exprB : ''
      const res = analyzeInterface({
        exprA,
        exprB,
        cutoff: typeof args.cutoff === 'number' ? args.cutoff : undefined,
        computeSasa: typeof args.computeSasa === 'boolean' ? args.computeSasa : true,
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        maxResidues: typeof args.maxResidues === 'number' ? args.maxResidues : undefined,
      })
      const isError = typeof res.error === 'string'
      const bsa = res.buriedSasa as { interfaceAreaHalfSumA2?: number } | undefined
      return {
        text: JSON.stringify(res, null, 2).slice(0, 4200),
        isError,
        displayCmd: `analyze_interface(${exprA} | ${exprB})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(res.contactResiduePairs ?? 0)} pairs${bsa?.interfaceAreaHalfSumA2 !== undefined ? ` · BSA ${bsa.interfaceAreaHalfSumA2} Å²` : ''}`,
      }
    },
  },
  {
    name: 'check_geometry',
    label: 'Check Ramachandran Geometry',
    description: 'Read-only Ramachandran backbone dihedral (φ/ψ) validation: returns favored/allowed/outlier percentages and exact outlier residue list (chain, resName, resSeq, phi, psi).',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
        chain: { type: 'string', description: 'Optional chain ID filter (e.g. "A").' },
        maxOutliers: { type: 'number', description: 'Max outlier residues to return (default 25, max 50).' },
      },
    },
    async execute(args) {
      const res = checkGeometry({
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        chain: typeof args.chain === 'string' ? args.chain : undefined,
        maxOutliers: typeof args.maxOutliers === 'number' ? args.maxOutliers : undefined,
      })
      const isError = typeof res.error === 'string'
      const fav = res.favored as { percent?: number } | undefined
      const out = res.outliers as { count?: number } | undefined
      return {
        text: JSON.stringify(res, null, 2).slice(0, 3500),
        isError,
        displayCmd: `check_geometry(${typeof args.chain === 'string' ? `chain=${args.chain}` : 'all'})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `favored ${fav?.percent ?? 0}% · ${out?.count ?? 0} outlier(s)`,
      }
    },
  },
  {
    name: 'inspect_pore',
    label: 'Inspect Channel Pore',
    description: 'Read-only HOLE-style transmembrane/ion-channel pore profile analysis: returns bottleneck constriction radius (Å), HOLE permeability class, axis method, transmembrane waist zone, and top constriction-lining residues.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
        maxR: { type: 'number', description: 'Radius cap in Å (default 8, range 3-20).' },
        samples: { type: 'number', description: 'Axial sample count (default 96, range 24-240).' },
      },
    },
    async execute(args) {
      const res = inspectPore({
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        maxR: typeof args.maxR === 'number' ? args.maxR : undefined,
        samples: typeof args.samples === 'number' ? args.samples : undefined,
      })
      const isError = typeof res.error === 'string'
      return {
        text: JSON.stringify(res, null, 2).slice(0, 3500),
        isError,
        displayCmd: `inspect_pore(${typeof args.modelName === 'string' ? args.modelName : 'active'})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `min radius ${String(res.constrictionRadiusAngstrom ?? '?')} Å (${String(res.axisMethod ?? 'pca')})`,
      }
    },
  },
  {
    name: 'inspect_density_map',
    label: 'Inspect Density Map',
    description: 'Read-only inspection of the currently loaded cryo-EM or X-ray electron density map (2Fo-Fc / Fo-Fc / MRC): returns sigma isolevel, mode, visibility, voxel size, grid dimensions, and density stats.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {},
    },
    async execute() {
      const res = inspectDensityMap()
      const loaded = res.loaded === true
      return {
        text: JSON.stringify(res, null, 2).slice(0, 2000),
        isError: false,
        displayCmd: 'inspect_density_map()',
        status: 'ok',
        summaryOutput: loaded
          ? `${String(res.name ?? 'map')} · ${String(res.isoSigma ?? '?')}σ (${String(res.mode ?? '')})`
          : String(res.statusMessage ?? 'No density map loaded'),
      }
    },
  },
  {
    name: 'fetch_pdb_metadata',
    label: 'Fetch RCSB PDB Metadata',
    description: 'Fetch authoritative structural metadata from RCSB PDB (title, experimental method, resolution, release date, primary citation, polymer chains with UniProt accessions, and non-polymer ligands).',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['pdbId'],
      properties: {
        pdbId: { type: 'string', description: '4-character RCSB PDB ID (e.g. "4HHB", "7BV2").' },
      },
    },
    async execute(args, signal) {
      const pdbId = typeof args.pdbId === 'string' ? args.pdbId.trim().toUpperCase() : ''
      if (!pdbId) return { text: 'Error: pdbId is required.', isError: true, displayCmd: 'fetch_pdb_metadata()', status: 'error' }
      const res = await apiFetch(`/api/agent/bio?source=pdb&id=${encodeURIComponent(pdbId)}`, { signal })
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as Record<string, unknown>
      const isError = !res.ok || typeof data.error === 'string'
      return {
        text: JSON.stringify(data, null, 2).slice(0, 4200),
        isError,
        displayCmd: `fetch_pdb_metadata(${pdbId})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(data.error ?? `HTTP ${res.status}`)
          : `${pdbId}${data.resolutionAngstrom ? ` · ${data.resolutionAngstrom} Å` : ''} · ${String(data.title ?? '').slice(0, 60)}`,
      }
    },
  },
  {
    name: 'fetch_uniprot_features',
    label: 'Fetch UniProt Features',
    description: 'Fetch protein function summary, subcellular localization, linked PDB structures, and exact residue positions for functional features (Active site, Binding site, Metal binding, Transmembrane, Domain, Natural variant, Mutagenesis) from UniProt.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['accession'],
      properties: {
        accession: { type: 'string', description: 'UniProt accession or entry name (e.g. "P69905", "P00533", "HBA_HUMAN").' },
        featureTypes: {
          type: 'string',
          description: 'Optional comma-separated feature types to filter (e.g. "Active site,Binding site,Natural variant,Mutagenesis,Transmembrane").',
        },
      },
    },
    async execute(args, signal) {
      const acc = typeof args.accession === 'string' ? args.accession.trim() : ''
      if (!acc) return { text: 'Error: accession is required.', isError: true, displayCmd: 'fetch_uniprot_features()', status: 'error' }
      const ft = typeof args.featureTypes === 'string' && args.featureTypes.trim()
        ? `&featureTypes=${encodeURIComponent(args.featureTypes.trim())}`
        : ''
      const res = await apiFetch(`/api/agent/bio?source=uniprot&id=${encodeURIComponent(acc)}${ft}`, { signal })
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as Record<string, unknown>
      const isError = !res.ok || typeof data.error === 'string'
      return {
        text: JSON.stringify(data, null, 2).slice(0, 4200),
        isError,
        displayCmd: `fetch_uniprot_features(${acc})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(data.error ?? `HTTP ${res.status}`)
          : `${String(data.accession ?? acc)} · ${String(data.totalMatchingFeatures ?? 0)} features`,
      }
    },
  },
  {
    name: 'fetch_alphafold_info',
    label: 'Fetch AlphaFold DB Info',
    description: 'Fetch AlphaFold DB predicted structure metadata for a UniProt accession (global pLDDT score, confidence fractions, sequence length, version, and ready-to-run "load AF-<UNIPROT>" command).',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['accession'],
      properties: {
        accession: { type: 'string', description: 'UniProt accession (e.g. "P69905", "P00533", or "AF-P69905").' },
      },
    },
    async execute(args, signal) {
      const acc = typeof args.accession === 'string' ? args.accession.trim() : ''
      if (!acc) return { text: 'Error: accession is required.', isError: true, displayCmd: 'fetch_alphafold_info()', status: 'error' }
      const res = await apiFetch(`/api/agent/bio?source=alphafold&id=${encodeURIComponent(acc)}`, { signal })
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as Record<string, unknown>
      const isError = !res.ok || typeof data.error === 'string'
      return {
        text: JSON.stringify(data, null, 2).slice(0, 3200),
        isError,
        displayCmd: `fetch_alphafold_info(${acc})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(data.error ?? `HTTP ${res.status}`)
          : `${String(data.entryId ?? acc)}${data.globalMetricPlddt != null ? ` · pLDDT ${data.globalMetricPlddt}` : ''}`,
      }
    },
  },
  {
    name: 'analyze_pae_domains',
    label: 'Analyze PAE Domains',
    description: 'Fetch (or reuse cached) AlphaFold PAE matrix for the active structure, segment rigid structural domains along the diagonal, compute intra-domain and inter-domain mean PAE (Å), and return exact residue ranges plus ready-to-run "pae color" / "pae zoom" commands.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        accession: { type: 'string', description: 'Optional UniProt / AlphaFold accession override (e.g. "P00533" or "AF-P00533"). Auto-detected from active structure if omitted.' },
        threshold: { type: 'number', description: 'Max cross-PAE threshold in Å for merging residues into a domain (default 6.5, range 2–20).' },
        minLength: { type: 'number', description: 'Minimum domain length in residues (default 22, range 8–200).' },
      },
    },
    async execute(args) {
      const store = useMolStore.getState()
      const activeId = store.activeId
      if (!activeId) {
        return { text: 'Error: No active structure loaded. Load an AlphaFold model first (e.g. load AF-P00533).', isError: true, displayCmd: 'analyze_pae_domains()', status: 'error' }
      }
      const entry = store.structures.find(s => s.id === activeId)
      const data = dataRegistry.get(activeId)
      if (!entry || !data) {
        return { text: 'Error: Active structure data unavailable.', isError: true, displayCmd: 'analyze_pae_domains()', status: 'error' }
      }

      const accOverride = typeof args.accession === 'string' && args.accession.trim() ? args.accession.trim() : null
      const threshold = typeof args.threshold === 'number' && Number.isFinite(args.threshold)
        ? Math.max(2, Math.min(20, args.threshold))
        : 6.5
      const minLength = typeof args.minLength === 'number' && Number.isFinite(args.minLength)
        ? Math.round(Math.max(8, Math.min(200, args.minLength)))
        : 22

      let mat = accOverride ? null : getCachedPae(activeId)
      if (!mat) {
        const acc = accOverride ?? detectAlphaFoldAccession(entry.name, entry.meta.pdbId ?? undefined)
        if (!acc) {
          return {
            text: 'Error: Could not detect an AlphaFold UniProt accession from the active structure. Pass accession explicitly (e.g. accession="P00533") or upload a local PAE JSON in the Analysis panel.',
            isError: true,
            displayCmd: 'analyze_pae_domains()',
            status: 'error',
          }
        }
        try {
          mat = await fetchPaeForAccession(acc)
          setCachedPae(activeId, mat)
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          return { text: `Error: ${msg}`, isError: true, displayCmd: `analyze_pae_domains(${acc})`, status: 'error', summaryOutput: msg }
        }
      }

      const polymerResidues: number[] = []
      for (let ri = 0; ri < data.residues.length; ri++) {
        if (data.residues[ri].polymer) polymerResidues.push(ri)
      }

      const rawDomains = detectPaeDomains(mat, threshold, minLength)
      const domains = rawDomains.map((d, idx) => {
        const rStart = data.residues[polymerResidues[Math.max(0, d.start)]]
        const rEnd = data.residues[polymerResidues[Math.min(polymerResidues.length - 1, d.end)]]
        const chain = rStart?.chainId ?? 'A'
        const startRes = rStart?.resSeq ?? (d.start + 1)
        const endRes = rEnd?.resSeq ?? (d.end + 1)
        return {
          domain: `D${idx + 1}`,
          chain,
          residueRange: rStart && rEnd && rStart.chainId !== rEnd.chainId
            ? `${rStart.chainId}:${startRes}-${rEnd.chainId}:${endRes}`
            : `${chain}:${startRes}-${endRes}`,
          length: d.end - d.start + 1,
          meanIntraPae: Number(d.meanPae.toFixed(2)),
          colorHex: PAE_DOMAIN_PALETTE[idx % PAE_DOMAIN_PALETTE.length],
          selectExpr: rStart && rEnd && rStart.chainId === rEnd.chainId
            ? `chain ${chain} and resi ${startRes}-${endRes}`
            : `resi ${startRes}-${endRes}`,
        }
      })
      const interDomainPae = computeInterDomainPae(mat, rawDomains)
      const structureChainIds = polymerResidues.map(ri => data.residues[ri]?.chainId || 'A')
      const chainSpans = extractPaeChains(mat, structureChainIds)
      const chainInterfaces = chainSpans.length >= 2
        ? computeChainInterfacePae(mat, chainSpans).map(ci => ({
          pair: `${ci.chainA}↔${ci.chainB}`,
          interfacePae: ci.interfacePae,
          minPae: ci.minPae,
          meanPae: ci.meanPae,
          lowErrorPct: ci.lowErrorPct,
          confidence: ci.confidence,
        }))
        : []
      const result = {
        source: mat.source,
        matrixSize: mat.length,
        thresholdAngstrom: threshold,
        minLength,
        chainCount: chainSpans.length,
        chains: chainSpans.length >= 2 ? chainSpans.map(c => ({ chainId: c.chainId, length: c.length })) : undefined,
        chainInterfaces: chainInterfaces.length ? chainInterfaces : undefined,
        domainCount: domains.length,
        domains,
        interDomainPae,
        recommendedCommands: [
          `pae color ${threshold} ${minLength}`,
          ...domains.slice(0, 3).map((_, idx) => `pae zoom ${idx + 1} ${threshold} ${minLength}`),
        ],
      }
      return {
        text: JSON.stringify(result, null, 2).slice(0, 3800),
        isError: false,
        displayCmd: `analyze_pae_domains(${mat.source}, cutoff=${threshold}Å)`,
        status: 'ok',
        summaryOutput: `${mat.source} · ${domains.length} domain(s)`,
      }
    },
  },
  {
    name: 'fetch_emdb_info',
    label: 'Fetch EMDB Map Info',
    description: 'Fetch cryo-EM density map metadata from EMDB (resolution, reconstruction method, particle count, microscope, recommended contour level, voxel spacing, symmetry, and fitted PDB IDs).',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['emdbId'],
      properties: {
        emdbId: { type: 'string', description: 'EMDB identifier (e.g. "EMD-30210" or "30210").' },
      },
    },
    async execute(args, signal) {
      const emdbId = typeof args.emdbId === 'string' ? args.emdbId.trim() : ''
      if (!emdbId) return { text: 'Error: emdbId is required.', isError: true, displayCmd: 'fetch_emdb_info()', status: 'error' }
      const res = await apiFetch(`/api/agent/bio?source=emdb&id=${encodeURIComponent(emdbId)}`, { signal })
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as Record<string, unknown>
      const isError = !res.ok || typeof data.error === 'string'
      return {
        text: JSON.stringify(data, null, 2).slice(0, 3200),
        isError,
        displayCmd: `fetch_emdb_info(${emdbId})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(data.error ?? `HTTP ${res.status}`)
          : `${String(data.emdbId ?? emdbId)}${data.resolutionAngstrom != null ? ` · ${data.resolutionAngstrom} Å` : ''}`,
      }
    },
  },
  {
    name: 'generate_ligand_2d_plot',
    label: 'Generate 2D Ligand Interaction Plot',
    description: 'Generate a LigPlot-style 2D ligand-protein interaction SVG diagram (classifying metal coordination, salt bridges, H-bonds, π-π stacking, and hydrophobic contacts) and render it inline in chat with one-click SVG download.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        ligandExpr: { type: 'string', description: 'Ligand selection expression (default "ligand", e.g. "resn HEM and chain A").' },
        targetExpr: { type: 'string', description: 'Protein environment selection (default "polymer", e.g. "chain A and polymer").' },
        cutoff: { type: 'number', description: 'Contact distance cutoff in Å (default 4.2, range 2.5-6.0).' },
        maxResidues: { type: 'number', description: 'Max surrounding residues to plot (default 14, range 4-24).' },
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
      },
    },
    async execute(args) {
      const res = generateLigand2DPlot({
        ligandExpr: typeof args.ligandExpr === 'string' ? args.ligandExpr : undefined,
        targetExpr: typeof args.targetExpr === 'string' ? args.targetExpr : undefined,
        cutoff: typeof args.cutoff === 'number' ? args.cutoff : undefined,
        maxResidues: typeof args.maxResidues === 'number' ? args.maxResidues : undefined,
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
      })
      const isError = typeof res.error === 'string'
      const { dataUrl, ...jsonPayload } = res
      const lig = typeof args.ligandExpr === 'string' ? args.ligandExpr : 'ligand'
      return {
        text: JSON.stringify(jsonPayload, null, 2).slice(0, 4000),
        isError,
        thumbnail: !isError && typeof dataUrl === 'string' ? dataUrl : undefined,
        displayCmd: `generate_ligand_2d_plot(${lig})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(jsonPayload.totalInteractions ?? 0)} interactions · 2D SVG ready`,
      }
    },
  },
  {
    name: 'inspect_pockets',
    label: 'Detect Apo Binding Pockets',
    description: 'Scan polymer surface cavities and druggable binding pockets on apo or holo structures using 3D grid 14-ray burial (LIGSITE-style). Returns ranked pockets with volume (Å³), centroid, buriedness, hydrophobic fraction, druggability hint, lining residues, and ready-to-use selectExpr.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        modelName: { type: 'string', description: 'Optional structure name (defaults to active structure).' },
        chain: { type: 'string', description: 'Optional chain ID filter (e.g. "A") to scan a single subunit.' },
        minVolume: { type: 'number', description: 'Minimum cavity volume in Å³ (default 100, range 40-2000).' },
        maxPockets: { type: 'number', description: 'Maximum ranked pockets to return (default 5, range 1-10).' },
      },
    },
    async execute(args) {
      const res = inspectPockets({
        modelName: typeof args.modelName === 'string' ? args.modelName : undefined,
        chain: typeof args.chain === 'string' ? args.chain : undefined,
        minVolume: typeof args.minVolume === 'number' ? args.minVolume : undefined,
        maxPockets: typeof args.maxPockets === 'number' ? args.maxPockets : undefined,
      })
      const isError = typeof res.error === 'string'
      const pockets = Array.isArray(res.pockets) ? (res.pockets as Array<{ volumeAngstrom3?: number }>) : []
      return {
        text: JSON.stringify(res, null, 2).slice(0, 4200),
        isError,
        displayCmd: `inspect_pockets(${typeof args.chain === 'string' ? `chain=${args.chain}` : 'all'})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${pockets.length} pocket(s) · top ${pockets[0]?.volumeAngstrom3 ?? 0} Å³`,
      }
    },
  },
  {
    name: 'load_skill_guide',
    label: 'Load Skill Guide',
    description: 'Retrieve the standard step-by-step workflow and fixed report format for a MolVision domain skill (e.g. "ligand-pocket", "pub-figure", "interface-analysis", "hbond-network", "membrane-context").',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      required: ['skillId'],
      properties: {
        skillId: { type: 'string', description: 'Skill ID from the available skills list.' },
      },
    },
    async execute(args) {
      const id = typeof args.skillId === 'string' ? args.skillId.trim() : ''
      const skill = findAgentSkillById(id)
      if (!skill) {
        return {
          text: `Unknown skillId "${id}". Available: ${getAllAgentSkills().map(s => s.id).join(', ')}`,
          isError: true,
          displayCmd: `load_skill_guide(${id})`,
          status: 'error',
          summaryOutput: `Unknown skill "${id}"`,
        }
      }
      return {
        text: buildSkillDirective(skill),
        isError: false,
        displayCmd: `load_skill_guide(${skill.id})`,
        status: 'ok',
        summaryOutput: `${skill.name.zh} (${skill.workflow.length} steps)`,
      }
    },
  },
  {
    name: 'run_mol_command',
    label: 'Run MolVision Command',
    description: 'Execute a single MolVision PyMOL/ChimeraX command in the 3D workbench (load, isolate, preset, show, hide, color, zoom, view, hbonds, contacts, sasa, bsa, outline, ssao, ray, etc.) and return structured console output.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Single executable MolVision command string (no semicolons or comments).' },
      },
    },
    async execute(args, signal) {
      const cmd = typeof args.command === 'string' ? args.command.trim() : ''
      if (!cmd) {
        return { text: 'Error: command string is empty.', isError: true, displayCmd: '(empty)', status: 'error' }
      }
      await ensureEngineIfLoaded(signal)
      const res = await execAgentCmdStructured(cmd, { signal, maxOutputChars: 1500 })
      const isError = res.status === 'error'
      return {
        text: JSON.stringify({
          command: res.cmd,
          status: res.status,
          output: res.fullOutput || '(no output)',
          structureCount: res.structureCount,
          selectionCount: res.selectionCount,
          durationMs: res.durationMs,
        }),
        isError,
        displayCmd: res.cmd,
        status: isError ? 'error' : 'ok',
        summaryOutput: res.output || res.fullOutput.slice(0, 300) || undefined,
        executedCommands: isError ? undefined : [res.cmd],
      }
    },
  },
  {
    name: 'run_mol_commands',
    label: 'Run MolVision Command Batch',
    description: 'Execute an ordered batch of 2-8 non-destructive MolVision commands in one turn (e.g. preset, color, bg, outline, ssao, view from, deselect). Prefer this over repeated single run_mol_command calls to cut round-trips and avoid rate limits. Stops on the first error, blocked command, or command requiring user confirmation.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      required: ['commands'],
      properties: {
        commands: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered list of 1-8 executable MolVision commands (no semicolons or comments).',
        },
      },
    },
    async execute(args, signal) {
      const rawList = Array.isArray(args.commands) ? args.commands : []
      const cmds = rawList
        .map(c => (typeof c === 'string' ? c.trim() : ''))
        .filter(Boolean)
        .slice(0, 8)
      if (!cmds.length) {
        return { text: 'Error: commands array is empty.', isError: true, displayCmd: 'run_mol_commands([])', status: 'error' }
      }
      await ensureEngineIfLoaded(signal)
      const results: Array<{ command: string; status: string; output: string; durationMs?: number }> = []
      const summaryLines: string[] = []
      let stoppedReason: string | undefined
      let remaining: string[] = []
      let isError = false
      let finalStatus: MolToolResult['status'] = 'ok'

      for (let i = 0; i < cmds.length; i++) {
        if (signal?.aborted) {
          stoppedReason = 'Aborted by user.'
          remaining = cmds.slice(i)
          isError = true
          finalStatus = 'error'
          break
        }
        const cmd = cmds[i]
        const cls = classifyCmd(cmd)
        if (cls === 'blocked') {
          stoppedReason = `Command "${cmd}" is not in the assistant whitelist.`
          remaining = cmds.slice(i + 1)
          isError = true
          finalStatus = 'blocked'
          summaryLines.push(`⊘ ${cmd}: blocked`)
          break
        }
        if (cls === 'confirm') {
          stoppedReason = `Command "${cmd}" is destructive and requires explicit user confirmation. Call run_mol_command individually for it so the UI can prompt the user.`
          remaining = cmds.slice(i + 1)
          finalStatus = 'confirm'
          summaryLines.push(`! ${cmd}: needs confirmation`)
          break
        }
        const res = await execAgentCmdStructured(cmd, { signal, maxOutputChars: 800 })
        const shortOut = res.output || res.fullOutput.slice(0, 200) || '(ok)'
        results.push({
          command: res.cmd,
          status: res.status,
          output: res.fullOutput || '(no output)',
          durationMs: res.durationMs,
        })
        summaryLines.push(`${res.status === 'error' ? '✗' : '✓'} ${res.cmd}${shortOut && shortOut !== '(ok)' ? ` → ${shortOut.slice(0, 120)}` : ''}`)
        if (res.status === 'error') {
          stoppedReason = `Command "${res.cmd}" failed.`
          remaining = cmds.slice(i + 1)
          isError = true
          finalStatus = 'error'
          break
        }
      }

      const displayCmd = cmds.length <= 3
        ? cmds.join(' ; ')
        : `${cmds.slice(0, 2).join(' ; ')} … (+${cmds.length - 2})`
      return {
        text: JSON.stringify({
          executed: results.length,
          total: cmds.length,
          results,
          ...(stoppedReason ? { stoppedReason, remainingCommands: remaining } : {}),
        }).slice(0, 4200),
        isError,
        displayCmd,
        status: finalStatus,
        summaryOutput: summaryLines.join('\n').slice(0, 600) || undefined,
        executedCommands: results.filter(r => r.status === 'ok').map(r => r.command),
      }
    },
  },
  {
    name: 'capture_viewport',
    label: 'Capture Viewport',
    description: 'Capture the current 3D WebGL viewport screenshot so you can visually inspect framing, ligand visibility, contrast, outline/SSAO balance, and occlusion. Use after rendering/camera changes when visual verification helps.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        maxWidth: { type: 'number', description: 'Max image width in pixels (default 768, range 320-1024).' },
      },
    },
    async execute(args, signal) {
      // 每轮最多返回 2 张视口截图；超出后不再产出新图，避免（尤其无视觉模型的）Agent 空转烧轮次
      if (captureCountThisRun >= 2) {
        return {
          text: JSON.stringify({
            captured: false,
            captureCountThisRun,
            note: 'Visual self-check limit reached (2/2 captures this run) — no new screenshot is returned. Stop calling capture_viewport; finalize your answer now, or apply at most one final adjustment without re-capturing.',
          }),
          isError: false,
          displayCmd: 'capture_viewport(limit 2/2)',
          status: 'ok',
          summaryOutput: 'Capture limit 2/2 reached — no new screenshot; finalize now',
        }
      }
      await ensureEngineIfLoaded(signal)
      const eng = engineRef.current
      if (!eng) {
        return {
          text: 'Viewport engine is not mounted (no active 3D canvas). Load a structure first.',
          isError: true,
          displayCmd: 'capture_viewport()',
          status: 'error',
          summaryOutput: '3D viewport unavailable',
        }
      }
      // 等待相机平滑动画落位（最多 1.5s），避免截到过渡半帧
      for (let i = 0; i < 15 && eng.isCameraAnimating(); i++) {
        if (signal?.aborted) break
        await sleep(100)
      }
      const raw = eng.capture({ scale: 1 })
      if (!raw) {
        return {
          text: 'Failed to capture 3D viewport frame.',
          isError: true,
          displayCmd: 'capture_viewport()',
          status: 'error',
          summaryOutput: 'Capture failed',
        }
      }
      const maxW = Math.max(320, Math.min(1024, Number(args.maxWidth) || 768))
      const image = await shrinkViewportImage(raw, maxW)
      let thumbnail: string | undefined
      try { thumbnail = await shrinkViewportImage(image, 320) } catch { thumbnail = undefined }
      captureCountThisRun++
      const cam = eng.getCameraState()
      const dist = Math.hypot(cam.pos[0] - cam.target[0], cam.pos[1] - cam.target[1], cam.pos[2] - cam.target[2])
      const s = useMolStore.getState()
      const note = captureCountThisRun >= 2
        ? `Viewport screenshot attached (${captureCountThisRun}/2 — recommended visual self-check limit reached). If the main subject is clear and unobstructed, finish and deliver your final response now instead of iterating further.`
        : 'Viewport screenshot attached (1/2). Inspect framing, visibility, contrast, and pocket clarity.'
      return {
        text: JSON.stringify({
          captured: true,
          captureCountThisRun,
          cameraDistanceAngstrom: Number(dist.toFixed(1)),
          background: s.settings.background,
          outline: s.settings.outline ? `${s.settings.outlineStrength}/${s.settings.outlineThickness}px` : 'off',
          ssao: s.settings.ssao ? 'on' : 'off',
          note,
        }),
        isError: false,
        image,
        thumbnail,
        displayCmd: `capture_viewport(${maxW}px)`,
        status: 'ok',
        summaryOutput: `Captured #${captureCountThisRun} (${dist.toFixed(0)} Å · bg=${s.settings.background})`,
      }
    },
  },
  {
    name: 'compare_structures',
    label: 'Compare Two Structures',
    description: 'Read-only structural comparison between two loaded structures (e.g. WT vs mutant, Apo vs Holo, or AlphaFold vs crystal): computes Cα RMSD, approximate TM-score, sequence identity, exact mutations, secondary-structure changes, top conformationally divergent residues, and a ready-to-run superposeCommand + hotspotSelectExpr.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        mobileModel: { type: 'string', description: 'Optional mobile structure name (defaults to second loaded structure).' },
        refModel: { type: 'string', description: 'Optional reference structure name (defaults to active structure).' },
        mobileChain: { type: 'string', description: 'Optional chain ID on mobile structure (e.g. "A").' },
        refChain: { type: 'string', description: 'Optional chain ID on reference structure (e.g. "A").' },
        maxDiffResidues: { type: 'number', description: 'Max top divergent residues to return (default 15, range 5-30).' },
      },
    },
    async execute(args) {
      const res = compareStructures({
        mobileModel: typeof args.mobileModel === 'string' ? args.mobileModel : undefined,
        refModel: typeof args.refModel === 'string' ? args.refModel : undefined,
        mobileChain: typeof args.mobileChain === 'string' ? args.mobileChain : undefined,
        refChain: typeof args.refChain === 'string' ? args.refChain : undefined,
        maxDiffResidues: typeof args.maxDiffResidues === 'number' ? args.maxDiffResidues : undefined,
      })
      const isError = typeof res.error === 'string'
      return {
        text: JSON.stringify(res, null, 2).slice(0, 4200),
        isError,
        displayCmd: `compare_structures(${typeof args.mobileModel === 'string' ? args.mobileModel : 'mobile'} vs ${typeof args.refModel === 'string' ? args.refModel : 'ref'})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `RMSD ${String(res.caRmsdAngstrom ?? '?')} Å · TM ${String(res.tmScoreApprox ?? '?')} · ${String(res.mutationCount ?? 0)} mut(s)`,
      }
    },
  },
  {   // V3-A：点突变结构影响模拟（纯计算只读，不改动场景）
    name: 'simulate_mutation',
    label: 'Simulate Point Mutation',
    description: 'In-silico point mutation impact evaluator (read-only): builds mutant side-chain rotamers in the native backbone frame, scans 9 canonical χ1 rotamers to minimize steric clashes, compares lost/gained H-bonds, salt bridges, and metal coordination, computes ΔVolume/ΔCharge/ΔHydropathy and burial state, and returns a stability verdict plus focusCommand.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        mutation: { type: 'string', description: 'Shorthand mutation string such as "A:H58A", "H58A", or "A:HIS58ALA".' },
        chain: { type: 'string', description: 'Chain ID (e.g. "A"). Optional if encoded in mutation or single-chain.' },
        resSeq: { type: 'number', description: 'Residue sequence number (e.g. 58). Optional if encoded in mutation.' },
        toRes: { type: 'string', description: 'Target amino acid (1-letter like "A" or 3-letter like "ALA"). Optional if encoded in mutation.' },
        model: { type: 'string', description: 'Optional structure name; defaults to active structure.' },
      },
    },
    async execute(args) {
      const res = simulateMutation({
        model: typeof args.model === 'string' ? args.model : undefined,
        chain: typeof args.chain === 'string' ? args.chain : undefined,
        resSeq: typeof args.resSeq === 'number' ? args.resSeq : undefined,
        toRes: typeof args.toRes === 'string' ? args.toRes : undefined,
        mutation: typeof args.mutation === 'string' ? args.mutation : undefined,
      })
      const isError = typeof res.error === 'string'
      const label = typeof res.mutationLabel === 'string'
        ? res.mutationLabel
        : (typeof args.mutation === 'string' ? args.mutation : `${String(args.chain ?? '')}:${String(args.resSeq ?? '')}->${String(args.toRes ?? '')}`)
      return {
        text: JSON.stringify(res, null, 2).slice(0, 4200),
        isError,
        displayCmd: `simulate_mutation(${label})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${label} · ${String(res.verdict ?? '?')} · clash=${String(res.clashCount ?? 0)}`,
      }
    },
  },
  {   // V3-B / v5：出版级多面板复合图表合成（A: 3D视口 / B: 稳定化网络或 ΔCα/RMSF 曲线或 Cryo-EM RSCC 或 PAE 热图或 2D 配体互作或 Apo 口袋 / C: 拉氏图+MolProbity / D: 量化摘要）
    name: 'compose_figure',
    label: 'Compose Publication Figure',
    description: 'Generates a publication-grade 4-panel vector SVG composite figure (Panel A: live 3D viewport render; Panel B: stabilizing interaction network intra/inter-chain stacked bar chart (S–S, salt bridge, π-π) when includeStabilizingNet=true or a network scan is cached, else per-residue ΔCα shift / Cα RMSF curve when includeRmsd=true or cached, else Cryo-EM per-chain RSCC bar chart & 5-bin histogram when includeMapFit=true or cached, else AlphaFold PAE heatmap when includePae=true or cached, else 2D LigPlot if ligand present, else Apo pocket bar chart; Panel C: Ramachandran φ/ψ plot + MolProbity Clashscore, chain breaks & cis-nonPro validation; Panel D: quantitative structural summary) and displays it inline with a downloadable SVG link. Adjust the 3D view/style BEFORE calling this tool.',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Figure main title (e.g. "Fig. 1 | Human Hemoglobin (4HHB) Heme Pocket Analysis").' },
        subtitle: { type: 'string', description: 'Optional subtitle shown under the main title.' },
        ligandExpr: { type: 'string', description: 'Optional ligand selection for Panel B 2D LigPlot (e.g. "resn HEM and chain A"). Auto-detects first ligand if omitted.' },
        targetExpr: { type: 'string', description: 'Optional receptor selection for Panel B (e.g. "chain A and polymer").' },
        includeLigand2D: { type: 'boolean', description: 'Set false to force Apo pocket bar chart in Panel B even if a ligand exists (default true).' },
        includeConservation: { type: 'boolean', description: 'Set true to render ConSurf 1–9 per-residue sequence conservation bar chart & top conserved sites in Panel B (reuses cached MSA conservation report).' },
        includeLocRes: { type: 'boolean', description: 'Set true to render Cryo-EM local resolution (Å) histogram & P5/Mean/P95 KPI in Panel B (when a local resolution map is loaded).' },
        includeStabilizingNet: { type: 'boolean', description: 'Set true to render whole-protein stabilizing interaction network (disulfide S–S, salt bridge, π-π stacking intra- vs inter-chain stacked bar chart & top pairs) in Panel B (reuses cached scan or auto-scans). Auto-enabled when a network scan is cached and no ligandExpr/includeRmsd/includeMapFit/includePae is set.' },
        includeRmsd: { type: 'boolean', description: 'Set true to render per-residue ΔCα shift / Cα RMSF conformational change curve & top switch-loop bars in Panel B (reuses cached report or auto-computes pairwise ΔCα / multi-state or ensemble RMSF). Auto-enabled when a ΔCα/RMSF report is already computed and neither ligandExpr, includeStabilizingNet, includeMapFit, nor includePae is set.' },
        compareModel: { type: 'string', description: 'Optional comparison structure name for Panel B ΔCα curve when includeRmsd=true and no cached report exists.' },
        rmsdMode: { type: 'string', enum: ['dca', 'rmsf'], description: 'Optional mode when auto-computing Panel B conformational shift curve ("dca" for pairwise ΔCα, "rmsf" for multi-structure/ensemble RMSF).' },
        includeMapFit: { type: 'boolean', description: 'Set true to render Cryo-EM per-chain RSCC bar chart & 5-bin RSCC histogram in Panel B (auto-runs map-to-model fit if a density map is loaded). Auto-enabled when map fit is already computed and neither ligandExpr, includeStabilizingNet, includeRmsd, nor includePae is set.' },
        includePae: { type: 'boolean', description: 'Set true to render the AlphaFold PAE heatmap (with multichain boundary lines, detected domain boxes, and inter-chain ipAE legend) in Panel B. Automatically enabled if PAE is already cached and no ligandExpr/includeStabilizingNet/includeRmsd/includeMapFit is given.' },
        paeAccession: { type: 'string', description: 'Optional UniProt / AlphaFold accession to auto-fetch PAE when includePae=true and PAE is not yet cached.' },
        paeThreshold: { type: 'number', description: 'Optional PAE domain cutoff in Å for Panel B dashed domain boxes (default 6.5).' },
        footnote: { type: 'string', description: 'Optional custom footnote shown in Panel D.' },
        model: { type: 'string', description: 'Optional structure name; defaults to active structure.' },
      },
    },
    async execute(args, signal) {
      let viewportImage: string | undefined
      await ensureEngineIfLoaded(signal)
      const eng = engineRef.current
      if (eng) {
        // 等待相机平滑动画落位（最多 1.5s），避免 Panel A 截到过渡半帧
        for (let i = 0; i < 15 && eng.isCameraAnimating(); i++) {
          if (signal?.aborted) break
          await sleep(100)
        }
        const raw = eng.capture({ scale: 1 })
        if (raw) {
          try { viewportImage = await shrinkViewportImage(raw, 560) } catch { viewportImage = undefined }
        }
      }

      const store = useMolStore.getState()
      const targetEntry = typeof args.model === 'string' && args.model.trim()
        ? store.structures.find(s => s.name.toLowerCase() === String(args.model).trim().toLowerCase()) ?? store.structures.find(s => s.id === store.activeId)
        : store.structures.find(s => s.id === store.activeId)
      const targetId = targetEntry?.id ?? null
      const targetData = targetId ? dataRegistry.get(targetId) ?? null : null

      // 可选序列保守性 ConSurf 面板与 Cryo-EM 局部分辨率直方图面板
      const consState = useConservationStore.getState()
      const existingCons = targetId && consState.structureId === targetId ? consState.report : null
      const wantCons = args.includeConservation === true
        || (args.includeConservation !== false && args.includeLocRes !== true && args.includeStabilizingNet !== true && args.includeRmsd !== true && args.includeMapFit !== true && args.includePae !== true && !args.ligandExpr && Boolean(existingCons))
      const conservation = wantCons ? existingCons : null

      const lrState = useLocResStore.getState()
      const lrMap = getActiveLocResMapData()
      const wantLocRes = !conservation && (args.includeLocRes === true
        || (args.includeLocRes !== false && args.includeStabilizingNet !== true && args.includeRmsd !== true && args.includeMapFit !== true && args.includePae !== true && !args.ligandExpr && lrState.active && Boolean(lrMap)))
      const locRes = wantLocRes && lrMap ? { map: lrMap, minA: lrState.minA, maxA: lrState.maxA, palette: lrState.palette } : null

      // 可选稳定化相互作用网络面板：显式 includeStabilizingNet=true 自动扫描或复用缓存；未传时若已有匹配报告且无其他显式模式则自动启用
      const netState = useStabilizingNetStore.getState()
      const existingNet = targetId && netState.report?.structureId === targetId ? netState.report : null
      const wantNet = !conservation && !locRes && (args.includeStabilizingNet === true
        || (args.includeStabilizingNet !== false && args.includeRmsd !== true && args.includeMapFit !== true && args.includePae !== true && !args.ligandExpr && Boolean(existingNet)))
      let stabilizingNet = wantNet ? existingNet : null
      if (!stabilizingNet && !conservation && !locRes && args.includeStabilizingNet === true && targetData) {
        stabilizingNet = computeStabilizingNetwork(targetData)
      }

      // 可选 ΔCα / RMSF 构象变化曲线面板
      const rmsdState = useRmsdStore.getState()
      const existingRmsd = targetId && rmsdState.report?.refStructureId === targetId ? rmsdState.report : null
      const wantRmsd = !stabilizingNet && (args.includeRmsd === true
        || (args.includeRmsd !== false && args.includeMapFit !== true && args.includePae !== true && !args.ligandExpr && Boolean(existingRmsd)))
      let rmsdReport = wantRmsd ? existingRmsd : null
      if (!rmsdReport && !stabilizingNet && args.includeRmsd === true && targetData && targetId) {
        const others = store.structures
          .filter(s => s.id !== targetId)
          .map(s => dataRegistry.get(s.id))
          .filter((d): d is NonNullable<typeof d> => Boolean(d))
        const reqMode = args.rmsdMode === 'rmsf' ? 'rmsf' : args.rmsdMode === 'dca' ? 'dca' : null
        const cmpName = typeof args.compareModel === 'string' ? args.compareModel.trim().toLowerCase() : ''
        const matchedMob = cmpName ? others.find(d => d.name.toLowerCase() === cmpName || d.name.toLowerCase().includes(cmpName)) : others[0]
        if (reqMode === 'rmsf' || (!reqMode && !matchedMob && (targetData.ensemble?.frames.length ?? 0) >= 2)) {
          if ((targetData.ensemble?.frames.length ?? 0) >= 2) {
            const r = computeEnsembleRmsf(targetData)
            if (r.ok) rmsdReport = r.report
          } else if (others.length >= 2) {
            const r = computeMultiStructureRmsf(targetData, others)
            if (r.ok) rmsdReport = r.report
          }
        } else if (matchedMob) {
          const r = computePairwiseDca(targetData, matchedMob)
          if (r.ok) rmsdReport = r.report
        } else if ((targetData.ensemble?.frames.length ?? 0) >= 2) {
          const r = computeEnsembleRmsf(targetData)
          if (r.ok) rmsdReport = r.report
        }
      }

      // 可选 Cryo-EM Map-to-Model RSCC 面板
      const mapState = useMapStore.getState()
      const existingFit = targetId && mapState.fitReport?.structureId === targetId ? mapState.fitReport : null
      const wantMapFit = !stabilizingNet && !rmsdReport && (args.includeMapFit === true
        || (args.includeMapFit !== false && args.includePae !== true && !args.ligandExpr && Boolean(existingFit)))
      let mapFitReport = wantMapFit ? existingFit : null
      if (!mapFitReport && !stabilizingNet && !rmsdReport && args.includeMapFit === true && mapState.info && targetId) {
        const evalRes = evaluateMapModelFit(targetId, { applyColor: false })
        if (evalRes.ok) mapFitReport = evalRes.report
      }

      // 可选 PAE 热图面板
      const wantPae = !stabilizingNet && !rmsdReport && !mapFitReport && (args.includePae === true
        || (args.includePae !== false && !args.ligandExpr && Boolean(targetId && getCachedPae(targetId))))

      let paeMat = targetId && wantPae ? getCachedPae(targetId) : null
      if (!paeMat && !stabilizingNet && !rmsdReport && !mapFitReport && args.includePae === true && targetEntry && targetId) {
        const acc = (typeof args.paeAccession === 'string' && args.paeAccession.trim())
          ? args.paeAccession.trim()
          : detectAlphaFoldAccession(targetEntry.name, targetEntry.meta.pdbId ?? undefined)
        if (acc) {
          try {
            paeMat = await fetchPaeForAccession(acc)
            setCachedPae(targetId, paeMat)
          } catch { /* 拉取失败时优雅回退到默认 Panel B */ }
        }
      }

      // 复用当前结构的 MolProbity 碰撞报告（若不存在则在 figure-composer 中实时计算）
      const clashState = useClashStore.getState()
      const cachedClash = targetId && clashState.report?.structureId === targetId ? clashState.report : null

      const res = composeFigure({
        model: typeof args.model === 'string' ? args.model : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
        viewportImage,
        ligandExpr: typeof args.ligandExpr === 'string' ? args.ligandExpr : undefined,
        targetExpr: typeof args.targetExpr === 'string' ? args.targetExpr : undefined,
        includeLigand2D: typeof args.includeLigand2D === 'boolean' ? args.includeLigand2D : undefined,
        conservation,
        locRes,
        stabilizingNet,
        rmsdReport,
        mapFit: mapFitReport,
        clashReport: cachedClash,
        pae: paeMat,
        paeThreshold: typeof args.paeThreshold === 'number' && Number.isFinite(args.paeThreshold) ? args.paeThreshold : undefined,
        footnote: typeof args.footnote === 'string' ? args.footnote : undefined,
      })
      const isError = Boolean(res.error)
      const modeTag = conservation
        ? '4-panel ConSurf Conservation SVG'
        : locRes
          ? '4-panel Local Resolution SVG'
          : stabilizingNet
            ? '4-panel Stabilizing Net SVG'
            : rmsdReport
          ? (rmsdReport.mode === 'rmsf' ? '4-panel RMSF SVG' : '4-panel ΔCα SVG')
          : mapFitReport
            ? '4-panel Cryo-EM RSCC SVG'
            : paeMat
              ? '4-panel PAE SVG'
              : '4-panel SVG'
      const panelBStat = stabilizingNet
        ? `Net ${String(res.summary.netTotal ?? '?')} (${String(res.summary.netInter ?? '?')} inter) · `
        : rmsdReport
          ? `${rmsdReport.mode === 'rmsf' ? 'RMSF' : 'ΔCα'} max ${String(res.summary.rmsdMax ?? '?')}Å · `
          : mapFitReport
            ? `RSCC ${String(res.summary.mapMeanRscc ?? '?')} · `
            : paeMat
              ? `PAE ${paeMat.length}×${paeMat.length} · `
              : ''
      return {
        text: JSON.stringify(res.summary, null, 2).slice(0, 3200),
        isError,
        thumbnail: res.dataUrl,
        displayCmd: `compose_figure(${typeof args.title === 'string' ? args.title.slice(0, 28) : modeTag})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `4-panel SVG ready (${panelBStat}Rama ${String(res.summary.ramaFavoredPercent ?? '?')}% · Clash ${String(res.summary.clashscore ?? '?')} · ${Math.round(Number(res.summary.svgBytes ?? 0) / 1024)} KB)`,
      }
    },
  },
  {   // V4-A：批量丙氨酸扫描与热点热图 SVG（只读，不改动场景）
    name: 'scan_alanine_hotspots',
    label: 'Alanine Scanning Hotspots',
    description: 'Batch in-silico alanine scanning (X→ALA) over a pocket, interface, or residue selection (read-only): evaluates lost metal/salt-bridge/H-bond contacts, buried core cavities, and ΔVolume for up to 60 residues, ranks critical/moderate hotspots, returns a ready-to-highlight hotspotSelectExpr, and attaches a downloadable Alanine Scanning bar/heatmap SVG.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        selection: { type: 'string', description: 'Selection expression of protein residues to scan (e.g. "byres(within 4.5 of (resn HEM and chain A)) and chain A and polymer"). Auto-detects first ligand pocket if omitted.' },
        title: { type: 'string', description: 'Optional chart title (e.g. "4HHB Chain A Heme Pocket — Alanine Scanning").' },
        maxResidues: { type: 'number', description: 'Max residues to scan (default 40, range 5-60).' },
        model: { type: 'string', description: 'Optional structure name; defaults to active structure.' },
      },
    },
    async execute(args) {
      const res = scanAlanineHotspots({
        selection: typeof args.selection === 'string' ? args.selection : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        maxResidues: typeof args.maxResidues === 'number' ? args.maxResidues : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
      })
      const isError = Boolean(res.error)
      return {
        text: JSON.stringify(res.summary, null, 2).slice(0, 4200),
        isError,
        thumbnail: res.dataUrl,
        displayCmd: `scan_alanine_hotspots(${typeof args.selection === 'string' ? args.selection.slice(0, 32) : 'auto-pocket'})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `Scanned ${String(res.summary.scannedCount ?? 0)} res · ${String(res.summary.criticalCount ?? 0)} critical · ${String(res.summary.moderateCount ?? 0)} moderate`,
      }
    },
  },
  {   // V5-B：单点 19-AA 饱和突变扫描（只读，不改动场景）
    name: 'scan_site_saturation',
    label: '19-AA Site-Saturation Scan',
    description: 'Run full 19-amino-acid site-saturation mutagenesis at a single target residue (read-only): evaluates best-rotamer vdW clashes, lost/gained H-bonds/salt-bridges/metal contacts, ΔVolume and ΔCharge for all 19 substitutions, ranks best-tolerated vs most-destabilizing mutations, and attaches a downloadable 19-AA bar-chart SVG.',
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        site: { type: 'string', description: 'Target residue shorthand such as "A:H87", "A:58", or "H58".' },
        chain: { type: 'string', description: 'Optional chain ID (e.g. "A") if not included in site.' },
        resSeq: { type: 'number', description: 'Optional residue sequence number (e.g. 87) if not included in site.' },
        title: { type: 'string', description: 'Optional chart title.' },
        model: { type: 'string', description: 'Optional structure name; defaults to active structure.' },
      },
    },
    async execute(args) {
      const res = scanSiteSaturation({
        site: typeof args.site === 'string' ? args.site : undefined,
        chain: typeof args.chain === 'string' ? args.chain : undefined,
        resSeq: typeof args.resSeq === 'number' ? args.resSeq : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
      })
      const isError = Boolean(res.error)
      return {
        text: JSON.stringify(res.summary, null, 2).slice(0, 4400),
        isError,
        thumbnail: res.dataUrl,
        displayCmd: `scan_site_saturation(${typeof args.site === 'string' ? args.site : `${String(args.chain ?? '')}:${String(args.resSeq ?? '')}`})`,
        status: isError ? 'error' : 'ok',
        summaryOutput: isError
          ? String(res.error)
          : `${String(res.summary.site ?? '')}: ${String(res.summary.toleratedCount ?? 0)} tolerated · ${String(res.summary.mildCount ?? 0)} mild · ${Number(res.summary.destabilizingClashCount ?? 0) + Number(res.summary.destabilizingHBondCavityCount ?? 0)} destabilizing`,
      }
    },
  },
]

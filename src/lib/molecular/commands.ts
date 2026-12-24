// PyMOL 风格命令行：select / show / hide / color / bg / zoom / spin / slab / label / create / map / symmetry / stereo ...
import { PRESETS, useMolStore, engineRef, dataRegistry, buildNamedMasks } from './store'
import { FIGURE_TEMPLATES, runTemplateCommands, adaptTemplateCommands, logAdaptNotes } from './figure-templates'
import { saveSession, clearSession, sessionInfo, exportSessionFile, newSession } from './session'
import { buildShareLink, copyReviewShareLinkToClipboard } from './share-link'
import { parseCssColor, COLOR_SCHEME_LABELS, type ColorScheme } from './colors'
import { hydropathy } from './chemistry'
import { REP_LABELS, type RepType } from './types'
import { useEnsembleStore } from './ensemble-store'
import { useRecordStore } from './record-store'
import { runContactAnalysis, runBuriedSasa, runCrossContactAnalysis, runCrossBuriedSasa } from './contacts'
import { runPore, clearPore, HOLE_NARROW, HOLE_MAX_GREEN } from './pore'
import { computeMutantOverlayGeometry, parseMutationShorthand, buildMutantPdbText, useMutationStore, type MutantOverlayGeometry, type MutationSimulationResult, type RotamerCandidate } from './mutation'
import { computeSurfacePotentialField } from './surface-potential'
import { computeConservationReport, writeConservationToStructure, exportConservationCsv, generateDemoHomologMsa, useConservationStore } from './conservation'
import { useLocResStore, type LocResPalette } from './locres'
import { buildSceneChimeraXScript } from './cxc-export'
import { buildScenePymolScript } from './pml-export'
import { buildStructuralAssessmentHtml } from './assessment-report'
import { analyzeWaterAndMetals, useWaterMetalStore } from './water-metal'
import { generateDemoDockingPoses, useDockingStore } from './docking'
import { analyzeGlycans, useGlycanStore } from './glycans'
import { useAnnotationStore } from './annotations'
import { useQScoreStore } from './qscore'
import { usePoreStore } from './pore-store'
import { useContactStore } from './contacts-store'
import { useSasaStore } from './sasa-store'
import { computeClashReport, exportClashCsv } from './clash'
import { useClashStore } from './clash-store'
import { computeRama } from './rama'
import { computeBfactorProfile, exportBfactorCsv, residuesToAtomIndices } from './bfactor-profile'
import { computeEnsembleRmsf, computeMultiStructureRmsf, computePairwiseDca, exportRmsdCsv, useRmsdStore, writeRmsdToStructure } from './rmsd-profile'
import { computeStabilizingNetwork, exportStabilizingNetCsv, filterStabilizingInteractions, getInteractionAtomIndices, useStabilizingNetStore } from './stabilizing-net'
import { runFitInMap, useFitInMapStore, runLocalRealSpaceFit, revertLocalRealSpaceFit } from './fit-in-map'
import { fitMembranePlane, useMembraneFitStore } from './membrane-fit'
import { annotateAntibody, useAntibodyStore } from './antibody'
import { useMultiCompareStore } from './multi-compare'
import { subsetStructure } from './parser'
import type { StructureData } from './parser'
import { structureToPdbText } from './pdbwriter'
import { textRegistry } from './text-registry'
import { evaluateSelection, maskToIndices } from './selection'
import { fetchAndComputeMap, fetchAndLoadEmdbMap, removeMap, setMapLook, setMapZoneFromIndices, clearMapZone, setMapColorZoneFromStructure, clearMapColorZone, evaluateMapModelFit, setMapFitColorMetric, clearMapFit, exportMapFitCsv, restoreBaseMapFromDiff, recomputeMapDiffNorm, updateLocalResolutionStyle, clearLocalResolutionMap } from './map-load'
import { useMapDiffStore } from './map-diff'
import { useMapStore } from './map-store'
import { MAX_BOOKMARKS, useViewsStore } from './views-store'
import { useSceneStore } from './scene-store'
import { useTourStore } from './tour-store'
import { TOURS, findTour } from './tours'
import { buildMorph, buildMultiMorph } from './morph'
import { playMovie, stopMovie, useMovieStore } from './movie'
import { buildSvgExport, downloadSvg } from './svg-export'
import { downloadDataUrl } from './image-export'
import {
  computeChainInterfacePae, computeInterDomainPae, detectAlphaFoldAccession, detectPaeDomains,
  extractPaeChains, fetchPaeForAccession, getCachedPae, PAE_DOMAIN_PALETTE, setCachedPae,
  type PaeMatrix,
} from './pae'
import { clearCmdHistory } from './cmd-history'
import { whenEngineReady } from './engine-ready'
import { toast } from 'sonner'
import { tt, loc, type DualText } from '@/i18n'

/** 数值裁剪（NaN 时取默认值） */
function clampNum(v: number, min: number, max: number, dflt: number): number {
  if (isNaN(v)) return dflt
  return Math.max(min, Math.min(max, v))
}

/** r101-a：png / ray 的透明背景关键字（任意参数位、大小写不敏感；t 为单字母速记，透明为中文别名） */
const TRANSPARENT_ARG_RE = /^(transparent|t|透明)$/i

/** PyMOL 逗号语法拆分：`show ballstick, ligand` → head='ballstick' tail='ligand'。
 *  选择表达式语法本身不含顶层逗号，首个逗号必是 <参数>, <选择> 分隔（LLM 的 PyMOL 惯性写法，实测高频）。 */
function commaSplit(rest: string): { head: string; tail: string } {
  const i = rest.indexOf(',')
  if (i === -1) return { head: rest.trim(), tail: '' }
  return { head: rest.slice(0, i).trim(), tail: rest.slice(i + 1).replace(/\s*,\s*/g, ' ').trim() }
}

/** <head> 与 <tail> 里的空格式选择拼接（空格语法与逗号语法统一后的选择表达式） */
function joinSel(head: string, tail: string): string {
  return [head, tail].filter(Boolean).join(' ').trim()
}

const REP_ALIASES: Record<string, RepType> = {
  cartoon: 'cartoon', ribbon: 'cartoon', ribbons: 'cartoon',
  putty: 'putty', 'b-factor': 'putty', bfactor: 'putty',
  ballstick: 'ballstick', 'ball&stick': 'ballstick', bs: 'ballstick',
  // ChimeraX 风格表示名兼容（atoms/ball/balls/stick/surfaces/wires）
  atoms: 'ballstick', ball: 'ballstick', balls: 'ballstick',
  sticks: 'sticks', stick: 'sticks', lines: 'lines', wire: 'lines', wires: 'lines', wireframe: 'lines',
  spacefill: 'spacefill', sphere: 'spacefill', spheres: 'spacefill', cpk: 'spacefill',
  surface: 'surface', surf: 'surface', surfaces: 'surface',
}

const SCHEME_ALIASES: Record<string, ColorScheme> = {
  element: 'element', cpk: 'element',
  // ChimeraX color byX 双词方案兼容
  byelement: 'element', bychain: 'chain', byhetero: 'element', byhet: 'element',
  chain: 'chain', spectrum: 'spectrum', rainbow: 'spectrum',
  residue: 'residue', resn: 'residue', byresidue: 'residue',
  ss: 'ss', secondary: 'ss', secstr: 'ss',
  bfactor: 'bfactor', b: 'bfactor', temp: 'bfactor',
  sasa: 'sasa', sas: 'sasa', accessibility: 'sasa',
  // r121-c：疏水性（Kyte-Doolittle）——hydrophobicity/hydropathy 全称、hydrophobic/kd 短名、
  // ChimeraX byX 双词风格兼容（byelement/bychain 同族）
  hydrophobicity: 'hydrophobicity', hydropathy: 'hydrophobicity', hydrophobic: 'hydrophobicity',
  kd: 'hydrophobicity', byhydrophobicity: 'hydrophobicity',
  // V5-A：库仑静电势（ESP）与分子亲脂势（MLP）
  esp: 'esp', electrostatic: 'esp', electrostatics: 'esp', coulombic: 'esp', apbs: 'esp', byesp: 'esp',
  mlp: 'mlp', lipophilicity: 'mlp', lipophilic: 'mlp', bymlp: 'mlp',
  uniform: 'uniform',
  pocket: 'pocket', liganddist: 'pocket',
  mapfit: 'mapfit', map_fit: 'mapfit', densityfit: 'mapfit', bymapfit: 'mapfit',
  rmsd: 'rmsd', dca: 'rmsd', rmsf: 'rmsd', shift: 'rmsd',
  conservation: 'conservation', consurf: 'conservation', conserv: 'conservation', byconservation: 'conservation',
}

/** 按残基实例分组（同一残基编号的原子归为一实例——如 4 个 HEM 各为一实例）*/
function groupInstances(data: StructureData, indices: number[]): { indices: number[]; label: string }[] {
  const byRes = new Map<number, number[]>()
  for (const i of indices) {
    const ri = data.atomResidue[i]
    const arr = byRes.get(ri)
    if (arr) arr.push(i)
    else byRes.set(ri, [i])
  }
  const out: { indices: number[]; label: string }[] = []
  for (const [ri, idxs] of byRes) {
    const res = data.residues[ri]
    out.push({ indices: idxs, label: `${res.resName}${res.resSeq}${res.chainId.trim() ? '·' + res.chainId.trim() : ''}` })
  }
  return out
}

/** 多配体兜底：挑离相机目标最近的残基实例（view from 失败时的自动单配体聚焦） */
function nearestInstance(data: StructureData, indices: number[], eng: NonNullable<typeof engineRef.current>): { indices: number[]; label: string } | null {
  const insts = groupInstances(data, indices)
  if (insts.length < 2) return insts[0] ?? null
  const t = eng.getCameraState().target
  let best: { indices: number[]; label: string } | null = null
  let bestD = Infinity
  for (const inst of insts) {
    let cx = 0, cy = 0, cz = 0
    for (const i of inst.indices) {
      cx += data.atoms.positions[i * 3]; cy += data.atoms.positions[i * 3 + 1]; cz += data.atoms.positions[i * 3 + 2]
    }
    cx /= inst.indices.length; cy /= inst.indices.length; cz /= inst.indices.length
    const d = Math.hypot(cx - t[0], cy - t[1], cz - t[2])
    if (d < bestD) { bestD = d; best = inst }
  }
  return best
}

export const COMMAND_HELP: { cmd: string; cmdEn?: string; desc: DualText; example: string; exampleEn?: string }[] = [
  { cmd: 'load|open <id>', desc: { zh: '从 RCSB 加载 PDB 结构（ChimeraX open 同义）', en: 'Load PDB structure from RCSB (ChimeraX open synonym)' }, example: 'load 4hhb · open 4hhb' },
  { cmd: 'create <名> = <选择>', cmdEn: 'create <name> = <selection>', desc: { zh: '从选择创建新对象', en: 'Create a new object from a selection' }, example: 'create pocket = within 5 of resn HEM' },
  { cmd: 'split_chains', desc: { zh: '按链组拆分为多个对象', en: 'Split into one object per chain group' }, example: 'split_chains' },
  { cmd: 'select [name=]expr', desc: { zh: '选择原子（可命名；sele=当前选择）', en: 'Select atoms (optionally named; sele = current selection)' }, example: 'select site = within 5 of resn HEM' },
  { cmd: 'spectrum count|b, [彩虹] [选择]', cmdEn: 'spectrum count|b, [rainbow] [selection]', desc: { zh: '按属性连续渐变着色（PyMOL 兼容）', en: 'Continuous property-based coloring (PyMOL compatible)' }, example: 'spectrum b, rainbow · spectrum count' },
  { cmd: 'iterate (选择), 字段…', cmdEn: 'iterate (selection), fields…', desc: { zh: '遍历选择打印原子属性（只读）', en: 'Iterate over a selection printing atom properties (read-only)' }, example: 'iterate (chain A and name CA), name resn resi b' },
  { cmd: 'alter (选择), 属性=值', cmdEn: 'alter (selection), property=value', desc: { zh: '修改原子属性（b/q/name）', en: 'Modify atom properties (b/q/name)' }, example: 'alter (resi 100-110), b=b+10' },
  { cmd: 'show <rep> [sel]', desc: { zh: '添加表示法（逗号/空格分隔皆可）', en: 'Add a representation (comma or space separated)' }, example: 'show ballstick, ligand · show cartoon protein' },
  { cmd: 'hide <rep> [sel]', desc: { zh: '移除匹配的表示法', en: 'Remove matching representations' }, example: 'hide lines' },
  { cmd: 'color <方案|颜色> [sel]', cmdEn: 'color <scheme|color> [sel]', desc: { zh: '给选择上色（pocket=配体距离渐变 · hydrophobicity=KD 疏水梯度）', en: 'Color a selection (pocket = ligand-distance gradient · hydrophobicity = KD hydropathy ramp)' }, example: 'color red chain A · color pocket · color kd' },
  { cmd: 'util cbc|cnc|ss|cbss|cbao|cbaw', desc: { zh: '实用着色（链/灰/SS卡通/元素+AO/元素+白碳）', en: 'Utility coloring (by-chain / gray / SS cartoon / element+AO / element+white-C)' }, example: 'util cbc · util cbss' },
  { cmd: 'set <项> <值>', cmdEn: 'set <setting> <value>', desc: { zh: '渲染设置（灯光/fov/质量/过渡手感 transition…）', en: 'Render settings (lighting / fov / quality / transition feel…)' }, example: 'set ambient 0.5 · set transition cinematic' },
  { cmd: 'bg <颜色>', cmdEn: 'bg <color>', desc: { zh: '设置背景色', en: 'Set background color' }, example: 'bg black' },
  { cmd: 'zoom [sel|in|out|N]', desc: { zh: '聚焦选择/推拉镜头（纯数字=ChimeraX 倍率；focus 同义）', en: 'Focus selection / dolly camera (bare number = ChimeraX magnification; focus synonym)' }, example: 'zoom ligand · zoom 2 · focus :HEM' },
  { cmd: 'turn <x|y|z> <±°>', desc: { zh: '旋转视角（x俯仰 y水平 z滚转）', en: 'Rotate view (x pitch, y yaw, z roll)' }, example: 'turn y 30 · turn x -15' },
  { cmd: 'move <x|y|z> <±Å>', desc: { zh: '平移视角（x右 y上 z推拉）', en: 'Translate view (x right, y up, z dolly)' }, example: 'move z -10 · move x 5' },
  { cmd: 'view <front|top|left|right|back|bottom|x|y|z>', desc: { zh: '正交视角预设（保持距离平滑转）', en: 'Orthographic view presets (smooth, distance preserved)' }, example: 'view top · view front' },
  { cmd: 'activate <名|编号>', cmdEn: 'activate <name|index>', desc: { zh: '切换活动结构（多结构工作流）', en: 'Switch active structure (multi-structure workflows)' }, example: 'activate 1BQL' },
  { cmd: 'disable|enable [名]', desc: { zh: '隐藏/恢复整个结构对象（缺省活动结构；morph 模板收尾清理源构象）', en: 'Hide/restore a whole structure object (defaults to the active one; morph templates clean up source conformers)' }, example: 'disable 4ake · enable m1' },
  { cmd: 'orient [sel|membrane]', desc: { zh: '主轴对齐视角（PCA）；orient membrane = 膜法线竖直（水平膜板侧视）', en: 'Principal-axis aligned view (PCA); orient membrane = membrane normal vertical (horizontal-slab side view)' }, example: 'orient chain A · orient membrane' },
  { cmd: 'get_view / set_view', desc: { zh: '视角导出/恢复（JSON）', en: 'Export/restore camera view (JSON)' }, example: 'get_view' },
  { cmd: 'view save|go|del|list…', desc: { zh: '视角书签（缩略图+平滑跳转，数字键 1-9）', en: 'View bookmarks (thumbnails + smooth jumps, number keys 1-9)' }, example: 'view save 口袋', exampleEn: 'view save pocket' },
  { cmd: 'tour [id]|stop', desc: { zh: '引导式演示场景（逐步自动操作）', en: 'Guided demo scenes (stepwise auto-operation)' }, example: 'tour quickstart' },
  { cmd: 'measure dist|angle|dihedral (选择A) (选择B)…', cmdEn: 'measure dist|angle|dihedral (selectionA) (selectionB)…', desc: { zh: '选择表达式测量（距离取最近原子对，角度/二面角取质心；3D 标注入测量面板）', en: 'Selection-expression measurements (nearest atom pair for distance, centroids for angle/dihedral; 3D labels + measurement panel)' }, example: 'measure dist (resn HEM) (within 5 of resn HEM and protein) · measure clear' },
  { cmd: 'count_atoms [expr]', desc: { zh: '统计原子数', en: 'Count atoms' }, example: 'count_atoms chain A' },
  { cmd: 'spin on|off', desc: { zh: '自动旋转', en: 'Auto rotation' }, example: 'spin on' },
  { cmd: 'rock on|off', desc: { zh: '相机摇摆（±26°）', en: 'Camera rocking (±26°)' }, example: 'rock on' },
  { cmd: 'slab <n>|move <±Å>|center|cap|off', desc: { zh: '视向切层（厚度/位置/截面封盖）', en: 'Depth clipping (thickness / position / section caps)' }, example: 'slab 20 · slab move -5 · slab cap off' },
  { cmd: 'stereo on|off', desc: { zh: '红蓝立体渲染', en: 'Red-cyan stereo rendering' }, example: 'stereo on' },
  { cmd: 'symmetry <半径Å>|off', cmdEn: 'symmetry <radius Å>|off', desc: { zh: '晶体对称伴侣（CRYST1）', en: 'Crystallographic symmetry mates (CRYST1)' }, example: 'symmetry 25' },
  { cmd: 'map fetch <id>|emdb <EMD-id> [withmodel]|dual [<低σ> <高σ>]|colorzone [chain|model]|fit [weak <σ>]|zone [<选区>]', cmdEn: 'map fetch <id>|emdb <EMD-id> [withmodel]|dual [<lowσ> <highσ>]|colorzone [chain|model]|fit [weak <σ>]|zone [<sel>]', desc: { zh: '电子密度图（SF→FFT / EMDB 拉取 / MRC；支持双层嵌套包络、colorzone 按链着色、残基拟合打分 map fit 与 zone 裁剪）', en: 'Electron density maps (SF→FFT / EMDB fetch / MRC; supports dual contours, colorzone, residue map-to-model fit scoring & zone carving)' }, example: 'load EMD-8194 withmodel · map fit · map fit weak 1.0 · map colorzone chain 4 · map dual 0.8 2.5' },
  { cmd: 'hbonds on|off [n]', desc: { zh: '氢键网络开关/距离', en: 'H-bond network toggle / distance' }, example: 'hbonds on 3.2' },
  { cmd: 'ssao on|off [r]', desc: { zh: '环境光遮蔽开关/半径', en: 'Ambient occlusion toggle / radius' }, example: 'ssao on 3' },
  { cmd: 'superpose <名> [onto <名>] [chain X to Y]', cmdEn: 'superpose <name> [onto <name>] [chain X to Y]', desc: { zh: '结构叠合（序列比对+刚体拟合，可选链对）', en: 'Structure superposition (sequence alignment + rigid-body fit, optional chain pair)' }, example: 'superpose 4HHB onto 1A3N chain A to A' },
  { cmd: 'dssp', desc: { zh: 'DSSP 重算二级结构（含无记录结构）', en: 'DSSP secondary-structure reassignment (incl. structures without records)' }, example: 'dssp' },
  { cmd: 'clash [off|hide|show|csv|<Å>] / validate [<Å>]', desc: { zh: '全模型空间碰撞（Clashscore）+ 断链/cis肽键/拉氏图 MolProbity 3D 质检', en: 'Full-model steric clash (Clashscore) + chain breaks / cis-peptide / Ramachandran MolProbity 3D validation' }, example: 'validate · clash 0.4 · clash csv · clash off' },
  { cmd: 'plddt / bfactor [select|hide|show|putty|csv|<阈值>]', desc: { zh: '残基级 AlphaFold pLDDT / B-factor 分布统计、阈值筛选、一键隐藏无序/高柔性区与 CSV 导出', en: 'Residue-level AlphaFold pLDDT / B-factor profile, threshold selection, 1-click hide disordered regions & CSV export' }, example: 'plddt · plddt hide 70 · plddt show · bfactor select 60' },
  { cmd: 'dca [<结构名>] / rmsf [select|color|csv|clear|<阈值Å>]', desc: { zh: '双结构逐残基 ΔCα 位移 / 多结构与 NMR·Morph 系综 Cα RMSF 曲线及 color rmsd 3D 构象变化着色', en: 'Pairwise per-residue ΔCα shift / multi-structure & ensemble Cα RMSF profile with color rmsd 3D mapping' }, example: 'dca 2hhb · rmsf · rmsf select 2.5 · color rmsd · rmsf csv' },
  { cmd: 'net [scan|ss|salt|pipi|intra|inter|all|sticks|csv|off]', desc: { zh: '全蛋白分子内/界面二硫键、盐桥与 π-π 堆积网络 3D 可视化、筛选与 CSV 导出（别名 disulfide/saltbridge/pipi）', en: 'Whole-protein intra/inter-chain disulfide, salt-bridge & π-π stacking 3D network, filter & CSV export' }, example: 'net · net inter · net ss · net sticks · net csv' },
  { cmd: 'fitinmap [center|reset] / map fitinmap [center|reset]', desc: { zh: 'Cryo-EM 刚体 Fit-in-Map 自动对齐精修（6-DOF 最大化平均 σ 密度，支持质心居中与一键撤销）', en: 'Cryo-EM rigid-body Fit-in-Map auto-alignment (6-DOF max mean σ, center-first & revert)' }, example: 'fitinmap · fitinmap center · fitinmap reset' },
  { cmd: 'map diff [zscore|raw|reset|status] / mapdiff', desc: { zh: '双 MRC/CCP4 密度图局部差分控制：切换 Z-score σ / Raw 模式并重算、查看状态或一键还原基础图 A', en: 'Dual MRC/CCP4 Map Diff control: switch Z-score σ / Raw mode & recompute, check status, or restore map A' }, example: 'map diff · map diff raw · map diff zscore · map diff reset' },
  { cmd: 'map locres [range <min> <max>|palette <名>|off] / locres', desc: { zh: 'Cryo-EM 局部分辨率图（Å）等值面着色控制：调整 Å 范围、切换色板（chimerax/rainbow/viridis/rdbu）或清除', en: 'Cryo-EM local resolution (Å) surface coloring control: range, palette (chimerax/rainbow/viridis/rdbu), or clear' }, example: 'locres · locres range 2.5 5.5 · locres palette rainbow · locres off' },
  { cmd: 'mutate <链:原位新> | mutate rotamer <序号> | mutate save | mutate off', desc: { zh: '原位点突变 3D 侧链与碰撞预检，支持切换 χ1 旋转异构体序号、多点组合及导出突变体 PDB', en: 'In-silico mutagenesis 3D overlay & clash check with χ1 rotamer switching and mutant PDB export' }, example: 'mutate A:H58W · mutate rotamer 2 · mutate save · mutate off' },
  { cmd: 'conservation [demo|color|conserved|variable|csv|off] / color conservation', desc: { zh: 'ConSurf 1–9 序列保守性 3D 着色：一键演示 MSA、按保守性着色、筛选高保守/高可变残基与导出 CSV', en: 'ConSurf 1–9 sequence conservation 3D mapping: demo MSA, color conservation, select conserved/variable & export CSV' }, example: 'conservation demo · color conservation · conservation conserved · conservation csv' },
  { cmd: 'cxc [文件名.cxc]', desc: { zh: '导出当前 3D 场景与 Cryo-EM 密度设置为 UCSF ChimeraX 脚本 (.cxc)', en: 'Export current 3D scene & Cryo-EM map state as a UCSF ChimeraX script (.cxc)' }, example: 'cxc · cxc figure1.cxc' },
  { cmd: 'contacts <exprA> | <exprB> [n]', desc: { zh: '界面接触检测（残基对+连线）', en: 'Interface contact detection (residue pairs + lines)' }, example: 'contacts chain A | chain B 4.0' },
  { cmd: 'interface <链A> <链B> [n]', cmdEn: 'interface <chainA> <chainB> [n]', desc: { zh: '链间界面快捷命令', en: 'Inter-chain interface shortcut' }, example: 'interface A B' },
  { cmd: 'xcontacts <A>:<expr> | <B>:<expr> [n]', desc: { zh: '跨结构接触（复合物界面，建议先 superpose）', en: 'Cross-structure contacts (complex interface; superpose first recommended)' }, example: 'xcontacts 1UBQ:chain A | 1D3Z:chain A 5.0' },
  { cmd: 'sasa [probe] [点数]', cmdEn: 'sasa [probe] [points]', desc: { zh: '溶剂可及面积计算（Shrake–Rupley）', en: 'Solvent-accessible surface area (Shrake–Rupley)' }, example: 'sasa 1.4 92' },
  { cmd: 'bsa', desc: { zh: '界面埋藏面积 ΔSASA（需 contacts A/B）', en: 'Interface buried area ΔSASA (requires contacts A/B)' }, example: 'bsa' },
  { cmd: 'xbsa', desc: { zh: '跨结构界面埋藏面积（需 xcontacts，两结构联合三路 SASA）', en: 'Cross-structure buried area (requires xcontacts; joint 3-way SASA of both structures)' }, example: 'xbsa' },
  { cmd: 'untransform [名]', cmdEn: 'untransform [name]', desc: { zh: '撤销叠合变换回原始位姿', en: 'Undo superposition transform, restore original pose' }, example: 'untransform 1D3Z' },
  { cmd: 'record start|stop', desc: { zh: '录制动画为 WebM 视频', en: 'Record animation as WebM video' }, example: 'record start' },
  { cmd: 'morph <名> = <A> <B> [帧] [norefine]', cmdEn: 'morph <name> = <A> <B> [frames] [norefine]', desc: { zh: '构象插值轨迹（自动叠合 + 键长约束/去碰撞精修）', en: 'Conformational interpolation trajectory (auto superpose + bond-length/clash refinement)' }, example: 'morph m1 = 1BQL 2LYZ 40 · morph m = 1BQL 2LYZ norefine' },
  { cmd: 'morph multi <名> = <A> <B> <C>… [帧]', cmdEn: 'morph multi <name> = <A> <B> <C>… [frames]', desc: { zh: '多态构象样条插值（Catmull-Rom 过 3+ 构象）', en: 'Multi-state conformational spline (Catmull-Rom through 3+ conformers)' }, example: 'morph multi m = 1BQL 2LYZ 2VB1 60' },
  { cmd: 'movie play|stop|smooth|hold|edit [秒 轮]', cmdEn: 'movie play|stop|smooth|hold|edit [seconds rounds]', desc: { zh: '关键帧巡航（smooth=平滑连续路径录像丝滑 · hold=逐帧驻留 · 无秒数走时间轴；edit 编排）', en: 'Keyframe cruise (smooth = continuous path, silky recordings · hold = per-frame dwell · no seconds uses the timeline; edit arranges)' }, example: 'movie play smooth 4 2 · movie smooth' },
  { cmd: 'ensemble play|frame|fps…', desc: { zh: 'NMR 构象动画控制', en: 'NMR ensemble animation control' }, example: 'ensemble play' },
  { cmd: 'save <名>.pdb [选择]', cmdEn: 'save <name>.pdb [selection]', desc: { zh: '导出坐标为 PDB 文件', en: 'Export coordinates as a PDB file' }, example: 'save myprot.pdb chain A' },
  { cmd: 'png [倍率] [transparent]', cmdEn: 'png [scale] [transparent]', desc: { zh: '截图导出 PNG（transparent=透明背景）', en: 'Screenshot export as PNG (transparent = transparent background)' }, example: 'png 2 · png 2 transparent' },
  { cmd: 'ray [宽px] [超采样] [transparent]', cmdEn: 'ray [width px] [supersample] [transparent]', desc: { zh: 'Ray 级静帧渲染（软阴影+真超采样抗锯齿：内部高分辨率渲染后高质量降采样，超采样 1-2×）', en: 'Ray-quality still render (soft shadows + true supersampling AA: internal hi-res render then quality downsample, 1-2× supersampling)' }, example: 'ray 1920 · ray 1920 2 transparent' },
  { cmd: 'svg [宽px] [transparent]', cmdEn: 'svg [width px] [transparent]', desc: { zh: '矢量图导出（CPU 投影，无限缩放不失真；transparent=透明背景，可入稿 Illustrator/Inkscape）', en: 'Vector export (CPU projection, infinitely scalable; transparent = no background rect, ready for Illustrator/Inkscape)' }, example: 'svg 2400 · svg 2400 transparent' },
  { cmd: 'show cell / hide cell', desc: { zh: '晶胞盒线框（CRYST1，a红 b绿 c蓝）', en: 'Unit-cell wireframe (CRYST1, a red b green c blue)' }, example: 'show cell' },
  { cmd: 'axes on|off', desc: { zh: '视口坐标轴指示器（点击轴端对齐视角）', en: 'Viewport axis gizmo (click an axis tip to align the view)' }, example: 'axes off' },
  { cmd: 'fps on|off', desc: { zh: '状态栏性能指示器（FPS/绘制调用/三角形）', en: 'Status-bar performance indicator (FPS / draw calls / triangles)' }, example: 'fps on' },
  { cmd: 'perf on|off|status|restore', desc: { zh: '自动性能模式（低帧率降级/恢复）', en: 'Auto performance mode (degrade on low fps / restore)' }, example: 'perf status · perf off' },
  { cmd: 'outline on|off [强度 粗细]', cmdEn: 'outline on|off [strength thickness]', desc: { zh: '出版级轮廓线（Sobel 深度+亮度描边；ray 同样生效）', en: 'Publication-grade outlines (Sobel depth+brightness edges; applies to ray stills too)' }, example: 'outline on · outline on 2 2.5' },
  { cmd: 'session save|export|share|new|info|clear', desc: { zh: '会话存档 / 文件导出 / 分享链接 / 新建', en: 'Session archive / file export / share link / new session' }, example: 'session export · session share · session new' },
  { cmd: 'history [clear]', desc: { zh: '命令历史面板（搜索/置顶/执行；clear 清空）', en: 'Command history panel (search / pin / run; clear empties)' }, example: 'history · history clear' },
  { cmd: 'label on|off', desc: { zh: '标记当前选择 / 清除标签', en: 'Label current selection / clear labels' }, example: 'label on' },
  { cmd: 'preset <名>', cmdEn: 'preset <name>', desc: { zh: '应用表示法预设（完整风格工作流用图版模板 figure <id>）', en: 'Apply a representation preset (full style workflows: figure <id> templates)' }, example: 'preset publication' },
  { cmd: 'isolate <选择>|off', cmdEn: 'isolate <selection>|off', desc: { zh: '链隔离：保留选择所在链隐藏其余（多链蛋白单链配体分析）', en: 'Chain isolation: keep chains touched by the selection, hide the rest (single-chain ligand analysis in multi-chain proteins)' }, example: 'isolate (resn HEM and chain A) · isolate off' },
  { cmd: 'chains hide|show|list', desc: { zh: '链显隐手动控制（同链 ID 多链组全匹配）', en: 'Manual chain visibility control (all groups of a same chain ID matched)' }, example: 'chains hide B+C · chains show all' },
  { cmd: 'scene save|recall|next|list', desc: { zh: '场景快照：相机+表示法+链隔离+环境一体保存切换', en: 'Scene snapshots: camera + representations + chain isolation + environment saved and restored as one' }, example: 'scene save A链口袋 · scene recall A链口袋 · scene next', exampleEn: 'scene save pocket · scene recall pocket · scene next' },
  { cmd: 'delete <名>', cmdEn: 'delete <name>', desc: { zh: '删除命名选择', en: 'Delete a named selection' }, example: 'delete site' },
  { cmd: 'close [名|all]', cmdEn: 'close [name|all]', desc: { zh: '关闭结构（默认活动结构）', en: 'Close structures (active by default)' }, example: 'close · close all · close 4HHB' },
  { cmd: 'clear', desc: { zh: '移除所有结构（同 close all）', en: 'Remove all structures (same as close all)' }, example: 'clear' },
  { cmd: 'figure [id] | templates', desc: { zh: '论文图复现模板库（CNS 图式一键应用；figure rainbow 直接应用）', en: 'Paper-figure template library (CNS styles; figure rainbow applies directly)' }, example: 'figure · templates · figure rainbow' },
  { cmd: 'pore [封顶Å] [采样数] | off', cmdEn: 'pore [cap Å] [samples] | off', desc: { zh: '离子通道孔道剖面（HOLE 式球拟合：红/绿/蓝环带 + 收缩点半径；配 membrane 膜语境）', en: 'Ion-channel pore profile (HOLE-style sphere fitting: red/green/blue rings + constriction radius; pair with membrane)' }, example: 'pore · pore 8 200 · pore off' },
  { cmd: 'membrane [厚度Å]|off', cmdEn: 'membrane [thickness Å]|off', desc: { zh: '脂双层示意板（橙头基+灰疏水核心，沿主轴定向；膜蛋白作图语境）', en: 'Lipid-bilayer slab (orange headgroups + gray hydrophobic core, aligned to the principal axis; membrane-protein context)' }, example: 'membrane · membrane 34 · membrane off' },
  { cmd: 'pae [domains|color|list|interface [A B]|fetch <ID>|select <N>|zoom <N>|reset]', cmdEn: 'pae [domains|color|list|interface [A B]|fetch <ID>|select <N>|zoom <N>|reset]', desc: { zh: 'AlphaFold PAE 自动划域、域分色、多链界面 ipAE 评分表与选区/聚焦联动', en: 'AlphaFold PAE auto domain segmentation, coloring, inter-chain ipAE table, and selection/zoom' }, example: 'pae · pae color 6.5 22 · pae interface · pae interface A B · pae zoom 1' },
  { cmd: 'help', desc: { zh: '显示帮助', en: 'Show help' }, example: 'help' },
]

/** 命令语法/示例的当前语言文本（事件时求值）。cmd 与 example 保持 string 类型——CommandPalette
 *  以其拼接 id、切分图标/填充键、提取可执行示例，翻转 DualText 会破坏跨文件契约；中文占位符与
 *  含中文的示例名经可选 cmdEn / exampleEn 字段平行携带。desc 为 DualText，消费端 t()/tt() 双态兼容。 */
export function commandCmd(h: { cmd: string; cmdEn?: string }): string {
  return tt({ zh: h.cmd, en: h.cmdEn ?? h.cmd })
}

export function commandExample(h: { example: string; exampleEn?: string }): string {
  return tt({ zh: h.example, en: h.exampleEn ?? h.example })
}

/** scene 快照子命令集合（其余词仍是 preset 别名，向后兼容） */
const SCENE_SUBS = new Set(['save', 'add', 'recall', 'go', 'restore', 'update', 'list', 'ls', 'del', 'rm', 'delete', 'clear', 'next', 'prev'])

/** 求值选择表达式并返回原子索引（活动结构；共用路径） */
function evalActiveSelection(expr: string): { indices: number[]; error?: string } {
  const s = useMolStore.getState()
  if (!s.activeId) return { indices: [], error: tt({ zh: '没有活动结构', en: 'No active structure' }) }
  const data = dataRegistry.get(s.activeId)
  if (!data) return { indices: [], error: tt({ zh: '结构数据不存在', en: 'Structure data not found' }) }
  const named = buildNamedMasks(s.activeId, data)
  const r = evaluateSelection(expr, { structure: data, named })
  if (r.error) return { indices: [], error: tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }) }
  return { indices: maskToIndices(r.mask) }
}

/** r77 选择泄漏修复：把命令临时建立的选择恢复为先前的用户选择（null = 恢复到无选择）。
 *  动机：color/spectrum 的内联表达式走 selectFromExpr 落全局选择后，琥珀色选择光晕
 *  恰好罩住刚上色的残基（盐桥模板蓝色被掩蔽不显的根因）；命令参数表达式不应
 *  扰动用户选择——与 r59-a2 #6 zoom 的非突变语义对齐 */
function restoreSelection(prev: { structureId: string | null; indices: number[] } | null): void {
  if (!prev) return // 无临时选择则无恢复（命令未带表达式）
  useMolStore.getState().setSelection(prev.structureId, prev.indices)
}

/** 原子索引 → 覆盖链组集合（链隔离判定用） */
function chainGroupsOf(data: StructureData, indices: number[]): Set<number> {
  const groups = new Set<number>()
  for (const i of indices) {
    for (let ci = 0; ci < data.chains.length; ci++) {
      const c = data.chains[ci]
      if (i >= c.start && i < c.end) { groups.add(ci); break }
    }
  }
  return groups
}

/** 链组索引 → 人类可读标签（A（蛋白）· B（配体链）…） */
function chainGroupLabels(entry: { chains: { id: string; type: string }[] }, groups: Iterable<number>): string[] {
  const TYPE_LABEL: Record<string, { zh: string; en: string }> = { protein: { zh: '蛋白', en: 'protein' }, nucleic: { zh: '核酸', en: 'nucleic' }, ligand: { zh: '配体', en: 'ligand' }, water: { zh: '水', en: 'water' }, other: { zh: '其他', en: 'other' } }
  return [...groups].map(g => {
    const c = entry.chains[g]
    return tt({ zh: `${c.id.trim() || '?'}（${(TYPE_LABEL[c.type] ?? TYPE_LABEL.other).zh}）`, en: `${c.id.trim() || '?'} (${(TYPE_LABEL[c.type] ?? TYPE_LABEL.other).en})` })
  })
}

/** isolate / chains / scene 命令实现（commands.ts 内部共用） */
function runIsolateCommand(raw: string, parts: string[], ok: (m: string) => void, err: (m: string) => void): void {
  const rest = raw.slice(parts[0].length).trim().replace(/,/g, ' ').trim()
  const s = useMolStore.getState()

  // isolate off / isolate reset：恢复全部链
  if (!rest) {
    return err(tt({ zh: '用法: isolate <选择表达式>（保留选择所在链，隐藏其余链）/ isolate off（恢复全部链）', en: 'Usage: isolate <selection expression> (keep chains of the selection, hide the rest) / isolate off (show all chains)' }))
  }
  if (rest.toLowerCase() === 'off' || rest.toLowerCase() === 'reset' || rest.toLowerCase() === 'show') {
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    s.setChainHidden(s.activeId, null)
    return ok(tt({ zh: '已恢复显示全部链（隔离解除）', en: 'All chains shown (isolation cleared)' }))
  }

  if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
  const data = dataRegistry.get(s.activeId)
  const entry = s.structures.find(x => x.id === s.activeId)
  if (!data || !entry) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))

  const ev = evalActiveSelection(rest)
  if (ev.error) return err(ev.error)
  const keep = chainGroupsOf(data, ev.indices)
  if (!keep.size) return err(tt({ zh: '选择为空', en: 'Selection is empty' }))
  // 同链 ID 连带保留：选择命中配体链组（如 chain A 的 HEM）时，同 ID 的蛋白链组（chain A 聚合部分）
  // 与水链组（chain A 晶体水——口袋环境的组成部分，配体附近常有介导互作的结合水）自动并入保留集
  // ——「分析链 A 的配体」应该看到链 A 蛋白 + 配体 + 链 A 的水，而不是孤零零一个 HEM，
  // 也不是把四聚体全部链的水都留着（r58：口袋分析时水分子必须跟随链隔离收缩到单链）。
  const keepIds = new Set([...keep].map(g => data.chains[g].id.trim().toUpperCase()))
  const linked: number[] = []
  for (let g = 0; g < data.chains.length; g++) {
    if (keep.has(g)) continue
    const c = data.chains[g]
    const isPolymer = c.type === 'protein' || c.type === 'nucleic'
    const isWater = c.type === 'water'
    if ((isPolymer || isWater) && keepIds.has(c.id.trim().toUpperCase())) { keep.add(g); linked.push(g) }
  }
  const hidden: number[] = []
  for (let g = 0; g < data.chains.length; g++) if (!keep.has(g)) hidden.push(g)
  if (!hidden.length) return ok(tt({ zh: '选择已覆盖全部链——无需隔离（所有链都在显示中）', en: 'Selection covers all chains — no isolation needed (all chains already shown)' }))
  s.setChainHidden(s.activeId, hidden)
  const total = data.chains.length
  const waterKept = [...keep].filter(g => data.chains[g].type === 'water').length
  const linkedNote = linked.length ? tt({ zh: `（含同链 ID 连带：${chainGroupLabels(entry, linked).join('、')}——配体所在链的聚合部分与晶体水自动保留）`, en: ` (incl. same-ID linked: ${chainGroupLabels(entry, linked).join(', ')} — polymer part and crystal waters of the ligand chain kept automatically)` }) : ''
  const waterNote = waterKept ? tt({ zh: `；保留 ${waterKept} 个同链水组（口袋结合水跟随隔离）`, en: `; kept ${waterKept} same-chain water group(s) (pocket waters follow isolation)` }) : ''
  return ok(tt({
    zh: `已隔离：保留 ${chainGroupLabels(entry, keep).join('、')}${linkedNote}，隐藏其余 ${hidden.length}/${total} 个链组${waterNote}——多链蛋白分析单链配体时非常实用（isolate off 恢复）`,
    en: `Isolated: kept ${chainGroupLabels(entry, keep).join(', ')}${linkedNote}, hid the other ${hidden.length}/${total} chain groups${waterNote} — handy for single-chain ligand analysis in multi-chain proteins (isolate off to restore)`,
  }))
}

function runChainsCommand(raw: string, parts: string[], ok: (m: string) => void, err: (m: string) => void): void {
  const sub = (parts[1] ?? '').toLowerCase()
  const s = useMolStore.getState()
  if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
  const data = dataRegistry.get(s.activeId)
  const entry = s.structures.find(x => x.id === s.activeId)
  if (!data || !entry) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
  const hidden = entry.hiddenChains ?? []

  if (sub === 'list' || sub === 'ls' || !sub) {
    ok(tt({ zh: `链组（${data.chains.length} 个，隐藏 ${hidden.length} 个）：`, en: `Chain groups (${data.chains.length} total, ${hidden.length} hidden):` }))
    data.chains.forEach((c, i) => {
      const hid = hidden.includes(i)
      ok(`  ${hid ? '⊘' : '◉'}  ${String(i).padStart(2)}  ${(c.id.trim() || '?').padEnd(3)} ${tt({ zh: c.type === 'protein' ? '蛋白' : c.type === 'nucleic' ? '核酸' : c.type === 'ligand' ? '配体' : c.type === 'water' ? '水' : '其他', en: c.type })}  ${tt({ zh: `${c.residueIdx.length} 残基`, en: `${c.residueIdx.length} residues` })}`)
    })
    return ok(tt({ zh: '隐藏：chains hide A+B / chains hide A · 恢复：chains show A / chains show all · 隔离到选择：isolate <选择>', en: 'Hide: chains hide A+B / chains hide A · Show: chains show A / chains show all · Isolate to a selection: isolate <selection>' }))
  }
  if (sub === 'show' || sub === 'hide') {
    // chains hide A+B+C / chains show A / chains show all
    const arg = raw.slice(parts[0].length).trim()
    const subLower = arg.toLowerCase()
    const argRest = subLower.startsWith('show') ? arg.slice(4).trim() : subLower.startsWith('hide') ? arg.slice(4).trim() : ''
    if (sub === 'show' && (argRest === 'all' || argRest === '*')) {
      s.setChainHidden(s.activeId, null)
      return ok(tt({ zh: '已恢复显示全部链', en: 'All chains shown' }))
    }
    const ids = argRest.toUpperCase().split(/[+\s,]+/).map(x => x.trim()).filter(Boolean)
    if (!ids.length) return err(tt({ zh: '用法: chains hide A+B / chains show A / chains show all（链 ID 不分大小写）', en: 'Usage: chains hide A+B / chains show A / chains show all (chain IDs case-insensitive)' }))
    // 同一链 ID 可能对应多个链组（蛋白链 A + 配体链 A）——按 ID 匹配全部组
    const groups = data.chains.map((c, i) => ({ id: c.id.trim().toUpperCase(), i })).filter(c => ids.includes(c.id))
    if (!groups.length) return err(tt({ zh: `未找到链 ${ids.join('+')}——可用链：${[...new Set(data.chains.map(c => c.id.trim() || '?'))].join('、')}`, en: `Chain ${ids.join('+')} not found — available: ${[...new Set(data.chains.map(c => c.id.trim() || '?'))].join(', ')}` }))
    const cur = new Set(hidden)
    if (sub === 'hide') groups.forEach(g => cur.add(g.i))
    else groups.forEach(g => cur.delete(g.i))
    s.setChainHidden(s.activeId, cur.size ? [...cur] : null)
    return ok(tt({
      zh: `已${sub === 'hide' ? '隐藏' : '恢复'}链 ${ids.join('+')}（${groups.length} 个链组）——当前隐藏 ${cur.size}/${data.chains.length} 个链组`,
      en: `Chains ${ids.join('+')} ${sub === 'hide' ? 'hidden' : 'shown'} (${groups.length} chain groups) — now ${cur.size}/${data.chains.length} groups hidden`,
    }))
  }
  return err(tt({ zh: '用法: chains list / chains hide <A+B> / chains show <A|all> / chains reset（同 isolate off）', en: 'Usage: chains list / chains hide <A+B> / chains show <A|all> / chains reset (same as isolate off)' }))
}

function runSceneCommand(parts: string[], ok: (m: string) => void, err: (m: string) => void): void {
  const sc = useSceneStore.getState()
  if (!sc.hydrated) sc.hydrate()
  const sub = (parts[1] ?? '').toLowerCase()
  const rest = parts.slice(2).join(' ').trim()

  if (sub === 'save' || sub === 'add') {
    const r = sc.saveScene(rest || undefined)
    if (!r.ok) return err(r.error)
    return ok(r.updated
      ? tt({ zh: `已更新场景「${r.scene.name}」——相机/表示法/链隔离/环境整体覆盖（结构卡片下方场景条同步刷新）`, en: `Scene "${r.scene.name}" updated — camera/representations/chain isolation/environment overwritten (scene strip under structure cards refreshes)` })
      : tt({ zh: `已保存场景「${r.scene.name}」——相机 + 表示法 + 链隔离 + 环境一体快照（缩略图稍后回填；重名再 save 会更新而非新增）`, en: `Scene "${r.scene.name}" saved — one-shot snapshot of camera + representations + chain isolation + environment (thumbnail backfilled later; saving an existing name updates instead of adding)` }))
  }
  if (sub === 'update') {
    const target = rest ? findScene(rest) : undefined
    if (rest && !target) return err(tt({ zh: `找不到场景「${rest}」——scene list 查看`, en: `Scene "${rest}" not found — see scene list` }))
    const r = sc.updateScene(target ? target.id : sc.activeSceneId ?? (sc.scenes.length - 1))
    if (!r.ok) return err(r.error)
    return ok(tt({ zh: `已用当前状态更新场景「${r.scene.name}」`, en: `Scene "${r.scene.name}" updated with the current state` }))
  }
  if (!sub || sub === 'list' || sub === 'ls') {
    if (!sc.scenes.length) return ok(tt({ zh: '暂无场景快照——scene save [名称] 保存当前完整状态（相机+表示法+链隔离+环境；对比 view save 仅存相机）', en: 'No scene snapshots yet — scene save [name] stores the full state (camera + representations + chain isolation + environment; view save stores the camera only)' }))
    ok(tt({ zh: `场景快照（${sc.scenes.length}/${10}）：`, en: `Scene snapshots (${sc.scenes.length}/10):` }))
    sc.scenes.forEach((x, i) => {
      const t = new Date(x.createdAt).toLocaleTimeString(tt({ zh: 'zh-CN', en: 'en-US' }), { hour: '2-digit', minute: '2-digit' })
      const n = x.structures.length
      ok(`  ${String(i + 1).padEnd(2)}  ${x.name.padEnd(14)} ${t} · ${tt({ zh: `${n} 结构`, en: `${n} structure(s)` })}${x.hbondScope ? tt({ zh: ' · 氢键范围', en: ' · H-bond scope' }) : ''}${x.camera ? tt({ zh: ' · 相机', en: ' · camera' }) : tt({ zh: ' · 无相机', en: ' · no camera' })}${sc.activeSceneId === x.id ? tt({ zh: ' ← 当前', en: ' ← current' }) : ''}`)
    })
    return ok(tt({ zh: '召回：scene <序号|名称>（或 scene recall）；更新：scene update；删除：scene del；轮播：scene next/prev', en: 'Recall: scene <number|name> (or scene recall); update: scene update; delete: scene del; cycle: scene next/prev' }))
  }
  if (sub === 'del' || sub === 'rm' || sub === 'delete') {
    if (!rest) return err(tt({ zh: '用法: scene del <序号|名称>', en: 'Usage: scene del <number|name>' }))
    const target = findScene(rest)
    if (!target) return err(tt({ zh: `找不到场景「${rest}」——scene list 查看`, en: `Scene "${rest}" not found — see scene list` }))
    sc.deleteScene(target.id)
    return ok(tt({ zh: `已删除场景「${target.name}」`, en: `Scene "${target.name}" deleted` }))
  }
  if (sub === 'clear') {
    sc.clearScenes()
    return ok(tt({ zh: '已清空所有场景快照', en: 'All scene snapshots cleared' }))
  }
  if (sub === 'next' || sub === 'prev') {
    if (!sc.scenes.length) return err(tt({ zh: '暂无场景——先 scene save 保存', en: 'No scenes yet — save one with scene save first' }))
    if (!sc.cycleScene(sub === 'next' ? 1 : -1)) return err(tt({ zh: '召回失败（结构未加载？）——场景按结构名恢复，先 load 对应结构', en: 'Recall failed (structure not loaded?) — scenes restore by structure name, load the structure first' }))
    return ok(tt({ zh: `已切换到「${useSceneStore.getState().activeSceneId ? findSceneById(useSceneStore.getState().activeSceneId!)?.name : ''}」`, en: `Switched to "${useSceneStore.getState().activeSceneId ? findSceneById(useSceneStore.getState().activeSceneId!)?.name : ''}"` }))
  }
  // scene <序号|名称> / scene recall <序号|名称>
  const arg = sub === 'recall' || sub === 'go' || sub === 'restore' ? rest : parts.slice(1).join(' ').trim()
  if (!arg) return err(tt({ zh: '用法: scene save [名] | scene <序号|名> | scene update | scene del <名> | scene next/prev | scene list', en: 'Usage: scene save [name] | scene <number|name> | scene update | scene del <name> | scene next/prev | scene list' }))
  const target = findScene(arg)
  if (!target) return err(tt({ zh: `找不到场景「${arg}」——scene list 查看`, en: `Scene "${arg}" not found — see scene list` }))
  const r = sc.recallScene(target.id)
  if (!r.ok) return err(r.error)
  const missing = r.missing.length ? tt({ zh: `；未加载跳过：${r.missing.join('、')}`, en: `; skipped (not loaded): ${r.missing.join(', ')}` }) : ''
  return ok(tt({
    zh: `已召回场景「${target.name}」——恢复 ${r.restored} 个结构的表示法/链隔离/环境${r.cameraApplied ? ' + 相机平滑过渡' : ''}${missing}（scene save 同名可快照当前状态）`,
    en: `Scene "${target.name}" recalled — restored representations/chain isolation/environment for ${r.restored} structure(s)${r.cameraApplied ? ' + smooth camera transition' : ''}${missing} (scene save with the same name snapshots the current state)`,
  }))
}

function findScene(arg: string): { id: string; name: string } | undefined {
  const scenes = useSceneStore.getState().scenes
  const n = Number(arg)
  return Number.isInteger(n) && n >= 1 ? scenes[n - 1] : scenes.find(x => x.name.toLowerCase() === arg.toLowerCase())
}

function findSceneById(id: string): { id: string; name: string } | undefined {
  return useSceneStore.getState().scenes.find(x => x.id === id)
}

export function runCommand(raw: string): void {
  const store = useMolStore.getState()
  const input = raw.trim()
  if (!input) return
  store.appendLog('in', input)
  let lower = input.toLowerCase()
  let parts = input.split(/\s+/)
  let cmd = parts[0].toLowerCase()

  const ok = (msg: string) => store.appendLog('out', msg)
  const err = (msg: string) => store.appendLog('err', msg)

  // ---------- ChimeraX 动词/取反前缀兼容（进入各分支前统一改写） ----------
  // ~display / ~show / ~label → hide 类语义（ChimeraX 波浪号否定命令）
  if (cmd.startsWith('~')) {
    const negated = cmd.slice(1)
    if (negated === 'display' || negated === 'show') return runCommand(`hide ${input.slice(cmd.length).trim() || 'all'}`)
    if (negated === 'label') { useMolStore.getState().clearLabels(); return ok(tt({ zh: '标签已清除（~label）', en: 'Labels cleared (~label)' })) }
  }
  // open → load（ChimeraX 加载动词）
  if (cmd === 'open') cmd = 'load'
  // focus → zoom 拟合（ChimeraX focus）
  if (cmd === 'focus') cmd = 'zoom'
  // bgcolor → bg（ChimeraX）
  if (cmd === 'bgcolor') cmd = 'bg'
  // silhouettes → outline（ChimeraX 轮廓线）
  if (cmd === 'silhouettes' || cmd === 'silhouette') cmd = 'outline'
  // rotate/translate → turn/move（ChimeraX 同义词）
  if (cmd === 'rotate') cmd = 'turn'
  if (cmd === 'translate') cmd = 'move'
  // save image → png（ChimeraX 截图保存）
  if (cmd === 'save' && (parts[1] ?? '').toLowerCase() === 'image') {
    return runCommand(`png ${parts[2] ?? '2'}`)
  }
  // presets <名> → preset <名>（ChimeraX presets；interactive→hybrid 近似、publication 直通）
  if (cmd === 'presets') {
    const p = (parts[1] ?? '').toLowerCase()
    const mapped = p === 'interactive' ? 'hybrid' : p === 'publication' ? 'publication' : p === 'simple' ? 'cartoon' : p === 'hairball' ? 'spacefill' : p
    return runCommand(`preset ${mapped}`)
  }
  // transparency <n> [target] → set transparency（ChimeraX 透明度）
  if (cmd === 'transparency') {
    const v = parseFloat(parts[1] ?? '')
    if (isNaN(v) || v < 0 || v > 1) return err(tt({ zh: '用法：transparency <0-1>（ChimeraX 语义；0=不透明）——等效 set transparency', en: 'Usage: transparency <0-1> (ChimeraX semantics; 0 = opaque) — equivalent to set transparency' }))
    return runCommand(`set transparency ${(1 - v).toFixed(2)}`)
  }
  // 重新计算改写后的分词（open/focus 等改写 cmd 后 parts[0] 保持原词——各分支用 input.slice(parts[0].length) 取参数，
  // cmd 比较已用改写值，参数切取基于首个 token 长度不受影响；但 zoom 数字语义需在此先行拦截）
  if (cmd === 'zoom') {
    const rest0 = input.slice(parts[0].length).trim()
    const zoomM = rest0.match(/^([\d.]+)\s*[x×]?$/i)
    const zoomNum = zoomM ? parseFloat(zoomM[1]) : NaN
    // ChimeraX zoom <倍率>：zoom 2 / zoom 1.5x = 放大 N 倍（纯数字或带 x/× 后缀）
    if (zoomM && Number.isFinite(zoomNum) && zoomNum > 0) {
      const factor = Math.max(0.05, Math.min(20, zoomNum))
      whenEngineReady(() => engineRef.current?.dollyCamera(1 / factor))
      return ok(tt({ zh: `ChimeraX 式缩放 ×${factor}（zoom <倍率>；聚焦选择用 zoom <选择> 或 focus <选择>）`, en: `ChimeraX-style zoom ×${factor} (zoom <factor>; use zoom <selection> or focus <selection> to focus)` }))
    }
  }
  // select add|subtract|intersect <expr>（ChimeraX 选择修饰动词）
  if (cmd === 'select' && ['add', 'subtract', 'intersect'].includes((parts[1] ?? '').toLowerCase())) {
    const mode = (parts[1] ?? '').toLowerCase()
    const expr = input.slice(parts[0].length).trim().slice(mode.length).trim()
    if (!expr) return err(tt({ zh: '用法：select add|subtract|intersect <表达式>（ChimeraX 兼容）', en: 'Usage: select add|subtract|intersect <expression> (ChimeraX compatible)' }))
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const named = buildNamedMasks(s.activeId, data)
    const r = evaluateSelection(expr, { structure: data, named })
    if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
    const idxs = maskToIndices(r.mask)
    if (mode === 'add') {
      s.setSelection(s.activeId, idxs, 'add')
      const total = useMolStore.getState().selection.indices.length
      return ok(tt({ zh: `已追加 ${r.count.toLocaleString(loc())} 原子（select add）→ 当前共 ${total.toLocaleString(loc())}`, en: `Added ${r.count.toLocaleString(loc())} atoms (select add) → ${total.toLocaleString(loc())} now selected` }))
    }
    if (mode === 'subtract') {
      s.setSelection(s.activeId, idxs, 'remove')
      const total = useMolStore.getState().selection.indices.length
      return ok(tt({ zh: `已移除 ${r.count.toLocaleString(loc())} 原子（select subtract）→ 当前共 ${total.toLocaleString(loc())}`, en: `Removed ${r.count.toLocaleString(loc())} atoms (select subtract) → ${total.toLocaleString(loc())} now selected` }))
    }
    // intersect：当前选择 ∩ 新表达式（手动求交）
    const cur = new Set(s.selection.structureId === s.activeId ? s.selection.indices : [])
    const inter = idxs.filter(i => cur.has(i))
    s.setSelection(s.activeId, inter)
    return ok(tt({ zh: `交集 ${inter.length.toLocaleString(loc())} 原子（select intersect）`, en: `Intersection: ${inter.length.toLocaleString(loc())} atoms (select intersect)` }))
  }
  // measure distance/angle/dihedral 无括号 ChimeraX 形式：measure distance @CA :42 → 自动包括号
  if ((cmd === 'measure' || cmd === 'dist' || cmd === 'distance') && input.indexOf('(') < 0) {
    const words = input.split(/\s+/).filter(Boolean)
    const head = words[0].toLowerCase()
    // 剥掉动词与模式词，剩余每个空白 token 视为一个选择组（ChimeraX 习惯：空格分隔即不同原子组）
    const MODES = ['dist', 'distance', 'angle', 'dihedral', 'torsion', 'dihe', 'ang']
    let argStart = 1
    if (head === 'measure' && MODES.includes(words[1]?.toLowerCase() ?? '')) argStart = 2
    const args = words.slice(argStart)
    if (args.length >= 2) {
      const groups = args.map(a => `(${a})`).join(' ')
      return runCommand(`measure ${head === 'distance' ? 'dist' : head === 'measure' ? words[1].toLowerCase() : 'dist'} ${groups}`)
    }
  }
  if (cmd === 'distance' && input.indexOf('(') >= 0) {
    return runCommand(`measure dist ${input.slice(cmd.length).trim()}`)
  }
  parts = input.split(/\s+/)
  lower = input.toLowerCase()

  // ── 论文图复现模板（r71）：figure / templates 开库；figure <id> 直接应用 ──
  // 注意：cmd 是 parts[0]，永不含空格——「figure pore」的 id 在 parts[1]；
  // r72 揭发修复：旧代码 cmd.startsWith('figure ') 恒假，直达应用自 r71 起是死代码
  if (cmd === 'figure' || cmd === 'templates') {
    const id = (parts[1] ?? '').toLowerCase()
    const tpl = id ? FIGURE_TEMPLATES.find(x => x.id === id) : undefined
    if (id && !tpl) {
      return err(tt({ zh: `未知模板 "${id}"。可用: ${FIGURE_TEMPLATES.map(x => x.id).join(', ')}`, en: `Unknown template "${id}". Available: ${FIGURE_TEMPLATES.map(x => x.id).join(', ')}` }))
    }
    if (tpl) {
      const s = useMolStore.getState()
      if (!s.structures.length) {
        return err(tt({ zh: '当前没有结构——先 load 一个（如 load 4hhb），或用 templates 面板里的「演示」按钮', en: 'No structure loaded — load one first (e.g. load 4hhb) or use the "Demo" button in the templates panel' }))
      }
      // r73：直达应用同样走结构特征适配（与弹窗卡片同路径）
      const { commands, notes } = adaptTemplateCommands(tpl)
      runTemplateCommands(commands)
      logAdaptNotes(notes)
      return ok(tt({ zh: `已应用「${tt(tpl.name)}」：${commands.length} 条命令${notes.length ? ` · 智能适配 ${notes.length} 项（详见日志）` : ''}`, en: `Applied "${tt(tpl.name)}": ${commands.length} commands${notes.length ? ` · ${notes.length} smart adaptation${notes.length === 1 ? '' : 's'} (see log)` : ''}` }))
    }
    useMolStore.getState().setUi({ templateOpen: true })
    return ok(tt({ zh: '论文图复现模板库已打开（CNS 图式 + 特定蛋白类型分析图）', en: 'Paper-figure template library opened (CNS styles + type-specific analysis figures)' }))
  }

  if (cmd === 'help' || cmd === '?') {
    ok(tt({ zh: '可用命令：', en: 'Available commands:' }))
    for (const h of COMMAND_HELP) ok(`  ${commandCmd(h).padEnd(22)} ${tt(h.desc)}  ${tt({ zh: '例: ', en: 'e.g. ' })}${commandExample(h)}`)
    ok(tt({ zh: '选择语法（PyMOL 风格）：chain A / resi 1-60 / resn ALA / name CA / protein / within 5 of (...) / byres(...) / and or not ( )；sele = 当前选择', en: 'Selection syntax (PyMOL style): chain A / resi 1-60 / resn ALA / name CA / protein / within 5 of (...) / byres(...) / and or not ( ); sele = current selection' }))
    ok(tt({ zh: '选择语法（ChimeraX 风格）：/A 链 · :42 残基号 · :HEM 残基名 · @CA 原子 · #1 模型 · & | ~ 与或非 · X zone 5 邻域（如 select #1/A:42@CA zone 5）——两种语法可混用', en: 'Selection syntax (ChimeraX style): /A chain · :42 residue number · :HEM residue name · @CA atom · #1 model · & | ~ and/or/not · X zone 5 neighborhood (e.g. select #1/A:42@CA zone 5) — the two syntaxes can be mixed' }))
    return
  }

  if (cmd === 'history') {
    // 打开命令历史面板（全量列表 + 搜索 + 置顶；clear 子命令直接清空）
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'clear') {
      clearCmdHistory()
      return ok(tt({ zh: '命令历史已清空（最近命令徽章与 Ctrl+R 搜索同步清除；置顶命令保留）', en: 'Command history cleared (recent-command badge and Ctrl+R search cleared too; pinned commands kept)' }))
    }
    useMolStore.getState().setUi({ historyOpen: true })
    return ok(tt({ zh: '已打开命令历史面板（搜索过滤 · 星标置顶 · 点击执行 · 铅笔填入编辑）', en: 'Command history panel opened (search filter · star pin · click to run · pencil to fill the input)' }))
  }

  if (cmd === 'load' || cmd === 'fetch') {
    const id = parts[1]
    if (id && /^emd[-_:]?\d{4,6}$/i.test(id)) {
      const flags = parts.slice(2).map(s => s.toLowerCase())
      let opts: { maxDim?: number; stride?: number; withModel?: boolean } = { maxDim: 128 }
      let stepDescZh = '自动下采样 ≤128³'
      let stepDescEn = 'auto binning ≤128³'
      for (const tok of flags) {
        if (tok === 'withmodel' || tok === 'with_model' || tok === 'model' || tok === '+model' || tok === 'pdb') {
          opts.withModel = true
        } else if (tok === 'full' || tok === 'raw' || tok === '1' || tok === '1x') {
          opts.maxDim = 0
          delete opts.stride
          stepDescZh = '全分辨率 1×'
          stepDescEn = 'full resolution 1×'
        } else if (/^[2-8]x?$/.test(tok)) {
          const s = parseInt(tok, 10)
          opts.stride = s
          delete opts.maxDim
          stepDescZh = `${s}× 下采样`
          stepDescEn = `${s}× downsampling`
        }
      }
      const normEmdb = id.toUpperCase().replace(/^EMD[-_:]?/, 'EMD-')
      void fetchAndLoadEmdbMap(normEmdb, opts)
      return ok(tt({
        zh: `正在从 EMDB 在线拉取 ${normEmdb} Cryo-EM 密度图（${stepDescZh}${opts.withModel ? ' · 同步叠加拟合 PDB' : ''}）…`,
        en: `Fetching ${normEmdb} Cryo-EM map from EMDB (${stepDescEn}${opts.withModel ? ' · overlaying fitted PDB' : ''})…`,
      }))
    }
    if (!id || (!/^[0-9][a-z0-9]{3}$/i.test(id) && !/^af[-:][a-z0-9]{6,10}$/i.test(id))) {
      return err(tt({ zh: '用法: load <PDB编号 | AF-UniProt编号 | EMD-xxxxx [步长|full] [withmodel]>，如 load 4hhb / load AF-P69905 / load EMD-8194 withmodel', en: 'Usage: load <PDB ID | AF-UniProt ID | EMD-xxxxx [stride|full] [withmodel]>, e.g. load 4hhb / load AF-P69905 / load EMD-8194 withmodel' }))
    }
    void import('./loader').then(m => m.fetchPdbId(id))
    return
  }

  if (cmd === 'select' || cmd === 'sel') {
    const rest = input.slice(parts[0].length).trim()
    // PyMOL 宽容：裸等号写法（resn = HEM / chain = A）——左侧是选择谓词时把「谓词 = 值」
    // 规整为「谓词 值」（否则 assign 正则会把 resn = HEM 误判成命名选择「resn」=「HEM」）；
    // 左侧不是谓词（如 site = within …）仍按命名选择处理
    const PRED_WORDS = new Set(['chain', 'chainidx', 'resi', 'resn', 'name', 'elem', 'element', 'molecule', 'mol', 'id', 'ss', 'b', 'q', 'bfactor', 'occupancy'])
    const eqMatch = rest.match(/^([a-zA-Z_][\w]*)\s*=\s*(.+)$/)
    const normalized = eqMatch && PRED_WORDS.has(eqMatch[1].toLowerCase())
      ? rest.replace(/^([a-zA-Z_][\w]*)\s*=\s*/, '$1 ')
      : rest
    const assign = normalized.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/)
    if (assign) {
      const name = assign[1]
      const expr = assign[2]
      const res = store.selectFromExpr(expr)
      if (res.error) return err(tt({ zh: `选择错误: ${res.error}`, en: `Selection error: ${res.error}` }))
      if (name.toLowerCase() !== 'sele') {
        useMolStore.setState(s => ({
          namedSelections: [...s.namedSelections.filter(n => n.name !== name), {
            name, structureId: s.activeId!, expr, indices: null, count: res.count,
          }],
        }))
      }
      ok(tt({ zh: `已选择 ${res.count.toLocaleString(loc())} 个原子 → ${name === 'sele' ? '当前选择' : name}`, en: `${res.count.toLocaleString(loc())} atoms selected → ${name === 'sele' ? 'current selection' : name}` }))
    } else {
      if (!rest) return err(tt({ zh: '用法: select <表达式> 或 select <名> = <表达式>', en: 'Usage: select <expression> or select <name> = <expression>' }))
      const res = store.selectFromExpr(normalized)
      if (res.error) return err(tt({ zh: `选择错误: ${res.error}`, en: `Selection error: ${res.error}` }))
      ok(tt({ zh: `已选择 ${res.count.toLocaleString(loc())} 个原子`, en: `${res.count.toLocaleString(loc())} atoms selected` }))
    }
    return
  }

  if (cmd === 'show' || cmd === 'display') {
    // 逗号语法（PyMOL 惯例）：show ballstick, ligand —— 与空格语法 show ballstick ligand 等价
    const { head, tail } = commaSplit(input.slice(parts[0].length).trim())
    const headWords = head.split(/\s+/)
    const repAlias = (headWords[0] ?? '').toLowerCase()
    if (repAlias === 'hydrogens' || repAlias === 'h') {
      useMolStore.getState().updateSettings({ hideHydrogens: false })
      return ok(tt({ zh: '已显示氢原子', en: 'Hydrogens shown' }))
    }
    if (repAlias === 'waters' || repAlias === 'water') {
      const st = useMolStore.getState()
      st.updateSettings({ hideWater: false })
      // 默认 water rep 是 lines——而晶体水的孤立氧无键可画（lines 渲染不出任何几何），
      // 直接切 hideWater 开关什么都看不见（旧版“已显示水分子”实则无视觉变化）。
      // 转为小球显示（0.33Å 氧球，ChimeraX/PyMOL nonbonded 风格）：看得见、可拾取、可 hide。
      // 口袋预设的受限水 rep（water and within N of (ligand)）也在这里扩为全水——
      // show waters 的语义就是“显示所有水”，不与受限范围叠加重复几何。
      let converted = 0
      let added = 0
      for (const entry of st.structures) {
        const waterRep = entry.reps.find(r => r.selection === 'water' || /^resn\s+HOH$/i.test(r.selection) || /^water\s+and\b/i.test(r.selection))
        if (waterRep) {
          if (waterRep.type === 'lines' || waterRep.selection !== 'water') {
            st.updateRep(entry.id, waterRep.id, { type: 'ballstick', selection: 'water', ballScale: 1.5 })
            converted++
          }
        } else {
          st.addRep(entry.id, { type: 'ballstick', selection: 'water', ballScale: 1.5 })
          added++
        }
      }
      return ok(tt({ zh: `已显示水分子${converted ? `（${converted} 个结构的水 rep 已转为小球显示）` : added ? `（新增小球 rep）` : ''}——hide waters 隐藏`, en: `Waters shown${converted ? ` (water rep switched to small spheres in ${converted} structure(s))` : added ? ' (sphere rep added)' : ''} — hide waters to hide` }))
    }
    // PyMOL show cell：晶胞盒线框
    if (repAlias === 'cell') {
      const st = useMolStore.getState()
      st.updateSettings({ showCell: true })
      const data = st.activeId ? dataRegistry.get(st.activeId) : null
      const info = data?.crystal ? tt({ zh: `（${data.crystal.a.toFixed(1)}×${data.crystal.b.toFixed(1)}×${data.crystal.c.toFixed(1)}Å · ${data.crystal.spaceGroup.trim()}）`, en: ` (${data.crystal.a.toFixed(1)}×${data.crystal.b.toFixed(1)}×${data.crystal.c.toFixed(1)} Å · ${data.crystal.spaceGroup.trim()})` }) : tt({ zh: '（当前结构无 CRYST1 晶胞信息——线框不显示）', en: ' (no CRYST1 unit-cell info in this structure — wireframe not shown)' })
      return ok(tt({ zh: `晶胞盒开启 ${info}——a 红 / b 绿 / c 蓝 · hide cell 关闭 · symmetry 20 可生成晶格邻居`, en: `Unit cell shown ${info} — a red / b green / c blue · hide cell to hide · symmetry 20 generates lattice neighbors` }))
    }
    const repType = REP_ALIASES[repAlias]
    if (!repType) return err(tt({ zh: `未知表示法 "${headWords[0]}"。可用: ${Object.keys(REP_ALIASES).slice(0, 7).join(', ')}…`, en: `Unknown representation "${headWords[0]}". Available: ${Object.keys(REP_ALIASES).slice(0, 7).join(', ')}…` }))
    const selExpr = joinSel(headWords.slice(1).join(' '), tail) || 'all'
    if (!useMolStore.getState().activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    {
      // 选择表达式即时校验（命令行 / agent 失败可感知；面板 UI 添加 rep 不走此路径）
      const s = useMolStore.getState()
      const data = dataRegistry.get(s.activeId!)
      if (data) {
        const named = buildNamedMasks(s.activeId!, data)
        const probe = evaluateSelection(selExpr, { structure: data, named })
        if (probe.error) return err(tt({ zh: `选择表达式无效: ${probe.error}（"${selExpr}"）`, en: `Invalid selection expression: ${probe.error} ("${selExpr}")` }))
      }
    }
    // V4-C：若现有同类型表示法的 excludeSelections 中包含该选区（或 show <rep> all），先解除局部隐藏避免重复建 rep
    const stNow = useMolStore.getState()
    const activeEntry = stNow.structures.find(x => x.id === stNow.activeId)
    if (activeEntry) {
      let restored = 0
      for (const r of activeEntry.reps) {
        if (r.type !== repType || !r.excludeSelections?.length) continue
        if (selExpr === 'all') {
          stNow.updateRep(activeEntry.id, r.id, { excludeSelections: undefined })
          restored++
        } else if (r.excludeSelections.includes(selExpr)) {
          const nextEx = r.excludeSelections.filter(e => e !== selExpr)
          stNow.updateRep(activeEntry.id, r.id, { excludeSelections: nextEx.length ? nextEx : undefined })
          restored++
        }
      }
      if (restored > 0) {
        return ok(tt({
          zh: `已恢复 ${restored} 个 ${tt(REP_LABELS[repType])} 表示中被局部隐藏的「${selExpr}」`,
          en: `Restored locally hidden "${selExpr}" in ${restored} ${tt(REP_LABELS[repType])} representation(s)`,
        }))
      }
    }
    stNow.addRep(stNow.activeId!, { type: repType, selection: selExpr })
    ok(tt({ zh: `已添加 ${tt(REP_LABELS[repType])} 表示 (${selExpr})`, en: `${tt(REP_LABELS[repType])} representation added (${selExpr})` }))
    return
  }

  if (cmd === 'hide' || cmd === 'undisplay') {
    // 逗号语法：hide cartoon, chain A —— 与空格语法等价
    const { head, tail } = commaSplit(input.slice(parts[0].length).trim())
    const headWords = head.split(/\s+/)
    const arg = (headWords[0] ?? '').toLowerCase()
    if (arg === 'hydrogens' || arg === 'h') {
      useMolStore.getState().updateSettings({ hideHydrogens: true })
      return ok(tt({ zh: '已隐藏氢原子', en: 'Hydrogens hidden' }))
    }
    if (arg === 'waters' || arg === 'water') {
      useMolStore.getState().updateSettings({ hideWater: true })
      return ok(tt({ zh: '已隐藏水分子', en: 'Waters hidden' }))
    }
    if (arg === 'cell') {
      useMolStore.getState().updateSettings({ showCell: false })
      return ok(tt({ zh: '晶胞盒已关闭（show cell 开启）', en: 'Unit cell hidden (show cell to show)' }))
    }
    // PyMOL hide labels [, sel]：标签独立于表示法存储，不能落入下方「hide 全部」把场景表示法清空
    if (arg === 'labels' || arg === 'label') {
      useMolStore.getState().clearLabels()
      return ok(tt({ zh: '标签已清除（hide labels；与 label off 同义）', en: 'Labels cleared (hide labels; same as label off)' }))
    }
    const repType = REP_ALIASES[arg]
    const s = useMolStore.getState()
    const entry = s.structures.find(x => x.id === s.activeId)
    if (!entry) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const selExpr = joinSel(headWords.slice(1).join(' '), tail)
    if (repType) {
      const exactReps = entry.reps.filter(r => r.type === repType && (!selExpr || r.selection === selExpr))
      if (exactReps.length > 0) {
        for (const r of exactReps) s.removeRep(entry.id, r.id)
        return ok(tt({ zh: `已移除 ${exactReps.length} 个 ${tt(REP_LABELS[repType])} 表示`, en: `Removed ${exactReps.length} ${tt(REP_LABELS[repType])} representation(s)` }))
      }
      if (selExpr) {
        // V4-C：表示法级局部隐藏——向同类型表示法的 excludeSelections 追加排除表达式（真正 PyMOL 局部 hide 语义）
        const sameType = entry.reps.filter(r => r.type === repType)
        if (sameType.length === 0) {
          return ok(tt({
            zh: `当前结构没有 ${tt(REP_LABELS[repType])} 表示，无需隐藏`,
            en: `No ${tt(REP_LABELS[repType])} representation exists on this structure.`,
          }))
        }
        const data = dataRegistry.get(entry.id)
        let matchedAtoms = 0
        if (data) {
          const named = buildNamedMasks(entry.id, data)
          const probe = evaluateSelection(selExpr, { structure: data, named })
          if (probe.error) {
            return err(tt({ zh: `局部隐藏选择表达式无效: ${probe.error}（"${selExpr}"）`, en: `Invalid hide selection: ${probe.error} ("${selExpr}")` }))
          }
          matchedAtoms = maskToIndices(probe.mask).length
        }
        for (const r of sameType) {
          const nextEx = [...new Set([...(r.excludeSelections ?? []), selExpr])]
          s.updateRep(entry.id, r.id, { excludeSelections: nextEx })
        }
        return ok(tt({
          zh: `已从 ${sameType.length} 个 ${tt(REP_LABELS[repType])} 表示中局部隐藏「${selExpr}」（${matchedAtoms} 个原子；show ${arg} ${selExpr} 可恢复，hide ${arg} 移除整条表示）`,
          en: `Locally hidden "${selExpr}" (${matchedAtoms} atoms) from ${sameType.length} ${tt(REP_LABELS[repType])} representation(s); restore with show ${arg} ${selExpr}`,
        }))
      }
      return ok(tt({ zh: `当前结构没有 ${tt(REP_LABELS[repType])} 表示`, en: `No ${tt(REP_LABELS[repType])} representation to remove` }))
    }
    // hide 全部（仅 hide / hide all / hide everything；未知表示名不再误清空全部表示法）
    if (!arg || arg === 'all' || arg === 'everything') {
      for (const r of [...entry.reps]) s.removeRep(entry.id, r.id)
      return ok(tt({ zh: '已移除全部表示法', en: 'All representations removed' }))
    }
    return err(tt({
      zh: `未知表示法 "${headWords[0]}"，场景未改动。可用: cartoon / ballstick / sticks / spacefill / lines / surface / putty；移除全部表示法用 hide all`,
      en: `Unknown representation "${headWords[0]}" — nothing changed. Available: cartoon / ballstick / sticks / spacefill / lines / surface / putty; use hide all to remove every representation`,
    }))
  }

  if (cmd === 'color' || cmd === 'colour') {
    // 逗号语法（PyMOL 惯例）：color element, ligand / color red, chain A —— 与空格语法等价
    const { head, tail } = commaSplit(input.slice(parts[0].length).trim())
    const headWords = head.split(/\s+/)
    const target = (headWords[0] ?? '').toLowerCase()
    const selExpr = joinSel(headWords.slice(1).join(' '), tail)
    // PyMOL 兼容：color bfactor, rainbow / color b, bwr 自动转译为 spectrum b, <palette>
    if ((target === 'bfactor' || target === 'b') && /^(rainbow|bwr|red_white_blue|blue_white_red|viridis|plasma|magma|cyan_magenta)$/i.test(selExpr.trim())) {
      return runCommand(`spectrum b, ${selExpr.trim()}`)
    }
    const scheme = SCHEME_ALIASES[target]
    const css = parseCssColor(target)
    if (!scheme && !css) return err(tt({ zh: `未知颜色 "${headWords[0]}"。可用方案: ${Object.keys(SCHEME_ALIASES).join(', ')} 或 #hex / 颜色名`, en: `Unknown color "${headWords[0]}". Available schemes: ${Object.keys(SCHEME_ALIASES).join(', ')} or #hex / color names` }))
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    // r77 选择泄漏修复：color <色>, <表达式> 的表达式是命令参数而非用户选择意图——
    // 旧版走 selectFromExpr 落全局选择，琥珀色选择光晕恰好罩住刚上色的残基
    // （盐桥模板蓝色被掩蔽不显的根因）；改为「保存→临时选择→上色→恢复」——
    // 与 r59-a2 #6 zoom 的非突变语义对齐（PyMOL：命令内表达式不扰动 (sele)）
    const prevSel = selExpr ? { structureId: s.selection.structureId, indices: s.selection.indices } : null
    if (selExpr) {
      const res = s.selectFromExpr(selExpr)
      if (res.error) return err(tt({ zh: `选择错误: ${res.error}`, en: `Selection error: ${res.error}` }))
    }
    if (scheme === 'sasa') {
      const data = dataRegistry.get(s.activeId)
      if (data && !data.sasa) {
        // 触发计算（小结构同步完成；大结构 worker，完成后自动烘焙上色）
        const eng = engineRef.current
        const r = eng?.requestSasa(s.activeId)
        if (!r?.done) {
          // r59-a2 #2 修复：命令路径也要登记烘焙回调（旧版漏掉——worker 完成后从不自动上色）
          eng?.queueSasaBake(s.activeId)
          restoreSelection(prevSel)
          return ok(tt({ zh: 'SASA 后台计算中（Web Worker）——完成后将自动按暴露度着色（埋藏蓝紫 → 暴露橙红）', en: 'SASA computing in background (Web Worker) — will auto-color by exposure when done (buried blue-violet → exposed orange-red)' }))
        }
      }
    }
    s.applyColor(scheme ?? css!)
    restoreSelection(prevSel)
    // r121-c：疏水性回执附残基构成统计（同族方案 sasa 的「有数说话」口径——
    // 疏水 KD>0 / 亲水 KD<0 / 表外(核酸配体等)三类计数，图例刻度方向一并提示）
    let hydroNote = ''
    if (scheme === 'hydrophobicity') {
      const data = dataRegistry.get(s.activeId)
      if (data) {
        let nPhob = 0, nPhil = 0, nOther = 0
        const seen = new Set<number>()
        for (let i = 0; i < data.atoms.count; i++) {
          const ri = data.atomResidue[i]
          if (seen.has(ri)) continue
          seen.add(ri)
          const kd = data.residues[ri]?.polymer ? hydropathy(data.atoms.resNames[i]) : null
          if (kd == null) nOther++
          else if (kd > 0) nPhob++
          else nPhil++
        }
        hydroNote = tt({
          zh: `——亲水青 −4.5 → 疏水琥珀 +4.5（碳渐变，杂原子保元素色）；残基构成：疏水 ${nPhob} · 亲水 ${nPhil} · 表外 ${nOther}（核酸/配体/水）`,
          en: ` — hydrophilic teal −4.5 → hydrophobic amber +4.5 (carbons gradient; heteroatoms keep element colors); residues: ${nPhob} hydrophobic · ${nPhil} hydrophilic · ${nOther} off-scale (nucleic/ligands/water)`,
        })
      }
    }
    // r123-c：B 因子回执附范围统计（kd 残基构成统计同族的「有数说话」口径——
    // min–max 范围 + 高柔性残基占比（CA 中 B > min + 0.8·(max−min)，即管径最粗档）。
    // putty 柔性分析技能报告的数值域：回填正则从本回执提取）
    let bfactorNote = ''
    if (scheme === 'bfactor') {
      const data = dataRegistry.get(s.activeId)
      if (data) {
        let min = Infinity, max = -Infinity
        const n = data.atoms.count
        for (let i = 0; i < n; i++) {
          const v = data.atoms.bfactors[i]
          if (!Number.isFinite(v)) continue
          if (v < min) min = v
          if (v > max) max = v
        }
        if (min <= max && Number.isFinite(min)) {
          const hi = min + 0.8 * (max - min)
          let ca = 0, flex = 0
          for (let i = 0; i < n; i++) {
            if (data.atoms.names[i] === 'CA') {
              ca++
              if (data.atoms.bfactors[i] > hi) flex++
            }
          }
          bfactorNote = tt({
            zh: `——低蓝 → 高红连续渐变；B 因子范围 ${min.toFixed(1)}–${max.toFixed(1)}${ca ? ` · 高柔性残基（>80% 分位）${flex}/${ca}` : ''}`,
            en: ` — low blue → high red continuous gradient; B-factor range ${min.toFixed(1)}–${max.toFixed(1)}${ca ? ` · high-flexibility residues (>80th pct) ${flex}/${ca}` : ''}`,
          })
        }
      }
    }
    let potNote = ''
    if (scheme === 'esp' || scheme === 'mlp') {
      const data = dataRegistry.get(s.activeId)
      if (data) {
        const field = computeSurfacePotentialField(data)
        if (scheme === 'esp') {
          potNote = tt({
            zh: `——库仑静电势（ε=4r，红负电 −10 → 白 0 → 蓝正电 +10 kcal/(mol·e)）；范围 ${field.espMin.toFixed(1)}–${field.espMax.toFixed(1)} · 显著负电原子 ${field.espNegCount} · 显著正电原子 ${field.espPosCount}`,
            en: ` — Coulombic ESP (ε=4r, red −10 → white 0 → blue +10 kcal/(mol·e)); range ${field.espMin.toFixed(1)}–${field.espMax.toFixed(1)} · negative atoms ${field.espNegCount} · positive atoms ${field.espPosCount}`,
          })
        } else {
          potNote = tt({
            zh: `——分子亲脂势 MLP（青亲水 −1 → 白 0 → 金疏水 +1）；范围 ${field.mlpMin.toFixed(2)}–${field.mlpMax.toFixed(2)} · 亲水原子 ${field.mlpPhilCount} · 疏水原子 ${field.mlpPhobCount}`,
            en: ` — Molecular Lipophilicity Potential (cyan −1 → white 0 → gold +1); range ${field.mlpMin.toFixed(2)}–${field.mlpMax.toFixed(2)} · hydrophilic ${field.mlpPhilCount} · lipophilic ${field.mlpPhobCount}`,
          })
        }
      }
    }
    ok(tt({ zh: `已上色: ${scheme ? tt(COLOR_SCHEME_LABELS[scheme]) : css}${selExpr ? ` (${selExpr})` : ''}${hydroNote}${bfactorNote}${potNote}`, en: `Colored: ${scheme ? tt(COLOR_SCHEME_LABELS[scheme]) : css}${selExpr ? ` (${selExpr})` : ''}${hydroNote}${bfactorNote}${potNote}` }))
    return
  }

  if (cmd === 'reset_colors' || cmd === 'recolor') {
    useMolStore.getState().resetColors(parts[1] ? 'selection' : 'structure')
    return ok(tt({ zh: '已重置颜色', en: 'Colors reset' }))
  }

  if (cmd === 'bg' || cmd === 'background') {
    const css = parseCssColor((parts[1] ?? '').toLowerCase())
    if (!css) return err(tt({ zh: '用法: bg <#hex 或颜色名>', en: 'Usage: bg <#hex or color name>' }))
    useMolStore.getState().updateSettings({ background: css, backgroundPinned: true })
    return ok(tt({ zh: `背景色 → ${css}`, en: `Background color → ${css}` }))
  }

  if (cmd === 'zoom' || cmd === 'fit') {
    const rest = input.slice(parts[0].length).trim()
    // 推拉镜头：zoom in [倍率|%] / zoom out [倍率|%]（兼容 0.75、1.5、1.5x、2×、25% 等写法）
    const zoomArg = rest.toLowerCase()
    const dollyMatch = zoomArg.match(/^(in|out)(?:[\s,]+([\d.]+)\s*(x|×|%)?)?$/)
    if (dollyMatch) {
      const dir = dollyMatch[1]
      const rawNum = dollyMatch[2] ? parseFloat(dollyMatch[2]) : NaN
      const unit = dollyMatch[3] ?? ''
      if (dir === 'in') {
        const distScale = Number.isFinite(rawNum) && rawNum > 0
          ? unit === '%'
            ? Math.max(0.05, Math.min(0.98, 1 / (1 + rawNum / 100)))
            : Math.max(0.05, Math.min(0.98, rawNum > 1 ? 1 / rawNum : rawNum < 1 ? rawNum : 0.72))
          : 0.72
        // 引擎可能尚未挂载（欢迎页首发 load 后立即 zoom 的命令链）——入队等待，不静默丢失
        whenEngineReady(() => engineRef.current?.dollyCamera(distScale))
        return ok(tt({
          zh: `已拉近（距离 ×${distScale.toFixed(2)}；zoom <选择> 可聚焦特定部分）`,
          en: `Zoomed in (distance ×${distScale.toFixed(2)}; zoom <selection> focuses a specific part)`,
        }))
      } else {
        const distScale = Number.isFinite(rawNum) && rawNum > 0
          ? unit === '%'
            ? Math.max(1.02, Math.min(20, 1 + rawNum / 100))
            : Math.max(1.02, Math.min(20, rawNum < 1 ? 1 / rawNum : rawNum > 1 ? rawNum : 1.38))
          : 1.38
        whenEngineReady(() => engineRef.current?.dollyCamera(distScale))
        return ok(tt({
          zh: `已拉远（距离 ×${distScale.toFixed(2)}；zoom 无参数回到全量适配）`,
          en: `Zoomed out (distance ×${distScale.toFixed(2)}; bare zoom re-fits everything)`,
        }))
      }
    }
    // 逗号语法 + 可选缓冲距离（PyMOL：zoom ligand, 5 → 聚焦后退 5 Å）
    const { head, tail } = commaSplit(rest)
    const buffer = parseFloat(tail)
    const selExpr = head.trim()
    const s = useMolStore.getState()
    if (selExpr) {
      // r59-a2 #6 修复：zoom 是纯取景命令（PyMOL 语义），不该改写「当前选择」——
      // 旧版走 selectFromExpr 落 setSelection，其后裸 color/util cbc 作用域被静默缩小
      const evalRes = evalActiveSelection(selExpr)
      if (evalRes.error) return err(evalRes.error)
      if (!evalRes.indices.length) return err(tt({ zh: `选择 "${selExpr}" 命中 0 个原子（zoom 需要非空选择）`, en: `Selection "${selExpr}" matched 0 atoms (zoom needs a non-empty selection)` }))
      const sid = s.activeId!
      const sel = { structureId: sid, indices: evalRes.indices }
      // 多实例均布提示（纯数据层计算，不依赖引擎）：选择覆盖 2~12 个彼此远离的残基拷贝
      // （如血红蛋白 4×HEM）时全部入框会拉远到全景——输出单实例聚焦写法供用户/修正轮参考
      let spreadNote = ''
      const zdata = sel.structureId ? dataRegistry.get(sel.structureId) : null
      if (zdata && sel.indices.length >= 2) {
        const insts = groupInstances(zdata, sel.indices)
        if (insts.length >= 2 && insts.length <= 12) {
          const cents = insts.map(inst => {
            let cx = 0, cy = 0, cz = 0
            for (const i of inst.indices) { cx += zdata.atoms.positions[i * 3]; cy += zdata.atoms.positions[i * 3 + 1]; cz += zdata.atoms.positions[i * 3 + 2] }
            return [cx / inst.indices.length, cy / inst.indices.length, cz / inst.indices.length] as const
          })
          let minPair = Infinity
          for (let a = 0; a < cents.length; a++) for (let b = a + 1; b < cents.length; b++) {
            minPair = Math.min(minPair, Math.hypot(cents[a][0] - cents[b][0], cents[a][1] - cents[b][1], cents[a][2] - cents[b][2]))
          }
          if (minPair > 25) {
            const r0 = zdata.residues[zdata.atomResidue[insts[0].indices[0]]]
            const c0 = r0.chainId.trim() || 'A'
            spreadNote = tt({ zh: `——选择横跨 ${insts.length} 个远距拷贝（${insts.map(i => i.label).slice(0, 4).join('、')}${insts.length > 4 ? '…' : ''}）已全部入框；单拷贝特写：zoom (resn ${r0.resName} and chain ${c0}), 6`, en: ` — selection spans ${insts.length} distant copies (${insts.map(i => i.label).slice(0, 4).join(', ')}${insts.length > 4 ? '…' : ''}), all framed; single-copy close-up: zoom (resn ${r0.resName} and chain ${c0}), 6` })
          }
        }
      }
      // whenEngineReady：欢迎页→工作台切换瞬间引擎（MolViewer dynamic）可能仍在挂载中，
      // 直接 engineRef.current?.… 会静默落空（相机不动、命令链白跑）——入队，引擎就位后统一冲刷
      // r55：缓冲并入缓动终点（fitView opts.buffer）——旧「动画后瞬时 moveCamera」会互相覆盖
      whenEngineReady(() => {
        if (sel.structureId) engineRef.current?.fitView([{ structureId: sel.structureId, indices: sel.indices }], { buffer: isNaN(buffer) ? 0 : buffer })
      })
      return ok(tt({ zh: `缩放到 ${selExpr}${!isNaN(buffer) && buffer !== 0 ? `（缓冲 ${buffer > 0 ? '+' : ''}${buffer} Å）` : ''}${spreadNote}（平滑过渡）`, en: `Zoomed to ${selExpr}${!isNaN(buffer) && buffer !== 0 ? ` (buffer ${buffer > 0 ? '+' : ''}${buffer} Å)` : ''}${spreadNote} (smooth transition)` }))
    }
    whenEngineReady(() => engineRef.current?.fitView())
    return ok(tt({ zh: '缩放到全部结构（平滑过渡）', en: 'Zoomed to all structures (smooth transition)' }))
  }

  if (cmd === 'activate' || cmd === 'use') {
    const s = useMolStore.getState()
    const nameArg = parts[1]
    if (!nameArg) return err(tt({ zh: `用法：activate <结构名或PDB编号>（可用：${s.structures.map(x => x.name).join('、') || '无'}）`, en: `Usage: activate <structure name or PDB ID> (available: ${s.structures.map(x => x.name).join(', ') || 'none'})` }))
    const q = nameArg.toLowerCase()
    const found = s.structures.find(x =>
      x.name.toLowerCase() === q ||
      x.name.toLowerCase().startsWith(q) ||
      x.meta.pdbId?.toLowerCase() === q)
    if (!found) return err(tt({ zh: `未找到结构 "${nameArg}"（可用：${s.structures.map(x => x.name).join('、') || '无'}）`, en: `Structure "${nameArg}" not found (available: ${s.structures.map(x => x.name).join(', ') || 'none'})` }))
    if (found.id !== s.activeId) {
      useMolStore.getState().setActive(found.id)
      return ok(tt({ zh: `活动结构 → ${found.name}（show/hide/color/preset 等命令均作用于它）`, en: `Active structure → ${found.name} (show/hide/color/preset etc. act on it)` }))
    }
    return ok(tt({ zh: `${found.name} 已是活动结构`, en: `${found.name} is already the active structure` }))
  }

  // r78：disable/enable <名>（PyMOL 语义：整对象级隐藏/恢复；缺省作用于活动结构）
  // —— 构象 morph 模板收尾清理两个源结构用（morph 对象接管视口，源构象退场）
  if (cmd === 'disable' || cmd === 'enable') {
    const s = useMolStore.getState()
    if (!s.structures.length) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const hide = cmd === 'disable'
    const nameArg = parts.slice(1).join(' ').trim()
    const resolveByName = (q: string) => s.structures.find(x =>
      x.name.toLowerCase() === q.toLowerCase() ||
      x.name.toLowerCase().startsWith(q.toLowerCase()) ||
      x.meta.pdbId?.toLowerCase() === q.toLowerCase())
    const target = nameArg
      ? resolveByName(nameArg)
      : s.structures.find(x => x.id === s.activeId)
    if (!target) return err(tt({
      zh: `未找到结构 "${nameArg || '(活动)'}"（可用：${s.structures.map(x => x.name).join('、')}）`,
      en: `Structure "${nameArg || '(active)'}" not found (available: ${s.structures.map(x => x.name).join(', ')})`,
    }))
    if (target.visible === hide) {
      s.setStructureVisible(target.id, !hide)
      return ok(tt({
        zh: hide ? `已隐藏结构 ${target.name}（enable ${target.name} 恢复）` : `已恢复显示结构 ${target.name}`,
        en: hide ? `Structure ${target.name} hidden (enable ${target.name} to restore)` : `Structure ${target.name} shown again`,
      }))
    }
    return ok(tt({ zh: `${target.name} 已是${hide ? '隐藏' : '可见'}状态`, en: `${target.name} is already ${hide ? 'hidden' : 'visible'}` }))
  }

  if (cmd === 'spin') {
    const arg = (parts[1] ?? 'on').toLowerCase()
    const on = arg === 'on' || arg === '1' || arg === 'true'
    useMolStore.getState().updateSettings({ spin: on, ...(on ? { rock: false } : {}) })
    return ok(on ? tt({ zh: '自动旋转开启（S 切换）', en: 'Auto rotation on (S toggles)' }) : tt({ zh: '自动旋转关闭', en: 'Auto rotation off' }))
  }

  if (cmd === 'rock') {
    const arg = (parts[1] ?? 'on').toLowerCase()
    const on = arg === 'on' || arg === '1' || arg === 'true'
    useMolStore.getState().updateSettings({ rock: on, ...(on ? { spin: false } : {}) })
    return ok(on ? tt({ zh: '相机摇摆开启（±26°，R 切换）', en: 'Camera rocking on (±26°, R toggles)' }) : tt({ zh: '相机摇摆关闭', en: 'Camera rocking off' }))
  }

  if (cmd === 'slab' || cmd === 'clip') {
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg === 'off' || arg === '0') {
      useMolStore.getState().updateSettings({ slab: false })
      return ok(tt({ zh: '裁剪关闭', en: 'Clipping off' }))
    }
    if (arg === 'on' || arg === '') {
      useMolStore.getState().updateSettings({ slab: true })
      return ok(tt({ zh: '剖面裁剪开启（支持 camera/x/y/z 轴向、invert 反转与 cap 封口）', en: 'Clipping enabled (supports camera/x/y/z axis, invert, and cap)' }))
    }
    if (arg === 'camera' || arg === 'cam' || arg === 'view' || arg === 'x' || arg === 'y' || arg === 'z') {
      const axis = (arg === 'cam' || arg === 'view' ? 'camera' : arg) as 'camera' | 'x' | 'y' | 'z'
      useMolStore.getState().updateSettings({ slab: true, slabAxis: axis })
      return ok(tt({ zh: `剖切轴向 → ${axis.toUpperCase()}`, en: `Clipping axis → ${axis.toUpperCase()}` }))
    }
    if (arg === 'invert' || arg === 'flip') {
      const cur = useMolStore.getState().settings
      const inv = !cur.slabInvert
      useMolStore.getState().updateSettings({ slab: true, slabInvert: inv })
      return ok(tt({ zh: `剖切方向已${inv ? '反转' : '恢复正向'}`, en: `Clipping direction ${inv ? 'inverted' : 'normal'}` }))
    }
    if (arg === 'cap') {
      const sub = (parts[2] ?? '').toLowerCase()
      const cur = useMolStore.getState().settings
      // 无参数 = 切换；显式 on/off = 设定
      const on = sub === 'on' || sub === '1' || sub === 'true' ? true
        : sub === 'off' || sub === '0' || sub === 'false' ? false
        : !cur.slabCap
      useMolStore.getState().updateSettings({ slab: true, slabCap: on })
      return ok(on
        ? tt({ zh: `切层截面封盖开启：剖面以平面色填充呈实心（set cap_color 可改色，当前 ${cur.capColor}）`, en: `Slab caps on: cross-sections filled solid with the cap color (set cap_color to change; currently ${cur.capColor})` })
        : tt({ zh: '切层截面封盖关闭（剖面为开放式空壳）', en: 'Slab caps off (open cross-sections)' }))
    }
    if (arg === 'center' || arg === 'reset') {
      useMolStore.getState().updateSettings({ slab: true, slabOffset: 0, slabAxis: 'camera', slabInvert: false })
      return ok(tt({ zh: '切层已回到环绕目标中心（偏移 0 Å，视线轴向）', en: 'Slab recentered on the orbit target (offset 0 Å, camera axis)' }))
    }
    if (arg === 'move') {
      const d = parseFloat(parts[2] ?? '')
      if (isNaN(d) || d === 0) return err(tt({ zh: '用法：slab move <±Å>（沿剖切轴移动中心）', en: 'Usage: slab move <±Å> (moves the slab center along the clipping axis)' }))
      const cur = useMolStore.getState().settings
      const off = Math.max(-80, Math.min(80, (cur.slabOffset ?? 0) + d))
      useMolStore.getState().updateSettings({ slab: true, slabOffset: off })
      return ok(tt({ zh: `切层位置 → ${off > 0 ? '+' : ''}${off.toFixed(1)} Å（slab move ${d > 0 ? '+' : ''}${d}）`, en: `Slab position → ${off > 0 ? '+' : ''}${off.toFixed(1)} Å (slab move ${d > 0 ? '+' : ''}${d})` }))
    }
    const n = parseFloat(arg)
    if (isNaN(n) || n <= 0) return err(tt({ zh: '用法：clip/slab <厚度Å> | off | camera|x|y|z | invert | move <±Å> | center | cap on|off', en: 'Usage: clip/slab <thickness Å> | off | camera|x|y|z | invert | move <±Å> | center | cap on|off' }))
    useMolStore.getState().updateSettings({ slab: true, slabThickness: n })
    return ok(tt({ zh: `裁剪厚度 → ${n} Å（切层中心在环绕目标处；slab move ± 调整位置）`, en: `Slab thickness → ${n} Å (centered on the orbit target; slab move ± adjusts position)` }))
  }

  if (cmd === 'perf') {
    const arg = (parts[1] ?? 'status').toLowerCase()
    const s = useMolStore.getState()
    if (arg === 'on') {
      s.updateSettings({ autoPerf: true })
      return ok(tt({ zh: '自动性能模式已开启：帧率持续偏低（<15 fps 约 3 秒）时自动关闭后处理并降低分辨率，恢复后自动还原', en: 'Auto performance mode on: when fps stays low (<15 fps for ~3 s), post-processing is disabled and resolution lowered automatically, restored on recovery' }))
    }
    if (arg === 'off') {
      s.updateSettings({ autoPerf: false })
      return ok(tt({ zh: '自动性能模式已关闭（若处于降级状态将立即还原画质设置）', en: 'Auto performance mode off (quality settings restored immediately if degraded)' }))
    }
    if (arg === 'restore') {
      const restored = engineRef.current?.perfManualRestore()
      return restored ? ok(tt({ zh: '已恢复降级前的画质设置（后处理 / 像素比）', en: 'Quality restored to pre-degrade values (post-processing / pixel ratio)' })) : ok(tt({ zh: '当前无降级基线，画质保持现状', en: 'No degrade baseline — quality unchanged' }))
    }
    if (arg === 'status') {
      const st = engineRef.current?.perfStatus()
      if (!st) return err(tt({ zh: '引擎未初始化', en: 'Engine not initialized' }))
      return ok(tt({
        zh: `自动性能模式：${st.autoPerf ? '开' : '关'} · 当前帧率 ${st.fps ? st.fps.toFixed(1) : '—'} fps · ${st.degraded ? '降级中（后处理已关、像素比 ×0.6）' : '正常'}${st.autoPerf ? '（perf off / perf restore 可随时手动干预）' : ''}`,
        en: `Auto performance mode: ${st.autoPerf ? 'on' : 'off'} · current ${st.fps ? st.fps.toFixed(1) : '—'} fps · ${st.degraded ? 'degraded (post-processing off, pixel ratio ×0.6)' : 'normal'}${st.autoPerf ? ' (perf off / perf restore to intervene anytime)' : ''}`,
      }))
    }
    return err(tt({ zh: '用法：perf on|off|status|restore', en: 'Usage: perf on|off|status|restore' }))
  }

  if (cmd === 'label') {
    const rawArg = input.slice(parts[0].length).trim()
    const arg = (parts[1] ?? 'on').toLowerCase()
    if (arg === 'off' || arg === 'clear') {
      useMolStore.getState().clearLabels()
      return ok(tt({ zh: '标签已清除', en: 'Labels cleared' }))
    }
    // 仅支持 label on / label off：PyMOL 的 label <选择>, "文本" 会静默误标当前选择，给出可执行纠偏提示
    if (rawArg && arg !== 'on') {
      return err(tt({
        zh: 'label 仅支持 label on | label off（标记/清除当前选择）；标记特定残基请先 select <选择表达式> 再 label on，清除全部标签用 label off 或 hide labels',
        en: 'label only supports label on | label off (label/clear the current selection); to label specific residues run select <expression> then label on; clear all labels with label off or hide labels',
      }))
    }
    const s = useMolStore.getState()
    if (!s.selection.structureId || !s.selection.indices.length) return err(tt({ zh: '请先选择原子', en: 'Select atoms first' }))
    s.addLabelsForSelection()
    return ok(tt({ zh: `已添加 ${s.selection.indices.length} 个标签`, en: `${s.selection.indices.length} labels added` }))
  }

  // ---------- PyMOL 兼容动词（r60：spectrum / iterate / alter / util.cbss / cell） ----------

  if (cmd === 'spectrum') {
    // PyMOL spectrum：按数值属性连续渐变上色。spectrum count / spectrum b, rainbow [起点色 终点色]
    const rest = input.slice(parts[0].length).trim()
    const { head, tail } = commaSplit(rest)
    const headWords = head.split(/\s+/).filter(Boolean)
    const attr = (headWords[0] ?? 'count').toLowerCase()
    const ATTRS: Record<string, 'spectrum' | 'bfactor' | 'uniform'> = {
      count: 'spectrum', rainbow: 'spectrum', spectrum: 'spectrum',
      b: 'bfactor', bfactor: 'bfactor', factor: 'bfactor',
    }
    const scheme = ATTRS[attr]
    if (!scheme) return err(tt({ zh: `spectrum 不支持的属性 "${headWords[0]}"。可用: count（链序渐变） / b（B 因子）`, en: `spectrum does not support property "${headWords[0]}". Available: count (chain-order gradient) / b (B-factor)` }))
    if (scheme === 'uniform') return err(tt({ zh: '属性错误', en: 'Invalid property' }))
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    // 可选自定义起终点色（PyMOL spectrum b, rainbow, blue red / spectrum b rainbow blue red）
    const tailWords = tail.split(/\s+/).filter(Boolean)
    let note = ''
    const colorWords: string[] = []
    if (tailWords.length >= 2) {
      const c1 = parseCssColor(tailWords[tailWords.length - 2])
      const c2 = parseCssColor(tailWords[tailWords.length - 1])
      if (c1 && c2) {
        colorWords.push(tailWords[tailWords.length - 2].toLowerCase(), tailWords[tailWords.length - 1].toLowerCase())
        note = tt({ zh: `（自定义起终点 ${c1}→${c2} 需「color ${scheme}」配合色板编辑，暂用内置渐变）`, en: ` (custom endpoints ${c1}→${c2} need "color ${scheme}" plus palette editing — using the built-in gradient for now)` })
      }
    }
    // 选择范围（可选）：spectrum b, rainbow, chain A —— 排除属性/配色/颜色词后的剩余
    const selWords = tailWords.filter(w => !['rainbow', 'count', 'b', 'bfactor', 'factor', ...colorWords].includes(w.toLowerCase()))
    const selExpr = selWords.join(' ')
    // r77 选择泄漏修复（同 color 命令）：范围表达式不落全局选择（琥珀光晕掩蔽渐变结果）
    const prevSel = selExpr ? { structureId: s.selection.structureId, indices: s.selection.indices } : null
    if (selExpr) {
      const res = s.selectFromExpr(selExpr)
      if (res.error) return err(tt({ zh: `选择错误: ${res.error}`, en: `Selection error: ${res.error}` }))
    }
    s.applyColor(scheme)
    restoreSelection(prevSel)
    return ok(tt({
      zh: `已按${scheme === 'bfactor' ? ' B 因子（低蓝 → 高红连续渐变）' : '链序（多链连续渐变）'}上色${note}${selExpr ? `（范围: ${selExpr}）` : ''}——PyMOL spectrum 兼容`,
      en: `Colored by ${scheme === 'bfactor' ? 'B-factor (low blue → high red continuous gradient)' : 'chain order (continuous gradient across chains)'}${note}${selExpr ? ` (scope: ${selExpr})` : ''} — PyMOL spectrum compatible`,
    }))
  }

  if (cmd === 'iterate') {
    // PyMOL iterate：遍历选择打印原子属性（只读）。iterate (chain A and name CA), print resi+resn
    const rest = input.slice(parts[0].length).trim()
    const { head, tail } = commaSplit(rest)
    const expr = (head || 'all').trim()
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const named = buildNamedMasks(s.activeId, data)
    const r = evaluateSelection(expr, { structure: data, named })
    if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
    const idx = maskToIndices(r.mask)
    if (!idx.length) return err(tt({ zh: `选择 "${expr}" 命中 0 个原子`, en: `Selection "${expr}" matched 0 atoms` }))
    // 表达式变量（PyMOL 词法子集）：model/name/resn/resi/chain/ss/b/q/elem/index
    const fields = (tail || 'name resn resi chain').split(/[\s,+]+/).filter(Boolean)
    const upper = 20 // 输出上限（防刷屏；PyMOL 无上限但命令行面板有）
    let n = 0
    ok(tt({ zh: `iterate ${expr ? `(${expr})` : '(all)'} —— ${idx.length.toLocaleString(loc())} 原子${idx.length > upper ? `（前 ${upper} 行）` : ''}:`, en: `iterate ${expr ? `(${expr})` : '(all)'} — ${idx.length.toLocaleString(loc())} atoms${idx.length > upper ? ` (first ${upper} rows)` : ''}:` }))
    for (const i of idx) {
      if (n >= upper) break
      const vals: Record<string, string | number> = {
        index: i + 1, model: s.activeId, name: data.atoms.names[i], resn: data.atoms.resNames[i],
        resi: data.atoms.resSeqs[i], chain: data.atoms.chainIds[i].trim() || 'A',
        ss: data.residues[data.atomResidue[i]].ss, b: data.atoms.bfactors[i].toFixed(2),
        q: data.atoms.occupancies[i].toFixed(2), elem: data.atoms.elements[i],
      }
      const line = fields.filter(f => f in vals).map(f => `${f}=${vals[f]}`).join('  ')
      if (line) { ok(`  ${line}`); n++ }
    }
    return ok(tt({ zh: `（变量可用: index / model / name / resn / resi / chain / ss / b / q / elem——完整输出可 save <file>.pdb 后离线分析）`, en: `(available variables: index / model / name / resn / resi / chain / ss / b / q / elem — for full output, save <file>.pdb and analyze offline)` }))
  }

  if (cmd === 'alter') {
    // PyMOL alter：修改原子属性（本工具支持 b / q / name——改坐标无意义，rep 自动重建）
    const rest = input.slice(parts[0].length).trim()
    const { head, tail } = commaSplit(rest)
    const expr = (head || '').trim()
    const assign = tail.match(/^(\w+)\s*=\s*(.+)$/)
    if (!expr || !assign) return err(tt({ zh: '用法：alter (选择), 属性=表达式。如 alter (chain A and name CA), b=50 · alter (resn HEM), q=1', en: 'Usage: alter (selection), property=expression. E.g. alter (chain A and name CA), b=50 · alter (resn HEM), q=1' }))
    const field = assign[1].toLowerCase()
    const valExpr = assign[2].trim()
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const named = buildNamedMasks(s.activeId, data)
    const r = evaluateSelection(expr, { structure: data, named })
    if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
    const idx = maskToIndices(r.mask)
    if (!idx.length) return err(tt({ zh: `选择 "${expr}" 命中 0 个原子`, en: `Selection "${expr}" matched 0 atoms` }))
    if (!['b', 'q', 'name'].includes(field)) return err(tt({ zh: `alter 暂支持 b / q / name（当前 "${field}"）——改坐标在本工具无意义（叠合/变换有专用命令）`, en: `alter currently supports b / q / name (got "${field}") — editing coordinates is meaningless here (superpose/transform have dedicated commands)` }))
    // 数值表达式：纯递归下降算术求值器（零 new Function / 零 unsafe-eval，支持 + - * / 括号、一元正负号与 b/q 原值引用；
    // 一次性编译成 AST 闭包供全量原子复用，彻底规避逐原子动态编译卡顿及负值替换产生 1--5 语法崩溃）
    let evalNumeric: ((b: number, q: number) => number) | null = null
    if (field !== 'name') {
      type Token = { t: 'num'; v: number } | { t: 'var'; v: 'b' | 'q' } | { t: 'op'; v: '+' | '-' | '*' | '/' | '(' | ')' }
      const tokens: Token[] = []
      let pos = 0
      let lexOk = true
      while (pos < valExpr.length) {
        const ch = valExpr[pos]
        if (/\s/.test(ch)) { pos++; continue }
        if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')') {
          tokens.push({ t: 'op', v: ch }); pos++; continue
        }
        if ((ch >= '0' && ch <= '9') || ch === '.') {
          const start = pos
          let dots = 0
          while (pos < valExpr.length && ((valExpr[pos] >= '0' && valExpr[pos] <= '9') || valExpr[pos] === '.')) {
            if (valExpr[pos] === '.') dots++
            pos++
          }
          const num = Number(valExpr.slice(start, pos))
          if (dots > 1 || !Number.isFinite(num)) { lexOk = false; break }
          tokens.push({ t: 'num', v: num }); continue
        }
        if ((ch === 'b' || ch === 'q') && (pos + 1 >= valExpr.length || !/[a-zA-Z0-9_]/.test(valExpr[pos + 1]))) {
          tokens.push({ t: 'var', v: ch }); pos++; continue
        }
        lexOk = false; break
      }
      if (!lexOk || tokens.length === 0) {
        return err(tt({ zh: `数值表达式非法 "${valExpr}"（仅数字、+ - * / 括号与 b/q 原值引用）`, en: `Invalid numeric expression "${valExpr}" (digits, + - * / parentheses, and b/q self-reference only)` }))
      }
      let idxTok = 0
      type ExprFn = (b: number, q: number) => number
      const parseExpr = (): ExprFn => {
        let left = parseTerm()
        while (idxTok < tokens.length) {
          const tk = tokens[idxTok]
          if (tk.t === 'op' && (tk.v === '+' || tk.v === '-')) {
            idxTok++
            const right = parseTerm()
            const prev = left
            left = tk.v === '+' ? (b, q) => prev(b, q) + right(b, q) : (b, q) => prev(b, q) - right(b, q)
          } else break
        }
        return left
      }
      const parseTerm = (): ExprFn => {
        let left = parseUnary()
        while (idxTok < tokens.length) {
          const tk = tokens[idxTok]
          if (tk.t === 'op' && (tk.v === '*' || tk.v === '/')) {
            idxTok++
            const right = parseUnary()
            const prev = left
            left = tk.v === '*' ? (b, q) => prev(b, q) * right(b, q) : (b, q) => prev(b, q) / right(b, q)
          } else break
        }
        return left
      }
      const parseUnary = (): ExprFn => {
        const tk = tokens[idxTok]
        if (tk && tk.t === 'op' && (tk.v === '+' || tk.v === '-')) {
          idxTok++
          const inner = parseUnary()
          return tk.v === '-' ? (b, q) => -inner(b, q) : inner
        }
        return parsePrimary()
      }
      const parsePrimary = (): ExprFn => {
        const tk = tokens[idxTok]
        if (!tk) throw new Error('unexpected end')
        if (tk.t === 'num') { idxTok++; const n = tk.v; return () => n }
        if (tk.t === 'var') { idxTok++; return tk.v === 'b' ? (b) => b : (_b, q) => q }
        if (tk.t === 'op' && tk.v === '(') {
          idxTok++
          const inner = parseExpr()
          const close = tokens[idxTok]
          if (!close || close.t !== 'op' || close.v !== ')') throw new Error('unclosed paren')
          idxTok++
          return inner
        }
        throw new Error('unexpected token')
      }
      try {
        const fn = parseExpr()
        if (idxTok !== tokens.length) throw new Error('trailing tokens')
        fn(1, 1) // 试求值验证结构完整
        evalNumeric = fn
      } catch {
        return err(tt({ zh: `数值表达式无法求值 "${valExpr}"`, en: `Numeric expression cannot be evaluated "${valExpr}"` }))
      }
    }
    let n = 0
    for (const i of idx) {
      if (field === 'name') { data.atoms.names[i] = valExpr.replace(/^["']|["']$/g, '') }
      else {
        const v = evalNumeric!(data.atoms.bfactors[i], data.atoms.occupancies[i])
        if (!isFinite(v)) continue
        if (field === 'b') data.atoms.bfactors[i] = v
        else data.atoms.occupancies[i] = Math.min(1, Math.max(0, v))
      }
      n++
    }
    // r99-main：b/q/name 是 rep 缓存哈希的第三类输入（既非坐标 rev 也非烘焙色
    // colorRev——旧版只 bumpVisual，而 visualRev 不入哈希）→ alter 后 putty 半径/
    // bfactor·spectrum-b 配色永不刷新。按影响补双 bump：putty 几何（b 半径）与选择
    // 求值（name）→ rev；spectrum b/bfactor 着色 → colorRev（保守正确）
    useMolStore.setState(st => ({
      structures: st.structures.map(x => x.id === s.activeId
        ? { ...x, rev: x.rev + 1, colorRev: x.colorRev + 1 }
        : x),
      visualRev: st.visualRev + 1,
    }))
    return ok(tt({ zh: `已修改 ${n.toLocaleString(loc())} 个原子的 ${field}（putty/spectrum b 可见效果）`, en: `Modified ${field} on ${n.toLocaleString(loc())} atoms (visible via putty/spectrum b)` }))
  }

  if (cmd === 'cell') {
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off' && arg !== '1' && arg !== '0') return err(tt({ zh: '用法：show cell / hide cell（CRYST1 晶胞盒，a红 b绿 c蓝）', en: 'Usage: show cell / hide cell (CRYST1 unit cell, a red b green c blue)' }))
    const s = useMolStore.getState()
    const on = arg ? ['on', '1'].includes(arg) : !s.settings.showCell
    s.updateSettings({ showCell: on })
    const st = s.activeId ? dataRegistry.get(s.activeId) : null
    const info = st?.crystal ? tt({ zh: `（${st.crystal.a.toFixed(1)}×${st.crystal.b.toFixed(1)}×${st.crystal.c.toFixed(1)}Å ${st.crystal.spaceGroup.trim()}）`, en: ` (${st.crystal.a.toFixed(1)}×${st.crystal.b.toFixed(1)}×${st.crystal.c.toFixed(1)} Å ${st.crystal.spaceGroup.trim()})` }) : tt({ zh: '（当前结构无 CRYST1 晶胞信息）', en: ' (no CRYST1 unit-cell info in this structure)' })
    return ok(on ? tt({ zh: `晶胞盒开启 ${info}——a 红 / b 绿 / c 蓝`, en: `Unit cell shown ${info} — a red / b green / c blue` }) : tt({ zh: '晶胞盒已关闭', en: 'Unit cell hidden' }))
  }

  if (cmd === 'isolate') {
    return runIsolateCommand(input, parts, ok, err)
  }

  if (cmd === 'chains' || cmd === 'chain' && (parts[1] ?? '').toLowerCase() === 'hide' || cmd === 'chain' && (parts[1] ?? '').toLowerCase() === 'show') {
    return runChainsCommand(input, parts, ok, err)
  }

  // r125：风格预设/场景组合预设随图版模板系统退役——scene 收敛为场景快照子命令族，
  // preset/style 保留表示法切换；完整风格工作流（背景/配色/相机/后处理组合）由
  // 56 支图版模板承接（figure <id> / templates 面板）
  if (cmd === 'scene') {
    const name = (parts[1] ?? '').toLowerCase()
    if (SCENE_SUBS.has(name)) {
      return runSceneCommand(parts, ok, err)
    }
    return err(tt({
      zh: `用法：scene save [名] / recall <名> / update <名> / del <名> / list / next / prev / clear——场景快照（相机+表示法+链隔离+环境一体）；完整风格工作流请用图版模板：figure <id>（templates 开库）`,
      en: `Usage: scene save [name] / recall <name> / update <name> / del <name> / list / next / prev / clear — scene snapshots (camera + representations + chain isolation + environment in one); for complete style workflows use figure templates: figure <id> (templates opens the library)`,
    }))
  }
  if (cmd === 'preset' || cmd === 'style') {
    const name = (parts[1] ?? '').toLowerCase()
    const p = PRESETS[name]
    if (p) {
      useMolStore.getState().applyPreset(name)
      if (name === 'publication') {
        return ok(tt({ zh: '已应用预设: 出版级互作——配体碳鲜绿单一色 · 口袋残基按到配体距离紫→粉渐变（杂原子元素色，主链+侧链完整显示）· 配体 6Å 内晶体水小球·已自动聚焦口袋。建议配 hbonds on 3.4 in byres(within 4.5 of (ligand)) and not water：氢键虚线是互作图的专业细节', en: 'Preset applied: publication-grade interactions — ligand carbons in a single fresh green · pocket residues in a violet→pink gradient by distance to ligand (hetero-atoms in element colors, backbone + side chains fully shown) · crystal waters within 6 Å of the ligand as small spheres · pocket auto-focused. Pair with hbonds on 3.4 in byres(within 4.5 of (ligand)) and not water: H-bond dashes are the professional touch of interaction figures' }))
      }
      if (name === 'bindingsite') {
        return ok(tt({ zh: '已应用预设: 结合口袋——口袋残基完整球棍（元素色）· 配体 6Å 内晶体水小球·已自动聚焦口袋', en: 'Preset applied: binding site — pocket residues as full ball-and-stick (element colors) · crystal waters within 6 Å of the ligand as small spheres · pocket auto-focused' }))
      }
      return ok(tt({ zh: `已应用预设: ${tt(p.label)}`, en: `Preset applied: ${tt(p.label)}` }))
    }
    return err(tt({
      zh: `未知预设 "${parts[1] ?? ''}"。可用: ${Object.keys(PRESETS).join(', ')}——完整风格工作流（背景/配色/相机/后处理组合）请用图版模板：figure <id>（templates 开库）`,
      en: `Unknown preset "${parts[1] ?? ''}". Available: ${Object.keys(PRESETS).join(', ')} — for complete style workflows (background / color / camera / post-processing combos) use figure templates: figure <id> (templates opens the library)`,
    }))
  }

  if (cmd === 'delete') {
    const name = parts[1]
    if (!name) return err(tt({ zh: '用法: delete <命名选择名>', en: 'Usage: delete <named selection name>' }))
    const s = useMolStore.getState()
    if (!s.namedSelections.find(n => n.name === name)) return err(tt({ zh: `未找到命名选择 "${name}"`, en: `Named selection "${name}" not found` }))
    s.deleteNamedSelection(name)
    return ok(tt({ zh: `已删除 ${name}`, en: `${name} deleted` }))
  }

  if (cmd === 'close') {
    // 关闭结构：close（活动）/ close all / close <名|前缀|PDBID>
    const s = useMolStore.getState()
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg === 'all' || arg === '*') {
      const n = s.structures.length
      if (!n) return err(tt({ zh: '当前没有已加载的结构', en: 'No structures loaded' }))
      for (const st of [...s.structures]) s.removeStructure(st.id)
      return ok(tt({ zh: `已关闭全部 ${n} 个结构（书签与时间轴保留；彻底重置用 session new）`, en: `Closed all ${n} structures (bookmarks and timeline kept; use session new for a full reset)` }))
    }
    let target = s.structures.find(x => x.id === s.activeId)
    if (arg) {
      target = s.structures.find(x =>
        x.name.toLowerCase() === arg ||
        x.name.toLowerCase().startsWith(arg) ||
        x.meta.pdbId?.toLowerCase() === arg)
      if (!target) return err(tt({ zh: `未找到结构 "${parts[1]}"（可用：${s.structures.map(x => x.name).join('、') || '无'}）`, en: `Structure "${parts[1]}" not found (available: ${s.structures.map(x => x.name).join(', ') || 'none'})` }))
    }
    if (!target) return err(tt({ zh: '没有活动结构（close <名> 指定，或 close all）', en: 'No active structure (specify close <name>, or close all)' }))
    const atoms = target.summary.atoms
    s.removeStructure(target.id)
    return ok(tt({ zh: `已关闭 ${target.name}（${atoms.toLocaleString(loc())} 原子）。结构卡片 X 按钮关闭时 toast 内可撤销`, en: `Closed ${target.name} (${atoms.toLocaleString(loc())} atoms). Undo is available in the toast when closing via the structure card X button` }))
  }

  if (cmd === 'clear' || cmd === 'reset') {
    const s = useMolStore.getState()
    const n = s.structures.length
    for (const st of [...s.structures]) s.removeStructure(st.id)
    return ok(n > 0 ? tt({ zh: `已清空所有结构（${n} 个；彻底重置含书签/时间轴用 session new）`, en: `Cleared all structures (${n}; use session new to also reset bookmarks/timeline)` }) : tt({ zh: '当前没有已加载的结构', en: 'No structures loaded' }))
  }

  // r126：orient membrane —— 膜法线（poreAxis 三级：链间对称→BIOMT 装配元数据→PCA）
  // 钉到屏幕竖直：脂双层板水平、胞外朝上的标准膜蛋白侧视构图。膜类模板族 r92
  // 「orient polymer + turn z 90」依赖 PCA≈膜法线的巧合——1PHO 轴修复后分叉 25.8°，
  // 巧合不再成立（模板已同步切换）。【必须先于主 orient 块】——主块把 'membrane'
  // 当选择表达式解析会提前 return（E2E 实测坑：分支排在主块后永不达）。
  if (cmd === 'orient' && (parts[1] ?? '').toLowerCase() === 'membrane') {
    const s = useMolStore.getState()
    const eng = engineRef.current
    if (!s.activeId) return err(tt({ zh: '没有活动结构（先加载膜蛋白，如 load 1pho / load 1bl8 / load 1fx8）', en: 'No active structure (load a membrane protein first, e.g. load 1pho / load 1bl8 / load 1fx8)' }))
    if (!eng) {
      // 视图切换窗口（与 orient 同语义）：入队等待冲刷
      whenEngineReady(() => engineRef.current?.orient(undefined, 'membrane'))
    } else {
      eng.orient(undefined, 'membrane')
    }
    return ok(tt({ zh: '视角已对齐膜法线（竖直：膜板水平、胞外朝上；对称轴/装配轴优先，PCA 兜底）', en: 'View aligned to the membrane normal (vertical: slab horizontal, extracellular up; symmetry / assembly axis first, PCA fallback)' }))
  }

  if (cmd === 'orient') {
    // 主轴对齐（PyMOL orient：PCA）；可带选择表达式（容忍逗号写法 orient ligand, 5）
    const rest = input.slice(parts[0].length).trim().replace(/,/g, ' ')
    const s = useMolStore.getState()
    const eng = engineRef.current
    if (!eng) {
      // 视图切换窗口（欢迎页 load 落地 → MolViewer dynamic 挂载中）：选择先行求值，
      // 相机操作入队等待冲刷（与 zoom 同语义）；空场景引擎永不来 → 诚实报错
      if (!s.structures.length) return err(tt({ zh: '引擎未就绪（先加载结构）', en: 'Engine not ready (load a structure first)' }))
      let refs: { structureId: string; indices: number[] }[] | undefined
      let cnt = 0
      if (rest) {
        if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
        const data = dataRegistry.get(s.activeId)
        if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
        const named = buildNamedMasks(s.activeId, data)
        const r = evaluateSelection(rest, { structure: data, named })
        if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
        const indices = maskToIndices(r.mask)
        if (!indices.length) return err(tt({ zh: '选择为空', en: 'Selection is empty' }))
        refs = [{ structureId: s.activeId, indices }]
        cnt = indices.length
      }
      whenEngineReady(() => engineRef.current?.orient(refs))
      return ok(cnt ? tt({ zh: `已按主轴对齐视角（${cnt.toLocaleString(loc())} 个原子，PCA）`, en: `View aligned to principal axes (${cnt.toLocaleString(loc())} atoms, PCA)` }) : tt({ zh: '已按主轴对齐视角（全部可见结构）', en: 'View aligned to principal axes (all visible structures)' }))
    }
    if (rest) {
      if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
      const data = dataRegistry.get(s.activeId)
      if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
      const named = buildNamedMasks(s.activeId, data)
      const r = evaluateSelection(rest, { structure: data, named })
      if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
      const indices = maskToIndices(r.mask)
      if (!indices.length) return err(tt({ zh: '选择为空', en: 'Selection is empty' }))
      eng.orient([{ structureId: s.activeId, indices }])
      return ok(tt({ zh: `已按主轴对齐视角（${indices.length.toLocaleString(loc())} 个原子，PCA）`, en: `View aligned to principal axes (${indices.length.toLocaleString(loc())} atoms, PCA)` }))
    }
    eng.orient()
    return ok(tt({ zh: '已按主轴对齐视角（全部可见结构）', en: 'View aligned to principal axes (all visible structures)' }))
  }

  if (cmd === 'turn') {
    // 对标 PyMOL turn：绕屏幕轴旋转相机（x=俯仰 y=水平方位 z=滚转）
    const axis = (parts[1] ?? '').toLowerCase()
    const deg = clampNum(parseFloat(parts[2] ?? ''), -180, 180, NaN)
    if (!/^[xyz]$/.test(axis) || isNaN(deg) || deg === 0) {
      return err(tt({ zh: '用法：turn <x|y|z> <±角度°>（x=俯仰 y=水平方位 z=滚转；如 turn y 30、turn x -15）', en: 'Usage: turn <x|y|z> <±degrees> (x = pitch, y = yaw, z = roll; e.g. turn y 30, turn x -15)' }))
    }
    const eng = engineRef.current
    if (!eng) {
      // 视图切换窗口：入队等待冲刷（与 zoom 同语义）；空场景引擎永不来 → 诚实报错
      if (!useMolStore.getState().structures.length) return err(tt({ zh: '引擎未就绪（先加载结构）', en: 'Engine not ready (load a structure first)' }))
      whenEngineReady(() => engineRef.current?.turnCamera(axis as 'x' | 'y' | 'z', deg))
    } else {
      eng.turnCamera(axis as 'x' | 'y' | 'z', deg)
    }
    const axisName = axis === 'x' ? tt({ zh: '水平屏轴（俯仰）', en: 'horizontal screen axis (pitch)' }) : axis === 'y' ? tt({ zh: '竖直屏轴（水平方位）', en: 'vertical screen axis (yaw)' }) : tt({ zh: '视线轴（滚转）', en: 'view axis (roll)' })
    return ok(tt({ zh: `视角旋转：绕${axisName} ${deg > 0 ? '+' : ''}${deg}°（turn 反向可退回）`, en: `View rotated: ${deg > 0 ? '+' : ''}${deg}° about the ${axisName} (turn back the other way to undo)` }))
  }

  if (cmd === 'move') {
    // 对标 PyMOL move：沿屏幕轴平移（x=右 y=上 z=推拉；正 z=远离主体）
    const axis = (parts[1] ?? '').toLowerCase()
    const d = clampNum(parseFloat(parts[2] ?? ''), -200, 200, NaN)
    if (!/^[xyz]$/.test(axis) || isNaN(d) || d === 0) {
      return err(tt({ zh: '用法：move <x|y|z> <±Å>（x=右移 y=上移 z=推拉；如 move z -10 拉近）', en: 'Usage: move <x|y|z> <±Å> (x = right, y = up, z = dolly; e.g. move z -10 to move closer)' }))
    }
    const eng = engineRef.current
    if (!eng) {
      // 视图切换窗口：入队等待冲刷（与 zoom 同语义）；空场景引擎永不来 → 诚实报错
      if (!useMolStore.getState().structures.length) return err(tt({ zh: '引擎未就绪（先加载结构）', en: 'Engine not ready (load a structure first)' }))
      whenEngineReady(() => engineRef.current?.moveCamera(axis as 'x' | 'y' | 'z', d))
    } else {
      eng.moveCamera(axis as 'x' | 'y' | 'z', d)
    }
    const axisName = axis === 'x' ? tt({ zh: '水平右移', en: 'right' }) : axis === 'y' ? tt({ zh: '竖直上移', en: 'up' }) : d > 0 ? tt({ zh: '推远', en: 'pushed away' }) : tt({ zh: '拉近', en: 'pulled closer' })
    return ok(tt({ zh: `视角平移：${axisName} ${d > 0 ? '+' : ''}${d} Å`, en: `View translated: ${axisName} ${d > 0 ? '+' : ''}${d} Å` }))
  }

  if (cmd === 'get_view') {
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    const st = eng.getCameraState()
    ok(JSON.stringify(st))
    return ok(tt({ zh: '↑ 复制此 JSON，用 set_view <JSON> 可恢复该视角（支持跨会话）', en: '↑ Copy this JSON and restore the view later with set_view <JSON> (works across sessions)' }))
  }

  if (cmd === 'set_view') {
    const rest = input.slice(parts[0].length).trim()
    if (!rest) return err(tt({ zh: '用法：set_view {"pos":[..],"target":[..],"up":[..]}（JSON 来自 get_view）', en: 'Usage: set_view {"pos":[..],"target":[..],"up":[..]} (JSON from get_view)' }))
    let parsed: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }
    try {
      parsed = JSON.parse(rest) as typeof parsed
    } catch {
      return err(tt({ zh: 'JSON 解析失败——请粘贴 get_view 输出的完整 JSON', en: 'JSON parse failed — paste the full JSON printed by get_view' }))
    }
    const eng = engineRef.current
    if (!eng) {
      // 视图切换窗口：入队等待冲刷（与 zoom 同语义）；空场景引擎永不来 → 诚实报错
      if (!useMolStore.getState().structures.length) return err(tt({ zh: '引擎未就绪（先加载结构）', en: 'Engine not ready (load a structure first)' }))
      whenEngineReady(() => engineRef.current?.animateCameraTo(parsed))
      return ok(tt({ zh: '视角已恢复（平滑过渡）', en: 'View restored (smooth transition)' }))
    }
    // r55：与 view 书签跳转同一路径（up 球面 slerp + 极点豁免 + 过渡手感三档）——录像不跳变
    eng.animateCameraTo(parsed)
    return ok(tt({ zh: '视角已恢复（平滑过渡）', en: 'View restored (smooth transition)' }))
  }

  if (cmd === 'view' || cmd === 'views' || cmd === 'bookmark') {
    useViewsStore.getState().hydrate()  // 首次（未装载）时从 localStorage 填充
    const vs = useViewsStore.getState() // hydrate 会替换 state 对象——必须重新获取
    const sub = (parts[1] ?? '').toLowerCase()
    // view from <选择>：从选择方向观察（口袋开口正对相机）——先于书签跳转判定
    if (sub === 'from') {
      const selExpr = input.slice(parts[0].length).trim().replace(/^from\s+/i, '').replace(/,/g, ' ').trim()
      const s = useMolStore.getState()
      if (!selExpr) return err(tt({ zh: '用法：view from <选择>（如 view from ligand / view from (resn HEM and chain A)）——从选择方向观察，口袋开口正对相机', en: 'Usage: view from <selection> (e.g. view from ligand / view from (resn HEM and chain A)) — look from the direction of the selection, pocket opening facing the camera' }))
      if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
      const data = dataRegistry.get(s.activeId)
      if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
      const named = buildNamedMasks(s.activeId, data)
      const r = evaluateSelection(selExpr, { structure: data, named })
      if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
      const indices = maskToIndices(r.mask)
      if (!indices.length) return err(tt({ zh: '选择为空', en: 'Selection is empty' }))
      const sid = s.activeId
      const eng = engineRef.current
      if (!eng) {
        // 视图切换窗口（欢迎页 load 落地 → MolViewer dynamic 挂载中）：入队等待冲刷——
        // 与 zoom 同语义（r47 模式），相机操作不因挂载时序失败；多配体兜底也在冲刷时执行
        whenEngineReady(() => {
          const e = engineRef.current
          if (!e) return
          if (e.viewFrom([{ structureId: sid!, indices }])) return
          const inst = nearestInstance(data, indices, e)
          if (inst) e.viewFrom([{ structureId: sid!, indices: inst.indices }])
        })
        return ok(tt({ zh: `视角 → 从「${selExpr}」方向观察（选择在前景、开口正对相机，17° 仰角增加纵深）`, en: `View → looking from "${selExpr}" (selection in the foreground, opening facing the camera, 17° elevation for depth)` }))
      }
      if (eng.viewFrom([{ structureId: sid!, indices }])) {
        return ok(tt({ zh: `视角 → 从「${selExpr}」方向观察（选择在前景、开口正对相机，17° 仰角增加纵深）`, en: `View → looking from "${selExpr}" (selection in the foreground, opening facing the camera, 17° elevation for depth)` }))
      }
      // 多配体兜底：选择质心贴近结构中心（如 ligand 覆盖 4 个 HEM 均布）→ 自动挑离相机目标最近的配体实例重试
      const inst = nearestInstance(data, indices, eng)
      if (inst && eng.viewFrom([{ structureId: s.activeId, indices: inst.indices }])) {
        return ok(tt({ zh: `视角 → 从「${selExpr}」方向观察——多配体均布已自动聚焦 ${inst.label}（选择在前景、开口正对相机）`, en: `View → looking from "${selExpr}" — evenly distributed ligands auto-focused on ${inst.label} (selection in the foreground, opening facing the camera)` }))
      }
      return err(tt({ zh: '选择贴近结构中心、方向无意义（多配体均布或深埋）——先 zoom (resn XXX and chain A), 6 聚焦单个配体，再 view from (resn XXX and chain A)（口袋正对相机）', en: 'Selection is near the structure center — direction is meaningless (evenly distributed ligands or deeply buried). First zoom (resn XXX and chain A), 6 to focus a single ligand, then view from (resn XXX and chain A) (pocket facing the camera)' }))
    }
    // 正交视角预设（先于书签跳转判定——与书签名不冲突）：view front/top/left/right/back/bottom/x/y/z
    const AXIS_VIEW_LABELS: Record<string, { zh: string; en: string }> = {
      front: { zh: '正面', en: 'front' }, back: { zh: '背面', en: 'back' }, top: { zh: '俯视', en: 'top' }, bottom: { zh: '仰视', en: 'bottom' }, left: { zh: '左视', en: 'left' }, right: { zh: '右视', en: 'right' },
      x: { zh: '右视（沿 X 轴）', en: 'right (along X)' }, y: { zh: '俯视（沿 Y 轴）', en: 'top (along Y)' }, z: { zh: '正面（沿 Z 轴）', en: 'front (along Z)' },
    }
    if (AXIS_VIEW_LABELS[sub]) {
      const eng = engineRef.current
      if (!eng) {
        // 视图切换窗口：入队等待冲刷（与 zoom 同语义）；空场景引擎永不来 → 诚实报错
        if (!useMolStore.getState().structures.length) return err(tt({ zh: '引擎未就绪（先加载结构）', en: 'Engine not ready (load a structure first)' }))
        whenEngineReady(() => engineRef.current?.setAxisView(sub))
        return ok(tt({ zh: `视角 → ${tt(AXIS_VIEW_LABELS[sub])}（保持目标点与距离，平滑过渡）`, en: `View → ${tt(AXIS_VIEW_LABELS[sub])} (target and distance kept, smooth transition)` }))
      }
      if (!eng.setAxisView(sub)) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
      return ok(tt({ zh: `视角 → ${tt(AXIS_VIEW_LABELS[sub])}（保持目标点与距离，平滑过渡）`, en: `View → ${tt(AXIS_VIEW_LABELS[sub])} (target and distance kept, smooth transition)` }))
    }
    if (!sub || sub === 'list' || sub === 'ls') {
      if (!vs.bookmarks.length) return ok(tt({ zh: '暂无视角书签——view save [名称] 保存当前视角（或快捷键 V）；view front/top/left/right 转正交视角；view from ligand 从配体方向观察', en: 'No view bookmarks yet — view save [name] saves the current view (or hotkey V); view front/top/left/right switches to orthographic views; view from ligand looks from the ligand direction' }))
      ok(tt({ zh: `视角书签（${vs.bookmarks.length}/${MAX_BOOKMARKS}）：`, en: `View bookmarks (${vs.bookmarks.length}/${MAX_BOOKMARKS}):` }))
      vs.bookmarks.forEach((b, i) => {
        const t = new Date(b.createdAt).toLocaleTimeString(tt({ zh: 'zh-CN', en: 'en-US' }), { hour: '2-digit', minute: '2-digit' })
        ok(`  ${String(i + 1).padEnd(2)}  ${b.name.padEnd(16)} ${t}${i < 9 ? '  [' + (i + 1) + ']' : ''}`)
      })
      return ok(tt({ zh: '跳转：view <序号|名称> / 数字键 1-9；删除：view del <序号|名称>；清空：view clear', en: 'Jump: view <number|name> / number keys 1-9; delete: view del <number|name>; clear all: view clear' }))
    }
    if (sub === 'save' || sub === 'add' || sub === 'snap') {
      const name = parts.slice(2).join(' ').trim() || undefined
      const bm = vs.addBookmark(name)
      if (!bm) return err(tt({ zh: `书签已达上限（${MAX_BOOKMARKS}）——先 view del 删除不再需要的书签`, en: `Bookmark limit reached (${MAX_BOOKMARKS}) — delete unneeded ones with view del first` }))
      const idx = useViewsStore.getState().bookmarks.length
      return ok(tt({ zh: `已保存视角书签「${bm.name}」${idx < 9 ? `（数字键 ${idx + 1} 或 view ${idx + 1} 跳转）` : ''}`, en: `View bookmark "${bm.name}" saved${idx < 9 ? ` (key ${idx + 1} or view ${idx + 1} to jump)` : ''}` }))
    }
    if (sub === 'clear') {
      vs.clearBookmarks()
      return ok(tt({ zh: '已清空所有视角书签', en: 'All view bookmarks cleared' }))
    }
    if (sub === 'del' || sub === 'rm' || sub === 'delete') {
      const arg = parts.slice(2).join(' ').trim()
      if (!arg) return err(tt({ zh: '用法：view del <序号|名称>', en: 'Usage: view del <number|name>' }))
      const n = Number(arg)
      const target = Number.isInteger(n) && n >= 1 ? vs.bookmarks[n - 1] : vs.bookmarks.find(b => b.name.toLowerCase() === arg.toLowerCase())
      if (!target) return err(tt({ zh: `找不到书签「${arg}」`, en: `Bookmark "${arg}" not found` }))
      vs.removeBookmark(target.id)
      return ok(tt({ zh: `已删除视角书签「${target.name}」`, en: `View bookmark "${target.name}" deleted` }))
    }
    // view <序号|名称> / view go <序号|名称>：跳转（平滑过渡；名称可含空格）
    const arg = (sub === 'go' || sub === 'goto' || sub === 'jump' ? parts.slice(2).join(' ') : parts.slice(1).join(' ')).trim()
    if (!arg) return err(tt({ zh: '用法：view save [名称] | view <序号|名称> | view del <序号|名称> | view clear', en: 'Usage: view save [name] | view <number|name> | view del <number|name> | view clear' }))
    const n = Number(arg)
    const target = Number.isInteger(n) && n >= 1 ? vs.bookmarks[n - 1] : vs.bookmarks.find(b => b.name.toLowerCase() === arg.toLowerCase())
    if (!target) return err(tt({ zh: `找不到书签「${arg}」——view list 查看现有书签`, en: `Bookmark "${arg}" not found — view list shows existing bookmarks` }))
    vs.restoreBookmark(target.id)
    return ok(tt({ zh: `已跳转到视角书签「${target.name}」`, en: `Jumped to view bookmark "${target.name}"` }))
  }

  if (cmd === 'tour' || cmd === 'demo') {
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'stop' || sub === 'exit' || sub === 'quit') {
      useTourStore.getState().stop()
      return ok(tt({ zh: '演示已结束', en: 'Tour ended' }))
    }
    if (!sub || sub === 'list' || sub === 'ls') {
      ok(tt({ zh: '引导式演示场景（逐步讲解 + 自动执行，←/→ 切换、Esc 结束）：', en: 'Guided tours (step-by-step narration + auto-execution, ←/→ to step, Esc to end):' }))
      for (const t of TOURS) ok(`  ${t.id.padEnd(14)} ${tt(t.title)}${tt({ zh: `（${t.steps.length} 步 · ≈${t.minutes} 分钟）`, en: ` (${t.steps.length} steps · ≈${t.minutes} min)` })}`)
      return ok(tt({ zh: '启动：tour <id>，如 tour quickstart；工具栏「演示」菜单同样可启动', en: 'Start: tour <id>, e.g. tour quickstart; the toolbar "Tours" menu works too' }))
    }
    const t = findTour(sub)
    if (!t) return err(tt({ zh: `未知演示「${sub}」——tour 查看可用场景`, en: `Unknown tour "${sub}" — run tour to list available tours` }))
    void useTourStore.getState().start(t.id)
    return ok(tt({ zh: `▶ 开始演示「${tt(t.title)}」——顶部引导卡片亮起，按 → 键继续`, en: `▶ Tour "${tt(t.title)}" started — guide card lit at the top, press → to continue` }))
  }

  if (cmd === 'count_atoms' || cmd === 'count') {
    const rest = input.slice(parts[0].length).trim()
    const s = useMolStore.getState()
    if (!rest) {
      let n = 0
      for (const x of s.structures) {
        if (!x.visible) continue
        n += dataRegistry.get(x.id)?.atoms.count ?? 0
      }
      return ok(tt({ zh: `可见结构共 ${n.toLocaleString(loc())} 个原子（${s.structures.filter(x => x.visible).length} 个对象）`, en: `${n.toLocaleString(loc())} atoms in visible structures (${s.structures.filter(x => x.visible).length} objects)` }))
    }
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const named = buildNamedMasks(s.activeId, data)
    const r = evaluateSelection(rest, { structure: data, named })
    if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
    return ok(tt({ zh: `选择包含 ${r.count.toLocaleString(loc())} 个原子（不改变当前选择）`, en: `Selection contains ${r.count.toLocaleString(loc())} atoms (current selection unchanged)` }))
  }

  if (cmd === 'create') {
    // create <名> = <选择>：从选择创建新对象（PyMOL 核心工作流）
    const rest = input.slice(parts[0].length).trim()
    const m = rest.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/)
    if (!m) return err(tt({ zh: '用法：create <新对象名> = <选择表达式>，如 create pocket = within 5 of resn HEM', en: 'Usage: create <new object name> = <selection expression>, e.g. create pocket = within 5 of resn HEM' }))
    const name = m[1]
    const expr = m[2].trim()
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = dataRegistry.get(s.activeId)
    const entry = s.structures.find(x => x.id === s.activeId)
    if (!data || !entry) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const named = buildNamedMasks(s.activeId, data)
    const r = evaluateSelection(expr, { structure: data, named })
    if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
    if (r.count === 0) return err(tt({ zh: '选择为空（0 个原子）', en: 'Selection is empty (0 atoms)' }))
    const indices = maskToIndices(r.mask)
    try {
      const t0 = performance.now()
      const sub = subsetStructure(data, indices, name)
      const ms = performance.now() - t0
      const id = useMolStore.getState().addStructure(sub, name, ms)
      // 生成 PDB 文本登记（会话持久化用；坐标为当前世界坐标）
      textRegistry.set(id, structureToPdbText(sub))
      useMolStore.getState().appendLog('out', tt({ zh: `已创建对象 ${name}：${sub.atoms.count.toLocaleString(loc())} 原子 · ${sub.residues.length} 残基 · ${ms.toFixed(0)} ms（源：${entry.name}）`, en: `Object ${name} created: ${sub.atoms.count.toLocaleString(loc())} atoms · ${sub.residues.length} residues · ${ms.toFixed(0)} ms (from: ${entry.name})` }))
      return ok(tt({ zh: `对象 "${name}" 已创建（${r.count.toLocaleString(loc())} 原子）——可用 show/color 独立控制，已自动登记进会话存档`, en: `Object "${name}" created (${r.count.toLocaleString(loc())} atoms) — control independently with show/color; registered in the session archive` }))
    } catch (e) {
      return err(tt({ zh: `创建失败：${e instanceof Error ? e.message : String(e)}`, en: `Create failed: ${e instanceof Error ? e.message : String(e)}` }))
    }
  }

  if (cmd === 'split_chains' || cmd === 'splitchains') {
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = dataRegistry.get(s.activeId)
    const entry = s.structures.find(x => x.id === s.activeId)
    if (!data || !entry) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const groups = data.chains.filter(c => c.type !== 'water')
    if (!groups.length) return err(tt({ zh: '没有非水链组可拆分', en: 'No non-water chain groups to split' }))
    if (groups.length > 24) return err(tt({ zh: `链组过多（${groups.length}）——请先用 create 缩小结构再拆分`, en: `Too many chain groups (${groups.length}) — use create to shrink the structure first, then split` }))
    // 重名链 ID 加序号（4HHB 同 ID 多组场景）
    const seen = new Map<string, number>()
    let created = 0
    const skippedWater = data.chains.length - groups.length
    for (const c of groups) {
      const base = (c.id || 'X').trim() || 'X'
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      const name = `${entry.name}_${base}${n > 1 ? `#${n}` : ''}`
      const idx: number[] = []
      for (let i = c.start; i < c.end; i++) idx.push(i)
      try {
        const sub = subsetStructure(data, idx, name)
        const id = useMolStore.getState().addStructure(sub, name, 0)
        textRegistry.set(id, structureToPdbText(sub))
        created++
      } catch {
        // 单链失败不阻断
      }
    }
    return ok(tt({ zh: `已拆分为 ${created} 个对象（跳过 ${skippedWater} 个水链组；重名链 ID 已加 # 序号）——对象在结构面板中独立可控`, en: `Split into ${created} objects (skipped ${skippedWater} water chain groups; duplicate chain IDs suffixed with #) — objects are independently controllable in the structure panel` }))
  }

  if (cmd === 'util') {
    const sub = (parts[1] ?? '').toLowerCase()
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const entry = s.structures.find(x => x.id === s.activeId)
    const data = entry ? dataRegistry.get(s.activeId) : null
    if (!entry || !data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    if (sub === 'cbc' || sub === 'chain') {
      s.applyColor('chain')
      return ok(tt({ zh: '已按链着色（util.cbc）', en: 'Colored by chain (util.cbc)' }))
    }
    if (sub === 'cnc') {
      s.applyColor('#b7bcc3')
      return ok(tt({ zh: '已整体灰化（util.cnc）', en: 'Colored overall gray (util.cnc)' }))
    }
    if (sub === 'ss') {
      s.applyColor('ss')
      return ok(tt({ zh: '已按二级结构着色（util.ss：螺旋红 · 折叠黄 · 环灰）', en: 'Colored by secondary structure (util.ss: helix red · sheet yellow · loop gray)' }))
    }
    if (sub === 'cbss') {
      // PyMOL util.cbss： cartoons 按二级结构（螺旋红折叠黄环灰）+ 其余元素色——最常用的卡通配色
      s.applyColor('ss')
      const st = useMolStore.getState()
      const e2 = st.structures.find(x => x.id === st.activeId)
      if (!e2) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
      const scope = st.selection.structureId === e2.id && st.selection.indices.length ? new Set(st.selection.indices) : null
      const overrides = { ...e2.colorOverrides }
      // SS 配色只写 polymer 残基；非聚合物原子（配体/水/离子）回元素色
      let n = 0
      for (let i = 0; i < data.atoms.count; i++) {
        const r = data.residues[data.atomResidue[i]]
        if (r.polymer) continue
        if (scope && !scope.has(i)) continue
        overrides[i] = '#c9cdd4'
        n++
      }
      useMolStore.setState(s2 => ({
        // r99-f1：纯 colorOverrides 写入改 bump colorRev（旧版 rev 误伤 hbond detKey/membraneKey）
        structures: s2.structures.map(x => x.id === e2.id ? { ...x, colorOverrides: overrides, colorRev: x.colorRev + 1 } : x),
        visualRev: s2.visualRev + 1,
      }))
      return ok(tt({ zh: `已 util.cbss：卡通按二级结构（螺旋红 · 折叠黄 · 环灰），配体/水/离子 ${n.toLocaleString(loc())} 原子回元素灰基色——PyMOL 经典组合`, en: `util.cbss: cartoons by secondary structure (helix red · sheet yellow · loop gray), ${n.toLocaleString(loc())} ligand/water/ion atoms back to element gray base — the classic PyMOL combo` }))
    }
    if (sub === 'cbao') {
      // PyMOL util.cbao：元素色 + 环境光遮蔽提示（本工具 ao 即 ssao）——PyMOL 用户迁移最顺手的「立体感一键」
      s.applyColor('element')
      const st = useMolStore.getState()
      if (!st.settings.ssao) st.updateSettings({ ssao: true })
      return ok(tt({ zh: '已 util.cbao：元素配色 + 环境光遮蔽开启（PyMOL 的 ambient occlusion——立体感提升；ssao off 关闭）', en: 'util.cbao: element coloring + ambient occlusion on (PyMOL-style AO — adds depth; ssao off to disable)' }))
    }
    if (sub === 'cbaw' || sub === 'cbac') {
      // 元素着色 + 碳改白/灰（PyMOL 论文图风格：白底黑碳）
      s.applyColor('element')
      const st = useMolStore.getState()
      const e2 = st.structures.find(x => x.id === st.activeId)
      if (!e2) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
      const scope = st.selection.structureId === e2.id && st.selection.indices.length ? new Set(st.selection.indices) : null
      const overrides = { ...e2.colorOverrides }
      const hex = sub === 'cbaw' ? '#f7f8fa' : '#a9aeb5'
      let n = 0
      for (let i = 0; i < data.atoms.count; i++) {
        if (data.atoms.elements[i] !== 'C') continue
        if (scope && !scope.has(i)) continue
        overrides[i] = hex
        n++
      }
      useMolStore.setState(s2 => ({
        // r99-f1：同上——碳改色是纯着色路径，bump colorRev
        structures: s2.structures.map(x => x.id === e2.id ? { ...x, colorOverrides: overrides, colorRev: x.colorRev + 1 } : x),
        visualRev: s2.visualRev + 1,
      }))
      return ok(tt({ zh: `已按元素着色 + 碳${sub === 'cbaw' ? '白' : '灰'}（util.${sub}，${n.toLocaleString(loc())} 个碳原子）——适合白底论文图`, en: `Element coloring + ${sub === 'cbaw' ? 'white' : 'gray'} carbons (util.${sub}, ${n.toLocaleString(loc())} carbon atoms) — good for white-background figures` }))
    }
    return err(tt({ zh: '用法：util cbc | cnc | ss | cbss | cbao | cbaw | cbac（按链 / 灰化 / 二级结构 / SS卡通+配体基色 / 元素+AO立体 / 元素+白碳 / 元素+灰碳）', en: 'Usage: util cbc | cnc | ss | cbss | cbao | cbaw | cbac (by-chain / gray / secondary structure / SS cartoon + ligand base color / element + AO depth / element + white C / element + gray C)' }))
  }

  if (cmd === 'set') {
    // 容忍 PyMOL 逗号语法：set transparency, 0.25
    const key = (parts[1] ?? '').toLowerCase().replace(/,+$/, '')
    const rawVal = parts.slice(2).join(' ').trim().replace(/^,\s*/, '')
    if (!key || !rawVal) return err(tt({ zh: '用法：set <项> <值>。可用：ambient / direct / fill / specular / fog / fog_strength / fov / spin_speed / transition / quality / stereo / axes / outline / outline_strength / outline_thickness / fps / auto_perf / cap_color / cap_shading / transparency / sphere_scale / stick_radius / cartoon_width / bg_follow', en: 'Usage: set <key> <value>. Available: ambient / direct / fill / specular / fog / fog_strength / fov / spin_speed / transition / quality / stereo / axes / outline / outline_strength / outline_thickness / fps / auto_perf / cap_color / cap_shading / transparency / sphere_scale / stick_radius / cartoon_width / bg_follow' }))
    const s = useMolStore.getState()
    const num = parseFloat(rawVal)
    const on = ['on', '1', 'true', 'open'].includes(rawVal.toLowerCase())
    const off = ['off', '0', 'false', 'close'].includes(rawVal.toLowerCase())
    if (num === 0 && !on && !off && rawVal !== '0') { /* 非数值非开关，稍后报错 */ }
    const repPatch = (patch: Partial<import('./types').RepConfig>) => {
      const st = useMolStore.getState()
      const entry = st.structures.find(x => x.id === st.activeId)
      if (!entry) return 0
      let n = 0
      for (const r of entry.reps) {
        if (patch.opacity !== undefined && r.type !== 'surface') continue
        if ((patch.ballScale !== undefined) && r.type !== 'spacefill' && r.type !== 'ballstick') continue
        if ((patch.stickRadius !== undefined) && r.type !== 'sticks' && r.type !== 'ballstick') continue
        if ((patch.cartoonWidth !== undefined) && r.type !== 'cartoon' && r.type !== 'putty') continue
        st.updateRep(entry.id, r.id, patch)
        n++
      }
      return n
    }
    switch (key) {
      case 'ambient': {
        if (isNaN(num)) return err(tt({ zh: '用法：set ambient <0-2>，默认 1', en: 'Usage: set ambient <0-2>, default 1' }))
        s.updateSettings({ lightAmbient: clampNum(num, 0, 2, 1) })
        return ok(tt({ zh: `环境光 → ${clampNum(num, 0, 2, 1)}（含环境贴图贡献）`, en: `Ambient light → ${clampNum(num, 0, 2, 1)} (incl. environment map contribution)` }))
      }
      case 'direct': case 'key': {
        if (isNaN(num)) return err(tt({ zh: '用法：set direct <0-3>，默认 1', en: 'Usage: set direct <0-3>, default 1' }))
        s.updateSettings({ lightKey: clampNum(num, 0, 3, 1) })
        return ok(tt({ zh: `主光强度 → ${clampNum(num, 0, 3, 1)}`, en: `Key light intensity → ${clampNum(num, 0, 3, 1)}` }))
      }
      case 'fill': {
        if (isNaN(num)) return err(tt({ zh: '用法：set fill <0-2>，默认 1', en: 'Usage: set fill <0-2>, default 1' }))
        s.updateSettings({ lightFill: clampNum(num, 0, 2, 1) })
        return ok(tt({ zh: `补光强度 → ${clampNum(num, 0, 2, 1)}`, en: `Fill light intensity → ${clampNum(num, 0, 2, 1)}` }))
      }
      case 'specular': {
        if (!on && !off) return err(tt({ zh: '用法：set specular on|off（关闭后无镜面高光，哑光质感）', en: 'Usage: set specular on|off (off = no specular highlights, matte look)' }))
        s.updateSettings({ specular: on })
        return ok(tt({ zh: `高光 ${on ? '开启' : '关闭'}（set specular off 得到哑光/论文风格渲染）`, en: `Specular ${on ? 'on' : 'off'} (set specular off gives a matte/paper-style render)` }))
      }
      case 'fog': {
        if (!on && !off) return err(tt({ zh: '用法：set fog on|off', en: 'Usage: set fog on|off' }))
        s.updateSettings({ fog: on })
        return ok(tt({ zh: `雾效 ${on ? '开启（远端淡化）' : '关闭'}`, en: `Fog ${on ? 'on (distance fade)' : 'off'}` }))
      }
      case 'bg_follow': {
        if (!on && !off) return err(tt({ zh: '用法：set bg_follow on|off（on = 主题切换时视口背景跟随；bg 命令会自动固定背景）', en: 'Usage: set bg_follow on|off (on = viewport background follows theme switches; the bg command pins it)' }))
        s.updateSettings({ backgroundPinned: !on })
        return ok(on ? tt({ zh: '背景恢复主题跟随（切换深浅主题时同步）', en: 'Background follows the theme again (syncs on light/dark switch)' }) : tt({ zh: '背景固定（不随主题切换）', en: 'Background pinned (does not follow theme)' }))
      }
      case 'bgcolor': case 'background': {
        // ChimeraX set bgColor <色>
        const css = parseCssColor(rawVal.toLowerCase())
        if (!css) return err(tt({ zh: '用法：set bgColor <#hex 或颜色名>（ChimeraX 风格；本工具 bg 命令同效）', en: 'Usage: set bgColor <#hex or color name> (ChimeraX style; same as the bg command here)' }))
        s.updateSettings({ background: css, backgroundPinned: true })
        return ok(tt({ zh: `背景色 → ${css}`, en: `Background color → ${css}` }))
      }
      case 'fog_strength': case 'fog_density': {
        if (isNaN(num)) return err(tt({ zh: '用法：set fog_strength <0-1>', en: 'Usage: set fog_strength <0-1>' }))
        s.updateSettings({ fog: true, fogStrength: clampNum(num, 0, 1, 0.5) })
        return ok(tt({ zh: `雾强度 → ${clampNum(num, 0, 1, 0.5)}（雾效已开启）`, en: `Fog strength → ${clampNum(num, 0, 1, 0.5)} (fog on)` }))
      }
      case 'fov': case 'field_of_view': {
        if (isNaN(num)) return err(tt({ zh: '用法：set fov <10-100>，默认 45', en: 'Usage: set fov <10-100>, default 45' }))
        s.updateSettings({ fov: clampNum(num, 10, 100, 45) })
        return ok(tt({ zh: `视场角 → ${clampNum(num, 10, 100, 45)}°（小值≈长焦）`, en: `Field of view → ${clampNum(num, 10, 100, 45)}° (small ≈ telephoto)` }))
      }
      case 'spin_speed': {
        if (isNaN(num)) return err(tt({ zh: '用法：set spin_speed <0.5-20>', en: 'Usage: set spin_speed <0.5-20>' }))
        s.updateSettings({ spinSpeed: clampNum(num, 0.5, 20, 2) })
        return ok(tt({ zh: `旋转速度 → ${clampNum(num, 0.5, 20, 2)}`, en: `Spin speed → ${clampNum(num, 0.5, 20, 2)}` }))
      }
      case 'transition': case 'cam_transition': {
        const t = rawVal.toLowerCase()
        if (!['quick', 'normal', 'cinematic'].includes(t)) return err(tt({ zh: '用法：set transition quick|normal|cinematic（视角书签/正交视角/场景恢复的飞行时长 0.35/0.65/1.2s）', en: 'Usage: set transition quick|normal|cinematic (flight duration for view bookmarks/axis views/scene recall: 0.35/0.65/1.2s)' }))
        s.updateSettings({ camTransition: t as 'quick' | 'normal' | 'cinematic' })
        return ok(tt({ zh: `视角过渡 → ${t === 'quick' ? '敏锐 0.35s' : t === 'normal' ? '标准 0.65s' : '电影 1.2s'}（场景面板「交互与动画」可同样切换）`, en: `Camera transition → ${t === 'quick' ? 'quick 0.35s' : t === 'normal' ? 'standard 0.65s' : 'cinematic 1.2s'} (also switchable in the scene panel under "Interaction & animation")` }))
      }
      case 'quality': {
        const q = rawVal.toLowerCase()
        if (!['low', 'medium', 'high'].includes(q)) return err(tt({ zh: '用法：set quality low|medium|high', en: 'Usage: set quality low|medium|high' }))
        s.updateSettings({ quality: q as 'low' | 'medium' | 'high' })
        return ok(tt({ zh: `画质 → ${q}（像素比与几何细分）`, en: `Quality → ${q} (pixel ratio and geometry detail)` }))
      }
      case 'stereo': {
        if (!on && !off) return err(tt({ zh: '用法：set stereo on|off 或 stereo on|off', en: 'Usage: set stereo on|off, or stereo on|off' }))
        s.updateSettings({ stereo: on })
        return ok(on ? tt({ zh: '红蓝立体开启（佩戴红蓝 3D 眼镜；GTAO 暂停）', en: 'Red-cyan stereo on (wear red-cyan 3D glasses; GTAO paused)' }) : tt({ zh: '立体渲染关闭', en: 'Stereo rendering off' }))
      }
      case 'axes': case 'show_axes': {
        if (!on && !off) return err(tt({ zh: '用法：set axes on|off（视口右上角坐标轴指示器）', en: 'Usage: set axes on|off (axis gizmo at the viewport top-right)' }))
        s.updateSettings({ showAxes: on })
        return ok(tt({ zh: `坐标轴指示器 ${on ? '开启（点击轴端可对齐视角）' : '关闭'}`, en: `Axis gizmo ${on ? 'on (click an axis tip to align the view)' : 'off'}` }))
      }
      case 'fps': case 'show_fps': {
        if (!on && !off) return err(tt({ zh: '用法：set fps on|off（状态栏性能指示器）', en: 'Usage: set fps on|off (status-bar performance indicator)' }))
        s.updateSettings({ showFps: on })
        return ok(tt({ zh: `性能指示器 ${on ? '开启（状态栏显示 FPS / 绘制调用 / 三角形数）' : '关闭'}`, en: `Performance indicator ${on ? 'on (status bar shows FPS / draw calls / triangles)' : 'off'}` }))
      }
      case 'seq_focus': case 'viewport_focus': {
        if (!on && !off) return err(tt({ zh: '用法：set seq_focus on|off（序列条视口聚焦指示）', en: 'Usage: set seq_focus on|off (sequence bar viewport-focus indicator)' }))
        s.updateSettings({ seqFocus: on })
        return ok(tt({ zh: `序列条视口聚焦 ${on ? '开启（视野内残基绿色下划线标记，切层裁剪同步感知）' : '关闭'}`, en: `Sequence viewport focus ${on ? 'on (in-view residues underlined in green; slab-aware)' : 'off'}` }))
      }
      case 'cap_color': case 'slab_cap_color': {
        const css = parseCssColor(rawVal.toLowerCase())
        if (!css) return err(tt({ zh: '用法：set cap_color <#hex 或颜色名>（切层剖面封盖色，默认 #ccd2d9）', en: 'Usage: set cap_color <#hex or color name> (slab cap color, default #ccd2d9)' }))
        s.updateSettings({ slab: true, slabCap: true, capColor: css })
        return ok(tt({ zh: `截面封盖色 → ${css}（slab cap 已开启）`, en: `Cap color → ${css} (slab caps on)` }))
      }
      case 'cap_shading': case 'slab_cap_shading': case 'depth_cue_cap': {
        if (!on && !off) return err(tt({ zh: '用法：set cap_shading on|off（封盖深度明暗：剖面远端加深，呈现层次）', en: 'Usage: set cap_shading on|off (cap depth shading: far side of the cross-section darkened for depth)' }))
        s.updateSettings({ capShading: on })
        return ok(on
          ? tt({ zh: '封盖深度明暗开启：剖面按视深由亮到暗渐变（远端加深），立体层次感增强', en: 'Cap depth shading on: cross-sections fade bright→dark with view depth (far side darkened), enhancing depth perception' })
          : tt({ zh: '封盖深度明暗关闭（剖面回到统一平面色）', en: 'Cap depth shading off (cross-sections back to a flat color)' }))
      }
      case 'auto_perf': case 'autoperf': {
        if (!on && !off) return err(tt({ zh: '用法：set auto_perf on|off（低帧率自动降级，恢复后自动还原）', en: 'Usage: set auto_perf on|off (auto-degrade on low fps, auto-restore on recovery)' }))
        s.updateSettings({ autoPerf: on })
        return ok(on ? tt({ zh: '自动性能模式开启（帧率持续偏低时自动关闭后处理并降分辨率）', en: 'Auto performance mode on (post-processing off and resolution lowered when fps stays low)' }) : tt({ zh: '自动性能模式关闭（画质设置已还原）', en: 'Auto performance mode off (quality settings restored)' }))
      }
      case 'outline': case 'silhouettes': case 'silhouette': {
        if (!on && !off) return err(tt({ zh: '用法：set outline on|off（出版级轮廓线；或 outline on 1.1 1；ChimeraX 称 silhouettes）', en: 'Usage: set outline on|off (publication-grade outlines; or outline on 1.1 1; ChimeraX calls them silhouettes)' }))
        s.updateSettings({ outline: on })
        return ok(tt({ zh: `轮廓线 ${on ? '开启（Sobel 深度+亮度描边；ray 静帧同样生效；ChimeraX silhouettes 同义）' : '关闭'}`, en: `Outlines ${on ? 'on (Sobel depth+brightness edges; applies to ray stills too; ChimeraX silhouettes synonym)' : 'off'}` }))
      }
      case 'outline_strength': {
        if (isNaN(num)) return err(tt({ zh: '用法：set outline_strength <0.2-3>，默认 1', en: 'Usage: set outline_strength <0.2-3>, default 1' }))
        s.updateSettings({ outline: true, outlineStrength: clampNum(num, 0.2, 3, 1) })
        return ok(tt({ zh: `轮廓线强度 → ${clampNum(num, 0.2, 3, 1).toFixed(1)}（已开启）`, en: `Outline strength → ${clampNum(num, 0.2, 3, 1).toFixed(1)} (on)` }))
      }
      case 'outline_thickness': {
        if (isNaN(num)) return err(tt({ zh: '用法：set outline_thickness <1-4>（像素采样步长），默认 1.2', en: 'Usage: set outline_thickness <1-4> (pixel sample step), default 1.2' }))
        s.updateSettings({ outline: true, outlineThickness: clampNum(num, 1, 4, 1.2) })
        return ok(tt({ zh: `轮廓线粗细 → ${clampNum(num, 1, 4, 1.2).toFixed(1)}px（已开启）`, en: `Outline thickness → ${clampNum(num, 1, 4, 1.2).toFixed(1)}px (on)` }))
      }
      case 'transparency': case 'surface_opacity': {
        if (isNaN(num)) return err(tt({ zh: '用法：set transparency <0-1>（0=不透明，作用于表面表示）', en: 'Usage: set transparency <0-1> (0 = opaque; applies to surface representations)' }))
        const opacity = clampNum(1 - num, 0.05, 1, 0.6)
        const n = repPatch({ opacity })
        return n ? ok(tt({ zh: `表面不透明度 → ${opacity.toFixed(2)}（${n} 个表面表示）`, en: `Surface opacity → ${opacity.toFixed(2)} (${n} surface representation(s))` })) : err(tt({ zh: '当前结构没有表面表示（先 show surface）', en: 'No surface representation in the current structure (show surface first)' }))
      }
      case 'sphere_scale': case 'ball_scale': {
        if (isNaN(num)) return err(tt({ zh: '用法：set sphere_scale <0.2-3>', en: 'Usage: set sphere_scale <0.2-3>' }))
        const n = repPatch({ ballScale: clampNum(num, 0.2, 3, 1) })
        return n ? ok(tt({ zh: `球体倍率 → ${clampNum(num, 0.2, 3, 1)}（${n} 个表示）`, en: `Sphere scale → ${clampNum(num, 0.2, 3, 1)} (${n} representation(s))` })) : err(tt({ zh: '没有球体类表示（spacefill / ballstick）', en: 'No sphere representation (spacefill / ballstick)' }))
      }
      case 'stick_radius': {
        if (isNaN(num)) return err(tt({ zh: '用法：set stick_radius <0.05-0.5 Å>', en: 'Usage: set stick_radius <0.05-0.5 Å>' }))
        const n = repPatch({ stickRadius: clampNum(num, 0.05, 0.5, 0.16) })
        return n ? ok(tt({ zh: `棍半径 → ${clampNum(num, 0.05, 0.5, 0.16)} Å（${n} 个表示）`, en: `Stick radius → ${clampNum(num, 0.05, 0.5, 0.16)} Å (${n} representation(s))` })) : err(tt({ zh: '没有棍类表示（sticks / ballstick）', en: 'No stick representation (sticks / ballstick)' }))
      }
      case 'cartoon_width': {
        if (isNaN(num)) return err(tt({ zh: '用法：set cartoon_width <0.3-4>', en: 'Usage: set cartoon_width <0.3-4>' }))
        const n = repPatch({ cartoonWidth: clampNum(num, 0.3, 4, 1) })
        return n ? ok(tt({ zh: `cartoon 宽度 → ${clampNum(num, 0.3, 4, 1)}（${n} 个表示）`, en: `Cartoon width → ${clampNum(num, 0.3, 4, 1)} (${n} representation(s))` })) : err(tt({ zh: '没有 cartoon 表示', en: 'No cartoon representation' }))
      }
      default:
        return err(tt({ zh: `未知设置项 "${key}"。可用：ambient, direct, fill, specular, fog, fog_strength, fov, spin_speed, transition, quality, stereo, axes, outline, outline_strength, outline_thickness, fps, auto_perf, cap_color, cap_shading, transparency, sphere_scale, stick_radius, cartoon_width`, en: `Unknown setting "${key}". Available: ambient, direct, fill, specular, fog, fog_strength, fov, spin_speed, transition, quality, stereo, axes, outline, outline_strength, outline_thickness, fps, auto_perf, cap_color, cap_shading, transparency, sphere_scale, stick_radius, cartoon_width` }))
    }
  }

  if (cmd === 'stereo') {
    const arg = (parts[1] ?? 'on').toLowerCase()
    const on = arg === 'on' || arg === '1' || arg === 'true'
    useMolStore.getState().updateSettings({ stereo: on })
    return ok(on ? tt({ zh: '红蓝立体开启（佩戴红蓝 3D 眼镜观看；GTAO 在立体模式下暂停）', en: 'Red-cyan stereo on (wear red-cyan 3D glasses; GTAO paused in stereo mode)' }) : tt({ zh: '立体渲染关闭', en: 'Stereo rendering off' }))
  }

  if (cmd === 'axes' || cmd === 'axis' || cmd === 'gizmo') {
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off' && arg !== '1' && arg !== '0') return err(tt({ zh: '用法：axes on|off（视口右上角坐标轴指示器）', en: 'Usage: axes on|off (axis gizmo at the viewport top-right)' }))
    const s = useMolStore.getState()
    const on = arg ? ['on', '1'].includes(arg) : !s.settings.showAxes
    s.updateSettings({ showAxes: on })
    return ok(on ? tt({ zh: '坐标轴指示器开启（视口右上角；点击轴端对齐视角）', en: 'Axis gizmo on (viewport top-right; click an axis tip to align the view)' }) : tt({ zh: '坐标轴指示器已关闭', en: 'Axis gizmo off' }))
  }

  if (cmd === 'fps' || cmd === 'perf') {
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off' && arg !== '1' && arg !== '0') return err(tt({ zh: '用法：fps on|off（状态栏实时性能指示）', en: 'Usage: fps on|off (live performance indicator in the status bar)' }))
    const s = useMolStore.getState()
    const on = arg ? ['on', '1'].includes(arg) : !s.settings.showFps
    s.updateSettings({ showFps: on })
    return ok(on ? tt({ zh: '性能指示器开启（状态栏显示 FPS / 绘制调用 / 三角形数）', en: 'Performance indicator on (status bar shows FPS / draw calls / triangles)' }) : tt({ zh: '性能指示器已关闭', en: 'Performance indicator off' }))
  }

  if (cmd === 'outline' || cmd === 'edge') {
    // outline on|off [强度] [粗细]
    const rest = parts.slice(1)
    const arg = (rest[0] ?? '').toLowerCase()
    const s = useMolStore.getState()
    let on: boolean
    if (arg === 'on' || arg === '1') on = true
    else if (arg === 'off' || arg === '0') on = false
    else on = !s.settings.outline
    const patch: { outline: boolean; outlineStrength?: number; outlineThickness?: number } = { outline: on }
    const strength = rest[1] !== undefined ? parseFloat(rest[1]) : NaN
    if (!isNaN(strength)) patch.outlineStrength = clampNum(strength, 0.2, 3, 1)
    const thickness = rest[2] !== undefined ? parseFloat(rest[2]) : NaN
    if (!isNaN(thickness)) patch.outlineThickness = clampNum(thickness, 1, 4, 1.2)
    s.updateSettings(patch)
    if (!on) return ok(tt({ zh: '轮廓线已关闭', en: 'Outlines off' }))
    const cur = useMolStore.getState().settings
    return ok(tt({ zh: `轮廓线开启（强度 ${cur.outlineStrength.toFixed(1)} · 粗细 ${cur.outlineThickness.toFixed(1)}px）——出版级描边：Sobel 深度+亮度双信号，ray 静帧同样生效`, en: `Outlines on (strength ${cur.outlineStrength.toFixed(1)} · thickness ${cur.outlineThickness.toFixed(1)}px) — publication-grade edges: Sobel depth+brightness dual signal, applies to ray stills too` }))
  }

  if (cmd === 'pore' || cmd === 'hole') {
    // pore [maxR] [samples] | pore off | pore hide/show（HOLE 式孔道剖面；alias hole）
    const rest = parts.slice(1)
    const arg = (rest[0] ?? '').toLowerCase()
    if (arg === 'off' || arg === '0' || arg === 'clear') {
      clearPore()
      return ok(tt({ zh: '孔道剖面已清除（环带与剖面卡一并移除）', en: 'Pore profile cleared (rings and the profile card removed)' }))
    }
    if (arg === 'hide' || arg === 'show') {
      const ps = usePoreStore.getState()
      if (!ps.result) return err(tt({ zh: '尚无剖面——先运行 pore（如 pore 8 160）', en: 'No profile yet — run pore first (e.g. pore 8 160)' }))
      const v = arg === 'show'
      ps.setVisible(v)
      engineRef.current?.updatePore()
      return ok(tt({ zh: v ? '孔道环带已显示' : '孔道环带已隐藏（剖面卡仍在，pore show 恢复）', en: v ? 'Pore rings shown' : 'Pore rings hidden (profile card kept; pore show restores)' }))
    }
    const maxR = !isNaN(parseFloat(rest[0])) ? parseFloat(rest[0]) : 8
    const samples = !isNaN(parseFloat(rest[1])) ? parseFloat(rest[1]) : 160
    const r = runPore({ maxR, samples })
    if (!r.ok) return err(r.message)
    const { result } = r
    const nNarrow = result.samples.filter(x => x.r < HOLE_NARROW).length
    const nMid = result.samples.filter(x => x.r >= HOLE_NARROW && x.r < HOLE_MAX_GREEN).length
    const nWide = result.samples.filter(x => x.r >= HOLE_MAX_GREEN).length
    const axLabel = result.method === 'symmetry'
      ? tt({ zh: '对称轴（同构亚基刚体旋转轴，自动检测）', en: 'symmetry axis (rigid-body rotation between homologous subunits, auto-detected)' })
      : result.method === 'bio'
        ? tt({ zh: '装配对称轴（生物装配 BIOMT 元数据，自动检测）', en: 'assembly symmetry axis (BIOMT biological-assembly metadata, auto-detected)' })
        : tt({ zh: '主方差轴（PCA）', en: 'principal-variance axis (PCA)' })
    ok(tt({ zh: `孔道剖面完成：通道轴 = ${axLabel} · 蛋白跨度 ${result.span.toFixed(1)} Å${result.zone ? ` · 跨膜腰窗 [${(result.zone.center - result.zone.halfWidth).toFixed(0)}, ${(result.zone.center + result.zone.halfWidth).toFixed(0)}] Å（采样聚焦腰窗±两端腔）` : ''} · ${result.nAtoms.toLocaleString(loc())} 原子 · ${result.ms.toFixed(0)} ms`, en: `Pore profile done: channel axis = ${axLabel} · protein span ${result.span.toFixed(1)} Å${result.zone ? ` · TM waist [${(result.zone.center - result.zone.halfWidth).toFixed(0)}, ${(result.zone.center + result.zone.halfWidth).toFixed(0)}] Å (sampling focused on waist ± vestibules)` : ''} · ${result.nAtoms.toLocaleString(loc())} atoms · ${result.ms.toFixed(0)} ms` }))
    ok(tt({ zh: `收缩点（最窄）半径 ${result.constriction.r.toFixed(2)} Å @ 轴向 ${result.constriction.t.toFixed(1)} Å——分区：红(过窄<${HOLE_NARROW}) ${nNarrow} 点 · 绿(可过) ${nMid} 点 · 蓝(宽敞>${HOLE_MAX_GREEN}) ${nWide} 点；视口右侧剖面卡可读图，pore off 清除`, en: `Constriction (narrowest) radius ${result.constriction.r.toFixed(2)} Å at axial ${result.constriction.t.toFixed(1)} Å — zones: red(narrow<${HOLE_NARROW}) ${nNarrow} pts · green(passable) ${nMid} pts · blue(wide>${HOLE_MAX_GREEN}) ${nWide} pts; read the chart in the viewport profile card; pore off clears` }))
    ok(tt({ zh: '适合离子通道/膜蛋白（如 load 1bl8 KcsA / load 9p6b 人源 TRPV1 / load 1fx8 GlpF）；叠合或 morph 后请重算；配 membrane 命令画脂双层语境（膜心自动对准跨膜腰窗）', en: 'Best for ion channels / membrane proteins (e.g. load 1bl8 KcsA / load 9p6b human TRPV1 / load 1fx8 GlpF); recompute after superpose or morph; pair with the membrane command for the bilayer context (slab auto-centered on the TM waist)' }))
    return
  }

  if (cmd === 'mutate' || cmd === 'mut') {
    // V4-B / V5-B：原位单点或多点组合突变 3D 侧链叠层与突变体 PDB 导出
    // 用法：mutate A:H58W | mutate A:H87A+A:V62I | mutate A 58 TRP | mutate save [file.pdb] | mutate off
    const rest = parts.slice(1)
    const first = (rest[0] ?? '').toLowerCase()
    if (!first || first === 'off' || first === 'clear' || first === 'reset' || first === '0') {
      engineRef.current?.setMutantOverlay(null)
      useMutationStore.getState().clear()
      return ok(tt({ zh: '已清除 3D 突变侧链叠加层与碰撞虚线', en: 'Cleared 3D mutant side-chain overlay and clash lines' }))
    }
    if (first === 'rotamer' || first === 'rot') {
      const ms = useMutationStore.getState()
      if (!ms.result || !ms.rotamers.length) {
        return err(tt({ zh: '当前无活动点突变——请先执行 mutate A:H58W 再切换旋转异构体', en: 'No active mutation — run mutate A:H58W before switching rotamers' }))
      }
      const rank = Number(rest[1])
      if (!Number.isFinite(rank) || rank < 1 || rank > ms.rotamers.length) {
        return err(tt({ zh: `请输入 1–${ms.rotamers.length} 之间的 Rotamer 序号`, en: `Specify a rotamer rank between 1 and ${ms.rotamers.length}` }))
      }
      const picked = ms.rotamers[Math.round(rank) - 1]
      ms.selectRotamer(picked.rank - 1)
      engineRef.current?.setMutantOverlay(picked.overlay)
      return ok(tt({ zh: `已切换 ${ms.result.mutationLabel} 至 Rotamer #${picked.rank}（χ1=${picked.chi1Deg ?? 0}° · 碰撞 ${picked.clashCount}/${picked.severeClashCount} 严重）`, en: `Switched ${ms.result.mutationLabel} to rotamer #${picked.rank} (χ1=${picked.chi1Deg ?? 0}° · clashes ${picked.clashCount}/${picked.severeClashCount} severe)` }))
    }
    const st = useMolStore.getState()
    const activeId = st.activeId ?? st.structures[0]?.id
    const data = activeId ? dataRegistry.get(activeId) : undefined
    if (!data) return err(tt({ zh: '请先加载结构再执行 mutate（如 load 4hhb）', en: 'Load a structure first before running mutate (e.g. load 4hhb)' }))

    if (first === 'save' || first === 'export') {
      const overlays = engineRef.current?.getMutantOverlays() ?? []
      if (!overlays.length) {
        return err(tt({ zh: '当前无活动 3D 突变叠层——先执行 mutate A:H87A（或 mutate A:H87A+A:V62I）再导出', en: 'No active 3D mutant overlay — run mutate A:H87A (or mutate A:H87A+A:V62I) first before exporting' }))
      }
      const rawName = rest[1] || `${data.name}_${overlays.map(o => o.mutationLabel.replace(':', '_')).join('_')}.pdb`
      const fileName = rawName.toLowerCase().endsWith('.pdb') ? rawName : `${rawName}.pdb`
      const pdbText = buildMutantPdbText(data, overlays)
      const blob = new Blob([pdbText], { type: 'text/plain' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = fileName
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      return ok(tt({
        zh: `已导出突变体 PDB：${fileName}（含 ${overlays.length} 处突变：${overlays.map(o => o.mutationLabel).join(' + ')}）`,
        en: `Exported mutant PDB: ${fileName} (${overlays.length} mutation(s): ${overlays.map(o => o.mutationLabel).join(' + ')})`,
      }))
    }

    const parsedList: Array<{ chain: string; resSeq: number; toRes: string }> = []
    if (rest.length === 3 && !isNaN(Number(rest[1])) && !rest.join('').includes('+')) {
      parsedList.push({ chain: rest[0].toUpperCase(), resSeq: Math.round(Number(rest[1])), toRes: rest[2] })
    } else {
      const tokens = rest.join(' ').split(/[+,;\s]+/).map(x => x.trim()).filter(Boolean)
      for (const tok of tokens) {
        const p = parseMutationShorthand(tok, data)
        if (!p) {
          return err(tt({
            zh: `无法解析突变写法 "${tok}"——用法：mutate A:H58W、mutate A:H87A+A:V62I、mutate save 或 mutate off`,
            en: `Cannot parse mutation "${tok}" — usage: mutate A:H58W, mutate A:H87A+A:V62I, mutate save, or mutate off`,
          }))
        }
        parsedList.push(p)
      }
    }
    if (!parsedList.length) {
      return err(tt({ zh: '用法：mutate A:H58W（多点用 + 连接：mutate A:H87A+A:V62I），导出用 mutate save，清除用 mutate off', en: 'Usage: mutate A:H58W (multi-site: mutate A:H87A+A:V62I), export with mutate save, clear with mutate off' }))
    }

    const overlays: MutantOverlayGeometry[] = []
    const summaries: string[] = []
    let lastSingle: { result: MutationSimulationResult; rotamers: RotamerCandidate[] } | null = null
    for (const parsed of parsedList) {
      const res = computeMutantOverlayGeometry(data, parsed)
      if ('error' in res) return err(res.error)
      overlays.push(res.overlay)
      lastSingle = { result: res.result, rotamers: res.rotamers }
      const r = res.result
      const chiStr = r.bestRotamerChi1Deg !== null ? `χ1=${r.bestRotamerChi1Deg}°` : '无 χ1'
      summaries.push(`${r.mutationLabel}（${chiStr} · 碰撞 ${r.clashCount}/${r.severeClashCount} 严重 · ${r.verdict}）`)
    }
    if (lastSingle && activeId) {
      useMutationStore.getState().setMutation(activeId, lastSingle.result, lastSingle.rotamers, 0)
    }
    engineRef.current?.setMutantOverlay(overlays)
    return ok(tt({
      zh: `3D 突变叠加已渲染（${overlays.length} 处）：${summaries.join('；')}；可用 mutate rotamer <序号> 切换构象、mutate save 导出 PDB、mutate off 清除`,
      en: `3D mutant overlay rendered (${overlays.length} site(s)): ${summaries.join('; ')}; switch with mutate rotamer <n>, export with mutate save, clear with mutate off`,
    }))
  }

  if (cmd === 'membrane' || cmd === 'lipid' || cmd === 'bilayer') {
    // membrane [厚度Å | fit | select tm|extra|intra | off]
    const rest = parts.slice(1)
    const arg = (rest[0] ?? '').toLowerCase()
    const s = useMolStore.getState()
    if (arg === 'off' || arg === '0') {
      s.updateSettings({ showMembrane: false })
      return ok(tt({ zh: '脂双层板已关闭', en: 'Lipid bilayer slab off' }))
    }
    if (!s.activeId) return err(tt({ zh: '当前没有结构——先加载膜蛋白（如 load 1bl8 KcsA / load 1fx8 GlpF / load 1pho PhoE porin）', en: 'No structure loaded — load a membrane protein first (e.g. load 1bl8 KcsA / load 1fx8 GlpF / load 1pho PhoE porin)' }))
    if (arg === 'fit' || arg === 'auto') {
      const data = dataRegistry.get(s.activeId)
      if (!data) return err(tt({ zh: '未找到结构数据', en: 'Structure data not found' }))
      const res = fitMembranePlane(s.activeId, data)
      if (!res.ok) return err(res.error)
      useMembraneFitStore.getState().setFit(res.fit)
      s.updateSettings({ showMembrane: true, membraneThickness: Math.round(res.fit.thickness) })
      engineRef.current?.refreshMembrane()
      return ok(tt({
        zh: `膜平面自动拟合完成（${res.fit.ms}ms，置信度 ${res.fit.confidence}%）：厚度 ${res.fit.thickness.toFixed(1)} Å · 胞外 ${res.fit.extraResidues} / 跨膜 ${res.fit.tmResidues} / 胞内 ${res.fit.intraResidues} 残基 · Trp/Tyr 界面环 ${res.fit.aromaticBeltCount} 个（可用 membrane select tm|extra|intra 一键选区）`,
        en: `Membrane plane fitted (${res.fit.ms}ms, confidence ${res.fit.confidence}%): thickness ${res.fit.thickness.toFixed(1)} Å · Extra ${res.fit.extraResidues} / TM ${res.fit.tmResidues} / Intra ${res.fit.intraResidues} res · Trp/Tyr belt ${res.fit.aromaticBeltCount} (use membrane select tm|extra|intra)`,
      }))
    }
    if (arg === 'select' || arg === 'sel') {
      const zoneArg = (rest[1] ?? 'tm').toLowerCase()
      let fit = useMembraneFitStore.getState().fit
      if (!fit || fit.structureId !== s.activeId) {
        const data = dataRegistry.get(s.activeId)
        if (!data) return err(tt({ zh: '未找到结构数据', en: 'Structure data not found' }))
        const res = fitMembranePlane(s.activeId, data)
        if (!res.ok) return err(res.error)
        fit = res.fit
        useMembraneFitStore.getState().setFit(fit)
      }
      const indices = zoneArg.startsWith('ex') ? fit.extraAtomIndices : zoneArg.startsWith('in') ? fit.intraAtomIndices : fit.tmAtomIndices
      const labelZh = zoneArg.startsWith('ex') ? '胞外区' : zoneArg.startsWith('in') ? '胞内区' : '跨膜区'
      const labelEn = zoneArg.startsWith('ex') ? 'extracellular' : zoneArg.startsWith('in') ? 'intracellular' : 'transmembrane'
      s.setSelection(s.activeId, indices)
      return ok(tt({ zh: `已选中膜蛋白${labelZh}（${indices.length} 个原子）`, en: `Selected ${labelEn} zone (${indices.length} atoms)` }))
    }
    const th = !isNaN(parseFloat(rest[0])) ? clampNum(parseFloat(rest[0]), 20, 60, 34) : 34
    s.updateSettings({ showMembrane: true, membraneThickness: th })
    return ok(tt({ zh: `脂双层板已开启（厚度 ${th.toFixed(0)} Å：橙色磷脂头基双板 + 灰疏水核心；membrane fit 可定量自动拟合膜法向量与跨膜区）`, en: `Lipid bilayer on (thickness ${th.toFixed(0)} Å; run membrane fit for quantitative hydrophobic-moment plane fitting)` }))
  }

  if (cmd === 'symmetry' || cmd === 'symmates') {
    const s = useMolStore.getState()
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    let argStr = input.slice(parts[0].length).trim()
    let targetId = s.activeId
    // 首 token 若为结构名（非数字非 off）→ 指定结构
    const first = (argStr.split(/\s+/)[0] ?? '').toLowerCase()
    const isNumOrOff = first === 'off' || first === '' || !isNaN(parseFloat(first))
    if (!isNumOrOff && first) {
      const found = s.structures.find(x => x.name.toLowerCase().startsWith(first) || x.meta.pdbId?.toLowerCase() === first)
      if (!found) return err(tt({ zh: `未找到结构 "${first}"（可用：${s.structures.map(x => x.name).join('、')}）`, en: `Structure "${first}" not found (available: ${s.structures.map(x => x.name).join(', ')})` }))
      targetId = found.id
      argStr = argStr.slice(first.length).trim()
    }
    if (!targetId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    if (argStr === 'off' || argStr === '0') {
      const r = eng.updateSymmetry(targetId, 0)
      return r.ok ? ok(r.message) : err(r.message)
    }
    const radius = clampNum(parseFloat(argStr), 5, 80, 20)
    const r = eng.updateSymmetry(targetId, radius)
    if (!r.ok) return err(r.message)
    ok(r.message)
    ok(tt({ zh: '对称伴侣为视觉副本（不参与拾取/选择）；结构面板可调半径或关闭', en: 'Symmetry mates are visual copies (not pickable/selectable); adjust the radius or turn off in the structure panel' }))
    return
  }

  if (cmd === 'map') {
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'emdb' || ((sub === 'fetch' || sub === 'load') && parts[2] && /^emd[-_:]?\d{4,6}$/i.test(parts[2]))) {
      const emdbArg = parts[2]
      if (!emdbArg || !/^(?:emd[-_:]?)?\d{4,6}$/i.test(emdbArg)) {
        return err(tt({ zh: '用法：map emdb <EMD-xxxxx> [步长 2-8 | full] [withmodel]（如 map emdb EMD-8194 withmodel）', en: 'Usage: map emdb <EMD-xxxxx> [stride 2-8 | full] [withmodel] (e.g. map emdb EMD-8194 withmodel)' }))
      }
      const flags = parts.slice(3).map(s => s.toLowerCase())
      let opts: { maxDim?: number; stride?: number; withModel?: boolean } = { maxDim: 128 }
      let stepDescZh = '自动下采样 ≤128³'
      let stepDescEn = 'auto binning ≤128³'
      for (const tok of flags) {
        if (tok === 'withmodel' || tok === 'with_model' || tok === 'model' || tok === '+model' || tok === 'pdb') {
          opts.withModel = true
        } else if (tok === 'full' || tok === 'raw' || tok === '1' || tok === '1x') {
          opts.maxDim = 0
          delete opts.stride
          stepDescZh = '全分辨率 1×'
          stepDescEn = 'full resolution 1×'
        } else if (/^[2-8]x?$/.test(tok)) {
          const s = parseInt(tok, 10)
          opts.stride = s
          delete opts.maxDim
          stepDescZh = `${s}× 下采样`
          stepDescEn = `${s}× downsampling`
        }
      }
      const normEmdb = emdbArg.toUpperCase().replace(/^(?:EMD[-_:]?)?/, 'EMD-')
      void fetchAndLoadEmdbMap(normEmdb, opts)
      return ok(tt({
        zh: `正在从 EMDB 在线拉取 ${normEmdb} Cryo-EM 密度图（${stepDescZh}${opts.withModel ? ' · 同步叠加拟合 PDB' : ''}）…`,
        en: `Fetching ${normEmdb} Cryo-EM map from EMDB (${stepDescEn}${opts.withModel ? ' · overlaying fitted PDB' : ''})…`,
      }))
    }
    const isFofc = sub === 'fofc' || sub === 'diff' || sub === 'difference'
    if (sub === 'fetch' || sub === 'load' || sub === 'calc' || sub === 'compute' || isFofc) {
      const idArg = isFofc ? parts[2] : parts[2]
      // 幂等：同编号同类型的图已加载且引擎图层仍在 → 跳过重新计算（演示可安全重放）。
      // 引擎侧必须同时确认（Fast Refresh/引擎重建会丢图层而镜像残留——此时应走重算恢复）
      const wantId = (idArg ?? useMolStore.getState().structures.find(x => x.id === useMolStore.getState().activeId)?.meta.pdbId ?? '').toUpperCase()
      const wantKind = isFofc ? 'fofc' : '2fofc'
      const cur = useMapStore.getState()
      if (wantId && !cur.computing && engineRef.current?.getMapInfo() && cur.info?.source === 'sf' && cur.info.pdbId === wantId && cur.info.kind === wantKind) {
        if (!cur.info.visible) setMapLook({ visible: true })
        return ok(tt({ zh: `密度图 ${wantId} ${isFofc ? 'Fo−Fc 差图' : '2Fo−Fc'} 已在场景中——跳过重复计算（map off 后可重新计算）`, en: `Map ${wantId} ${isFofc ? 'Fo−Fc difference map' : '2Fo−Fc'} already in the scene — skipping recompute (map off then re-run to recompute)` }))
      }
      if (idArg && /^[0-9][a-z0-9]{3}$/i.test(idArg)) {
        void fetchAndComputeMap(idArg, isFofc ? 'fofc' : '2fofc')
        return ok(isFofc
          ? tt({ zh: `正在获取 ${idArg.toUpperCase()} 结构因子并合成 Fo−Fc 差图（±σ 正绿/负红；未加载的结构会自动获取作为相位模型）…`, en: `Fetching ${idArg.toUpperCase()} structure factors and building the Fo−Fc difference map (±σ, positive green/negative red; an unloaded structure is auto-fetched as the phase model)…` })
          : tt({ zh: `正在获取 ${idArg.toUpperCase()} 结构因子并合成 2Fo−Fc 密度图（模型相位 + 3D FFT；未加载的结构会自动获取）…`, en: `Fetching ${idArg.toUpperCase()} structure factors and building the 2Fo−Fc map (model phases + 3D FFT; an unloaded structure is auto-fetched)…` }))
      }
      const s = useMolStore.getState()
      const pid = s.structures.find(x => x.id === s.activeId)?.meta.pdbId
      if (!pid) return err(tt({ zh: '用法：map fetch <PDB编号> | map fofc <PDB编号>（结构未加载时将自动从 RCSB 获取作为相位模型）', en: 'Usage: map fetch <PDB ID> | map fofc <PDB ID> (an unloaded structure is auto-fetched from RCSB as the phase model)' }))
      void fetchAndComputeMap(pid, isFofc ? 'fofc' : '2fofc')
      return ok(tt({ zh: `正在获取 ${pid} 结构因子并合成 ${isFofc ? 'Fo−Fc 差图' : '2Fo−Fc 密度图'}…`, en: `Fetching ${pid} structure factors and building the ${isFofc ? 'Fo−Fc difference map' : '2Fo−Fc map'}…` }))
    }
    if (sub === 'isolevel' || sub === 'iso' || sub === 'level') {
      // map isolevel <σ>（差图同时设正负）| map isolevel pos <σ> / neg <σ>（差图独立正负峰）
      const sideArg = (parts[2] ?? '').toLowerCase()
      const isPos = sideArg === 'pos' || sideArg === 'positive' || sideArg === '+'
      const isNeg = sideArg === 'neg' || sideArg === 'negative' || sideArg === '-'
      const v = parseFloat(isPos || isNeg ? (parts[3] ?? '') : (parts[2] ?? ''))
      if (isNaN(v) || v < 0.2 || v > 8) {
        return err(tt({ zh: '用法：map isolevel <σ 0.2-8>；差图可分开设置：map isolevel pos 3 / map isolevel neg 2.5', en: 'Usage: map isolevel <σ 0.2-8>; difference maps allow separate levels: map isolevel pos 3 / map isolevel neg 2.5' }))
      }
      const info = engineRef.current?.getMapInfo()
      if (isPos || isNeg) {
        if (!info) return err(tt({ zh: '未加载密度图（map fetch <编号> / map fofc <编号>）', en: 'No map loaded (map fetch <ID> / map fofc <ID>)' }))
        if (!info.difference) return err(tt({ zh: '正/负峰独立级别仅适用于 Fo−Fc 差图（map fofc <编号>）', en: 'Separate pos/neg levels only apply to Fo−Fc difference maps (map fofc <ID>)' }))
        setMapLook(isPos ? { iso: v } : { isoNeg: v })
        return ok(isPos
          ? tt({ zh: `差图正峰（绿）等值面 → +${v} σ`, en: `Difference map positive peak (green) isosurface → +${v} σ` })
          : tt({ zh: `差图负峰（红）等值面 → −${v} σ`, en: `Difference map negative peak (red) isosurface → −${v} σ` }))
      }
      setMapLook({ iso: v, isoNeg: v })
      return info?.difference
        ? ok(tt({ zh: `差图等值面级别 → ±${v} σ（可用 map isolevel pos/neg 分开调整正负峰）`, en: `Difference map isosurface level → ±${v} σ (map isolevel pos/neg adjusts peaks separately)` }))
        : ok(tt({ zh: `等值面级别 → ${v} σ（1σ≈噪声基准，1.5-2σ 常规骨架）`, en: `Isosurface level → ${v} σ (1σ ≈ noise baseline, 1.5–2σ for the usual backbone)` }))
    }
    if (sub === 'mesh') { setMapLook({ mode: 'mesh' }); return ok(tt({ zh: '密度图切换为网格 isomesh', en: 'Map switched to mesh (isomesh)' })) }
    if (sub === 'surface') { setMapLook({ mode: 'surface' }); return ok(tt({ zh: '密度图切换为实体面 isosurface', en: 'Map switched to solid surface (isosurface)' })) }
    if (sub === 'both') { setMapLook({ mode: 'both' }); return ok(tt({ zh: '密度图切换为网格+面叠加', en: 'Map switched to mesh + surface overlay' })) }
    if (sub === 'dual' || sub === 'nested' || sub === 'envelope') {
      const info = engineRef.current?.getMapInfo()
      if (!info) return err(tt({ zh: '未加载密度图（请先运行 load EMD-8194 或导入 .mrc/.ccp4 文件）', en: 'No density map loaded (run "load EMD-8194" or import a .mrc/.ccp4 file first)' }))
      if (info.difference) return err(tt({ zh: '双层嵌套等值面不适用于 Fo−Fc 差图（差图请用 map isolevel pos/neg）', en: 'Dual nested contours do not apply to Fo−Fc difference maps (use "map isolevel pos/neg" instead)' }))
      const a1 = (parts[2] ?? '').toLowerCase()
      if (a1 === 'off' || a1 === 'false' || a1 === '0' || a1 === 'clear') {
        setMapLook({ dualContour: false, opacity: 0.38 })
        return ok(tt({ zh: '已关闭双层嵌套等值面，恢复单层密度显示', en: 'Dual nested contours disabled; restored single-level map' }))
      }
      const n1 = parseFloat(parts[2] ?? '')
      const n2 = parseFloat(parts[3] ?? '')
      const n3 = parseFloat(parts[4] ?? '')
      if (!isNaN(n1) && !isNaN(n2)) {
        const low = clampNum(Math.min(n1, n2), 0.2, 6.0, 0.8)
        const high = clampNum(Math.max(n1, n2), 0.3, 8.0, 2.5)
        const outOp = !isNaN(n3) ? clampNum(n3, 0.05, 0.65, 0.18) : info.outerOpacity
        setMapLook({ dualContour: true, mode: 'surface', iso: high, outerIso: low, opacity: 0.95, outerOpacity: outOp })
        return ok(tt({
          zh: `已开启双层嵌套等值面：核心实心 ${high.toFixed(2)} σ + 半透明外包络 ${low.toFixed(2)} σ（不透明度 ${Math.round(outOp * 100)}%；map dual off 关闭）`,
          en: `Dual nested contours enabled: solid core ${high.toFixed(2)} σ + translucent envelope ${low.toFixed(2)} σ (${Math.round(outOp * 100)}% opacity; "map dual off" to disable)`,
        }))
      }
      if (!a1 || a1 === 'on' || a1 === 'true') {
        const autoOuter = Math.max(0.3, Math.round(Math.min(info.iso * 0.5, Math.max(0.3, info.iso - 0.8)) * 20) / 20)
        const outer = info.outerIso < info.iso ? info.outerIso : autoOuter
        setMapLook({ dualContour: true, mode: 'surface', opacity: 0.95, outerIso: outer, outerOpacity: info.outerOpacity || 0.18 })
        return ok(tt({
          zh: `已开启双层嵌套等值面：核心实心 ${info.iso.toFixed(2)} σ + 半透明外包络 ${outer.toFixed(2)} σ（可用 map dual <低σ> <高σ> [不透明度] 自定义）`,
          en: `Dual nested contours enabled: solid core ${info.iso.toFixed(2)} σ + translucent envelope ${outer.toFixed(2)} σ (customize via "map dual <lowσ> <highσ> [opacity]")`,
        }))
      }
      return err(tt({ zh: '用法：map dual [on|off|<低σ> <高σ> [外不透明度]]（如 map dual 0.8 2.5 / map dual 1.0 3.0 0.2）', en: 'Usage: map dual [on|off|<lowσ> <highσ> [outerOpacity]] (e.g. map dual 0.8 2.5 / map dual 1.0 3.0 0.2)' }))
    }
    if (
      sub === 'colorzone' || sub === 'color_zone' || sub === 'cz' ||
      (sub === 'color' && (parts[2] ?? '').toLowerCase() === 'zone')
    ) {
      const rest = input
        .slice(parts[0].length)
        .trim()
        .replace(/^(?:colorzone|color_zone|cz|color\s+zone)\s*/i, '')
        .trim()
      if (/^(off|clear|none|reset)$/i.test(rest)) {
        if (!clearMapColorZone()) return err(tt({ zh: '未加载密度图', en: 'No density map loaded' }))
        return ok(tt({ zh: '已清除 Color Zone 分色，恢复纯色密度图', en: 'Cleared Color Zone; restored uniform map color' }))
      }
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '未加载原子模型（请先 load <PDB编号> 或 load EMD-xxxxx withmodel）', en: 'No atomic model loaded (run "load <PDB ID>" or "load EMD-xxxxx withmodel" first)' }))

      let radius = 4.0
      let work = rest
      const rangeMatch = work.match(/\b(?:range|radius|distance)\s+([\d.]+)\s*$/i)
      if (rangeMatch) {
        radius = clampNum(parseFloat(rangeMatch[1]), 1.5, 15.0, 4.0)
        work = work.slice(0, rangeMatch.index).trim()
      } else {
        const tailNum = work.match(/(?:^|\s)([\d.]+)\s*$/)
        if (tailNum) {
          const parsedR = parseFloat(tailNum[1])
          if (!isNaN(parsedR)) {
            radius = clampNum(parsedR, 1.5, 15.0, 4.0)
            work = work.slice(0, tailNum.index).trim()
          }
        }
      }
      work = work.replace(/,\s*$/, '').trim()

      // 空参数或 chain → 一键按链分色；model → 同步模型当前着色
      if (!work || /^(chain|chains|bychain)$/i.test(work)) {
        const r = setMapColorZoneFromStructure(sid, { mode: 'chain', radius })
        if (!r.ok) return err(r.error)
        return ok(tt({
          zh: `密度图已按模型链逐顶点着色：${r.label} · 半径 ${r.radius.toFixed(1)} Å（${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
          en: `Density map colored by chain: ${r.label} · radius ${r.radius.toFixed(1)} Å (${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
        }))
      }
      if (/^(model|match|current)$/i.test(work)) {
        const r = setMapColorZoneFromStructure(sid, { mode: 'model', radius })
        if (!r.ok) return err(r.error)
        return ok(tt({
          zh: `密度图已同步模型当前配色逐顶点着色（半径 ${r.radius.toFixed(1)} Å · ${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
          en: `Density map colored to match active model (radius ${r.radius.toFixed(1)} Å · ${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
        }))
      }

      // 选区 [+ 可选尾部颜色]：如 map colorzone ligand #f59e0b 4.5 / volume color zone (chain A) cyan range 5
      let customColor: string | undefined
      const workTokens = work.split(/\s+/)
      if (workTokens.length >= 2) {
        const maybeColor = parseCssColor(workTokens[workTokens.length - 1].toLowerCase())
        if (maybeColor) {
          customColor = maybeColor
          work = workTokens.slice(0, -1).join(' ').replace(/,\s*$/, '').trim()
        }
      }
      const d = dataRegistry.get(sid)
      if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
      const named = buildNamedMasks(sid, d)
      const selRes = evaluateSelection(work, { structure: d, named })
      const indices = maskToIndices(selRes.mask)
      if (!indices.length) {
        return err(tt({ zh: `选择表达式 "${work}" 未匹配任何原子`, en: `Selection "${work}" matched 0 atoms` }))
      }
      const r = setMapColorZoneFromStructure(sid, {
        mode: customColor ? 'custom' : 'chain',
        indices,
        color: customColor,
        radius,
        label: customColor ? `${work} (${customColor})` : work,
      })
      if (!r.ok) return err(r.error)
      return ok(tt({
        zh: `已按「${r.label}」周围 ${r.radius.toFixed(1)} Å 对密度图逐顶点着色（${r.atomCount.toLocaleString(loc())} 原子；map colorzone off 恢复纯色）`,
        en: `Colored density vertices within ${r.radius.toFixed(1)} Å of "${r.label}" (${r.atomCount.toLocaleString(loc())} atoms; "map colorzone off" to reset)`,
      }))
    }
    if (sub === 'diff' || sub === 'mapdiff') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      const ds = useMapDiffStore.getState()
      if (arg1 === 'reset' || arg1 === 'restore' || arg1 === 'off' || arg1 === 'clear') {
        if (!restoreBaseMapFromDiff()) {
          return err(tt({ zh: '当前未处于双图差分（Map Diff）模式', en: 'Not currently in dual Map Diff mode' }))
        }
        return ok(tt({ zh: '已还原基础密度图 A', en: 'Restored base density map A' }))
      }
      if (arg1 === 'zscore' || arg1 === 'z' || arg1 === 'z-score' || arg1 === 'sigma') {
        const res = recomputeMapDiffNorm('zscore')
        return res.ok ? ok(res.message) : err(res.error)
      }
      if (arg1 === 'raw' || arg1 === 'abs') {
        const res = recomputeMapDiffNorm('raw')
        return res.ok ? ok(res.message) : err(res.error)
      }
      if (ds.activeDiff) {
        const d = ds.activeDiff
        return ok(tt({
          zh: `Map Diff：${d.baseName} − ${d.otherName}（${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·重采样' : ''}·重合 ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} 体素）`,
          en: `Map Diff: ${d.baseName} − ${d.otherName} (${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·resampled' : ''}·overlap ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} vox)`,
        }))
      }
      return ok(tt({
        zh: `Map Diff 当前模式：${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}（在 Maps 面板上传对比图 B 开始做差；支持 map diff zscore|raw|reset）`,
        en: `Map Diff mode: ${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (upload map B in Maps panel; supports "map diff zscore|raw|reset")`,
      }))
    }
    if (sub === 'locres' || sub === 'localres') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      const lr = useLocResStore.getState()
      if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
        clearLocalResolutionMap()
        return ok(tt({ zh: '已清除局部分辨率表面着色', en: 'Cleared local resolution surface coloring' }))
      }
      if (arg1 === 'range' && parts.length >= 5) {
        const lo = Number(parts[3]), hi = Number(parts[4])
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
          return err(tt({ zh: '用法：map locres range <最小Å> <最大Å>（如 map locres range 2.5 5.5）', en: 'Usage: map locres range <minA> <maxA> (e.g. map locres range 2.5 5.5)' }))
        }
        updateLocalResolutionStyle({ minA: lo, maxA: hi })
        return ok(tt({ zh: `局部分辨率色阶范围已设为 ${lo.toFixed(1)}–${hi.toFixed(1)} Å`, en: `Local resolution range set to ${lo.toFixed(1)}–${hi.toFixed(1)} Å` }))
      }
      if (arg1 === 'palette' || arg1 === 'color') {
        const p = (parts[3] ?? '').toLowerCase() as LocResPalette
        if (!['chimerax', 'rainbow', 'viridis', 'rdbu'].includes(p)) {
          return err(tt({ zh: '支持色板：chimerax | rainbow | viridis | rdbu', en: 'Supported palettes: chimerax | rainbow | viridis | rdbu' }))
        }
        updateLocalResolutionStyle({ palette: p })
        return ok(tt({ zh: `局部分辨率色板已切换为 ${p}`, en: `Local resolution palette switched to ${p}` }))
      }
      if (lr.active) {
        return ok(tt({
          zh: `局部分辨率着色（${lr.fileName}）：范围 ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · 色板 ${lr.palette}（可用 map locres range <min> <max> / palette <名> / off）`,
          en: `Local resolution (${lr.fileName}): ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · palette ${lr.palette} (use map locres range / palette / off)`,
        }))
      }
      return ok(tt({ zh: '未加载局部分辨率图——请在 Maps 面板上传 locres.mrc/.ccp4', en: 'No local resolution map loaded — upload locres.mrc/.ccp4 in Maps panel' }))
    }
    if (sub === 'fitinmap' || sub === 'align' || sub === 'dock') {
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
      const arg1 = (parts[2] ?? '').toLowerCase()
      if (arg1 === 'reset' || arg1 === 'undo') {
        const res = engineRef.current?.resetTransform(sid)
        if (!res?.ok) return err(res?.message || 'Reset failed')
        useFitInMapStore.getState().setLastResult(null)
        return ok(tt({ zh: '已撤销 Fit-in-Map 刚体变换并恢复原始位姿', en: 'Reverted Fit-in-Map rigid transform to original pose' }))
      }
      const centerFirst = arg1 === 'center'
      const res = runFitInMap(sid, { centerFirst })
      if (!res.ok) return err(res.error)
      const r = res.result
      const dSig = r.afterMeanSigma - r.beforeMeanSigma
      return ok(tt({
        zh: `Fit-in-Map 完成（${r.ms}ms，${r.iterations} 次评估）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· 等值面内 ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°（map fitinmap reset 撤销）`,
        en: `Fit-in-Map (${r.ms}ms, ${r.iterations} evals): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · in-contour ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°`,
      }))
    }
    if (sub === 'fit' || sub === 'cc' || sub === 'rscc' || sub === 'score' || sub === 'qscore') {
      const arg1 = (parts[2] ?? '').toLowerCase()
      if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
        clearMapFit()
        return ok(tt({ zh: '已清除残基密度拟合打分', en: 'Cleared residue map-to-model fit scores' }))
      }
      const s = useMolStore.getState()
      const sid = s.activeId
      if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
      if (arg1 === 'export' || arg1 === 'csv') {
        let rep = useMapStore.getState().fitReport
        if (!rep || rep.structureId !== sid) {
          const res = evaluateMapModelFit(sid, { applyColor: true })
          if (!res.ok) return err(res.error)
          rep = res.report
        }
        const exp = exportMapFitCsv(rep)
        if (!exp.ok) return err(exp.error)
        return ok(tt({
          zh: `已导出 ${exp.rows} 个残基的 Map-to-Model 拟合打分表：${exp.filename}`,
          en: `Exported ${exp.rows} residue map-to-model fit scores to ${exp.filename}`,
        }))
      }
      const wantRscc = sub === 'rscc' || sub === 'cc' || arg1 === 'rscc' || arg1 === 'cc'
      const wantSigma = arg1 === 'sigma'
      const isLowRsccMode = arg1 === 'lowrscc' || arg1 === 'low_rscc' || (wantRscc && parts.slice(sub === 'fit' ? 3 : 2).some(p => /^[\d.]+$|^zone$|^carve$/i.test(p)))
      if (isLowRsccMode) {
        const extra = parts.slice(sub === 'fit' ? 3 : 2)
        let cutoff = 0.6
        let doZone = false
        let radius = 3.5
        for (let i = 0; i < extra.length; i++) {
          const tok = extra[i].toLowerCase()
          if (tok === 'zone' || tok === 'carve') {
            doZone = true
            const nextN = parseFloat(extra[i + 1] ?? '')
            if (Number.isFinite(nextN)) {
              radius = clampNum(nextN, 1.0, 25.0, 3.5)
              i++
            }
          } else {
            const n = parseFloat(tok)
            if (Number.isFinite(n)) cutoff = clampNum(n, 0.0, 0.99, 0.6)
          }
        }
        let rep = useMapStore.getState().fitReport
        if (!rep || rep.structureId !== sid) {
          const res = evaluateMapModelFit(sid, { applyColor: true, colorMetric: 'rscc' })
          if (!res.ok) return err(res.error)
          rep = res.report
        } else if (rep.colorMetric !== 'rscc') {
          setMapFitColorMetric(sid, 'rscc')
          rep = useMapStore.getState().fitReport!
        }
        const d = dataRegistry.get(sid)
        if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
        const lowList = rep.residues
          .filter(x => !x.outOfMap && Number.isFinite(x.rscc) && x.rscc < cutoff)
          .sort((a, b) => a.rscc - b.rscc)
        if (!lowList.length) {
          return ok(tt({
            zh: `未发现 RSCC < ${cutoff.toFixed(2)} 的低相关残基（整体均 RSCC ${Number.isFinite(rep.overallMeanRscc) ? rep.overallMeanRscc.toFixed(2) : '—'}）`,
            en: `No residues found with RSCC < ${cutoff.toFixed(2)} (overall mean RSCC ${Number.isFinite(rep.overallMeanRscc) ? rep.overallMeanRscc.toFixed(2) : '—'})`,
          }))
        }
        const idxs: number[] = []
        for (const item of lowList) {
          const resObj = d.residues[item.resIdx]
          if (!resObj) continue
          for (let ai = resObj.start; ai < resObj.end; ai++) idxs.push(ai)
        }
        s.setSelection(sid, idxs)
        let zoneNoteZh = ''
        let zoneNoteEn = ''
        if (doZone) {
          const z = setMapZoneFromIndices(sid, idxs, radius, `RSCC<${cutoff.toFixed(2)} (${lowList.length})`)
          if (z.ok) {
            zoneNoteZh = `，并已局部裁剪周围 ${z.radius.toFixed(1)} Å 密度`
            zoneNoteEn = ` and carved density within ${z.radius.toFixed(1)} Å`
          }
        }
        engineRef.current?.fitView([{ structureId: sid, indices: idxs }])
        const topLow = lowList.slice(0, 6).map(x => `${x.chainId}:${x.resName}${x.resSeq}(r=${x.rscc.toFixed(2)})`).join(', ')
        return ok(tt({
          zh: `已筛选并选中 ${lowList.length} 个低相关残基（RSCC < ${cutoff.toFixed(2)}）${zoneNoteZh} · 最低：${topLow}`,
          en: `Selected ${lowList.length} low-RSCC residues (RSCC < ${cutoff.toFixed(2)})${zoneNoteEn} · lowest: ${topLow}`,
        }))
      }
      if ((wantRscc || wantSigma) && setMapFitColorMetric(sid, wantRscc ? 'rscc' : 'sigma')) {
        const curRep = useMapStore.getState().fitReport!
        return ok(tt({
          zh: `已将 3D 与序列条密度拟合着色切换为「${wantRscc ? '局部相关 RSCC' : '平均 σ'}」（均 RSCC ${Number.isFinite(curRep.overallMeanRscc) ? curRep.overallMeanRscc.toFixed(2) : '—'} · 均 σ ${Number.isFinite(curRep.overallMeanSigma) ? curRep.overallMeanSigma.toFixed(2) : '—'}σ）`,
          en: `Switched 3D & sequence map-fit coloring to ${wantRscc ? 'local RSCC' : 'mean σ'} (mean RSCC ${Number.isFinite(curRep.overallMeanRscc) ? curRep.overallMeanRscc.toFixed(2) : '—'} · mean ${Number.isFinite(curRep.overallMeanSigma) ? curRep.overallMeanSigma.toFixed(2) : '—'}σ)`,
        }))
      }
      const isWeakMode = arg1 === 'weak' || arg1 === 'poor' || arg1 === 'select'
      const rawThresh = isWeakMode ? parseFloat(parts[3] ?? '') : parseFloat(parts[2] ?? '')
      const weakThreshold = Number.isFinite(rawThresh) ? rawThresh : undefined
      const res = evaluateMapModelFit(sid, {
        weakThreshold,
        applyColor: true,
        colorMetric: wantRscc ? 'rscc' : wantSigma ? 'sigma' : undefined,
      })
      if (!res.ok) return err(res.error)
      const r = res.report
      const d = dataRegistry.get(sid)
      if (isWeakMode && d) {
        const idxs: number[] = []
        for (const item of r.residues) {
          if (!item.isWeak) continue
          const resObj = d.residues[item.resIdx]
          if (!resObj) continue
          for (let ai = resObj.start; ai < resObj.end; ai++) idxs.push(ai)
        }
        if (idxs.length > 0) {
          s.setSelection(sid, idxs)
          engineRef.current?.fitView([{ structureId: sid, indices: idxs }])
        }
      }
      const topWeak = r.worstResidues
        .filter(x => !x.outOfMap)
        .slice(0, 6)
        .map(x => `${x.chainId}:${x.resName}${x.resSeq}(${x.meanSigma.toFixed(2)}σ${Number.isFinite(x.rscc) ? `/r=${x.rscc.toFixed(2)}` : ''})`)
        .join(', ')
      const chainSummary = r.chainStats.length > 1
        ? ' · ' + r.chainStats.slice(0, 6).map(c => `${c.chainId}:r=${Number.isFinite(c.meanRscc) ? c.meanRscc.toFixed(2) : '—'}`).join(' ')
        : ''
      const strongPct = r.inMapResidues > 0 ? Math.round((r.strongCount / r.inMapResidues) * 100) : 0
      return ok(tt({
        zh: `Map-to-Model 拟合（${r.ms}ms，${r.inMapResidues}/${r.totalResidues} 残基）：均 ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · 均 RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · 强拟合 ${strongPct}% · 弱密度 ${r.weakCount} / 低RSCC(<0.6) ${r.lowRsccCount}${isWeakMode ? '（已选中聚焦）' : ''}${chainSummary}${topWeak ? ` · 最低：${topWeak}` : ''}`,
        en: `Map-to-Model fit (${r.ms}ms, ${r.inMapResidues}/${r.totalResidues} res): mean ${Number.isFinite(r.overallMeanSigma) ? r.overallMeanSigma.toFixed(2) : '—'}σ · mean RSCC ${Number.isFinite(r.overallMeanRscc) ? r.overallMeanRscc.toFixed(2) : '—'} · strong ${strongPct}% · weak ${r.weakCount} / low-RSCC(<0.6) ${r.lowRsccCount}${isWeakMode ? ' (selected)' : ''}${chainSummary}${topWeak ? ` · lowest: ${topWeak}` : ''}`,
      }))
    }
    if (sub === 'zone' || sub === 'carve') {
      const rest = input.slice(parts[0].length).trim().replace(/^(?:zone|carve)\s*/i, '').trim()
      if (!rest || /^(off|clear|none|reset|all)$/i.test(rest)) {
        if (/^(off|clear|none|reset|all)$/i.test(rest)) {
          if (!clearMapZone()) return err(tt({ zh: '未加载密度图', en: 'No density map loaded' }))
          return ok(tt({ zh: '已清除密度图局部裁剪，恢复全图等值面', en: 'Cleared map zone carve; restored full map' }))
        }
      }
      // 解析半径（支持尾部数字，或 ChimeraX 风格 range/radius <Å>）
      let radius = 3.5
      let exprStr = rest
      const rangeMatch = exprStr.match(/\b(?:range|radius)\s+([\d.]+)\s*$/i)
      if (rangeMatch) {
        radius = clampNum(parseFloat(rangeMatch[1]), 1.0, 25.0, 3.5)
        exprStr = exprStr.slice(0, rangeMatch.index).trim()
      } else {
        const tailNum = exprStr.match(/(?:^|\s)([\d.]+)\s*$/)
        if (tailNum) {
          const parsedR = parseFloat(tailNum[1])
          if (!isNaN(parsedR)) {
            radius = clampNum(parsedR, 1.0, 25.0, 3.5)
            exprStr = exprStr.slice(0, tailNum.index).trim()
          }
        }
      }
      // 去掉 ChimeraX 常见的逗号分隔
      exprStr = exprStr.replace(/,\s*$/, '').trim()

      const s = useMolStore.getState()
      let targetSid = s.activeId
      let targetIndices: number[] = []
      let label = exprStr || tt({ zh: '当前选区', en: 'Selection' })

      if (exprStr) {
        if (!targetSid) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
        const d = dataRegistry.get(targetSid)
        if (!d) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))
        const named = buildNamedMasks(targetSid, d)
        const res = evaluateSelection(exprStr, { structure: d, named })
        targetIndices = maskToIndices(res.mask)
        if (!targetIndices.length) {
          return err(tt({ zh: `选择表达式 "${exprStr}" 未匹配任何原子`, en: `Selection "${exprStr}" matched 0 atoms` }))
        }
      } else {
        if (!s.selection.structureId || !s.selection.indices.length) {
          return err(tt({
            zh: '请先选中目标残基/配体，或指定选择表达式（如 map zone ligand 3.5 / volume zone (resi 42-60) 4）',
            en: 'Select target atoms first or provide an expression (e.g. map zone ligand 3.5 / volume zone (resi 42-60) 4)',
          }))
        }
        targetSid = s.selection.structureId
        targetIndices = s.selection.indices
      }

      const r = setMapZoneFromIndices(targetSid!, targetIndices, radius, label)
      if (!r.ok) return err(r.error)
      return ok(tt({
        zh: `已按「${label}」周围 ${r.radius.toFixed(1)} Å 局部裁剪密度图（${r.atomCount} 原子 · ${r.triangles.toLocaleString(loc())} 三角形；map zone off 恢复全图）`,
        en: `Carved density map ${r.radius.toFixed(1)} Å around "${label}" (${r.atomCount} atoms · ${r.triangles.toLocaleString(loc())} triangles; "map zone off" restores full map)`,
      }))
    }
    if (sub === 'off' || sub === 'close' || sub === 'remove') { removeMap(); return ok(tt({ zh: '密度图已移除', en: 'Map removed' })) }
    if (sub === 'hide') { setMapLook({ visible: false }); return ok(tt({ zh: '密度图已隐藏（map show 恢复）', en: 'Map hidden (map show to restore)' })) }
    if (sub === 'show') { setMapLook({ visible: true }); return ok(tt({ zh: '密度图已显示', en: 'Map shown' })) }
    const info = engineRef.current?.getMapInfo()
    if (!info) {
      return err(tt({ zh: '未加载密度图。用法：map fetch <PDB编号> | map fofc <PDB编号> | isolevel <σ> | zone [<选区>] [半径Å] | zone off | mesh | surface | both | hide | show | off（未加载的结构会自动获取；也可拖入 .ccp4/.map/.mrc 文件）', en: 'No map loaded. Usage: map fetch <PDB ID> | map fofc <PDB ID> | isolevel <σ> | zone [<sel>] [radius Å] | zone off | mesh | surface | both | hide | show | off (an unloaded structure is auto-fetched; you can also drop a .ccp4/.map/.mrc file)' }))
    }
    return ok(tt({
      zh: `密度图 ${info.name}：${info.dims.join('×')} 体素 · ${info.triangles.toLocaleString(loc())} 三角形 · ${info.difference
        ? (Math.abs(info.iso - info.isoNeg) < 1e-6 ? `±${info.iso.toFixed(1)}σ 差图` : `+${info.iso.toFixed(1)}/−${info.isoNeg.toFixed(1)}σ 差图`)
        : `${info.iso.toFixed(1)} σ`} · 模式 ${info.mode}${info.zone ? ` · 裁剪 ${info.zone.label} (${info.zone.radius.toFixed(1)} Å)` : ''}${info.truncated ? '（已截断）' : ''} · rms ${info.rms.toFixed(3)}`,
      en: `Map ${info.name}: ${info.dims.join('×')} voxels · ${info.triangles.toLocaleString(loc())} triangles · ${info.difference
        ? (Math.abs(info.iso - info.isoNeg) < 1e-6 ? `±${info.iso.toFixed(1)}σ difference map` : `+${info.iso.toFixed(1)}/−${info.isoNeg.toFixed(1)}σ difference map`)
        : `${info.iso.toFixed(1)} σ`} · mode ${info.mode}${info.zone ? ` · zone ${info.zone.label} (${info.zone.radius.toFixed(1)} Å)` : ''}${info.truncated ? ' (truncated)' : ''} · rms ${info.rms.toFixed(3)}`,
    }))
  }

  if (cmd === 'volume' || cmd === 'vol') {
    // ChimeraX 兼容别名：volume zone / volume dual / volume color zone → 透传至 map
    const rest = input.slice(parts[0].length).trim()
    if (/^(?:zone|carve|dual|nested|envelope|colorzone|color_zone|cz|color\s+zone|fit|cc|rscc|score|qscore)\b/i.test(rest)) {
      return runCommand(`map ${rest}`)
    }
    if (/^(?:hide|show|mesh|surface|both|off|close|remove|isolevel|iso|level)\b/i.test(rest)) {
      return runCommand(`map ${rest}`)
    }
    return runCommand('map')
  }

  if (cmd === 'png') {
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    // r101-rev-a：对齐 ray 的循环解析器——旧版 parseFloat(parts[1]) 固定读首参，
    // `png t 3` 的倍率被静默吞掉（parseFloat('t')=NaN 回落 2）。数字按出现顺序落位、
    // transparent 关键字任意参数位（与 ray 同款语义；旧版对非法参静默容错，现统一
    // 报用法——与 ray 的严格风格一致，隐藏拼写错误更糟）
    const usage = tt({ zh: '用法：png [倍率1-4] [transparent]（如 png 2 transparent；缺省 2×）', en: 'Usage: png [scale 1-4] [transparent] (e.g. png 2 transparent; default 2×)' })
    let scale: number | undefined
    let transparent = false
    for (const p of parts.slice(1)) {
      if (TRANSPARENT_ARG_RE.test(p)) { transparent = true; continue }
      const n = parseFloat(p)
      if (isNaN(n) || scale !== undefined) return err(usage)
      scale = clampNum(n, 1, 4, 2)
    }
    const sc = scale ?? 2
    const s = useMolStore.getState()
    try {
      const url = eng.capture({ scale: sc, transparent })
      downloadDataUrl(url, `${s.structures[0]?.name ?? 'molvision'}${sc > 1 ? `@${sc}x` : ''}${transparent ? tt({ zh: '-透明', en: '-transparent' }) : ''}.png`)
      return ok(tt({ zh: `已导出 PNG（${sc}× 分辨率${transparent ? '，透明背景' : ''}）`, en: `PNG exported (${sc}× resolution${transparent ? ', transparent background' : ''})` }))
    } catch {
      return err(tt({ zh: '截图失败', en: 'Screenshot failed' }))
    }
  }

  if (cmd === 'ray') {
    // PyMOL ray 风格静帧：软阴影 + 真超采样（内部高分辨率渲染→高质量降采样=全场景抗锯齿）
    // 异步化：先弹进度 toast 再渲染（双 rAF 让提示先绘制），避免长时间无反馈的「假死」观感
    // r101-a：语法扩展 ray [宽px] [超采样] [transparent]（向后兼容——ray / ray 1920 旧语义不变）；
    // transparent 关键字任意参数位可出现，数字参数按出现顺序先后落入宽度/超采样
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    if (!eng.hasStructures) return err(tt({ zh: '场景为空——先加载结构再渲染（load <PDB编号>）', en: 'Scene is empty — load a structure before rendering (load <PDB ID>)' }))
    const usage = tt({ zh: '用法：ray [宽px] [超采样1-2] [transparent]（如 ray 1920 2 transparent；缺省按视口 2×、1.5× 超采样）', en: 'Usage: ray [width px] [supersample 1-2] [transparent] (e.g. ray 1920 2 transparent; defaults: viewport ×2, 1.5× supersampling)' })
    let width: number | undefined
    let supersample: number | undefined
    let transparent = false
    for (const p of parts.slice(1)) {
      if (TRANSPARENT_ARG_RE.test(p)) { transparent = true; continue }
      const n = parseFloat(p)
      if (isNaN(n)) return err(usage)
      if (width === undefined) width = clampNum(n, 320, 4096, NaN)
      else if (supersample === undefined) supersample = clampNum(n, 1, 2, 1.5)
      else return err(usage)
    }
    const ss = supersample ?? 1.5
    const s = useMolStore.getState()
    const tid = 'ray-render'
    ok(tt({ zh: `Ray 渲染已启动（PCF 软阴影 + ${ss}× 真超采样抗锯齿${transparent ? '，透明背景' : ''}）——完成后自动导出 PNG，期间界面可能短暂停顿`, en: `Ray render started (PCF soft shadows + ${ss}× true supersampling AA${transparent ? ', transparent background' : ''}) — PNG exports automatically when done; the UI may briefly freeze` }))
    toast.loading(tt({ zh: 'Ray 渲染中…', en: 'Ray rendering…' }), { id: tid, description: tt({ zh: '软阴影 + 超采样静帧渲染，大场景需数秒', en: 'Soft shadows + supersampled still render; large scenes take a few seconds' }) })
    void (async () => {
      // 双 rAF：确保 loading toast 先绘制到屏幕，再进入阻塞渲染
      await new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      // 相机动画落位等待：view from / 视角书签过渡期间直接 ray 会把中途帧（旧构图）渲染进静帧
      for (let i = 0; i < 25 && eng.isCameraAnimating(); i++) await new Promise<void>(r => setTimeout(r, 100))
      try {
        const r = await eng.rayRender({ width, supersample, transparent })
        if (!r.url) {
          toast.error(tt({ zh: 'Ray 渲染失败', en: 'Ray render failed' }), { id: tid, description: tt({ zh: '画布尺寸限制——试试更小的宽度', en: 'Canvas size limit — try a smaller width' }) })
          useMolStore.getState().appendLog('err', tt({ zh: 'Ray 渲染失败（画布尺寸限制——试试更小的宽度）', en: 'Ray render failed (canvas size limit — try a smaller width)' }))
          return
        }
        downloadDataUrl(r.url, `${s.structures[0]?.name ?? 'molvision'}-ray-${r.w}x${r.h}${transparent ? '-transparent' : ''}.png`)
        const ms = r.ms.toFixed(0)
        toast.success(tt({ zh: `Ray 完成：${r.w}×${r.h} px`, en: `Ray done: ${r.w}×${r.h} px` }), { id: tid, description: tt({ zh: `耗时 ${ms} ms · ${ss}× 真超采样抗锯齿${transparent ? ' · 透明背景' : ''} · PNG 已导出`, en: `${ms} ms · ${ss}× true supersampling AA${transparent ? ' · transparent background' : ''} · PNG exported` }) })
        useMolStore.getState().appendLog('out', tt({ zh: `Ray 渲染完成：${r.w}×${r.h} px（PCF 软阴影 + ${ss}× 真超采样：内部高分辨率渲染后降采样，全场景抗锯齿）· ${ms} ms——已导出 PNG`, en: `Ray render done: ${r.w}×${r.h} px (PCF soft shadows + ${ss}× true supersampling: internal hi-res render then downsample, full-scene AA) · ${ms} ms — PNG exported` }))
      } catch {
        toast.error(tt({ zh: 'Ray 渲染失败', en: 'Ray render failed' }), { id: tid, description: tt({ zh: '显存或画布尺寸限制——试试更小的宽度', en: 'GPU memory or canvas size limit — try a smaller width' }) })
        useMolStore.getState().appendLog('err', tt({ zh: 'Ray 渲染失败（显存或画布尺寸限制——试试更小的宽度）', en: 'Ray render failed (GPU memory or canvas size limit — try a smaller width)' }))
      }
    })()
    return
  }

  if (cmd === 'svg') {
    // 矢量图导出：CPU 侧投影（画家算法），无限缩放不失真，可入稿 Illustrator/Inkscape
    // 支持 svg [宽px] [transparent]（transparent 关键字任意参数位可出现，向后兼容 svg / svg 2400）
    const usage = tt({ zh: '用法：svg [宽 px] [transparent]（如 svg 2400 transparent；缺省 1600，高度按视口纵横比）', en: 'Usage: svg [width px] [transparent] (e.g. svg 2400 transparent; default 1600, height follows the viewport aspect)' })
    let width: number | undefined
    let transparent = false
    for (const p of parts.slice(1)) {
      if (TRANSPARENT_ARG_RE.test(p)) { transparent = true; continue }
      const n = parseFloat(p)
      if (isNaN(n) || width !== undefined) return err(usage)
      width = clampNum(n, 320, 4096, NaN)
      if (isNaN(width)) return err(usage)
    }
    const s = useMolStore.getState()
    const r = buildSvgExport({ width, transparent })
    if (!r.ok || !r.svg) return err(r.error ?? tt({ zh: 'SVG 导出失败', en: 'SVG export failed' }))
    const name = `${s.structures[0]?.name ?? 'molvision'}${transparent ? tt({ zh: '-透明', en: '-transparent' }) : ''}`
    downloadSvg(r.svg, name)
    const skipped = r.skippedSurfaces.length
      ? tt({ zh: `；跳过 ${r.skippedSurfaces.length} 个表面表示（等值面无矢量原语）`, en: `; skipped ${r.skippedSurfaces.length} surface representation(s) (isosurfaces have no vector primitives)` })
      : ''
    return ok(tt({ zh: `已导出矢量图 ${r.width}×${r.height} · ${r.items.toLocaleString(loc())} 个原语${transparent ? ' · 透明背景' : ''} · ${r.ms.toFixed(0)} ms${skipped}——SVG 无限缩放不失真，可直接入稿`, en: `Vector image exported ${r.width}×${r.height} · ${r.items.toLocaleString(loc())} primitives${transparent ? ' · transparent background' : ''} · ${r.ms.toFixed(0)} ms${skipped} — SVG scales losslessly, ready for publication` }))
  }

  if (cmd === 'pae') {
    // AlphaFold PAE 自动结构域划分、域分色、选区与视角聚焦
    const s = useMolStore.getState()
    const sub = (parts[1] ?? 'color').toLowerCase()

    if (sub === 'reset' || sub === 'off' || sub === 'clear') {
      if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
      s.resetColors('structure')
      return ok(tt({ zh: '已重置 PAE 结构域着色', en: 'PAE domain coloring reset' }))
    }

    if (!s.activeId) return err(tt({ zh: '没有加载结构（可先 load AF-<UniProt编号>）', en: 'No structure loaded (try load AF-<UniProt> first)' }))
    const activeId = s.activeId
    const entry = s.structures.find(st => st.id === activeId)
    const data = dataRegistry.get(activeId)
    if (!entry || !data) return err(tt({ zh: '未找到活动结构数据', en: 'Active structure data not found' }))

    const polymerResidues: number[] = []
    for (let ri = 0; ri < data.residues.length; ri++) {
      if (data.residues[ri].polymer) polymerResidues.push(ri)
    }
    if (!polymerResidues.length) {
      return err(tt({ zh: '当前结构不含蛋白/核酸聚合物残基，无法映射 PAE', en: 'Active structure has no polymer residues to map PAE' }))
    }

    const indicesForRange = (lo: number, hi: number): number[] => {
      const a = Math.max(0, Math.min(lo, hi))
      const b = Math.min(polymerResidues.length - 1, Math.max(lo, hi))
      const out: number[] = []
      for (let k = a; k <= b; k++) {
        const res = data.residues[polymerResidues[k]]
        if (!res) continue
        for (let i = res.start; i < res.end; i++) out.push(i)
      }
      return out
    }

    const formatRange = (lo: number, hi: number): string => {
      const rStart = data.residues[polymerResidues[Math.max(0, lo)]]
      const rEnd = data.residues[polymerResidues[Math.min(polymerResidues.length - 1, hi)]]
      if (!rStart || !rEnd) return `${lo + 1}-${hi + 1}`
      return rStart.chainId === rEnd.chainId
        ? `${rStart.chainId}:${rStart.resSeq}-${rEnd.resSeq}`
        : `${rStart.chainId}:${rStart.resSeq}-${rEnd.chainId}:${rEnd.resSeq}`
    }

    // 解析参数：支持可选 UniProt 编号、阈值（Å）、最小域长，或 interface 模式的链对
    let mode: 'color' | 'list' | 'fetch' | 'select' | 'zoom' | 'interface' = 'color'
    let argTokens = parts.slice(1)
    if (sub === 'color' || sub === 'domains' || sub === 'split' || sub === 'auto') {
      mode = 'color'
      argTokens = parts.slice(2)
    } else if (sub === 'list' || sub === 'info') {
      mode = 'list'
      argTokens = parts.slice(2)
    } else if (sub === 'fetch' || sub === 'load') {
      mode = 'fetch'
      argTokens = parts.slice(2)
    } else if (sub === 'select' || sub === 'sel') {
      mode = 'select'
      argTokens = parts.slice(2)
    } else if (sub === 'zoom' || sub === 'focus') {
      mode = 'zoom'
      argTokens = parts.slice(2)
    } else if (sub === 'interface' || sub === 'iface' || sub === 'ipae') {
      mode = 'interface'
      argTokens = parts.slice(2)
    }

    // 解析 interface 链对参数（支持 "A B"、"A-B"、"A:B"、"A/B"、"A↔B"）
    let ifaceChainA: string | null = null
    let ifaceChainB: string | null = null
    if (mode === 'interface' && argTokens.length > 0) {
      if (argTokens.length >= 2) {
        ifaceChainA = argTokens[0].trim().toUpperCase()
        ifaceChainB = argTokens[1].trim().toUpperCase()
      } else {
        const pairParts = argTokens[0].trim().split(/[-:/↔,+]+/).filter(Boolean)
        if (pairParts.length >= 2) {
          ifaceChainA = pairParts[0].toUpperCase()
          ifaceChainB = pairParts[1].toUpperCase()
        }
      }
    }

    let accOverride: string | null = null
    const nums: number[] = []
    if (mode !== 'interface') {
      for (const tok of argTokens) {
        const n = Number(tok)
        if (!Number.isNaN(n) && tok.trim() !== '') {
          nums.push(n)
        } else if (!accOverride) {
          accOverride = tok
        }
      }
    }

    const threshold = (mode === 'select' || mode === 'zoom')
      ? clampNum(nums[1] ?? 6.5, 2, 20, 6.5)
      : clampNum(nums[0] ?? 6.5, 2, 20, 6.5)
    const minLen = Math.round(
      (mode === 'select' || mode === 'zoom')
        ? clampNum(nums[2] ?? 22, 8, 200, 22)
        : clampNum(nums[1] ?? 22, 8, 200, 22),
    )
    const targetDomainIdx = (mode === 'select' || mode === 'zoom')
      ? Math.round(nums[0] ?? 1)
      : 0

    const runOnMatrix = (mat: PaeMatrix) => {
      if (mode === 'fetch') {
        const msg = tt({
          zh: `已加载 ${mat.source} PAE 矩阵（${mat.length}×${mat.length}，已同步到右侧分析面板）；运行 pae color 可自动划域着色`,
          en: `Loaded ${mat.source} PAE matrix (${mat.length}×${mat.length}, synced to Analysis panel); run "pae color" to segment and color domains`,
        })
        useMolStore.getState().appendLog('out', msg)
        toast.success(tt({ zh: `PAE 已加载：${mat.source}`, en: `PAE loaded: ${mat.source}` }))
        return
      }

      if (mode === 'interface') {
        const structureChainIds = polymerResidues.map(ri => data.residues[ri]?.chainId || 'A')
        const chains = extractPaeChains(mat, structureChainIds)
        if (chains.length < 2) {
          useMolStore.getState().appendLog('err', tt({
            zh: `当前结构仅检出 ${chains.length} 条聚合物链，无多链界面可评估（仅适用于 Multimer / AF3 多链复合物）`,
            en: `Only ${chains.length} polymer chain detected; inter-chain PAE requires a multi-chain complex (Multimer / AF3)`,
          }))
          return
        }
        const stats = computeChainInterfacePae(mat, chains)
        const confText = (c: 'high' | 'medium' | 'low') =>
          c === 'high' ? tt({ zh: '高置信', en: 'High' })
            : c === 'medium' ? tt({ zh: '中等', en: 'Med' })
              : tt({ zh: '低置信', en: 'Low' })

        if (ifaceChainA && ifaceChainB) {
          const hit = stats.find(st =>
            (st.chainA.toUpperCase() === ifaceChainA && st.chainB.toUpperCase() === ifaceChainB)
            || (st.chainA.toUpperCase() === ifaceChainB && st.chainB.toUpperCase() === ifaceChainA),
          )
          if (!hit) {
            const avail = stats.map(st => `${st.chainA}↔${st.chainB}`).join('、')
            useMolStore.getState().appendLog('err', tt({
              zh: `未找到链对 ${ifaceChainA}↔${ifaceChainB}（可用链对：${avail}）`,
              en: `Chain pair ${ifaceChainA}↔${ifaceChainB} not found (available: ${avail})`,
            }))
            return
          }
          const store = useMolStore.getState()
          store.setActive(activeId)
          const idxA = indicesForRange(hit.spanA.start, hit.spanA.end)
          const idxB = indicesForRange(hit.spanB.start, hit.spanB.end)
          if (idxA.length) {
            store.setSelection(activeId, idxA)
            store.applyColor('#38bdf8')
          }
          if (idxB.length) {
            store.setSelection(activeId, idxB)
            store.applyColor('#fb923c')
          }
          const merged = [...idxA, ...idxB]
          if (merged.length) {
            store.setSelection(activeId, merged)
            store.saveNamedSelection(`pae_iface_${hit.chainA}_${hit.chainB}`, merged, activeId)
            engineRef.current?.fitView([{ structureId: activeId, indices: merged }])
          }
          useMolStore.getState().appendLog('out', tt({
            zh: `已双色高亮并聚焦链对 ${hit.chainA}（蓝）↔ ${hit.chainB}（橙）：ipAE ${hit.interfacePae.toFixed(1)} Å · min ${hit.minPae.toFixed(1)} Å · mean ${hit.meanPae.toFixed(1)} Å · <10Å 占比 ${hit.lowErrorPct}% [${confText(hit.confidence)}]`,
            en: `Highlighted & focused ${hit.chainA} (sky-blue) ↔ ${hit.chainB} (amber): ipAE ${hit.interfacePae.toFixed(1)} Å · min ${hit.minPae.toFixed(1)} Å · mean ${hit.meanPae.toFixed(1)} Å · <10Å ${hit.lowErrorPct}% [${confText(hit.confidence)}]`,
          }))
          toast.success(tt({ zh: `已聚焦多链界面 ${hit.chainA}↔${hit.chainB}`, en: `Focused interface ${hit.chainA}↔${hit.chainB}` }))
          return
        }

        const lines = stats.map(st =>
          `  ${st.chainA}↔${st.chainB}  ipAE ${st.interfacePae.toFixed(1)} Å | min ${st.minPae.toFixed(1)} Å | mean ${st.meanPae.toFixed(1)} Å | <10Å ${st.lowErrorPct}% [${confText(st.confidence)}]`,
        )
        const top = stats[0]
        const header = tt({
          zh: `多链界面 PAE 评分表（${mat.source}，${chains.length} 链 · ${stats.length} 界面，按 ipAE 排序）：`,
          en: `Inter-chain PAE table (${mat.source}, ${chains.length} chains · ${stats.length} pairs, sorted by ipAE):`,
        })
        const tip = top
          ? tt({
            zh: `提示：运行 pae interface ${top.chainA} ${top.chainB} 可双色高亮并聚焦该链对`,
            en: `Tip: run "pae interface ${top.chainA} ${top.chainB}" to highlight and focus that pair`,
          })
          : ''
        useMolStore.getState().appendLog('out', [header, ...lines, tip].filter(Boolean).join('\n'))
        return
      }

      const domains = detectPaeDomains(mat, threshold, minLen)
      if (!domains.length) {
        useMolStore.getState().appendLog('err', tt({
          zh: `在阈值 ${threshold} Å、最小长度 ${minLen} aa 下未检出稳定 PAE 结构域（可调大阈值如 pae color 9 15）`,
          en: `No stable PAE domains found at threshold ${threshold} Å, minLen ${minLen} aa (try relaxing, e.g. pae color 9 15)`,
        }))
        return
      }

      if (mode === 'select' || mode === 'zoom') {
        if (targetDomainIdx < 1 || targetDomainIdx > domains.length) {
          useMolStore.getState().appendLog('err', tt({
            zh: `域序号超出范围（共检出 ${domains.length} 个域，请输入 1–${domains.length}）`,
            en: `Domain index out of range (${domains.length} domains found; use 1–${domains.length})`,
          }))
          return
        }
        const d = domains[targetDomainIdx - 1]
        const indices = indicesForRange(d.start, d.end)
        if (!indices.length) {
          useMolStore.getState().appendLog('err', tt({ zh: '该域未映射到有效原子', en: 'Domain mapped to no atoms' }))
          return
        }
        useMolStore.getState().setSelection(activeId, indices)
        if (mode === 'zoom') {
          engineRef.current?.fitView([{ structureId: activeId, indices }])
        }
        const rangeStr = formatRange(d.start, d.end)
        useMolStore.getState().appendLog('out', tt({
          zh: `${mode === 'zoom' ? '已聚焦' : '已选中'} PAE 域 D${targetDomainIdx}（${rangeStr}，${d.end - d.start + 1} aa，域内平均 PAE ${d.meanPae.toFixed(1)} Å）`,
          en: `${mode === 'zoom' ? 'Focused' : 'Selected'} PAE domain D${targetDomainIdx} (${rangeStr}, ${d.end - d.start + 1} aa, mean PAE ${d.meanPae.toFixed(1)} Å)`,
        }))
        return
      }

      const store = useMolStore.getState()
      if (mode === 'color') {
        for (let i = 0; i < domains.length; i++) {
          const d = domains[i]
          const indices = indicesForRange(d.start, d.end)
          if (!indices.length) continue
          const hex = PAE_DOMAIN_PALETTE[i % PAE_DOMAIN_PALETTE.length]
          store.setSelection(activeId, indices)
          store.applyColor(hex)
          store.saveNamedSelection(`pae_d${i + 1}`, indices, activeId)
        }
        useMolStore.setState(st => ({ selection: { structureId: null, indices: [], rev: st.selection.rev + 1 }, visualRev: st.visualRev + 1 }))
      }

      const inter = computeInterDomainPae(mat, domains)
      const domainSummary = domains.map((d, i) => {
        const hex = PAE_DOMAIN_PALETTE[i % PAE_DOMAIN_PALETTE.length]
        const rangeStr = formatRange(d.start, d.end)
        return `D${i + 1} (${rangeStr}, ${d.end - d.start + 1} aa, PAE ${d.meanPae.toFixed(1)} Å${mode === 'color' ? `, ${hex}` : ''})`
      }).join(' · ')

      const interSummary = inter.length
        ? ' | ' + tt({ zh: '域间 PAE：', en: 'Inter-domain PAE: ' }) + inter.map(p => {
          const tag = p.relation === 'rigid'
            ? tt({ zh: '刚性', en: 'rigid' })
            : p.relation === 'moderate'
              ? tt({ zh: '中等', en: 'moderate' })
              : tt({ zh: '柔性', en: 'flexible' })
          return `D${p.from}↔D${p.to} ${p.meanPae.toFixed(1)} Å (${tag})`
        }).join('，')
        : ''

      const header = mode === 'color'
        ? tt({
          zh: `PAE 自动划域并分色完成（${mat.source}，阈值 ${threshold} Å，共 ${domains.length} 个域，已存选区 pae_d1–pae_d${domains.length}）：`,
          en: `PAE domains segmented and colored (${mat.source}, cutoff ${threshold} Å, ${domains.length} domains, saved pae_d1–pae_d${domains.length}): `,
        })
        : tt({
          zh: `PAE 结构域划分（${mat.source}，阈值 ${threshold} Å，共 ${domains.length} 个域）：`,
          en: `PAE domain segmentation (${mat.source}, cutoff ${threshold} Å, ${domains.length} domains): `,
        })

      useMolStore.getState().appendLog('out', `${header}${domainSummary}${interSummary}`)
      if (mode === 'color') {
        toast.success(tt({ zh: `PAE 已拆分并着色 ${domains.length} 个结构域`, en: `Colored ${domains.length} PAE domains` }))
      }
    }

    const cached = mode === 'fetch' ? null : getCachedPae(activeId)
    if (cached && !accOverride) {
      runOnMatrix(cached)
      return
    }

    const acc = accOverride ?? detectAlphaFoldAccession(entry.name, entry.meta.pdbId)
    if (!acc) {
      return err(tt({
        zh: '未从当前结构名识别到 AlphaFold UniProt 编号；请运行 pae fetch <UniProt编号> 或在左侧「分析 → PAE」上传本地 JSON',
        en: 'Could not detect an AlphaFold UniProt accession from this structure; run "pae fetch <UniProt>" or upload a local PAE JSON in Analysis → PAE',
      }))
    }

    useMolStore.getState().appendLog('out', tt({
      zh: `PAE 计算中：正在获取 ${acc.toUpperCase()} PAE 矩阵…`,
      en: `Computing PAE: fetching ${acc.toUpperCase()} PAE matrix…`,
    }))
    void fetchPaeForAccession(acc)
      .then(mat => {
        setCachedPae(activeId, mat)
        runOnMatrix(mat)
      })
      .catch(e => {
        const msg = e instanceof Error ? e.message : String(e)
        useMolStore.getState().appendLog('err', tt({ zh: `PAE 获取失败：${msg}`, en: `PAE fetch failed: ${msg}` }))
      })
    return
  }

  if (cmd === 'deselect' || cmd === 'desel') {
    // 清除当前选择（状态栏徽章 / 面板链行 / 序列条高亮归零；不影响氢键范围烘焙 hbondScope）
    const s = useMolStore.getState()
    if (!s.selection.structureId && !s.selection.indices.length) return ok(tt({ zh: '当前无选择', en: 'No current selection' }))
    useMolStore.setState(st => ({ selection: { structureId: null, indices: [], rev: st.selection.rev + 1 }, visualRev: st.visualRev + 1 }))
    return ok(tt({ zh: '已取消选择（面板/序列条高亮已清除；hbonds in 范围不受影响）', en: 'Selection cleared (panel/sequence highlights cleared; hbonds in scope unaffected)' }))
  }

  if (cmd === 'hbonds' || cmd === 'hbond' || cmd === 'hbon') {
    const s = useMolStore.getState()
    const arg = (parts[1] ?? 'on').toLowerCase()
    if (arg === 'off' || arg === '0') {
      s.updateSettings({ showHBonds: false })
      if (s.hbondScope) s.setHBondScope(null)
      return ok(tt({ zh: '氢键显示关闭（范围烘焙已同步清除）', en: 'H-bond display off (baked scope cleared too)' }))
    }
    // 范围子句：hbonds on [nÅ] in <表达式>（如 hbonds on 3.4 in byres(within 4.5 of ligand)）
    // 烘焙为独立范围——不随 deselect 清除，也不依赖后续选择变化（口袋工作流标准用法）
    const inMatch = input.slice(parts[0].length).match(/\bin\s+(.+)$/i)
    if (inMatch) {
      const scopeExpr = inMatch[1].trim()
      if (!s.activeId) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
      const data = dataRegistry.get(s.activeId)
      if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
      const named = buildNamedMasks(s.activeId, data)
      const r = evaluateSelection(scopeExpr, { structure: data, named })
      if (r.error) return err(tt({ zh: `范围选择错误: ${r.error}`, en: `Scope selection error: ${r.error}` }))
      const idx = maskToIndices(r.mask)
      if (!idx.length) return err(tt({ zh: '范围选择为空', en: 'Scope selection is empty' }))
      const dist = parseFloat(parts[2] ?? '')
      const patch: Partial<import('./types').Settings> = { showHBonds: true }
      if (!isNaN(dist) && dist >= 2 && dist <= 6) patch.hbondMaxDist = dist
      s.updateSettings(patch)
      s.setHBondScope({ structureId: s.activeId, indices: idx })
      // 范围不含配体时提示：配体-残基氢键是互作图核心（旧写法 and polymer 会漏掉配体自身氢键）
      const scopeHint = /ligand|resn/i.test(scopeExpr)
        ? ''
        : tt({ zh: '。提示：范围写 byres(within 4.5 of (ligand)) and not water 可同时画出配体-残基氢键（含配体本身）', en: '. Tip: scope byres(within 4.5 of (ligand)) and not water also draws ligand–residue H-bonds (including the ligand itself)' })
      return ok(tt({
        zh: `氢键已烘焙范围「${scopeExpr}」（${idx.length.toLocaleString(loc())} 原子内${!isNaN(dist) && dist >= 2 && dist <= 6 ? `，距离上限 ${dist} Å` : ''}）——不随 deselect 清除，端点球同步显示${scopeHint}`,
        en: `H-bonds baked to scope "${scopeExpr}" (within ${idx.length.toLocaleString(loc())} atoms${!isNaN(dist) && dist >= 2 && dist <= 6 ? `, distance limit ${dist} Å` : ''}) — not cleared by deselect, endpoint spheres shown${scopeHint}`,
      }))
    }
    let dist = parseFloat(parts[2] ?? '')
    if (isNaN(dist)) dist = parseFloat(arg)
    const patch: Partial<import('./types').Settings> = { showHBonds: true }
    if (!isNaN(dist) && dist >= 2 && dist <= 6) patch.hbondMaxDist = dist
    s.updateSettings(patch)
    const hasSel = s.selection.indices.length > 0
    const scope = s.hbondScope
    if (scope) return ok(tt({ zh: `氢键网络开启（烘焙范围 ${scope.indices.length.toLocaleString(loc())} 原子内${!isNaN(dist) && dist >= 2 && dist <= 6 ? `，距离上限 ${dist} Å` : ''}，deselect 不影响）`, en: `H-bond network on (within baked scope of ${scope.indices.length.toLocaleString(loc())} atoms${!isNaN(dist) && dist >= 2 && dist <= 6 ? `, distance limit ${dist} Å` : ''}; deselect has no effect)` }))
    const scope2 = s.settings.hbondSelOnly
      ? (hasSel ? tt({ zh: `当前选择集（${s.selection.indices.length.toLocaleString(loc())} 原子）范围内`, en: `within the current selection (${s.selection.indices.length.toLocaleString(loc())} atoms)` }) : tt({ zh: '仅选择集模式：请先选择残基/链，或用 hbonds on 3.4 in <表达式> 烘焙独立范围（不随 deselect 清除）', en: 'Selection-only mode: select residues/chains first, or bake a standalone scope with hbonds on 3.4 in <expression> (survives deselect)' }))
      : tt({ zh: '全结构网络（大结构较密，可在场景面板开启「仅选择集」缩小范围）', en: 'whole-structure network (dense for large structures; enable "selection only" in the scene panel to narrow the scope)' })
    return ok(tt({ zh: `氢键网络开启${!isNaN(dist) && dist >= 2 && dist <= 6 ? `（距离上限 ${dist} Å）` : ''}——${scope2}，快捷键 B 切换`, en: `H-bond network on${!isNaN(dist) && dist >= 2 && dist <= 6 ? ` (distance limit ${dist} Å)` : ''} — ${scope2}, hotkey B toggles` }))
  }

  if (cmd === 'ssao' || cmd === 'ao' || cmd === 'gtao') {
    const s = useMolStore.getState()
    const arg = (parts[1] ?? 'on').toLowerCase()
    if (arg === 'off' || arg === '0') {
      s.updateSettings({ ssao: false })
      return ok(tt({ zh: '环境光遮蔽已关闭', en: 'Ambient occlusion off' }))
    }
    // ssao on [半径Å] [强度]（`ssao on 1.5 2` 的第二个数此前被静默忽略——LLM 常给双参数）
    let idx = arg === 'on' ? 2 : 1
    let radius = parseFloat(parts[idx] ?? '')
    if (!isNaN(radius)) idx++
    const intensity = parseFloat(parts[idx] ?? '')
    const patch: Partial<import('./types').Settings> = { ssao: true }
    if (!isNaN(radius) && radius >= 0.5 && radius <= 12) patch.ssaoRadius = radius
    if (!isNaN(intensity) && intensity >= 0.2 && intensity <= 2.5) patch.ssaoIntensity = intensity
    s.updateSettings(patch)
    return ok(tt({ zh: `GTAO 环境光遮蔽开启${!isNaN(radius) && radius >= 0.5 && radius <= 12 ? `（采样半径 ${radius} Å）` : '（默认 3 Å）'}${!isNaN(intensity) && intensity >= 0.2 && intensity <= 2.5 ? `，强度 ${intensity}` : ''}，可在场景面板调节强度与半径`, en: `GTAO ambient occlusion on${!isNaN(radius) && radius >= 0.5 && radius <= 12 ? ` (sample radius ${radius} Å)` : ' (default 3 Å)'}${!isNaN(intensity) && intensity >= 0.2 && intensity <= 2.5 ? `, intensity ${intensity}` : ''}; adjust intensity and radius in the scene panel` }))
  }

  if (cmd === 'superpose' || cmd === 'match' || cmd === 'align' || cmd === 'mm') {
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    const s = useMolStore.getState()
    if (s.structures.length < 2) return err(tt({ zh: `叠合需要至少 2 个结构（当前 ${s.structures.length}）`, en: `Superposition needs at least 2 structures (currently ${s.structures.length})` }))
    // 解析参数：<mobile> [onto <ref>] [chain <移动链> [to <参考链>]]（省略 onto 时参考为当前活动结构）
    let rest = input.slice(parts[0].length).trim()
    // 可选链对：chain <A> [to <B>]——从整条命令中先提取（可出现在任何位置）
    let mobChain: string | undefined
    let refChain: string | undefined
    const chainM = rest.match(/\s+chain\s+(\S+)(?:\s+to\s+(\S+))?$/i)
    if (chainM) {
      mobChain = chainM[1]
      refChain = chainM[2]
      rest = rest.slice(0, chainM.index).trim()
    }
    let refName: string | null = null
    const ontoM = rest.match(/\s+onto\s+(.+)$/i)
    if (ontoM) {
      refName = ontoM[1].trim()
      rest = rest.slice(0, ontoM.index).trim()
    }
    const mobileName = rest || (s.activeId ? s.structures.find(x => x.id === s.activeId)?.name : null)
    if (!mobileName) return err(tt({ zh: '用法：superpose <移动结构名> onto <参考结构名> [chain <移动链> to <参考链>]（省略 onto 则叠合到当前活动结构）', en: 'Usage: superpose <mobile name> onto <reference name> [chain <mobile chain> to <reference chain>] (omit onto to superpose onto the active structure)' }))
    if (!refName) {
      if (!s.activeId) return err(tt({ zh: '没有活动结构作为参考，请用 superpose <名> onto <参考名>', en: 'No active structure to use as the reference — use superpose <name> onto <reference>' }))
      const a = s.structures.find(x => x.id === s.activeId)
      if (a && a.name.toUpperCase() === mobileName.toUpperCase()) {
        // 移动=活动：改用第一个其它结构作参考
        const other = s.structures.find(x => x.id !== s.activeId)
        if (!other) return err(tt({ zh: '没有其它结构可作参考', en: 'No other structure to use as the reference' }))
        refName = other.name
      } else {
        refName = a?.name ?? null
      }
    }
    const findByName = (name: string) => s.structures.find(x => x.name.toUpperCase() === name.toUpperCase() || x.name.toUpperCase().startsWith(name.toUpperCase()))
    const mobile = findByName(mobileName)
    const ref = refName ? findByName(refName) : null
    if (!mobile) return err(tt({ zh: `未找到移动结构 "${mobileName}"（可用：${s.structures.map(x => x.name).join(', ')}）`, en: `Mobile structure "${mobileName}" not found (available: ${s.structures.map(x => x.name).join(', ')})` }))
    if (!ref) return err(tt({ zh: `未找到参考结构 "${refName}"`, en: `Reference structure "${refName}" not found` }))
    if (mobile.id === ref.id) return err(tt({ zh: '移动与参考结构不能相同', en: 'Mobile and reference structures cannot be the same' }))
    const t0 = performance.now()
    const res = eng.superpose(mobile.id, ref.id, mobChain, refChain)
    const ms = Math.round(performance.now() - t0)
    if (!res.ok) return err(tt({ zh: `叠合失败：${res.error}`, en: `Superposition failed: ${res.error}` }))
    ok(tt({ zh: `叠合完成：${mobile.name} → ${ref.name}（链 ${res.mobileChain} ↔ 链 ${res.refChain}${mobChain ? '（手动指定）' : ''}）`, en: `Superposed: ${mobile.name} → ${ref.name} (chain ${res.mobileChain} ↔ chain ${res.refChain}${mobChain ? ' (manually specified)' : ''})` }))
    ok(tt({ zh: `匹配 ${res.matched} 对 CA 原子，对齐后 RMSD = ${res.rmsd.toFixed(3)} Å，耗时 ${ms} ms`, en: `Matched ${res.matched} CA atom pairs, RMSD = ${res.rmsd.toFixed(3)} Å after alignment, ${ms} ms` }))
    if (res.rmsd > 3) ok(tt({ zh: '提示：RMSD 偏大，可能存在构象差异或序列相似度低', en: 'Note: RMSD is large — possible conformational differences or low sequence identity' }))
    return
  }

  if (cmd === 'dssp' || cmd === 'secstr') {
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const entry = s.structures.find(x => x.id === s.activeId)
    const r = s.recomputeSS(s.activeId)
    if (r.error) return err(tt({ zh: `DSSP 失败：${r.error}`, en: `DSSP failed: ${r.error}` }))
    const total = r.helix + r.strand + r.loop
    const pct = (v: number) => total > 0 ? (v / total * 100).toFixed(0) : '0'
    ok(tt({ zh: `DSSP 二级结构指认完成：螺旋 ${r.helix}（${pct(r.helix)}%）· 折叠 ${r.strand}（${pct(r.strand)}%）· 环 ${r.loop}（${pct(r.loop)}%）`, en: `DSSP secondary structure assigned: helix ${r.helix} (${pct(r.helix)}%) · sheet ${r.strand} (${pct(r.strand)}%) · loop ${r.loop} (${pct(r.loop)}%)` }))
    ok(tt({ zh: `cartoon 已按新指认重建${entry?.hasSS ? '' : '（原无 HELIX/SHEET 记录）'}；helix / sheet 选择关键字同步更新`, en: `Cartoons rebuilt with the new assignment${entry?.hasSS ? '' : ' (no HELIX/SHEET records originally)'}; helix / sheet selection keywords updated` }))
    return
  }

  if ((cmd === 'clash' && !input.includes('|')) || cmd === 'clashes' || cmd === 'clashscore' || cmd === 'validate' || cmd === 'molprobity') {
    const sub = (parts[1] ?? '').toLowerCase()
    const store = useClashStore.getState()
    if (sub === 'off' || sub === 'clear' || sub === '0') {
      store.clear()
      engineRef.current?.setClashOverlay(null)
      return ok(tt({ zh: '全模型空间碰撞 3D 标注已清除', en: 'Full-model steric clash overlay cleared' }))
    }
    if (sub === 'hide') {
      store.setVisible3D(false)
      engineRef.current?.setClashOverlay(null)
      return ok(tt({ zh: '空间碰撞 3D 标注已隐藏（结果保留，用 clash show 恢复）', en: 'Steric clash 3D overlay hidden (results kept; clash show to restore)' }))
    }
    if (sub === 'show') {
      if (!store.report) return err(tt({ zh: '尚未执行碰撞扫描，请先运行 clash 或 validate', en: 'No clash report yet — run clash or validate first' }))
      store.setVisible3D(true)
      engineRef.current?.setClashOverlay(store.report.clashes)
      return ok(tt({ zh: `已显示 ${store.report.clashes.length} 对空间碰撞 3D 标注`, en: `Showing 3D overlay for ${store.report.clashes.length} steric clashes` }))
    }
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据未就绪', en: 'Structure data not ready' }))
    if (sub === 'csv' || sub === 'export') {
      let rep = store.report && store.report.structureName === data.name ? store.report : null
      if (!rep) {
        rep = computeClashReport(data, { overlapCutoff: store.cutoff })
        store.setReport(rep)
      }
      const out = exportClashCsv(rep)
      return ok(tt({ zh: `已导出空间碰撞打分表：${out.filename}（${out.rows} 对碰撞）`, en: `Exported steric clash CSV: ${out.filename} (${out.rows} clashes)` }))
    }
    const numArg = sub === 'on' ? parseFloat(parts[2] ?? '') : parseFloat(parts[1] ?? '')
    const cutoff = !isNaN(numArg) ? clampNum(numArg, 0.2, 1.2, 0.4) : store.cutoff
    const rep = computeClashReport(data, { overlapCutoff: cutoff })
    store.setCutoff(cutoff)
    store.setReport(rep)
    store.setVisible3D(true)
    engineRef.current?.setClashOverlay(rep.clashes)
    const rama = computeRama(data)
    const ramaN = rama.points.length
    const favPct = ramaN > 0 ? ((rama.favored / ramaN) * 100).toFixed(1) : '0.0'
    const outPct = ramaN > 0 ? ((rama.outlier / ramaN) * 100).toFixed(1) : '0.0'
    ok(tt({
      zh: `MolProbity 质检完成（重叠 ≥ ${cutoff.toFixed(2)} Å，${rep.ms.toFixed(0)} ms）：Clashscore ${rep.clashscore.toFixed(1)}（${rep.clashes.length} 对，严重 ${rep.severeCount}）· 拉氏图优势区 ${favPct}% / 离群 ${rama.outlier}（${outPct}%）· 断链 ${rep.chainBreaks.length} · cis-nonPro ${rep.cisNonProCount}`,
      en: `MolProbity validation (overlap ≥ ${cutoff.toFixed(2)} Å, ${rep.ms.toFixed(0)} ms): Clashscore ${rep.clashscore.toFixed(1)} (${rep.clashes.length} clashes, ${rep.severeCount} severe) · Rama favored ${favPct}% / outliers ${rama.outlier} (${outPct}%) · chain breaks ${rep.chainBreaks.length} · cis-nonPro ${rep.cisNonProCount}`,
    }))
    if (rep.clashes.length > 0) {
      const top5 = rep.clashes.slice(0, 5).map(c =>
        `${c.chainA}:${c.resNameA}${c.resSeqA}.${c.atomNameA}↔${c.chainB}:${c.resNameB}${c.resSeqB}.${c.atomNameB} (-${c.overlap.toFixed(2)}Å)`
      ).join(' · ')
      ok(tt({ zh: `Top 严重碰撞：${top5}`, en: `Top clashes: ${top5}` }))
    }
    return
  }

  if (cmd === 'plddt' || cmd === 'bfactor' || cmd === 'flexibility') {
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const entry = s.structures.find(x => x.id === s.activeId)
    const data = dataRegistry.get(s.activeId)
    if (!entry || !data) return err(tt({ zh: '结构数据未就绪', en: 'Structure data not ready' }))
    const sub = (parts[1] ?? '').toLowerCase()
    const mode = cmd === 'plddt' ? 'plddt' : cmd === 'bfactor' ? 'bfactor' : undefined
    const numRaw = (sub === 'select' || sub === 'hide' || sub === 'putty') ? parseFloat(parts[2] ?? '') : parseFloat(parts[1] ?? '')
    const prof = computeBfactorProfile(data, { mode, threshold: !isNaN(numRaw) ? numRaw : undefined })
    if (sub === 'show' || sub === 'restore' || sub === 'unhide') {
      let restored = 0
      for (const r of entry.reps) {
        if (!r.excludeSelections?.length) continue
        const nextEx = r.excludeSelections.filter(e => !/\bb\s*[<>]\s*/i.test(e))
        if (nextEx.length !== r.excludeSelections.length) {
          s.updateRep(entry.id, r.id, { excludeSelections: nextEx.length ? nextEx : undefined })
          restored++
        }
      }
      return ok(tt({ zh: restored > 0 ? `已恢复 ${restored} 个表示法中按 B-factor / pLDDT 隐藏的区段` : '当前没有按 B-factor / pLDDT 隐藏的区段', en: restored > 0 ? `Restored B-factor / pLDDT hidden regions on ${restored} rep(s)` : 'No B-factor / pLDDT hidden regions found' }))
    }
    if (sub === 'csv' || sub === 'export') {
      const out = exportBfactorCsv(prof)
      return ok(tt({ zh: `已导出残基 ${prof.mode === 'plddt' ? 'pLDDT' : 'B-factor'} 表：${out.filename}（${out.rows} 残基）`, en: `Exported ${prof.mode} CSV: ${out.filename} (${out.rows} residues)` }))
    }
    if (sub === 'putty') {
      const hasPutty = entry.reps.some(r => r.type === 'putty' && r.visible)
      if (!hasPutty) s.addRep(entry.id, { type: 'putty', selection: 'polymer' })
      s.applyColor(entry.id, 'bfactor')
      return ok(tt({ zh: '已启用 Putty 柔性管径并按 B-factor / pLDDT 着色', en: 'Enabled Putty tube view colored by B-factor / pLDDT' }))
    }
    if (sub === 'hide') {
      if (prof.flaggedCount === 0) {
        return ok(tt({ zh: `没有命中 ${prof.flaggedExpr} 的残基`, en: `No residues matched ${prof.flaggedExpr}` }))
      }
      const polyTypes = new Set(['cartoon', 'putty', 'ballstick', 'sticks', 'lines', 'surface', 'spacefill'])
      let touched = 0
      for (const r of entry.reps) {
        if (!polyTypes.has(r.type)) continue
        const nextEx = Array.from(new Set([...(r.excludeSelections ?? []), prof.flaggedExpr]))
        s.updateRep(entry.id, r.id, { excludeSelections: nextEx })
        touched++
      }
      return ok(tt({
        zh: `已在 ${touched} 个表示法中隐藏 ${prof.flaggedCount} 个${prof.mode === 'plddt' ? '低置信无序' : '高柔性'}残基（${prof.flaggedExpr}）；运行 ${prof.mode} show 可随时恢复`,
        en: `Hidden ${prof.flaggedCount} ${prof.mode === 'plddt' ? 'low-pLDDT disordered' : 'high-B flexible'} residues (${prof.flaggedExpr}) on ${touched} rep(s); run "${prof.mode} show" to restore`,
      }))
    }
    if (sub === 'select' || !isNaN(numRaw)) {
      const flaggedRes = prof.points.filter(p => p.flagged).map(p => p.resIdx)
      if (flaggedRes.length === 0) {
        return ok(tt({ zh: `没有命中 ${prof.flaggedExpr} 的残基`, en: `No residues matched ${prof.flaggedExpr}` }))
      }
      const atomIdxs = residuesToAtomIndices(data, flaggedRes)
      s.setSelection(entry.id, atomIdxs)
      engineRef.current?.fitView([{ structureId: entry.id, indices: atomIdxs }], { buffer: 6 })
      return ok(tt({
        zh: `已选中并聚焦 ${flaggedRes.length} 个残基（${prof.flaggedExpr}，占比 ${prof.flaggedPercent}%，共 ${prof.segments.length} 个连续区段）`,
        en: `Selected & focused ${flaggedRes.length} residues (${prof.flaggedExpr}, ${prof.flaggedPercent}%, ${prof.segments.length} contiguous segments)`,
      }))
    }
    const segSummary = prof.segments.slice(0, 4).map(seg => `${seg.chainId}:${seg.startSeq}-${seg.endSeq}(${seg.count}res, μ=${seg.meanValue.toFixed(1)})`).join(' · ')
    ok(tt({
      zh: prof.mode === 'plddt'
        ? `AlphaFold pLDDT 分布（${prof.points.length} 残基）：均值 ${prof.mean.toFixed(1)} · 中位 ${prof.median.toFixed(1)} · ≥90(${prof.bands.veryHigh}) / 70-90(${prof.bands.confident}) / 50-70(${prof.bands.low}) / <50 IDR(${prof.bands.veryLow}) · 低于 ${prof.threshold.toFixed(0)} 共 ${prof.flaggedCount}（${prof.flaggedPercent}%）`
        : `B-factor 分布（${prof.points.length} 残基）：均值 ${prof.mean.toFixed(1)} Å² · 中位 ${prof.median.toFixed(1)} · 范围 ${prof.min.toFixed(1)}–${prof.max.toFixed(1)} · 高于 ${prof.threshold.toFixed(1)} 共 ${prof.flaggedCount}（${prof.flaggedPercent}%）`,
      en: prof.mode === 'plddt'
        ? `AlphaFold pLDDT (${prof.points.length} res): mean ${prof.mean.toFixed(1)} · median ${prof.median.toFixed(1)} · ≥90(${prof.bands.veryHigh}) / 70-90(${prof.bands.confident}) / 50-70(${prof.bands.low}) / <50 IDR(${prof.bands.veryLow}) · <${prof.threshold.toFixed(0)}: ${prof.flaggedCount} (${prof.flaggedPercent}%)`
        : `B-factor (${prof.points.length} res): mean ${prof.mean.toFixed(1)} Å² · median ${prof.median.toFixed(1)} · range ${prof.min.toFixed(1)}–${prof.max.toFixed(1)} · >${prof.threshold.toFixed(1)}: ${prof.flaggedCount} (${prof.flaggedPercent}%)`,
    }))
    if (segSummary) ok(tt({ zh: `主要连续区段：${segSummary}`, en: `Top contiguous segments: ${segSummary}` }))
    return
  }

  if (cmd === 'dca' || cmd === 'rmsf') {
    const s = useMolStore.getState()
    const rStore = useRmsdStore.getState()
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'clear' || sub === 'off') {
      rStore.clear()
      return ok(tt({ zh: '构象位移 ΔCα / RMSF 分析结果已清除', en: 'Conformational shift ΔCα / RMSF results cleared' }))
    }
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const refData = dataRegistry.get(s.activeId)
    if (!refData) return err(tt({ zh: '结构数据未就绪', en: 'Structure data not ready' }))
    if (sub === 'csv' || sub === 'export') {
      if (!rStore.report || rStore.report.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before exporting CSV' }))
      }
      const out = exportRmsdCsv(rStore.report)
      return ok(tt({ zh: `已导出构象位移表：${out.filename}（${out.rows} 残基）`, en: `Exported shift CSV: ${out.filename} (${out.rows} residues)` }))
    }
    if (sub === 'select') {
      const rep = rStore.report
      if (!rep || rep.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before selecting hotspots' }))
      }
      const th = parseFloat(parts[2] ?? '')
      const cutoff = !isNaN(th) ? th : rep.threshold
      const resIdxs = rep.points.filter(p => p.value >= cutoff).map(p => p.resIdx)
      if (resIdxs.length === 0) return ok(tt({ zh: `没有位移 ≥ ${cutoff.toFixed(1)} Å 的残基`, en: `No residues with shift ≥ ${cutoff.toFixed(1)} Å` }))
      const atomIdxs = residuesToAtomIndices(refData, resIdxs)
      s.setSelection(s.activeId, atomIdxs)
      engineRef.current?.fitView([{ structureId: s.activeId, indices: atomIdxs }], { buffer: 6 })
      return ok(tt({ zh: `已选中并聚焦 ${resIdxs.length} 个高位移残基（≥ ${cutoff.toFixed(1)} Å）`, en: `Selected & focused ${resIdxs.length} high-shift residues (≥ ${cutoff.toFixed(1)} Å)` }))
    }
    if (sub === 'color') {
      if (!rStore.report || rStore.report.refStructureId !== s.activeId) {
        return err(tt({ zh: '请先运行 dca 或 rmsf 计算构象位移', en: 'Run dca or rmsf first before coloring' }))
      }
      writeRmsdToStructure(refData, rStore.report)
      s.applyColor(s.activeId, 'rmsd')
      return ok(tt({ zh: '已按构象位移（color rmsd）给活动结构着色', en: 'Colored active structure by conformational shift (color rmsd)' }))
    }
    const others = s.structures.filter(x => x.id !== s.activeId)
    let res: ReturnType<typeof computePairwiseDca>
    if (cmd === 'dca') {
      if (others.length === 0) return err(tt({ zh: 'ΔCα 位移需要至少加载 2 个结构', en: 'ΔCα shift requires at least 2 loaded structures' }))
      const targetArg = parts[1]?.trim()
      const targetNum = parseFloat(targetArg ?? '')
      const mobEntry = (targetArg && isNaN(targetNum))
        ? others.find(o => o.name.toLowerCase() === targetArg.toLowerCase() || o.name.toLowerCase().includes(targetArg.toLowerCase())) ?? others[0]
        : others[0]
      const mobData = dataRegistry.get(mobEntry.id)
      if (!mobData) return err(tt({ zh: '对比结构数据未就绪', en: 'Comparison structure data not ready' }))
      const thArg = parseFloat(parts[2] ?? parts[1] ?? '')
      res = computePairwiseDca(refData, mobData, { threshold: !isNaN(thArg) ? thArg : undefined })
      if (res.ok) engineRef.current?.superpose(mobEntry.id, s.activeId)
    } else {
      const thArg = parseFloat(parts[1] ?? '')
      if (refData.ensemble && refData.ensemble.frames.length >= 2) {
        res = computeEnsembleRmsf(refData, { threshold: !isNaN(thArg) ? thArg : undefined })
      } else if (others.length > 0) {
        const otherDatas = others.map(o => dataRegistry.get(o.id)).filter((d): d is StructureData => Boolean(d))
        res = computeMultiStructureRmsf(refData, otherDatas, { threshold: !isNaN(thArg) ? thArg : undefined })
      } else {
        return err(tt({ zh: 'RMSF 需要多构象系综（NMR/Morph）或至少加载 2 个结构', en: 'RMSF requires a multi-model ensemble (NMR/Morph) or at least 2 loaded structures' }))
      }
    }
    if (!res.ok) return err(res.error)
    writeRmsdToStructure(refData, res.report)
    rStore.setReport(res.report)
    s.applyColor(s.activeId, 'rmsd')
    const topSegs = res.report.segments.slice(0, 4).map(seg => `${seg.chainId}:${seg.startSeq}-${seg.endSeq}(max ${seg.maxValue.toFixed(1)}Å)`).join(' · ')
    ok(tt({
      zh: `${res.report.mode === 'dca' ? 'ΔCα 位移' : 'Cα RMSF'}分析完成（${res.report.compareLabel}）：全局 RMSD ${res.report.globalRmsd.toFixed(2)} Å · 均值 ${res.report.mean.toFixed(2)} Å · 最大 ${res.report.max.toFixed(2)} Å · ≥${res.report.threshold.toFixed(1)}Å 共 ${res.report.flaggedCount} 残基（已自动应用 color rmsd）`,
      en: `${res.report.mode === 'dca' ? 'ΔCα shift' : 'Cα RMSF'} (${res.report.compareLabel}): global RMSD ${res.report.globalRmsd.toFixed(2)} Å · mean ${res.report.mean.toFixed(2)} Å · max ${res.report.max.toFixed(2)} Å · ≥${res.report.threshold.toFixed(1)}Å: ${res.report.flaggedCount} res (color rmsd applied)`,
    }))
    if (topSegs) ok(tt({ zh: `主要高位移开关区段：${topSegs}`, en: `Top high-shift segments: ${topSegs}` }))
    return
  }

  if (cmd === 'net' || cmd === 'stabilize' || cmd === 'disulfide' || cmd === 'saltbridge' || cmd === 'pipi') {
    const netStore = useStabilizingNetStore.getState()
    const sub = (parts[1] ?? '').toLowerCase()
    if (sub === 'off' || sub === 'clear') {
      netStore.clear()
      engineRef.current?.setInteractionNetOverlay(null)
      return ok(tt({ zh: '稳定化相互作用网络已清除', en: 'Stabilizing interaction network cleared' }))
    }
    if (!s.activeId) return err(tt({ zh: '请先加载结构', en: 'Load a structure first' }))
    const data = dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '当前结构数据不可用', en: 'Structure data unavailable' }))

    if (sub === 'csv') {
      const rep = netStore.report?.structureId === s.activeId ? netStore.report : computeStabilizingNetwork(data)
      if (!netStore.report || netStore.report.structureId !== s.activeId) netStore.setReport(rep, true)
      const items = filterStabilizingInteractions(rep, netStore.typeFilter, netStore.scopeFilter)
      const exp = exportStabilizingNetCsv(rep, items)
      return ok(tt({ zh: `已导出 ${exp.rows} 组相互作用：${exp.filename}`, en: `Exported ${exp.rows} interactions: ${exp.filename}` }))
    }

    if (sub === 'sticks') {
      const rep = netStore.report?.structureId === s.activeId ? netStore.report : computeStabilizingNetwork(data)
      if (!netStore.report || netStore.report.structureId !== s.activeId) netStore.setReport(rep, true)
      const items = filterStabilizingInteractions(rep, netStore.typeFilter, netStore.scopeFilter)
      const idxs = getInteractionAtomIndices(data, items)
      if (!idxs.length) return err(tt({ zh: '当前筛选无匹配相互作用', en: 'No interactions match current filter' }))
      s.setSelection(s.activeId, idxs)
      s.addRep(s.activeId, 'sticks', idxs)
      s.applyColor(s.activeId, 'element', idxs)
      engineRef.current?.fitView([{ structureId: s.activeId, indices: idxs }], { buffer: 6 })
      return ok(tt({ zh: `已为筛选的 ${items.length} 组相互作用显示棍状侧链`, en: `Displayed sticks for ${items.length} filtered interactions` }))
    }

    const rep = netStore.report?.structureId === s.activeId && sub !== 'scan' && sub !== 'rescan'
      ? netStore.report
      : computeStabilizingNetwork(data)
    let nextType = netStore.typeFilter
    let nextScope = netStore.scopeFilter

    if (cmd === 'disulfide' || sub === 'ss' || sub === 'disulfide') {
      nextType = { disulfide: true, salt_bridge: false, pi_stack: false }
    } else if (cmd === 'saltbridge' || sub === 'salt' || sub === 'sb' || sub === 'saltbridge') {
      nextType = { disulfide: false, salt_bridge: true, pi_stack: false }
    } else if (cmd === 'pipi' || sub === 'pi' || sub === 'pipi') {
      nextType = { disulfide: false, salt_bridge: false, pi_stack: true }
    } else if (sub === 'all') {
      nextType = { disulfide: true, salt_bridge: true, pi_stack: true }
      nextScope = 'all'
    } else if (sub === 'intra') {
      nextScope = 'intra'
    } else if (sub === 'inter' || sub === 'interface') {
      nextScope = 'inter'
    } else if (cmd === 'net' && (!sub || sub === 'scan' || sub === 'rescan')) {
      nextType = { disulfide: true, salt_bridge: true, pi_stack: true }
      nextScope = 'all'
    }

    useStabilizingNetStore.setState({ report: rep, visible3D: true, typeFilter: nextType, scopeFilter: nextScope })
    const items = filterStabilizingInteractions(rep, nextType, nextScope)
    engineRef.current?.setInteractionNetOverlay(items)
    return ok(tt({
      zh: `稳定化网络（${rep.ms}ms）：总计 ${rep.counts.total}（S–S ${rep.counts.disulfide} · 盐桥 ${rep.counts.salt_bridge} · π-π ${rep.counts.pi_stack} · 链内 ${rep.counts.intra} · 界面 ${rep.counts.inter}），当前显示 ${items.length} 组`,
      en: `Stabilizing network (${rep.ms}ms): total ${rep.counts.total} (S–S ${rep.counts.disulfide} · Salt ${rep.counts.salt_bridge} · π-π ${rep.counts.pi_stack} · Intra ${rep.counts.intra} · Inter ${rep.counts.inter}), showing ${items.length}`,
    }))
  }

  if (cmd === 'fitinmap') {
    const sid = s.activeId
    if (!sid) return err(tt({ zh: '没有加载原子模型，请先加载 PDB 结构', en: 'No atomic model loaded; load a PDB structure first' }))
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'local') {
      const sub = (parts[2] ?? '').toLowerCase()
      if (sub === 'reset' || sub === 'undo') {
        const okRevert = revertLocalRealSpaceFit()
        return okRevert
          ? ok(tt({ zh: '已撤销局部实空间拟合坐标修改', en: 'Reverted local real-space fit coordinates' }))
          : err(tt({ zh: '当前没有可撤销的局部拟合记录', en: 'No local real-space fit to revert' }))
      }
      const res = runLocalRealSpaceFit(sid)
      if (!res.ok) return err(res.error)
      const r = res.result
      return ok(tt({
        zh: `局部实空间拟合完成（${r.targetLabel}，${r.ms}ms）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} · RSCC ${r.beforeRscc.toFixed(2)} → ${r.afterRscc.toFixed(2)} · Clash ${r.beforeClashes} → ${r.afterClashes}（fitinmap local reset 撤销）`,
        en: `Local real-space fit (${r.targetLabel}, ${r.ms}ms): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} · RSCC ${r.beforeRscc.toFixed(2)} → ${r.afterRscc.toFixed(2)} · Clashes ${r.beforeClashes} → ${r.afterClashes}`,
      }))
    }
    if (arg1 === 'reset' || arg1 === 'undo') {
      const res = engineRef.current?.resetTransform(sid)
      if (!res?.ok) return err(res?.message || 'Reset failed')
      useFitInMapStore.getState().setLastResult(null)
      return ok(tt({ zh: '已撤销 Fit-in-Map 刚体变换并恢复原始位姿', en: 'Reverted Fit-in-Map rigid transform to original pose' }))
    }
    const res = runFitInMap(sid, { centerFirst: arg1 === 'center' })
    if (!res.ok) return err(res.error)
    const r = res.result
    const dSig = r.afterMeanSigma - r.beforeMeanSigma
    return ok(tt({
      zh: `Fit-in-Map 完成（${r.ms}ms，${r.iterations} 次评估）：均 σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)}（${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ）· 等值面内 ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°（fitinmap reset 撤销）`,
      en: `Fit-in-Map (${r.ms}ms, ${r.iterations} evals): mean σ ${r.beforeMeanSigma.toFixed(2)} → ${r.afterMeanSigma.toFixed(2)} (${dSig >= 0 ? '+' : ''}${dSig.toFixed(2)}σ) · in-contour ${r.beforeInContourPct.toFixed(0)}% → ${r.afterInContourPct.toFixed(0)}% · Δt ${r.deltaTranslation.toFixed(2)}Å / Δθ ${r.deltaAngleDeg.toFixed(2)}°`,
    }))
  }

  if (cmd === 'antibody' || cmd === 'cdr') {
    const sid = s.activeId
    if (!sid) return err(tt({ zh: '没有加载结构，请先加载抗体或抗原-抗体复合物', en: 'No structure loaded; load an antibody or complex first' }))
    const data = dataRegistry.get(sid)
    if (!data) return err(tt({ zh: '未找到结构数据', en: 'Structure data not found' }))
    const res = annotateAntibody(sid, data)
    if (!res.ok) return err(res.error)
    const rep = res.report
    useAntibodyStore.getState().setReport(rep)
    const allCdrAtoms = rep.chains.flatMap((c) => c.allCdrAtomIndices)
    if (allCdrAtoms.length > 0) s.setSelection(sid, allCdrAtoms)
    const chainSummary = rep.chains.map((c) => `${c.chainId}(${c.kind})`).join(', ')
    return ok(tt({
      zh: `抗体 CDR 注释完成（${rep.ms}ms）：识别 ${chainSummary} · 抗原链 ${rep.antigenChains.join(',') || '无'} · 互补位 ${rep.paratopeResCount} / 表位 ${rep.epitopeResCount} 残基 · 估算 ΔBSA ~${rep.estimatedInterfaceBsaA2} Å²（已高亮选中全部 CDR 环）`,
      en: `Antibody CDR annotation (${rep.ms}ms): ${chainSummary} · Antigen ${rep.antigenChains.join(',') || 'none'} · Paratope ${rep.paratopeResCount} / Epitope ${rep.epitopeResCount} res · est. ΔBSA ~${rep.estimatedInterfaceBsaA2} Å² (all CDR loops selected)`,
    }))
  }

  if (cmd === 'matrix' || cmd === 'rmsdmatrix') {
    const res = useMultiCompareStore.getState().run()
    if (!res) return err(tt({ zh: '需要同屏加载至少 2 个结构才能计算两两 RMSD 矩阵', en: 'Load at least 2 structures to compute the pairwise RMSD matrix' }))
    return ok(tt({
      zh: `多结构对比矩阵完成（${res.ids.length} 个结构，${res.computeMs}ms）：两两 Cα RMSD 范围 ${res.minRmsd.toFixed(2)}–${res.maxRmsd.toFixed(2)} Å（均值 ${res.meanRmsd.toFixed(2)} Å），已在分析面板展开热图与口袋表`,
      en: `Multi-structure matrix (${res.ids.length} structures, ${res.computeMs}ms): pairwise Cα RMSD ${res.minRmsd.toFixed(2)}–${res.maxRmsd.toFixed(2)} Å (mean ${res.meanRmsd.toFixed(2)} Å); see Analysis panel`,
    }))
  }

  if (cmd === 'mapdiff') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const ds = useMapDiffStore.getState()
    if (arg1 === 'reset' || arg1 === 'restore' || arg1 === 'off' || arg1 === 'clear') {
      if (!restoreBaseMapFromDiff()) {
        return err(tt({ zh: '当前未处于双图差分（Map Diff）模式', en: 'Not currently in dual Map Diff mode' }))
      }
      return ok(tt({ zh: '已还原基础密度图 A', en: 'Restored base density map A' }))
    }
    if (arg1 === 'zscore' || arg1 === 'z' || arg1 === 'z-score' || arg1 === 'sigma') {
      const res = recomputeMapDiffNorm('zscore')
      return res.ok ? ok(res.message) : err(res.error)
    }
    if (arg1 === 'raw' || arg1 === 'abs') {
      const res = recomputeMapDiffNorm('raw')
      return res.ok ? ok(res.message) : err(res.error)
    }
    if (ds.activeDiff) {
      const d = ds.activeDiff
      return ok(tt({
        zh: `Map Diff：${d.baseName} − ${d.otherName}（${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·重采样' : ''}·重合 ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} 体素）`,
        en: `Map Diff: ${d.baseName} − ${d.otherName} (${d.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}${d.resampled ? '·resampled' : ''}·overlap ${d.overlapPct}% · +3σ ${d.posPeakVoxels.toLocaleString()} / −3σ ${d.negPeakVoxels.toLocaleString()} vox)`,
      }))
    }
    return ok(tt({
      zh: `Map Diff 当前模式：${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'}（在 Maps 面板上传对比图 B 开始做差；支持 mapdiff zscore|raw|reset）`,
      en: `Map Diff mode: ${ds.normMode === 'zscore' ? 'Z-score σ' : 'Raw'} (upload map B in Maps panel; supports "mapdiff zscore|raw|reset")`,
    }))
  }

  if (cmd === 'cxc') {
    const rawName = parts[1]?.trim() || `${useMolStore.getState().structures[0]?.name || 'molvision'}-chimerax.cxc`
    const fileName = rawName.toLowerCase().endsWith('.cxc') ? rawName : `${rawName}.cxc`
    const { script, lineCount } = buildSceneChimeraXScript()
    const blob = new Blob([script], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    return ok(tt({
      zh: `已导出 ChimeraX 脚本：${fileName}（${lineCount} 条有效命令）`,
      en: `Exported ChimeraX script: ${fileName} (${lineCount} commands)`,
    }))
  }

  if (cmd === 'pml') {
    const rawName = parts[1]?.trim() || `${useMolStore.getState().structures[0]?.name || 'molvision'}-pymol.pml`
    const fileName = rawName.toLowerCase().endsWith('.pml') ? rawName : `${rawName}.pml`
    const { script, lineCount } = buildScenePymolScript()
    const blob = new Blob([script], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    return ok(tt({
      zh: `已导出 PyMOL 脚本：${fileName}（${lineCount} 条有效命令）`,
      en: `Exported PyMOL script: ${fileName} (${lineCount} commands)`,
    }))
  }

  if (cmd === 'report') {
    const { html, fileName, sectionsIncluded } = buildStructuralAssessmentHtml()
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    return ok(tt({
      zh: `已导出离线结构评估报告：${fileName}（包含 ${sectionsIncluded.join(' / ')}）`,
      en: `Exported structural assessment report: ${fileName} (${sectionsIncluded.join(' / ')})`,
    }))
  }

  if (cmd === 'water' || cmd === 'metal') {
    const sid = s.activeId
    if (!sid) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const data = dataRegistry.get(sid)
    if (!data) return err(tt({ zh: '未找到结构数据', en: 'Structure data not found' }))
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useWaterMetalStore.getState().clear()
      engineRef.current?.setWaterMetalOverlay(null)
      return ok(tt({ zh: '已清除水分子网络与金属配位叠加层', en: 'Cleared water/metal overlay' }))
    }
    const rep = analyzeWaterAndMetals(sid, data)
    useWaterMetalStore.getState().setReport(rep)
    useWaterMetalStore.getState().setShowOverlay(true)
    return ok(tt({
      zh: `水/金属配位诊断完成（${rep.ms}ms）：桥连水 ${rep.bridgingWaters.length} 个 · 有序口袋水 ${rep.orderedPocketWaters.length} 个 · 金属配位位点 ${rep.metalSites.length} 个`,
      en: `Water/Metal analysis (${rep.ms}ms): ${rep.bridgingWaters.length} bridging waters · ${rep.orderedPocketWaters.length} ordered pocket waters · ${rep.metalSites.length} metal sites`,
    }))
  }

  if (cmd === 'docking' || cmd === 'dock') {
    const sid = s.activeId
    if (!sid) return err(tt({ zh: '没有加载受体结构', en: 'No receptor structure loaded' }))
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useDockingStore.getState().clear()
      engineRef.current?.setDockingPoseOverlay(null)
      return ok(tt({ zh: '已清除对接位姿叠加层', en: 'Cleared docking pose overlay' }))
    }
    if (arg1 === 'demo') {
      const data = dataRegistry.get(sid)
      if (!data) return err(tt({ zh: '未找到受体数据', en: 'Receptor data not found' }))
      const poses = generateDemoDockingPoses(data)
      useDockingStore.getState().setPoses(`${data.name}-demo.pdbqt`, poses)
      return ok(tt({
        zh: `已生成 ${poses.length} 组演示对接位姿（#1 亲和力 ${poses[0]?.affinityKcal?.toFixed(1)} kcal/mol），可在分析面板切换与导出复合物`,
        en: `Generated ${poses.length} demo docking poses (#1: ${poses[0]?.affinityKcal?.toFixed(1)} kcal/mol); browse in Analysis panel`,
      }))
    }
    const n = parseInt(arg1, 10)
    const ds = useDockingStore.getState()
    if (Number.isFinite(n) && n >= 1 && n <= ds.poses.length) {
      ds.setActiveIndex(n - 1)
      const p = ds.poses[n - 1]
      return ok(tt({
        zh: `已切换至对接位姿 #${n}（${p.title} · 亲和力 ${p.affinityKcal ?? 'N/A'} kcal/mol · 氢键 ${p.hbonds.length} · Clash ${p.clashes.length}）`,
        en: `Switched to docking pose #${n} (${p.title} · ${p.affinityKcal ?? 'N/A'} kcal/mol · HB ${p.hbonds.length} · Clashes ${p.clashes.length})`,
      }))
    }
    return ok(tt({ zh: '用法：docking demo | docking <位姿编号> | docking off（或在分析面板上传 .sdf / .mol2 / .pdbqt）', en: 'Usage: docking demo | docking <pose#> | docking off (or load .sdf/.mol2/.pdbqt in Analysis panel)' }))
  }

  if (cmd === 'glycans' || cmd === 'glycan') {
    const sid = s.activeId
    if (!sid) return err(tt({ zh: '没有加载结构', en: 'No structure loaded' }))
    const arg1 = (parts[1] ?? '').toLowerCase()
    if (arg1 === 'off' || arg1 === 'clear') {
      useGlycanStore.getState().clear()
      engineRef.current?.setGlycanOverlay(null)
      return ok(tt({ zh: '已关闭 SNFG 3D 糖基化符号显示', en: 'SNFG 3D glycan symbols off' }))
    }
    const data = dataRegistry.get(sid)
    if (!data) return err(tt({ zh: '未找到结构数据', en: 'Structure data not found' }))
    const rep = analyzeGlycans(sid, data)
    useGlycanStore.getState().setReport(rep)
    useGlycanStore.getState().setShowSnfg(true)
    engineRef.current?.setGlycanOverlay(
      rep.nodes.length > 0
        ? { nodes: rep.nodes.map((n) => ({ center: n.center, shape: n.shape, color: n.color })), links: rep.links }
        : null,
    )
    return ok(tt({
      zh: rep.nodes.length > 0
        ? `SNFG 糖基化检测完成（${rep.ms}ms）：共 ${rep.nodes.length} 个单糖残基，聚合为 ${rep.trees.length} 条糖链（${rep.trees.slice(0, 3).map((t) => t.id).join(', ')}）`
        : '当前结构未检出标准糖基化残基（如 NAG / MAN / FUC / GAL / SIA）',
      en: rep.nodes.length > 0
        ? `SNFG glycans (${rep.ms}ms): ${rep.nodes.length} monosaccharides across ${rep.trees.length} trees (${rep.trees.slice(0, 3).map((t) => t.id).join(', ')})`
        : 'No standard glycan residues detected',
    }))
  }

  if (cmd === 'pin') {
    const note = input.slice(parts[0].length).trim()
    if (!note) return err(tt({ zh: '用法：pin <批注内容>（在当前选区或结构中心钉住 3D 评审便签并保存相机快照）', en: 'Usage: pin <note> (pins a 3D review annotation with camera snapshot)' }))
    const pin = useAnnotationStore.getState().addPinFromCurrent({ title: note.slice(0, 48), body: note.length > 48 ? note : '' })
    if (!pin) return err(tt({ zh: '请先加载结构再添加 3D 批注', en: 'Load a structure first before pinning' }))
    return ok(tt({
      zh: `已钉住 3D 评审便签至 ${pin.anchorLabel}（已保存相机与切层快照）`,
      en: `Pinned 3D review note at ${pin.anchorLabel} (camera & slab snapshot saved)`,
    }))
  }

  if (cmd === 'review') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const arg2 = (parts[2] ?? '').toLowerCase()
    const store = useAnnotationStore.getState()
    if (arg1 === 'clear') {
      store.clearAll()
      return ok(tt({ zh: '已清空全部 3D 评审便签', en: 'Cleared all 3D review pins' }))
    }
    if (arg1 === 'hide' || arg1 === 'off') {
      store.setShowPins(false)
      return ok(tt({ zh: '已隐藏 3D 评审便签徽章', en: '3D review pin badges hidden' }))
    }
    if (arg1 === 'show' || arg1 === 'on') {
      store.setShowPins(true)
      return ok(tt({ zh: '已显示 3D 评审便签徽章', en: '3D review pin badges shown' }))
    }
    if (arg1 === 'tour') {
      const next = arg2 === 'off' ? false : arg2 === 'on' ? true : !store.reviewMode
      store.setReviewMode(next)
      if (next && store.annotations.length > 0 && !store.activePinId) {
        store.flyToPin(store.annotations[0].id)
      }
      return ok(tt({
        zh: next ? '已进入 3D 评审巡检导览模式（顶部导览条可 ←/→ 逐条巡检）' : '已退出 3D 评审巡检导览模式',
        en: next ? 'Entered 3D Review Tour Mode (use top tour bar ←/→ to step pins)' : 'Exited 3D Review Tour Mode',
      }))
    }
    if (arg1 === 'share') {
      void copyReviewShareLinkToClipboard()
      return ok(tt({
        zh: `已生成并复制 ?mode=review 评审分享链接（含 ${store.annotations.length} 条 3D 批注）`,
        en: `Copied ?mode=review share link (${store.annotations.length} pins included)`,
      }))
    }
    if (arg1 === 'remap') {
      const res = store.remapPinsToActiveStructure()
      if (!res) return err(tt({ zh: '请先加载目标结构并至少保留 1 条 3D 批注', en: 'Load a target structure with at least 1 pin first' }))
      return ok(tt({
        zh: `已重映射至 ${res.targetName}：匹配 ${res.matched}/${res.total} 条批注（已计算 Δr / ΔB 修订差异）`,
        en: `Remapped pins to ${res.targetName}: matched ${res.matched}/${res.total} (Δr / ΔB updated)`,
      }))
    }
    if (arg1 === 'export') {
      const json = store.exportReviewPackage()
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `molvision-review-${new Date().toISOString().slice(0, 10)}.molvision-review.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      return ok(tt({ zh: `已导出评审包（共 ${store.annotations.length} 条 3D 批注）`, en: `Exported review package (${store.annotations.length} pins)` }))
    }
    const openCnt = store.annotations.filter((a) => a.status === 'open').length
    return ok(tt({
      zh: `当前共 ${store.annotations.length} 条 3D 评审便签（待解决 ${openCnt} 条）· 可用 pin <内容> | review tour|share|remap|export|hide|show|clear`,
      en: `${store.annotations.length} 3D review pins (${openCnt} open) · use pin <note> | review tour|share|remap|export|hide|show|clear`,
    }))
  }

  if (cmd === 'qscore') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const qs = useQScoreStore.getState()
    if (arg1 === 'off' || arg1 === 'clear') {
      qs.clear()
      return ok(tt({ zh: '已清除 Cryo-EM Q-score 与未建模密度峰叠加层', en: 'Cleared Cryo-EM Q-score & unmodeled peak overlay' }))
    }
    if (arg1 === 'color') {
      if (!qs.report) return err(tt({ zh: '请先运行 qscore 计算逐残基 Q-score', en: 'Run qscore first before coloring' }))
      qs.colorByQScore()
      return ok(tt({ zh: '已按逐残基 Q-score 为 3D 模型着色', en: 'Colored 3D model by per-residue Q-score' }))
    }
    void qs.compute()
    return ok(tt({ zh: '正在计算 Cryo-EM 逐残基 Q-score 与未建模正残差密度峰（详见 Maps 面板）', en: 'Computing per-residue Cryo-EM Q-score & unmodeled density peaks (see Maps panel)' }))
  }

  if (cmd === 'locres' || cmd === 'localres') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const lr = useLocResStore.getState()
    if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
      clearLocalResolutionMap()
      return ok(tt({ zh: '已清除局部分辨率表面着色', en: 'Cleared local resolution surface coloring' }))
    }
    if (arg1 === 'range' && parts.length >= 4) {
      const lo = Number(parts[2]), hi = Number(parts[3])
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
        return err(tt({ zh: '用法：locres range <最小Å> <最大Å>', en: 'Usage: locres range <minA> <maxA>' }))
      }
      updateLocalResolutionStyle({ minA: lo, maxA: hi })
      return ok(tt({ zh: `局部分辨率色阶范围已设为 ${lo.toFixed(1)}–${hi.toFixed(1)} Å`, en: `Local resolution range set to ${lo.toFixed(1)}–${hi.toFixed(1)} Å` }))
    }
    if (arg1 === 'palette' || arg1 === 'color') {
      const p = (parts[2] ?? '').toLowerCase() as LocResPalette
      if (!['chimerax', 'rainbow', 'viridis', 'rdbu'].includes(p)) {
        return err(tt({ zh: '支持色板：chimerax | rainbow | viridis | rdbu', en: 'Supported palettes: chimerax | rainbow | viridis | rdbu' }))
      }
      updateLocalResolutionStyle({ palette: p })
      return ok(tt({ zh: `局部分辨率色板已切换为 ${p}`, en: `Local resolution palette switched to ${p}` }))
    }
    if (lr.active) {
      return ok(tt({
        zh: `局部分辨率着色（${lr.fileName}）：范围 ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · 色板 ${lr.palette}`,
        en: `Local resolution (${lr.fileName}): ${lr.minA.toFixed(1)}–${lr.maxA.toFixed(1)} Å · palette ${lr.palette}`,
      }))
    }
    return ok(tt({ zh: '未加载局部分辨率图——请在 Maps 面板上传 locres.mrc/.ccp4', en: 'No local resolution map loaded — upload locres.mrc/.ccp4 in Maps panel' }))
  }

  if (cmd === 'conservation' || cmd === 'consurf') {
    const arg1 = (parts[1] ?? '').toLowerCase()
    const st = useMolStore.getState()
    const activeId = st.activeId
    const data = activeId ? dataRegistry.get(activeId) : undefined
    const cs = useConservationStore.getState()
    if (arg1 === 'off' || arg1 === 'clear' || arg1 === 'reset') {
      cs.clear()
      return ok(tt({ zh: '已清除序列保守性分析结果', en: 'Cleared sequence conservation analysis' }))
    }
    if (!data || !activeId) return err(tt({ zh: '请先加载结构再执行 conservation', en: 'Load a structure before running conservation' }))
    if (arg1 === 'demo') {
      const chainArg = parts[2]?.toUpperCase()
      const demo = generateDemoHomologMsa(data, chainArg)
      if (!demo) return err(tt({ zh: '当前结构不含蛋白链', en: 'Active structure has no protein chains' }))
      const report = computeConservationReport(data, demo, {
        structureId: activeId,
        chainId: chainArg,
        metric: cs.metric,
        applyToHomologs: cs.applyToHomologs,
        sourceName: 'Synthetic Demo MSA',
      })
      writeConservationToStructure(data, report)
      cs.setResult(activeId, report)
      st.applyColor('conservation')
      return ok(tt({
        zh: `已生成 16 条演示同源 MSA 并应用 color conservation：链 ${report.appliedChains.join(',')} · 均值 ${report.meanGrade.toFixed(1)}/9 · 高保守(≥8) ${report.conservedCount} 残基`,
        en: `Generated 16-seq demo MSA & applied color conservation: chain(s) ${report.appliedChains.join(',')} · mean ${report.meanGrade.toFixed(1)}/9 · conserved(≥8) ${report.conservedCount} res`,
      }))
    }
    const report = cs.structureId === activeId ? cs.report : null
    if (arg1 === 'color') {
      if (!data.conservationValues) return err(tt({ zh: '尚未计算序列保守性——请在分析面板上传 MSA 或运行 conservation demo', en: 'No conservation scores yet — upload an MSA in Analysis panel or run conservation demo' }))
      st.applyColor('conservation')
      return ok(tt({ zh: '已按序列保守性（ConSurf 1–9）着色', en: 'Colored by sequence conservation (ConSurf 1–9)' }))
    }
    if ((arg1 === 'conserved' || arg1 === 'variable') && report) {
      const atoms: number[] = []
      let cnt = 0
      for (const r of report.residues) {
        if (arg1 === 'conserved' ? r.grade >= 8 : r.grade <= 2) {
          cnt++
          const res = data.residues[r.resIndex]
          if (res) for (let k = res.atomStart; k < res.atomEnd; k++) atoms.push(k)
        }
      }
      if (!atoms.length) return err(tt({ zh: '未找到符合阈值的残基', en: 'No residues match threshold' }))
      st.setSelection(activeId, atoms)
      st.focusSelection()
      return ok(tt({
        zh: arg1 === 'conserved' ? `已选中 ${cnt} 个高保守残基 (ConSurf ≥ 8)` : `已选中 ${cnt} 个高可变残基 (ConSurf ≤ 2)`,
        en: arg1 === 'conserved' ? `Selected ${cnt} conserved residues (ConSurf ≥ 8)` : `Selected ${cnt} variable residues (ConSurf ≤ 2)`,
      }))
    }
    if (arg1 === 'csv' && report) {
      const csv = exportConservationCsv(report)
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${data.name.replace(/\.[^.]+$/, '')}_conservation_${report.chainId}.csv`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      return ok(tt({ zh: '已导出序列保守性打分 CSV', en: 'Exported conservation CSV' }))
    }
    if (report) {
      return ok(tt({
        zh: `序列保守性（${report.sourceName}，${report.msaCount} 条序列）：链 ${report.appliedChains.join(',')} · 均值 ${report.meanGrade.toFixed(1)}/9 · 高保守(≥8) ${report.conservedCount} · 高可变(≤2) ${report.variableCount}`,
        en: `Conservation (${report.sourceName}, ${report.msaCount} seqs): chain(s) ${report.appliedChains.join(',')} · mean ${report.meanGrade.toFixed(1)}/9 · conserved(≥8) ${report.conservedCount} · variable(≤2) ${report.variableCount}`,
      }))
    }
    return ok(tt({ zh: '请在分析面板上传 MSA 文件（FASTA/Clustal/Stockholm），或运行 conservation demo 立即预览 ConSurf 着色', en: 'Upload an MSA (FASTA/Clustal/Stockholm) in Analysis panel, or run "conservation demo" to preview ConSurf coloring' }))
  }

  if (cmd === 'contacts' || cmd === 'contact' || cmd === 'clash') {
    // contacts off | contacts <exprA> | <exprB> [cutoff] | contacts [cutoff]（用当前/默认表达式）
    const arg = (parts[1] ?? '').toLowerCase()
    if (arg === 'off' || arg === '0') {
      useContactStore.getState().clear()
      engineRef.current?.updateContacts()
      return ok(tt({ zh: '接触分析已清除', en: 'Contact analysis cleared' }))
    }
    if (arg === 'hide') {
      useContactStore.getState().setVisible(false)
      engineRef.current?.updateContacts()
      return ok(tt({ zh: '接触连线已隐藏（结果保留，用 contacts show 恢复）', en: 'Contact lines hidden (results kept; contacts show to restore)' }))
    }
    if (arg === 'show') {
      useContactStore.getState().setVisible(true)
      engineRef.current?.updateContacts()
      return ok(tt({ zh: '接触连线已显示', en: 'Contact lines shown' }))
    }
    // 解析 "exprA | exprB [cutoff]"（cutoff 前导空格或逗号均可：contacts A | B 4.5 / contacts A | B, 4.5——LLM 的 PyMOL 惯性写法）
    const rest = input.slice(parts[0].length).trim()
    const pipeM = rest.match(/^(.+?)\s*\|\s*(.+)$/)
    let aExpr: string | undefined, bExpr: string | undefined, cutoff: number | undefined
    if (pipeM) {
      aExpr = pipeM[1].trim()
      let bPart = pipeM[2].trim()
      const tailNum = bPart.match(/[\s,，]\s*(\d+(?:\.\d+)?)\s*$/)
      if (tailNum) {
        const n = parseFloat(tailNum[1])
        if (n >= 2.5 && n <= 10) {
          cutoff = n
          bPart = bPart.slice(0, bPart.length - tailNum[0].length).trim()
        }
      }
      bExpr = bPart
    } else if (arg) {
      const maybeNum = parseFloat(arg)
      if (!isNaN(maybeNum) && maybeNum >= 2.5 && maybeNum <= 10) cutoff = maybeNum
      else {
        // 非 off/show/hide/数字却无管道：不静默复用 store 残留表达式（agent 修正轮会拿到莫名其妙的旧错误）
        return err(tt({ zh: '用法：contacts <exprA> | <exprB> [cutoff]（A/B 两组用 | 分隔），如 contacts chain A | chain B 4.0；contacts off 清除', en: 'Usage: contacts <exprA> | <exprB> [cutoff] (groups A/B separated by |), e.g. contacts chain A | chain B 4.0; contacts off clears' }))
      }
    }
    const outcome = runContactAnalysis(aExpr, bExpr, cutoff)
    if (!outcome.ok) return err(outcome.message)
    ok(outcome.message)
    ok(tt({ zh: '分析面板（左侧「分析」标签）提供 2D 接触图谱与界面残基选择；contacts off 清除', en: 'The analysis panel (left "Analysis" tab) offers a 2D contact map and interface residue selection; contacts off clears' }))
    return
  }

  if (cmd === 'interface' || cmd === 'iface') {
    // interface <链A> <链B> [cutoff]：链间界面快捷命令
    // 兼容三种写法：interface A B / interface :A :B / interface chain A chain B（表达式风格）
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const rest = input.slice(parts[0].length).trim()
    // 尾部截断值
    let expr = rest
    let cutoff: number | undefined
    const lastSpace = expr.lastIndexOf(' ')
    if (lastSpace > 0) {
      const maybeNum = parseFloat(expr.slice(lastSpace + 1))
      if (!isNaN(maybeNum) && maybeNum >= 2.5 && maybeNum <= 10) {
        cutoff = maybeNum
        expr = expr.slice(0, lastSpace).trim()
      }
    }
    const norm = expr.replace(/[:：]/g, ' ').trim()
    const tokens = norm.split(/\s+/)
    const SELECTOR_KEYWORDS = ['chain', 'resn', 'resi', 'name', 'elem', 'protein', 'ligand', 'water', 'within', 'byres', 'not', 'and', 'or', 'backbone', 'sidechain', 'helix', 'sheet', 'coil', 'all', 'polymer', 'hetero', 'metal']
    const isExprStyle = tokens.some(t => SELECTOR_KEYWORDS.includes(t.toLowerCase()))
    let aExpr: string, bExpr: string
    if (isExprStyle && tokens.length >= 4) {
      // 表达式风格：interface chain A chain B → A 组 = chain A，B 组 = chain B
      // 启发式：找到第二个选择关键字的位置切分
      const lower = tokens.map(t => t.toLowerCase())
      const secondKw = lower.lastIndexOf('chain')
      if (secondKw > 0 && lower.indexOf('chain') !== secondKw) {
        aExpr = tokens.slice(0, secondKw).join(' ')
        bExpr = tokens.slice(secondKw).join(' ')
      } else {
        // 其他表达式：无法可靠切分，提示用 contacts 管道语法
        return err(tt({ zh: '复杂表达式请使用 contacts <A> | <B> [cutoff]，如 contacts chain A | chain B 4.0', en: 'For complex expressions use contacts <A> | <B> [cutoff], e.g. contacts chain A | chain B 4.0' }))
      }
    } else if (tokens.length === 2) {
      aExpr = `chain ${tokens[0]}`
      bExpr = `chain ${tokens[1]}`
    } else {
      return err(tt({ zh: '用法：interface <链A> <链B> [cutoff]，如 interface A B 4.0 或 interface chain A chain B', en: 'Usage: interface <chainA> <chainB> [cutoff], e.g. interface A B 4.0 or interface chain A chain B' }))
    }
    const outcome = runContactAnalysis(aExpr, bExpr, cutoff)
    if (!outcome.ok) return err(outcome.message)
    ok(outcome.message)
    return
  }

  if (cmd === 'xcontacts' || cmd === 'xcontact' || cmd === 'xiface') {
    // xcontacts <结构A>:<exprA> | <结构B>:<exprB> [cutoff]
    const rest = input.slice(parts[0].length).trim()
    const pipeM = rest.match(/^(.+?)\s*\|\s*(.+)$/)
    if (!pipeM) return err(tt({ zh: '用法：xcontacts <结构A>:<exprA> | <结构B>:<exprB> [cutoff]，如 xcontacts 1UBQ:chain A | 1D3Z:chain A 5.0', en: 'Usage: xcontacts <structA>:<exprA> | <structB>:<exprB> [cutoff], e.g. xcontacts 1UBQ:chain A | 1D3Z:chain A 5.0' }))
    let aSpec = pipeM[1].trim()
    let bPart = pipeM[2].trim()
    // 尾部截断值
    let cutoff: number | undefined
    const lastSpace = bPart.lastIndexOf(' ')
    if (lastSpace > 0) {
      const maybeNum = parseFloat(bPart.slice(lastSpace + 1))
      if (!isNaN(maybeNum) && maybeNum >= 2.5 && maybeNum <= 10) {
        cutoff = maybeNum
        bPart = bPart.slice(0, lastSpace).trim()
      }
    }
    const outcome = runCrossContactAnalysis(aSpec, bPart, cutoff)
    if (!outcome.ok) return err(outcome.message)
    ok(outcome.message)
    if (useContactStore.getState().cross) {
      ok(tt({ zh: '跨结构接触以两结构当前位姿为准（superpose 变换会实时反映在坐标中）；分析面板可查看跨结构界面残基列表', en: 'Cross-structure contacts use the current poses of both structures (superpose transforms are reflected live); the analysis panel lists cross-structure interface residues' }))
    }
    return
  }

  if (cmd === 'sasa' || cmd === 'area') {
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = engineRef.current && dataRegistry.get(s.activeId)
    if (!data) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const probe = clampNum(parseFloat(parts[1]), 0.8, 2.0, 1.4)
    const nPoints = Math.round(clampNum(parseFloat(parts[2]), 32, 512, 92))
    const eng = engineRef.current!
    const r = eng.requestSasa(s.activeId, { probe, nPoints })
    if (r.done && r.stats) {
      const st = r.stats
      ok(tt({ zh: `SASA（Shrake–Rupley，probe ${probe} Å，${nPoints} 点）：总计 ${st.total.toFixed(0)} Å² · 疏水 ${st.hydrophobic.toFixed(0)} · 极性 ${st.polar.toFixed(0)} · 水与配体 ${st.het.toFixed(0)} · ${st.ms.toFixed(0)} ms`, en: `SASA (Shrake–Rupley, probe ${probe} Å, ${nPoints} points): total ${st.total.toFixed(0)} Å² · hydrophobic ${st.hydrophobic.toFixed(0)} · polar ${st.polar.toFixed(0)} · water & ligands ${st.het.toFixed(0)} · ${st.ms.toFixed(0)} ms` }))
      ok(tt({ zh: '可用 color sasa 按暴露度着色（埋藏蓝 → 暴露橙红）；分析面板含 Top 暴露残基', en: 'Use color sasa to color by exposure (buried blue → exposed orange-red); the analysis panel lists top-exposed residues' }))
    } else {
      ok(tt({ zh: `SASA 计算中（Web Worker，probe ${probe} Å，${nPoints} 点）——完成后将在此输出结果，并自动更新着色`, en: `SASA computing (Web Worker, probe ${probe} Å, ${nPoints} points) — results print here when done, coloring updates automatically` }))
    }
    return
  }

  if (cmd === 'bsa' || cmd === 'buried' || cmd === 'bsa-area') {
    const outcome = runBuriedSasa()
    if (!outcome.ok) return err(outcome.message)
    ok(outcome.message)
    if (useSasaStore.getState().buried?.computing === false && useSasaStore.getState().buried) {
      ok(tt({ zh: '分析面板提供界面核心残基选择（ΔSASA > 1 Å² 判据）', en: 'The analysis panel offers core interface residue selection (ΔSASA > 1 Å² criterion)' }))
    }
    return
  }

  if (cmd === 'xbsa' || cmd === 'xburied' || cmd === 'xbsa-area') {
    const outcome = runCrossBuriedSasa()
    if (!outcome.ok) return err(outcome.message)
    ok(outcome.message)
    const b = useSasaStore.getState().buried
    if (b && b.cross && !b.computing) {
      ok(tt({ zh: '以两结构当前位姿为准（superpose 变换实时反映）；分析面板提供两侧核心残基选择', en: 'Based on the current poses of both structures (superpose transforms reflected live); the analysis panel offers core residue selection for both sides' }))
    }
    return
  }

  if (cmd === 'untransform' || cmd === 'unpose') {
    const s = useMolStore.getState()
    const nameArg = parts[1]
    let targetId = s.activeId
    if (nameArg) {
      const found = s.structures.find(x =>
        x.name.toLowerCase() === nameArg.toLowerCase() ||
        x.name.toLowerCase().startsWith(nameArg.toLowerCase()) ||
        x.meta.pdbId?.toLowerCase() === nameArg.toLowerCase())
      if (!found) return err(tt({ zh: `未找到结构 "${nameArg}"（可用：${s.structures.map(x => x.name).join('、')}）`, en: `Structure "${nameArg}" not found (available: ${s.structures.map(x => x.name).join(', ')})` }))
      targetId = found.id
    }
    if (!targetId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const r = engineRef.current?.resetTransform(targetId)
    if (!r) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    if (!r.ok) return err(r.message)
    ok(r.message + tt({ zh: '；会话存档中的变换已同步清除', en: '; transform also cleared from the session archive' }))
    return
  }

  if (cmd === 'record' || cmd === 'rec') {
    const eng = engineRef.current
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    const sub = (parts[1] ?? 'start').toLowerCase()
    if (sub === 'start' || sub === 'on') {
      if (eng.isRecording) return ok(tt({ zh: '已在录制中', en: 'Already recording' }))
      const okStart = eng.startRecording()
      if (!okStart) return err(tt({ zh: '当前浏览器不支持画布录制（MediaRecorder）', en: 'Canvas recording not supported in this browser (MediaRecorder)' }))
      useRecordStore.getState().setRecording(true)
      const smooth = useMovieStore.getState().smooth
      return ok(tt({ zh: `开始录制（30fps WebM）——可同时播放 ensemble / rock / spin；record stop 停止并下载${smooth ? ' · movie play 走平滑巡航（当前默认，录像连贯）' : ' · 录连贯转场推荐：movie smooth 开启平滑巡航'}`, en: `Recording started (30 fps WebM) — ensemble / rock / spin can play simultaneously; record stop stops and downloads${smooth ? ' · movie play uses smooth cruise (current default, silky recordings)' : ' · for silky transitions, enable smooth cruise with movie smooth'}` }))
    }
    if (sub === 'stop' || sub === 'off') {
      if (!eng.isRecording) return err(tt({ zh: '当前未在录制', en: 'Not currently recording' }))
      void eng.stopRecording().then(blob => {
        useRecordStore.getState().setRecording(false)
        if (!blob || blob.size === 0) {
          useMolStore.getState().appendLog('err', tt({ zh: '录制内容为空', en: 'Recording is empty' }))
          return
        }
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        const d = new Date()
        const p = (n: number) => String(n).padStart(2, '0')
        a.href = url
        a.download = `molvision-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.webm`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 5000)
        useMolStore.getState().appendLog('out', tt({ zh: `动画已导出：${(blob.size / 1024 / 1024).toFixed(1)} MB WebM`, en: `Animation exported: ${(blob.size / 1024 / 1024).toFixed(1)} MB WebM` }))
      })
      return ok(tt({ zh: '停止录制，正在生成 WebM…', en: 'Recording stopped, generating WebM…' }))
    }
    return err(tt({ zh: '用法：record start | record stop', en: 'Usage: record start | record stop' }))
  }

  if (cmd === 'session' || (cmd === 'save' && !(parts[1] ?? '').toLowerCase().endsWith('.pdb') && !(parts[1] ?? '').toLowerCase().endsWith('.ent'))) {
    const sub = (parts[1] ?? (cmd === 'save' ? 'save' : 'info')).toLowerCase()
    if (cmd === 'save' || sub === 'save') {
      const okSaved = saveSession()
      const n = useMolStore.getState().structures.length
      return okSaved && n > 0 ? ok(tt({ zh: `会话已保存（${n} 个结构，含相机视角）`, en: `Session saved (${n} structures, incl. camera views)` })) : err(tt({ zh: '无可保存内容或保存失败', en: 'Nothing to save, or save failed' }))
    }
    if (sub === 'export' || sub === 'file') {
      // 导出 .molvision 会话文件（含结构源文本与全部视图状态）
      const okExport = exportSessionFile()
      return okExport
        ? ok(tt({ zh: '会话已导出为 .molvision 文件（含结构源文本 · 表示法 · 设置 · 相机视角 · 书签）', en: 'Session exported as a .molvision file (structure source text · representations · settings · camera views · bookmarks)' }))
        : err(tt({ zh: '无可导出的会话（先加载结构）', en: 'No session to export (load a structure first)' }))
    }
    if (sub === 'share' || sub === 'link') {
      // r85：会话分享链接（轻量快照 → URL 片段；结构按 PDB ID 重拉，本地文件结构不入链）
      const r = buildShareLink()
      if (!r.ok) return err(r.reason)
      // 复制异步：乐观返回 + 失败 toast 纠正（HistoryDialog 复制同款语汇）
      void navigator.clipboard.writeText(r.url).then(
        () => toast.success(tt({ zh: '分享链接已复制到剪贴板', en: 'Share link copied to clipboard' }), {
          description: tt({
            zh: `${r.shared} 个结构 · ${(r.bytes / 1024).toFixed(1)} KB${r.views ? ` · ${r.views} 个书签` : ''}${r.skippedLocal ? ` · ${r.skippedLocal} 个本地文件结构未入链` : ''}`,
            en: `${r.shared} structure${r.shared === 1 ? '' : 's'} · ${(r.bytes / 1024).toFixed(1)} KB${r.views ? ` · ${r.views} bookmark${r.views === 1 ? '' : 's'}` : ''}${r.skippedLocal ? ` · ${r.skippedLocal} local-file structure${r.skippedLocal === 1 ? '' : 's'} not in the link` : ''}`,
          }),
        }),
        () => toast.error(tt({ zh: '链接已生成但复制失败（剪贴板权限）——可从工具栏「会话」菜单重试', en: 'Link generated but copy failed (clipboard permission) — retry from the Session menu in the toolbar' })),
      )
      return ok(tt({ zh: `分享链接已生成（${r.shared} 个结构 · ${(r.bytes / 1024).toFixed(1)} KB）——复制结果见通知`, en: `Share link generated (${r.shared} structure${r.shared === 1 ? '' : 's'} · ${(r.bytes / 1024).toFixed(1)} KB) — see the notification for copy status` }))
    }
    if (sub === 'new') {
      const closed = newSession()
      return ok(closed > 0
        ? tt({ zh: `已新建会话（关闭 ${closed} 个结构，书签/时间轴/密度图已清空）`, en: `New session started (closed ${closed} structures; bookmarks/timeline/maps cleared)` })
        : tt({ zh: '已新建会话（书签/时间轴/密度图已清空）', en: 'New session started (bookmarks/timeline/maps cleared)' }))
    }
    if (sub === 'clear' || sub === 'reset') {
      clearSession()
      return ok(tt({ zh: '会话存档已清除（下次刷新不再恢复）', en: 'Session archive cleared (not restored on next refresh)' }))
    }
    return ok(sessionInfo())
  }

  if (cmd === 'save') {
    // save <名>.pdb [选择]：坐标导出（PyMOL save）
    const fileName = parts[1] ?? ''
    if (!fileName.toLowerCase().endsWith('.pdb') && !fileName.toLowerCase().endsWith('.ent')) {
      return err(tt({ zh: '用法：save <文件名>.pdb [选择表达式]（导出坐标）；会话存档用 session save', en: 'Usage: save <file>.pdb [selection expression] (exports coordinates); use session save for the session archive' }))
    }
    const s = useMolStore.getState()
    if (!s.activeId) return err(tt({ zh: '没有活动结构', en: 'No active structure' }))
    const data = dataRegistry.get(s.activeId)
    const entry = s.structures.find(x => x.id === s.activeId)
    if (!data || !entry) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const expr = parts.slice(2).join(' ').trim()
    let outData = data
    let atomCount = data.atoms.count
    if (expr) {
      const named = buildNamedMasks(s.activeId, data)
      const r = evaluateSelection(expr, { structure: data, named })
      if (r.error) return err(tt({ zh: `选择错误: ${r.error}`, en: `Selection error: ${r.error}` }))
      if (r.count === 0) return err(tt({ zh: '选择为空', en: 'Selection is empty' }))
      try {
        outData = subsetStructure(data, maskToIndices(r.mask), entry.name)
        atomCount = outData.atoms.count
      } catch (e) {
        return err(tt({ zh: `导出失败：${e instanceof Error ? e.message : String(e)}`, en: `Export failed: ${e instanceof Error ? e.message : String(e)}` }))
      }
    }
    const text = structureToPdbText(outData)
    const blob = new Blob([text], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName.toLowerCase().endsWith('.ent') ? fileName : fileName.replace(/\.[^.]*$/, '') + '.pdb'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    return ok(tt({ zh: `已导出 ${atomCount.toLocaleString(loc())} 个原子 → ${a.download}${expr ? `（选择：${expr}）` : ''}（世界坐标，含 CRYST1）`, en: `Exported ${atomCount.toLocaleString(loc())} atoms → ${a.download}${expr ? ` (selection: ${expr})` : ''} (world coordinates, incl. CRYST1)` }))
  }

  if (cmd === 'morph') {
    // morph [multi] <新名> = <结构A> <结构B> [<结构C>…] [帧数]：构象插值轨迹（对标 PyMOL morph）
    const isMulti = (parts[1] ?? '').toLowerCase() === 'multi'
    // parts = input 按空白切分；multi 时去掉前两个词，否则去掉命令词（避免手算偏移漏空格）
    const rest = (isMulti ? parts.slice(2) : parts.slice(1)).join(' ')
    const m = rest.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/)
    if (!m) return err(isMulti
      ? tt({ zh: '用法：morph multi <新对象名> = <构象A> <构象B> <构象C> … [帧数]，如 morph multi m = 1BQL 2LYZ 2VB1 60', en: 'Usage: morph multi <new object name> = <conformer A> <conformer B> <conformer C> … [frames], e.g. morph multi m = 1BQL 2LYZ 2VB1 60' })
      : tt({ zh: '用法：morph <新对象名> = <结构A> <结构B> [帧数]，如 morph m1 = 1BQL 2LYZ 40', en: 'Usage: morph <new object name> = <structure A> <structure B> [frames], e.g. morph m1 = 1BQL 2LYZ 40' }))
    const name = m[1]
    const tail = m[2].trim().split(/\s+/)
    // 尾部可选标志：norefine 关闭帧精修（键长约束 + 去碰撞）
    const noRefine = tail.some(t => t.toLowerCase() === 'norefine')
    const tailClean = tail.filter(t => t.toLowerCase() !== 'norefine')
    if (tailClean.length < 2) return err(tt({ zh: `需要至少两个构象：morph ${isMulti ? 'multi ' : ''}<名> = <A> <B>${isMulti ? ' <C> …' : ''} [帧数] [norefine]`, en: `At least two conformers required: morph ${isMulti ? 'multi ' : ''}<name> = <A> <B>${isMulti ? ' <C> …' : ''} [frames] [norefine]` }))
    const s = useMolStore.getState()
    const resolve = (q: string) => s.structures.find(x =>
      x.name.toLowerCase() === q.toLowerCase() ||
      x.name.toLowerCase().startsWith(q.toLowerCase()) ||
      x.meta.pdbId?.toLowerCase() === q.toLowerCase())
    const framesTok = tailClean[tailClean.length - 1]
    const framesParsed = /^\d+$/.test(framesTok) ? parseInt(framesTok, 10) : null
    const structToks = framesParsed !== null ? tailClean.slice(0, -1) : tailClean
    const entries = structToks.map(t => resolve(t))
    const missing = structToks.filter((t, i) => !entries[i])
    if (missing.length) return err(tt({ zh: `未找到结构：${missing.join('、')}（可用：${s.structures.map(x => x.name).join('、') || '无'}）`, en: `Structures not found: ${missing.join(', ')} (available: ${s.structures.map(x => x.name).join(', ') || 'none'})` }))
    const ids = new Set(entries.map(e => e!.id))
    if (ids.size < 2) return err(tt({ zh: '构象不能来自同一结构（morph 需要不同构象）', en: 'Conformers cannot come from the same structure (morph needs distinct conformers)' }))
    const datas = entries.map(e => dataRegistry.get(e!.id))
    if (datas.some(d => !d)) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    try {
      const t0 = performance.now()
      if (isMulti) {
        // ---------- 多态样条 morph ----------
        const steps = framesParsed ?? 48
        if (steps < 10 || steps > 200) return err(tt({ zh: '帧数范围 10–200（默认 48）', en: 'Frames must be 10–200 (default 48)' }))
        const r = buildMultiMorph(datas as StructureData[], name, steps, !noRefine)
        if (!r.ok || !r.data) return err(r.error ?? tt({ zh: 'morph 失败', en: 'morph failed' }))
        const ms = performance.now() - t0
        const id = useMolStore.getState().addStructure(r.data, name, ms)
        textRegistry.set(id, structureToPdbText(r.data))
        const chainInfo = r.matchedChains.map(([a, b]) => `${a}↔${b}`).join(' ')
        ok(tt({ zh: `多态 morph 对象 "${name}" 已创建：${r.knots} 个构象态 · ${r.matchedAtoms.toLocaleString(loc())} 原子 · ${r.matchedResidues.toLocaleString(loc())} 残基 · ${r.frames} 帧（Catmull-Rom 样条，${ms.toFixed(0)} ms）${chainInfo ? ` · 链对 ${chainInfo}` : ''}`, en: `Multi-state morph object "${name}" created: ${r.knots} conformational states · ${r.matchedAtoms.toLocaleString(loc())} atoms · ${r.matchedResidues.toLocaleString(loc())} residues · ${r.frames} frames (Catmull-Rom spline, ${ms.toFixed(0)} ms)${chainInfo ? ` · chain pairs ${chainInfo}` : ''}` }))
        if (r.refine) ok(tt({ zh: `帧精修（rigimol 风格）：${r.refine.bonds.toLocaleString(loc())} 键长度约束 · 中间帧键长偏差均值 ${r.refine.bondDrift.toFixed(3)} Å 已归零（最大 ${r.refine.maxDrift.toFixed(3)} Å）· 修复非键碰撞 ${r.refine.clashesFixed.toLocaleString(loc())} 处`, en: `Frame refinement (rigimol-style): ${r.refine.bonds.toLocaleString(loc())} bond-length constraints · mean bond-length drift of intermediate frames zeroed at ${r.refine.bondDrift.toFixed(3)} Å (max ${r.refine.maxDrift.toFixed(3)} Å) · fixed ${r.refine.clashesFixed.toLocaleString(loc())} non-bonded clashes` }))
        else if (noRefine) ok(tt({ zh: '帧精修已关闭（norefine）：中间帧保留纯样条插值', en: 'Frame refinement off (norefine): intermediate frames keep pure spline interpolation' }))
        r.rmsds.forEach((rmsd, i) => {
          if (rmsd !== null) ok(tt({ zh: `构象 ${i + 2}（${structToks[i + 1]}）叠合到参考：CA RMSD ${rmsd.toFixed(2)} Å`, en: `Conformer ${i + 2} (${structToks[i + 1]}) superposed onto the reference: CA RMSD ${rmsd.toFixed(2)} Å` }))
        })
        if (r.strategy === 'identity') ok(tt({ zh: '匹配策略：恒等（同源结构按原子序对应）', en: 'Matching strategy: identity (homologous structures matched by atom order)' }))
        return ok(tt({ zh: '底部播放条可逐帧浏览样条轨迹——ensemble play 播放，帧滑块可停在任意中间构象', en: 'The bottom playback bar scrubs the spline trajectory — ensemble play animates, the frame slider can stop at any intermediate conformation' }))
      }
      // ---------- 双构象 morph ----------
      const steps = framesParsed ?? 30
      if (steps < 10 || steps > 120) return err(tt({ zh: '帧数范围 10–120（默认 30）', en: 'Frames must be 10–120 (default 30)' }))
      const r = buildMorph(datas[0]!, datas[1]!, name, steps, !noRefine)
      if (!r.ok || !r.data) return err(r.error ?? tt({ zh: 'morph 失败', en: 'morph failed' }))
      const ms = performance.now() - t0
      const id = useMolStore.getState().addStructure(r.data, name, ms)
      textRegistry.set(id, structureToPdbText(r.data))
      const chainInfo = r.matchedChains.map(([a, b]) => `${a}↔${b}`).join(' ')
      ok(tt({ zh: `morph 对象 "${name}" 已创建：${r.matchedAtoms.toLocaleString(loc())} 原子 · ${r.matchedResidues.toLocaleString(loc())} 残基对 · ${r.frames} 帧${chainInfo ? ` · 链对 ${chainInfo}` : ''}（${ms.toFixed(0)} ms）`, en: `Morph object "${name}" created: ${r.matchedAtoms.toLocaleString(loc())} atoms · ${r.matchedResidues.toLocaleString(loc())} residue pairs · ${r.frames} frames${chainInfo ? ` · chain pairs ${chainInfo}` : ''} (${ms.toFixed(0)} ms)` }))
      if (r.refine) ok(tt({ zh: `帧精修（rigimol 风格）：${r.refine.bonds.toLocaleString(loc())} 键长度约束 · 中间帧键长偏差均值 ${r.refine.bondDrift.toFixed(3)} Å 已归零（最大 ${r.refine.maxDrift.toFixed(3)} Å）· 修复非键碰撞 ${r.refine.clashesFixed.toLocaleString(loc())} 处`, en: `Frame refinement (rigimol-style): ${r.refine.bonds.toLocaleString(loc())} bond-length constraints · mean bond-length drift of intermediate frames zeroed at ${r.refine.bondDrift.toFixed(3)} Å (max ${r.refine.maxDrift.toFixed(3)} Å) · fixed ${r.refine.clashesFixed.toLocaleString(loc())} non-bonded clashes` }))
      else if (noRefine) ok(tt({ zh: '帧精修已关闭（norefine）：中间帧保留纯插值', en: 'Frame refinement off (norefine): intermediate frames keep pure interpolation' }))
      if (r.alignRmsd !== null) ok(tt({ zh: `自动叠合 ${entries[1]!.name} → ${entries[0]!.name}：CA RMSD ${r.alignRmsd.toFixed(2)} Å（内存中完成，不改动原结构）`, en: `Auto-superposed ${entries[1]!.name} → ${entries[0]!.name}: CA RMSD ${r.alignRmsd.toFixed(2)} Å (in memory; original structures untouched)` }))
      if (r.strategy === 'identity') ok(tt({ zh: '匹配策略：恒等（同源结构按原子序对应）', en: 'Matching strategy: identity (homologous structures matched by atom order)' }))
      return ok(tt({ zh: '底部出现构象播放条——ensemble play 开始播放，V 键保存当前机位后 movie play 可巡航录制（会话存档保存第 1 帧坐标）', en: 'A conformation playback bar appears at the bottom — ensemble play starts playback; save the current viewpoint with V and movie play can cruise-record (the session archive stores frame 1 coordinates)' }))
    } catch (e) {
      return err(tt({ zh: `morph 失败：${e instanceof Error ? e.message : String(e)}`, en: `morph failed: ${e instanceof Error ? e.message : String(e)}` }))
    }
  }

  if (cmd === 'movie') {
    const sub = (parts[1] ?? 'status').toLowerCase()
    if (sub === 'play' || sub === 'start') {
      // 模式关键字（任意位置）：smooth = 平滑巡航（录像连贯）；hold = 逐帧驻留（PyMOL 经典）；缺省用面板开关的默认
      const args = parts.slice(2)
      const hasSmooth = args.some(a => a.toLowerCase() === 'smooth' || a.toLowerCase() === 'cruise')
      const hasHold = args.some(a => a.toLowerCase() === 'hold' || a.toLowerCase() === 'classic')
      const nums = args.filter(a => /^[\d.]+$/.test(a))
      const secs = parseFloat(nums[0] ?? '')
      const loops = parseInt(nums[1] ?? '', 10)
      const hasSecs = !isNaN(secs)
      const dur = hasSecs ? secs : 2.6
      const n = isNaN(loops) ? undefined : loops
      const smooth = hasSmooth ? true : hasHold ? false : useMovieStore.getState().smooth
      // r59-a2 #5 修复：欢迎页/agent 首轮 views-store 尚未水合——与 view 命令同款 hydrate 先行
      useViewsStore.getState().hydrate()
      const vs = useViewsStore.getState()
      const tl = useMovieStore.getState().timeline
      const byId = new Map(vs.bookmarks.map(b => [b.id, b] as const))
      const validTl = tl.filter(e => byId.has(e.viewId)).length
      // 无显式秒数且时间轴有 ≥2 有效关键帧 → 时间轴模式（逐段时长）；否则经典书签统一时长模式
      const useTl = !hasSecs && validTl >= 2
      if (!useTl && vs.bookmarks.length < 2) return err(tt({ zh: `至少需要 2 个视角书签（当前 ${vs.bookmarks.length}）——V 键或 view save 先保存多机位`, en: `At least 2 view bookmarks required (currently ${vs.bookmarks.length}) — save viewpoints first with V or view save` }))
      const rounds = n ?? (useTl ? useMovieStore.getState().loopsEdit : 1)
      // 开始消息立即打印（playMovie 的 promise 在播放结束时才 resolve）
      if (useTl) {
        const totalMs = tl.reduce((s, e) => s + e.duration, 0)
        ok(tt({ zh: `movie 开始（时间轴模式${smooth ? ' · 平滑巡航' : ' · 逐帧驻留'}）：${validTl} 个关键帧 · 单轮 ${(totalMs / 1000).toFixed(1)}s（逐段时长）× ${rounds} 轮——拖动/滚轮接管停止；record start 可同步录制`, en: `movie started (timeline mode${smooth ? ' · smooth cruise' : ' · per-frame dwell'}): ${validTl} keyframes · ${(totalMs / 1000).toFixed(1)}s per pass (per-segment durations) × ${rounds} rounds — drag/scroll to take over; record start records in sync` }))
      } else {
        ok(tt({ zh: `movie 开始（${smooth ? '平滑巡航：关键帧间速度连续，录像丝滑' : '逐帧驻留：每机位 easeInOut 停顿'}）：${vs.bookmarks.length} 个视角 × ${rounds} 轮 × ${dur}s——拖动/滚轮可随时接管停止；record start 可同步录制`, en: `movie started (${smooth ? 'smooth cruise: continuous velocity between keyframes, silky recordings' : 'per-frame dwell: easeInOut pause at each viewpoint'}): ${vs.bookmarks.length} viewpoints × ${rounds} rounds × ${dur}s — drag/scroll to take over anytime; record start records in sync` }))
      }
      void playMovie({ duration: dur * 1000, loops: n, useTimeline: useTl, smooth }).then(r => {
        if (!r.ok) err(r.error)
      })
      return
    }
    if (sub === 'smooth' || sub === 'cruise') {
      useMovieStore.getState().setSmooth(true)
      return ok(tt({ zh: 'movie 默认模式已设为平滑巡航（关键帧间 Catmull-Rom 连续插值，速度不归零——录像连贯无顿挫）——movie play 使用此默认；movie hold 切回逐帧驻留', en: 'movie default mode set to smooth cruise (Catmull-Rom continuous interpolation between keyframes, velocity never zero — silky, stutter-free recordings) — movie play uses this default; movie hold switches back to per-frame dwell' }))
    }
    if (sub === 'hold' || sub === 'classic') {
      useMovieStore.getState().setSmooth(false)
      return ok(tt({ zh: 'movie 默认模式已设为逐帧驻留（每个关键帧 easeInOut 停顿——PyMOL 经典幻灯片式）——movie play 使用此默认；movie smooth 切回平滑巡航', en: 'movie default mode set to per-frame dwell (easeInOut pause at each keyframe — PyMOL classic slideshow) — movie play uses this default; movie smooth switches back to smooth cruise' }))
    }
    if (sub === 'stop' || sub === 'end') {
      stopMovie()
      return ok(tt({ zh: 'movie 序列播放已停止', en: 'movie sequence playback stopped' }))
    }
    if (sub === 'edit' || sub === 'timeline') {
      useMovieStore.getState().setTimelineOpen(true)
      return ok(tt({ zh: 'movie 时间轴已打开（底部面板：拖拽排序、逐段时长、轮数、播放）——工具栏 Film 按钮可开关', en: 'movie timeline opened (bottom panel: drag to reorder, per-segment durations, rounds, playback) — the toolbar Film button toggles it' }))
    }
    const ms = useMovieStore.getState()
    if (ms.playing) {
      return ok(tt({ zh: `movie 播放中${ms.smooth ? '（平滑巡航）' : '（逐帧驻留）'}：段 ${ms.seg + 1}/${ms.total}（${ms.currentName ?? ''}），本段 ${(ms.duration / 1000).toFixed(1)}s × ${ms.loops} 轮`, en: `movie playing${ms.smooth ? ' (smooth cruise)' : ' (per-frame dwell)'}: segment ${ms.seg + 1}/${ms.total} (${ms.currentName ?? ''}), ${(ms.duration / 1000).toFixed(1)}s × ${ms.loops} rounds` }))
    }
    const tlInfo = ms.timeline.length
      ? tt({ zh: ` · 时间轴 ${ms.timeline.length} 段（movie play 走时间轴模式；movie edit 打开编排面板）`, en: ` · timeline with ${ms.timeline.length} segments (movie play uses timeline mode; movie edit opens the arranging panel)` })
      : tt({ zh: ' · movie edit 打开时间轴编排面板', en: ' · movie edit opens the timeline arranging panel' })
    return ok(tt({ zh: `movie 未播放。已存 ${useViewsStore.getState().bookmarks.length} 个视角书签（上限 ${MAX_BOOKMARKS}）——movie play [smooth|hold] [秒/视角] [轮数] 启动；当前默认模式：${ms.smooth ? '平滑巡航（录像连贯）' : '逐帧驻留（PyMOL 经典）'}${tlInfo}`, en: `movie idle. ${useViewsStore.getState().bookmarks.length} view bookmarks saved (max ${MAX_BOOKMARKS}) — start with movie play [smooth|hold] [seconds/viewpoint] [rounds]; current default mode: ${ms.smooth ? 'smooth cruise (silky recordings)' : 'per-frame dwell (PyMOL classic)'}${tlInfo}` }))
  }

  if (cmd === 'ensemble' || cmd === 'ens') {
    const eng = engineRef.current
    const es = useEnsembleStore.getState()
    if (!eng) return err(tt({ zh: '引擎未就绪', en: 'Engine not ready' }))
    const sub = (parts[1] ?? 'info').toLowerCase()
    if (sub === 'play') {
      if (!es.structureId) return err(tt({ zh: '当前无含 ensemble 的结构（试试 1D3Z）', en: 'No structure with an ensemble (try 1D3Z)' }))
      eng.playEnsemble(es.structureId)
      return ok(tt({ zh: `构象动画播放中（${es.total} 帧，P 暂停）`, en: `Ensemble animation playing (${es.total} frames, P pauses)` }))
    }
    if (sub === 'pause' || sub === 'stop') {
      eng.pauseEnsemble()
      return ok(tt({ zh: '构象动画已暂停', en: 'Ensemble animation paused' }))
    }
    if (sub === 'reset') {
      if (!es.structureId) return err(tt({ zh: '当前无含 ensemble 的结构', en: 'No structure with an ensemble' }))
      eng.resetEnsemble(es.structureId)
      return ok(tt({ zh: '已回到第 1 帧', en: 'Back to frame 1' }))
    }
    if (sub === 'frame' || sub === 'goto') {
      if (!es.structureId) return err(tt({ zh: '当前无含 ensemble 的结构', en: 'No structure with an ensemble' }))
      const n = parseInt(parts[2] ?? '', 10)
      if (isNaN(n)) return err(tt({ zh: '用法：ensemble frame <1..N>', en: 'Usage: ensemble frame <1..N>' }))
      eng.setEnsembleFrame(es.structureId, n - 1)
      return ok(tt({ zh: `已跳到第 ${n} 帧`, en: `Jumped to frame ${n}` }))
    }
    if (sub === 'fps' || sub === 'speed') {
      const v = parseFloat(parts[2] ?? '')
      if (isNaN(v) || v < 0.5 || v > 60) return err(tt({ zh: '用法：ensemble fps <0.5-60>', en: 'Usage: ensemble fps <0.5-60>' }))
      es.setFps(v)
      return ok(tt({ zh: `播放速度 ${v} 帧/秒`, en: `Playback speed ${v} fps` }))
    }
    if (sub === 'interp') {
      const on = (parts[2] ?? 'on').toLowerCase() !== 'off'
      es.setInterp(on)
      return ok(on ? tt({ zh: '帧间插值开启（平滑）', en: 'Inter-frame interpolation on (smooth)' }) : tt({ zh: '帧间插值关闭（跳变）', en: 'Inter-frame interpolation off (stepped)' }))
    }
    if (sub === 'loop') {
      const on = (parts[2] ?? 'on').toLowerCase() !== 'off'
      es.setLoop(on)
      return ok(on ? tt({ zh: '循环播放开启', en: 'Looping on' }) : tt({ zh: '循环播放关闭', en: 'Looping off' }))
    }
    return es.structureId
      ? ok(tt({ zh: `ensemble：${es.total} 帧，当前第 ${es.frame + 1} 帧，${es.playing ? '播放中' : '已暂停'}，${es.fps} fps，插值${es.interp ? '开' : '关'}，循环${es.loop ? '开' : '关'}`, en: `ensemble: ${es.total} frames, currently frame ${es.frame + 1}, ${es.playing ? 'playing' : 'paused'}, ${es.fps} fps, interpolation ${es.interp ? 'on' : 'off'}, looping ${es.loop ? 'on' : 'off'}` }))
      : err(tt({ zh: '当前无含 ensemble 的结构（试试 load 1D3Z）', en: 'No structure with an ensemble (try load 1D3Z)' }))
  }

  if (cmd === 'measure' || cmd === 'dist') {
    // measure dist|angle|dihedral (选择A) (选择B) […] —— 选择表达式测量（命令行 / AI 助手 / 面板点击三种入口共用 measurements 存储）
    if ((parts[1] ?? '').toLowerCase() === 'clear' || (parts[1] ?? '').toLowerCase() === 'off') {
      useMolStore.getState().clearMeasurements()
      return ok(tt({ zh: '已清除全部测量标注', en: 'All measurement annotations cleared' }))
    }
    const MEASURE_MODES: Record<string, 'distance' | 'angle' | 'dihedral'> = {
      dist: 'distance', distance: 'distance',
      angle: 'angle', ang: 'angle',
      dihedral: 'dihedral', torsion: 'dihedral', dihe: 'dihedral',
    }
    const parenStart = input.indexOf('(')
    const headTok = ((parenStart >= 0 ? input.slice(0, parenStart) : input).trim().split(/\s+/)[1] ?? '').toLowerCase()
    if (parenStart < 0 || (headTok && !MEASURE_MODES[headTok])) {
      return err(tt({ zh: '用法：measure dist|angle|dihedral (选择A) (选择B) [(选择C) (选择D)] 或 measure clear。例：measure dist (resn HEM) (within 5 of resn HEM and protein)', en: 'Usage: measure dist|angle|dihedral (selection A) (selection B) [(selection C) (selection D)], or measure clear. E.g. measure dist (resn HEM) (within 5 of resn HEM and protein)' }))
    }
    const mode = MEASURE_MODES[headTok] ?? 'distance'
    const need = mode === 'distance' ? 2 : mode === 'angle' ? 3 : 4
    // 顶层括号组切分（组间只允许空白）
    const groups: string[] = []
    let depth = 0, cur = '', topJunk = ''
    for (const ch of input.slice(parenStart)) {
      if (ch === '(') { depth++; if (depth === 1) { cur = ''; continue } }
      else if (ch === ')') {
        depth--
        if (depth === 0) { groups.push(cur.trim()); continue }
        if (depth < 0) return err(tt({ zh: '括号不匹配', en: 'Unbalanced parentheses' }))
      }
      if (depth >= 1) cur += ch
      else if (depth === 0 && ch.trim()) topJunk += ch
    }
    if (depth !== 0) return err(tt({ zh: '括号不匹配', en: 'Unbalanced parentheses' }))
    if (topJunk.trim()) {
      // PyMOL 宽容：组间仅逗号+空白时静默容忍（measure dist (A), (B) 习惯写法）
      if (!/^[\s,]+$/.test(topJunk)) return err(tt({ zh: `括号组之间存在多余内容「${topJunk.trim()}」——每个选择用一对括号包裹`, en: `Extra content "${topJunk.trim()}" between parenthesized groups — wrap each selection in its own parentheses` }))
    }
    if (groups.length !== need) {
      return err(tt({ zh: `${mode === 'distance' ? '距离' : mode === 'angle' ? '角度' : '二面角'}测量需要 ${need} 个选择（括号组），当前 ${groups.length} 个`, en: `${mode === 'distance' ? 'Distance' : mode === 'angle' ? 'Angle' : 'Dihedral'} measurement needs ${need} selections (parenthesized groups), got ${groups.length}` }))
    }
    const sMeas = useMolStore.getState()
    if (!sMeas.activeId) return err(tt({ zh: '没有加载结构（测量作用于活动结构）', en: 'No structure loaded (measurements act on the active structure)' }))
    const dataMeas = dataRegistry.get(sMeas.activeId)
    if (!dataMeas) return err(tt({ zh: '结构数据不存在', en: 'Structure data not found' }))
    const namedMeas = buildNamedMasks(sMeas.activeId, dataMeas)
    const P = dataMeas.atoms.positions
    // 各组求值 → 原子索引
    const idxPerGroup: number[] = []
    const countPerGroup: number[] = []
    for (const g of groups) {
      const r = evaluateSelection(g, { structure: dataMeas, named: namedMeas })
      if (r.error) return err(tt({ zh: `选择错误: ${r.error}（"${g}"）`, en: `Selection error: ${r.error} ("${g}")` }))
      if (!r.count) return err(tt({ zh: `选择 "${g}" 命中 0 个原子`, en: `Selection "${g}" matched 0 atoms` }))
      // r63-fix-c #6：40000 护栏先于展开转换（>10 万原子时 push(...arr) 触发 RangeError 栈溢出）；
      // 累计口径不变——旧版 push 后查 idxPerGroup.length，等价于转换前的「已累计 + 本组 r.count」
      if (idxPerGroup.length + r.count > 40000) return err(tt({ zh: '选择过大（>4万原子），请缩小范围后测量', en: 'Selection too large (>40k atoms) — narrow the scope before measuring' }))
      for (const i of maskToIndices(r.mask)) idxPerGroup.push(i)
      countPerGroup.push(r.count)
    }
    // 每组代表原子：单原子直接用；多原子取质心最近原子（距离模式取两组间最近原子对）
    const centroidNearest = (from: number, to: number): number => {
      const idxs = idxPerGroup.slice(from, to)
      if (idxs.length === 1) return idxs[0]
      let cx = 0, cy = 0, cz = 0
      for (const i of idxs) { cx += P[i * 3]; cy += P[i * 3 + 1]; cz += P[i * 3 + 2] }
      cx /= idxs.length; cy /= idxs.length; cz /= idxs.length
      let best = Infinity, bi = idxs[0]
      for (const i of idxs) {
        const d = (cx - P[i * 3]) ** 2 + (cy - P[i * 3 + 1]) ** 2 + (cz - P[i * 3 + 2]) ** 2
        if (d < best) { best = d; bi = i }
      }
      return bi
    }
    const groupStarts: number[] = []
    { let acc = 0; for (const c of countPerGroup) { groupStarts.push(acc); acc += c } }
    let selIdx: number[]
    let value: number
    const atomDesc = (i: number) => {
      const ch2 = (dataMeas.atoms.chainIds[i] ?? '?').trim() || '?'
      return `${ch2}/${dataMeas.atoms.resNames[i]}${dataMeas.atoms.resSeqs[i]}/${dataMeas.atoms.names[i]}`
    }
    if (mode === 'distance') {
      const idxA = idxPerGroup.slice(0, countPerGroup[0])
      const idxB = idxPerGroup.slice(groupStarts[1])
      if (idxA.length * idxB.length > 30_000_000) return err(tt({ zh: '两个选择过大（>3000万原子对），请缩小范围', en: 'The two selections are too large (>30M atom pairs) — narrow the scope' }))
      let best = Infinity, bi = idxA[0], bj = idxB[0]
      for (const i of idxA) {
        const ax = P[i * 3], ay = P[i * 3 + 1], az = P[i * 3 + 2]
        for (const j of idxB) {
          const d = (ax - P[j * 3]) ** 2 + (ay - P[j * 3 + 1]) ** 2 + (az - P[j * 3 + 2]) ** 2
          if (d < best) { best = d; bi = i; bj = j }
        }
      }
      value = Math.sqrt(best)
      selIdx = [bi, bj]
      ok(tt({ zh: `距离 ${value.toFixed(2)} Å：${atomDesc(bi)} — ${atomDesc(bj)}${countPerGroup.some(c => c > 1) ? '（多原子选择取最近原子对）' : ''}`, en: `Distance ${value.toFixed(2)} Å: ${atomDesc(bi)} — ${atomDesc(bj)}${countPerGroup.some(c => c > 1) ? ' (nearest atom pair for multi-atom selections)' : ''}` }))
    } else {
      // 角度/二面角：每组取质心最近原子
      selIdx = groupStarts.map((st, gi) => centroidNearest(st, st + countPerGroup[gi]))
      const pos = selIdx.map(i => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]])
      if (mode === 'angle') {
        const [a, b, c] = pos
        const v1 = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
        const v2 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]]
        const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]
        const n1 = Math.hypot(...v1), n2 = Math.hypot(...v2)
        value = Math.acos(Math.max(-1, Math.min(1, dot / (n1 * n2)))) * 180 / Math.PI
        ok(tt({ zh: `键角 ${value.toFixed(1)}°：${atomDesc(selIdx[0])} — ${atomDesc(selIdx[1])} — ${atomDesc(selIdx[2])}${countPerGroup.some(c => c > 1) ? '（多原子选择取质心最近原子）' : ''}`, en: `Bond angle ${value.toFixed(1)}°: ${atomDesc(selIdx[0])} — ${atomDesc(selIdx[1])} — ${atomDesc(selIdx[2])}${countPerGroup.some(c => c > 1) ? ' (centroid-nearest atom for multi-atom selections)' : ''}` }))
      } else {
        const b1 = [pos[1][0] - pos[0][0], pos[1][1] - pos[0][1], pos[1][2] - pos[0][2]]
        const b2 = [pos[2][0] - pos[1][0], pos[2][1] - pos[1][1], pos[2][2] - pos[1][2]]
        const b3 = [pos[3][0] - pos[2][0], pos[3][1] - pos[2][1], pos[3][2] - pos[2][2]]
        const n1 = [b1[1] * b2[2] - b1[2] * b2[1], b1[2] * b2[0] - b1[0] * b2[2], b1[0] * b2[1] - b1[1] * b2[0]]
        const n2 = [b2[1] * b3[2] - b2[2] * b3[1], b2[2] * b3[0] - b2[0] * b3[2], b2[0] * b3[1] - b2[1] * b3[0]]
        const m = [b2[1] * n1[2] - b2[2] * n1[1], b2[2] * n1[0] - b2[0] * n1[2], b2[0] * n1[1] - b2[1] * n1[0]]
        const x = n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2]
        const y = m[0] * n2[0] + m[1] * n2[1] + m[2] * n2[2]
        value = Math.atan2(y, x) * 180 / Math.PI
        ok(tt({ zh: `二面角 ${value.toFixed(1)}°：${selIdx.map(atomDesc).join(' — ')}${countPerGroup.some(c => c > 1) ? '（多原子选择取质心最近原子）' : ''}`, en: `Dihedral ${value.toFixed(1)}°: ${selIdx.map(atomDesc).join(' — ')}${countPerGroup.some(c => c > 1) ? ' (centroid-nearest atom for multi-atom selections)' : ''}` }))
      }
    }
    useMolStore.setState(st => ({
      measurements: [...st.measurements, {
        id: Math.random().toString(36).slice(2, 10),
        structureId: st.activeId!,
        type: mode,
        atoms: selIdx,
        value,
      }],
      visualRev: st.visualRev + 1,
    }))
    return ok(tt({ zh: '已添加 3D 测量标注（测量面板可查看/删除全部测量）', en: '3D measurement annotation added (view/delete all measurements in the measurement panel)' }))
  }

  err(tt({ zh: `未知命令 "${parts[0]}"。输入 help 查看可用命令。`, en: `Unknown command "${parts[0]}". Type help to list available commands.` }))
}

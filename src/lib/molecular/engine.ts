// MolEngine：Three.js 渲染引擎（场景/相机/拾取/高亮/测量/标签/裁剪/截图/GTAO 遮蔽）
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { EdgeShader, srgbComponents } from './edge-shader'
import { usePerfStore } from './perf-store'
import { evaluateGpuMemoryPressure, evaluateInteractiveLod, LOD_RESTORE_DELAY_MS, marchingCubesLod, type GpuTelemetry, type InteractiveLodDecision } from './perf-lod'
import { createSphereImpostorMesh, pickSphereImpostorRay, shouldUseSphereImpostor, useImpostorStore } from './impostor-shader'
import { cancelPendingMcJobs, runProgressiveMarchingCubes, runProgressiveMarchingCubesBatch, type AsyncMcResult } from './mc-worker'
import { useMapStore } from './map-store'
import { useViewportStore } from './viewport-store'
import { AnaglyphEffect } from 'three/examples/jsm/effects/AnaglyphEffect.js'
import { mateTransforms, orthoMatrix, symOpsFor, type CrystalCell } from './symmetry'
import { computeAtomColors, invalidatePocketField } from './colors'
import { elementInfo } from './chemistry'
import {
  buildCartoon, buildLines, buildSpheres, buildSticks, buildSurface,
  type Pickable, type RepBuild,
} from './representations'
import { SpatialGrid, type StructureData } from './parser'
import { evaluateSelection } from './selection'
import { detectHBonds, type HBond } from './hbonds'
import { contactColor } from './contacts'
import { useContactStore } from './contacts-store'
import { usePoreStore } from './pore-store'
import { poreZoneColor, poreAxis, membraneWaist, membraneBeltCenter } from './pore'
import { useMembraneFitStore } from './membrane-fit'
import { computeOrthoScaleBar, drawScaleBarOnCanvas } from './scale-bar'
import { sampleLocResAtWorld, locResToLinearRgb, type LocResMapData, type LocResPalette } from './locres'
import { superposeStructures, applyRigidTransform, recomputeBbox, type SuperposeResult } from './superpose'
import {
  computeSasa, computeBuriedSasa, computeBuriedSasaArrays, sasaStats, compileRadii,
  type SasaComputeOptions, type SasaStats, type BuriedSasaResult,
} from './sasa'
import { useSasaStore } from './sasa-store'
import { useHBondStore, type HBondPairSummary } from './hbond-store'
import { useEnsembleStore } from './ensemble-store'
import { makeTextSprite, disposeSprite } from './textsprite'
import { useMolStore, buildNamedMasks, dataRegistry } from './store'
import { tt } from '@/i18n'
import { patchCapMaterial, syncCapSettings, capState, applyCapSides, capUniforms } from './cap-material'
import { SlotLane } from './heavy-queue'
import {
  populateMutantOverlay, populateWaterMetalOverlay, populateDockingPoseOverlay,
  populateGlycanOverlay, populateQScoreOverlay,
  type MutantOverlayItem, type WaterMetalOverlayData, type DockingPoseOverlayData,
  type GlycanOverlayData, type QScoreOverlayData,
} from './overlays'
import type { AtomLabel, Measurement, RepConfig, Settings, StructureEntry } from './types'

/** 视口右上角 3D 坐标轴指示器布局常量（CSS 像素）——引擎叠加渲染与 UI 点击覆盖层共用 */
export const AXIS_GIZMO = { size: 84, margin: 12 } as const

export interface AtomPick {
  structureId: string
  atomIdx: number
  residueIdx: number
  x: number
  y: number
  button: number
  shiftKey: boolean
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  doubleClick: boolean
}

export interface HoverInfo {
  structureId: string
  atomIdx: number
  residueIdx: number
  x: number
  y: number
}

export interface EngineCallbacks {
  onHover?: (info: HoverInfo | null) => void
  onPick?: (pick: AtomPick | null, empty: boolean) => void
  onContext?: (pick: AtomPick | null, x: number, y: number) => void
  /** PyMOL 橡皮带框选：Ctrl/Cmd+拖拽松手时回调框内原子（项目坐标 + 修饰键） */
  onBoxSelect?: (rect: { x0: number; y0: number; x1: number; y1: number; additive: boolean; subtractive: boolean }) => void
}

interface RepView {
  hash: string
  build: RepBuild
}

interface StructureView {
  group: THREE.Group
  reps: Map<string, RepView>
  repContainer: THREE.Group
  highlight: THREE.Group | null
  /** r111-b 报告节 hover 预览高亮（青色锐利脊线/点阵——与选择高亮橙/金分色）：挂
   * repContainer 直属（不在 reps Map，不参与拾取缓存）；无 rev 派生通道，由
   * AgentPanel 显式 previewHighlight/clearPreviewHighlight 控制（无副作用预览） */
  preview: THREE.Group | null
  selectionRev: number
  labelGroup: THREE.Group
  labelsKey: string
  /** 对称伴侣重建键（r99-f1：buildSeq + reps 可见性 + radius；旧版挂 entry.rev——
 *  滑杆/着色不再 bump rev 后克隆会引用已 dispose 的旧几何，改挂 buildSeq 覆盖
 *  一切 rep 重建来源（rev/colorRev/repsRev/ensemble·superpose 直调）） */
  symKey: string
  /** ensemble 播放期间对称克隆重建节流时间戳 */
  symLastRebuild?: number
  /** r99-f1：本视图 rep 构建序号（buildRep 末尾自增）——对称克隆失效链的权威源。
 *  任何原因（rev/colorRev/repsRev/坐标直调）重建了任一 rep 都会自增，克隆组
 *  共享 rep 几何必须重克隆；比 entry.rev 更精确（纯几何级）且不漏坐标直调路径 */
  buildSeq: number
  /** r99-f1：ensemble 播放中氢键重算节流时间戳（rebuildStructureVisuals 直调路径） */
  hbondLastRefresh?: number
}

/** r99-f1 C：seqFocus 视口可见性的原始输入元组（旧版 11 元素量化签名字符串的数值等价物——
 *  快路径逐字段比较零分配；ortho 时 fov 不参与（与旧签名 'ortho' 常量分支一致）） */
interface VisTuple {
  id: string | null
  px: number; py: number; pz: number
  qx: number; qy: number; qz: number; qw: number
  ortho: boolean
  fov: number
  slab: boolean
  slabT: number
  slabO: number
  ens: boolean
  ensF: number
  rev: number
}

/** 电子密度图层状态（引擎持有；UI 经 map-store 镜像） */
interface MapLayerState {
  name: string
  grid: Float32Array
  dims: [number, number, number]
  fracOrigin: [number, number, number]
  fracStep: [number, number, number]
  cell: CrystalCell
  mean: number; rms: number; min: number; max: number
  /** 等值面级别（σ 单位：绝对值 = mean ± iso·rms） */
  iso: number
  /** 差图负峰独立 σ 级别（正峰=iso；非差图忽略）——对标 PyMOL 双 isolevel 对象 */
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  /** 差图模式（Fo−Fc）：正峰绿 / 负峰红 双等值面（±iso·σ） */
  difference: boolean
  color: string
  /** 差图负峰颜色（仅 difference 时使用） */
  negColor: string
  opacity: number
  visible: boolean
  /** Cryo-EM 双层嵌套等值面：高阈值实心核心（iso）+ 低阈值半透明外包络（outerIso） */
  dualContour: boolean
  outerIso: number
  outerColor: string
  outerOpacity: number
  meshes: THREE.Mesh[]
  wires: THREE.LineSegments[]
  triangles: number
  truncated: boolean
  /** 选区局部裁剪（Zone Carve：仅在目标原子周围 radius Å 内生成等值面/网格） */
  zone: { centers: Float32Array; radius: number; label: string; atomCount: number } | null
  /** ChimeraX 风格按模型/链逐顶点着色（Color Zone） */
  colorZone: {
    centers: Float32Array
    colors: Float32Array
    radius: number
    baseColor: string
    label: string
    atomCount: number
    mode: 'chain' | 'model' | 'custom'
  } | null
  /** Cryo-EM 局部分辨率图（locres.mrc）逐顶点着色 */
  localRes: {
    map: LocResMapData
    minA: number
    maxA: number
    palette: LocResPalette
  } | null
}

const AMBER = 0xfbbf24
const UP_VECTOR = new THREE.Vector3(0, 1, 0)
/** 俯仰限位边界（距极点 12°）：拖拽旋转限制在极角 [12°, 168°]（±78° 仰角） */
const ORBIT_CLAMP_RAD = THREE.MathUtils.degToRad(12)
/** 俯仰限位动态评估复用向量（每帧分配避免） */
const TMP_ORBIT_V = new THREE.Vector3()
/** 屏幕空间轨迹球复用向量与四元数（零每帧 GC 分配） */
const TMP_TB_RIGHT = new THREE.Vector3()
const TMP_TB_UP = new THREE.Vector3()
const TMP_TB_OFF = new THREE.Vector3()
const TMP_TB_Q1 = new THREE.Quaternion()
const TMP_TB_Q2 = new THREE.Quaternion()
/** r93 极点穿越评估复用球坐标（每帧分配避免） */
const TMP_ORBIT_S = new THREE.Spherical()
/** r93 极点穿越判定带宽（距极点 ~0.4°，钉死带）：相机被 update() 钉在极点且动量仍朝极点 →
 * 过极翻转。带宽取窄：极带内（≥1e-6，makeSafe 保证）水平拖拽的原生 basis 旋转
 * ((cosθ,0,−sinθ) 随 θ 满幅转) 本就是正确的唱机自旋——只有「钉死+朝极动量」才需要翻转；
 * 带宽过宽会在远未到极点时提前翻转（θ+π 跳变可见） */
const POLE_CROSS_RAD = THREE.MathUtils.degToRad(0.4)
/** r93 极点穿越单帧最大步长（~7°）：大惯性甩动过极时节流，位置轨迹仍连续 */
const POLE_CROSS_MAX_STEP = THREE.MathUtils.degToRad(7)
/** r93 拖拽起始极点微推（0.4°）：解除极点奇点处水平旋转的视觉死区 */
const POLE_NUDGE_RAD = THREE.MathUtils.degToRad(0.4)
/** r96 刚体过极：翻转前后偏移方向对 + 最小旋转四元数（wrap/微推共用）——up ← R_min·up，
 * 位置与姿态刚体同转：固定 up 的轨道相机过极瞬间屏幕滚转 180°（含右上方位轴 gizmo）自此根除 */
const TMP_POLE_DIR_A = new THREE.Vector3()
const TMP_POLE_DIR_B = new THREE.Vector3()
const TMP_POLE_Q = new THREE.Quaternion()
const TMP_Q_IDENTITY = new THREE.Quaternion()
const TMP_Q_SLERP = new THREE.Quaternion()
const TMP_V_UP = new THREE.Vector3()
// r98：tick 热路径复用向量（rock/slab 每帧分配 GC 压力）
const TMP_ROCK_OFF = new THREE.Vector3()
const TMP_SLAB_DIR = new THREE.Vector3()
/** 视角过渡手感 → 默认飞行时长（ms）；camTransition 设置驱动（ScenePanel 可调） */
const CAM_TRANSITION_MS: Record<'quick' | 'normal' | 'cinematic', number> = {
  quick: 350,
  normal: 650,
  cinematic: 1200,
}
/** superpose 空结果常量（失败时展开用） */
const NULL_RESULT: SuperposeResult = {
  ok: false, error: '', mobileChain: '?', refChain: '?', matched: 0,
  rmsd: NaN, quat: [1, 0, 0, 0], translation: [0, 0, 0], pairs: [],
}
/** 超过该原子数时氢键检测走 Web Worker（小结构同步更快） */
const HBOND_WORKER_MIN_ATOMS = 2000
/** 超过该原子数时 SASA 计算走 Web Worker；ΔSASA 三路计算阈值更低 */
const SASA_WORKER_MIN_ATOMS = 2200
const BSA_WORKER_MIN_ATOMS = 900
/** 深色背景下的氢键青色 / 浅色背景下的深青色（对比度自适应） */
const HBOND_COLOR_DARK = 0x4fd1c5
const HBOND_COLOR_LIGHT = 0x0d9488

/** 背景亮度判断（相对亮度 > 0.5 视为浅色） */
function isLightBackground(css: string): boolean {
  const c = new THREE.Color(css)
  return c.r * 0.299 + c.g * 0.587 + c.b * 0.114 > 0.5
}

/** 原子 → 链组索引查找表缓存（isolate/chains hide 链隔离的引擎侧过滤用）。
 *  链组 = data.chains 的连续区间（同链 ID 可拆多组：蛋白链 A + 配体链 A + 水链 A） */
const atomChainGroupCache = new WeakMap<StructureData, Uint16Array>()
function atomChainGroups(data: StructureData): Uint16Array {
  let cg = atomChainGroupCache.get(data)
  if (!cg) {
    cg = new Uint16Array(data.atoms.count)
    data.chains.forEach((c, ci) => {
      for (let i = c.start; i < c.end; i++) cg![i] = ci
    })
    atomChainGroupCache.set(data, cg)
  }
  return cg
}

/**
 * 克隆 rep 组（几何/材质共享）：THREE 的 Object3D.copy 会 JSON 深拷贝 userData，
 * 而 enginePick 存在循环引用（pick.object → mesh）会抛异常——克隆前暂存清空、克隆后恢复。
 */
function cloneGroupShallowUserData(src: THREE.Object3D): THREE.Object3D {
  const stash: { obj: THREE.Object3D; data: Record<string, unknown> }[] = []
  src.traverse(o => {
    if (o.userData && Object.keys(o.userData).length > 0) {
      stash.push({ obj: o, data: o.userData })
      o.userData = {}
    }
  })
  let clone: THREE.Object3D
  try {
    clone = src.clone(true)
  } finally {
    for (const { obj, data } of stash) obj.userData = data
  }
  return clone
}

/** 对称 3x3 特征分解（Jacobi 旋转迭代）；返回按特征值降序 { vals, vecs（vecs[j] 为第 j 个特征向量分量数组） } */
function eigenSymmetric3(a: number[]): { vals: number[]; vecs: number[][] } {
  const m = [...a]
  const vecs: number[][] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 24; sweep++) {
    // 最大非对角元
    let p = 0, q = 1, max = Math.abs(m[1])
    if (Math.abs(m[2]) > max) { p = 0; q = 2; max = Math.abs(m[2]) }
    if (Math.abs(m[5]) > max) { p = 1; q = 2; max = Math.abs(m[5]) }
    if (max < 1e-12) break
    const app = m[p * 3 + p], aqq = m[q * 3 + q], apq = m[p * 3 + q]
    const theta = (aqq - app) / (2 * apq)
    const sign = theta >= 0 ? 1 : -1
    const t = sign / (Math.abs(theta) + Math.sqrt(theta * theta + 1))
    const c = 1 / Math.sqrt(t * t + 1)
    const s = t * c
    // 行/列旋转（A' = JᵀAJ）
    for (let k = 0; k < 3; k++) {
      const mkp = m[k * 3 + p], mkq = m[k * 3 + q]
      m[k * 3 + p] = c * mkp - s * mkq
      m[k * 3 + q] = s * mkp + c * mkq
    }
    for (let k = 0; k < 3; k++) {
      const mpk = m[p * 3 + k], mqk = m[q * 3 + k]
      m[p * 3 + k] = c * mpk - s * mqk
      m[q * 3 + k] = s * mpk + c * mqk
    }
    // 累积特征向量（V = V·J，列更新）
    const vp = [...vecs[p]], vq = [...vecs[q]]
    for (let k = 0; k < 3; k++) {
      vecs[p][k] = c * vp[k] - s * vq[k]
      vecs[q][k] = s * vp[k] + c * vq[k]
    }
  }
  const vals = [m[0], m[4], m[8]]
  const order = [0, 1, 2].sort((i, j) => vals[j] - vals[i])
  return {
    vals: order.map(i => vals[i]),
    vecs: order.map(i => vecs[i].map(v => +v.toFixed(12))),
  }
}

export class MolEngine {
  container: HTMLElement
  canvas: HTMLCanvasElement
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  orthoCamera: THREE.OrthographicCamera
  activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera
  controls: OrbitControls
  raycaster = new THREE.Raycaster()
  private mouse = new THREE.Vector2(-10, -10)
  private mouseClient = { x: 0, y: 0 }
  private views = new Map<string, StructureView>()
  /** v6.2-B：单 Context 3D 卷帘分屏对比状态（左侧 Base A，右侧 Head B） */
  private swipeCompare: { baseId: string; headId: string; split: number } | null = null
  private measureGroup = new THREE.Group()
  private pickMarkerGroup = new THREE.Group()
  private clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, 0, 1), 1e9), new THREE.Plane(new THREE.Vector3(0, 0, -1), 1e9)]
  private settings: Settings | null = null
  private raf = 0
  private disposed = false
  private lastHoverTime = 0
  /** r95：拖拽交互窗口标记（OrbitControls 旋转/平移/推拉期间）——期间抑制 hover 拾取：
   *  表面 rep 全网格 Raycast（1FX8 表面 40 万三角，无 BVH 暴力求交）单次毫秒级，
   *  拖拽路径每 40ms 一次 = 周期性主线程停顿 =「有膜的结构转起来卡一下」根因（E2E 实测
   *  单次水平拖拽 pickAt 触发 16 次）。PyMOL/ChimeraX 同行为：拖拽中无 hover。 */
  private pointerDragging = false
  /** hover 提示在屏标记（状态转换才派发 null——拖拽开始清一次，不逐 move 重复清） */
  private hoverShown = false
  private downPos = { x: 0, y: 0, t: 0, button: -1 }
  /** 橡皮带框选进行中（Ctrl/Cmd+拖拽） */
  private boxSelecting: { x0: number; y0: number; x1: number; y1: number; additive: boolean; subtractive: boolean; active: boolean } | null = null
  /** 橡皮带覆盖 div（px 坐标跟随拖拽；primary 色半透明框） */
  private rubberBandEl: HTMLDivElement | null = null
  private lastLabelsKey = ''
  private lastMeasureKey = ''
  private hbondGroup = new THREE.Group()
  private hbondCache = new Map<string, { key: string; hbonds: HBond[] }>()
  private lastHbondKey = ''
  // 晶胞盒线框（show cell：CRYST1 单胞平行六面体，a 红 b 绿 c 蓝——PyMOL cell 惯例）
  private cellGroup = new THREE.Group()
  private cellKey = ''
  // 接触界面连线（分析面板触发计算，引擎仅负责渲染）
  private contactGroup = new THREE.Group()
  // 孔道剖面环带（pore 命令：HOLE 式红/绿/蓝半径环 + 轴虚线 + 收缩环标记；分析计算在 pore.ts，引擎只渲染）
  private poreGroup = new THREE.Group()
  // V4-B：原位点突变 3D 侧链叠加层与空间碰撞虚线（mutate 命令）
  private mutantGroup = new THREE.Group()
  private waterMetalGroup = new THREE.Group()
  private dockingGroup = new THREE.Group()
  private glycanGroup = new THREE.Group()
  private qscoreGroup = new THREE.Group()
  // 全模型空间碰撞（Clashscore）3D 标示层：碰撞虚线 + MolProbity 风格重叠环
  private clashGroup = new THREE.Group()
  // 全蛋白稳定化相互作用网络 3D 叠加层：二硫键（金黄实棒）/ 盐桥（紫虚线）/ π-π 堆积（青虚线+环心球）
  private interactionNetGroup = new THREE.Group()
  private currentMutantOverlays: Array<{
    mutationLabel: string
    chain: string
    resSeq: number
    mutResName: string
    caPos: [number, number, number]
    atoms: Array<{ name: string; el: string; pos: [number, number, number] }>
    bonds: Array<[[number, number, number], [number, number, number]]>
    clashes: Array<{ a: [number, number, number]; b: [number, number, number]; severe: boolean; distance: number }>
  }> = []
  // 脂双层板（membrane 命令：橙头基双板 + 灰疏水核心；沿活动结构主轴定向，sync 键控重建）
  private membraneGroup = new THREE.Group()
  /** r95：膜板世界 AABB（供全景取景并入 fitView/orient——膜在屏时默认机位置于膜盒域外，
 *  旋转中近平面不再切入薄板产生「膜变形」切片；膜关/无活动结构时置 null） */
  private membraneBox: THREE.Box3 | null = null
  private membraneKey = ''
  // 氢键检测 Web Worker（大结构异步计算）
  private hbondWorker: Worker | null = null
  private hbondWorkerFailed = false
  // 重计算并发闸：氢键/SASA worker 投递前排队（全局最多 2 个重任务并发）
  private hbondSlots = new SlotLane()
  private sasaSlots = new SlotLane()
  private hbondReqId = 0
  /** structureId → 检测中的 detKey（去重与过期丢弃） */
  private hbondPending = new Map<string, string>()
  // r101：每结构最近一次投递的 reqId——坐标突变后 detKey（仅含两设置）不变，
  // 但在飞旧请求的坐标快照已过期：结果回传时按 reqId 判过期丢弃（hbondPending 的
  // key 判等在同设置下无法区分新旧坐标快照——resetTransform/superpose/ensemble
  // 落帧的窄窗口竞态根治）
  private hbondLastReq = new Map<string, number>()
  /** 最近一次 updateHBonds 的 state（异步结果到达时重渲用） */
  private lastHbondState: Parameters<MolEngine['sync']>[0] | null = null
  // SASA / ΔSASA 计算 Web Worker（大结构异步）
  private sasaWorker: Worker | null = null
  private sasaWorkerFailed = false
  private sasaReqId = 0
  /** structureId → 计算中的 key（去重与过期丢弃） */
  private sasaPending = new Map<string, string>()
  // r98-f1：pending 键并入类型前缀——同结构的 full/buried/xburied 三路在飞请求
  // 互不顶替（旧版仅以 structureId 为键：full 在飞时发起 buried 会覆盖键，
  // full 结果到达即被静默丢弃，SASA 面板 computing 永不复位——面板永久转圈的根因）
  private sasaPendingKey(structureId: string, key: string): string {
    const bar = key.indexOf('|')
    return `${structureId}|${bar > 0 ? key.slice(0, bar) : key}`
  }
  // r98-f1：xbsa 飞行元信息改随请求键携带（旧版单槽：第二个跨结构请求覆盖后，
  // 首个 delta 到达按错误的结构对拆分——subarray 错位、数值静默错乱）。
  /** 跨结构 ΔSASA 飞行中元信息（worker 结果回传时掩码不可得，用快照补齐 atoms 计数与标签） */
  private xbsaMeta = new Map<string, { idA: string; idB: string; labelA: string; labelB: string; heavyA: number; heavyB: number }>()
  /** 挂起的 color sasa 烘焙请求（worker 完成后自动 applyColor） */
  private pendingSasaBake: string | null = null

  /** 挂起 color sasa 烘焙：SASA worker 完成后自动按暴露度着色（store.applyColor 调用） */
  queueSasaBake(structureId: string) {
    this.pendingSasaBake = structureId
  }
  private lastPicksKey = ''
  /** ensemble 播放内部状态（插值帧号与时间戳） */
  private ensemblePlay: { frame: number; lastT: number } | null = null
  /** ensemble/morph 帧写入过坐标但派生缓存（grid/bbox/SASA/口袋场）尚未失效的结构（null = 干净）。
 *  持有 data 引用而非 id：结构被关闭后（撤销关闭闭包持有同一 data）仍能在引擎 sync 移除分支完成失效 */
  private ensembleDirty: { id: string; data: StructureData } | null = null
  /** rock 摇摆：基准偏移与相位 */
  private rockBase: THREE.Vector3 | null = null
  private rockT = 0
  /** 视角书签平滑过渡（p=相机位置插值；g=controls.target 插值；fov 线性；
   *  up 全程球面插值——结尾零跳变、极点过渡无退化帧） */
  private camAnim: {
    t0: number; dur: number
    p0: THREE.Vector3; p1: THREE.Vector3
    g0: THREE.Vector3; g1: THREE.Vector3
    fov0: number; fov1: number
    up0: THREE.Vector3; up1: THREE.Vector3
    /** up0→up1 旋转（up 无变化时为 null，跳过插值工作） */
    upQ: THREE.Quaternion | null
  } | null = null
  /** 相机巡航路径（movie 平滑模式）：关键帧 Catmull-Rom 位置/目标插值 + up 逐段球面插值，
   *  关键帧处速度连续（无逐帧驻留顿挫，录像丝滑）；全局 easeInOutCubic 柔和起停 */
  private camPath: {
    t0: number
    /** 段累计时长边界（ms；cum.length = 段数） */
    cum: number[]
    keys: { p: THREE.Vector3; g: THREE.Vector3; up: THREE.Vector3; fov: number }[]
    /** 每段 up 旋转（keys[i]→keys[i+1]；近平行为 null） */
    upQ: (THREE.Quaternion | null)[]
    total: number
  } | null = null
  /** 用户中断相机动画计数（pointerdown/wheel 时递增；movie 序列播放器用它检测接管） */
  private camAnimCancelCount = 0
  private lastTickT = 0
  private ro: ResizeObserver
  private pickablesCache: { obj: THREE.Object3D; pick: Pickable; structureId: string }[] | null = null
  private hasContent = false
  // 灯光引用（applySettings 调节强度）
  private keyLight!: THREE.DirectionalLight
  private fillLight!: THREE.DirectionalLight
  private ambientLight!: THREE.AmbientLight
  // 红蓝立体（AnaglyphEffect 懒建；关闭即释放）
  private stereoEffect: AnaglyphEffect | null = null
  // 电子密度图层（单个；isomesh + isosurface）
  private mapGroup = new THREE.Group()
  private mapLayer: MapLayerState | null = null
  private mapRebuildSeq = 0
  // 对称伴侣克隆组（structureId → 克隆容器；几何/材质与原 rep 共享）
  private symmetryGroups = new Map<string, THREE.Group>()
  // GTAO / 轮廓线后处理管线（ssao 或 outline 开启时懒建；gtaoFailed/edgeFailed 构建失败后永久回退）
  private composer: EffectComposer | null = null
  private gtaoPass: GTAOPass | null = null
  private composerCamera: THREE.Camera | null = null
  private gtaoFailed = false
  private edgePass: ShaderPass | null = null
  private edgeFailed = false
  // 缓存视口与后处理尺寸（避免每帧强制读取 layout 与重建 FBO / DepthTexture）
  private viewW = 1
  private viewH = 1
  private lastComposerW = 0
  private lastComposerH = 0
  private lastComposerPr = 0
  private lastSsaoRadius = -1
  // 屏幕空间四元数轨迹球旋转状态（PyMOL/ChimeraX 语义，零极点衰减）
  private trackballActive = false
  private trackballPointerId: number | null = null
  private trackballLastX = 0
  private trackballLastY = 0
  private trackballVelX = 0
  private trackballVelY = 0
  // 帧性能统计（500ms 窗口上报 perf-store；autoReset 关闭后帧首手动清零）
  private perfFrames = 0
  private perfLastT = 0
  private perfStatInit = false
  /** 最近一个统计窗口的帧率（perf status 显示用，与指示器无关） */
  private lastWindowFps = 0
  // 自动性能模式（watchdog）：低帧率连续窗口计数 → 降级；高帧率连续窗口 → 恢复
  private perfLowStreak = 0
  private perfHighStreak = 0
  /** 降级前用户设置基线（恢复时还原；手动接手则直接退出自动模式） */
  private perfBaseline: { ssao: boolean; outline: boolean } | null = null
  /** 降级时的像素比乘数（恢复时回 1；applySettings 统一乘入 quality 上限） */
  private perfPrFactor = 1
  /** v6.3-A：大复合物/双通道卷帘交互期动态 LOD（拖拽/滚轮临时旁路后处理并限幅像素比，松手 150ms 无损恢复） */
  private interactiveLodEnabled = true
  private interactiveLodActive = false
  private interactiveLodDecision: InteractiveLodDecision = { active: false, suppressPostFx: false, pixelRatioCap: 2, reason: 'none' }
  private lodRestoreTimer: ReturnType<typeof setTimeout> | null = null
  // 动画录制（WebM）
  private recorder: MediaRecorder | null = null
  // r98-f1：录制流引用（onstop 停轨道用——防反复录制累积存活的画布捕获轨道）
  private recorderStream: MediaStream | null = null
  private recordChunks: Blob[] = []
  private recordStartT = 0
  private recordResolve: ((blob: Blob | null) => void) | null = null
  // 视口右上角 3D 坐标轴指示器（朝向罗盘；懒建）
  private gizmoScene: THREE.Scene | null = null
  private gizmoCamera: THREE.OrthographicCamera | null = null
  private gizmoDiscTex: THREE.CanvasTexture | null = null
  /** 罗盘逐轴部件（hover 发光反馈用）：正方向箭头+字母 / 负方向暗点 */
  private gizmoAxisParts: {
    dir: THREE.Vector3
    shaft: THREE.Mesh
    head: THREE.Mesh
    label: THREE.Sprite
    neg: THREE.Mesh
    mat: THREE.MeshBasicMaterial
    negMat: THREE.MeshBasicMaterial
    baseColor: THREE.Color
    labelScale: number
    /** 正方向箭头发光值（0..1） */
    glowPos: number
    /** 负方向暗点发光值（0..1） */
    glowNeg: number
  }[] = []
  /** 当前 hover 的轴（带符号单位向量；null = 无）；由 UI 覆盖层写入 */
  private gizmoHover: THREE.Vector3 | null = null
  // 序列条视口聚焦：残基代表原子缓存（structureId → 每残基一个原子索引）
  private repAtomCache = new Map<string, Int32Array>()
  /** r99-f1 C：上次实际重算时的原始输入元组（数值快路径比对用；NaN 初始化保证首帧必走全量路径）。
 *  签名字符串只在重算时构造（旧版每帧先构造 11 元素串再判节流——窗口内白做 8×toFixed + join） */
  private visTup: VisTuple = { id: null, px: NaN, py: NaN, pz: NaN, qx: NaN, qy: NaN, qz: NaN, qw: NaN, ortho: false, fov: NaN, slab: false, slabT: 0, slabO: 0, ens: false, ensF: -1, rev: -1 }
  /** 上次可见性计算时间（节流 150ms；仅在实际重算时更新——「签名仍脏」的补算语义源） */
  private lastVisT = 0

  constructor(container: HTMLElement, private callbacks: EngineCallbacks = {}) {
    this.container = container
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.05
    this.renderer.localClippingEnabled = true
    this.canvas = this.renderer.domElement
    this.canvas.style.width = '100%'
    this.canvas.style.height = '100%'
    this.canvas.style.display = 'block'
    this.canvas.style.outline = 'none'
    this.canvas.tabIndex = 0
    container.appendChild(this.canvas)

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color('#ffffff')
    this.scene.add(this.measureGroup)
    this.cellGroup.userData.isOverlay = true
    this.scene.add(this.cellGroup)
    this.scene.add(this.pickMarkerGroup)
    this.scene.add(this.hbondGroup)
    this.scene.add(this.contactGroup)
    this.scene.add(this.poreGroup)
    this.scene.add(this.mutantGroup)
    this.scene.add(this.waterMetalGroup)
    this.scene.add(this.dockingGroup)
    this.scene.add(this.glycanGroup)
    this.scene.add(this.qscoreGroup)
    this.scene.add(this.clashGroup)
    this.scene.add(this.interactionNetGroup)
    this.scene.add(this.membraneGroup)
    this.scene.add(this.mapGroup)

    // 环境光照（亮度配平：RoomEnvironment 贡献≈0.45×，叠加主光后总照度≈1.3 —— 过高会经 ACES 把饱和色
    // 冲成灰白「褪色」（用户反馈彩虹上色不显色的根因）；分数 DPR 下另见 syncComposerTargets）
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const env = pmrem.fromScene(new RoomEnvironment(), 0.06)
    this.scene.environment = env.texture
    this.scene.environmentIntensity = 0.45
    pmrem.dispose()

    const key = new THREE.DirectionalLight(0xffffff, 1.1)
    key.position.set(4, 8, 5)
    this.scene.add(key)
    const fill = new THREE.DirectionalLight(0xffffff, 0.35)
    fill.position.set(-5, -3, -4)
    this.scene.add(fill)
    const ambient = new THREE.AmbientLight(0xffffff, 0.08)
    this.scene.add(ambient)
    this.keyLight = key
    this.fillLight = fill
    this.ambientLight = ambient

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 8000)
    this.camera.position.set(40, 30, 60)
    this.orthoCamera = new THREE.OrthographicCamera(-50, 50, 40, -40, -2000, 8000)
    this.activeCamera = this.camera

    this.controls = new OrbitControls(this.camera, this.canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.11
    // 默认自由模式由屏幕空间四元数轨迹球接管左键旋转（无极点衰减），限位模式在 applySettings 中恢复
    this.controls.enableRotate = false
    this.controls.rotateSpeed = 1.0
    this.controls.zoomSpeed = 1.15
    this.controls.minDistance = 2
    this.controls.maxDistance = 4000
    this.controls.screenSpacePanning = true
    // 对标 PyMOL / ChimeraX：中键与右键拖动均可沿屏幕平面平移结构
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.PAN,
    }

    // r96 刚体过极：过极翻转现在连 up 一起按同一最小旋转 R_min 滚转（见 wrapPoleGuard）——
    // 视图过极不再滚转 180°、屏幕拖拽方向恒自洽，r93 的输入奇偶补丁
    // （_rotateUp/_rotateLeft 实例方法包装乘奇偶系数）整体退役移除。

    // 裁剪平面常开（slab 关闭时设置为无穷远 → 不裁剪）
    this.setClippingInfinite()

    // 调试钩子（QA / 诊断用：window.__molEngine 检查引擎内部状态）
    if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__molEngine = this

    // 事件
    this.canvas.addEventListener('mousedown', this.onMouseDown)
    this.canvas.addEventListener('pointermove', this.onPointerMove)
    this.canvas.addEventListener('pointerdown', this.onPointerDown)
    this.canvas.addEventListener('pointerup', this.onPointerUp)
    this.canvas.addEventListener('pointercancel', this.onPointerCancelDrag)
    this.canvas.addEventListener('wheel', this.onCancelCamAnim, { passive: true })
    this.canvas.addEventListener('contextmenu', this.onContextMenu)
    this.canvas.addEventListener('dblclick', this.onDoubleClick)
    this.canvas.addEventListener('pointerleave', this.onPointerLeave)
    this.canvas.addEventListener('webglcontextlost', this.onContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored)

    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(container)
    this.resize()

    this.tick()
    // 调试钩子（可在浏览器控制台检查引擎状态）
    ;(window as unknown as { __molEngine?: MolEngine }).__molEngine = this
  }

  private onContextLost = (e: Event) => {
    e.preventDefault()
    cancelAnimationFrame(this.raf)
    this.raf = 0
    useMolStore.getState().appendLog('err', tt({
      zh: 'WebGL 渲染上下文丢失（GPU 重置或显存不足），正在等待浏览器恢复…',
      en: 'WebGL context lost (GPU reset or memory pressure) — waiting for browser recovery…',
    }))
  }

  private onContextRestored = () => {
    if (this.disposed) return
    this.resize()
    this.sync(useMolStore.getState())
    if (!this.raf) this.tick()
    useMolStore.getState().appendLog('out', tt({
      zh: 'WebGL 渲染上下文已恢复',
      en: 'WebGL context restored',
    }))
  }

  private resize() {
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    this.viewW = w
    this.viewH = h
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this.updateOrthoFrustum()
    if (this.composer) {
      this.syncComposerTargets(w, h, this.renderer.getPixelRatio())
    }
    this.stereoEffect?.setSize(w, h)
    this.pickablesCache = null
  }

  /** 正交 frustum 尺寸更新（纯几何职责）：半高按正交相机自身到 target 的距离换算
   *  （正交激活后 OrbitControls 直接驱动 orthoCamera，透视相机位姿已陈旧）。
   *  r63-fix-c #2：不触碰 zoom 与位姿——resize/设置变更不再重置用户滚轮缩放，
   *  也不再把陈旧的透视机位覆盖到正交相机上；位姿同步只在激活瞬间做（applySettings）。 */
  private updateOrthoFrustum() {
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    const dist = Math.max(this.orthoCamera.position.distanceTo(this.controls.target), 1)
    const halfH = dist * Math.tan((this.camera.fov * Math.PI) / 360)
    const halfW = (halfH * w) / h
    this.orthoCamera.top = halfH
    this.orthoCamera.bottom = -halfH
    this.orthoCamera.left = -halfW
    this.orthoCamera.right = halfW
    this.orthoCamera.updateProjectionMatrix()
  }

  /** 正交相机逐帧跟随透视相机位姿（camAnim/camPath 飞行期间透视相机是被动画驱动的权威，
   *  正交相机必须镜像其位姿否则飞行视口不动）；zoom 归 1 = 视角书签/适配的取景重置语义 */
  private syncOrthoPose() {
    this.orthoCamera.position.copy(this.camera.position)
    this.orthoCamera.quaternion.copy(this.camera.quaternion)
    this.orthoCamera.zoom = 1
    this.updateOrthoFrustum()
  }

  private tick = () => {
    if (this.disposed) return
    this.raf = requestAnimationFrame(this.tick)
    const now = performance.now()
    const dt = this.lastTickT ? Math.min((now - this.lastTickT) / 1000, 0.1) : 0.016
    this.lastTickT = now
    // 帧统计：autoReset 关闭 → composer 多次内部 render 调用累计不丢失，帧首手动清零
    if (!this.perfStatInit) {
      this.renderer.info.autoReset = false
      this.perfStatInit = true
      this.perfLastT = now
    }
    this.renderer.info.reset()
    this.updateEnsemble()
    // 屏幕空间四元数轨迹球（自由模式下替代 OrbitControls 球坐标旋转）：
    // 任意视角/带膜俯视下，水平拖拽恒绕当前屏幕竖轴旋转、竖直拖拽恒绕屏幕横轴旋转，
    // 彻底消除球坐标 sin(φ) 水平衰减与极点死区，并按帧无关指数阻尼平滑收尾
    if (!this.camAnim && !this.camPath && (Math.abs(this.trackballVelX) > 1e-6 || Math.abs(this.trackballVelY) > 1e-6)) {
      const k = 1 - Math.exp(-dt * 20)
      const yaw = this.trackballVelX * k
      const pitch = this.trackballVelY * k
      this.trackballVelX -= yaw
      this.trackballVelY -= pitch
      if (!this.trackballActive && Math.abs(this.trackballVelX) < 1e-5) this.trackballVelX = 0
      if (!this.trackballActive && Math.abs(this.trackballVelY) < 1e-5) this.trackballVelY = 0
      const cam = this.activeCamera
      cam.updateMatrixWorld()
      TMP_TB_RIGHT.setFromMatrixColumn(cam.matrixWorld, 0).normalize()
      TMP_TB_UP.setFromMatrixColumn(cam.matrixWorld, 1).normalize()
      TMP_TB_Q1.setFromAxisAngle(TMP_TB_UP, yaw)
      TMP_TB_Q2.setFromAxisAngle(TMP_TB_RIGHT, pitch)
      TMP_TB_Q1.multiply(TMP_TB_Q2)
      TMP_TB_OFF.subVectors(cam.position, this.controls.target).applyQuaternion(TMP_TB_Q1)
      cam.position.copy(this.controls.target).add(TMP_TB_OFF)
      cam.up.applyQuaternion(TMP_TB_Q1).normalize()
      cam.lookAt(this.controls.target)
      cam.updateMatrixWorld()
      this.syncCameraPeer()
      if (cam === this.orthoCamera) this.updateOrthoFrustum()
    } else if (this.camAnim || this.camPath) {
      this.trackballVelX = 0
      this.trackballVelY = 0
    }
    // OrbitControls 逐帧 update：damping 惯性与 autoRotate 自动旋转、平移/缩放需要持续驱动
    this.syncOrbitFrame()
    this.updateOrbitClampDynamic()
    this.controls.update()
    this.wrapPoleGuard()
    // 视角书签平滑过渡：easeInOutCubic 插值 pos/target/fov（放在 controls.update 之后，
    // 无用户输入时 OrbitControls 每帧以当前位置重算球坐标，外部修改可安全生效）
    if (this.camAnim) {
      const a = this.camAnim
      const k = Math.min(1, (now - a.t0) / a.dur)
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2
      this.camera.position.lerpVectors(a.p0, a.p1, e)
      this.controls.target.lerpVectors(a.g0, a.g1, e)
      if (Math.abs(a.fov1 - a.fov0) > 1e-3) {
        this.camera.fov = a.fov0 + (a.fov1 - a.fov0) * e
        this.camera.updateProjectionMatrix()
      }
      // up 球面插值 + 逐帧 lookAt：方向随插值位姿即时更新——
      // 结尾零跳变（旧实现结尾一次性换 up = 录像中可见的「重置视角」突变），
      // 极点过渡无退化帧（旧实现 up 全程不变，接近 top/bottom 时 lookAt 退化产生方向乱摆）
      if (a.upQ) {
        TMP_Q_SLERP.slerpQuaternions(TMP_Q_IDENTITY, a.upQ, e)
        this.camera.up.copy(a.up0).applyQuaternion(TMP_Q_SLERP).normalize()
      }
      this.camera.lookAt(this.controls.target)
      // 正交激活时飞行位姿镜像到 orthoCamera（透视相机是动画驱动权威）
      if (this.activeCamera === this.orthoCamera) this.syncOrthoPose()
      if (k >= 1) {
        // 落位：up 精确归位（slerp(1) 已到位，此处兜底浮点误差）+ controls 同步球坐标
        this.camera.up.copy(a.up1)
        this.orthoCamera.up.copy(a.up1)
        this.controls.update()
        this.camAnim = null
      }
    } else if (this.camPath) {
      // 巡航路径：关键帧间 Catmull-Rom（速度连续，无驻留）+ 全局 easeInOutCubic 柔和起停
      const a = this.camPath
      const s = Math.min(1, (now - a.t0) / a.total)
      const se = s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2
      const tMs = se * a.total
      // 定位当前段 i（cum[i-1] ≤ tMs < cum[i]；末尾溢出钳到最后一段）
      let i = 0
      while (i < a.cum.length - 1 && tMs >= a.cum[i]) i++
      const segStart = i === 0 ? 0 : a.cum[i - 1]
      const f = Math.min(1, (tMs - segStart) / Math.max(1, a.cum[i] - segStart))
      const k0 = a.keys[i], k1 = a.keys[i + 1]
      const km = a.keys[i - 1] ?? k0    // 端点钳位（首段切线参考自身）
      const kp = a.keys[i + 2] ?? k1    // 尾段同理
      // Catmull-Rom（Hermite 基）：过全部关键帧，切线 = (k[i+1]-k[i-1])/2，速度在关键帧处连续
      const f2 = f * f, f3 = f2 * f
      const h00 = 2 * f3 - 3 * f2 + 1, h10 = f3 - 2 * f2 + f, h01 = -2 * f3 + 3 * f2, h11 = f3 - f2
      this.camera.position.set(
        h00 * k0.p.x + 0.5 * h10 * (k1.p.x - km.p.x) + h01 * k1.p.x + 0.5 * h11 * (kp.p.x - k0.p.x),
        h00 * k0.p.y + 0.5 * h10 * (k1.p.y - km.p.y) + h01 * k1.p.y + 0.5 * h11 * (kp.p.y - k0.p.y),
        h00 * k0.p.z + 0.5 * h10 * (k1.p.z - km.p.z) + h01 * k1.p.z + 0.5 * h11 * (kp.p.z - k0.p.z),
      )
      this.controls.target.set(
        h00 * k0.g.x + 0.5 * h10 * (k1.g.x - km.g.x) + h01 * k1.g.x + 0.5 * h11 * (kp.g.x - k0.g.x),
        h00 * k0.g.y + 0.5 * h10 * (k1.g.y - km.g.y) + h01 * k1.g.y + 0.5 * h11 * (kp.g.y - k0.g.y),
        h00 * k0.g.z + 0.5 * h10 * (k1.g.z - km.g.z) + h01 * k1.g.z + 0.5 * h11 * (kp.g.z - k0.g.z),
      )
      if (Math.abs(k1.fov - k0.fov) > 1e-3) {
        this.camera.fov = k0.fov + (k1.fov - k0.fov) * f
        this.camera.updateProjectionMatrix()
      }
      const uq = a.upQ[i]
      if (uq) {
        TMP_Q_SLERP.slerpQuaternions(TMP_Q_IDENTITY, uq, f)
        this.camera.up.copy(k0.up).applyQuaternion(TMP_Q_SLERP).normalize()
      } else {
        this.camera.up.copy(k0.up)
      }
      this.camera.lookAt(this.controls.target)
      // 正交激活时巡航位姿镜像到 orthoCamera（同 camAnim）
      if (this.activeCamera === this.orthoCamera) this.syncOrthoPose()
      if (s >= 1) {
        const last = a.keys[a.keys.length - 1]
        this.camera.position.copy(last.p)
        this.controls.target.copy(last.g)
        this.camera.up.copy(last.up)
        this.orthoCamera.up.copy(last.up)
        if (Math.abs(this.camera.fov - last.fov) > 1e-3) {
          this.camera.fov = last.fov
          this.camera.updateProjectionMatrix()
        }
        this.camera.lookAt(this.controls.target)
        this.controls.update()
        this.camPath = null
      }
    }
    // rock 摇摆：绕 target 上下轴正弦摆动（用户拖动时以新视角为基准）
    if (this.settings?.rock) {
      const cam = this.activeCamera
      if (!this.rockBase) {
        this.rockBase = cam.position.clone().sub(this.controls.target)
        this.rockT = 0
      }
      this.rockT += dt * (this.settings.spinSpeed || 2) * 0.45
      const angle = Math.sin(this.rockT) * (Math.PI / 7) // ±≈25.7°
      // r94：绕「视角 up」摆动（up 基随 orient/turn 滚转后，世界 Y 摆动在屏幕上呈斜摆）
      // r98：复用 TMP 向量（原 clone() 每帧分配）
      const off = TMP_ROCK_OFF.copy(this.rockBase).applyAxisAngle(cam.up, angle)
      cam.position.copy(this.controls.target).add(off)
      cam.lookAt(this.controls.target)
    }
    const cam = this.activeCamera
    const dist = cam.position.distanceTo(this.controls.target)
    // 雾
    if (this.settings?.fog) {
      const fog = this.scene.fog as THREE.Fog
      if (fog) {
        const k = 1.4 - this.settings.fogStrength * 0.9
        fog.near = dist * k
        fog.far = dist * (k + 2.2 - this.settings.fogStrength * 1.2)
      }
    }
    // 裁剪（slab）：支持随相机视线（camera）或世界固定轴（X/Y/Z）交互剖切 + 方向反转
    if (this.settings?.slab) {
      const axis = this.settings.slabAxis ?? 'camera'
      const dir = TMP_SLAB_DIR
      if (axis === 'x') dir.set(1, 0, 0)
      else if (axis === 'y') dir.set(0, 1, 0)
      else if (axis === 'z') dir.set(0, 0, 1)
      else dir.subVectors(this.controls.target, cam.position).normalize()
      if (this.settings.slabInvert) dir.negate()
      const half = this.settings.slabThickness / 2
      const base = axis === 'camera'
        ? (dir.dot(this.controls.target) + (this.settings.slabOffset ?? 0))
        : (dir.dot(this.controls.target) + (this.settings.slabOffset ?? 0))
      // 可见条件 n·p + c ≥ 0：near 平面保留 base-half 之前方，far 平面保留 base+half 之后方
      this.clippingPlanes[0].normal.copy(dir)
      this.clippingPlanes[0].constant = -(base - half)
      this.clippingPlanes[1].normal.copy(dir).negate()
      this.clippingPlanes[1].constant = base + half
      // 封盖深度明暗：把场景包围盒投影到 NDC 取 z 范围（shader 内归一化视深用）
      if (capUniforms.uCapShadeOn.value > 0.5) this.updateCapDepthRange(cam)
    }
    this.syncImpostorClipUniforms(cam)
    // 渲染：stereo 红蓝立体优先，其次 v6.2-B 3D 卷帘双通分屏（setScissor），再其次 GTAO/轮廓线 composer，最后直接渲染
    const swipeBase = this.swipeCompare ? this.views.get(this.swipeCompare.baseId) : undefined
    const swipeHead = this.swipeCompare ? this.views.get(this.swipeCompare.headId) : undefined
    if (this.settings?.stereo) {
      if (!this.stereoEffect) {
        this.stereoEffect = new AnaglyphEffect(this.renderer)
        this.stereoEffect.setSize(this.container.clientWidth || 1, this.container.clientHeight || 1)
      }
      this.stereoEffect.render(this.scene, cam)
    } else if (this.swipeCompare && swipeBase && swipeHead) {
      const w = Math.max(1, this.viewW)
      const h = Math.max(1, this.viewH)
      const cut = Math.max(1, Math.min(w - 1, Math.round(w * this.swipeCompare.split)))
      const prevBaseVis = swipeBase.group.visible
      const prevHeadVis = swipeHead.group.visible
      const prevAutoClear = this.renderer.autoClear
      this.renderer.autoClear = false
      this.renderer.setScissorTest(true)
      this.renderer.setViewport(0, 0, w, h)
      // 左半屏：仅显示 Base (A)
      this.renderer.setScissor(0, 0, cut, h)
      swipeBase.group.visible = true
      swipeHead.group.visible = false
      this.renderer.clear(true, true, true)
      this.renderer.render(this.scene, cam)
      // 右半屏：仅显示 Head (B)
      this.renderer.setScissor(cut, 0, w - cut, h)
      swipeBase.group.visible = false
      swipeHead.group.visible = true
      this.renderer.clear(true, true, true)
      this.renderer.render(this.scene, cam)
      // 恢复原始渲染状态
      this.renderer.setScissorTest(false)
      this.renderer.autoClear = prevAutoClear
      swipeBase.group.visible = prevBaseVis
      swipeHead.group.visible = prevHeadVis
    } else {
      if (this.stereoEffect) {
        this.stereoEffect.dispose()
        this.stereoEffect = null
      }
      // GTAO 遮蔽 / 轮廓线：经 EffectComposer 渲染；交互期动态 LOD 激活时临时旁路（保留 composer 防恢复卡顿）
      const suppressFx = this.interactiveLodActive && this.interactiveLodDecision.suppressPostFx
      const wantSsao = !!this.settings?.ssao && !this.gtaoFailed && !suppressFx
      const wantOutline = !!this.settings?.outline && !this.edgeFailed && !suppressFx
      if (wantSsao || wantOutline) {
        this.ensureComposer()
        if (this.composer && (this.gtaoPass || this.edgePass)) {
          const w = this.viewW
          const h = this.viewH
          const pr = this.renderer.getPixelRatio()
          if (w !== this.lastComposerW || h !== this.lastComposerH || pr !== this.lastComposerPr) {
            this.syncComposerTargets(w, h, pr)
          }
          if (this.gtaoPass) {
            // 刷新投影矩阵 uniform（FOV / 正交 zoom / 相机切换后仍正确）
            this.gtaoPass.blendIntensity = this.settings?.ssaoIntensity ?? 1
            // 仅半径变化时才更新 GTAO 材质（避免每帧重算/重建 kernel）
            const ssaoR = this.settings?.ssaoRadius ?? 3
            if (ssaoR !== this.lastSsaoRadius) {
              this.gtaoPass.updateGtaoMaterial({ radius: ssaoR })
              this.lastSsaoRadius = ssaoR
            }
            this.gtaoPass.enabled = wantSsao
          }
          // 轮廓线 pass 常开（outline 关闭时退化为「背景还原 + 直通」，修复 composer 路径
          // 背景被 ACES 色调映射漂移的问题——与直接渲染路径的 glClear 行为对齐）
          if (this.edgePass) {
            this.edgePass.enabled = true
            this.syncEdgePass(Math.round(w * pr), Math.round(h * pr))
          }
          // RenderPass 固定写 readBuffer：每帧指回 rt1（其 depthTexture 供轮廓线采样，与启用 pass 数无关）
          this.resetComposerBuffers()
          this.composer.render()
        } else {
          this.renderer.render(this.scene, cam)
        }
      } else {
        if (this.composer && !suppressFx) this.disposeComposer()
        this.renderer.render(this.scene, cam)
      }
    }
    // 主渲染后叠加坐标轴指示器（右上角小视口；stereo 红蓝模式下跳过避免串色）
    this.renderGizmo(cam)
    // 序列条视口聚焦：相机/切层/结构变化时重算残基可见性（节流 150ms）
    this.updateViewportVisibility(now)
    // 帧尾统计：500ms 窗口上报 perf-store（仅指示器开启时写入，避免无谓渲染）
    // 至少累计 2 帧才结算（后台节流页 ~2fps 时窗口只含 1 帧会显示误导性 0.x fps）
    this.perfFrames++
    const elapsed = now - this.perfLastT
    if (elapsed >= 500 && this.perfFrames >= 2) {
      const fps = (this.perfFrames * 1000) / elapsed
      this.lastWindowFps = fps
      if (this.settings?.showFps) {
        const info = this.renderer.info
        const trisPerFrame = info.render.triangles / this.perfFrames
        const totalAtoms = this.getTotalAtomCount()
        const pressure = evaluateGpuMemoryPressure({
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          triangles: trisPerFrame,
          totalAtoms,
        }).level
        usePerfStore.getState().set({
          fps,
          frameMs: elapsed / this.perfFrames,
          drawCalls: info.render.calls / this.perfFrames,
          triangles: trisPerFrame,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          totalAtoms,
          pressure,
        })
      }
      // 自动性能模式 watchdog（与指示器独立运行）
      this.updateAutoPerf(fps)
      this.perfFrames = 0
      this.perfLastT = now
    } else if (elapsed >= 8000) {
      // 极端兜底：长时间无帧（标签页挂起恢复）重置窗口，避免陈旧基准
      this.perfFrames = 0
      this.perfLastT = now
    }
  }

  // ---------- 自动性能模式（watchdog） ----------

  /** 每个统计窗口调用：低帧率连续 6 窗口（~3s）降级；降级后 ≥30fps 连续 20 窗口（~10s）恢复 */
  private updateAutoPerf(fps: number) {
    if (!this.settings?.autoPerf) {
      // 自动模式关闭：若此前由自动降级 → 立即恢复基线（手动接手场景已在 applySettings 处理并退出自动模式）
      if (this.perfBaseline) this.restorePerfBaseline(tt({ zh: '自动性能模式已关闭，画质设置已还原', en: 'Auto performance mode off — quality settings restored' }))
      return
    }
    if (this.perfBaseline) {
      // 已降级：观察恢复条件（≥30fps 连续 20 窗口）
      if (fps >= 30) {
        this.perfHighStreak++
        if (this.perfHighStreak >= 20) {
          this.restorePerfBaseline(tt({ zh: `帧率已稳定（${fps.toFixed(0)} fps），自动还原后处理与分辨率`, en: `Frame rate stabilized (${fps.toFixed(0)} fps) — post-processing and resolution restored automatically` }))
        }
      } else {
        this.perfHighStreak = 0
      }
      return
    }
    // 未降级：低帧率连续 6 窗口触发（无可降级项时保持饱和计数，不反复触发）
    if (fps < 15) {
      this.perfLowStreak++
      if (this.perfLowStreak < 6) return
      const s = this.settings
      const heavy = s.ssao || s.outline || this.renderer.getPixelRatio() > 1.01
      if (!heavy) return
      this.perfBaseline = { ssao: s.ssao, outline: s.outline }
      this.perfPrFactor = 0.6
      this.perfHighStreak = 0
      // 立即生效：像素比直接下调；后处理经 store 走常规 sync 路径（同时写降级徽章）
      this.applyPixelRatio()
      useMolStore.getState().updateSettings({ ssao: false, outline: false })
      usePerfStore.getState().setDegraded(true)
      useMolStore.getState().appendLog(
        'out',
        tt({ zh: `自动性能模式：帧率持续偏低（${fps.toFixed(0)} fps），已临时关闭后处理并降低分辨率（perf off 或等待恢复）`, en: `Auto performance mode: frame rate persistently low (${fps.toFixed(0)} fps) — post-processing temporarily disabled and resolution reduced (perf off, or wait for recovery)` }),
      )
    } else {
      this.perfLowStreak = 0
    }
  }

  /** 还原降级前的用户设置（pixel ratio 因子 + ssao/outline） */
  private restorePerfBaseline(reason: string) {
    const baseline = this.perfBaseline
    this.perfBaseline = null
    this.perfLowStreak = 0
    this.perfHighStreak = 0
    this.perfPrFactor = 1
    this.applyPixelRatio()
    if (baseline) {
      useMolStore.getState().updateSettings({ ssao: baseline.ssao, outline: baseline.outline })
    }
    usePerfStore.getState().setDegraded(false)
    useMolStore.getState().appendLog('out', reason)
  }

  /** 统计当前可见结构总原子数（用于动态 LOD 与 GPU 压力评估） */
  private getTotalAtomCount(): number {
    let total = 0
    for (const v of this.views.values()) {
      if (v.group.visible) total += v.data.atoms.count
    }
    return total
  }

  /** 像素比统一入口：quality 上限 × 自动降级因子，并受交互期动态 LOD 钳制 */
  private applyPixelRatio() {
    const cap = this.settings?.quality === 'high' ? 2 : this.settings?.quality === 'medium' ? 1.5 : 1
    const base = this.settings?.quality === 'high'
      ? Math.max(window.devicePixelRatio, 1.5)
      : window.devicePixelRatio
    let pr = Math.min(base, cap) * this.perfPrFactor
    if (this.interactiveLodActive) {
      pr = Math.min(pr, this.interactiveLodDecision.pixelRatioCap)
    }
    this.renderer.setPixelRatio(Math.max(0.5, pr))
  }

  /** v6.3-A：开始交互（拖拽/滚轮）时评估是否启用临时动态 LOD */
  private beginInteractiveLod(): void {
    if (this.lodRestoreTimer !== null) {
      clearTimeout(this.lodRestoreTimer)
      this.lodRestoreTimer = null
    }
    const cap = this.settings?.quality === 'high' ? 2 : this.settings?.quality === 'medium' ? 1.5 : 1
    const base = this.settings?.quality === 'high'
      ? Math.max(window.devicePixelRatio, 1.5)
      : window.devicePixelRatio
    const decision = evaluateInteractiveLod({
      totalAtoms: this.getTotalAtomCount(),
      swipeActive: this.swipeCompare !== null,
      interacting: true,
      enabled: this.interactiveLodEnabled,
      basePixelRatio: Math.min(base, cap) * this.perfPrFactor,
    })
    if (!decision.active) return
    const changed = !this.interactiveLodActive
      || this.interactiveLodDecision.reason !== decision.reason
      || this.interactiveLodDecision.pixelRatioCap !== decision.pixelRatioCap
    this.interactiveLodActive = true
    this.interactiveLodDecision = decision
    if (changed) {
      this.applyPixelRatio()
      usePerfStore.getState().setLod(true, decision.reason)
    }
  }

  /** v6.3-A：交互结束 150ms 后恢复全画质（不修改用户持久化设置） */
  private scheduleInteractiveLodRestore(): void {
    if (!this.interactiveLodActive) return
    if (this.lodRestoreTimer !== null) clearTimeout(this.lodRestoreTimer)
    this.lodRestoreTimer = setTimeout(() => {
      this.lodRestoreTimer = null
      if (this.disposed || this.pointerDragging) return
      this.interactiveLodActive = false
      this.interactiveLodDecision = { active: false, suppressPostFx: false, pixelRatioCap: 2, reason: 'none' }
      this.applyPixelRatio()
      usePerfStore.getState().setLod(false, 'none')
      this.renderOnce()
    }, LOD_RESTORE_DELAY_MS)
  }

  /** 开关交互期动态 LOD（命令行 perf lod on|off） */
  setInteractiveLodEnabled(enabled: boolean): void {
    this.interactiveLodEnabled = enabled
    if (!enabled && this.interactiveLodActive) {
      if (this.lodRestoreTimer !== null) {
        clearTimeout(this.lodRestoreTimer)
        this.lodRestoreTimer = null
      }
      this.interactiveLodActive = false
      this.interactiveLodDecision = { active: false, suppressPostFx: false, pixelRatioCap: 2, reason: 'none' }
      this.applyPixelRatio()
      usePerfStore.getState().setLod(false, 'none')
      this.renderOnce()
    }
  }

  /** 获取当前 GPU 渲染与显存资源快照 */
  getGpuTelemetry(): GpuTelemetry {
    const p = usePerfStore.getState()
    const info = this.renderer.info
    const totalAtoms = this.getTotalAtomCount()
    const pressure = evaluateGpuMemoryPressure({
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      triangles: p.triangles,
      totalAtoms,
    }).level
    return {
      fps: this.lastWindowFps || p.fps,
      frameMs: p.frameMs,
      drawCalls: p.drawCalls,
      triangles: p.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      totalAtoms,
      lodEnabled: this.interactiveLodEnabled,
      lodActive: this.interactiveLodActive,
      lodReason: this.interactiveLodDecision.reason,
      degraded: p.degraded,
      pressure,
    }
  }

  /** 命令行 perf status / 恢复入口 */
  perfStatus(): {
    autoPerf: boolean
    degraded: boolean
    fps: number
    lodEnabled: boolean
    lodActive: boolean
    geometries: number
    textures: number
    totalAtoms: number
    pressure: 'ok' | 'elevated' | 'high'
  } {
    const tel = this.getGpuTelemetry()
    return {
      autoPerf: !!this.settings?.autoPerf,
      degraded: tel.degraded,
      fps: tel.fps,
      lodEnabled: tel.lodEnabled,
      lodActive: tel.lodActive,
      geometries: tel.geometries,
      textures: tel.textures,
      totalAtoms: tel.totalAtoms,
      pressure: tel.pressure,
    }
  }

  /** 手动恢复（perf restore）：按基线还原 */
  perfManualRestore() {
    if (!this.perfBaseline) {
      // 无基线也重置因子，保证一致状态
      this.perfPrFactor = 1
      this.applyPixelRatio()
      usePerfStore.getState().setDegraded(false)
      return false
    }
    this.restorePerfBaseline(tt({ zh: '已手动恢复画质设置', en: 'Quality settings restored manually' }))
    return true
  }

  // ---------- 序列条视口聚焦（残基级可见性） ----------

  /** 残基代表原子：优先 CA（蛋白）/ P（核酸磷酸骨架），否则首原子（缓存） */
  private repAtoms(structureId: string, data: StructureData): Int32Array {
    const cached = this.repAtomCache.get(structureId)
    if (cached) return cached
    const out = new Int32Array(data.residues.length)
    const names = data.atoms.names
    for (let ri = 0; ri < data.residues.length; ri++) {
      const r = data.residues[ri]
      let rep = r.start
      for (let i = r.start; i < r.end; i++) {
        const n = names[i]
        if (n === 'CA' || n === 'P') { rep = i; break }
      }
      out[ri] = rep
    }
    this.repAtomCache.set(structureId, out)
    return out
  }

  /**
   * 视口聚焦重算：相机位姿/FOV/切层/结构切换（或 ensemble 播放）触发，150ms 节流。
   * 可见判据 = 视锥内（相机空间前置 + NDC |x|,|y| ≤ 1.02）且切层开启时满足两裁剪平面。
   * 结果仅在变化时写入 viewport-store（避免序列条无谓重渲）。
   */
  private updateViewportVisibility(now: number) {
    if (!this.settings?.seqFocus) {
      if (useViewportStore.getState().structureId !== null) useViewportStore.getState().set(null, null)
      // r99-f1 C：seqFocus 关闭复位改为作废元组（rev:-1 保证重开时必重算）
      this.visTup = { id: null, px: NaN, py: NaN, pz: NaN, qx: NaN, qy: NaN, qz: NaN, qw: NaN, ortho: false, fov: NaN, slab: false, slabT: 0, slabO: 0, ens: false, ensF: -1, rev: -1 }
      return
    }
    // r95：拖拽交互中冻结视口可见性重算（每 150ms 全残基投影 + 序列条重渲——旋转中的
    // 周期性微卡源之一；松手后签名仍异，下一帧立即追上）
    if (this.pointerDragging) return
    // r99-f1 C：节流前移——时间戳比较先行（旧版每帧先构造 11 元素签名字符串
    //（8×toFixed + 数组 + join）再判节流，相机拖动/ensemble 播放的窗口内全部白做）。
    // 窗口内直接返回且不更新 lastVisT/visTup = 旧版「lastVisSig 保持旧值」的补算语义：
    // 上次因节流跳过的重算，窗口到达时元组必不等，必然补上
    if (now - this.lastVisT < 150) return
    const state = useMolStore.getState()
    const id = state.activeId
    const cam = this.activeCamera
    const es = useEnsembleStore.getState()
    // 原始数值元组（与旧签名字符串同源输入，未量化）：全等 → 输入与上次实际重算完全
    // 一致，免 toFixed/join 直接返回；不等 → 直接重算（不再构造字符串）
    const ortho = this.activeCamera === this.orthoCamera
    const ens = es.structureId === id && es.playing
    const tup: VisTuple = {
      id,
      px: cam.position.x, py: cam.position.y, pz: cam.position.z,
      qx: cam.quaternion.x, qy: cam.quaternion.y, qz: cam.quaternion.z, qw: cam.quaternion.w,
      ortho, fov: this.camera.fov,
      slab: !!this.settings.slab,
      slabT: this.settings.slab ? this.settings.slabThickness : 0,
      slabO: this.settings.slab ? (this.settings.slabOffset ?? 0) : 0,
      ens, ensF: ens ? es.frame : -1,
      rev: state.visualRev,
    }
    const eq = (a: VisTuple, b: VisTuple) => a.id === b.id && a.px === b.px && a.py === b.py && a.pz === b.pz
      && a.qx === b.qx && a.qy === b.qy && a.qz === b.qz && a.qw === b.qw && a.ortho === b.ortho
      && (a.ortho || a.fov === b.fov) && a.slab === b.slab && a.slabT === b.slabT && a.slabO === b.slabO
      && a.ens === b.ens && a.ensF === b.ensF && a.rev === b.rev
    if (eq(tup, this.visTup)) return
    // 元组不等（真实输入变化）：重算并更新缓存+节流时间戳。与旧版量化签名的差异
    // 仅在亚量化漂移（位移 < 0.005 被 toFixed 吃掉）：旧版跳过重算、本版多算一次
    // 幂等重投影（结果仅在变化时写入 store，行为无害）且节流重新武装——150ms 一拍
    this.visTup = tup
    this.lastVisT = now
    const data = id ? dataRegistry.get(id) : null
    if (!id || !data) {
      if (useViewportStore.getState().structureId !== null) useViewportStore.getState().set(null, null)
      return
    }
    const reps = this.repAtoms(id, data)
    const pos = data.atoms.positions
    const visible = new Uint8Array(data.residues.length)
    // 相机空间矩阵（前置判断）+ 组合投影矩阵 projection × view（直接透视除法到 NDC）
    cam.updateMatrixWorld()
    const viewMat = cam.matrixWorldInverse
    const projScreen = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, viewMat)
    const slab = !!this.settings.slab
    const p0 = this.clippingPlanes[0]
    const p1 = this.clippingPlanes[1]
    const useSlab = slab && p0.constant < 1e8
    const v = new THREE.Vector3()
    const ndc = new THREE.Vector3()
    for (let ri = 0; ri < visible.length; ri++) {
      const a = reps[ri]
      v.set(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2])
      if (useSlab && (p0.distanceToPoint(v) < 0 || p1.distanceToPoint(v) < 0)) continue
      ndc.copy(v).applyMatrix4(viewMat)
      if (ndc.z >= 0) continue // 相机后方
      ndc.copy(v).applyMatrix4(projScreen)  // applyMatrix4 自动做透视除法
      if (ndc.x < -1.02 || ndc.x > 1.02 || ndc.y < -1.02 || ndc.y > 1.02) continue
      visible[ri] = 1
    }
    // 变化才写入（SequenceBar 按数组身份触发重渲）
    const prev = useViewportStore.getState()
    if (prev.structureId !== id) {
      useViewportStore.getState().set(id, visible)
      return
    }
    if (prev.visible && prev.visible.length === visible.length && prev.visible.every((b, i) => b === visible[i])) return
    useViewportStore.getState().set(id, visible)
  }

  /**
   * 封盖深度明暗支持：把所有可见结构的包围盒 8 角投影到 NDC，取 z 范围写入共享 uniforms。
   * 每帧调用（仅 slab+cap+shading 同时开启），8×结构数次矩阵乘——开销可忽略。
   * 注：对称伴侣/深位姿极端场景按主结构包围盒近似（渐变仅取相对层次，绝对范围不敏感）。
   */
  private capDepthV = new THREE.Vector3()
  private capDepthMat = new THREE.Matrix4()
  private updateCapDepthRange(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera) {
    cam.updateMatrixWorld()
    this.capDepthMat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
    let z0 = Infinity, z1 = -Infinity
    const m = this.capDepthMat
    const v = this.capDepthV
    for (const entry of useMolStore.getState().structures) {
      if (!entry.visible) continue
      const data = dataRegistry.get(entry.id)
      if (!data) continue
      const { min, max } = data.bbox
      for (let c = 0; c < 8; c++) {
        v.set(c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2])
        v.applyMatrix4(m)
        if (v.z < z0) z0 = v.z
        if (v.z > z1) z1 = v.z
      }
    }
    if (!isFinite(z0)) return
    capUniforms.uCapZ0.value = z0
    capUniforms.uCapZ1.value = Math.max(z1, z0 + 1e-4)
  }

  // ---------- 坐标轴指示器（朝向罗盘） ----------

  /** hover 发光用临时白色（避免每帧 new Color） */
  private static readonly GIZMO_WHITE = new THREE.Color(1, 1, 1)

  /** 懒建指示器场景：三轴箭头（RGB↔XYZ 惯例）+ 轴字母 + 负方向暗点 + 主题中性背景圆盘 */
  private buildGizmo() {
    const scene = new THREE.Scene()
    const root = new THREE.Group()
    scene.add(root)
    this.gizmoAxisParts = []

    // 背景圆盘：Sprite 永远面向相机；半透明底 + 细环（深浅主题通吃）
    const px = 128
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = px
    const ctx = canvas.getContext('2d')!
    const grad = ctx.createRadialGradient(px / 2, px / 2, px * 0.16, px / 2, px / 2, px * 0.5)
    grad.addColorStop(0, 'rgba(255,255,255,0.03)')
    grad.addColorStop(0.8, 'rgba(255,255,255,0.18)')
    grad.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = grad
    ctx.beginPath(); ctx.arc(px / 2, px / 2, px * 0.5, 0, Math.PI * 2); ctx.fill()
    ctx.strokeStyle = 'rgba(127,127,138,0.7)'
    ctx.lineWidth = 3
    ctx.beginPath(); ctx.arc(px / 2, px / 2, px * 0.5 - 2, 0, Math.PI * 2); ctx.stroke()
    const discTex = new THREE.CanvasTexture(canvas)
    discTex.colorSpace = THREE.SRGBColorSpace
    this.gizmoDiscTex = discTex
    const disc = new THREE.Sprite(new THREE.SpriteMaterial({
      map: discTex, transparent: true, depthTest: false, depthWrite: false,
    }))
    disc.scale.set(2.62, 2.62, 1)
    disc.renderOrder = -1
    root.add(disc)

    // 三轴箭头 + 字母 + 负方向暗点（长度单位 ≈ 指示器 NDC 的一半）
    const AXES: { dir: [number, number, number]; color: string; label: string }[] = [
      { dir: [1, 0, 0], color: '#d95c5c', label: 'X' },
      { dir: [0, 1, 0], color: '#4faf63', label: 'Y' },
      { dir: [0, 0, 1], color: '#4a7fd6', label: 'Z' },
    ]
    const LEN = 0.9
    const UP = new THREE.Vector3(0, 1, 0)
    for (const a of AXES) {
      const dir = new THREE.Vector3(a.dir[0], a.dir[1], a.dir[2])
      const quat = new THREE.Quaternion().setFromUnitVectors(UP, dir)
      const mat = new THREE.MeshBasicMaterial({ color: a.color })
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, LEN - 0.17, 12), mat)
      shaft.quaternion.copy(quat)
      shaft.position.copy(dir.clone().multiplyScalar((LEN - 0.17) / 2))
      const head = new THREE.Mesh(new THREE.ConeGeometry(0.092, 0.17, 12), mat)
      head.quaternion.copy(quat)
      head.position.copy(dir.clone().multiplyScalar(LEN - 0.085))
      root.add(shaft, head)

      const lbl = makeTextSprite(a.label, 0.4, { color: a.color, outline: 'rgba(255,255,255,0.92)', fontSize: 64 })
      lbl.position.copy(dir.clone().multiplyScalar(LEN + 0.26))
      root.add(lbl)

      const negMat = new THREE.MeshBasicMaterial({ color: a.color, transparent: true, opacity: 0.42 })
      const neg = new THREE.Mesh(new THREE.SphereGeometry(0.052, 10, 10), negMat)
      neg.position.copy(dir.clone().multiplyScalar(-0.64))
      root.add(neg)

      // 记录部件供 hover 发光（renderGizmo 每帧驱动插值；正/负端独立发光）
      this.gizmoAxisParts.push({
        dir, shaft, head, label: lbl, neg, mat, negMat,
        baseColor: new THREE.Color(a.color),
        labelScale: lbl.scale.x,
        glowPos: 0,
        glowNeg: 0,
      })
    }

    this.gizmoScene = scene
    this.gizmoCamera = new THREE.OrthographicCamera(-1.55, 1.55, 1.55, -1.55, 0.1, 12)
  }

  /** 每帧叠加渲染：四元数与主相机同步 → 罗盘实时反映视角朝向；scissor 裁剪到右上角小视口；未加载结构时不渲染（空视口保持干净） */
  private renderGizmo(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera) {
    if (!this.settings?.showAxes || this.settings.stereo || !this.hasContent) return
    if (!this.gizmoScene) this.buildGizmo()
    const gs = this.gizmoScene
    const gc = this.gizmoCamera
    if (!gs || !gc) return
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    if (w < AXIS_GIZMO.size + AXIS_GIZMO.margin * 2 || h < AXIS_GIZMO.size + AXIS_GIZMO.margin * 2) return

    // hover 发光动画（指数逼近；端点专属——hover 正端亮箭头，hover 负端亮暗点，
    // 同轴另一端跟随轻微提亮保持轴级反馈）
    const hv = this.gizmoHover
    for (const p of this.gizmoAxisParts) {
      const dot = hv ? p.dir.dot(hv) : 0 // +1 = 正端 hover；-1 = 负端 hover
      const tPos = hv ? (dot > 0.5 ? 1 : dot < -0.5 ? 0.3 : 0) : 0
      const tNeg = hv ? (dot < -0.5 ? 1 : dot > 0.5 ? 0.3 : 0) : 0
      p.glowPos += (tPos - p.glowPos) * 0.28
      p.glowNeg += (tNeg - p.glowNeg) * 0.28
      const gp = p.glowPos
      if (gp > 0.004) {
        // 正端：箭头提亮 + 微放大
        p.mat.color.copy(p.baseColor).lerp(MolEngine.GIZMO_WHITE, 0.42 * gp)
        p.shaft.scale.setScalar(1 + 0.16 * gp)
        p.head.scale.setScalar(1 + 0.22 * gp)
        p.label.scale.setScalar(p.labelScale * (1 + 0.18 * gp))
      } else if (gp !== 0) {
        p.glowPos = 0
        p.mat.color.copy(p.baseColor)
        p.shaft.scale.setScalar(1)
        p.head.scale.setScalar(1)
        p.label.scale.setScalar(p.labelScale)
      }
      const gn = Math.max(p.glowNeg, gp * 0.3) // 正端 hover 时负点跟随微亮
      if (gn > 0.004) {
        p.negMat.opacity = 0.42 + 0.5 * gn
        p.neg.scale.setScalar(1 + 0.4 * gn)
      } else if (p.glowNeg !== 0) {
        p.glowNeg = 0
        p.negMat.opacity = 0.42
        p.neg.scale.setScalar(1)
      }
    }

    const q = cam.quaternion
    gc.position.set(0, 0, 4).applyQuaternion(q)
    gc.quaternion.copy(q)

    const x = w - AXIS_GIZMO.size - AXIS_GIZMO.margin
    const y = h - AXIS_GIZMO.size - AXIS_GIZMO.margin // WebGL 视口 y 从底部起算 → 右上角
    const prevAutoClear = this.renderer.autoClear
    this.renderer.autoClear = false
    this.renderer.setRenderTarget(null)
    this.renderer.setScissorTest(true)
    this.renderer.setScissor(x, y, AXIS_GIZMO.size, AXIS_GIZMO.size)
    this.renderer.setViewport(x, y, AXIS_GIZMO.size, AXIS_GIZMO.size)
    this.renderer.clearDepth()
    this.renderer.render(gs, gc)
    this.renderer.setScissorTest(false)
    this.renderer.setViewport(0, 0, w, h)
    this.renderer.autoClear = prevAutoClear
  }

  /** 指示器点击拾取：容器内坐标 → 最近的 ±X/±Y/±Z 轴（屏幕投影距离阈值内）；UI 覆盖层调用 */
  gizmoAxisFromPoint(clientX: number, clientY: number): THREE.Vector3 | null {
    if (!this.settings?.showAxes || !this.hasContent) return null
    const rect = this.container.getBoundingClientRect()
    const gx = clientX - rect.left
    const gy = clientY - rect.top
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    const x0 = w - AXIS_GIZMO.size - AXIS_GIZMO.margin
    const y0 = AXIS_GIZMO.margin
    if (gx < x0 || gx > x0 + AXIS_GIZMO.size || gy < y0 || gy > y0 + AXIS_GIZMO.size) return null
    // 覆盖层局部 NDC（-1..1；DOM y 向下 → 翻转为数学向上）
    const nx = ((gx - x0) / AXIS_GIZMO.size) * 2 - 1
    const ny = -(((gy - y0) / AXIS_GIZMO.size) * 2 - 1)
    const q = this.activeCamera.quaternion
    let best: THREE.Vector3 | null = null
    let bestD = 0.45 * 0.45 // 距轴端投影 < 0.45 才命中（留出空白区误触保护）
    const axes = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
    for (const axis of axes) {
      for (const sign of [1, -1] as const) {
        const v = axis.clone().multiplyScalar(sign).applyQuaternion(q)
        const d = (v.x - nx) ** 2 + (v.y - ny) ** 2
        if (d < bestD) { bestD = d; best = axis.clone().multiplyScalar(sign) }
      }
    }
    return best
  }

  /** 设置罗盘 hover 轴（带符号单位向量；null = 移出）——驱动轴端发光反馈 */
  setGizmoHover(dir: THREE.Vector3 | null) {
    if (dir) {
      if (!this.gizmoHover) this.gizmoHover = dir.clone().normalize()
      else this.gizmoHover.copy(dir).normalize()
    } else {
      this.gizmoHover = null
    }
  }

  /** 沿轴方向对齐视角（点击指示器轴端）：保持目标点与距离，平滑过渡；|Y| 向用 Z 作 up 防退化 */
  orientAlongAxis(dir: THREE.Vector3, dur = 520) {
    const d = dir.clone().normalize()
    const target = this.controls.target.clone()
    const dist = Math.max(this.activeCamera.position.distanceTo(target), 1)
    const up = Math.abs(d.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)
    const pos = target.clone().addScaledVector(d, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: target.toArray(), up: up.toArray() }, dur)
  }

  // ---------- GTAO / 轮廓线后处理管线 ----------
  /** 懒建 EffectComposer（RenderPass → GTAOPass → EdgePass，EdgePass 内含色调映射上屏）；相机类型切换时重建；失败时安全降级 */
  private ensureComposer() {
    if (this.composer && this.composerCamera === this.activeCamera) return
    if (this.composer) this.disposeComposer()
    const w = this.container.clientWidth || 1
    const h = this.container.clientHeight || 1
    const pr = this.renderer.getPixelRatio()
    try {
      this.composer = new EffectComposer(this.renderer)
      this.composer.addPass(new RenderPass(this.scene, this.activeCamera))
      const gtao = new GTAOPass(this.scene, this.activeCamera, Math.round(w * pr), Math.round(h * pr))
      gtao.output = GTAOPass.OUTPUT.Default
      const s = this.settings
      gtao.blendIntensity = s?.ssaoIntensity ?? 1
      gtao.updateGtaoMaterial({
        radius: s?.ssaoRadius ?? 3,
        distanceExponent: 1,
        thickness: 1,
        scale: 1.25,
        samples: 16,
        distanceFallOff: 1,
        screenSpaceRadius: false,
      })
      // 去噪参数（方法名为 updatePdMaterial，小写 d）
      gtao.updatePdMaterial({ radius: 8, radiusExponent: 2, samples: 16, rings: 2 })
      // r99 修复：GTAOPass 的 AO 预通道用 scene.overrideMaterial 整体替换材质渲染
      // GBuffer——标签/测量文本精灵（SpriteMaterial depthWrite:false 本不参与深度）
      // 被替换成不透明法线+深度四边形，把整块 quad 当遮蔽体投出「黑矩形条」吞掉
      // 标签（label on + ssao on 组合首现于 r99 模板；r91-r97 从未组合所以未暴露；
      // E2E 实锤：ssao on 时 Glu35/Asp52 标签不可见、关掉即现）。库的
      // _overrideVisibility 只排除 Points/Line/Line2 漏了 Sprite——实例级补丁把
      // Sprite 一并塞进同一可见性缓存（_restoreVisibility 统一恢复）。防御：内部
      // API 改名即静默退化为库原行为（不 throw 不影响主流程）
      const gtaoInternal = gtao as unknown as {
        _overrideVisibility?: () => void
        _visibilityCache?: THREE.Object3D[]
      }
      const origOverrideVis = gtaoInternal._overrideVisibility?.bind(gtao)
      if (origOverrideVis && gtaoInternal._visibilityCache) {
        const visCache = gtaoInternal._visibilityCache
        gtaoInternal._overrideVisibility = () => {
          origOverrideVis()
          this.scene.traverse(o => {
            if ((o as THREE.Sprite).isSprite && o.visible) {
              o.visible = false
              visCache.push(o)
            }
          })
        }
      }
      this.gtaoPass = gtao
      this.composer.addPass(gtao)
      // 架构注：不使用 OutputPass——链条为 RenderPass→GTAO→EdgePass，EdgePass 末位上屏时
      // 在 shader 内完成 ACES+sRGB（见 edge-shader.ts）。旧架构 OutputPass 需把 fsQuad 写回
      // 挂载 depth-stencil 纹理的 rt1，会触发 GL 反馈环（INVALID_OPERATION）并破坏颜色+深度，
      // 且写回后 rt1 双重身份（场景深度源 + 色调映射目标）在任何尺寸变更路径下都极脆弱。
      // 新架构下 RenderPass 之后任何 pass 都不再写 rt1：GTAO 写 rt2，EdgePass 直写屏幕。
      if (!this.edgeFailed) {
        try {
          const dt = new THREE.DepthTexture(Math.round(w * pr), Math.round(h * pr))
          dt.format = THREE.DepthStencilFormat
          dt.type = THREE.UnsignedInt248Type
          this.composer.renderTarget1.depthTexture = dt
          const edge = new ShaderPass(EdgeShader)
          edge.material.depthTest = false
          edge.material.depthWrite = false
          this.edgePass = edge
          this.composer.addPass(edge)
        } catch (e) {
          console.warn('[MolVision] 轮廓线后处理初始化失败，已回退', e)
          this.edgeFailed = true
          this.edgePass = null
          if (this.composer.renderTarget1.depthTexture) {
            this.composer.renderTarget1.depthTexture.dispose()
            this.composer.renderTarget1.depthTexture = null
          }
        }
      }
      this.composer.setPixelRatio(pr)
      this.composer.setSize(w, h)
      // 创建后立即对齐目标尺寸（分数 DPR 下浮点尺寸 → FBO 不完整，见 syncComposerTargets 注释）
      {
        const tw = Math.round(this.composer.renderTarget1.width)
        const th = Math.round(this.composer.renderTarget1.height)
        if (this.composer.renderTarget1.width !== tw || this.composer.renderTarget1.height !== th) {
          this.composer.renderTarget1.setSize(tw, th)
          this.composer.renderTarget2.setSize(tw, th)
          for (const pass of this.composer.passes) pass.setSize?.(tw, th)
        }
        const dt = this.composer.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
        if (dt && (dt.image.width !== tw || dt.image.height !== th)) {
          dt.image.width = tw
          dt.image.height = th
          dt.dispose()
        }
      }
      this.composerCamera = this.activeCamera
    } catch (e) {
      // 构建失败：清掉半成品，标记禁用并回退直接渲染（避免每帧异常循环）
      console.warn('[MolVision] GTAO 后处理初始化失败，已回退直接渲染', e)
      this.gtaoFailed = true
      this.disposeComposer()
    }
  }

  /** 每帧重置 composer 缓冲指到 rt1：RenderPass 固定渲染进 readBuffer（其 depthTexture 承载场景深度，供轮廓线采样） */
  private resetComposerBuffers() {
    const c = this.composer
    if (!c) return
    c.readBuffer = c.renderTarget1
    c.writeBuffer = c.renderTarget2
  }

  /** 深度纹理尺寸跟随 composer 目标（WebGLRenderTarget.setSize 不自动更新 depthTexture） */
  private syncDepthTextureSize(wPx: number, hPx: number) {
    const dt = this.composer?.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
    if (!dt) return
    if (dt.image.width !== wPx || dt.image.height !== hPx) {
      dt.image.width = wPx
      dt.image.height = hPx
      dt.dispose() // 触发 GPU 重新分配
    }
  }

  /**
   * 统一同步 composer 目标尺寸（FBO 完整性关键路径）：
   * EffectComposer.setSize 以 w×pr 浮点尺寸设置 rt1/rt2 —— WebGL texImage2D 会把颜色纹理截断为整，
   * 而 depthTexture 若按四舍五入对齐会差 1px → 帧缓冲不完整（GL_FRAMEBUFFER_INCOMPLETE）→
   * composer 全部绘制静默失败（屏幕只剩背景还原 + 陈旧边缘信号，即用户反馈的「灰白线稿」）。
   * 分数 DPR（1.25/1.5）或性能降级 0.6× 时必现。此处统一取整并强制 depthTexture 与 rt1 逐像素一致。
   */
  private syncComposerTargets(w: number, h: number, pr: number) {
    const c = this.composer
    if (!c) return
    this.lastComposerW = w
    this.lastComposerH = h
    this.lastComposerPr = pr
    c.setPixelRatio(pr)
    c.setSize(w, h)
    const tw = Math.round(c.renderTarget1.width)
    const th = Math.round(c.renderTarget1.height)
    if (c.renderTarget1.width !== tw || c.renderTarget1.height !== th) {
      c.renderTarget1.setSize(tw, th)
      c.renderTarget2.setSize(tw, th)
      for (const pass of c.passes) pass.setSize?.(tw, th)
    }
    const dt = c.renderTarget1.depthTexture as THREE.DepthTexture | null | undefined
    if (dt && (dt.image.width !== tw || dt.image.height !== th)) {
      dt.image.width = tw
      dt.image.height = th
      dt.dispose() // 触发 GPU 重新分配（FBO 重建时按新尺寸上传）
    }
  }

  /** 同步轮廓线 uniforms（分辨率/粗细/强度/相机深度范围/线色+背景色随背景亮度自适应/曝光）
   *  thicknessScale：粗细分辨率补偿（ray 超采样导出用，见 rayRender——WYSIWYG 语义） */
  private syncEdgePass(wPx: number, hPx: number, thicknessScale = 1) {
    const e = this.edgePass
    const s = this.settings
    if (!e || !s) return
    const u = (e.material as THREE.ShaderMaterial).uniforms
    u.uResolution.value.set(wPx, hPx)
    u.uOutlineOn.value = s.outline ? 1 : 0
    u.uThickness.value = s.outlineThickness * thicknessScale
    u.uStrength.value = s.outlineStrength
    u.tDepth.value = this.composer?.renderTarget1.depthTexture ?? null
    u.uBgColor.value.copy(srgbComponents(s.background))
    u.uExposure.value = this.renderer.toneMappingExposure
    // 线色：浅背景配深线 / 深背景配浅线（原始 sRGB 分量，pass 内不做色彩空间转换）
    u.uEdgeColor.value.copy(srgbComponents(isLightBackground(s.background) ? '#1f2933' : '#dfe7ee'))
    const cam = this.activeCamera
    if (cam === this.orthoCamera) {
      u.uIsOrtho.value = 1
      u.uNear.value = cam.near
      u.uFar.value = cam.far
    } else {
      u.uIsOrtho.value = 0
      u.uNear.value = (cam as THREE.PerspectiveCamera).near
      u.uFar.value = (cam as THREE.PerspectiveCamera).far
    }
  }

  private disposeComposer() {
    if (!this.composer) return
    const dt = this.composer.renderTarget1.depthTexture
    if (dt) { dt.dispose(); this.composer.renderTarget1.depthTexture = null }
    for (const pass of this.composer.passes) pass.dispose?.()
    this.composer.dispose()
    this.composer = null
    this.gtaoPass = null
    this.edgePass = null
    this.composerCamera = null
    this.lastComposerW = 0
    this.lastComposerH = 0
    this.lastComposerPr = 0
    this.lastSsaoRadius = -1
  }

  // ---------- 指针事件 ----------

  private ndcFromEvent(e: PointerEvent | MouseEvent) {
    const rect = this.canvas.getBoundingClientRect()
    this.mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1
    this.mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1
    this.mouseClient = { x: e.clientX, y: e.clientY }
  }

  private onPointerMove = (e: PointerEvent) => {
    // 橡皮带拖拽中：更新覆盖框 + 回调悬停抑制（不旋转、不 hover）
    if (this.boxSelecting?.active) {
      this.boxSelecting.x1 = e.clientX
      this.boxSelecting.y1 = e.clientY
      this.updateRubberBand()
      return
    }
    // 屏幕空间轨迹球拖拽（PyMOL/ChimeraX 语义：任意视角/带膜俯视下水平与竖直旋转恒等速、零极点衰减）
    if (this.trackballActive && (this.trackballPointerId === null || this.trackballPointerId === e.pointerId)) {
      const dx = e.clientX - this.trackballLastX
      const dy = e.clientY - this.trackballLastY
      this.trackballLastX = e.clientX
      this.trackballLastY = e.clientY
      const scale = (2 * Math.PI * 0.92) / Math.max(this.viewH, 320)
      this.trackballVelX -= dx * scale
      this.trackballVelY -= dy * scale
      if (this.hoverShown) {
        this.hoverShown = false
        this.callbacks.onHover?.(null)
      }
      return
    }
    this.ndcFromEvent(e)
    const now = performance.now()
    // r95：拖拽交互中抑制 hover 拾取（旋转/平移/推拉全程）——重表面全网格求交的
    // 周期性停顿源；松手（pointerup/leave/cancel）即恢复。拖拽开始时把残留提示清一次
    if (this.pointerDragging) {
      if (this.hoverShown) {
        this.hoverShown = false
        this.callbacks.onHover?.(null)
      }
      return
    }
    if (now - this.lastHoverTime < 40) return
    this.lastHoverTime = now
    const hit = this.pickAt(this.mouse)
    if (hit) {
      this.hoverShown = true
      this.callbacks.onHover?.({
        structureId: hit.structureId,
        atomIdx: hit.atomIdx,
        residueIdx: hit.residueIdx,
        x: this.mouseClient.x,
        y: this.mouseClient.y,
      })
    } else if (this.hoverShown) {
      this.hoverShown = false
      this.callbacks.onHover?.(null)
    }
  }

  private onPointerLeave = () => {
    // 若轨迹球已捕获指针，允许拖出画布外继续旋转，由 pointerup/pointercancel 收尾
    if (!this.trackballActive) this.pointerDragging = false
    this.hoverShown = false
    this.cancelBoxSelect() // r98-f1：离场同取消——旧版不收尾会让 Ctrl 拖拽窗口死锁轨道控制
    this.callbacks.onHover?.(null)
  }

  private onPointerCancelDrag = () => {
    // 指针取消（触摸干扰/窗口切换）：结束拖拽与轨迹球捕获
    this.trackballActive = false
    this.trackballPointerId = null
    this.pointerDragging = false
    this.scheduleInteractiveLodRestore()
    this.cancelBoxSelect() // r98-f1：同上
  }

  /** r98-f1：橡皮带框选中止收尾（pointercancel/pointerleave 路径）——恢复轨道控制、
   *  清拖拽窗口与覆盖层。旧版 onPointerUp 才做这三件事：Ctrl 拖拽中途收到
   *  pointercancel/离场时 boxSelecting 残留 + controls.enabled 停留 false，
   *  轨道交互完全死锁到下一次完整点击周期 */
  private cancelBoxSelect() {
    if (!this.boxSelecting) return
    this.boxSelecting = null
    this.clearRubberBand()
    this.controls.enabled = true
  }

  private onPointerDown = (e: PointerEvent) => {
    this.downPos = { x: e.clientX, y: e.clientY, t: performance.now(), button: e.button }
    // PyMOL 橡皮带框选：Ctrl/Cmd + 左键拖拽 → 框选（不旋转相机；轨道控制同步禁用）
    if ((e.ctrlKey || e.metaKey) && e.button === 0) {
      this.boxSelecting = { x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, additive: e.shiftKey, subtractive: e.altKey, active: true }
      this.controls.enabled = false
      e.preventDefault()
      return
    }
    // 用户接管相机：取消书签过渡/巡航动画，同时清零残留惯性
    if (this.camAnim || this.camPath) this.camAnimCancelCount++
    this.camAnim = null
    this.camPath = null
    this.trackballVelX = 0
    this.trackballVelY = 0
    // r95：拖拽交互窗口开启（旋转/平移/推拉——hover 拾取抑制至松手）
    this.pointerDragging = true
    this.beginInteractiveLod()
    // rock 摇摆中用户拖动：以拖动后视角为新基准
    if (this.rockBase) this.rockBase = null
    // 默认旋转中心在视角中心：开始左键旋转前，沿画面中心射线将旋转中心贴合到当前视野中心处的结构深度（零画面跳动）
    if (e.button === 0) {
      this.recenterPivotToViewCenter()
      if (this.settings?.orbitClamp !== true) {
        // 自由模式：启用屏幕空间四元数轨迹球（任意俯仰角下水平/竖直旋转恒等速丝滑）
        this.trackballActive = true
        this.trackballPointerId = e.pointerId
        this.trackballLastX = e.clientX
        this.trackballLastY = e.clientY
        try { this.canvas.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      } else {
        // 限位模式：沿用 OrbitControls 并在极点带微推
        this.nudgeOffPoleOnRotateStart()
      }
    }
  }

  /** ChimeraX cofr centerOfView 语义：沿当前视角中心射线探测可见结构深度，
   *  将 controls.target 精确落在该射线上（画面 0 像素跳动，旋转/缩放始终以画面中心为枢轴）。 */
  private recenterPivotToViewCenter() {
    if (this.settings?.centerOfView === false) return
    const cam = this.activeCamera
    const origin = cam.position
    const dir = new THREE.Vector3().subVectors(this.controls.target, origin)
    const oldDist = dir.length()
    if (oldDist < 1e-4) return
    dir.divideScalar(oldDist)

    const list = this.collectPickables()
    let newDist: number | null = null

    if (list.length > 0) {
      const objs = list.map(l => l.obj)
      this.raycaster.params.Line = { threshold: 0.35 }
      const probes: [number, number][] = [
        [0, 0],
        [0.05, 0], [-0.05, 0], [0, 0.05], [0, -0.05],
      ]
      const probeNdc = new THREE.Vector2()
      let dNear = Infinity
      let dFar = -Infinity
      for (let pi = 0; pi < probes.length; pi++) {
        probeNdc.set(probes[pi][0], probes[pi][1])
        this.raycaster.setFromCamera(probeNdc, cam)
        const hits = this.raycaster.intersectObjects(objs, false)
        for (const h of hits) {
          if (h.distance > 0.5) {
            if (h.distance < dNear) dNear = h.distance
            if (h.distance > dFar) dFar = h.distance
          }
        }
        // 精确中心命中即止；未命中（如血红蛋白中心孔洞）才回退到周边 5% 十字采样
        if (pi === 0 && dNear < Infinity) break
      }
      if (dNear < Infinity) {
        const windowDepth = Math.min(35, oldDist * 0.6)
        const cappedFar = Math.min(dFar, dNear + windowDepth)
        newDist = 0.5 * (dNear + cappedFar)
      }
    }

    // 画面中心未命中任何几何体（平移到空处）→ 将可见结构包围盒中心投影到视角中心射线上
    if (newDist === null) {
      const box = new THREE.Box3()
      for (const view of this.views.values()) {
        if (view.group.visible) box.expandByObject(view.group)
      }
      if (!box.isEmpty()) {
        const center = box.getCenter(new THREE.Vector3())
        const proj = center.sub(origin).dot(dir)
        if (proj >= this.controls.minDistance) newDist = proj
      }
    }

    if (newDist === null) return
    newDist = Math.min(this.controls.maxDistance, Math.max(this.controls.minDistance, newDist))
    if (Math.abs(newDist - oldDist) < 1e-3) return

    this.controls.target.copy(origin).addScaledVector(dir, newDist)
    if (cam === this.orthoCamera) {
      // 正交模式保持视口缩放比例不变
      this.orthoCamera.zoom = Math.max(0.05, this.orthoCamera.zoom * (newDist / oldDist))
      this.updateOrthoFrustum()
    }
    this.syncCameraPeer()
  }

  /** 阻止浏览器中键按下触发默认自动滚屏，保证中键拖拽平滑平移结构 */
  private onMouseDown = (e: MouseEvent) => {
    if (e.button === 1) e.preventDefault()
  }

  /** 滚轮缩放同样取消书签过渡/巡航（passive：不阻断 OrbitControls） */
  private onCancelCamAnim = () => {
    if (this.camAnim || this.camPath) this.camAnimCancelCount++
    this.camAnim = null
    this.camPath = null
    this.beginInteractiveLod()
    this.scheduleInteractiveLodRestore()
  }

  /** movie 序列播放器用：用户中断相机动画的累计次数 */
  cameraCancelCount(): number {
    return this.camAnimCancelCount
  }

  private onPointerUp = (e: PointerEvent) => {
    // 结束屏幕空间轨迹球拖拽（惯性速度保留由 tick 平滑衰减）
    if (this.trackballActive && (this.trackballPointerId === null || this.trackballPointerId === e.pointerId)) {
      this.trackballActive = false
      if (this.trackballPointerId !== null) {
        try { this.canvas.releasePointerCapture(this.trackballPointerId) } catch { /* ignore */ }
        this.trackballPointerId = null
      }
    }
    // r95：拖拽交互窗口结束（hover 拾取恢复）
    this.pointerDragging = false
    this.scheduleInteractiveLodRestore()
    // 中键/右键平移松手后，立即将旋转中心同步到新的视角中心（滚轮缩放/自动旋转即刻生效）
    if (e.button === 1 || e.button === 2) this.recenterPivotToViewCenter()
    // 橡皮带框选收尾：松手提交选择并清除覆盖层
    if (this.boxSelecting?.active) {
      const bs = this.boxSelecting
      this.boxSelecting = null
      this.clearRubberBand()
      this.controls.enabled = true
      const w = Math.abs(bs.x1 - bs.x0), h = Math.abs(bs.y1 - bs.y0)
      if (w > 8 && h > 8) {
        this.callbacks.onBoxSelect?.({
          x0: Math.min(bs.x0, bs.x1), y0: Math.min(bs.y0, bs.y1),
          x1: Math.max(bs.x0, bs.x1), y1: Math.max(bs.y0, bs.y1),
          additive: bs.additive, subtractive: bs.subtractive,
        })
      }
      return
    }
    const dx = e.clientX - this.downPos.x
    const dy = e.clientY - this.downPos.y
    const dt = performance.now() - this.downPos.t
    if (Math.hypot(dx, dy) > 6 || dt > 700) return
    if (e.button !== 0) return
    this.ndcFromEvent(e)
    const hit = this.pickAt(this.mouse)
    if (hit) {
      this.callbacks.onPick?.({
        ...hit,
        x: e.clientX,
        y: e.clientY,
        button: 0,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey || e.metaKey,
        metaKey: e.metaKey,
        doubleClick: false,
      }, false)
    } else {
      this.callbacks.onPick?.(null, true)
    }
  }

  private onDoubleClick = (e: MouseEvent) => {
    this.ndcFromEvent(e)
    const hit = this.pickAt(this.mouse)
    if (hit) {
      this.callbacks.onPick?.({
        ...hit,
        x: e.clientX, y: e.clientY, button: 0,
        shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
        doubleClick: true,
      }, false)
    }
  }

  private onContextMenu = (e: MouseEvent) => {
    e.preventDefault()
    this.ndcFromEvent(e)
    const hit = this.pickAt(this.mouse)
    this.callbacks.onContext?.(hit ? { ...hit, x: e.clientX, y: e.clientY, button: 2, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, doubleClick: false } : null, e.clientX, e.clientY)
  }

  // ---------- 拾取 ----------

  private collectPickables() {
    if (this.pickablesCache) return this.pickablesCache
    const out: { obj: THREE.Object3D; pick: Pickable; structureId: string }[] = []
    for (const [id, view] of this.views) {
      if (!view.group.visible) continue
      for (const rv of view.reps.values()) {
        // r63-fix-c #1：rep 级可见性参与拾取——three Raycaster.intersect 不检查 visible，
        // 隐藏 rep 的网格若留在列表中仍可 hover/点选/框选（与 rayRender markShadowCasters 的写法对齐）
        if (!rv.build.group.visible) continue
        for (const p of rv.build.pickables) {
          if (p.mesh.visible !== false) out.push({ obj: p.mesh, pick: p, structureId: id })
        }
      }
    }
    this.pickablesCache = out
    return out
  }

  /** 橡皮带覆盖框 DOM 更新（拖拽中每 move 调用） */
  private updateRubberBand() {
    const bs = this.boxSelecting
    if (!bs?.active) return
    if (!this.rubberBandEl) {
      const el = document.createElement('div')
      el.style.cssText = 'position:fixed;pointer-events:none;z-index:40;border:1.5px solid rgba(20,148,132,0.9);background:rgba(20,148,132,0.12);border-radius:3px;mix-blend-mode:normal;'
      document.body.appendChild(el)
      this.rubberBandEl = el
    }
    const rect = this.canvas.getBoundingClientRect()
    const x = Math.min(bs.x0, bs.x1) - rect.left
    const y = Math.min(bs.y0, bs.y1) - rect.top
    const w = Math.abs(bs.x1 - bs.x0), h = Math.abs(bs.y1 - bs.y0)
    const el = this.rubberBandEl
    el.style.display = 'block'
    el.style.left = `${x}px`
    el.style.top = `${y}px`
    el.style.width = `${w}px`
    el.style.height = `${h}px`
    el.style.borderColor = bs.subtractive ? 'rgba(220,80,80,0.9)' : bs.additive ? 'rgba(60,140,220,0.9)' : 'rgba(20,148,132,0.9)'
    el.style.background = bs.subtractive ? 'rgba(220,80,80,0.10)' : bs.additive ? 'rgba(60,140,220,0.08)' : 'rgba(20,148,132,0.12)'
  }

  private clearRubberBand() {
    if (this.rubberBandEl) {
      this.rubberBandEl.remove()
      this.rubberBandEl = null
    }
  }

  /** 矩形框选拾取：返回框内可见原子（按各 rep 的拾取几何投影到屏幕像素判定） */
  pickInRect(px0: number, py0: number, px1: number, py1: number): { structureId: string; atomIdx: number }[] {
    const rect = this.canvas.getBoundingClientRect()
    const list = this.collectPickables()
    const out: { structureId: string; atomIdx: number }[] = []
    if (!list.length) return out
    // 相机矩阵（世界→屏幕像素）
    this.activeCamera.updateMatrixWorld()
    const projScreen = new THREE.Matrix4().multiplyMatrices(this.activeCamera.projectionMatrix, this.activeCamera.matrixWorldInverse)
    const v = new THREE.Vector3()
    for (const entry of list) {
      const data = dataRegistry.get(entry.structureId)
      if (!data) continue
      const { pick } = entry
      const pos = data.atoms.positions
      // 各 rep 可拾取的原子集：spheres/cylinders→atomMap；lines→lineAtomMap；cartoon/surface→残基代表原子
      let atomIdxs: Iterable<number>
      if (pick.kind === 'spheres' || pick.kind === 'cylinders') {
        atomIdxs = pick.atomMap ? Array.from(new Set(Array.from(pick.atomMap))) : []
      } else if (pick.kind === 'lines') {
        atomIdxs = pick.lineAtomMap ? Array.from(new Set(Array.from(pick.lineAtomMap))) : []
      } else {
        // cartoon/surface：按残基代表原子（CA 优先）判定——与点选语义一致
        const resSet = new Set<number>()
        const reps: number[] = []
        if (pick.kind === 'cartoon' && pick.resAttr) {
          const geo = (pick.mesh as THREE.Mesh).geometry
          const attr = geo.getAttribute(pick.resAttr)
          if (attr) for (let i = 0; i < attr.count; i++) resSet.add(Math.round(attr.getX(i)))
        }
        for (const ri of resSet) {
          const r = data.residues[ri]
          if (!r) continue
          let rep = r.start
          for (let i = r.start; i < r.end; i++) if (data.atoms.names[i] === 'CA') { rep = i; break }
          reps.push(rep)
        }
        atomIdxs = reps
      }
      for (const ai of atomIdxs) {
        v.set(pos[ai * 3], pos[ai * 3 + 1], pos[ai * 3 + 2])
        v.applyMatrix4(projScreen)
        if (v.z < -0.05 || v.z > 1) continue // 相机后方 / 裁剪外
        // px0..px1 是视口客户区坐标（clientX/clientY 同系）——先减 rect 原点再比对
        const sx = (v.x * 0.5 + 0.5) * rect.width
        const sy = (-v.y * 0.5 + 0.5) * rect.height
        if (sx >= px0 - rect.left && sx <= px1 - rect.left && sy >= py0 - rect.top && sy <= py1 - rect.top) out.push({ structureId: entry.structureId, atomIdx: ai })
      }
    }
    return out
  }

  private pickAt(ndc: THREE.Vector2): { structureId: string; atomIdx: number; residueIdx: number } | null {
    const list = this.collectPickables()
    if (!list.length) return null
    this.raycaster.setFromCamera(ndc, this.activeCamera)
    this.raycaster.params.Line = { threshold: 0.35 }
    const regularObjs: THREE.Object3D[] = []
    let bestImpostor: { structureId: string; atomIdx: number; residueIdx: number; distance: number } | null = null
    for (const item of list) {
      const impPick = item.obj.userData?.impostorPick as { centers: Float32Array; radii: Float32Array; atomMap: Int32Array } | undefined
      if (impPick) {
        const data = dataRegistry.get(item.structureId)
        if (!data) continue
        const invMat = new THREE.Matrix4().copy(item.obj.matrixWorld).invert()
        const localRay = this.raycaster.ray.clone().applyMatrix4(invMat)
        const ih = pickSphereImpostorRay(localRay.origin, localRay.direction, impPick.centers, impPick.radii, impPick.atomMap)
        if (ih && (!bestImpostor || ih.distance < bestImpostor.distance)) {
          bestImpostor = { structureId: item.structureId, atomIdx: ih.atomIdx, residueIdx: data.atomResidue[ih.atomIdx], distance: ih.distance }
        }
      } else {
        regularObjs.push(item.obj)
      }
    }
    const hits = regularObjs.length ? this.raycaster.intersectObjects(regularObjs, false) : []
    for (const hit of hits) {
      if (bestImpostor && bestImpostor.distance <= hit.distance) {
        return { structureId: bestImpostor.structureId, atomIdx: bestImpostor.atomIdx, residueIdx: bestImpostor.residueIdx }
      }
      const entry = list.find(l => l.obj === hit.object)
      if (!entry) continue
      const data = dataRegistry.get(entry.structureId)
      if (!data) continue
      const { pick } = entry
      if (pick.kind === 'spheres' || pick.kind === 'cylinders') {
        const iid = hit.instanceId
        if (iid === undefined || !pick.atomMap) continue
        const atomIdx = pick.atomMap[iid]
        if (atomIdx === undefined) continue
        return { structureId: entry.structureId, atomIdx, residueIdx: data.atomResidue[atomIdx] }
      }
      if (pick.kind === 'lines') {
        const vi = hit.index
        if (vi === undefined || !pick.lineAtomMap) continue
        const atomIdx = pick.lineAtomMap[vi]
        if (atomIdx === undefined) continue
        return { structureId: entry.structureId, atomIdx, residueIdx: data.atomResidue[atomIdx] }
      }
      if (pick.kind === 'cartoon') {
        const face = hit.face
        if (!face || !pick.resAttr) continue
        const geo = (hit.object as THREE.Mesh).geometry
        const attr = geo.getAttribute(pick.resAttr)
        if (!attr) continue
        const resIdx = Math.round(attr.getX(face.a))
        const r = data.residues[resIdx]
        if (!r) continue
        // 代表原子：CA 优先
        let rep = r.start
        for (let i = r.start; i < r.end; i++) if (data.atoms.names[i] === 'CA') { rep = i; break }
        return { structureId: entry.structureId, atomIdx: rep, residueIdx: resIdx }
      }
      if (pick.kind === 'surface') {
        const pt = hit.point
        const cand = data.grid.queryRadius(pt.x, pt.y, pt.z, 4.5, data.atoms.positions)
        if (!cand.length) continue
        let best = cand[0], bd = Infinity
        for (const c of cand) {
          const d = (data.atoms.positions[c * 3] - pt.x) ** 2 + (data.atoms.positions[c * 3 + 1] - pt.y) ** 2 + (data.atoms.positions[c * 3 + 2] - pt.z) ** 2
          if (d < bd) { bd = d; best = c }
        }
        return { structureId: entry.structureId, atomIdx: best, residueIdx: data.atomResidue[best] }
      }
    }
    if (bestImpostor) {
      return { structureId: bestImpostor.structureId, atomIdx: bestImpostor.atomIdx, residueIdx: bestImpostor.residueIdx }
    }
    return null
  }

  // ---------- 同步 ----------

  sync(state: {
    structures: StructureEntry[]
    activeId: string | null
    selection: { structureId: string | null; indices: number[]; rev: number }
    labels: AtomLabel[]
    measurements: Measurement[]
    measurePicks: { structureId: string; atoms: number[] } | null
    settings: Settings
    hbondScope: { structureId: string; indices: number[]; rev: number } | null
  }) {
    this.applySettings(state.settings)
    const filtersKey = `${state.settings.hideHydrogens}|${state.settings.hideWater}|${state.settings.quality}`

    const seen = new Set<string>()
    for (const entry of state.structures) {
      const data = dataRegistry.get(entry.id)
      if (!data) continue
      seen.add(entry.id)
      let view = this.views.get(entry.id)
      if (!view) {
        view = {
          group: new THREE.Group(),
          reps: new Map(),
          repContainer: new THREE.Group(),
          highlight: null,
          preview: null,
          selectionRev: -1,
          labelGroup: new THREE.Group(),
          labelsKey: '',
          symKey: '',
          buildSeq: 0,
        }
        view.group.add(view.repContainer)
        view.group.add(view.labelGroup)
        this.scene.add(view.group)
        this.views.set(entry.id, view)
      }
      // r59-a1 #1 修复：可见性翻转必须使拾取缓存失效（three Raycaster 不查 visible——
      // 旧版眼睛关闭后鼠标仍能命中不可见原子并触发 setActive 切换）
      if (view.group.visible !== entry.visible) this.pickablesCache = null
      view.group.visible = entry.visible
      // 重建变化的 rep
      const repIds = new Set(entry.reps.map(r => r.id))
      for (const [repId, rv] of view.reps) {
        if (!repIds.has(repId)) {
          view.repContainer.remove(rv.build.group)
          rv.build.dispose()
          view.reps.delete(repId)
          this.pickablesCache = null
        }
      }
      for (const rep of entry.reps) {
        const existing = view.reps.get(rep.id)
        if (existing) {
          // r99-f1：哈希并入 colorRev（着色级）；rev 保留（几何级：hiddenChains/
          // recomputeSS/resetTransform/会话·场景恢复仍 bump rev 须全体重建）；
          // repsRev 不入哈希——rep 对象自身在哈希内，单 rep 变更天然只失效本 rep
          const fullHash = JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)])
          if (existing.hash === fullHash) continue
          // r59-a1 #7 修复：纯 rep.visible 翻转不重建几何（surface/cartoon 秒级重建代价）——
          // 剔除 visible 字段比对，一致则直接切 build.group.visible（不触发秒级重建）
          const repNoVis = JSON.stringify([{ ...rep, visible: 0 }, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)]).replace('"visible":0', '"visible":X')
          const existNoVis = existing.hash.replace(/"visible":(?:true|false)/, '"visible":X')
          if (repNoVis === existNoVis) {
            if (existing.build.group.visible !== rep.visible) {
              existing.build.group.visible = rep.visible
              existing.hash = fullHash
              this.pickablesCache = null
            }
            continue
          }
        }
        // r99-f1：哈希与 sync() 侧保持一致（rev + colorRev + filtersKey + r99-main dynSelKey）
        const hash = JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)])
        if (existing) {
          view.repContainer.remove(existing.build.group)
          existing.build.dispose()
          view.reps.delete(rep.id)
        }
        this.buildRep(entry, rep, data, view, state.settings, filtersKey)
      }
      // 高亮
      if (state.selection.structureId === entry.id && state.selection.rev !== view.selectionRev) {
        view.selectionRev = state.selection.rev
        this.updateHighlight(view, data, state.selection.indices)
      } else if (state.selection.structureId !== entry.id && view.highlight) {
        view.highlight.visible = false
      }
      // 对称伴侣（symmetry 命令/面板）：rep 构建完成后再检查（恢复会话时 reps 晚于 updateSymmetry 就绪）
      const symRadius = entry.symmetry?.radius ?? 0
      const symGroup = this.symmetryGroups.get(entry.id)
      if (symRadius > 0) {
        // r99-f1：symKey 改挂 view.buildSeq（本帧上方 rep 重建循环已自增）——
        // 覆盖 rev/colorRev/repsRev 及一切直调重建来源，防止克隆引用已 dispose 几何
        const wantKey = `${view.buildSeq}|${entry.reps.map(r => r.id + (r.visible ? '1' : '0')).join(',')}|${symRadius}|${filtersKey}`
        if (!symGroup || symGroup.userData.symKey !== wantKey) {
          this.rebuildSymmetry(entry, data, view, wantKey, symRadius)
        }
      } else if (symGroup) {
        view.group.remove(symGroup)
        this.symmetryGroups.delete(entry.id)
        this.pickablesCache = null
      }
    }
    // 移除消失的结构
    for (const [id, view] of this.views) {
      if (!seen.has(id)) {
        // 若移除的结构正在播放 ensemble，先停止（坐标停在最后一帧→统一失效派生缓存；
        // flush 持 data 引用，结构已出 registry 也能重建，撤销关闭快照拿到的是一致的 grid）
        if (useEnsembleStore.getState().structureId === id) {
          this.ensemblePlay = null
          this.flushEnsembleCaches()
          const es = useEnsembleStore.getState()
          es.setPlaying(false)
          es.setTarget(null, 0)
        }
        this.scene.remove(view.group)
        for (const rv of view.reps.values()) rv.build.dispose()
        if (view.highlight) { this.disposeSelectionOverlay(view.highlight); view.highlight = null }
        if (view.preview) { this.disposeSelectionOverlay(view.preview); view.preview = null }
        this.views.delete(id)
        this.symmetryGroups.delete(id)
        this.hbondCache.delete(id)
        this.hbondPending.delete(id)
        this.hbondLastReq.delete(id)
        // r98-f1：复合键后按 id 前缀清全部在飞类型（full/buried/xburied）
        for (const pk of [...this.sasaPending.keys()]) {
          if (pk.startsWith(id + '|')) this.sasaPending.delete(pk)
        }
        // r98：repAtomCache 只 set 不 delete——长会话反复载删单调增长（GC 无法回收，
        // registry 已断链但缓存仍持 Int32Array 引用）
        this.repAtomCache.delete(id)
        if (this.pendingSasaBake === id) this.pendingSasaBake = null
        // SASA 结果归属结构被移除 → 清空面板数据
        const ss = useSasaStore.getState()
        if (ss.structureId === id || ss.buried?.structureId === id) ss.clear()
        this.pickablesCache = null
        // 接触分析归属结构被移除 → 清空连线与结果
        const cs = useContactStore.getState()
        if (cs.structureId === id || cs.cross?.idA === id || cs.cross?.idB === id) {
          cs.clear()
          this.updateContacts()
        }
        // 孔道剖面归属结构被移除 → 清空环带与剖面卡
        if (usePoreStore.getState().result?.structureId === id) {
          usePoreStore.getState().clear()
          this.updatePore()
        }
      }
    }
    // v7.0-C：同步 WebGL2 Sphere Impostor 实时激活状态至 StatusBar
    this.syncImpostorRuntime()
    // 晶胞盒（show cell）
    this.updateCellBox(state)
    // 脂双层板（membrane 命令：键控重建）
    this.updateMembrane(state)
    // 标签（r98：键并入结构可见性 + 隐藏链签名——隐藏结构期间在结构 B 上增删标签
    // 会触发重建并跳过隐藏视图的绘制，若键不含可见性，重新显示时标签永久丢失）
    const labelsKey = state.labels.map(l => l.id + l.atomIdx).join(',') + '#' + state.labels.length
      + '@' + state.structures.map(s => s.id + (s.visible ? 'v' : 'h') + (s.hiddenChains?.length ? 'c' + s.hiddenChains.join('.') : '')).join('|')
    if (labelsKey !== this.lastLabelsKey) {
      this.lastLabelsKey = labelsKey
      this.updateLabels(state.labels)
    }
    // 测量
    const measureKey = state.measurements.map(m => m.id).join(',') + '#' + state.measurements.length
    if (measureKey !== this.lastMeasureKey) {
      this.lastMeasureKey = measureKey
      this.updateMeasurements(state.measurements)
    }
    const picksKey = state.measurePicks ? state.measurePicks.structureId + state.measurePicks.atoms.join(',') : ''
    if (picksKey !== this.lastPicksKey) {
      this.lastPicksKey = picksKey
      this.updatePickMarkers(state.measurePicks)
    }
    // 氢键网络（key 含背景色：氢键颜色随背景亮度自适应需重渲）
    // r99-f1 D：selection 分量条件化——hbondSelOnly=false 且无 hbondScope 时
    // selection 完全不参与氢键渲染输出（updateHBonds 的范围过滤三分支全部不触发），
    // 但旧键无条件并入 selection.structureId/rev → 每次点击/框选触发全量虚线
    // dispose+重建。仅在分量真正影响输出时并入（hbondSelOnly=true 或烘焙范围
    // 在场时保持旧口径——后者的过滤虽不用 selection，维持保守不缩窄）
    const selInHbondKey = state.settings.hbondSelOnly || !!state.hbondScope
    const hbondKey = [
      state.settings.showHBonds, state.settings.hbondMaxDist, state.settings.hbondIncludeWater,
      state.settings.hbondSelOnly, state.settings.hideWater, state.settings.background,
      state.structures.filter(s => s.visible).map(s => s.id).join('|'),
      // r59-a1 #2 修复：链显隐签名（isolate / chains hide 后虚线重渲——旧版悬空指向已隐藏链原子）
      state.structures.map(s => `${s.id}:${(s.hiddenChains ?? []).join(',')}`).join('|'),
      selInHbondKey ? `${state.selection.structureId}:${state.selection.rev}` : '-',
      state.hbondScope ? state.hbondScope.structureId + ':' + state.hbondScope.rev : '-',
    ].join('#')
    if (hbondKey !== this.lastHbondKey) {
      this.lastHbondKey = hbondKey
      this.updateHBonds(state)
    }
    this.hasContent = this.views.size > 0
  }

  /** 氢键网络检测与虚线渲染（大结构经 Web Worker 异步）；全局网络仅虚线，
   *  端点球仅选择集范围（hbondSelOnly）时显示 */
  private updateHBonds(state: Parameters<MolEngine['sync']>[0]) {
    this.lastHbondState = state
    // 清空旧渲染
    for (const child of [...this.hbondGroup.children]) {
      this.hbondGroup.remove(child)
      const any = child as THREE.LineSegments & THREE.Mesh
      any.geometry?.dispose()
      const mat = any.material as THREE.Material | THREE.Material[] | undefined
      if (mat) (Array.isArray(mat) ? mat : [mat]).forEach(m => m.dispose())
    }
    const s = state.settings
    if (!s.showHBonds) {
      this.hbondPending.clear()
      useHBondStore.getState().setStats(0, 0, false)
      useHBondStore.getState().setComputing(false)
      useHBondStore.getState().setPairs([])
      return
    }
    let total = 0, waterTotal = 0
    // 活动结构的残基对汇总（分析面板表格）
    const activeId = useMolStore.getState().activeId
    const pairMap = new Map<string, { donorRes: number; acceptorRes: number; minDist: number; count: number }>()
    for (const entry of state.structures) {
      if (!entry.visible) continue
      const data = dataRegistry.get(entry.id)
      if (!data) continue
      // 检测缓存。r101：detKey 不含 entry.rev——检测输入只有（坐标 + 两设置），
      // 而 bump rev 的 setChainHidden/dssp/alter(b,q,name)/场景恢复全都不改坐标：
      // 旧键把链显隐这类纯视觉隔离误判为检测失效 → 全量 worker 重检（O(N) 传输）。
      // 真坐标变更（superpose/resetTransform/ensemble 落帧）全部走 rebuildStructureVisuals
      // → 显式 hbondCache.delete 自失效；会话恢复用全新 id 天然无陈旧缓存。
      const detKey = `${s.hbondMaxDist}|${s.hbondIncludeWater}`
      let hbonds: HBond[] | null = null
      const cached = this.hbondCache.get(entry.id)
      if (cached && cached.key === detKey) {
        hbonds = cached.hbonds
      } else if (data.atoms.count >= HBOND_WORKER_MIN_ATOMS && this.requestHBondDetect(entry.id, detKey, data, s)) {
        // 已投递 worker 异步检测：本轮先跳过，结果到达后重渲
        hbonds = null
      } else {
        const detected = detectHBonds(data, {
          maxHeavyDist: s.hbondMaxDist,
          maxDist: Math.min(2.5, s.hbondMaxDist - 1),
          includeWater: s.hbondIncludeWater,
        })
        this.hbondCache.set(entry.id, { key: detKey, hbonds: detected })
        hbonds = detected
      }
      if (!hbonds) continue
      // 范围过滤优先级：hbondScope（hbonds in <表达式> 烘焙，不随 deselect 清除）>
      // 仅选择集模式（实时跟随 selection）> 全结构网络。虚线与端点球同范围。
      let scoped = false
      const baked = state.hbondScope
      if (baked && baked.structureId === entry.id && baked.indices.length > 0) {
        const scope = new Set(baked.indices)
        hbonds = hbonds.filter(hb => scope.has(hb.donor) || scope.has(hb.acceptor))
        scoped = true
      } else if (baked && baked.structureId === entry.id) {
        continue // 结构被点名但范围空（清除中的过渡态）
      } else if (s.hbondSelOnly) {
        if (state.selection.structureId !== entry.id || !state.selection.indices.length) continue
        const sel = new Set(state.selection.indices)
        hbonds = hbonds.filter(hb => sel.has(hb.donor) || sel.has(hb.acceptor))
        scoped = true
      }
      // 链隔离（isolate / chains hide）：端点落在隐藏链组的氢键不渲染——虚线不得悬空指向已隐藏原子
      if (entry.hiddenChains?.length && hbonds.length) {
        const hiddenGroups = new Set(entry.hiddenChains)
        const cg = atomChainGroups(data)
        hbonds = hbonds.filter(hb => !hiddenGroups.has(cg[hb.donor]) && !hiddenGroups.has(cg[hb.acceptor]))
      }
      if (!hbonds.length) {
        continue
      }
      // 上限保护
      const CAP = 8000
      const truncated = hbonds.length > CAP
      const draw = truncated ? hbonds.slice(0, CAP) : hbonds
      // 虚线几何：H...A 或 D...A（颜色随背景亮度自适应保证对比度）
      const hbColor = isLightBackground(s.background) ? HBOND_COLOR_LIGHT : HBOND_COLOR_DARK
      const pos = data.atoms.positions
      const verts: number[] = []
      const endPts: number[] = []
      let waterN = 0
      for (const hb of draw) {
        const from = hb.hydrogen >= 0 ? hb.hydrogen : hb.donor
        verts.push(pos[from * 3], pos[from * 3 + 1], pos[from * 3 + 2])
        verts.push(pos[hb.acceptor * 3], pos[hb.acceptor * 3 + 1], pos[hb.acceptor * 3 + 2])
        endPts.push(from, hb.acceptor)
        if (data.residues[data.atomResidue[hb.donor]].water || data.residues[data.atomResidue[hb.acceptor]].water) waterN++
      }
      // 残基对汇总（仅活动结构——表格与选择/聚焦联动）
      if (entry.id === activeId) {
        for (const hb of draw) {
          const dr = data.atomResidue[hb.donor]
          const ar = data.atomResidue[hb.acceptor]
          const key = `${dr}:${ar}`
          const agg = pairMap.get(key)
          if (agg) {
            if (hb.dist < agg.minDist) agg.minDist = hb.dist
            agg.count++
          } else {
            pairMap.set(key, { donorRes: dr, acceptorRes: ar, minDist: hb.dist, count: 1 })
          }
        }
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
      const mat = new THREE.LineDashedMaterial({
        color: hbColor,
        dashSize: 0.3,
        gapSize: 0.22,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
      })
      const lines = new THREE.LineSegments(geo, mat)
      lines.computeLineDistances()
      lines.renderOrder = 8
      this.hbondGroup.add(lines)
      // 端点小标记（InstancedMesh）：仅范围模式（scope 烘焙或选择集）时显示——全局网络的虚线自身已可追溯，
      // 端点球只会加重视觉重量（用户反馈「绿球堆」）；局部分析时球帮助定位两端原子
      if (scoped && endPts.length > 0) {
        const sphereGeo = new THREE.SphereGeometry(0.12, 8, 6)
        const sphereMat = new THREE.MeshBasicMaterial({ color: hbColor, transparent: true, opacity: 0.5, depthWrite: false })
        const marker = new THREE.InstancedMesh(sphereGeo, sphereMat, endPts.length)
        const m4 = new THREE.Matrix4()
        for (let k = 0; k < endPts.length; k++) {
          const i = endPts[k]
          m4.makeTranslation(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
          marker.setMatrixAt(k, m4)
        }
        marker.instanceMatrix.needsUpdate = true
        marker.renderOrder = 9
        this.hbondGroup.add(marker)
      }
      total += draw.length
      waterTotal += waterN
      if (truncated) useMolStore.getState().appendLog('out', tt({ zh: `氢键数量超过 ${CAP}，已截断显示（共 ${hbonds.length}）`, en: `More than ${CAP} H-bonds — display truncated (${hbonds.length} total)` }))
    }
    useHBondStore.getState().setStats(total, waterTotal, true)
    useHBondStore.getState().setComputing(this.hbondPending.size > 0)
    // 距离最近优先，上限 300 行（表格可用性保护）
    const pairs: HBondPairSummary[] = activeId
      ? [...pairMap.values()]
        .sort((a, b) => a.minDist - b.minDist)
        .slice(0, 300)
        .map(p => ({ ...p, structureId: activeId }))
      : []
    useHBondStore.getState().setPairs(pairs)
  }

  // ---------- 接触界面连线（分析面板触发计算，此处渲染） ----------

  /** 接触上限保护（连线渲染用；检测本身不受限） */
  private static readonly CONTACT_CAP = 4000

  /** 渲染/清除接触连线（颜色按距离插值：近红远琥珀；支持跨结构两套坐标） */
  updateContacts() {
    // 清空旧渲染
    for (const child of [...this.contactGroup.children]) {
      this.contactGroup.remove(child)
      const any = child as THREE.LineSegments & THREE.Mesh
      any.geometry?.dispose()
      const mat = any.material as THREE.Material | THREE.Material[] | undefined
      if (mat) (Array.isArray(mat) ? mat : [mat]).forEach(m => m.dispose())
    }
    const cs = useContactStore.getState()
    if (!cs.visible) return

    // ---------- 跨结构模式：连线端点取自两个结构各自的坐标 ----------
    if (cs.cross && cs.crossPairs.length) {
      const dataA = dataRegistry.get(cs.cross.idA)
      const dataB = dataRegistry.get(cs.cross.idB)
      if (!dataA || !dataB) return
      const posA = dataA.atoms.positions
      const posB = dataB.atoms.positions
      const draw = cs.crossPairs.length > MolEngine.CONTACT_CAP ? cs.crossPairs.slice(0, MolEngine.CONTACT_CAP) : cs.crossPairs
      if (cs.crossPairs.length > MolEngine.CONTACT_CAP) {
        useMolStore.getState().appendLog('out', tt({ zh: `接触连线超过 ${MolEngine.CONTACT_CAP}，仅渲染最近的 ${MolEngine.CONTACT_CAP} 条（共 ${cs.crossPairs.length} 对）`, en: `More than ${MolEngine.CONTACT_CAP} contact lines — only the nearest ${MolEngine.CONTACT_CAP} rendered (${cs.crossPairs.length} pairs total)` }))
      }
      const verts = new Float32Array(draw.length * 6)
      const cols = new Float32Array(draw.length * 6)
      const endPts: { pos: [number, number, number] }[] = []
      const endCols: number[] = []
      const range = Math.max(0.5, cs.cross.cutoff - 2.5)
      for (let k = 0; k < draw.length; k++) {
        const p = draw[k]
        verts[k * 6] = posA[p.atomA * 3]
        verts[k * 6 + 1] = posA[p.atomA * 3 + 1]
        verts[k * 6 + 2] = posA[p.atomA * 3 + 2]
        verts[k * 6 + 3] = posB[p.atomB * 3]
        verts[k * 6 + 4] = posB[p.atomB * 3 + 1]
        verts[k * 6 + 5] = posB[p.atomB * 3 + 2]
        const t = (p.minDist - 2.5) / range
        const [r, g, b] = contactColor(t)
        for (let v = 0; v < 2; v++) {
          cols[k * 6 + v * 3] = r
          cols[k * 6 + v * 3 + 1] = g
          cols[k * 6 + v * 3 + 2] = b
        }
        endPts.push(
          { pos: [posA[p.atomA * 3], posA[p.atomA * 3 + 1], posA[p.atomA * 3 + 2]] },
          { pos: [posB[p.atomB * 3], posB[p.atomB * 3 + 1], posB[p.atomB * 3 + 2]] },
        )
        endCols.push(r, g, b, r, g, b)
      }
      this.buildContactGeometry(verts, cols, endPts, endCols)
      return
    }

    // ---------- 单结构模式 ----------
    if (!cs.structureId || !cs.pairs.length) return
    const data = dataRegistry.get(cs.structureId)
    if (!data) return
    const pos = data.atoms.positions
    const draw = cs.pairs.length > MolEngine.CONTACT_CAP ? cs.pairs.slice(0, MolEngine.CONTACT_CAP) : cs.pairs
    if (cs.pairs.length > MolEngine.CONTACT_CAP) {
      useMolStore.getState().appendLog('out', tt({ zh: `接触连线超过 ${MolEngine.CONTACT_CAP}，仅渲染最近的 ${MolEngine.CONTACT_CAP} 条（共 ${cs.pairs.length} 对）`, en: `More than ${MolEngine.CONTACT_CAP} contact lines — only the nearest ${MolEngine.CONTACT_CAP} rendered (${cs.pairs.length} pairs total)` }))
    }
    // 顶点色连线（近距离红 → 远距离琥珀）
    const verts = new Float32Array(draw.length * 6)
    const cols = new Float32Array(draw.length * 6)
    const endPts: number[] = []
    const endCols: number[] = []
    const range = Math.max(0.5, cs.cutoff - 2.5)
    for (let k = 0; k < draw.length; k++) {
      const p = draw[k]
      verts[k * 6] = pos[p.atomA * 3]
      verts[k * 6 + 1] = pos[p.atomA * 3 + 1]
      verts[k * 6 + 2] = pos[p.atomA * 3 + 2]
      verts[k * 6 + 3] = pos[p.atomB * 3]
      verts[k * 6 + 4] = pos[p.atomB * 3 + 1]
      verts[k * 6 + 5] = pos[p.atomB * 3 + 2]
      const t = (p.minDist - 2.5) / range
      const [r, g, b] = contactColor(t)
      for (let v = 0; v < 2; v++) {
        cols[k * 6 + v * 3] = r
        cols[k * 6 + v * 3 + 1] = g
        cols[k * 6 + v * 3 + 2] = b
      }
      endPts.push(p.atomA, p.atomB)
      endCols.push(r, g, b, r, g, b)
    }
    this.buildContactGeometry(verts, cols, endPts.map(i => ({ pos: [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] as [number, number, number] })), endCols)
  }

  /** 组装接触连线 + 端点标记（两种模式共用）——虚线（出版惯例：互作用以虚线标示） */
  private buildContactGeometry(verts: Float32Array, cols: Float32Array, endPts: { pos: [number, number, number] }[], endCols: number[]) {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(cols, 3))
    // 虚线：dash/gap 以 Å 计（0.6/0.4 在口袋特写下呈清晰刻度虚线）
    const mat = new THREE.LineDashedMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      dashSize: 0.6,
      gapSize: 0.4,
    })
    const lines = new THREE.LineSegments(geo, mat)
    lines.computeLineDistances() // LineSegments 逐段计算（每段独立起算）
    lines.renderOrder = 7
    this.contactGroup.add(lines)
    // 端点小标记（按各自连线颜色着色）
    const sphereGeo = new THREE.SphereGeometry(0.2, 8, 6)
    const sphereMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false })
    const marker = new THREE.InstancedMesh(sphereGeo, sphereMat, endPts.length)
    const m4 = new THREE.Matrix4()
    const colorAttr = new THREE.InstancedBufferAttribute(new Float32Array(endCols), 3)
    for (let k = 0; k < endPts.length; k++) {
      m4.makeTranslation(endPts[k].pos[0], endPts[k].pos[1], endPts[k].pos[2])
      marker.setMatrixAt(k, m4)
    }
    marker.instanceMatrix.needsUpdate = true
    marker.instanceColor = colorAttr
    colorAttr.needsUpdate = true
    marker.renderOrder = 9
    this.contactGroup.add(marker)
  }

  // ---------- 孔道剖面环带 + 脂双层板（r72：计算在 pore.ts，引擎仅渲染） ----------

  /** 清空组（几何/材质逐一释放，与 updateContacts 同模式） */
  private clearGroupChildren(group: THREE.Group) {
    for (const child of [...group.children]) {
      group.remove(child)
      const any = child as THREE.LineSegments & THREE.Mesh
      any.geometry?.dispose()
      const mat = any.material as THREE.Material | THREE.Material[] | undefined
      if (mat) (Array.isArray(mat) ? mat : [mat]).forEach(m => m.dispose())
    }
  }

  /**
   * 孔道剖面环带（HOLE 式）：全部采样环合并为单 LineSegments（顶点色：红=过窄/
   * 绿=可过/蓝=宽敞，一次 draw call）+ 轴向虚线 + 收缩点细环面（Torus 突出标记）。
   * r99：三层 depthTest 全关——「嵌在孔内被前壁遮挡」的旧设计在实测中破产：大四聚体
   * （9PB6 TRPM8，59064 原子）不透明卡通下环带可见像素仅 0.05%，用户主诉「通道没有
   * 画在 3D 结构中」。改为 X 光叠加层语义（与标签/高亮边/拾取标记同惯例）：环带穿透
   * 蛋白全栈可见，侧视即 HOLE 剖面图式的红绿蓝阶梯，顶视呈同心环——分析可读性优先。
   */
  updatePore() {
    this.clearGroupChildren(this.poreGroup)
    const ps = usePoreStore.getState()
    if (!ps.result || !ps.visible) return
    const { origin, dir, samples, maxR, constriction, tMin, tMax } = ps.result
    const style = ps.style ?? 'both'
    // 正交标架：u ⟂ v ⟂ dir（环所在平面）
    const d = new THREE.Vector3(dir[0], dir[1], dir[2])
    const up = Math.abs(d.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const u = new THREE.Vector3().crossVectors(d, up).normalize()
    const v = new THREE.Vector3().crossVectors(d, u).normalize()
    const SEG = 48
    const tmp = new THREE.Color()

    // 1. 3D 半透明三维孔道管面（Lofted Mesh，红/绿/蓝平滑顶点着色，对标 HOLE / ChimeraX）
    if ((style === 'surface' || style === 'both') && samples.length >= 2) {
      const nS = samples.length
      const stride = SEG + 1
      const positions = new Float32Array(nS * stride * 3)
      const colors = new Float32Array(nS * stride * 3)
      const indices: number[] = []
      for (let i = 0; i < nS; i++) {
        const s = samples[i]
        const rr = Math.max(0.08, Math.min(s.r, maxR))
        tmp.set(poreZoneColor(s.r))
        const cx = origin[0] + dir[0] * s.t
        const cy = origin[1] + dir[1] * s.t
        const cz = origin[2] + dir[2] * s.t
        for (let k = 0; k <= SEG; k++) {
          const ang = (k / SEG) * Math.PI * 2
          const ca = Math.cos(ang), sa = Math.sin(ang)
          const idx = (i * stride + k) * 3
          positions[idx] = cx + (u.x * ca + v.x * sa) * rr
          positions[idx + 1] = cy + (u.y * ca + v.y * sa) * rr
          positions[idx + 2] = cz + (u.z * ca + v.z * sa) * rr
          colors[idx] = tmp.r
          colors[idx + 1] = tmp.g
          colors[idx + 2] = tmp.b
        }
      }
      for (let i = 0; i < nS - 1; i++) {
        for (let k = 0; k < SEG; k++) {
          const a = i * stride + k
          const b = a + 1
          const c = (i + 1) * stride + k
          const e = c + 1
          indices.push(a, c, b, b, c, e)
        }
      }
      const tubeGeo = new THREE.BufferGeometry()
      tubeGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
      tubeGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
      tubeGeo.setIndex(indices)
      tubeGeo.computeVertexNormals()
      const tubeMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        transparent: true,
        opacity: style === 'both' ? 0.42 : 0.62,
        roughness: 0.32,
        metalness: 0.05,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
      const tube = new THREE.Mesh(tubeGeo, tubeMat)
      tube.renderOrder = 7
      this.poreGroup.add(tube)
    }

    // 2. 经典 HOLE 剖面环带（Wireframe Rings）
    if (style === 'rings' || style === 'both') {
      const verts: number[] = []
      const cols: number[] = []
      for (const s of samples) {
        const rr = Math.max(0.05, Math.min(s.r, maxR))
        tmp.set(poreZoneColor(s.r))
        const cx = origin[0] + dir[0] * s.t
        const cy = origin[1] + dir[1] * s.t
        const cz = origin[2] + dir[2] * s.t
        for (let k = 0; k < SEG; k++) {
          const a0 = (k / SEG) * Math.PI * 2
          const a1 = ((k + 1) / SEG) * Math.PI * 2
          verts.push(
            cx + (u.x * Math.cos(a0) + v.x * Math.sin(a0)) * rr,
            cy + (u.y * Math.cos(a0) + v.y * Math.sin(a0)) * rr,
            cz + (u.z * Math.cos(a0) + v.z * Math.sin(a0)) * rr,
            cx + (u.x * Math.cos(a1) + v.x * Math.sin(a1)) * rr,
            cy + (u.y * Math.cos(a1) + v.y * Math.sin(a1)) * rr,
            cz + (u.z * Math.cos(a1) + v.z * Math.sin(a1)) * rr,
          )
          cols.push(tmp.r, tmp.g, tmp.b, tmp.r, tmp.g, tmp.b)
        }
      }
      const ringGeo = new THREE.BufferGeometry()
      ringGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3))
      ringGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cols), 3))
      const ringMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: style === 'both' ? 0.65 : 0.92,
        depthWrite: false,
        depthTest: style === 'both',
      })
      const rings = new THREE.LineSegments(ringGeo, ringMat)
      rings.renderOrder = 8
      this.poreGroup.add(rings)
    }

    // 3. 通道主轴虚线（两端外延 6Å）
    const axGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(origin[0] + dir[0] * (tMin - 6), origin[1] + dir[1] * (tMin - 6), origin[2] + dir[2] * (tMin - 6)),
      new THREE.Vector3(origin[0] + dir[0] * (tMax + 6), origin[1] + dir[1] * (tMax + 6), origin[2] + dir[2] * (tMax + 6)),
    ])
    const axMat = new THREE.LineDashedMaterial({ color: 0x64748b, transparent: true, opacity: 0.6, dashSize: 1.2, gapSize: 0.8, depthTest: false })
    const axis = new THREE.Line(axGeo, axMat)
    axis.computeLineDistances()
    axis.renderOrder = 8
    this.poreGroup.add(axis)

    // 4. 收缩点细环面（Torus：半径过小时抬到 0.4 保可见；红色强调）
    const rc = Math.max(constriction.r, 0.4)
    const torGeo = new THREE.TorusGeometry(rc, 0.16, 12, 64)
    const torMat = new THREE.MeshBasicMaterial({ color: 0xdc2626, side: THREE.DoubleSide, transparent: true, opacity: 0.95, depthTest: false })
    const torus = new THREE.Mesh(torGeo, torMat)
    torus.position.set(origin[0] + dir[0] * constriction.t, origin[1] + dir[1] * constriction.t, origin[2] + dir[2] * constriction.t)
    torus.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), d)
    torus.renderOrder = 9
    this.poreGroup.add(torus)
  }

  /** V5-B：获取当前已渲染的 3D 突变叠加层列表（供 mutate save 导出突变体 PDB） */
  getMutantOverlays() {
    return this.currentMutantOverlays
  }

  /**
   * V4-B / V5-B：原位单点或多点组合突变 3D 侧链叠加预览（mutate 命令）。
   * 将突变体最优 χ1 旋转异构体侧链重原子与共价键以半透明品红/元素色球棍叠加在原生位点，
   * 并用红色/琥珀色虚线标出空间碰撞原子对（depthTest=false，包埋口袋内亦清晰可见）。
   */
  setMutantOverlay(overlayInput: MutantOverlayItem | MutantOverlayItem[] | null) {
    this.clearGroupChildren(this.mutantGroup)
    if (!overlayInput) {
      this.currentMutantOverlays = []
      return
    }
    const overlays = Array.isArray(overlayInput) ? overlayInput : [overlayInput]
    this.currentMutantOverlays = overlays
    if (overlays.length > 0) populateMutantOverlay(this.mutantGroup, overlays)
  }

  /** 兼容显式触发单帧重绘的调用点（tick 循环已持续驱动渲染） */
  private renderOnce(): void {
    // 连续 rAF tick 循环会自动渲染下一帧
  }

  /** 渲染口袋水分子桥连氢键与金属配位几何 3D 叠加层 */
  setWaterMetalOverlay(overlay: WaterMetalOverlayData | null): void {
    this.clearGroupChildren(this.waterMetalGroup)
    if (overlay) populateWaterMetalOverlay(this.waterMetalGroup, overlay)
    this.renderOnce()
  }

  /** 渲染分子对接当前选中位姿的 3D 球棍模型 + 氢键/碰撞虚线 */
  setDockingPoseOverlay(pose: DockingPoseOverlayData | null): void {
    this.clearGroupChildren(this.dockingGroup)
    if (pose && pose.atoms.length > 0) populateDockingPoseOverlay(this.dockingGroup, pose)
    this.renderOnce()
  }

  /** 渲染 N/O-糖基化标准 SNFG 3D 几何符号（蓝立方体/绿球/红锥/紫八面体）与糖苷键连接柱 */
  setGlycanOverlay(overlay: GlycanOverlayData | null): void {
    this.clearGroupChildren(this.glycanGroup)
    if (overlay && overlay.nodes.length > 0) populateGlycanOverlay(this.glycanGroup, overlay)
    this.renderOnce()
  }

  /** 渲染 Cryo-EM 逐残基 Q-score 悬空侧链/低拟合异常球与未建模正残差密度峰提示球 */
  setQScoreOverlay(overlay: QScoreOverlayData | null): void {
    this.clearGroupChildren(this.qscoreGroup)
    if (overlay && (overlay.outliers.length > 0 || overlay.peaks.length > 0)) {
      populateQScoreOverlay(this.qscoreGroup, overlay)
    }
    this.renderOnce()
  }

  /** v6.2-B：单 WebGL 上下文 setScissor 左右卷帘对比（左侧 Base A / 右侧 Head B） */
  setSwipeCompare(cfg: { baseId: string; headId: string; split: number } | null): void {
    this.swipeCompare = cfg
      ? {
          baseId: cfg.baseId,
          headId: cfg.headId,
          split: Math.max(0.05, Math.min(0.95, cfg.split)),
        }
      : null
    this.renderOnce()
  }

  /**
   * 渲染全模型空间碰撞 3D 标示（MolProbity 风格：虚线连接碰撞原子对 + 中点垂直于连线的红/橙重叠环）。
   * 传入 null 或空数组即清除；上限取前 150 对最严重碰撞确保交互流畅。
   */
  setClashOverlay(clashes: Array<{ a: [number, number, number]; b: [number, number, number]; severe: boolean; overlap?: number }> | null): void {
    this.clearGroupChildren(this.clashGroup)
    if (!clashes || clashes.length === 0) {
      this.renderOnce()
      return
    }
    const cap = Math.min(clashes.length, 150)
    const zAxis = new THREE.Vector3(0, 0, 1)
    for (let i = 0; i < cap; i++) {
      const cl = clashes[i]
      const va = new THREE.Vector3(cl.a[0], cl.a[1], cl.a[2])
      const vb = new THREE.Vector3(cl.b[0], cl.b[1], cl.b[2])
      const color = cl.severe ? 0xef4444 : 0xf97316

      // 1. 碰撞虚线
      const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
      const lineMat = new THREE.LineDashedMaterial({
        color,
        transparent: true,
        opacity: cl.severe ? 0.95 : 0.78,
        dashSize: 0.2,
        gapSize: 0.12,
        depthTest: false,
      })
      const line = new THREE.Line(lineGeo, lineMat)
      line.computeLineDistances()
      line.renderOrder = 9
      this.clashGroup.add(line)

      // 2. 重叠中点 MolProbity 风格碰撞环（垂直于 a→b 向量，半径随 overlap 缩放）
      const dir = new THREE.Vector3().subVectors(vb, va)
      const len = dir.length()
      if (len > 1e-4) {
        const ov = cl.overlap ?? (cl.severe ? 0.65 : 0.45)
        const ringR = Math.max(0.28, Math.min(0.75, 0.25 + ov * 0.55))
        const torusGeo = new THREE.TorusGeometry(ringR, cl.severe ? 0.065 : 0.048, 8, 18)
        const torusMat = new THREE.MeshStandardMaterial({
          color,
          emissive: color,
          emissiveIntensity: cl.severe ? 0.45 : 0.25,
          roughness: 0.35,
          metalness: 0.05,
          transparent: true,
          opacity: cl.severe ? 0.88 : 0.72,
        })
        const ring = new THREE.Mesh(torusGeo, torusMat)
        ring.position.addVectors(va, vb).multiplyScalar(0.5)
        ring.quaternion.setFromUnitVectors(zAxis, dir.normalize())
        ring.renderOrder = 9
        this.clashGroup.add(ring)
      }
    }
    this.renderOnce()
  }

  /**
   * 渲染全蛋白稳定化相互作用网络 3D 叠加层：
   * - disulfide（二硫键）：金黄色实心共价圆柱 + 端点球
   * - salt_bridge（盐桥）：紫色虚线 + 带电端点小球
   * - pi_stack（π-π 堆积）：青色虚线 + 芳香环心球
   * 传入 null 或空数组即清除；上限取前 300 条确保大复合物交互流畅。
   */
  setInteractionNetOverlay(
    items: Array<{
      type: 'disulfide' | 'salt_bridge' | 'pi_stack'
      scope: 'intra' | 'inter'
      posA: [number, number, number]
      posB: [number, number, number]
    }> | null,
  ): void {
    this.clearGroupChildren(this.interactionNetGroup)
    if (!items || items.length === 0) {
      this.renderOnce()
      return
    }
    const cap = Math.min(items.length, 300)
    const yAxis = new THREE.Vector3(0, 1, 0)
    for (let i = 0; i < cap; i++) {
      const it = items[i]
      const va = new THREE.Vector3(it.posA[0], it.posA[1], it.posA[2])
      const vb = new THREE.Vector3(it.posB[0], it.posB[1], it.posB[2])
      const dir = new THREE.Vector3().subVectors(vb, va)
      const len = dir.length()
      if (len < 1e-4) continue
      const isInter = it.scope === 'inter'

      if (it.type === 'disulfide') {
        const col = 0xeab308
        const cylGeo = new THREE.CylinderGeometry(isInter ? 0.14 : 0.11, isInter ? 0.14 : 0.11, len, 10, 1)
        const cylMat = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: isInter ? 0.35 : 0.2,
          roughness: 0.32,
          metalness: 0.12,
        })
        const cyl = new THREE.Mesh(cylGeo, cylMat)
        cyl.position.addVectors(va, vb).multiplyScalar(0.5)
        cyl.quaternion.setFromUnitVectors(yAxis, dir.clone().normalize())
        cyl.renderOrder = 8
        this.interactionNetGroup.add(cyl)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.18 : 0.14, 10, 8)
        const spMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.35, metalness: 0.1 })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      } else if (it.type === 'salt_bridge') {
        const col = isInter ? 0xc026d3 : 0xa855f7
        const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
        const lineMat = new THREE.LineDashedMaterial({
          color: col,
          transparent: true,
          opacity: isInter ? 0.96 : 0.82,
          dashSize: 0.24,
          gapSize: 0.14,
          depthTest: false,
        })
        const line = new THREE.Line(lineGeo, lineMat)
        line.computeLineDistances()
        line.renderOrder = 8
        this.interactionNetGroup.add(line)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.16 : 0.12, 8, 6)
        const spMat = new THREE.MeshStandardMaterial({ color: col, transparent: true, opacity: isInter ? 0.92 : 0.78, roughness: 0.4 })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      } else {
        const col = isInter ? 0x0891b2 : 0x06b6d4
        const lineGeo = new THREE.BufferGeometry().setFromPoints([va, vb])
        const lineMat = new THREE.LineDashedMaterial({
          color: col,
          transparent: true,
          opacity: isInter ? 0.94 : 0.78,
          dashSize: 0.18,
          gapSize: 0.15,
          depthTest: false,
        })
        const line = new THREE.Line(lineGeo, lineMat)
        line.computeLineDistances()
        line.renderOrder = 8
        this.interactionNetGroup.add(line)

        const spGeo = new THREE.SphereGeometry(isInter ? 0.24 : 0.2, 10, 8)
        const spMat = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: 0.25,
          transparent: true,
          opacity: isInter ? 0.88 : 0.7,
          roughness: 0.3,
        })
        const spA = new THREE.Mesh(spGeo, spMat)
        spA.position.copy(va)
        const spB = new THREE.Mesh(spGeo, spMat)
        spB.position.copy(vb)
        this.interactionNetGroup.add(spA, spB)
      }
    }
    this.renderOnce()
  }

  /**
   * 脂双层示意板（membrane 命令）：VMD/ChimeraX 惯例——磷脂头基双橙板 + 疏水核心灰板，
   * 沿活动结构主轴（通道轴）定向，中心取蛋白沿轴中点，平面尺寸贴合蛋白投影包围盒 +8Å。
   * 键控重建（settings/活动结构/结构 rev 变化才重建），与晶胞盒同模式。
   */
  /** 外部（如膜平面自动拟合）触发脂双层重建 */
  refreshMembrane() {
    this.membraneKey = ''
    this.updateMembrane(useMolStore.getState())
  }

  private updateMembrane(state: { structures: StructureEntry[]; activeId: string | null; settings: Settings }) {
    const active = state.structures.find(x => x.id === state.activeId)
    const customFit = useMembraneFitStore.getState().fit
    const fitOverride = customFit && active && customFit.structureId === active.id ? customFit : null
    const key = state.settings.showMembrane && active
      ? `on|${state.settings.membraneThickness}|${state.activeId}|${active.rev}|${fitOverride ? fitOverride.version : 0}`
      : 'off'
    if (key === this.membraneKey) return
    this.membraneKey = key
    this.clearGroupChildren(this.membraneGroup)
    if (!state.settings.showMembrane || !active) { this.membraneBox = null; return }
    const data = dataRegistry.get(state.activeId!)
    if (!data) { this.membraneKey = 'off'; this.membraneBox = null; return }
    // 若用户运行了膜蛋白自动膜平面拟合，则优先采用定量拟合的法向量与膜中心；否则回落通道轴 + 腰心/疏水带
    const baseAxis = fitOverride ? { origin: fitOverride.center, dir: fitOverride.normal } : poreAxis(data)
    const { origin, dir } = baseAxis
    const waist = fitOverride ? null : membraneWaist(data, origin, dir)
    const belt = fitOverride || waist ? null : membraneBeltCenter(data, origin, dir)
    const n = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize()
    const up = Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const u = new THREE.Vector3().crossVectors(n, up).normalize()
    const v = new THREE.Vector3().crossVectors(n, u).normalize()
    // 聚合物原子在 (n, u, v) 标架下的范围（膜几何由蛋白壁决定）
    const pos = data.atoms.positions
    const residues = data.residues
    let tLo = Infinity, tHi = -Infinity, uLo = Infinity, uHi = -Infinity, vLo = Infinity, vHi = -Infinity
    for (let ri = 0; ri < residues.length; ri++) {
      const r = residues[ri]
      if (!r.polymer || r.water) continue
      for (let i = r.start; i < r.end; i++) {
        const dx = pos[i * 3] - origin[0], dy = pos[i * 3 + 1] - origin[1], dz = pos[i * 3 + 2] - origin[2]
        const tn = dx * n.x + dy * n.y + dz * n.z
        const tu = dx * u.x + dy * u.y + dz * u.z
        const tv = dx * v.x + dy * v.y + dz * v.z
        if (tn < tLo) tLo = tn
        if (tn > tHi) tHi = tn
        if (tu < uLo) uLo = tu
        if (tu > uHi) uHi = tu
        if (tv < vLo) vLo = tv
        if (tv > vHi) vHi = tv
      }
    }
    const pad = 8
    // r98：零聚合物结构（纯配体/纯水文件）上 tLo..vHi 保持 ±Infinity → w/h NaN、
    // BoxGeometry(Inf, Inf, T) 产出废几何 + GL 告警。早退（膜板依赖聚合物主轴）
    if (!Number.isFinite(tLo) || !Number.isFinite(tHi) || tHi <= tLo) {
      this.membraneBox = null
      return
    }
    const w = (uHi - uLo) + pad * 2
    const h = (vHi - vLo) + pad * 2
    // r92：板心 (u,v) 取包围盒中点而非质心——板尺寸按包围盒+pad 定，质心偏一侧时
    // 板缘不对称（一侧贴边、另一侧大幅外挑，E2E 实测 1FX8 外挑 ~17Å）；盒中定心
    // 让蛋白两侧板缘对称。
    // r100：沿法线 tc 改跨膜腰心（waist.center）——盒中点仅对「跨膜区居中」的蛋白
    // 成立（KcsA）；全长通道（TRPV1 带 ARD）盒中点偏进胞内域 31Å。无腰保持盒中。
    // r126：无腰时第三级回落疏水带中位（belt）——短跨膜蛋白（1PHO/1BL8）与无双向
    // 腰的蘑菇形（7AHL：帽大柄长，盒心偏进帽区 13Å）的跨膜区直接物理证据；
    // 带检测失败（非膜蛋白/带不紧致）保持盒中（与 r99 一致）。
    const tc = fitOverride ? 0 : (waist ? waist.center : (belt ?? (tLo + tHi) / 2))
    const uc = (uLo + uHi) / 2
    const vc = (vLo + vHi) / 2
    const T = state.settings.membraneThickness
    const HEAD = 4
    const center = new THREE.Vector3(
      origin[0] + n.x * tc + u.x * uc + v.x * vc,
      origin[1] + n.y * tc + u.y * uc + v.y * vc,
      origin[2] + n.z * tc + u.z * uc + v.z * vc,
    )
    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), n)
    const mk = (thickness: number, offset: number, color: string, opacity: number, order: number, edge?: string) => {
      const geo = new THREE.BoxGeometry(w, h, thickness)
      // r95：DoubleSide→FrontSide——透明薄盒双面同 draw call 内前后面无序混合，旋转中
      // 呈斑块状透明度据晃（「膜变形」错觉之一）；相机进盒后 DoubleSide 还会被近平面切出
      // 硬边硬块（VLM 实证「斜切硬边」）。FrontSide：盒外恒见外表面（单层稳定混合），
      // 盒内整体背面剔除——薄板干净消隐而非被切片
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.FrontSide })
      const mesh = new THREE.Mesh(geo, mat)
      mesh.position.copy(center).addScaledVector(n, offset)
      mesh.quaternion.copy(quat)
      mesh.renderOrder = order
      this.membraneGroup.add(mesh)
      if (edge) {
        const eg = new THREE.EdgesGeometry(geo)
        const em = new THREE.LineBasicMaterial({ color: edge, transparent: true, opacity: 0.55 })
        const wire = new THREE.LineSegments(eg, em)
        wire.position.copy(mesh.position)
        wire.quaternion.copy(quat)
        wire.renderOrder = order
        this.membraneGroup.add(wire)
      }
    }
    // 疏水核心（灰蓝薄雾）+ 头基双板（橙，VMD 惯例）+ 头基描边
    mk(T - HEAD * 2, 0, '#8b98a8', 0.13, 2)
    mk(HEAD, +(T / 2 - HEAD / 2), '#e0913c', 0.42, 3, '#b4772f')
    mk(HEAD, -(T / 2 - HEAD / 2), '#e0913c', 0.42, 3, '#b4772f')
    // r95：膜板 AABB 落档（全景取景用；setFromObject 自带世界矩阵更新）
    this.membraneBox = new THREE.Box3().setFromObject(this.membraneGroup)
  }

  // ---------- 氢键 Web Worker ----------

  /** 懒建 worker（构造失败则永久回退同步检测） */
  private ensureHBondWorker(): Worker | null {
    if (this.hbondWorkerFailed) return null
    if (this.hbondWorker) return this.hbondWorker
    try {
      const w = new Worker(new URL('./hbond-worker.ts', import.meta.url))
      w.onmessage = (e: MessageEvent) => this.onHBondWorkerResult(e.data)
      w.onerror = () => {
        // worker 异常：标记失败并回退同步路径
        this.hbondWorkerFailed = true
        this.hbondPending.clear()
        this.hbondSlots.releaseAll()
        useHBondStore.getState().setComputing(false)
      }
      this.hbondWorker = w
      return w
    } catch {
      this.hbondWorkerFailed = true
      return null
    }
  }

  /** 投递异步检测（同 key 在飞行中则去重）；返回是否成功投递（排队中视为已投递） */
  private requestHBondDetect(structureId: string, detKey: string, data: StructureData, s: Settings): boolean {
    if (this.hbondPending.get(structureId) === detKey) return true // 同一请求在飞行中 → 视为已投递
    const w = this.ensureHBondWorker()
    if (!w) return false
    const a = data.atoms
    const n = a.count
    // 预编译元素标志（避免传字符串数组）
    const heteroFlag = new Uint8Array(n)
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = a.elements[i]
      if (e === 'N' || e === 'O' || e === 'S') heteroFlag[i] = 1
      else if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    const resWater = new Uint8Array(data.residues.length)
    for (let r = 0; r < data.residues.length; r++) resWater[r] = data.residues[r].water ? 1 : 0
    const reqId = ++this.hbondReqId
    this.hbondPending.set(structureId, detKey)
    this.hbondLastReq.set(structureId, reqId)
    // 并发闸：槽位空出后再投递（排队期间设置又变 → 过期丢弃）
    void this.hbondSlots.acquire(tt({ zh: '氢键检测', en: 'H-bond detection' })).then(release => {
      if (this.hbondPending.get(structureId) !== detKey) { release(); return }
      this.hbondSlots.post(release)
      w.postMessage({
        type: 'detect',
        reqId,
        structureId,
        key: detKey,
        positions: a.positions,
        heteroFlag,
        isHydrogen,
        atomResidue: data.atomResidue,
        resWater,
        bondA: data.bonds.a,
        bondB: data.bonds.b,
        hasH: data.hasHydrogens,
        maxDist: Math.min(2.5, s.hbondMaxDist - 1),
        maxHeavyDist: s.hbondMaxDist,
        minAngle: 120,
        includeWater: s.hbondIncludeWater,
      })
    })
    return true
  }

  /** worker 结果：写入缓存并重渲氢键视觉 */
  private onHBondWorkerResult(msg: {
    type: string
    reqId: number
    structureId: string
    key: string
    count: number
    triplets: Int32Array
    values: Float32Array
  }) {
    if (!msg || msg.type !== 'result') return
    this.hbondSlots.releaseOne() // 并发闸：一条结果释放一个槽（过期结果同样占用过槽）
    // 过期结果双闸：①设置维度——新 key 已投递则丢弃；②坐标维度（r101）——
    // detKey 去后仅含两设置，坐标突变后重投的新请求与旧在飞请求同 key，
    // 靠 reqId 区分：非最近投递的 reqId 一律丢弃（旧坐标快照的结果不得写缓存）
    if (this.hbondPending.get(msg.structureId) !== msg.key) return
    if (this.hbondLastReq.get(msg.structureId) !== msg.reqId) return
    this.hbondPending.delete(msg.structureId)
    this.hbondLastReq.delete(msg.structureId)
    const hbonds: HBond[] = []
    for (let i = 0; i < msg.count; i++) {
      hbonds.push({
        donor: msg.triplets[i * 3],
        hydrogen: msg.triplets[i * 3 + 1],
        acceptor: msg.triplets[i * 3 + 2],
        dist: msg.values[i * 2],
        angle: msg.values[i * 2 + 1],
      })
    }
    this.hbondCache.set(msg.structureId, { key: msg.key, hbonds })
    // 用最近一次 state 重渲（异步完成时 sync 不一定会再触发）
    if (this.lastHbondState && this.settings?.showHBonds) {
      this.updateHBonds(this.lastHbondState)
    } else {
      useHBondStore.getState().setComputing(this.hbondPending.size > 0)
    }
  }

  // ---------- NMR ensemble 多构象动画 ----------

  /** 开始播放 ensemble（结构必须有 ensemble 数据） */
  playEnsemble(structureId: string) {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble || data.ensemble.frames.length < 2) return
    const es = useEnsembleStore.getState()
    this.ensemblePlay = { frame: this.ensemblePlay?.frame ?? es.frame, lastT: performance.now() }
    es.setPlaying(true)
  }

  pauseEnsemble() {
    const sid = useEnsembleStore.getState().structureId
    this.ensemblePlay = null
    useEnsembleStore.getState().setPlaying(false)
    // 播放→停止状态切换点：坐标已定格在最后一帧，一次性重建派生缓存（r63-review-a P2-8）
    this.flushEnsembleCaches()
    // r99-f1：坐标落定点氢键强制补算——播放中 150ms 节流可能刚跳过最后一帧；
    // 坐标直调路径不 bump rev（r101 起 detKey 亦不含 rev），不补则虚线停在 ≤150ms
    // 前的旧坐标。自然播完路径在 applyEnsembleFrame(invalidate=true) 已刷过一次，此处幂等重刷
    //（结构已移除则跳过——移除分支会重渲剩余结构的氢键）
    if (sid && useMolStore.getState().structures.some(x => x.id === sid)) {
      this.hbondCache.delete(sid)
      // r101：同步作废 pending——否则同设置下 requestHBondDetect 的去重判等
      // （hbondPending.get(id) === detKey）会吞掉重投，旧坐标在飞结果经 reqId 闸丢弃后
      // 新请求才携带新坐标快照补位
      this.hbondPending.delete(sid)
      this.lastHbondKey = ''
      this.updateHBonds(useMolStore.getState())
    }
  }

  /** 跳到指定整数帧（暂停状态下拖动滑块） */
  setEnsembleFrame(structureId: string, frame: number) {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble) return
    const f = Math.max(0, Math.min(frame, data.ensemble.frames.length - 1))
    this.ensemblePlay = null
    useEnsembleStore.getState().setPlaying(false)
    this.applyEnsembleFrame(data, f, true)
    useEnsembleStore.getState().setFrame(f)
  }

  /** 重置到第 1 帧并刷新几何 */
  resetEnsemble(structureId: string) {
    const data = dataRegistry.get(structureId)
    if (!data?.ensemble) return
    this.ensemblePlay = null
    const es = useEnsembleStore.getState()
    es.setPlaying(false)
    this.applyEnsembleFrame(data, 0, true)
    es.setFrame(0)
  }

  /** 渲染循环驱动：推进插值帧并重建几何 */
  private updateEnsemble() {
    const es = useEnsembleStore.getState()
    if (!es.playing || !es.structureId) return
    const data = dataRegistry.get(es.structureId)
    if (!data?.ensemble) { this.pauseEnsemble(); return }
    if (!this.ensemblePlay) this.ensemblePlay = { frame: es.frame, lastT: performance.now() }
    const ep = this.ensemblePlay
    const now = performance.now()
    const dt = Math.min((now - ep.lastT) / 1000, 0.12)
    ep.lastT = now
    const frames = data.ensemble.frames.length
    ep.frame += dt * es.fps
    if (ep.frame >= frames) {
      if (es.loop) ep.frame %= frames
      else {
        ep.frame = frames - 1
        // 自然播完落末帧：写坐标后立即失效派生缓存（后续 rebuild 即用新 grid），
        // pauseEnsemble 内的 flush 因脏标记已清而为 no-op
        this.applyEnsembleFrame(data, ep.frame, true)
        const store = useEnsembleStore.getState()
        store.setFrame(Math.floor(ep.frame))
        this.pauseEnsemble()
        return
      }
    }
    this.applyEnsembleFrame(data, ep.frame)
    // 节流同步 UI 帧号（避免 60Hz 全量 React 更新）
    if (Math.abs(Math.floor(ep.frame) - useEnsembleStore.getState().frame) >= 1) {
      useEnsembleStore.getState().setFrame(Math.floor(ep.frame))
    }
  }

  /** 应用帧（含插值）到原子坐标并增量重建该结构全部视图。
 *  invalidate=true（seek/reset/播完落帧等“坐标落定点”）在写坐标后、重建视觉前
 *  一次性重建派生缓存；播放路径（每帧 10–60fps）不失效——grid 重建是 O(n) 大分配
 *  不可逐帧承受，只置脏标记，待播放状态切换时统一 flush（见 flushEnsembleCaches） */
  private applyEnsembleFrame(data: StructureData, frameF: number, invalidate = false) {
    if (!data.ensemble) return
    const frames = data.ensemble.frames
    const n = frames.length
    const f = Math.max(0, Math.min(frameF, n - 1))
    const f0 = Math.floor(f)
    const f1 = Math.min(f0 + 1, n - 1)
    const alpha = f - f0
    const pos = data.atoms.positions
    const a = frames[f0]
    const b = frames[f1]
    if (alpha > 1e-4 && f1 !== f0) {
      for (let i = 0; i < pos.length; i++) pos[i] = a[i] + (b[i] - a[i]) * alpha
    } else {
      pos.set(a)
    }
    if (invalidate) this.invalidateDerivedCaches(data)
    else if (this.ensembleDirty?.data !== data) this.ensembleDirty = { id: data.id, data }
    // r99-f1：播放逐帧（invalidate=false）氢键重算走 150ms 节流；坐标落定点
    //（seek/reset/播完落帧，invalidate=true）不节流即刻对齐
    this.rebuildStructureVisuals(data, { hbondThrottle: !invalidate })
  }

  /** 坐标突变后的派生缓存重建（对齐 applyRigidTransform 的失效范式）：
 *  a) SpatialGrid（within 选区/近邻查询/口袋距离场均依赖）；b) 包围盒；
 *  c) data.sasa（构象相关量，失效后由下一次 sasa / color sasa 请求自动重算）；
 *  d) colors.ts 口袋距离场 WeakMap 缓存。 */
  private invalidateDerivedCaches(data: StructureData) {
    this.ensembleDirty = null
    data.grid = new SpatialGrid(data.atoms.positions, data.atoms.count, data.grid.cell)
    recomputeBbox(data)
    data.sasa = undefined
    // 在途 SASA worker 结果基于旧坐标快照：丢弃，防失效后被写回旧构象数据
    // r98-f1：复合键后按 id 前缀清全部在飞类型
    for (const pk of [...this.sasaPending.keys()]) {
      if (pk.startsWith(data.id + '|')) this.sasaPending.delete(pk)
    }
    if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
    invalidatePocketField(data)
  }

  /** 播放状态切换点（暂停/停止/结构移除）的统一失效入口：脏标记闸门保证幂等、
 *  无帧写入时零开销；失效后若存在口袋着色 rep 立即重建（距离场渐变即刻对齐新构象） */
  private flushEnsembleCaches() {
    const dirty = this.ensembleDirty
    if (!dirty) return
    this.invalidateDerivedCaches(dirty.data)
    const entry = useMolStore.getState().structures.find(s => s.id === dirty.id)
    // r99-main：sasa 同为构象相关烘焙色——数据已清，重建自动落灰兜底色（旧版只看 pocket）
    if (entry?.reps.some(r => r.colorScheme === 'pocket' || r.colorScheme === 'sasa')) {
      this.rebuildStructureVisuals(dirty.data)
    }
    // r99-main：ensemble 落定后膜几何对齐新构象（superpose 路径已有专属失效，此为
    // 落帧路径补齐）——膜开启时作废键并按当前状态重算（与 superpose 同款模式）
    if (useMolStore.getState().settings.showMembrane
      && useMolStore.getState().activeId === dirty.id) {
      this.membraneKey = ''
      this.updateMembrane(useMolStore.getState())
    }
  }

  /** 坐标变化后重建该结构的全部视觉（reps/高亮/标签/测量/拾取标记/氢键）。
   *  r99-f1：opts.hbondThrottle——ensemble 播放逐帧直调时氢键重算按 150ms 节流
   *  （全量虚线 dispose+重建，小结构还有同步 detectHBonds）；坐标落定直调
   *  （seek/reset/播完落帧/superpose/resetTransform/flush）不节流即刻对齐 */
  private rebuildStructureVisuals(data: StructureData, opts: { hbondThrottle?: boolean } = {}) {
    // 找到对应 entry 并重建 reps
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === data.id)
    const view = this.views.get(data.id)
    if (!entry || !view) return
    const filtersKey = `${store.settings.hideHydrogens}|${store.settings.hideWater}|${store.settings.quality}`
    for (const rep of entry.reps) {
      const existing = view.reps.get(rep.id)
      if (existing) {
        view.repContainer.remove(existing.build.group)
        existing.build.dispose()
        view.reps.delete(rep.id)
      }
      this.buildRep(entry, rep, data, view, store.settings, filtersKey)
    }
    this.pickablesCache = null
    // 高亮/标签/测量/拾取标记强制刷新（key 缓存需失效）
    if (store.selection.structureId === data.id) {
      this.updateHighlight(view, data, store.selection.indices)
    }
    this.lastLabelsKey = ''
    this.updateLabels(store.labels)
    this.lastMeasureKey = ''
    this.updateMeasurements(store.measurements)
    this.lastPicksKey = ''
    this.updatePickMarkers(store.measurePicks)
    // 氢键重算（清缓存使 detKey 失效）。
    // r99-f1：旧版 ensemble 播放每帧直调本方法 → 每帧全量虚线 dispose+重建 +
    // 小结构同步 detectHBonds。节流模式下 150ms 一拍；跳过时 lastHbondKey 置空
    //（「键仍脏」），下个窗口到达（下次直调或任意 sync）必补；坐标落定点（非节流）
    // 直调立即刷新——坐标直调不 bump rev（r101 起 detKey 亦不含 rev），不补则虚线
    // 停在旧坐标
    const now = performance.now()
    const refreshHbonds = !opts.hbondThrottle || now - (view.hbondLastRefresh ?? 0) >= 150
    this.lastHbondKey = ''
    if (refreshHbonds) {
      view.hbondLastRefresh = now
      this.hbondCache.delete(data.id)
      // r101：同步作废 pending（坐标已变，同设置去重判等会吞掉重投——见 pauseEnsemble 同款注释）
      this.hbondPending.delete(data.id)
      this.updateHBonds(store)
    }
    // 接触连线坐标已变化 → 重渲染
    this.updateContacts()
    // 对称伴侣跟随重建（ensemble 播放期间节流，避免每帧全量克隆）
    const entrySym = store.structures.find(s => s.id === data.id)?.symmetry
    if (entrySym && entrySym.radius > 0) {
      if (now - (view.symLastRebuild ?? 0) > 140) {
        view.symLastRebuild = now
        // r99-f1：symKey 改挂 view.buildSeq（上方 buildRep 循环已自增）——覆盖
        // rev/colorRev/repsRev 及坐标直调一切重建来源，防克隆引用已 dispose 几何
        const symKey = `${view.buildSeq}|${entry.reps.map(r => r.id + (r.visible ? '1' : '0')).join(',')}|${entrySym.radius}|${filtersKey}`
        this.rebuildSymmetry(entry, data, view, symKey, entrySym.radius)
      }
    }
  }

  /** 局部坐标修改（如配体/单残基实空间拟合）后对外公开的场景重建入口 */
  refreshStructureGeometry(structureId: string): boolean {
    const data = dataRegistry.get(structureId)
    if (!data) return false
    this.rebuildStructureVisuals(data)
    return true
  }

  // ---------- 晶体对称伴侣（PyMOL symmetry / ChimeraX symmates） ----------

  /** 设置/更新对称伴侣；radius ≤ 0 清除。返回 { ok, count, message } */
  updateSymmetry(structureId: string, radius: number): { ok: boolean; count: number; message: string } {
    const data = dataRegistry.get(structureId)
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === structureId)
    if (!data || !entry) return { ok: false, count: 0, message: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (radius <= 0) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === structureId ? { ...x, symmetry: undefined } : x),
        visualRev: s.visualRev + 1,
      }))
      const g = this.symmetryGroups.get(structureId)
      const view = this.views.get(structureId)
      if (g && view) view.group.remove(g)
      this.symmetryGroups.delete(structureId)
      this.pickablesCache = null
      return { ok: true, count: 0, message: tt({ zh: `已关闭 ${entry.name} 的对称伴侣`, en: `Symmetry mates disabled for ${entry.name}` }) }
    }
    if (!data.crystal) {
      return { ok: false, count: 0, message: tt({ zh: `${entry.name} 无晶胞信息（CRYST1 缺失）——无法生成对称伴侣`, en: `${entry.name} has no unit cell info (CRYST1 missing) — cannot generate symmetry mates` }) }
    }
    const ops = symOpsFor(data.crystal.spaceGroup)
    if (!ops) {
      return { ok: false, count: 0, message: tt({ zh: `空间群 "${data.crystal.spaceGroup.trim()}" 不在支持列表（65 个手性群）内`, en: `Space group "${data.crystal.spaceGroup.trim()}" is not in the supported list (65 chiral groups)` }) }
    }
    const mates = mateTransforms(data.crystal, data.crystal.spaceGroup, data.bbox.center, radius, data.bbox.radius)
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId ? { ...x, symmetry: { radius, count: mates.length } } : x),
      visualRev: s.visualRev + 1,
    }))
    // 视觉重建（symKey 变化由 sync 触发；这里主动调一次确保即时反馈）
    const view = this.views.get(structureId)
    if (view) {
      // r99-f1：symKey 改挂 view.buildSeq（与 sync/rebuildStructureVisuals 同源）——
      // 滑杆/着色不 bump rev 后仍保证 rep 重建→克隆重克隆
      const symKey = `${view.buildSeq}|${entry.reps.map(r => r.id + (r.visible ? '1' : '0')).join(',')}|${radius}|${store.settings.hideHydrogens}|${store.settings.hideWater}|${store.settings.quality}`
      this.rebuildSymmetry(entry, data, view, symKey, radius)
    }
    return {
      ok: true, count: mates.length,
      message: tt({
        zh: `${entry.name}：已生成 ${mates.length} 个对称伴侣（空间群 ${data.crystal.spaceGroup.trim()} · 半径 ${radius} Å · ${ops.length} 个对称操作）`,
        en: `${entry.name}: ${mates.length} symmetry mates generated (space group ${data.crystal.spaceGroup.trim()} · radius ${radius} Å · ${ops.length} symmetry operations)`,
      }),
    }
  }

  /** 晶胞盒（show cell）：CRYST1 单胞平行六面体线框——a 红 / b 绿 / c 蓝（PyMOL cell 惯例）。
   *  盒原点取晶格原点对齐包围盒（orthoMatrix 的格矢即笛卡尔方向），结构通常落在 [0,1)^3 分数坐标内。 */
  private updateCellBox(state: { structures: StructureEntry[]; activeId: string | null; settings: Settings }) {
    const on = !!state.settings.showCell
    // r63-fix-c #3：晶胞盒跟随活动结构（与 commands.ts show cell 消息口径对齐，按 st.activeId）；
    // 无活动结构时回退首可见
    const active = state.structures.find(s => s.id === state.activeId) ?? state.structures.find(s => s.visible)
    const crystal = active ? dataRegistry.get(active.id)?.crystal : undefined
    const key = on && crystal ? `${active!.id}|${crystal.a.toFixed(3)}|${crystal.b.toFixed(3)}|${crystal.c.toFixed(3)}|${crystal.alpha.toFixed(2)}|${crystal.beta.toFixed(2)}|${crystal.gamma.toFixed(2)}` : ''
    if (key === this.cellKey) return
    this.cellKey = key
    for (const child of [...this.cellGroup.children]) {
      this.cellGroup.remove(child)
      const line = child as THREE.LineSegments
      line.geometry?.dispose()
      const mat = line.material
      if (Array.isArray(mat)) mat.forEach(m => m.dispose())
      else mat?.dispose()
    }
    if (!on || !crystal) return
    // 格矢（笛卡尔）：orthoMatrix 列 = a/b/c 向量
    const { o } = orthoMatrix(crystal)
    const av: [number, number, number] = [o[0], o[3], o[6]]
    const bv: [number, number, number] = [o[1], o[4], o[7]]
    const cv: [number, number, number] = [o[2], o[5], o[8]]
    // 原点：把结构包围盒中心折回最近的格点原点（盒子套住结构，而非飘在原点）
    const data = dataRegistry.get(active!.id)!
    const center = data.bbox.center
    const oi = orthoMatrix(crystal).oi
    const fx = oi[0] * center[0] + oi[1] * center[1] + oi[2] * center[2]
    const fy = oi[3] * center[0] + oi[4] * center[1] + oi[5] * center[2]
    const fz = oi[6] * center[0] + oi[7] * center[1] + oi[8] * center[2]
    const origin: [number, number, number] = [
      (Math.floor(fx)) * av[0] + (Math.floor(fy)) * bv[0] + (Math.floor(fz)) * cv[0],
      (Math.floor(fx)) * av[1] + (Math.floor(fy)) * bv[1] + (Math.floor(fz)) * cv[1],
      (Math.floor(fx)) * av[2] + (Math.floor(fy)) * bv[2] + (Math.floor(fz)) * cv[2],
    ]
    // 12 条棱：a×4 / b×4 / c×4，各自配色
    const edges: { from: [number, number, number]; to: [number, number, number]; color: string }[] = []
    const add = (i0: number, j0: number, k0: number, i1: number, j1: number, k1: number, color: string) => {
      const p = (i: number, j: number, k: number): [number, number, number] => [
        origin[0] + i * av[0] + j * bv[0] + k * cv[0],
        origin[1] + i * av[1] + j * bv[1] + k * cv[1],
        origin[2] + i * av[2] + j * bv[2] + k * cv[2],
      ]
      edges.push({ from: p(i0, j0, k0), to: p(i1, j1, k1), color })
    }
    for (let k = 0; k <= 1; k++) for (let j = 0; j <= 1; j++) {
      add(0, j, k, 1, j, k, '#e05252') // a 边红
      add(j, 0, k, j, 1, k, '#4fae5c') // b 边绿
    }
    for (let j = 0; j <= 1; j++) for (let i = 0; i <= 1; i++) {
      add(i, j, 0, i, j, 1, '#5a8fd8') // c 边蓝
    }
    const positions = new Float32Array(edges.length * 6)
    const colors = new Float32Array(edges.length * 6)
    const col = new THREE.Color()
    edges.forEach((e, idx) => {
      positions.set(e.from, idx * 6)
      positions.set(e.to, idx * 6 + 3)
      col.set(e.color)
      colors.set([col.r, col.g, col.b, col.r, col.g, col.b], idx * 6)
    })
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.85 })
    const lines = new THREE.LineSegments(geo, mat)
    lines.renderOrder = 4
    this.cellGroup.add(lines)
  }

  /** 重建对称克隆组：克隆各 rep 的 group（共享几何/材质），挂刚体矩阵（不参与拾取）。radius 显式传入（避免旧 entry 引用读取到未更新的 symmetry） */
  private rebuildSymmetry(entry: StructureEntry, data: StructureData, view: StructureView, symKey: string, radius: number) {
    let symGroup = this.symmetryGroups.get(entry.id)
    if (!symGroup) {
      symGroup = new THREE.Group()
      symGroup.name = 'symmetry'
      this.symmetryGroups.set(entry.id, symGroup)
      view.group.add(symGroup)
    }
    for (const child of [...symGroup.children]) symGroup.remove(child)
    view.symLastRebuild = performance.now()
    const crystal = data.crystal
    // reps 未就绪（会话恢复早期）→ 不缓存 symKey，sync 构建 reps 后会重试
    if (!crystal || radius <= 0 || view.reps.size === 0) return
    const mates = mateTransforms(crystal, crystal.spaceGroup, data.bbox.center, radius, data.bbox.radius)
    const m4 = new THREE.Matrix4()
    for (const mt of mates) {
      m4.set(
        mt.rot[0], mt.rot[1], mt.rot[2], mt.trans[0],
        mt.rot[3], mt.rot[4], mt.rot[5], mt.trans[1],
        mt.rot[6], mt.rot[7], mt.rot[8], mt.trans[2],
        0, 0, 0, 1,
      )
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        const clone = cloneGroupShallowUserData(rv.build.group)
        clone.matrix.copy(m4)
        clone.matrixAutoUpdate = false
        clone.matrixWorldNeedsUpdate = true
        symGroup.add(clone)
      }
    }
    // 成功重建后才缓存 key（失败/清空时 sync 可重试）
    symGroup.userData.symKey = symKey
    // 数量回写（面板显示；读取 store 最新 entry，不触发 sync 循环）
    const cur = useMolStore.getState().structures.find(x => x.id === entry.id)
    if (cur?.symmetry && cur.symmetry.count !== mates.length) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === entry.id && x.symmetry
          ? { ...x, symmetry: { ...x.symmetry, count: mates.length } } : x),
      }))
    }
  }

  // ---------- 结构叠合（对标 ChimeraX matchmaker） ----------

  /**
   * 将 mobile 结构叠合到 ref 结构：序列比对 + Horn 四元数刚体拟合 + 变换应用
   * 返回拟合统计（RMSD / 匹配数 / 链对）；失败返回 error
   * 可选链参数：显式指定移动/参考蛋白链（matchmaker 风格）
   */
  superpose(mobileId: string, refId: string, mobileChain?: string, refChain?: string): SuperposeResult {
    const mobile = dataRegistry.get(mobileId)
    const ref = dataRegistry.get(refId)
    if (!mobile || !ref) return { ...NULL_RESULT, error: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (mobileId === refId) return { ...NULL_RESULT, error: tt({ zh: '移动与参考结构相同', en: 'Mobile and reference structures are the same' }) }
    const t0 = performance.now()
    const result = superposeStructures(mobile, ref, mobileChain, refChain)
    if (!result.ok) return result
    // 应用变换：positions + ensemble 帧 + 网格/包围盒
    applyRigidTransform(mobile, result.quat, result.translation)
    // 记录累计刚体变换（会话持久化：恢复时重放，保持叠合位姿）
    // p' = R(q2)·(R(q1)·p + t1) + t2 → qTotal = q2⊗q1，tTotal = R(q2)·t1 + t2
    // 注意：superpose/superpose.ts 的 quat 约定为 (w,x,y,z)，THREE.Quaternion 为 (x,y,z,w)
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === mobileId)
    const prev = entry?.transform
    /** (w,x,y,z) → THREE.Quaternion */
    const toThree = (q: [number, number, number, number]) => new THREE.Quaternion(q[1], q[2], q[3], q[0])
    const q2 = toThree(result.quat)
    const t2 = new THREE.Vector3(result.translation[0], result.translation[1], result.translation[2])
    let quatOut: [number, number, number, number]
    let tOut: [number, number, number]
    if (prev) {
      const q1 = toThree(prev.quat)
      const t1 = new THREE.Vector3(prev.translation[0], prev.translation[1], prev.translation[2])
      const qTotal = q2.clone().multiply(q1)
      const tTotal = t1.clone().applyQuaternion(q2).add(t2)
      const [tx, ty, tz, tw] = qTotal.toArray()
      quatOut = [tw, tx, ty, tz]
      tOut = tTotal.toArray() as [number, number, number]
    } else {
      quatOut = [...result.quat] as [number, number, number, number]
      tOut = [...result.translation] as [number, number, number]
    }
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === mobileId
        ? { ...x, transform: { quat: quatOut, translation: tOut } }
        : x),
    }))
    // 重建视觉（reps/标签/测量/氢键等）；非节流直调——坐标落定点氢键即刻对齐
    this.rebuildStructureVisuals(mobile)
    // r99-f1：叠合改写坐标但不 bump rev（transform 独立字段）——membraneKey 不含
    // transform 分量 → 膜板滞留旧位姿（叠合后膜蛋白的主轴/包围盒已变）。叠合的是
    // 活动结构时显式作废膜键并按当前状态重算（resetTransform 路径 bump rev 已天然覆盖；
    // mobile ≠ active 时膜属活动结构不受影响，免重算）
    if (useMolStore.getState().activeId === mobileId) {
      this.membraneKey = ''
      this.updateMembrane(useMolStore.getState())
    }
    // 选择/视图跟随：若当前选中的是 mobile，保持选择不变（高亮已重建）
    const ms = Math.round(performance.now() - t0)
    void ms
    return result
  }

  /** 对指定结构应用任意刚体变换（quat 约定 (w,x,y,z)，p' = R(q)·p + t），并累计至 entry.transform 供 resetTransform 撤销 */
  applyRigidTransformToStructure(
    structureId: string,
    quat: [number, number, number, number],
    translation: [number, number, number],
  ): boolean {
    const data = dataRegistry.get(structureId)
    if (!data) return false
    applyRigidTransform(data, quat, translation)
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === structureId)
    const prev = entry?.transform
    const toThree = (q: [number, number, number, number]) => new THREE.Quaternion(q[1], q[2], q[3], q[0])
    const q2 = toThree(quat)
    const t2 = new THREE.Vector3(translation[0], translation[1], translation[2])
    let quatOut: [number, number, number, number]
    let tOut: [number, number, number]
    if (prev) {
      const q1 = toThree(prev.quat)
      const t1 = new THREE.Vector3(prev.translation[0], prev.translation[1], prev.translation[2])
      const qTotal = q2.clone().multiply(q1)
      const tTotal = t1.clone().applyQuaternion(q2).add(t2)
      const [tx, ty, tz, tw] = qTotal.toArray()
      quatOut = [tw, tx, ty, tz]
      tOut = tTotal.toArray() as [number, number, number]
    } else {
      quatOut = [...quat] as [number, number, number, number]
      tOut = [...translation] as [number, number, number]
    }
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId
        ? { ...x, transform: { quat: quatOut, translation: tOut } }
        : x),
    }))
    this.rebuildStructureVisuals(data)
    if (useMolStore.getState().activeId === structureId) {
      this.membraneKey = ''
      this.updateMembrane(useMolStore.getState())
    }
    return true
  }

  /** 计算当前电子密度图正密度区域（≥ isoSigma σ）的密度加权质心（世界 Å 坐标） */
  getMapPositiveCentroid(isoSigma?: number): [number, number, number] | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o } = orthoMatrix(l.cell)
    const threshold = l.mean + (isoSigma ?? Math.max(0.5, l.iso)) * (l.rms > 1e-12 ? l.rms : 1)
    const step = Math.max(1, Math.floor(Math.cbrt((nx * ny * nz) / 180000)))
    let sumW = 0
    let cx = 0, cy = 0, cz = 0
    for (let z = 0; z < nz; z += step) {
      const fz = fz0 + z * sz
      for (let y = 0; y < ny; y += step) {
        const fy = fy0 + y * sy
        const row = (z * ny + y) * nx
        for (let x = 0; x < nx; x += step) {
          const val = l.grid[row + x]
          if (val < threshold) continue
          const w = val - threshold + 1e-6
          const fx = fx0 + x * sx
          const px = o[0] * fx + o[1] * fy + o[2] * fz
          const py = o[3] * fx + o[4] * fy + o[5] * fz
          const pz = o[6] * fx + o[7] * fy + o[8] * fz
          cx += px * w
          cy += py * w
          cz += pz * w
          sumW += w
        }
      }
    }
    if (sumW <= 0) return null
    return [cx / sumW, cy / sumW, cz / sumW]
  }

  /** 撤销叠合：用累计变换的逆变换把结构放回原始位姿（ensemble 帧/网格/包围盒同步） */
  resetTransform(structureId: string): { ok: boolean; message: string } {
    const store = useMolStore.getState()
    const entry = store.structures.find(s => s.id === structureId)
    const data = dataRegistry.get(structureId)
    if (!entry || !data) return { ok: false, message: tt({ zh: '结构不存在', en: 'Structure not found' }) }
    if (!entry.transform) return { ok: false, message: tt({ zh: '该结构未应用叠合变换', en: 'No superposition transform applied to this structure' }) }
    const t = entry.transform
    // superpose.ts 约定 (w,x,y,z)；THREE.Quaternion 为 (x,y,z,w)
    const q = new THREE.Quaternion(t.quat[1], t.quat[2], t.quat[3], t.quat[0])
    const tr = new THREE.Vector3(t.translation[0], t.translation[1], t.translation[2])
    const qInv = q.clone().invert()
    const tInv = tr.clone().negate().applyQuaternion(qInv)
    const [qx, qy, qz, qw] = qInv.toArray()
    applyRigidTransform(data, [qw, qx, qy, qz], tInv.toArray() as [number, number, number])
    // 清除累计变换（会话持久化不再重放）+ bump rev 重建
    useMolStore.setState(s => ({
      structures: s.structures.map(x => x.id === structureId
        ? { ...x, transform: undefined, rev: x.rev + 1 }
        : x),
      visualRev: s.visualRev + 1,
    }))
    this.rebuildStructureVisuals(data)
    return { ok: true, message: tt({ zh: `已重置 ${entry.name} 到原始位姿`, en: `${entry.name} reset to its original pose` }) }
  }

  // ---------- SASA 溶剂可及面积（Shrake–Rupley，大结构走 Web Worker） ----------

  /**
   * 计算完整结构 per-atom SASA 并写回 data.sasa。
   * 小结构同步完成返回 true；大结构投递 worker 返回 false（结果到达后自动 bump 重建）。
   */
  requestSasa(structureId: string, opts: SasaComputeOptions = {}): { done: boolean; stats?: SasaStats } {
    const data = dataRegistry.get(structureId)
    if (!data) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const n = data.atoms.count
    const key = `full|${probe}|${nPoints}|${n}`
    // 小结构：同步计算直接落库
    if (n < SASA_WORKER_MIN_ATOMS) {
      const { perAtom, stats } = computeSasa(data, opts)
      data.sasa = perAtom
      this.applySasaResult(structureId, data, stats, probe, nPoints)
      return { done: true, stats }
    }
    // 大结构：worker 异步
    if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const { perAtom, stats } = computeSasa(data, opts)
      data.sasa = perAtom
      this.applySasaResult(structureId, data, stats, probe, nPoints)
      return { done: true, stats }
    }
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = data.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    this.sasaPending.set(this.sasaPendingKey(structureId, key), key)
    useSasaStore.getState().setComputing(true)
    // 并发闸：槽位空出后再投递（排队期间被新请求取代 → 过期丢弃）
    void this.sasaSlots.acquire(tt({ zh: 'SASA 计算', en: 'SASA computation' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId,
        key,
        kind: 'full',
        positions: data.atoms.positions,
        radii: compileRadii(data.atoms.elements),
        isHydrogen,
        probe,
        nPoints,
      })
    })
    return { done: false }
  }

  /**
   * 界面埋藏面积（ΔSASA）：A/B 掩码三路计算。
   * 小结构同步；大结构 worker（结果写入 sasa-store.buried）。
   */
  requestBuriedSasa(
    structureId: string,
    maskA: Uint8Array,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: BuriedSasaResult } {
    const data = dataRegistry.get(structureId)
    if (!data) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const n = data.atoms.count
    const key = `buried|${probe}|${nPoints}|${n}`
    if (n < BSA_WORKER_MIN_ATOMS) {
      const result = computeBuriedSasa(data, maskA, maskB, opts)
      this.applyBuriedResult(structureId, data, result, maskA, maskB)
      return { done: true, result }
    }
    if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const result = computeBuriedSasa(data, maskA, maskB, opts)
      this.applyBuriedResult(structureId, data, result, maskA, maskB)
      return { done: true, result }
    }
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const e = data.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    this.sasaPending.set(this.sasaPendingKey(structureId, key), key)
    useSasaStore.getState().setBuriedComputing(true)
    void this.sasaSlots.acquire(tt({ zh: 'ΔSASA 计算', en: 'ΔSASA computation' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(structureId, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId,
        key,
        kind: 'buried',
        positions: data.atoms.positions,
        radii: compileRadii(data.atoms.elements),
        isHydrogen,
        probe,
        nPoints,
        maskA,
        maskB,
      })
    })
    return { done: false }
  }

  /** SASA 结果落库：统计入 store + 有 sasa 着色 rep 时 bump rev 触发重建 */
  private applySasaResult(structureId: string, data: StructureData, stats: SasaStats, probe: number, nPoints: number) {
    // Top 暴露残基（≤12，降序，跳过水/非聚合物）
    const top: { resIdx: number; area: number }[] = []
    for (let r = 0; r < data.residues.length; r++) {
      const res = data.residues[r]
      if (res.water || !res.polymer) continue
      if (stats.perResidue[r] > 0) top.push({ resIdx: r, area: stats.perResidue[r] })
    }
    top.sort((a, b) => b.area - a.area)
    useSasaStore.getState().setResult({
      structureId,
      total: stats.total,
      hydrophobic: stats.hydrophobic,
      polar: stats.polar,
      het: stats.het,
      ms: stats.ms,
      probe,
      nPoints,
      topResidues: top.slice(0, 12),
    })
    // 若任何 rep 使用 sasa 着色 → bump colorRev 触发重着色（sasa 数据已就位）。
    // r99-f1：改 colorRev 不再 bump rev——着色级变化不须全体重建，也不误伤
    // hbond detKey（sasa 数据不影响氢键几何）与 membraneKey
    const entry = useMolStore.getState().structures.find(s => s.id === structureId)
    if (entry?.reps.some(rep => rep.colorScheme === 'sasa')) {
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === structureId ? { ...x, colorRev: x.colorRev + 1 } : x),
        visualRev: s.visualRev + 1,
      }))
    }
    // 挂起的 color sasa 烘焙请求（大结构 worker 路径）→ 数据就绪后自动补烘焙
    if (this.pendingSasaBake === structureId) {
      this.pendingSasaBake = null
      const store = useMolStore.getState()
      if (store.activeId === structureId) {
        store.applyColor('sasa')
        store.appendLog('out', tt({ zh: 'SASA 数据就绪——已自动完成暴露度着色（埋藏蓝紫 → 暴露橙红）', en: 'SASA data ready — exposure coloring applied automatically (buried blue-violet → exposed orange-red)' }))
      }
    }
  }

  /** ΔSASA 结果落库（worker / 同步共用） */
  private applyBuriedResult(structureId: string, data: StructureData, result: BuriedSasaResult, maskA: Uint8Array, maskB: Uint8Array) {
    void maskA; void maskB
    useSasaStore.getState().setBuried({
      computing: false,
      structureId,
      atomsA: result.atomsA,
      atomsB: result.atomsB,
      buriedA: result.buriedA,
      buriedB: result.buriedB,
      coreA: result.coreA,
      coreB: result.coreB,
      ms: result.ms,
      cross: null,
    })
  }

  // ---------- 跨结构 ΔSASA（两个独立 PDB 条目间的界面埋藏面积） ----------

  /**
   * 跨结构界面埋藏面积：把 A/B 两结构的原子拼接为联合坐标集做三路 SASA
   * （A alone / B alone / A∪B）。当前位姿（superpose 变换已写入 positions）即为计算基准。
   * 小结构同步；大结构 worker（kind='buried'，key 前缀 xburied 区分单结构路径）。
   */
  requestCrossBuriedSasa(
    idA: string,
    maskA: Uint8Array,
    idB: string,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: { buriedA: number; buriedB: number; coreA: number[]; coreB: number[]; atomsA: number; atomsB: number; ms: number } } {
    const dataA = dataRegistry.get(idA)
    const dataB = dataRegistry.get(idB)
    if (!dataA || !dataB) return { done: false }
    const { probe = 1.4, nPoints = 92 } = opts
    const nA = dataA.atoms.count
    const nB = dataB.atoms.count
    const n = nA + nB
    if (maskA.length !== nA || maskB.length !== nB) return { done: false }
    // 联合数组（当前位姿）
    const positions = new Float32Array(n * 3)
    positions.set(dataA.atoms.positions, 0)
    positions.set(dataB.atoms.positions, nA * 3)
    const radii = new Float32Array(n)
    radii.set(compileRadii(dataA.atoms.elements), 0)
    radii.set(compileRadii(dataB.atoms.elements), nA)
    const isHydrogen = new Uint8Array(n)
    for (let i = 0; i < nA; i++) {
      const e = dataA.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[i] = 1
    }
    for (let i = 0; i < nB; i++) {
      const e = dataB.atoms.elements[i]
      if (e === 'H' || e === 'D') isHydrogen[nA + i] = 1
    }
    const aMask = new Uint8Array(n)
    aMask.set(maskA, 0)
    const bMask = new Uint8Array(n)
    bMask.set(maskB, nA)
    // 重原子计数
    let heavyA = 0, heavyB = 0
    for (let i = 0; i < n; i++) {
      if (aMask[i] && !isHydrogen[i]) heavyA++
      if (bMask[i] && !isHydrogen[i]) heavyB++
    }
    const store = useMolStore.getState()
    const labelA = store.structures.find(s => s.id === idA)?.meta.pdbId ?? idA
    const labelB = store.structures.find(s => s.id === idB)?.meta.pdbId ?? idB

    const key = `xburied|${idA}|${idB}|${probe}|${nPoints}|${n}`
    if (n < BSA_WORKER_MIN_ATOMS) {
      const t0 = performance.now()
      const r = computeBuriedSasaArrays(positions, radii, isHydrogen, aMask, bMask, probe, nPoints)
      this.applyCrossBuriedResult(idA, dataA, idB, dataB, r.delta, performance.now() - t0, heavyA, heavyB, labelA, labelB)
      return { done: true, result: this.crossBuriedSummary(idA, dataA, idB, dataB, r.delta) }
    }
    if (this.sasaPending.get(this.sasaPendingKey(idA, key)) === key) return { done: false }
    const w = this.ensureSasaWorker()
    if (!w) {
      const t0 = performance.now()
      const r = computeBuriedSasaArrays(positions, radii, isHydrogen, aMask, bMask, probe, nPoints)
      this.applyCrossBuriedResult(idA, dataA, idB, dataB, r.delta, performance.now() - t0, heavyA, heavyB, labelA, labelB)
      return { done: true, result: this.crossBuriedSummary(idA, dataA, idB, dataB, r.delta) }
    }
    this.xbsaMeta.set(this.sasaPendingKey(idA, key), { idA, idB, labelA, labelB, heavyA, heavyB })
    this.sasaPending.set(this.sasaPendingKey(idA, key), key)
    // 占位结果：面板立即可见「计算中」状态（worker 完成后替换）
    useSasaStore.getState().setBuried({
      computing: true,
      structureId: idA,
      atomsA: heavyA,
      atomsB: heavyB,
      buriedA: 0, buriedB: 0, coreA: [], coreB: [], ms: 0,
      cross: { idA, idB, labelA, labelB },
    })
    void this.sasaSlots.acquire(tt({ zh: '跨结构 ΔSASA', en: 'cross-structure ΔSASA' })).then(release => {
      if (this.sasaPending.get(this.sasaPendingKey(idA, key)) !== key) { release(); return }
      this.sasaSlots.post(release)
      w.postMessage({
        type: 'compute',
        reqId: ++this.sasaReqId,
        structureId: idA,
        key,
        kind: 'buried',
        positions,
        radii,
        isHydrogen,
        probe,
        nPoints,
        maskA: aMask,
        maskB: bMask,
      })
    })
    return { done: false }
  }

  /** 跨结构 ΔSASA 结果落库：delta 拆回两侧结构 + 各自残基聚合 + 核心残基（>1 Å²） */
  private applyCrossBuriedResult(
    idA: string, dataA: StructureData, idB: string, dataB: StructureData,
    delta: Float32Array, ms: number, atomsA: number, atomsB: number,
    labelA: string, labelB: string,
  ) {
    const nA = dataA.atoms.count
    const deltaA = delta.subarray(0, nA)
    const deltaB = delta.subarray(nA)
    const perResA = new Float32Array(dataA.residues.length)
    for (let i = 0; i < deltaA.length; i++) {
      if (deltaA[i] > 0) perResA[dataA.atomResidue[i]] += deltaA[i]
    }
    const perResB = new Float32Array(dataB.residues.length)
    for (let i = 0; i < deltaB.length; i++) {
      if (deltaB[i] > 0) perResB[dataB.atomResidue[i]] += deltaB[i]
    }
    let buriedA = 0, buriedB = 0
    for (let i = 0; i < deltaA.length; i++) buriedA += deltaA[i]
    for (let i = 0; i < deltaB.length; i++) buriedB += deltaB[i]
    const coreA: number[] = [], coreB: number[] = []
    for (let r = 0; r < perResA.length; r++) if (perResA[r] > 1) coreA.push(r)
    for (let r = 0; r < perResB.length; r++) if (perResB[r] > 1) coreB.push(r)
    useSasaStore.getState().setBuried({
      computing: false,
      structureId: idA,
      atomsA, atomsB, buriedA, buriedB, coreA, coreB, ms,
      cross: { idA, idB, labelA, labelB },
    })
    useMolStore.getState().appendLog('out', tt({
      zh: `跨结构 ΔSASA 完成（Web Worker）：合计 ${(buriedA + buriedB).toFixed(0)} Å²（${labelA} ${buriedA.toFixed(0)} + ${labelB} ${buriedB.toFixed(0)}）· 核心残基 ${labelA} ${coreA.length} / ${labelB} ${coreB.length} · ${ms.toFixed(0)} ms`,
      en: `Cross-structure ΔSASA complete (Web Worker): total ${(buriedA + buriedB).toFixed(0)} Å² (${labelA} ${buriedA.toFixed(0)} + ${labelB} ${buriedB.toFixed(0)}) · core residues ${labelA} ${coreA.length} / ${labelB} ${coreB.length} · ${ms.toFixed(0)} ms`,
    }))
  }

  /** 同步路径返回摘要（不动 store——applyCrossBuriedResult 已写入） */
  private crossBuriedSummary(idA: string, dataA: StructureData, idB: string, dataB: StructureData, delta: Float32Array) {
    const nA = dataA.atoms.count
    const deltaA = delta.subarray(0, nA)
    const deltaB = delta.subarray(nA)
    const perResA = new Float32Array(dataA.residues.length)
    for (let i = 0; i < deltaA.length; i++) {
      if (deltaA[i] > 0) perResA[dataA.atomResidue[i]] += deltaA[i]
    }
    const perResB = new Float32Array(dataB.residues.length)
    for (let i = 0; i < deltaB.length; i++) {
      if (deltaB[i] > 0) perResB[dataB.atomResidue[i]] += deltaB[i]
    }
    const coreA: number[] = [], coreB: number[] = []
    let buriedA = 0, buriedB = 0
    for (let i = 0; i < deltaA.length; i++) buriedA += deltaA[i]
    for (let i = 0; i < deltaB.length; i++) buriedB += deltaB[i]
    for (let r = 0; r < perResA.length; r++) if (perResA[r] > 1) coreA.push(r)
    for (let r = 0; r < perResB.length; r++) if (perResB[r] > 1) coreB.push(r)
    let heavyA = 0, heavyB = 0
    for (let i = 0; i < deltaA.length; i++) if (deltaA[i] > 0) heavyA++
    for (let i = 0; i < deltaB.length; i++) if (deltaB[i] > 0) heavyB++
    return { buriedA, buriedB, coreA, coreB, atomsA: heavyA, atomsB: heavyB, ms: 0 }
  }

  /** 懒建 SASA worker（失败永久回退同步） */
  private ensureSasaWorker(): Worker | null {
    if (this.sasaWorkerFailed) return null
    if (this.sasaWorker) return this.sasaWorker
    try {
      const w = new Worker(new URL('./sasa-worker.ts', import.meta.url))
      w.onmessage = (e: MessageEvent) => this.onSasaWorkerResult(e.data)
      w.onerror = () => {
        this.sasaWorkerFailed = true
        this.sasaPending.clear()
        this.xbsaMeta.clear()
        this.sasaSlots.releaseAll()
        useSasaStore.getState().setComputing(false)
        // ΔSASA（含跨结构 xbsa）computing 占位清理——防「计算中…」永久残留
        const b = useSasaStore.getState().buried
        if (b?.computing) {
          useSasaStore.getState().setBuried(null)
          useMolStore.getState().appendLog('err', tt({ zh: 'SASA Worker 异常终止——ΔSASA 计算已取消（可重试；后续计算将回退主线程）', en: 'SASA Worker terminated abnormally — ΔSASA computation cancelled (you can retry; later computations fall back to the main thread)' }))
        }
      }
      this.sasaWorker = w
      return w
    } catch {
      this.sasaWorkerFailed = true
      return null
    }
  }

  /** worker 结果：full → 写 data.sasa + 统计 + 重建着色；buried → 写 store（xburied 前缀走跨结构拆分） */
  private onSasaWorkerResult(msg: {
    type: string
    reqId: number
    structureId: string
    key: string
    kind: 'full' | 'buried'
    sasa?: Float32Array
    delta?: Float32Array
    ms: number
  }) {
    if (!msg || msg.type !== 'result') return
    this.sasaSlots.releaseOne() // 并发闸：一条结果释放一个槽（过期结果同样占用过槽）
    const pendingKey = this.sasaPendingKey(msg.structureId, msg.key)
    if (this.sasaPending.get(pendingKey) !== msg.key) return
    this.sasaPending.delete(pendingKey)
    // 跨结构 ΔSASA：delta 是两结构拼接后的联合数组，拆回各自结构落库
    if (msg.kind === 'buried' && msg.delta && msg.key.startsWith('xburied|')) {
      const meta = this.xbsaMeta.get(pendingKey)
      this.xbsaMeta.delete(pendingKey)
      const dataA = dataRegistry.get(meta?.idA ?? '')
      const dataB = dataRegistry.get(meta?.idB ?? '')
      if (!meta || !dataA || !dataB) {
        // 飞行元信息丢失（结构被删/覆盖）——清除可能残留的 computing 占位，防卡死
        const b = useSasaStore.getState().buried
        if (b?.computing && b.cross) useSasaStore.getState().setBuried(null)
        if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
        return
      }
      this.applyCrossBuriedResult(meta.idA, dataA, meta.idB, dataB, msg.delta, msg.ms, meta.heavyA, meta.heavyB, meta.labelA, meta.labelB)
      return
    }
    const data = dataRegistry.get(msg.structureId)
    if (!data) {
      if (this.sasaPending.size === 0) useSasaStore.getState().setComputing(false)
      return
    }
    if (msg.kind === 'full' && msg.sasa) {
      data.sasa = msg.sasa
      const stats = sasaStats(data, msg.sasa)
      stats.ms = msg.ms
      const probe = parseFloat(msg.key.split('|')[1]) || 1.4
      const nPoints = parseInt(msg.key.split('|')[2]) || 92
      this.applySasaResult(msg.structureId, data, stats, probe, nPoints)
      useMolStore.getState().appendLog('out', tt({
        zh: `SASA 完成（Web Worker，probe ${probe} Å，${nPoints} 点）：总计 ${stats.total.toFixed(0)} Å² · 疏水 ${stats.hydrophobic.toFixed(0)} · 极性 ${stats.polar.toFixed(0)} · ${stats.ms.toFixed(0)} ms`,
        en: `SASA complete (Web Worker, probe ${probe} Å, ${nPoints} points): total ${stats.total.toFixed(0)} Å² · hydrophobic ${stats.hydrophobic.toFixed(0)} · polar ${stats.polar.toFixed(0)} · ${stats.ms.toFixed(0)} ms`,
      }))
    } else if (msg.kind === 'buried' && msg.delta) {
      // 残基聚合 + 核心界面残基（>1 Å²）
      const perResidue = new Float32Array(data.residues.length)
      for (let i = 0; i < msg.delta.length; i++) {
        if (msg.delta[i] > 0) perResidue[data.atomResidue[i]] += msg.delta[i]
      }
      const coreA: number[] = [], coreB: number[] = []
      let buriedA = 0, buriedB = 0
      // 侧别判定：A 掩码不可得（未回传）——用 contacts 结果掩码重建
      const cs = useContactStore.getState()
      let maskA: Uint8Array | null = null
      if (cs.structureId === msg.structureId && cs.pairs.length) {
        maskA = new Uint8Array(data.atoms.count)
        for (const ri of cs.residuesA) {
          const res = data.residues[ri]
          for (let i = res.start; i < res.end; i++) maskA[i] = 1
        }
      }
      for (let r = 0; r < data.residues.length; r++) {
        if (perResidue[r] <= 1) continue
        const res = data.residues[r]
        if (maskA && maskA[res.start]) coreA.push(r)
        else coreB.push(r)
      }
      for (let i = 0; i < msg.delta.length; i++) {
        if (msg.delta[i] > 0) {
          if (maskA && maskA[i]) buriedA += msg.delta[i]
          else buriedB += msg.delta[i]
        }
      }
      useSasaStore.getState().setBuried({
        computing: false,
        structureId: msg.structureId,
        atomsA: cs.structureId === msg.structureId ? cs.atomsA : 0,
        atomsB: cs.structureId === msg.structureId ? cs.atomsB : 0,
        buriedA, buriedB, coreA, coreB, ms: msg.ms,
        cross: null,
      })
      useMolStore.getState().appendLog('out', tt({
        zh: `ΔSASA 完成（Web Worker）：合计 ${(buriedA + buriedB).toFixed(0)} Å²（A ${buriedA.toFixed(0)} + B ${buriedB.toFixed(0)}）· 界面核心残基 A ${coreA.length} / B ${coreB.length} · ${msg.ms.toFixed(0)} ms`,
        en: `ΔSASA complete (Web Worker): total ${(buriedA + buriedB).toFixed(0)} Å² (A ${buriedA.toFixed(0)} + B ${buriedB.toFixed(0)}) · interface core residues A ${coreA.length} / B ${coreB.length} · ${msg.ms.toFixed(0)} ms`,
      }))
    }
  }

  // ---------- 电子密度图（isomesh / isosurface，对标 PyMOL map+isomesh/isosurface） ----------

  /** 安装/替换密度图层（grid + 晶胞分数几何 → 世界位置由 PDB 正交化矩阵确定） */
  setDensityMap(def: {
    name: string
    grid: Float32Array
    dims: [number, number, number]
    fracOrigin: [number, number, number]
    fracStep: [number, number, number]
    cell: CrystalCell
    mean: number; rms: number; min: number; max: number
    iso?: number
    /** 差图负峰独立 σ（缺省同 iso） */
    isoNeg?: number
    mode?: 'surface' | 'mesh' | 'both'
    difference?: boolean
    color?: string
    negColor?: string
    opacity?: number
    visible?: boolean
    dualContour?: boolean
    outerIso?: number
    outerColor?: string
    outerOpacity?: number
  }) {
    this.disposeMapGeometry()
    const iso = def.iso ?? (def.difference ? 3 : 2)
    const defaultOuterIso = Math.max(0.4, Math.round(Math.min(iso * 0.5, Math.max(0.4, iso - 0.8)) * 20) / 20)
    this.mapLayer = {
      name: def.name, grid: def.grid, dims: def.dims,
      fracOrigin: def.fracOrigin, fracStep: def.fracStep, cell: def.cell,
      mean: def.mean, rms: def.rms, min: def.min, max: def.max,
      iso,
      isoNeg: def.isoNeg ?? iso,
      mode: def.mode ?? (def.difference ? 'mesh' : 'both'),
      difference: def.difference ?? false,
      color: def.color ?? (def.difference ? '#2e9e44' : '#3d7ab8'),
      negColor: def.negColor ?? '#d64545',
      opacity: def.opacity ?? 0.38, visible: def.visible ?? true,
      dualContour: def.dualContour ?? false,
      outerIso: def.outerIso ?? defaultOuterIso,
      outerColor: def.outerColor ?? '#7dd3fc',
      outerOpacity: def.outerOpacity ?? 0.18,
      meshes: [], wires: [], triangles: 0, truncated: false,
      zone: null,
      colorZone: null,
      localRes: null,
    }
    this.rebuildMapMesh()
  }

  /** 设置或清除密度图选区局部裁剪（Zone Carve：仅显示目标原子周围 radius Å 的密度网格与透明表面） */
  setMapZone(zone: { centers: Float32Array; radius: number; label: string } | null) {
    const l = this.mapLayer
    if (!l) return
    if (!zone || zone.centers.length < 3) {
      if (!l.zone) return
      l.zone = null
    } else {
      l.zone = {
        centers: zone.centers,
        radius: Math.max(1.0, Math.min(25.0, zone.radius)),
        label: zone.label,
        atomCount: Math.floor(zone.centers.length / 3),
      }
    }
    this.rebuildMapMesh()
  }

  /** 设置或清除 ChimeraX 风格按模型/链逐顶点着色（Color Zone）——直接刷新顶点色，无需重建等值面 */
  setMapColorZone(cz: {
    centers: Float32Array
    colors: Float32Array
    radius: number
    baseColor: string
    label: string
    mode: 'chain' | 'model' | 'custom'
  } | null) {
    const l = this.mapLayer
    if (!l || l.difference) return
    if (!cz || cz.centers.length < 3) {
      if (!l.colorZone) return
      l.colorZone = null
    } else {
      l.localRes = null
      l.colorZone = {
        centers: cz.centers,
        colors: cz.colors,
        radius: Math.max(1.5, Math.min(15.0, cz.radius)),
        baseColor: cz.baseColor,
        label: cz.label,
        atomCount: Math.floor(cz.centers.length / 3),
        mode: cz.mode,
      }
    }
    this.applyMapColorZoneToAll()
  }

  /** 设置或清除 Cryo-EM 局部分辨率图（locres.mrc）逐顶点着色 */
  setMapLocalResolution(lr: {
    map: LocResMapData
    minA: number
    maxA: number
    palette: LocResPalette
  } | null) {
    const l = this.mapLayer
    if (!l || l.difference) return
    if (!lr) {
      if (!l.localRes) return
      l.localRes = null
    } else {
      l.colorZone = null
      l.localRes = {
        map: lr.map,
        minA: Math.max(0.5, lr.minA),
        maxA: Math.max(lr.minA + 0.1, lr.maxA),
        palette: lr.palette,
      }
    }
    this.applyMapColorZoneToAll()
  }

  /** 调整密度图外观（σ 级别 / 模式 / 颜色 / 不透明度 / 可见性 / 局部裁剪半径 / 双层嵌套包络 / Color Zone） */
  setMapAppearance(patch: {
    iso?: number; isoNeg?: number; mode?: 'surface' | 'mesh' | 'both'
    color?: string; negColor?: string; opacity?: number; visible?: boolean; zoneRadius?: number
    dualContour?: boolean; outerIso?: number; outerColor?: string; outerOpacity?: number
    colorZoneRadius?: number; colorZoneBaseColor?: string
  }) {
    const l = this.mapLayer
    if (!l) return
    let needRebuild = false
    let needRepaintCz = false
    if (patch.iso !== undefined && patch.iso !== l.iso) { l.iso = patch.iso; needRebuild = true }
    if (patch.isoNeg !== undefined && patch.isoNeg !== l.isoNeg) { l.isoNeg = patch.isoNeg; needRebuild = true }
    if (patch.mode !== undefined && patch.mode !== l.mode) { l.mode = patch.mode; needRebuild = true }
    if (patch.dualContour !== undefined && patch.dualContour !== l.dualContour && !l.difference) {
      l.dualContour = patch.dualContour
      needRebuild = true
    }
    if (patch.outerIso !== undefined && Math.abs(patch.outerIso - l.outerIso) > 1e-4) {
      l.outerIso = patch.outerIso
      if (l.dualContour && !l.difference) needRebuild = true
    }
    if (patch.zoneRadius !== undefined && l.zone) {
      const nr = Math.max(1.0, Math.min(25.0, patch.zoneRadius))
      if (Math.abs(nr - l.zone.radius) > 1e-4) { l.zone.radius = nr; needRebuild = true }
    }
    if (patch.colorZoneRadius !== undefined && l.colorZone) {
      const nr = Math.max(1.5, Math.min(15.0, patch.colorZoneRadius))
      if (Math.abs(nr - l.colorZone.radius) > 1e-4) { l.colorZone.radius = nr; needRepaintCz = true }
    }
    if (patch.colorZoneBaseColor !== undefined && l.colorZone && patch.colorZoneBaseColor !== l.colorZone.baseColor) {
      l.colorZone.baseColor = patch.colorZoneBaseColor
      needRepaintCz = true
    }
    if (patch.color !== undefined) l.color = patch.color
    if (patch.negColor !== undefined) l.negColor = patch.negColor
    if (patch.opacity !== undefined) l.opacity = patch.opacity
    if (patch.outerColor !== undefined) {
      l.outerColor = patch.outerColor
      if ((l.colorZone || l.localRes) && l.dualContour) needRepaintCz = true
    }
    if (patch.outerOpacity !== undefined) l.outerOpacity = patch.outerOpacity
    if (patch.visible !== undefined) l.visible = patch.visible
    if (needRebuild) {
      this.rebuildMapMesh()
    } else {
      const hasCz = Boolean((l.colorZone || l.localRes) && !l.difference)
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        const role = (mesh.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        mesh.visible = l.visible && l.mode !== 'mesh'
        const m = mesh.material as THREE.MeshStandardMaterial
        if (role === 'outer') {
          if (!hasCz) m.color.set(l.outerColor)
          m.opacity = l.outerOpacity
          m.transparent = true
          m.depthWrite = false
        } else if (role === 'core') {
          if (!hasCz) m.color.set(l.color)
          m.opacity = l.opacity
          const solid = l.opacity >= 0.92
          m.transparent = l.opacity < 0.99
          m.depthWrite = solid
          m.needsUpdate = true
        } else {
          if (!hasCz) m.color.set(role === 'neg' ? l.negColor : l.color)
          m.opacity = l.opacity
        }
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        const role = (wire.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        wire.visible = l.visible && l.mode !== 'surface'
        if (!hasCz) (wire.material as THREE.LineBasicMaterial).color.set(role === 'neg' ? l.negColor : l.color)
      }
      if (needRepaintCz) this.applyMapColorZoneToAll()
    }
  }

  /** 移除密度图层 */
  removeDensityMap() {
    this.mapRebuildSeq++
    cancelPendingMcJobs()
    this.disposeMapGeometry()
    // r98 P0：仅清几何不清 layer 会让整张 CCP4 体数据（最高 256MB）常驻内存，
    // 且残留 layer 上 getMapInfo 返回陈旧信息、setMapAppearance 可从残留 grid 重建出已「移除」的图
    this.mapLayer = null
  }

  /** 密度图信息（UI 镜像用） */
  getMapInfo() {
    const l = this.mapLayer
    if (!l) return null
    return {
      name: l.name, dims: l.dims, iso: l.iso, isoNeg: l.isoNeg, mode: l.mode, difference: l.difference,
      color: l.color, negColor: l.negColor,
      opacity: l.opacity, visible: l.visible, triangles: l.triangles, truncated: l.truncated,
      dualContour: l.dualContour, outerIso: l.outerIso, outerColor: l.outerColor, outerOpacity: l.outerOpacity,
      mean: l.mean, rms: l.rms, min: l.min, max: l.max, cell: l.cell,
      zone: l.zone ? { radius: l.zone.radius, label: l.zone.label, atomCount: l.zone.atomCount } : null,
      colorZone: l.colorZone
        ? { radius: l.colorZone.radius, label: l.colorZone.label, atomCount: l.colorZone.atomCount, mode: l.colorZone.mode, baseColor: l.colorZone.baseColor }
        : null,
      // 体素尺寸 = 晶轴长 × 分数步长（裁剪后步长不变，不能用 cell/dims）
      voxel: [l.cell.a * l.fracStep[0], l.cell.b * l.fracStep[1], l.cell.c * l.fracStep[2]] as [number, number, number],
    }
  }

  /** 读取当前密度图体素网格快照（供双图差分 Map Diff 与一键还原 Map A 使用） */
  getMapLayerSnapshot() {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    return {
      name: l.name,
      grid: l.grid,
      dims: [...l.dims] as [number, number, number],
      fracOrigin: [...l.fracOrigin] as [number, number, number],
      fracStep: [...l.fracStep] as [number, number, number],
      cell: { ...l.cell },
      mean: l.mean,
      rms: l.rms,
      min: l.min,
      max: l.max,
      iso: l.iso,
      isoNeg: l.isoNeg,
      mode: l.mode,
      difference: l.difference,
      color: l.color,
      negColor: l.negColor,
      opacity: l.opacity,
      visible: l.visible,
    }
  }

  /**
   * 在当前电子密度图上对一组世界坐标点（Å，交错 [x0,y0,z0, ...]）做三线性插值，
   * 返回每个点对应的归一化 σ 值（(val - mean) / rms）；落在网格包围盒外返回 NaN。
   */
  sampleMapSigmaAtPoints(coords: Float32Array): Float32Array | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const nPts = Math.floor(coords.length / 3)
    const out = new Float32Array(nPts)
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { oi } = orthoMatrix(l.cell)
    const grid = l.grid
    const mean = l.mean
    const invRms = l.rms > 1e-12 ? 1 / l.rms : 1
    const maxX = nx - 1
    const maxY = ny - 1
    const maxZ = nz - 1

    for (let i = 0; i < nPts; i++) {
      const px = coords[i * 3]
      const py = coords[i * 3 + 1]
      const pz = coords[i * 3 + 2]
      const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
      const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
      const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
      if (gx < 0 || gx > maxX || gy < 0 || gy > maxY || gz < 0 || gz > maxZ || !Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) {
        out[i] = Number.NaN
        continue
      }
      const x0 = Math.min(maxX - 1, Math.floor(gx))
      const y0 = Math.min(maxY - 1, Math.floor(gy))
      const z0 = Math.min(maxZ - 1, Math.floor(gz))
      const x1 = Math.min(maxX, x0 + 1)
      const y1 = Math.min(maxY, y0 + 1)
      const z1 = Math.min(maxZ, z0 + 1)
      const tx = gx - x0
      const ty = gy - y0
      const tz = gz - z0
      const row00 = (z0 * ny + y0) * nx
      const row10 = (z0 * ny + y1) * nx
      const row01 = (z1 * ny + y0) * nx
      const row11 = (z1 * ny + y1) * nx
      const c000 = grid[row00 + x0], c100 = grid[row00 + x1]
      const c010 = grid[row10 + x0], c110 = grid[row10 + x1]
      const c001 = grid[row01 + x0], c101 = grid[row01 + x1]
      const c011 = grid[row11 + x0], c111 = grid[row11 + x1]
      const c00 = c000 + (c100 - c000) * tx
      const c10 = c010 + (c110 - c010) * tx
      const c01 = c001 + (c101 - c001) * tx
      const c11 = c011 + (c111 - c011) * tx
      const c0 = c00 + (c10 - c00) * ty
      const c1 = c01 + (c11 - c01) * ty
      const val = c0 + (c1 - c0) * tz
      out[i] = (val - mean) * invRms
    }
    return out
  }

  /**
   * 计算每个残基的局部实空间相关系数（RSCC, Real-Space Correlation Coefficient）：
   * 对每个非水残基的重原子在当前密度图网格中构建局部掩码（距任一重原子 ≤ maskR Å），
   * 用高斯散射模型 ρ_calc(r) = Σ Z_a·exp(-d²/(2σ_g²)) 与实验密度 ρ_obs(r) 计算 Pearson 相关系数。
   */
  computeResidueRscc(
    residues: { start: number; end: number; water: boolean }[],
    positions: Float32Array,
    elements: string[],
    resolution?: number,
  ): Float32Array | null {
    const l = this.mapLayer
    if (!l || l.grid.length === 0) return null
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o, oi } = orthoMatrix(l.cell)
    const grid = l.grid
    const mean = l.mean

    const maxVox = Math.max(l.cell.a * sx, l.cell.b * sy, l.cell.c * sz)
    const sigmaG = resolution && resolution > 0
      ? Math.max(0.65, Math.min(1.8, Math.max(resolution * 0.28, maxVox * 0.7)))
      : Math.max(0.75, Math.min(1.8, maxVox * 0.85))
    const inv2s2 = 1 / (2 * sigmaG * sigmaG)
    const maskR = Math.max(2.2, Math.min(3.4, sigmaG * 2.5))
    const maskR2 = maskR * maskR

    const m00 = o[0] * sx, m01 = o[1] * sy, m02 = o[2] * sz, t0 = o[0] * fx0 + o[1] * fy0 + o[2] * fz0
    const m10 = o[3] * sx, m11 = o[4] * sy, m12 = o[5] * sz, t1 = o[3] * fx0 + o[4] * fy0 + o[5] * fz0
    const m20 = o[6] * sx, m21 = o[7] * sy, m22 = o[8] * sz, t2 = o[6] * fx0 + o[7] * fy0 + o[8] * fz0

    const ATOM_Z: Record<string, number> = {
      C: 6, N: 7, O: 8, F: 9, NA: 11, MG: 12, P: 15, S: 16, CL: 17,
      K: 19, CA: 20, MN: 25, FE: 26, CO: 27, NI: 28, CU: 29, ZN: 30, SE: 34, BR: 35, I: 53,
    }

    const out = new Float32Array(residues.length)
    out.fill(Number.NaN)

    const ax: number[] = []
    const ay: number[] = []
    const az: number[] = []
    const aw: number[] = []

    for (let ri = 0; ri < residues.length; ri++) {
      const r = residues[ri]
      if (r.water) continue
      ax.length = 0; ay.length = 0; az.length = 0; aw.length = 0
      let minX = Infinity, minY = Infinity, minZ = Infinity
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity

      for (let ai = r.start; ai < r.end; ai++) {
        const el = elements[ai]
        if (el === 'H') continue
        const x = positions[ai * 3]
        const y = positions[ai * 3 + 1]
        const z = positions[ai * 3 + 2]
        ax.push(x); ay.push(y); az.push(z)
        aw.push(ATOM_Z[el.toUpperCase()] ?? 7)
        if (x < minX) minX = x; if (x > maxX) maxX = x
        if (y < minY) minY = y; if (y > maxY) maxY = y
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
      }
      const nA = ax.length
      if (nA === 0) continue

      const pad = maskR + maxVox * 0.5
      let ix0 = nx - 1, iy0 = ny - 1, iz0 = nz - 1
      let ix1 = 0, iy1 = 0, iz1 = 0
      for (let c = 0; c < 8; c++) {
        const px = c & 1 ? maxX + pad : minX - pad
        const py = c & 2 ? maxY + pad : minY - pad
        const pz = c & 4 ? maxZ + pad : minZ - pad
        const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
        const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
        const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
        if (gx < ix0) ix0 = gx; if (gx > ix1) ix1 = gx
        if (gy < iy0) iy0 = gy; if (gy > iy1) iy1 = gy
        if (gz < iz0) iz0 = gz; if (gz > iz1) iz1 = gz
      }
      const loX = Math.max(0, Math.floor(ix0))
      const loY = Math.max(0, Math.floor(iy0))
      const loZ = Math.max(0, Math.floor(iz0))
      const hiX = Math.min(nx - 1, Math.ceil(ix1))
      const hiY = Math.min(ny - 1, Math.ceil(iy1))
      const hiZ = Math.min(nz - 1, Math.ceil(iz1))
      if (loX > hiX || loY > hiY || loZ > hiZ) continue

      let cnt = 0
      let sumX = 0, sumY = 0, sumXX = 0, sumYY = 0, sumXY = 0

      for (let k = loZ; k <= hiZ; k++) {
        const zOffX = m02 * k + t0, zOffY = m12 * k + t1, zOffZ = m22 * k + t2
        const kOff = k * ny
        for (let j = loY; j <= hiY; j++) {
          const yzX = zOffX + m01 * j, yzY = zOffY + m11 * j, yzZ = zOffZ + m21 * j
          const rowBase = (kOff + j) * nx
          for (let i = loX; i <= hiX; i++) {
            const wx = yzX + m00 * i
            const wy = yzY + m10 * i
            const wz = yzZ + m20 * i
            let calc = 0
            let inside = false
            for (let a = 0; a < nA; a++) {
              const dx = wx - ax[a]
              const dy = wy - ay[a]
              const dz = wz - az[a]
              const d2 = dx * dx + dy * dy + dz * dz
              if (d2 <= maskR2) {
                inside = true
                calc += aw[a] * Math.exp(-d2 * inv2s2)
              }
            }
            if (!inside) continue
            const obs = grid[rowBase + i] - mean
            cnt++
            sumX += obs
            sumY += calc
            sumXX += obs * obs
            sumYY += calc * calc
            sumXY += obs * calc
          }
        }
      }

      if (cnt < 4) continue
      const cov = cnt * sumXY - sumX * sumY
      const varX = cnt * sumXX - sumX * sumX
      const varY = cnt * sumYY - sumY * sumY
      if (varX > 1e-12 && varY > 1e-12) {
        out[ri] = Math.max(-1, Math.min(1, cov / Math.sqrt(varX * varY)))
      }
    }
    return out
  }

  private disposeMapGeometry() {
    const l = this.mapLayer
    if (!l) return
    for (const mesh of l.meshes) {
      this.mapGroup.remove(mesh)
      mesh.geometry.dispose()
      ;(mesh.material as THREE.Material).dispose()
    }
    l.meshes = []
    for (const wire of l.wires) {
      this.mapGroup.remove(wire)
      wire.geometry.dispose()
      ;(wire.material as THREE.Material).dispose()
    }
    l.wires = []
  }

  /**
   * 选区局部裁剪（Zone Carve）：从全密度网格裁出目标原子周围 radius Å 的球面掩码子网格。
   * 使用空间哈希（桶边长 = radius）加速，O(1) 判断体素是否在任意原子 radius Å 内；
   * 掩码外体素置为 l.mean（同时低于正峰且高于负峰），天然兼容常规 Cryo-EM/2Fo−Fc 与 ±σ Fo−Fc 差图。
   */
  private buildCarvedSubgrid(l: MapLayerState): {
    grid: Float32Array
    dims: [number, number, number]
    fracOrigin: [number, number, number]
  } | null {
    const zone = l.zone
    if (!zone || zone.centers.length < 3) return null
    const centers = zone.centers
    const nAtoms = Math.floor(centers.length / 3)
    const radius = zone.radius
    const r2 = radius * radius
    const [nx, ny, nz] = l.dims
    const [fx0, fy0, fz0] = l.fracOrigin
    const [sx, sy, sz] = l.fracStep
    const { o, oi } = orthoMatrix(l.cell)

    // 1. 计算目标原子世界包围盒（Å），外扩 radius + 最大体素尺寸
    let minX = Infinity, minY = Infinity, minZ = Infinity
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
    for (let a = 0; a < nAtoms; a++) {
      const x = centers[a * 3], y = centers[a * 3 + 1], z = centers[a * 3 + 2]
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    }
    const maxVox = Math.max(l.cell.a * sx, l.cell.b * sy, l.cell.c * sz)
    const pad = radius + maxVox * 1.5

    // 2. 将扩展包围盒 8 角点投影到体素索引空间
    let ix0 = nx - 1, iy0 = ny - 1, iz0 = nz - 1
    let ix1 = 0, iy1 = 0, iz1 = 0
    for (let c = 0; c < 8; c++) {
      const px = c & 1 ? maxX + pad : minX - pad
      const py = c & 2 ? maxY + pad : minY - pad
      const pz = c & 4 ? maxZ + pad : minZ - pad
      const gx = ((oi[0] * px + oi[1] * py + oi[2] * pz) - fx0) / sx
      const gy = ((oi[3] * px + oi[4] * py + oi[5] * pz) - fy0) / sy
      const gz = ((oi[6] * px + oi[7] * py + oi[8] * pz) - fz0) / sz
      if (gx < ix0) ix0 = gx; if (gx > ix1) ix1 = gx
      if (gy < iy0) iy0 = gy; if (gy > iy1) iy1 = gy
      if (gz < iz0) iz0 = gz; if (gz > iz1) iz1 = gz
    }
    const loX = Math.max(0, Math.floor(ix0) - 1)
    const loY = Math.max(0, Math.floor(iy0) - 1)
    const loZ = Math.max(0, Math.floor(iz0) - 1)
    const hiX = Math.min(nx - 1, Math.ceil(ix1) + 1)
    const hiY = Math.min(ny - 1, Math.ceil(iy1) + 1)
    const hiZ = Math.min(nz - 1, Math.ceil(iz1) + 1)
    const snx = hiX - loX + 1
    const sny = hiY - loY + 1
    const snz = hiZ - loZ + 1
    if (snx < 2 || sny < 2 || snz < 2) {
      return { grid: new Float32Array(8).fill(l.mean), dims: [2, 2, 2], fracOrigin: l.fracOrigin }
    }

    // 3. 构建目标原子空间哈希桶（桶大小 = max(1.5, radius) Å）
    const cellSz = Math.max(1.5, radius)
    const invCell = 1 / cellSz
    const buckets = new Map<string, number[]>()
    for (let a = 0; a < nAtoms; a++) {
      const bx = Math.floor(centers[a * 3] * invCell)
      const by = Math.floor(centers[a * 3 + 1] * invCell)
      const bz = Math.floor(centers[a * 3 + 2] * invCell)
      const key = `${bx},${by},${bz}`
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(a)
    }

    // 4. 逐体素球面裁剪：外层 1 体素保持 l.mean 使裁剪边缘干净闭合
    const subGrid = new Float32Array(snx * sny * snz)
    subGrid.fill(l.mean)
    const m00 = o[0] * sx, m01 = o[1] * sy, m02 = o[2] * sz, t0 = o[0] * fx0 + o[1] * fy0 + o[2] * fz0
    const m10 = o[3] * sx, m11 = o[4] * sy, m12 = o[5] * sz, t1 = o[3] * fx0 + o[4] * fy0 + o[5] * fz0
    const m20 = o[6] * sx, m21 = o[7] * sy, m22 = o[8] * sz, t2 = o[6] * fx0 + o[7] * fy0 + o[8] * fz0

    for (let k = 1; k < snz - 1; k++) {
      const gk = loZ + k
      const zOffX = m02 * gk + t0, zOffY = m12 * gk + t1, zOffZ = m22 * gk + t2
      const srcK = gk * ny
      const dstK = k * sny
      for (let j = 1; j < sny - 1; j++) {
        const gj = loY + j
        const yzX = zOffX + m01 * gj, yzY = zOffY + m11 * gj, yzZ = zOffZ + m21 * gj
        const srcBase = (srcK + gj) * nx
        const dstBase = (dstK + j) * snx
        for (let i = 1; i < snx - 1; i++) {
          const gi = loX + i
          const wx = yzX + m00 * gi
          const wy = yzY + m10 * gi
          const wz = yzZ + m20 * gi
          const bx = Math.floor(wx * invCell)
          const by = Math.floor(wy * invCell)
          const bz = Math.floor(wz * invCell)
          let inside = false
          outer: for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
                if (!list) continue
                for (let p = 0; p < list.length; p++) {
                  const a3 = list[p] * 3
                  const ex = wx - centers[a3]
                  const ey = wy - centers[a3 + 1]
                  const ez = wz - centers[a3 + 2]
                  if (ex * ex + ey * ey + ez * ez <= r2) {
                    inside = true
                    break outer
                  }
                }
              }
            }
          }
          if (inside) subGrid[dstBase + i] = l.grid[srcBase + gi]
        }
      }
    }

    return {
      grid: subGrid,
      dims: [snx, sny, snz],
      fracOrigin: [fx0 + loX * sx, fy0 + loY * sy, fz0 + loZ * sz],
    }
  }

  /** 将 Marching Cubes 结果提交至 Three.js 密度图层几何（Coarse 粗预览与 Fine 精网格共用） */
  private commitMapMeshResults(
    l: MapLayerState,
    isoDefs: { level: number; color: string; role: 'pos' | 'neg' | 'core' | 'outer'; opacity: number; solid: boolean; allowWire: boolean; renderOrder: number }[],
    results: AsyncMcResult[],
    m: THREE.Matrix4,
    syncStore: boolean,
  ) {
    this.disposeMapGeometry()
    let tris = 0
    let truncated = false
    let skipWire = false
    for (let idx = 0; idx < isoDefs.length; idx++) {
      const def = isoDefs[idx]
      const res = results[idx]
      if (!res) continue
      tris += Math.floor(res.count / 3)
      truncated = truncated || res.truncated
      if (!res.count) continue
      // 叠加模式在高三角数时省略网格线（线段过重视觉噪声也大；双面再减半阈值）
      if (l.mode === 'both' && res.count / 3 > 250_000 / isoDefs.length) skipWire = true
      if (l.mode !== 'mesh') {
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(res.positions, 3))
        geo.setAttribute('normal', new THREE.BufferAttribute(res.normals, 3))
        geo.applyMatrix4(m)
        const mat = new THREE.MeshStandardMaterial({
          color: def.color,
          transparent: def.opacity < 0.99,
          opacity: def.opacity,
          depthWrite: def.solid,
          side: THREE.DoubleSide,
          roughness: def.role === 'core' ? 0.55 : 0.85,
          metalness: 0,
        })
        mat.clippingPlanes = this.clippingPlanes
        const mesh = new THREE.Mesh(geo, mat)
        mesh.userData.mapRole = def.role
        mesh.renderOrder = def.renderOrder
        mesh.visible = l.visible
        this.mapGroup.add(mesh)
        l.meshes.push(mesh)
      }
      if (l.mode !== 'surface' && !skipWire && def.allowWire) {
        // 三角边 → LineSegments（每三角 3 边 6 顶点；与 isomesh 等价）
        const trisN = Math.floor(res.count / 3)
        const linePos = new Float32Array(trisN * 18)
        for (let t = 0; t < trisN; t++) {
          const p = t * 9
          const q = t * 18
          for (let e = 0; e < 3; e++) {
            const a = p + e * 3
            const b = p + ((e + 1) % 3) * 3
            linePos[q + e * 6] = res.positions[a]
            linePos[q + e * 6 + 1] = res.positions[a + 1]
            linePos[q + e * 6 + 2] = res.positions[a + 2]
            linePos[q + e * 6 + 3] = res.positions[b]
            linePos[q + e * 6 + 4] = res.positions[b + 1]
            linePos[q + e * 6 + 5] = res.positions[b + 2]
          }
        }
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(linePos, 3))
        geo.applyMatrix4(m)
        const mat = new THREE.LineBasicMaterial({
          color: def.color, transparent: true, opacity: Math.min(1, l.opacity + 0.5), depthWrite: false,
        })
        mat.clippingPlanes = this.clippingPlanes
        const wire = new THREE.LineSegments(geo, mat)
        wire.userData.mapRole = def.role
        wire.renderOrder = 5
        wire.visible = l.visible
        this.mapGroup.add(wire)
        l.wires.push(wire)
      }
    }
    l.triangles = tris
    l.truncated = truncated
    if ((l.colorZone || l.localRes) && !l.difference) {
      this.applyMapColorZoneToAll()
    }
    if (syncStore) {
      const ms = useMapStore.getState()
      if (ms.info && (ms.info.triangles !== l.triangles || ms.info.truncated !== l.truncated)) {
        ms.setInfo({ ...ms.info, triangles: l.triangles, truncated: l.truncated })
      }
    }
  }

  /** marching cubes 等值面/网格重建（v7.0-C 渐进式双阶段 Coarse→Fine 异步调度；支持单面/双层/差图/选区局部裁剪） */
  private rebuildMapMesh() {
    const l = this.mapLayer
    if (!l) return
    const rebuildSeq = ++this.mapRebuildSeq
    cancelPendingMcJobs()
    const isoDefs: { level: number; color: string; role: 'pos' | 'neg' | 'core' | 'outer'; opacity: number; solid: boolean; allowWire: boolean; renderOrder: number }[] = l.difference
      ? [
          { level: l.mean + l.iso * l.rms, color: l.color, role: 'pos', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 },
          { level: l.mean - l.isoNeg * l.rms, color: l.negColor, role: 'neg', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 },
        ]
      : l.dualContour
        ? [
            // 高阈值实心核心（先渲染并写入深度，呈现清晰高分辨二级结构/侧链骨架）
            { level: l.mean + l.iso * l.rms, color: l.color, role: 'core', opacity: l.opacity, solid: l.opacity >= 0.92, allowWire: true, renderOrder: 3 },
            // 低阈值半透明外包络（后渲染不写深度，展现柔性区域/胶束/整体轮廓）
            { level: l.mean + l.outerIso * l.rms, color: l.outerColor, role: 'outer', opacity: l.outerOpacity, solid: false, allowWire: false, renderOrder: 5 },
          ]
        : [{ level: l.mean + l.iso * l.rms, color: l.color, role: 'pos', opacity: l.opacity, solid: false, allowWire: true, renderOrder: 4 }]

    const carved = this.buildCarvedSubgrid(l)
    const activeGrid = carved ? carved.grid : l.grid
    const [nx, ny, nz] = carved ? carved.dims : l.dims
    const [fx, fy, fz] = carved ? carved.fracOrigin : l.fracOrigin

    // grid 索引 → 世界笛卡尔（PDB 正交化）：cart = O·(fracOrigin + step·grid)
    const o = orthoMatrix(l.cell).o
    const [sx, sy, sz] = l.fracStep
    const m = new THREE.Matrix4().set(
      o[0] * sx, o[1] * sy, o[2] * sz, o[0] * fx + o[1] * fy + o[2] * fz,
      o[3] * sx, o[4] * sy, o[5] * sz, o[3] * fx + o[4] * fy + o[5] * fz,
      o[6] * sx, o[7] * sy, o[8] * sz, o[6] * fx + o[7] * fy + o[8] * fz,
      0, 0, 0, 1,
    )
    // 面模式上限 60 万；网格模式上限 15 万（纯线渲染轻）；双面上限减半防内存峰值
    const cap = (l.mode === 'mesh' ? 150_000 : 600_000) / isoDefs.length
    const retryCap = cap * (l.mode === 'mesh' ? 8 : 2)
    const forceProgressive = this.pointerDragging && this.interactiveLodEnabled
    const isStillCurrent = () => !this.disposed && this.mapRebuildSeq === rebuildSeq && this.mapLayer === l

    const expandTruncated = (results: AsyncMcResult[]): AsyncMcResult[] =>
      results.map((res, idx) => {
        if (!res.truncated) return res
        // 自适应上限：差图低 σ 或双层外包络等值面截断时重试扩容
        const retry = marchingCubesLod(activeGrid, nx, ny, nz, isoDefs[idx].level, retryCap, { interactive: false })
        return { ...retry, pass: res.pass, ms: res.ms, jobId: res.jobId, superseded: false }
      })

    let didCoarse = false
    if (isoDefs.length === 1) {
      void runProgressiveMarchingCubes(
        {
          data: activeGrid,
          nx,
          ny,
          nz,
          iso: isoDefs[0].level,
          maxTriangles: cap,
          forceProgressive,
          yieldDelayMs: 16,
        },
        {
          onCoarse: (coarse) => {
            if (!isStillCurrent()) return
            didCoarse = true
            this.commitMapMeshResults(l, isoDefs, [coarse], m, false)
          },
          onFine: (fine) => {
            if (!isStillCurrent() || fine.superseded) return
            this.commitMapMeshResults(l, isoDefs, expandTruncated([fine]), m, didCoarse)
          },
        },
      )
    } else {
      void runProgressiveMarchingCubesBatch(
        isoDefs.map((def) => ({
          data: activeGrid,
          nx,
          ny,
          nz,
          iso: def.level,
          maxTriangles: cap,
          forceProgressive,
          yieldDelayMs: 16,
        })),
        {
          onCoarse: (coarseList) => {
            if (!isStillCurrent()) return
            didCoarse = true
            this.commitMapMeshResults(l, isoDefs, coarseList, m, false)
          },
          onFine: (fineList) => {
            if (!isStillCurrent()) return
            this.commitMapMeshResults(l, isoDefs, expandTruncated(fineList), m, didCoarse)
          },
        },
      )
    }
  }

  /**
   * 统一密度图逐顶点着色（ChimeraX Color Zone 或 Cryo-EM 局部分辨率图 Local Resolution）：
   * 仅更新几何体 color 属性，无需重跑 Marching Cubes。
   */
  private applyMapColorZoneToAll() {
    const l = this.mapLayer
    if (!l) return
    const lr = l.difference ? null : l.localRes
    if (lr) {
      const fb = new THREE.Color(l.color)
      const rgb: [number, number, number] = [0, 0, 0]
      const paintLocRes = (geo: THREE.BufferGeometry) => {
        const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
        if (!posAttr) return
        const vCount = posAttr.count
        const outColors = new Float32Array(vCount * 3)
        for (let v = 0; v < vCount; v++) {
          const val = sampleLocResAtWorld(lr.map, posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v))
          if (Number.isFinite(val)) {
            locResToLinearRgb(val, lr.minA, lr.maxA, lr.palette, rgb)
            outColors[v * 3] = rgb[0]
            outColors[v * 3 + 1] = rgb[1]
            outColors[v * 3 + 2] = rgb[2]
          } else {
            outColors[v * 3] = fb.r
            outColors[v * 3 + 1] = fb.g
            outColors[v * 3 + 2] = fb.b
          }
        }
        geo.setAttribute('color', new THREE.BufferAttribute(outColors, 3))
      }
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        paintLocRes(mesh.geometry)
        const m = mesh.material as THREE.MeshStandardMaterial
        m.vertexColors = true
        m.color.set('#ffffff')
        m.needsUpdate = true
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        paintLocRes(wire.geometry)
        const m = wire.material as THREE.LineBasicMaterial
        m.vertexColors = true
        m.color.set('#ffffff')
        m.needsUpdate = true
      }
      return
    }
    const cz = l.difference ? null : l.colorZone

    if (!cz || cz.centers.length < 3) {
      for (let i = 0; i < l.meshes.length; i++) {
        const mesh = l.meshes[i]
        const role = (mesh.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        if (mesh.geometry.getAttribute('color')) mesh.geometry.deleteAttribute('color')
        const m = mesh.material as THREE.MeshStandardMaterial
        m.vertexColors = false
        m.color.set(role === 'outer' ? l.outerColor : role === 'neg' ? l.negColor : l.color)
        m.needsUpdate = true
      }
      for (let i = 0; i < l.wires.length; i++) {
        const wire = l.wires[i]
        const role = (wire.userData.mapRole as string | undefined) ?? (i === 0 ? 'pos' : 'neg')
        if (wire.geometry.getAttribute('color')) wire.geometry.deleteAttribute('color')
        const m = wire.material as THREE.LineBasicMaterial
        m.vertexColors = false
        m.color.set(role === 'neg' ? l.negColor : l.color)
        m.needsUpdate = true
      }
      return
    }

    const centers = cz.centers
    const colors = cz.colors
    const nAtoms = Math.floor(centers.length / 3)
    const radius = cz.radius
    const r2 = radius * radius
    const cellSz = Math.max(2.0, radius)
    const invCell = 1 / cellSz

    const buckets = new Map<string, number[]>()
    for (let a = 0; a < nAtoms; a++) {
      const bx = Math.floor(centers[a * 3] * invCell)
      const by = Math.floor(centers[a * 3 + 1] * invCell)
      const bz = Math.floor(centers[a * 3 + 2] * invCell)
      const key = `${bx},${by},${bz}`
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(a)
    }

    const paintGeometry = (geo: THREE.BufferGeometry, fallbackHex: string) => {
      const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined
      if (!posAttr) return
      const vCount = posAttr.count
      const outColors = new Float32Array(vCount * 3)
      const fb = new THREE.Color(fallbackHex)
      const fbR = fb.r, fbG = fb.g, fbB = fb.b

      for (let v = 0; v < vCount; v++) {
        const vx = posAttr.getX(v)
        const vy = posAttr.getY(v)
        const vz = posAttr.getZ(v)
        const bx = Math.floor(vx * invCell)
        const by = Math.floor(vy * invCell)
        const bz = Math.floor(vz * invCell)
        let bestAtom = -1
        let bestD2 = r2
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              const list = buckets.get(`${bx + dx},${by + dy},${bz + dz}`)
              if (!list) continue
              for (let idx = 0; idx < list.length; idx++) {
                const a = list[idx]
                const ddx = vx - centers[a * 3]
                const ddy = vy - centers[a * 3 + 1]
                const ddz = vz - centers[a * 3 + 2]
                const d2 = ddx * ddx + ddy * ddy + ddz * ddz
                if (d2 <= bestD2) {
                  bestD2 = d2
                  bestAtom = a
                }
              }
            }
          }
        }
        if (bestAtom >= 0) {
          outColors[v * 3] = colors[bestAtom * 3]
          outColors[v * 3 + 1] = colors[bestAtom * 3 + 1]
          outColors[v * 3 + 2] = colors[bestAtom * 3 + 2]
        } else {
          outColors[v * 3] = fbR
          outColors[v * 3 + 1] = fbG
          outColors[v * 3 + 2] = fbB
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(outColors, 3))
    }

    for (let i = 0; i < l.meshes.length; i++) {
      const mesh = l.meshes[i]
      const role = (mesh.userData.mapRole as string | undefined) ?? 'pos'
      paintGeometry(mesh.geometry, role === 'outer' ? l.outerColor : cz.baseColor)
      const m = mesh.material as THREE.MeshStandardMaterial
      m.vertexColors = true
      m.color.set('#ffffff')
      m.needsUpdate = true
    }
    for (let i = 0; i < l.wires.length; i++) {
      const wire = l.wires[i]
      paintGeometry(wire.geometry, cz.baseColor)
      const m = wire.material as THREE.LineBasicMaterial
      m.vertexColors = true
      m.color.set('#ffffff')
      m.needsUpdate = true
    }
  }

  // ---------- 动画录制（WebM） ----------

  get isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording'
  }

  get recordingElapsed(): number {
    return this.isRecording ? (performance.now() - this.recordStartT) / 1000 : 0
  }

  /** 开始录制画布（默认 30fps / 16Mbps 高清 WebM）；返回是否成功 */
  startRecording(fps = 30, bitrate = 16_000_000): boolean {
    if (this.isRecording) return true
    try {
      const stream = this.canvas.captureStream(fps)
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find(m => MediaRecorder.isTypeSupported(m))
      if (!mime) { stream.getTracks().forEach(t => t.stop()); return false } // r98-f1：不录制也要停轨道（captureStream 即占用）
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate })
      this.recordChunks = []
      rec.ondataavailable = e => {
        if (e.data.size > 0) this.recordChunks.push(e.data)
      }
      rec.start(250)
      this.recorder = rec
      this.recorderStream = stream // r98-f1：保留引用——onstop 停轨道（旧版从不 stop，反复录制累积存活的画布捕获轨道）
      this.recordStartT = performance.now()
      return true
    } catch {
      return false
    }
  }

  /** 停止录制并返回 WebM Blob（未在录制返回 null） */
  stopRecording(): Promise<Blob | null> {
    const rec = this.recorder
    if (!rec || rec.state !== 'recording') return Promise.resolve(null)
    return new Promise(resolve => {
      this.recordResolve = resolve
      rec.onstop = () => {
        const blob = this.recordChunks.length ? new Blob(this.recordChunks, { type: 'video/webm' }) : null
        this.recorder = null
        this.recordResolve = null
        // r98-f1：停画布捕获轨道（录完即释放；录制中重建画布捕获的窗口最小化）
        this.recorderStream?.getTracks().forEach(t => t.stop())
        this.recorderStream = null
        resolve(blob)
      }
      rec.stop()
    })
  }

  /** r99-main：rep 选择表达式里的动态词依赖签名——sele/sel（当前选择）、命名选择
   *  （indices 快照或 expr）、modelN（结构表序）在 buildRep 时经 buildNamedMasks 实时
   *  求值，但其输入不在 r99-f1 哈希四元组内 → 引用型 rep 停留创建时刻的原子集。
   *  策略：仅对引用了动态词的 rep 附加签名（静态 rep 零开销，选择高亮走
   *  view.selectionRev 独立通道不受影响）；所引名字集合/内容/选择 rev/结构表长
   *  变化即哈希失配重建。sync/buildRep 两侧均读 useMolStore.getState() 活状态，
   *  同一同步 tick 内必然一致（公式分叉 = 永不命中缓存，五处共用本方法唯一事实源） */
  private repDynSelKey(entry: StructureEntry, rep: RepConfig): string {
    const sel = rep.excludeSelections?.length
      ? `${rep.selection} ${rep.excludeSelections.join(' ')}`
      : rep.selection
    const impostorTag = rep.type === 'spacefill' ? `|imp:${useImpostorStore.getState().mode}` : ''
    if (!sel || !/[A-Za-z]/.test(sel)) return impostorTag
    const store = useMolStore.getState()
    let out = ''
    // 当前选择（sele/sel；zone 改写形式也含 sele）
    if (/(^|[^A-Za-z0-9_])(sele|sel)(?![A-Za-z0-9_])/.test(sel)) {
      out += `se:${store.selection.structureId ?? ''}:${store.selection.rev}`
    }
    // 命名选择（本结构的；含引用名集合 + 内容签名——同名换内容也失配）
    const nsFor = store.namedSelections.filter(n => n.structureId === entry.id)
    if (nsFor.length) {
      const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const refs = nsFor.filter(n => new RegExp(`(^|[^A-Za-z0-9_])${esc(n.name)}(?![A-Za-z0-9_])`).test(sel))
      if (refs.length) {
        const sigOf = (n: typeof refs[number]) => {
          if (n.indices) {
            let h = 7
            for (let k = 0; k < n.indices.length; k++) h = (Math.imul(h, 31) + n.indices[k]) | 0
            return `i${n.indices.length}:${h}`
          }
          return `e${n.expr}`
        }
        out += `|ns:${refs.map(n => n.name).join(',')}|${refs.map(sigOf).join(';')}`
      }
    }
    // ChimeraX modelN（结构表序变化即语义变化）
    if (/(^|[^A-Za-z0-9_])model\d+(?![A-Za-z0-9_])/.test(sel)) {
      out += `|mdl:${store.structures.length}`
    }
    return out + impostorTag
  }

  private buildRep(entry: StructureEntry, rep: RepConfig, data: StructureData, view: StructureView, settings: Settings, filtersKey: string) {
    const named = buildNamedMasks(entry.id, data)
    const res = evaluateSelection(rep.selection, { structure: data, named })
    const store = useMolStore
    if (res.error) {
      // 静默写回错误（不 bump visualRev，避免循环）
      if (rep.error !== res.error) {
        store.setState(s => ({
          structures: s.structures.map(x => x.id === entry.id
            ? { ...x, reps: x.reps.map(r => r.id === rep.id ? { ...r, error: res.error } : r) }
            : x),
        }))
      }
      const build: RepBuild = { group: new THREE.Group(), pickables: [], dispose: () => {} }
      // r99-f1：错误分支同样自增 buildSeq（旧几何已被 sync 侧 dispose，克隆须重克隆）
      // + 哈希并入 colorRev + r99-main dynSelKey
      view.buildSeq++
      view.reps.set(rep.id, { hash: JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)]), build })
      return
    }
    if (rep.error) {
      store.setState(s => ({
        structures: s.structures.map(x => x.id === entry.id
          ? { ...x, reps: x.reps.map(r => r.id === rep.id ? { ...r, error: undefined } : r) }
          : x),
      }))
    }
    // 过滤 V4-C 表示法级局部隐藏排除掩码（hide <rep> <sel>）
    const mask = res.mask
    if (rep.excludeSelections?.length) {
      for (const exExpr of rep.excludeSelections) {
        const exRes = evaluateSelection(exExpr, { structure: data, named })
        if (!exRes.error) {
          for (let i = 0; i < mask.length; i++) {
            if (exRes.mask[i]) mask[i] = 0
          }
        }
      }
    }
    // 过滤氢 / 水 / 隐藏链组（isolate / chains hide 链隔离：隐藏链组原子不进几何）
    const hiddenGroups = entry.hiddenChains?.length ? new Set(entry.hiddenChains) : null
    if (settings.hideHydrogens || settings.hideWater || hiddenGroups) {
      const cg = hiddenGroups ? atomChainGroups(data) : null
      for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue
        if (cg && hiddenGroups!.has(cg[i])) { mask[i] = 0; continue }
        if (settings.hideHydrogens) {
          const e = data.atoms.elements[i]
          if (e === 'H' || e === 'D') { mask[i] = 0; continue }
        }
        if (settings.hideWater && data.residues[data.atomResidue[i]].water) mask[i] = 0
      }
    }
    const atomIdx: number[] = []
    for (let i = 0; i < mask.length; i++) if (mask[i]) atomIdx.push(i)
    // 颜色
    // r123-a hover 试穿：ui.previewScheme 非 null 且该 rep 属活动结构时，渲染颜色临时
    // 以试穿方案替代 rep.colorScheme（覆盖色照常叠加——试穿展示「应用后的完整效果」）。
    // 重建触发链：setPreviewScheme bump 活动 entry.colorRev → rep 哈希失效 → 此处重建。
    const uiState = store.getState().ui
    const previewing = uiState.previewScheme != null && entry.id === store.getState().activeId
    const colors = computeAtomColors(data, previewing ? uiState.previewScheme! : rep.colorScheme, { uniformColor: rep.uniformColor })
    const overrides = Object.keys(entry.colorOverrides)
    if (overrides.length) {
      const c = new THREE.Color()
      for (const k of overrides) {
        const i = Number(k)
        if (i >= data.atoms.count) continue
        c.set(entry.colorOverrides[i])
        colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b
      }
    }
    const opts = { quality: settings.quality }
    let build: RepBuild
    switch (rep.type) {
      case 'spacefill': {
        const impMode = useImpostorStore.getState().mode
        if (this.renderer.capabilities.isWebGL2 && shouldUseSphereImpostor(atomIdx.length, impMode)) {
          const n = atomIdx.length
          const centers = new Float32Array(n * 3)
          const radii = new Float32Array(n)
          const colArr = new Float32Array(n * 3)
          const atomMap = new Int32Array(n)
          const pos = data.atoms.positions
          for (let k = 0; k < n; k++) {
            const i = atomIdx[k]
            const k3 = k * 3
            const i3 = i * 3
            centers[k3] = pos[i3]
            centers[k3 + 1] = pos[i3 + 1]
            centers[k3 + 2] = pos[i3 + 2]
            radii[k] = elementInfo(data.atoms.elements[i]).vdw * rep.ballScale
            colArr[k3] = colors[i3]
            colArr[k3 + 1] = colors[i3 + 1]
            colArr[k3 + 2] = colors[i3 + 2]
            atomMap[k] = i
          }
          const mesh = createSphereImpostorMesh(centers, radii, colArr, {
            radiusScale: 1.0,
            specular: settings.specular ? 0.22 : 0,
          })
          mesh.userData.isSphereImpostor = true
          mesh.userData.impostorAtoms = n
          mesh.userData.impostorPick = { centers, radii, atomMap }
          const group = new THREE.Group()
          group.add(mesh)
          build = {
            group,
            pickables: [{ mesh, kind: 'spheres', atomMap }],
            dispose: () => {
              mesh.geometry.dispose()
              ;(mesh.material as THREE.Material).dispose()
            },
          }
        } else {
          build = buildSpheres(data, atomIdx, colors, 'vdw', rep.ballScale, opts)
        }
        break
      }
      case 'ballstick':
      case 'sticks': {
        const group = new THREE.Group()
        const pickables: Pickable[] = []
        const disposes: (() => void)[] = []
        if (rep.type === 'ballstick') {
          const b = buildSpheres(data, atomIdx, colors, 'fixed', 0.22 * rep.ballScale, opts)
          group.add(b.group); pickables.push(...b.pickables); disposes.push(b.dispose)
        }
        const s = buildSticks(data, mask, atomIdx.length, colors, rep.stickRadius, opts)
        group.add(s.group); pickables.push(...s.pickables); disposes.push(s.dispose)
        build = { group, pickables, dispose: () => disposes.forEach(d => d()) }
        break
      }
      case 'lines':
        build = buildLines(data, mask, colors)
        break
      case 'cartoon':
        build = buildCartoon(data, mask, colors, rep.cartoonWidth, opts)
        break
      case 'putty':
        build = buildCartoon(data, mask, colors, rep.cartoonWidth, opts, { putty: true, puttyRange: rep.puttyRange })
        break
      case 'surface':
        build = buildSurface(data, atomIdx, colors, rep)
        break
      default:
        build = { group: new THREE.Group(), pickables: [], dispose: () => {} }
    }
    build.group.visible = rep.visible
    for (const p of build.pickables) {
      p.mesh.userData.enginePick = { pick: p, structureId: entry.id }
    }
    view.repContainer.add(build.group)
    // 存储哈希与 sync() 侧计算保持一致（否则 rep 永不命中缓存逐帧重建）；
    // r99-f1：哈希并入 colorRev + 自增 buildSeq（对称克隆失效链权威源）+ r99-main dynSelKey
    view.buildSeq++
    view.reps.set(rep.id, { hash: JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)]), build })
    this.pickablesCache = null
    // 材质统一挂裁剪平面；同时应用当前高光设置（新建材质也遵循 specular 开关）
    build.group.traverse(o => {
      const mesh = o as THREE.Mesh
      if (mesh.material) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        for (const m of mats) {
          ;(m as THREE.Material).clippingPlanes = this.clippingPlanes
          // 切层封盖：背面平面色补丁（side 在遍历后统一按当前生效状态设置）
          patchCapMaterial(m as THREE.Material)
          const std = m as THREE.MeshStandardMaterial
          if ('roughness' in std && this.settings) {
            if (std.userData.rough0 === undefined) std.userData.rough0 = std.roughness
            std.roughness = this.settings.specular ? std.userData.rough0 : 1
            std.envMapIntensity = this.settings.specular ? 1 : 0
          }
        }
      }
    })
    // 新建材质按当前封盖生效状态切 side（封盖开启时 FrontSide 材质转双面）
    if (capState.on) applyCapSides(build.group, true)
  }

  // ---------- r111-b 报告节 hover 预览高亮（公开 API——无副作用预览通道） ----------

  /** r112-b 预览聚焦 dim 因子：预览薄纱在场期间全部 rep 材质透明度乘此值——
   *  视口外原子退居幕后，青色薄纱目标成为唯一视觉焦点（「先看一眼」的聚焦感）。
   *  0.3 = 实测折中：再低则蛋白轮廓难辨（上下文全失），再高则聚焦感弱。 */
  private static readonly PREVIEW_DIM_FACTOR = 0.3

  /** r112-b：预览聚焦 dim 开关——遍历全部结构 reps 的材质做透明度 save/restore。
   *  材质级 userData.dim0/dimT0（幂等防重复 dim）；对称克隆与原 rep 共享材质
   *  （cloneGroupShallowUserData→clone(true) 不复制材质），遍历 reps 即同时作用
   *  克隆；dim 期间 rep 重建的新材质不受影响（hover 瞬态可接受）；不触碰膜/
   *  测量/氢键等分析层与 preview/highlight 薄纱本体（后者挂 repContainer 直属
   *  不在 reps Map）。透明化保持 depthWrite 原值——遮挡关系不破，仅降低存在感。 */
  private setRepDim(on: boolean) {
    for (const view of this.views.values()) {
      for (const rv of view.reps.values()) {
        rv.build.group.traverse(o => {
          const mtl = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
          if (!mtl) return // traverse 回调内无外层循环可 continue——return 即跳过本对象
          const mats = Array.isArray(mtl) ? mtl : [mtl]
          for (const m of mats) {
            if (!m) continue
            if (on) {
              if (m.userData.dim0 !== undefined) continue // 已 dim（幂等——rep 与克隆共享材质时会重遇）
              m.userData.dim0 = m.opacity
              m.userData.dimT0 = m.transparent
              m.transparent = true
              m.opacity = m.opacity * MolEngine.PREVIEW_DIM_FACTOR
            } else {
              const o0 = m.userData.dim0 as number | undefined
              if (o0 === undefined) continue
              m.opacity = o0
              m.transparent = m.userData.dimT0 as boolean
              delete m.userData.dim0
              delete m.userData.dimT0
            }
          }
        })
      }
    }
  }

  /** 释放选中/预览叠加组内全部几何与材质 */
  private disposeSelectionOverlay(group: THREE.Group) {
    group.traverse(o => {
      const m = o as THREE.Mesh | THREE.Points | THREE.LineSegments
      if (m.geometry) m.geometry.dispose()
      if (m.material) {
        const mats = Array.isArray(m.material) ? m.material : [m.material]
        for (const mtl of mats) mtl.dispose()
      }
    })
  }

  /** 跨结构清旧 preview（hover 切节/切结构时上一预览不留残影）。 */
  private clearPreviewMeshes() {
    for (const view of this.views.values()) {
      if (!view.preview) continue
      view.repContainer.remove(view.preview)
      this.disposeSelectionOverlay(view.preview)
      view.preview = null
    }
  }

  /** 生成统一的「每个选中原子高对比圆点 + 原子间化学键连线」高亮：
   *  - 所有选中原子均显示视角前移的高对比三层圆点（橙/金核心 + 白/深金内环 + 锐利外边），
   *    在 Cartoon 模式下也稳稳浮在螺旋表面不被遮挡，同时保留远端链自然深度遮挡。
   *  - 选中原子间的所有化学键均绘制连线：
   *    * 少量原子/单个或多个氨基酸（≤80 原子）：叠加细 3D 圆柱连杆（突破 WebGL 1px 线宽上限），
   *      即使在纯 Cartoon 模式下也能清晰勾勒选中残基的完整主链+侧链骨架；无键孤立离子额外加 Fresnel 轮廓环。
   *    * 整链/大选择集（>80 原子）：单次 DrawCall 视角前移化学键线框 + 全原子高对比圆点，
   *      整条链一眼醒目且 60fps 零过绘卡顿。 */
  private buildSelectionOverlay(
    data: StructureData,
    indices: number[],
    isLightBg: boolean,
    isPreview: boolean,
  ): THREE.Group {
    const group = new THREE.Group()
    const n = indices.length
    const pos = data.atoms.positions
    const dpr = Math.min(this.renderer.getPixelRatio(), 2)
    const order = isPreview ? 7 : 6

    const primaryHex = isPreview
      ? (isLightBg ? 0x0d9488 : 0x2dd4bf)
      : (isLightBg ? 0xea580c : 0xfbbf24)
    const rimHex = isPreview
      ? (isLightBg ? 0xffffff : 0x0f766e)
      : (isLightBg ? 0xffffff : 0x78350f)
    const outerEdgeHex = isPreview
      ? (isLightBg ? 0x0f766e : 0x99f6e4)
      : (isLightBg ? 0x9a3412 : 0xfef08a)

    // 1) 构建 O(1) 选择集位图并收集选中原子之间的全部化学键
    const selMask = new Uint8Array(data.atoms.count)
    for (let k = 0; k < n; k++) selMask[indices[k]] = 1

    const bonds = data.bonds
    const bondPairs: number[] = []
    for (let bi = 0; bi < bonds.count; bi++) {
      const a = bonds.a[bi]
      const b = bonds.b[bi]
      if (selMask[a] && selMask[b]) {
        bondPairs.push(a, b)
      }
    }
    const bondCount = bondPairs.length >> 1

    // 2) 原子间化学键连线
    if (bondCount > 0) {
      if (n <= 80 && bondCount <= 160) {
        // 氨基酸 / 配体小选择集：3D 细圆柱连杆（立体锐利、不受 WebGL 1px 线宽限制）
        const cylGeo = new THREE.CylinderGeometry(0.11, 0.11, 1, 8, 1)
        const cylMat = new THREE.MeshBasicMaterial({
          color: primaryHex,
          transparent: true,
          opacity: isPreview ? 0.92 : 0.88,
          depthWrite: false,
        })
        const sticks = new THREE.InstancedMesh(cylGeo, cylMat, bondCount)
        const m = new THREE.Matrix4()
        const q = new THREE.Quaternion()
        const s = new THREE.Vector3()
        const pa = new THREE.Vector3()
        const pb = new THREE.Vector3()
        const mid = new THREE.Vector3()
        const dir = new THREE.Vector3()
        for (let k = 0; k < bondCount; k++) {
          const a = bondPairs[k * 2]
          const b = bondPairs[k * 2 + 1]
          pa.set(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2])
          pb.set(pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2])
          dir.subVectors(pb, pa)
          const len = dir.length()
          if (len < 1e-4) continue
          mid.addVectors(pa, pb).multiplyScalar(0.5)
          dir.divideScalar(len)
          q.setFromUnitVectors(UP_VECTOR, dir)
          s.set(1, len, 1)
          m.compose(mid, q, s)
          sticks.setMatrixAt(k, m)
        }
        sticks.instanceMatrix.needsUpdate = true
        sticks.renderOrder = order
        group.add(sticks)
      } else {
        // 整链 / 大选择集：视角前移的化学键线框（单次 DrawCall，整链轮廓一眼分明）
        const lineVerts = new Float32Array(bondCount * 6)
        for (let k = 0; k < bondCount; k++) {
          const a = bondPairs[k * 2]
          const b = bondPairs[k * 2 + 1]
          lineVerts[k * 6] = pos[a * 3]
          lineVerts[k * 6 + 1] = pos[a * 3 + 1]
          lineVerts[k * 6 + 2] = pos[a * 3 + 2]
          lineVerts[k * 6 + 3] = pos[b * 3]
          lineVerts[k * 6 + 4] = pos[b * 3 + 1]
          lineVerts[k * 6 + 5] = pos[b * 3 + 2]
        }
        const lineGeo = new THREE.BufferGeometry()
        lineGeo.setAttribute('position', new THREE.BufferAttribute(lineVerts, 3))
        const lineAlpha = n <= 1500 ? (isLightBg ? 0.72 : 0.68) : (isLightBg ? 0.48 : 0.45)
        const lineMat = new THREE.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          depthTest: true,
          uniforms: {
            uColor: { value: new THREE.Color(primaryHex) },
            uZBias: { value: 1.3 },
            uAlpha: { value: isPreview ? Math.min(0.9, lineAlpha + 0.12) : lineAlpha },
          },
          vertexShader: /* glsl */ `
            uniform float uZBias;
            void main() {
              vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
              mvPos.z = min(mvPos.z + uZBias, -1.0);
              gl_Position = projectionMatrix * mvPos;
            }
          `,
          fragmentShader: /* glsl */ `
            uniform vec3 uColor;
            uniform float uAlpha;
            void main() {
              gl_FragColor = vec4(uColor, uAlpha);
            }
          `,
        })
        const lines = new THREE.LineSegments(lineGeo, lineMat)
        lines.renderOrder = order
        group.add(lines)
      }
    } else if (n <= 24) {
      // 无化学键的孤立原子/金属离子（如 K+）：补充轻量 Fresnel 轮廓环便于一眼定位
      const geo = new THREE.SphereGeometry(1, 18, 12)
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.FrontSide,
        uniforms: {
          uColor: { value: new THREE.Color(primaryHex) },
          uRimColor: { value: new THREE.Color(outerEdgeHex) },
        },
        vertexShader: /* glsl */ `
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          void main() {
            vec4 localPos = vec4(position, 1.0);
            #ifdef USE_INSTANCING
              vec4 mvPos = modelViewMatrix * instanceMatrix * localPos;
              vNormalView = normalize(normalMatrix * mat3(instanceMatrix) * normal);
            #else
              vec4 mvPos = modelViewMatrix * localPos;
              vNormalView = normalize(normalMatrix * normal);
            #endif
            vViewPos = -mvPos.xyz;
            gl_Position = projectionMatrix * mvPos;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor;
          uniform vec3 uRimColor;
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          void main() {
            vec3 n = normalize(vNormalView);
            vec3 v = normalize(vViewPos);
            float fresnel = pow(1.0 - clamp(abs(dot(n, v)), 0.0, 1.0), 1.8);
            float alpha = mix(0.05, 0.92, smoothstep(0.06, 0.86, fresnel));
            gl_FragColor = vec4(mix(uColor, uRimColor, fresnel * 0.45), alpha);
          }
        `,
      })
      const mesh = new THREE.InstancedMesh(geo, mat, n)
      const m = new THREE.Matrix4()
      for (let k = 0; k < n; k++) {
        const i = indices[k]
        const r = elementInfo(data.atoms.elements[i]).vdw * 1.1 + 0.16
        m.makeScale(r, r, r)
        m.setPosition(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
        mesh.setMatrixAt(k, m)
      }
      mesh.instanceMatrix.needsUpdate = true
      mesh.renderOrder = order
      group.add(mesh)
    }

    // 3) 每个选中原子显示视角前移的高对比圆点（点径随选择规模自适应）
    const ptsPos = new Float32Array(n * 3)
    for (let k = 0; k < n; k++) {
      const i = indices[k]
      ptsPos[k * 3] = pos[i * 3]
      ptsPos[k * 3 + 1] = pos[i * 3 + 1]
      ptsPos[k * 3 + 2] = pos[i * 3 + 2]
    }
    const ptsGeo = new THREE.BufferGeometry()
    ptsGeo.setAttribute('position', new THREE.BufferAttribute(ptsPos, 3))

    const sizeScale = n <= 80 ? 420 : n <= 1500 ? 300 : 220
    const minPx = n <= 80 ? 7.0 : n <= 1500 ? 5.0 : 3.6
    const maxPx = n <= 80 ? 12.5 : n <= 1500 ? 8.8 : 6.2

    const ptsMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uColor: { value: new THREE.Color(primaryHex) },
        uHaloColor: { value: new THREE.Color(rimHex) },
        uEdgeColor: { value: new THREE.Color(outerEdgeHex) },
        uZBias: { value: 1.6 },
        uScale: { value: sizeScale * dpr },
        uMinPx: { value: minPx * dpr },
        uMaxPx: { value: maxPx * dpr },
        uAlpha: { value: n <= 1500 ? 0.96 : 0.88 },
      },
      vertexShader: /* glsl */ `
        uniform float uZBias;
        uniform float uScale;
        uniform float uMinPx;
        uniform float uMaxPx;
        void main() {
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          mvPos.z = min(mvPos.z + uZBias, -1.0);
          float dist = max(1.0, -mvPos.z);
          gl_PointSize = clamp(uScale / dist, uMinPx, uMaxPx);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform vec3 uHaloColor;
        uniform vec3 uEdgeColor;
        uniform float uAlpha;
        void main() {
          vec2 uv = gl_PointCoord - vec2(0.5);
          float d = length(uv);
          if (d > 0.5) discard;
          float alpha = 1.0 - smoothstep(0.43, 0.5, d);
          float innerRing = smoothstep(0.25, 0.31, d) * (1.0 - smoothstep(0.37, 0.43, d));
          float outerRing = smoothstep(0.37, 0.44, d);
          vec3 col = mix(uColor, uHaloColor, innerRing * 0.90);
          col = mix(col, uEdgeColor, outerRing * 0.85);
          gl_FragColor = vec4(col, alpha * uAlpha);
        }
      `,
    })
    const pts = new THREE.Points(ptsGeo, ptsMat)
    pts.renderOrder = order + 1
    group.add(pts)

    return group
  }

  /** r111-b：报告节 hover 瞬时预览——选择子原子以青色锐利脊线/点阵标亮（点击跳转前的
   * 「先看一眼」）。与选择高亮（橙/金）分色；不写 store、不进 sync 派生链、不参与拾取
   * （挂 repContainer 直属）；原子数与 updateHighlight 同限（0 / >40000 不画）。
   * r112-b：薄纱在场期间同步 dim 全部 rep（视口外原子退居幕后聚焦目标）；入口
   * 先复位旧 dim——下方任何早退路径（原子数越界/view 缺失）都不留「全暗无焦点」态。 */
  previewHighlight(structureId: string, indices: number[]) {
    this.clearPreviewMeshes()
    this.setRepDim(false)
    if (!indices.length || indices.length > 40000) return
    const view = this.views.get(structureId)
    const data = dataRegistry.get(structureId)
    if (!view || !data) return
    const isLight = isLightBackground(this.settings?.background ?? '#0b1017')
    const overlay = this.buildSelectionOverlay(data, indices, isLight, true)
    view.preview = overlay
    view.repContainer.add(overlay)
    this.setRepDim(true) // r112-b：视口外原子 dim 聚焦（青色目标成为唯一视觉焦点）
  }

  /** r111-b：清除 hover 预览（mouseleave/blur/点击跳转/组件卸载时）。
   * r112-b：同步复位 rep dim（材质透明度 save/restore 还原）。 */
  clearPreviewHighlight() {
    this.clearPreviewMeshes()
    this.setRepDim(false)
  }

  private updateHighlight(view: StructureView, data: StructureData, indices: number[]) {
    if (view.highlight) {
      view.repContainer.remove(view.highlight)
      this.disposeSelectionOverlay(view.highlight)
      view.highlight = null
    }
    if (indices.length === 0 || indices.length > 40000) return
    const isLight = isLightBackground(this.settings?.background ?? '#0b1017')
    const overlay = this.buildSelectionOverlay(data, indices, isLight, false)
    view.highlight = overlay
    view.repContainer.add(overlay)
  }

  private updateLabels(labels: AtomLabel[]) {
    // 清空各结构 labelGroup（同时释放 Sprite 与引导线 Line）
    for (const view of this.views.values()) {
      for (const child of [...view.labelGroup.children]) {
        view.labelGroup.remove(child)
        if ((child as THREE.Sprite).isSprite) {
          disposeSprite(child as THREE.Sprite)
        } else {
          const l = child as THREE.Line
          l.geometry?.dispose()
          ;(l.material as THREE.Material)?.dispose()
        }
      }
    }
    // 收集可见标签并按结构做 3D 力导向防重叠排布 + 细引导线
    type PlacedLabel = {
      label: AtomLabel
      view: StructureView
      h: number
      anchor: THREE.Vector3
      pos: THREE.Vector3
    }
    const placed: PlacedLabel[] = []
    const structures = useMolStore.getState().structures
    for (const label of labels) {
      const data = dataRegistry.get(label.structureId)
      const view = this.views.get(label.structureId)
      if (!data || !view) continue
      if (!view.group.visible) continue
      const entry = structures.find(x => x.id === label.structureId)
      if (entry?.hiddenChains?.length && entry.hiddenChains.includes(atomChainGroups(data)[label.atomIdx])) continue
      const h = Math.max(1.4, Math.min(5, data.bbox.radius * 0.055))
      const ax = data.atoms.positions[label.atomIdx * 3]
      const ay = data.atoms.positions[label.atomIdx * 3 + 1]
      const az = data.atoms.positions[label.atomIdx * 3 + 2]
      const anchor = new THREE.Vector3(ax, ay, az)
      // 初始微向外侧+上方偏移，让口袋残基标签自然散开
      const out = new THREE.Vector3(ax - data.bbox.center[0], ay - data.bbox.center[1], az - data.bbox.center[2])
      if (out.lengthSq() > 1e-4) out.normalize().multiplyScalar(h * 0.45)
      else out.set(0, 0, 0)
      const pos = anchor.clone().add(out)
      pos.y += h * 0.65
      placed.push({ label, view, h, anchor, pos })
    }

    // 迭代 3D 排斥 + 锚点弹性牵引（避免邻近残基标签互相遮挡）
    const delta = new THREE.Vector3()
    for (let iter = 0; iter < 14 && placed.length > 1; iter++) {
      for (let i = 0; i < placed.length; i++) {
        const a = placed[i]
        for (let j = i + 1; j < placed.length; j++) {
          const b = placed[j]
          delta.subVectors(b.pos, a.pos)
          const dist = delta.length()
          const minDist = (a.h + b.h) * 1.05
          if (dist < minDist) {
            if (dist < 1e-4) delta.set(1, 0.4, 0.2).normalize()
            else delta.divideScalar(dist)
            const push = (minDist - dist) * 0.52
            a.pos.addScaledVector(delta, -push)
            b.pos.addScaledVector(delta, push)
          }
        }
        // 温和拉回锚点，限制最大漂移半径
        delta.subVectors(a.anchor, a.pos)
        const dAnchor = delta.length()
        const maxR = a.h * 4.2
        if (dAnchor > maxR) {
          a.pos.addScaledVector(delta, (dAnchor - maxR) / dAnchor)
        } else if (dAnchor > a.h * 0.7) {
          a.pos.addScaledVector(delta, 0.05)
        }
      }
    }

    for (const item of placed) {
      const sprite = makeTextSprite(item.label.text, item.h, { color: '#f5f7fa', outline: 'rgba(10,12,16,0.85)' })
      sprite.position.copy(item.pos)
      item.view.labelGroup.add(sprite)
      // 当标签因防重叠明显偏离原子锚点时，绘制一条细腻的 3D 引导线
      if (item.pos.distanceTo(item.anchor) > item.h * 0.95) {
        const geo = new THREE.BufferGeometry().setFromPoints([item.anchor, item.pos])
        const mat = new THREE.LineBasicMaterial({ color: 0xcbd5e1, transparent: true, opacity: 0.72 })
        const line = new THREE.Line(geo, mat)
        item.view.labelGroup.add(line)
      }
    }
  }

  private updateMeasurements(measurements: Measurement[]) {
    for (const child of [...this.measureGroup.children]) {
      this.measureGroup.remove(child)
      if ((child as THREE.Sprite).isSprite) disposeSprite(child as THREE.Sprite)
      else {
        const m = child as THREE.Mesh
        m.geometry?.dispose()
        ;(m.material as THREE.Material)?.dispose()
      }
    }
    for (const meas of measurements) {
      const data = dataRegistry.get(meas.structureId)
      if (!data) continue
      const pos = data.atoms.positions
      const pts = meas.atoms.map(i => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]))
      const colorMap: Record<string, number> = { distance: 0xffd166, angle: 0x4fd1c5, dihedral: 0xc39bd3 }
      const color = colorMap[meas.type]
      const h = Math.max(1.3, Math.min(5, data.bbox.radius * 0.05))
      // 连线（细圆柱）
      for (let k = 0; k + 1 < pts.length; k++) {
        const a = pts[k], b = pts[k + 1]
        const dir = new THREE.Vector3().subVectors(b, a)
        const len = dir.length()
        if (len < 1e-4) continue
        const geo = new THREE.CylinderGeometry(0.09, 0.09, len, 8)
        const mat = new THREE.MeshBasicMaterial({ color })
        const mesh = new THREE.Mesh(geo, mat)
        mesh.position.copy(a).addScaledVector(dir, 0.5)
        mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize())
        this.measureGroup.add(mesh)
      }
      // 值标签
      const text = meas.type === 'distance'
        ? `${meas.value.toFixed(2)} Å`
        : `${meas.value.toFixed(1)}°`
      const sprite = makeTextSprite(text, h, { color: '#ffffff', outline: 'rgba(10,12,16,0.9)' })
      const center = new THREE.Vector3()
      for (const p of pts) center.add(p)
      center.divideScalar(pts.length)
      sprite.position.copy(center).add(new THREE.Vector3(0, h * 0.8, 0))
      this.measureGroup.add(sprite)
    }
  }

  private updatePickMarkers(picks: { structureId: string; atoms: number[] } | null) {
    for (const child of [...this.pickMarkerGroup.children]) {
      this.pickMarkerGroup.remove(child)
      const m = child as THREE.Mesh
      m.geometry?.dispose()
      ;(m.material as THREE.Material)?.dispose()
    }
    if (!picks) return
    const data = dataRegistry.get(picks.structureId)
    if (!data) return
    const geo = new THREE.SphereGeometry(0.65, 16, 12)
    const mat = new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.9, depthTest: false })
    for (const i of picks.atoms) {
      const mesh = new THREE.Mesh(geo, mat)
      mesh.position.set(data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2])
      mesh.renderOrder = 15
      this.pickMarkerGroup.add(mesh)
    }
    // 共享 geo/mat 由上面统一 dispose（仅清 children）
  }

  // ---------- 设置 ----------

  private applySettings(settings: Settings) {
    const prev = this.settings
    // r99-f1：改引用比较——settings 仅 updateSettings 换新引用（store 侧全部经
    // { ...s.settings, ...patch } 或整体替换），旧版每次同步双 JSON.stringify(settings)
    //（几十字段字符串化 × 每帧 sync）纯浪费；引用相等即未变
    const changed = settings !== prev
    this.settings = settings
    // 切层封盖：生效态（slab && slabCap）或颜色/明暗变化时同步 uniform + 场景材质 side
    //（置于 changed 判断之前：首次应用 prev=null 与后续切换均能落地）
    const capOn = settings.slab && settings.slabCap
    const prevCapOn = prev ? prev.slab && prev.slabCap : null
    if (prevCapOn !== capOn || (prev && (prev.capColor !== settings.capColor || prev.capShading !== settings.capShading))
      || capUniforms.uCapOn.value !== (capOn ? 1 : 0)
      || capUniforms.uCapShadeOn.value !== (capOn && settings.capShading ? 1 : 0)) {
      syncCapSettings(this.scene, capOn, settings.capColor, settings.capShading)
    }
    // 自动性能模式：降级期间用户重新开启后处理 → 交还控制权并退出自动模式（用户优先，避免反复覆盖手动选择）
    if (this.perfBaseline && (settings.ssao || settings.outline)) {
      this.perfBaseline = null
      this.perfLowStreak = 0
      this.perfHighStreak = 0
      this.perfPrFactor = 1
      this.applyPixelRatio()
      usePerfStore.getState().setDegraded(false)
      useMolStore.getState().appendLog('out', tt({ zh: '自动性能模式：检测到手动开启后处理，已交还控制权并退出（perf on 可重新开启）', en: 'Auto performance mode: manual post-processing detected — control handed back and mode exited (perf on to re-enable)' }))
      useMolStore.getState().updateSettings({ autoPerf: false })
    }
    // 自动模式被关闭（perf off / 开关/会话恢复）→ 立即还原基线，不等下一个统计窗口
    if (prev && prev.autoPerf && !settings.autoPerf && this.perfBaseline) {
      this.restorePerfBaseline(tt({ zh: '自动性能模式已关闭，画质设置已还原', en: 'Auto performance mode off — quality settings restored' }))
    }
    if (!changed) return
    // 背景
    this.scene.background = new THREE.Color(settings.background)
    // 灯光（倍率；环境贴图贡献 0.45× —— 满档总照度≈1.6，避免 ACES 高光去饱和褪色）
    this.ambientLight.intensity = 0.08 * settings.lightAmbient
    this.keyLight.intensity = 1.1 * settings.lightKey
    this.fillLight.intensity = 0.35 * settings.lightFill
    this.scene.environmentIntensity = 0.45 * settings.lightAmbient
    // 高光开关切换 → 遍历已有材质调整（新 rep 构建时也会应用）
    if (prev && prev.specular !== settings.specular) this.applySpecularAll(settings.specular)
    // 雾
    if (settings.fog) {
      if (!this.scene.fog) this.scene.fog = new THREE.Fog(new THREE.Color(settings.background), 50, 200)
      ;(this.scene.fog as THREE.Fog).color.set(settings.background)
    } else {
      this.scene.fog = null
    }
    // FOV / 正交
    this.camera.fov = settings.fov
    this.camera.updateProjectionMatrix()
    const wantOrtho = settings.ortho
    if (wantOrtho && this.activeCamera !== this.orthoCamera) {
      // r63-fix-c #2：激活瞬间一次性位姿同步（透视 → 正交）+ zoom 重置；
      // 此后 resize/设置变更只走 updateOrthoFrustum 的纯 frustum 更新，不再覆盖用户位姿与缩放
      this.orthoCamera.position.copy(this.camera.position)
      this.orthoCamera.quaternion.copy(this.camera.quaternion)
      this.orthoCamera.up.copy(this.camera.up)
      this.orthoCamera.zoom = 1
      this.updateOrthoFrustum()
      this.activeCamera = this.orthoCamera
      this.controls.object = this.orthoCamera
    } else if (!wantOrtho && this.activeCamera !== this.camera) {
      this.activeCamera = this.camera
      this.controls.object = this.camera
    } else if (wantOrtho) {
      // 已在正交：设置变更（fov 等）只重算 frustum 尺寸——zoom/位姿不碰
      this.updateOrthoFrustum()
    }
    // 旋转：自由模式（orbitClamp=false，默认）由屏幕空间轨迹球接管左键旋转，
    // 彻底消除俯视/带膜时球坐标 sin(φ) 水平衰减；限位模式回退 OrbitControls 转盘旋转
    this.controls.enableRotate = settings.orbitClamp === true
    this.controls.autoRotate = settings.spin && !settings.rock
    this.controls.autoRotateSpeed = settings.spinSpeed
    if (!settings.rock) this.rockBase = null
    // 背景深浅切换时刷新选中高亮配色（浅色底深橙 / 深色底亮金）
    if (prev && isLightBackground(prev.background) !== isLightBackground(settings.background)) {
      for (const view of this.views.values()) view.selectionRev = -1
    }
    // slab
    if (!settings.slab) this.setClippingInfinite()
    // 画质（像素比统一入口：quality 上限 × 自动降级因子）
    this.applyPixelRatio()
    this.pickablesCache = null
  }

  /** 俯仰限位（动态，每帧在 controls.update 前评估）：相机极角在范围内时收紧 [12°,168°]——
  * 拖拽不能过顶/过底（防无限制翻滚与过极点后的方位反转错觉）；
  * 极点位姿（view top/bottom 轴视角、极点视角恢复）由 orbitExempt 显式豁免（保持精确轴视角，
  * 不被吸到 12° 边界），拖回范围内后限位自动重新武装（无缝不回跳）；
  * orbitClamp=false 时全开（自由全向翻转，PyMOL 行为） */
  private orbitExempt = false
  /** 豁免登记时间：动画飞行途中（≤900ms，覆盖 650ms 过渡+落位）不因短暂入界而解除；之后回到范围内才重新武装 */
  private orbitExemptT = 0
  /** r94 轨道基追踪：上次同步进 OrbitControls._quat 的 up（每帧 3 次浮点比较的变更检测） */
  private orbitFrameUp = new THREE.Vector3(0, 1, 0)

  /** r94 轨道基随 up：OrbitControls r186 的 _quat 在构造器里一次性锁 up=(0,1,0)——而模板的
   *  orient（up=主轴 v2）/ turn z（滚转 up）会写入非规范 up，此后拖拽的球坐标基仍钉在
   *  世界 Y：水平拖绕「屏幕斜轴」转、极点悬在屏幕地平线、视线转到 ±up 时 lookAt 退化翻面
   *  ——「打开模板有转动限制、单独开结构没有」的引擎级根因（裸结构走 fitView 不写 up，
   *  恒为规范基；模板几乎都以 orient/turn 收尾）。修法：up 一变即重建 _quat/_quatInverse
   *  （与构造器同式 setFromUnitVectors(up, +Y)）——update() 每帧从 position 重导球坐标，
   *  换基零瞬移；拖拽语义在任意 up 下恒为「水平=绕屏幕竖轴、竖直=奔屏幕天地极」，
   *  极点机件（wrap/nudge/clamp/exempt）同帧换用 _quat 基。 */
  private syncOrbitFrame() {
    const c = this.controls as unknown as { _quat?: THREE.Quaternion; _quatInverse?: THREE.Quaternion }
    if (!c._quat || !c._quatInverse) return
    // 飞行中 up 由动画驱动（透视相机为权威，落位同步双机）——取驱动源；否则取活动相机
    const up = (this.camAnim || this.camPath) ? this.camera.up : this.activeCamera.up
    if (up.lengthSq() < 1e-12) return
    if (Math.abs(up.x - this.orbitFrameUp.x) + Math.abs(up.y - this.orbitFrameUp.y) + Math.abs(up.z - this.orbitFrameUp.z) < 1e-9) return
    c._quat.setFromUnitVectors(up, UP_VECTOR)
    c._quatInverse.copy(c._quat).invert()
    this.orbitFrameUp.copy(up)
  }

  private updateOrbitClampDynamic() {
    const c = this.controls
    if (this.settings?.orbitClamp === false) {
      if (c.minPolarAngle !== 0 || c.maxPolarAngle !== Math.PI) {
        c.minPolarAngle = 0
        c.maxPolarAngle = Math.PI
      }
      this.orbitExempt = false
      return
    }
    // 飞行中（书签过渡/巡航路径）：动画完全接管轨迹——限位全程啠开，
    // 免得 controls.update 每帧把飞行中途的极角钳回边界（穿越极区的路径互相打架产生抖动）；
    // 用户输入会取消飞行（cancel 计数递增）且重武装逻辑因 camAnim 非空不会触发——安全
    if (this.camAnim || this.camPath) {
      if (c.minPolarAngle !== 0 || c.maxPolarAngle !== Math.PI) {
        c.minPolarAngle = 0
        c.maxPolarAngle = Math.PI
      }
      return
    }
    const off = TMP_ORBIT_V.subVectors(this.activeCamera.position, c.target)
    const r = off.length()
    if (r < 1e-6) return
    // r94：phi 在「up 基」里读（与 OrbitControls._quat 同源）——up 被模板 orient/turn
    // 滚转后，限位语义随视角走（天顶=屏幕正上）而非钉死世界 Y
    const frameQ = (c as unknown as { _quat?: THREE.Quaternion })._quat
    if (frameQ) off.applyQuaternion(frameQ)
    const phi = Math.acos(THREE.MathUtils.clamp(off.y / r, -1, 1))
    const inRange = phi >= ORBIT_CLAMP_RAD && phi <= Math.PI - ORBIT_CLAMP_RAD
    if (this.orbitExempt && inRange && !this.camAnim && performance.now() - this.orbitExemptT > 900) {
      // 豁免中且相机已回到限位范围内（非飞行途中、非刚落位）→ 重新武装（从极点方向抵达 12° 边界，不回跳）
      this.orbitExempt = false
    }
    const open = this.orbitExempt
    const wantMin = open ? 0 : ORBIT_CLAMP_RAD
    const wantMax = open ? Math.PI : Math.PI - ORBIT_CLAMP_RAD
    if (Math.abs(c.minPolarAngle - wantMin) > 1e-9 || Math.abs(c.maxPolarAngle - wantMax) > 1e-9) {
      c.minPolarAngle = wantMin
      c.maxPolarAngle = wantMax
    }
  }

  /** 极点位姿豁免登记：目标位置距极点 <10° 时显式豁免（view top/bottom、极点视角书签/场景/会话恢复）。
  * 豁免在相机回到限位范围内后自动解除（updateOrbitClampDynamic 每帧评估） */
  private maybeExemptOrbit(px: number, py: number, pz: number, tx: number, ty: number, tz: number) {
    const dy = py - ty
    const r = Math.hypot(px - tx, dy, pz - tz)
    if (r < 1e-6) return
    // r94：up 基内测角（同 updateOrbitClampDynamic）——极点豁免跟着视角天顶走
    const frameQ = (this.controls as unknown as { _quat?: THREE.Quaternion })._quat
    let vy = dy
    if (frameQ) {
      TMP_ORBIT_V.set(px - tx, dy, pz - tz).applyQuaternion(frameQ)
      vy = TMP_ORBIT_V.y
    }
    const phi = Math.acos(THREE.MathUtils.clamp(vy / r, -1, 1))
    if (phi < THREE.MathUtils.degToRad(10) || phi > Math.PI - THREE.MathUtils.degToRad(10)) {
      this.orbitExempt = true
      this.orbitExemptT = performance.now()
    }
  }

  /** r93 极点穿越（trackball 式过极翻转）：orbitClamp=false 全开模式下，球坐标极点是
  * 「转不动」死区的双重来源——①朝极点方向拖拽被 [0,π] 钳制钉死（r91 只把墙从 12° 挪到
  * 极点，墙仍在：连续同向拖拽的累积俯仰最终撞上 0°/180°）②钉在极点后水平拖拽只改 θ，
  * 相机位置 (0,±r,0) 与 θ 无关 → 视觉完全冻结（E2E 实证：极点处 900px 水平拖拽画面
  * 零变化）。修法 = 过极翻转：动量仍朝极点时把相机翻到极点另一侧——φ←镜像小步、
  * θ←θ+π；由 P(-δ,θ)=P(δ,θ+π)（sin 负角镜像，南北两极同证）位置轨迹连续无跳变，
  * 模型如 PyMOL 轨迹球般翻滚过顶，任意方向无限旋转。
  * r96 刚体化：r93 版只保位置连续，姿态仍用固定 up lookAt——过极瞬间屏幕内容（含右上
  * 方位轴 gizmo）突然滚转 180°（用户主诉「转到一个位置后突然偏转 180°」；E2E 实证：连续
  * 帧相机四元数单帧跳 180.0°，up 恒定、位置连续），当时以输入奇偶补偿拖拽语义（r96 全套
  * 退役）。现翻转与 up 共用最小旋转 R_min（up←R_min·up）：由 lookAt(P₂,T,R·up)=R·lookAt(P₁,T,up)，
  * 位置与姿态刚体同转，视图只转亚度级物理步长、零滚跳；R·up 与 R·(P₁−T) 同转保角
  * （up↔视线夹角与翻转前一致，无新增退化）；滚转后的 up 经 syncOrbitFrame 即时换基——OrbitControls
  * 在新基下从 position 重导球坐标，读数与翻转前精确相等（拖拽语义天然连续，奇偶补偿不再需要）。
  * 动力学细节：r186 OrbitControls damping 下 update() 每帧只应用 delta×dampingFactor
  * 且 delta 按 (1-damping) 衰减——输入的全部动量最终都会被应用。r93 曾在翻转时清零
  * _sphericalDelta.phi（防非刚体时代过极后同号残差把相机拉回极点 6↔102° 反弹）；
  * r96 刚体化后基随相机同滚，残差动量持续沿大圆同向推进（追滚动极点）——清零反而
  * 把极点变成「每事件只放行一步」的 92% 输入黑洞（E2E：300px 持续下拖仅净推进 10.4°），
  * 故保留动量不清零，过极翻滚恢复全速轨迹球手感；θ 分量恒保留，水平惯性不受影响。
  * _sphericalDelta 为 r186 实例属性（下划线非真私有）：结构变更时静默退化为旧钳制行为。 */
  private wrapPoleGuard() {
    if (this.settings?.orbitClamp !== false) return // 限位模式（用户显式开启）保持墙语义
    if (this.camAnim || this.camPath) return       // 飞行动画拥有相机，不越权
    const c = this.controls
    const delta = (c as unknown as { _sphericalDelta?: { phi: number } })._sphericalDelta
    if (!delta || typeof delta.phi !== 'number') return
    const cam = this.activeCamera
    TMP_ORBIT_V.subVectors(cam.position, c.target)
    // r96 刚体过极：先捕获世界系偏移方向（翻转前）——位置镜像与 up 滚转共用同一 R_min
    TMP_POLE_DIR_A.copy(TMP_ORBIT_V).normalize()
    // r94：球坐标进「up 基」（与 controls.update 同一变换链）——up 滚转后极点在 ±up
    // （屏幕天地极）而非世界 ±Y；守世界 Y 极点＝守空。写入侧对称用 _quatInverse 还原。
    const frameQ = (c as unknown as { _quat?: THREE.Quaternion })._quat
    const frameQInv = (c as unknown as { _quatInverse?: THREE.Quaternion })._quatInverse
    if (frameQ) TMP_ORBIT_V.applyQuaternion(frameQ)
    TMP_ORBIT_S.setFromVector3(TMP_ORBIT_V)
    const north = TMP_ORBIT_S.phi <= POLE_CROSS_RAD
    const south = TMP_ORBIT_S.phi >= Math.PI - POLE_CROSS_RAD
    if (!north && !south) return
    const pushing = north ? delta.phi < -1e-7 : delta.phi > 1e-7 // 动量仍朝极点推进
    if (pushing) {
      // 本帧自然步长 = |delta|×dampingFactor（update() 每帧应用量）+ 地板步（防 0 步滞留极点）
      const applied = Math.abs(delta.phi) * (c.enableDamping ? c.dampingFactor : 1)
      const step = Math.min(applied + 0.002, POLE_CROSS_MAX_STEP)
      TMP_ORBIT_S.phi = north ? step : Math.PI - step
      TMP_ORBIT_S.theta += Math.PI
      TMP_ORBIT_V.setFromSpherical(TMP_ORBIT_S)
      if (frameQInv) TMP_ORBIT_V.applyQuaternion(frameQInv)
      // r96 刚体化：R_min = 翻转前→后偏移方向的最小旋转；up 随之滚转后 lookAt 产出恰为
      // R_min·旧姿态（位置与姿态刚体同转）——固定 up 时过极必然的 180° 屏幕滚转（右上
      // 坐标轴 gizmo 同翻）就此消失，视图只转亚度级物理步长
      TMP_POLE_DIR_B.copy(TMP_ORBIT_V).normalize()
      TMP_POLE_Q.setFromUnitVectors(TMP_POLE_DIR_A, TMP_POLE_DIR_B)
      cam.position.copy(c.target).add(TMP_ORBIT_V)
      cam.up.applyQuaternion(TMP_POLE_Q).normalize()
      cam.lookAt(c.target)
      this.syncOrbitFrame() // 滚转后的 up 即时换基——新基球坐标读数与翻转前精确相等
      this.syncCameraPeer()
      if (cam === this.orthoCamera) this.updateOrthoFrustum()
      // r96：保留朝极动量不清零——基随相机同滚，残差沿大圆同向推进（追滚动极点），
      // 清零会把极点变成每事件一步的输入黑洞（E2E：300px 拖拽仅 10.4° 净推进）
    }
  }

  /** r93 极点微推：极点带宽内开始旋转拖拽时轻推 0.4°——极点是球坐标奇点，相机位置
  * 与 θ 无关，纯水平拖拽视觉冻结（「转不动」的第二形态）；0.4° 俯仰不可察觉，
  * 但足以让 θ 旋转在屏幕上生效（top 视角原地自旋语义）。
  * r96 刚体化（与 wrapPoleGuard 同链）：微推的 up 也随 R_min 滚转——exact 极点处固定
  * up 的 lookAt 姿态退化（朝向任意/滚跳），刚体化后微推是亚度级刚体旋转。 */
  private nudgeOffPoleOnRotateStart() {
    if (this.settings?.orbitClamp !== false) return
    if (this.camAnim || this.camPath) return
    const c = this.controls
    const cam = this.activeCamera
    TMP_ORBIT_V.subVectors(cam.position, c.target)
    TMP_POLE_DIR_A.copy(TMP_ORBIT_V).normalize()
    // r94：up 基内测极点带（同 wrapPoleGuard 变换链）
    const frameQ = (c as unknown as { _quat?: THREE.Quaternion })._quat
    const frameQInv = (c as unknown as { _quatInverse?: THREE.Quaternion })._quatInverse
    if (frameQ) TMP_ORBIT_V.applyQuaternion(frameQ)
    TMP_ORBIT_S.setFromVector3(TMP_ORBIT_V)
    if (TMP_ORBIT_S.phi > POLE_CROSS_RAD && TMP_ORBIT_S.phi < Math.PI - POLE_CROSS_RAD) return
    const north = TMP_ORBIT_S.phi <= Math.PI / 2
    TMP_ORBIT_S.phi = north
      ? Math.max(TMP_ORBIT_S.phi + POLE_NUDGE_RAD, 0.01)
      : Math.min(TMP_ORBIT_S.phi - POLE_NUDGE_RAD, Math.PI - 0.01)
    TMP_ORBIT_V.setFromSpherical(TMP_ORBIT_S)
    if (frameQInv) TMP_ORBIT_V.applyQuaternion(frameQInv)
    TMP_POLE_DIR_B.copy(TMP_ORBIT_V).normalize()
    TMP_POLE_Q.setFromUnitVectors(TMP_POLE_DIR_A, TMP_POLE_DIR_B)
    cam.position.copy(c.target).add(TMP_ORBIT_V)
    cam.up.applyQuaternion(TMP_POLE_Q).normalize()
    cam.lookAt(c.target)
    this.syncOrbitFrame()
    this.syncCameraPeer()
    if (cam === this.orthoCamera) this.updateOrthoFrustum()
  }

  /** 高光开关：遍历场景材质（粗糙度→1 且环境贴图贡献→0 消除镜面高光） */
  private applySpecularAll(specular: boolean) {
    this.scene.traverse(o => {
      const mesh = o as THREE.Mesh
      if (!mesh.material) return
      if (mesh.userData?.isSphereImpostor) {
        const raw = mesh.material as THREE.RawShaderMaterial
        if (raw.uniforms?.uSpecular) raw.uniforms.uSpecular.value = specular ? 0.22 : 0
        return
      }
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial
        if (!('roughness' in std)) continue
        if (std.userData.rough0 === undefined) std.userData.rough0 = std.roughness
        std.roughness = specular ? std.userData.rough0 : 1
        std.envMapIntensity = specular ? 1 : 0
      }
    })
  }

  /** v7.0-C：汇总当前可见 Sphere Impostor 原子规模并上报 useImpostorStore */
  private syncImpostorRuntime() {
    let activeAtoms = 0
    for (const view of this.views.values()) {
      if (!view.group.visible) continue
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        rv.build.group.traverse(o => {
          if (o.userData?.isSphereImpostor && typeof o.userData.impostorAtoms === 'number') {
            activeAtoms += o.userData.impostorAtoms
          }
        })
      }
    }
    useImpostorStore.getState().setRuntime(activeAtoms > 0, activeAtoms)
  }

  /** v7.0-C：将 slab 主裁剪面同步至活跃 Sphere Impostor 的视图空间 uniform */
  private syncImpostorClipUniforms(cam: THREE.Camera) {
    if (!useImpostorStore.getState().active) return
    const slabOn = !!this.settings?.slab
    const viewPlane = slabOn ? this.clippingPlanes[0].clone().applyMatrix4(cam.matrixWorldInverse) : null
    for (const view of this.views.values()) {
      if (!view.group.visible) continue
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        rv.build.group.traverse(o => {
          if (!o.userData?.isSphereImpostor) return
          const mat = (o as THREE.Mesh).material as THREE.RawShaderMaterial
          if (!mat?.uniforms?.uClipEnabled || !mat.uniforms.uClipPlaneView) return
          mat.uniforms.uClipEnabled.value = slabOn ? 1 : 0
          if (viewPlane) {
            mat.uniforms.uClipPlaneView.value.set(viewPlane.normal.x, viewPlane.normal.y, viewPlane.normal.z, viewPlane.constant)
          }
        })
      }
    }
  }

  private setClippingInfinite() {
    // 可见条件：n·p + c ≥ 0 → c 取 +∞ 使所有点可见
    this.clippingPlanes[0].normal.set(0, 0, 1)
    this.clippingPlanes[0].constant = 1e9
    this.clippingPlanes[1].normal.set(0, 0, -1)
    this.clippingPlanes[1].constant = 1e9
  }

  // ---------- 视角 ----------

  /** 快捷缩放聚焦到指定结构或原子索引集合 */
  zoomTo(structureId: string, indices?: number[], opts: { animate?: boolean; buffer?: number } = { animate: true }): void {
    this.fitView([{ structureId, indices: indices && indices.length ? indices : undefined }], opts)
  }

  fitView(refs?: { structureId: string; indices?: number[] }[], opts: { animate?: boolean; buffer?: number } = {}) {
    // r55：默认缓动（zoom/聚焦/双击 fitView 在录制中不再瞬时跳变，与 view 书签同一路径）；
    // buffer 并入缓动终点（zoom ligand, 5 的后退距离——避免旧「动画后瞬时 moveCamera」互相覆盖）
    const animate = opts.animate !== false
    const buffer = Number.isFinite(opts.buffer) ? Math.max(-200, Math.min(200, opts.buffer as number)) : 0
    const state = useMolStore.getState()
    const pts: number[][] = []
    if (refs && refs.length) {
      for (const ref of refs) {
        const data = dataRegistry.get(ref.structureId)
        if (!data) continue
        if (ref.indices && ref.indices.length) {
          for (const i of ref.indices) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    } else {
      for (const entry of state.structures) {
        if (!entry.visible) continue
        const data = dataRegistry.get(entry.id)
        if (!data) continue
        // 隐藏链组的原子不参与取景（zoom/orient/viewFrom/ray 阴影相机随显隐收缩）
        if (entry.hiddenChains?.length) {
          const hiddenRes = new Set<number>()
          for (let k = 0; k < data.chains.length; k++) {
            if (!entry.hiddenChains.includes(k)) continue
            for (const ri of data.chains[k].residueIdx) hiddenRes.add(ri)
          }
          for (let i = 0; i < data.atoms.count; i++) {
            if (hiddenRes.has(data.atomResidue[i])) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    }
    if (!pts.length) return
    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) {
      for (let d = 0; d < 3; d++) {
        if (p[d] < min[d]) min[d] = p[d]
        if (p[d] > max[d]) max[d] = p[d]
      }
    }
    // r95：全景取景（无 refs）并入膜板 AABB——膜在屏时板完整入画且默认机位置于膜盒域外
    // （旋转中近平面不再切入薄板）；refs 选择特写不含膜（口袋视角不应因膜后退）
    if (!refs || !refs.length) {
      const mb = this.membraneBox
      if (mb && state.settings.showMembrane) {
        for (let d = 0; d < 3; d++) {
          if (mb.min.getComponent(d) < min[d]) min[d] = mb.min.getComponent(d)
          if (mb.max.getComponent(d) > max[d]) max[d] = mb.max.getComponent(d)
        }
      }
    }
    const center = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2)
    const radius = Math.max(2, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]))
    const dir = new THREE.Vector3().subVectors(this.activeCamera.position, this.controls.target)
    if (dir.lengthSq() < 1e-6) dir.set(0.5, 0.35, 1)
    dir.normalize()
    const dist = (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * 1.18 + buffer
    const dest = center.clone().addScaledVector(dir, dist)
    if (animate) {
      // 平滑过渡：animateCameraTo（up 球面 slerp / 极点豁免 / 过渡手感三档均由 r54 管线统一处理）
      this.animateCameraTo({ pos: dest.toArray(), target: center.toArray() })
      return
    }
    this.controls.target.copy(center)
    this.activeCamera.position.copy(dest)
    if (this.activeCamera === this.orthoCamera) {
      // r63-fix-c #2：正交取景——zoom 重置（取景语义）+ frustum 按新距离重建；
      // 位姿已写入 orthoCamera（frustum 距离以其为准），旧版此处会被透视机位覆盖回去
      this.orthoCamera.zoom = 1
      this.updateOrthoFrustum()
    }
    this.syncCameraPeer()
    this.controls.update()
  }

  resetView() {
    // r55：平滑归位——有结构 → 缓动到全量适配位姿；空场景 → 缓动到默认机位
    // （瞬时 set 在录制中表现为「视角突变」；用户拖拽/滚轮可随时中断，复用 camAnimCancel）
    const hasStructures = useMolStore.getState().structures.some(x => x.visible)
    if (hasStructures) {
      this.fitView()
      return
    }
    this.animateCameraTo({ pos: [40, 30, 60], target: [0, 0, 0] })
  }

  /** view from <选择>：沿「结构质心 → 选择质心」方向观察——配体在前景、口袋开口正对相机
   *  （结合位点出版图的标准视角）；叠加 ~17° 仰角增加纵深。距离按「选择 + 4.5Å 口袋上下文」
   *  包围球自适应（小体积选择自动并入邻域原子——口袋残基完整入画不被画框裁切；配体+口袋
   *  集群约占画面 1/2 的特写构图）。方向无意义（选择贴近全局质心，如多配体均布）
   *  时返回 false 由调用方回退（命令层会自动挑离相机目标最近的配体实例重试）。 */
  viewFrom(refs?: { structureId: string; indices?: number[] }[]): boolean {
    let selPts = this.collectFitPoints(refs)
    const allPts = this.collectFitPoints()
    if (selPts.length < 1 || allPts.length < 4) return false
    const centroid = (pts: number[][]) => {
      const c = new THREE.Vector3()
      for (const p of pts) c.add(new THREE.Vector3(p[0], p[1], p[2]))
      return c.multiplyScalar(1 / pts.length)
    }
    // 小体积选择（包围球 < 12Å——单个配体/残基）自动并入 4.5Å 口袋上下文原子：
    // 特写取景按「配体 + 口袋残基」集群计算，口袋完整入画（O(n·m) 近邻，毫秒级）
    const bboxOf = (pts: number[][]): { min: [number, number, number]; max: [number, number, number] } => {
      const min: [number, number, number] = [Infinity, Infinity, Infinity]
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
      for (const p of pts) {
        for (let d = 0; d < 3; d++) {
          if (p[d] < min[d]) min[d] = p[d]
          if (p[d] > max[d]) max[d] = p[d]
        }
      }
      return { min, max }
    }
    const selRadius0 = 0.5 * Math.hypot(...(([0, 1, 2] as const).map(d => bboxOf(selPts).max[d] - bboxOf(selPts).min[d]) as [number, number, number]))
    if (selRadius0 < 12 && allPts.length > selPts.length) {
      const near: number[][] = []
      for (const p of allPts) {
        let d2 = Infinity
        for (const q of selPts) {
          const dx = p[0] - q[0], dy = p[1] - q[1], dz = p[2] - q[2]
          const dd = dx * dx + dy * dy + dz * dz
          if (dd < d2) d2 = dd
          if (d2 <= 20.25) break // ≤4.5² 已命中，提前出
        }
        if (d2 <= 20.25) near.push(p)
      }
      if (near.length) selPts = selPts.concat(near)
    }
    const selC = centroid(selPts)
    const allC = centroid(allPts)
    const dir = selC.clone().sub(allC)
    if (dir.length() < 6) return false // 方向无意义：选择就在结构中心附近
    dir.normalize()
    // 仰角 ~17°（tan≈0.3）：打破纯正视的扁平感；dir 近竖直时换参考轴避免退化
    const upRef = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0)
    dir.addScaledVector(upRef, 0.3).normalize()
    // 距离：选择+口袋包围球半径 + 4Å 呼吸余量（fov 适配；口袋集群约占画面 1/2 的特写构图）
    const { min, max } = bboxOf(selPts)
    const selRadius = 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])
    const radius = Math.max(4, selRadius + 4)
    const dist = Math.max(10, (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * 0.95)
    const pos = selC.clone().addScaledVector(dir, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: selC.toArray(), up: upRef.toArray() })
    return true
  }

  /** 对标 PyMOL orient：按 PCA 主轴对齐视角（最长轴→屏幕水平，次轴→垂直）再适配。
   *  r126 新增 mode='membrane'：膜法线（poreAxis 三级检测）→屏幕竖直——膜板水平、
   *  侧视构图直达（膜蛋白图式的标准朝向：胞外朝上、膜面水平）。PCA 模式与
   *  orient polymer 语义不变（r92 模板流「PCA≈膜法线」巧合的显式化替代）。 */
  orient(refs?: { structureId: string; indices?: number[] }[], mode: 'pca' | 'membrane' = 'pca'): boolean {
    const pts = this.collectFitPoints(refs)
    if (pts.length < 3) return false
    // 质心 + 协方差（3x3 对称）
    const c = [0, 0, 0]
    for (const p of pts) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2] }
    c[0] /= pts.length; c[1] /= pts.length; c[2] /= pts.length
    const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (const p of pts) {
      const dx = p[0] - c[0], dy = p[1] - c[1], dz = p[2] - c[2]
      cov[0] += dx * dx; cov[1] += dx * dy; cov[2] += dx * dz
      cov[4] += dy * dy; cov[5] += dy * dz
      cov[8] += dz * dz
    }
    cov[3] = cov[1]; cov[6] = cov[2]; cov[7] = cov[5]
    const { vals, vecs } = eigenSymmetric3(cov)
    if (!(vals[0] > 1e-9)) { this.fitView(refs); return true }
    // 正交右手系：v1（最大方差）→屏幕 X，v2→Y(up)，v3 = v1×v2 →相机方向
    let v1 = new THREE.Vector3(vecs[0][0], vecs[0][1], vecs[0][2]).normalize()
    let v2 = new THREE.Vector3(vecs[1][0], vecs[1][1], vecs[1][2]).normalize()
    let v3 = new THREE.Vector3().crossVectors(v1, v2).normalize()
    // r126 膜法线模式：n（poreAxis，符号取向 +z 侧为屏幕上——沉积系惯例胞外朝上）
    // 钉到屏幕竖直；水平轴取 PCA 主轴在膜面内的投影（最宽立面朝镜头；主轴≈法线的
    // 通道结构自动退到次轴投影，仍退化用世界叉积兜底）——构图确定且适配距离沿旧式。
    if (mode === 'membrane') {
      const s = useMolStore.getState()
      const data = s.activeId ? dataRegistry.get(s.activeId) : null
      if (data) {
        const { dir } = poreAxis(data)
        const n = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize()
        if (n.z < 0) n.negate()
        // 水平轴：PCA 主轴→次轴依次向膜面投影，取首个投影长度可用者
        const cand = [v1, v2, new THREE.Vector3(vecs[2][0], vecs[2][1], vecs[2][2]).normalize()]
        let u: THREE.Vector3 | null = null
        for (const p of cand) {
          const proj = p.clone().addScaledVector(n, -p.dot(n))
          if (proj.length() > 0.3) { u = proj.normalize(); break }
        }
        if (!u) u = new THREE.Vector3().crossVectors(n, Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize()
        v1 = u
        v2 = n.clone()
        v3 = new THREE.Vector3().crossVectors(v1, v2).normalize()
      }
    }
    const center = new THREE.Vector3(c[0], c[1], c[2])
    // r55：适配距离与 fitView 同式，主轴对齐走缓动（up 球面 slerp 由 animateCameraTo 处理；
    // 极点豁免也在其内部登记——主轴竖直的 PCA 对齐仍能精确落位）；录制中 orient 不再跳变
    const rmin: [number, number, number] = [Infinity, Infinity, Infinity]
    const rmax: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) {
      for (let d = 0; d < 3; d++) {
        if (p[d] < rmin[d]) rmin[d] = p[d]
        if (p[d] > rmax[d]) rmax[d] = p[d]
      }
    }
    // r95：主轴对齐取景并入膜板 AABB（膜模板 orient 后板完整入画；与 fitView 同语义）
    const mb = this.membraneBox
    if (mb && this.settings?.showMembrane) {
      for (let d = 0; d < 3; d++) {
        if (mb.min.getComponent(d) < rmin[d]) rmin[d] = mb.min.getComponent(d)
        if (mb.max.getComponent(d) > rmax[d]) rmax[d] = mb.max.getComponent(d)
      }
    }
    const radius = Math.max(2, 0.5 * Math.hypot(rmax[0] - rmin[0], rmax[1] - rmin[1], rmax[2] - rmin[2]))
    const dist = Math.max(2, (radius / Math.sin((this.camera.fov * Math.PI) / 360)) * 1.18)
    const pos = center.clone().addScaledVector(v3, dist)
    this.animateCameraTo({ pos: pos.toArray(), target: center.toArray(), up: v2.toArray() })
    return true
  }

  /** 相机动画是否进行中（视觉自查截图前等待落位——ray 阻塞期间 tween 被冻结需等渲染循环追上） */
  isCameraAnimating(): boolean {
    return !!this.camAnim
  }

  /** 相机状态导出（get_view） */
  getCameraState(): { pos: number[]; target: number[]; up: number[]; fov: number; ortho: boolean } {
    const cam = this.activeCamera
    return {
      pos: cam.position.toArray().map(v => +v.toFixed(4)),
      target: this.controls.target.toArray().map(v => +v.toFixed(4)),
      up: cam.up.toArray().map(v => +v.toFixed(4)),
      fov: this.camera.fov,
      ortho: this.settings?.ortho ?? false,
    }
  }

  /** 相机状态导入（set_view；JSON 文本解析后调用） */
  setCameraState(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }) {
    // 显式相机操作接管：停掉飞行中动画
    this.camAnim = null
    this.camPath = null
    if (Array.isArray(s.pos) && s.pos.length === 3) this.activeCamera.position.fromArray(s.pos)
    if (Array.isArray(s.target) && s.target.length === 3) this.controls.target.fromArray(s.target)
    if (Array.isArray(s.up) && s.up.length === 3) {
      this.activeCamera.up.fromArray(s.up).normalize()
      this.orthoCamera.up.copy(this.activeCamera.up)
    }
    this.syncOrbitFrame() // r94：up 恢复非规范位——轨道基即时换新
    if (typeof s.fov === 'number' && s.fov > 5 && s.fov < 120) {
      this.camera.fov = s.fov
      this.camera.updateProjectionMatrix()
    }
    // 极点位姿（轴视角/极点书签恢复）显式豁免俯仰限位，保持精确落位（先登记豁免再 update，免被旧限位吸走）
    if (Array.isArray(s.pos) && Array.isArray(s.target)) {
      this.maybeExemptOrbit(s.pos[0], s.pos[1], s.pos[2], s.target[0], s.target[1], s.target[2])
    }
    this.updateOrbitClampDynamic()
    this.controls.update()
    if (this.activeCamera === this.orthoCamera) {
      // r63-fix-c #2：正交位姿直写后 frustum 需按新距离重算（zoom 保持用户值），并镜像透视 peer
      this.syncCameraPeer()
      this.updateOrthoFrustum()
    }
    if (typeof s.ortho === 'boolean' && this.settings && s.ortho !== this.settings.ortho) {
      useMolStore.getState().updateSettings({ ortho: s.ortho })
    }
  }

  /** 非活动相机位姿同步（turn/move/dolly 修改 activeCamera 后调用，与 fitView 同策略） */
  private syncCameraPeer() {
    if (this.activeCamera === this.orthoCamera) {
      this.camera.position.copy(this.orthoCamera.position)
      this.camera.up.copy(this.orthoCamera.up)
    } else {
      this.orthoCamera.position.copy(this.camera.position)
      this.orthoCamera.up.copy(this.camera.up)
    }
  }

  /** 相机屏幕坐标系基向量（x=屏幕右 y=屏幕上 z=视线向外） */
  private cameraBasis() {
    const dir = new THREE.Vector3().subVectors(this.activeCamera.position, this.controls.target).normalize()
    const right = new THREE.Vector3().crossVectors(dir, this.activeCamera.up)
    // r94：视线与 up 平行（极点邻域直写 turn/move）时叉积退化——回退水平面正交基，
    // 防 setFromAxisAngle(零轴) 产出 NaN 四元数永久毒化相机
    if (right.lengthSq() < 1e-8) {
      right.set(-dir.z, 0, dir.x)
      if (right.lengthSq() < 1e-8) right.set(1, 0, 0)
    }
    right.normalize()
    const up = new THREE.Vector3().crossVectors(right, dir).normalize()
    return { dir, right, up }
  }

  /** 对标 PyMOL turn：绕屏幕轴旋转相机（x=俯仰 y=水平方位 z=滚转），target 不动 */
  turnCamera(axis: 'x' | 'y' | 'z', deg: number) {
    // 先取消进行中的相机动画（orient/view 飞行）：命令序列中 turn 紧跟 orient 时
    // （模板 120ms 微间隔），不取消则动画后续帧会把本次旋转覆盖回 orient 目标位
    if (this.camAnim || this.camPath) this.camAnimCancelCount++
    this.camAnim = null
    this.camPath = null
    const { dir, right, up } = this.cameraBasis()
    const worldAxis = axis === 'x' ? right : axis === 'y' ? up : dir
    const q = new THREE.Quaternion().setFromAxisAngle(worldAxis, (deg * Math.PI) / 180)
    const offset = new THREE.Vector3().subVectors(this.activeCamera.position, this.controls.target)
    offset.applyQuaternion(q)
    this.activeCamera.position.copy(this.controls.target).add(offset)
    this.activeCamera.up.applyQuaternion(q).normalize()
    this.syncOrbitFrame() // r94：up 被滚转——轨道基即时换新（尾部 controls.update 用新基）
    this.syncCameraPeer()
    this.controls.update()
  }

  /** 对标 PyMOL move：沿屏幕轴平移相机与目标（x=右 y=上 z=推拉，正 z=远离主体） */
  moveCamera(axis: 'x' | 'y' | 'z', dist: number) {
    // 与 turnCamera 同源：取消飞行中动画，命令序列的叠加平移不被覆盖回目标位
    if (this.camAnim || this.camPath) this.camAnimCancelCount++
    this.camAnim = null
    this.camPath = null
    const { dir, right, up } = this.cameraBasis()
    const worldAxis = axis === 'x' ? right : axis === 'y' ? up : dir
    const delta = worldAxis.multiplyScalar(dist)
    this.activeCamera.position.add(delta)
    this.controls.target.add(delta)
    this.syncCameraPeer()
    this.controls.update()
  }

  /** 推拉镜头（factor<1 拉近 · >1 拉远；zoom in / zoom out） */
  dollyCamera(factor: number) {
    const offset = new THREE.Vector3().subVectors(this.activeCamera.position, this.controls.target)
    const len = Math.max(3, Math.min(800, offset.length() * factor))
    this.activeCamera.position.copy(this.controls.target).addScaledVector(offset.normalize(), len)
    this.syncCameraPeer()
    this.controls.update()
  }

  /** 正交视角预设（front/back/top/bottom/left/right · x/y/z 别名）——保持 target 与距离，平滑过渡 */
  setAxisView(name: string): boolean {
    const dirs: Record<string, [number, number, number]> = {
      front: [0, 0, 1], back: [0, 0, -1],
      top: [0, 1, 0], bottom: [0, -1, 0],
      left: [-1, 0, 0], right: [1, 0, 0],
      x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1],
    }
    const d = dirs[name.toLowerCase()]
    if (!d) return false
    const dist = Math.max(3, this.activeCamera.position.distanceTo(this.controls.target))
    // 视线平行 up 时换 up（top/bottom 视角）
    const vertical = Math.abs(d[1]) > 0.99
    const up: [number, number, number] = vertical ? [0, 0, d[1] > 0 ? -1 : 1] : [0, 1, 0]
    const pos = this.controls.target.clone().add(new THREE.Vector3(d[0], d[1], d[2]).multiplyScalar(dist))
    this.animateCameraTo({ pos: pos.toArray(), target: this.controls.target.toArray(), up })
    return true
  }

  /** 视角书签平滑过渡：easeInOutCubic 插值 pos/target/fov，up 全程球面插值（结尾零跳变）；
   *  spin/rock 开启或参数非法时直接落位（每帧改相机的模式与过渡动画互相打架）；
   *  dur 缺省时按 camTransition 手感设置（quick 350 · normal 650 · cinematic 1200ms） */
  animateCameraTo(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }, dur?: number) {
    const valid = Array.isArray(s.pos) && s.pos.length === 3 && Array.isArray(s.target) && s.target.length === 3
    if (!valid || this.settings?.spin || this.settings?.rock) {
      this.setCameraState(s)
      return
    }
    const d = dur ?? CAM_TRANSITION_MS[this.settings?.camTransition ?? 'normal']
    // 投影模式先行切换（正交/透视过渡期间保持目标模式）
    if (typeof s.ortho === 'boolean' && this.settings && s.ortho !== this.settings.ortho) {
      useMolStore.getState().updateSettings({ ortho: s.ortho })
    }
    const fov1 = typeof s.fov === 'number' && s.fov > 5 && s.fov < 120 ? s.fov : this.camera.fov
    // r63-fix-c #2：起飞位姿取自当前活动相机（正交模式下 OrbitControls 驱动的是 orthoCamera，
    // 透视相机位姿已陈旧——旧版 p0 取透视机位导致正交模式触发书签/适配时开场跳变）
    const startCam = this.activeCamera
    const up0 = startCam.up.clone().normalize()
    const up1 = Array.isArray(s.up) && s.up.length === 3
      ? new THREE.Vector3().fromArray(s.up).normalize()
      : up0.clone()
    // up0→up1 旋转（无变化时 null：跳过每帧插值）
    // r98：判「近似相同」用 dot > 阈值而非 |dot|——up0 与 up1 精确反向（view top→bottom
    // 书签即触发）时 |dot|≈1 被误判为无变化跳过插值，落位帧 up 直写引发 180° 滚转跳变；
    // setFromUnitVectors 对 antiparallel 自带正交回退轴，反向情形走插值才是连续的
    const upQ = up0.dot(up1) < 0.99999
      ? new THREE.Quaternion().setFromUnitVectors(up0, up1)
      : null
    // 目标极点位姿（view top/bottom / 极点书签）→ 豁免俯仰限位（动画全程啠开，精确落位）
    if (Array.isArray(s.pos) && Array.isArray(s.target)) {
      this.maybeExemptOrbit((s.pos as number[])[0], (s.pos as number[])[1], (s.pos as number[])[2],
        (s.target as number[])[0], (s.target as number[])[1], (s.target as number[])[2])
    }
    this.camPath = null
    this.camAnim = {
      t0: performance.now(),
      dur: Math.max(120, d),
      p0: startCam.position.clone(),
      p1: new THREE.Vector3().fromArray(s.pos as number[]),
      g0: this.controls.target.clone(),
      g1: new THREE.Vector3().fromArray(s.target as number[]),
      fov0: this.camera.fov,
      fov1,
      up0,
      up1,
      upQ,
    }
  }

  /** 相机巡航路径（movie 平滑模式）：关键帧序列 Catmull-Rom 连续插值——
   *  关键帧处速度不归零（区别于逐段 easeInOut 的驻留式巡航），录像连贯无顿挫；
   *  up 逐段球面插值 + 每帧 lookAt，路径穿越极区也无退化帧；全局 easeInOutCubic 柔和起停。
   *  首帧自动取当前相机位姿（无缝起飞），poses 为全部要途经的关键帧；
   *  @param segDurs 每段时长 ms（段 i = 「起飞/上一关键帧 → poses[i]」，segDurs.length = poses.length） */
  animateCameraPath(poses: { pos: number[]; target: number[]; up?: number[]; fov?: number }[], segDurs: number[]) {
    if (poses.length < 2 || this.settings?.spin || this.settings?.rock) return false
    for (const p of poses) {
      if (!Array.isArray(p.pos) || p.pos.length !== 3 || !Array.isArray(p.target) || p.target.length !== 3) return false
    }
    // 首帧自动前置当前位姿（活动相机，正交模式同理）：起飞无缝，poses 全部关键帧都会被途经
    const keys = [
      { p: this.activeCamera.position.clone(), g: this.controls.target.clone(), up: this.activeCamera.up.clone().normalize(), fov: this.camera.fov },
      ...poses.map(p => ({
        p: new THREE.Vector3().fromArray(p.pos),
        g: new THREE.Vector3().fromArray(p.target),
        up: Array.isArray(p.up) && p.up.length === 3
          ? new THREE.Vector3().fromArray(p.up).normalize()
          : UP_VECTOR.clone(),
        fov: typeof p.fov === 'number' && p.fov > 5 && p.fov < 120 ? p.fov : this.camera.fov,
      })),
    ]
    const nSeg = keys.length - 1
    const cum: number[] = []
    let acc = 0
    for (let i = 0; i < nSeg; i++) {
      acc += Math.max(120, segDurs[i] ?? 1500)
      cum.push(acc)
    }
    const upQ: (THREE.Quaternion | null)[] = []
    for (let i = 0; i < nSeg; i++) {
      // r98：同 animateCameraTo——dot > 阈值判「近似相同」，antiparallel（|dot|≈1）
      // 必须走插值（setFromUnitVectors 正交回退轴），否则段末 up 直写 180° 跳变
      upQ.push(keys[i].up.dot(keys[i + 1].up) < 0.99999
        ? new THREE.Quaternion().setFromUnitVectors(keys[i].up, keys[i + 1].up)
        : null)
    }
    // 目标含极点位姿（top/bottom 机位）→ 豁免俯仰限位（路径全程接管）
    for (const k of keys) this.maybeExemptOrbit(k.p.x, k.p.y, k.p.z, k.g.x, k.g.y, k.g.z)
    this.camAnim = null
    this.camPath = { t0: performance.now(), cum, keys, upQ, total: acc }
    return true
  }

  /** 巡航路径状态（UI 同步当前段/进度）：非巡航中返回 null */
  getCameraPathState(): { seg: number; total: number; progress: number } | null {
    if (!this.camPath) return null
    const a = this.camPath
    const s = Math.min(1, (performance.now() - a.t0) / a.total)
    const se = s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2
    const tMs = se * a.total
    let i = 0
    while (i < a.cum.length - 1 && tMs >= a.cum[i]) i++
    return { seg: i, total: a.cum.length, progress: s }
  }

  /** fitView 取点抽出（orient 复用） */
  private collectFitPoints(refs?: { structureId: string; indices?: number[] }[]): number[][] {
    const state = useMolStore.getState()
    const pts: number[][] = []
    // r92：取景尊重 hideWater/hideHydrogens——「fit 可见内容」与渲染所见一致
    // （r55 隐藏链组同哲学）。实例：4HHB hide waters 后 zoom 仍按含水包围球取景
    // → 剖面构图过宽（slab-cutaway 缩略图主因之一）；refs 路径按显式索引不受影响
    const skipWater = !refs && !!state.settings?.hideWater
    const skipH = !refs && !!state.settings?.hideHydrogens
    if (refs && refs.length) {
      for (const ref of refs) {
        const data = dataRegistry.get(ref.structureId)
        if (!data) continue
        if (ref.indices && ref.indices.length) {
          for (const i of ref.indices) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        } else {
          for (let i = 0; i < data.atoms.count; i++) pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
        }
      }
    } else {
      for (const entry of state.structures) {
        if (!entry.visible) continue
        const data = dataRegistry.get(entry.id)
        if (!data) continue
        // r55：隐藏链组的原子不参与取景（viewFrom 方向/特写距离/ray 阴影相机随显隐收缩）
        if (entry.hiddenChains?.length) {
          const hiddenRes = new Set<number>()
          for (let k = 0; k < data.chains.length; k++) {
            if (!entry.hiddenChains.includes(k)) continue
            for (const ri of data.chains[k].residueIdx) hiddenRes.add(ri)
          }
          for (let i = 0; i < data.atoms.count; i++) {
            if (hiddenRes.has(data.atomResidue[i])) continue
            if (skipWater && data.residues[data.atomResidue[i]]?.water) continue
            if (skipH && (data.atoms.elements[i] === 'H' || data.atoms.elements[i] === 'D')) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        } else {
          for (let i = 0; i < data.atoms.count; i++) {
            if (skipWater && data.residues[data.atomResidue[i]]?.water) continue
            if (skipH && (data.atoms.elements[i] === 'H' || data.atoms.elements[i] === 'D')) continue
            pts.push([data.atoms.positions[i * 3], data.atoms.positions[i * 3 + 1], data.atoms.positions[i * 3 + 2]])
          }
        }
      }
    }
    return pts
  }

  // ---------- 截图 ----------

  capture(opts: { scale?: number; transparent?: boolean } = {}): string {
    const scale = opts.scale ?? 1
    const w = this.container.clientWidth || 800
    const h = this.container.clientHeight || 600
    const prevRatio = this.renderer.getPixelRatio()
    const prevBg = this.scene.background
    const prevFog = this.scene.fog
    this.renderer.setPixelRatio(1)
    this.renderer.setSize(Math.round(w * scale), Math.round(h * scale), false)
    if (opts.transparent) {
      // 透明底：绕过 composer 直接渲染（AO 需要不透明底）
      this.scene.background = null
      this.scene.fog = null
      this.renderer.setClearColor(0x000000, 0)
      this.renderer.render(this.scene, this.activeCamera)
    } else if ((this.settings?.ssao && !this.gtaoFailed) || (this.settings?.outline && !this.edgeFailed)) {
      // 开启 AO / 轮廓线时截图走 composer（与视口渲染路径一致；尺寸同步防 FBO 不完整）
      this.ensureComposer()
      if (this.composer) {
        const cw = Math.round(w * scale)
        const ch = Math.round(h * scale)
        this.composer.setPixelRatio(1)
        this.composer.setSize(cw, ch)
        this.syncDepthTextureSize(cw, ch)
        // 轮廓线 uniforms 同步到截图尺寸（否则沿用视口分辨率 → 描边粗细在截图中失准）；
        // 粗细按截图/视口像素比等比补偿（与 ray 超采样补偿同式，WYSIWYG）
        if (this.edgePass) {
          const thicknessScale = Math.max(1, Math.min(4, cw / Math.max(1, w * prevRatio)))
          this.syncEdgePass(cw, ch, thicknessScale)
        }
        this.composer.render()
      } else {
        this.renderer.render(this.scene, this.activeCamera)
      }
    } else {
      this.renderer.render(this.scene, this.activeCamera)
    }
    const url = this.renderer.domElement.toDataURL('image/png')
    this.scene.background = prevBg
    this.scene.fog = prevFog
    this.renderer.setPixelRatio(prevRatio)
    this.renderer.setSize(w, h, false)
    if (this.composer) {
      // 恢复时必须同步 depthTexture（否则目标尺寸/深度尺寸错位 → FBO 不完整 → composer 静默空帧）
      this.syncComposerTargets(w, h, prevRatio)
    }
    return url
  }

  /**
   * PyMOL ray 风格高质量静帧渲染：软阴影（PCF 2048²）+ 真超采样（内部 ss× 渲染后同步直降采样）+
   * 场景包围盒自适应阴影相机。大场景可能阻塞数秒；完成后恢复全部状态（阴影/光照/画布尺寸），返回 PNG dataURL。
   * r103-a：SSAA 降采样改为同步直降采样——离屏目标尺寸 2D 画布直接 drawImage 主画布（浏览器内部
   * 对 WebGL backbuffer 快照后缩放），消除旧路径「巨型中间 PNG 字符串 + 解码位图」双瞬时分配
   * （r101 E2E 实测 4K×2× 渲染内存尖峰超沙箱预算致 dev server 进程组被杀的主源），
   * 仅对目标尺寸小画布做一次 PNG 编码；getContext('2d') 不可用（极端环境）时回落旧
   * Image 解码路径（'ssaa-decode'）兜底，质量语义不变（high 平滑与 WYSIWYG 一致）。
   */
  async rayRender(opts: { width?: number; supersample?: number; transparent?: boolean } = {}): Promise<{ url: string; w: number; h: number; ms: number }> {
    const t0 = performance.now()
    const cw = this.container.clientWidth || 800
    const ch = this.container.clientHeight || 600
    // 超采样倍率先行（护栏计算依赖 ss）；目标尺寸：默认视口 2×；高度按视口纵横比推导
    const ss = Math.max(1, Math.min(2, opts.supersample ?? 1.5))
    // r101-rev：GPU 能力护栏——超采样画布宽 targetW*ss 不得超过 maxTextureSize
    //（移动端部分 GPU 仅 4096；超限的 setSize 产生空纹理或 WebGL context lost——
    // 该事件异步到达不进 catch，引擎黑屏且不自动恢复）。上限 = min(4096, maxTex/ss)，
    // 自适应视口 2× 同受此钳位保护；4096 与 ray 命令钳位一致（r101-a：旧上限 2560 会让 ray 4000 被静默砍成 2560）
    const wCap = Math.min(4096, Math.floor(this.renderer.capabilities.maxTextureSize / ss))
    const targetW = Math.max(320, Math.min(wCap, Math.round(opts.width ?? cw * 2)))
    const targetH = Math.max(240, Math.round((targetW * ch) / cw))
    const w = Math.round(targetW * ss)
    const h = Math.round(targetH * ss)

    // 场景包围盒（可见结构原子）→ 阴影相机范围
    const pts = this.collectFitPoints(undefined)
    let center = new THREE.Vector3()
    let radius = 40
    if (pts.length) {
      const min = [Infinity, Infinity, Infinity] as [number, number, number]
      const max = [-Infinity, -Infinity, -Infinity] as [number, number, number]
      for (const p of pts) {
        for (let d = 0; d < 3; d++) {
          if (p[d] < min[d]) min[d] = p[d]
          if (p[d] > max[d]) max[d] = p[d]
        }
      }
      center = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2)
      radius = Math.max(8, 0.5 * Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]))
    }

    // —— 保存现场 ——
    const prevRatio = this.renderer.getPixelRatio()
    const prevW = cw, prevH = ch
    const prevBg = this.scene.background
    const prevFog = this.scene.fog
    const prevShadowEnabled = this.renderer.shadowMap.enabled
    const prevShadowType = this.renderer.shadowMap.type
    const prevKeyPos = this.keyLight.position.clone()
    const prevKeyCast = this.keyLight.castShadow
    const prevAmbIntensity = this.ambientLight.intensity
    const prevFillIntensity = this.fillLight.intensity
    const prevTargetInScene = this.keyLight.target.parent === this.scene
    const prevTargetPos = this.keyLight.target.position.clone()

    // —— 开启阴影 ——
    // 主光方向保持不变（方向光只看 position→target 方向），把光源推远到包围盒外以容纳阴影相机
    const keyDir = new THREE.Vector3().subVectors(prevKeyPos, new THREE.Vector3(0, 0, 0))
    if (keyDir.lengthSq() < 1e-6) keyDir.set(4, 8, 5)
    keyDir.normalize()
    this.renderer.shadowMap.enabled = true
    // r101：r186 起 PCFSoftShadowMap 弃用（与 PCFShadowMap 实现已合并）——消每次 ray 的 console warning
    this.renderer.shadowMap.type = THREE.PCFShadowMap
    this.keyLight.castShadow = true
    this.keyLight.target.position.copy(center)
    this.scene.add(this.keyLight.target)
    this.keyLight.position.copy(center).addScaledVector(keyDir, radius * 3.2)
    const shadowRes = targetW >= 2560 && this.renderer.capabilities.maxTextureSize >= 4096 ? 4096 : 2048
    this.keyLight.shadow.mapSize.set(shadowRes, shadowRes)
    this.keyLight.shadow.bias = -0.0004
    this.keyLight.shadow.normalBias = Math.max(0.03, radius * 0.002)
    const scam = this.keyLight.shadow.camera as THREE.OrthographicCamera
    const ext = radius * 1.9
    scam.left = -ext; scam.right = ext; scam.top = ext; scam.bottom = -ext
    scam.near = 1
    scam.far = radius * 6.5
    scam.updateProjectionMatrix()
    // 阴影期间抬一点环境光抵消投影变暗，压一点填充光突出阴影层次
    this.ambientLight.intensity = prevAmbIntensity + 0.18
    this.fillLight.intensity = Math.max(0.1, prevFillIntensity * 0.7)
    // PyMOL ray 语义：阴影落在分子自身与分子之间（螺旋互投影/配体投口袋），无接影地平面。
    // 旧版曾在此添加 ShadowMaterial 接影板 emulate「底部暗影」——但透明平面写深度后
    // 与 composer 路径相容性差（边缘检测把它当几何体 → ACES 映射成灰色矩形 + Sobel 描出硬边框，
    // 即用户反馈的「看到了 box 的边界」），且平面自身被误标 castShadow 产生自阴影噪声，已移除。

    // 阴影投射/接收者限定为分子 rep（含对称伴侣克隆）；测量线/氢键/接触标记/密度图/高亮球
    // 不参与投射（旧版全场景 traverse 会把它们一并标 castShadow——标记球在阴影图上留下小黑斑）
    const touched: THREE.Object3D[] = []
    const mats = new Set<THREE.Material>()
    const markShadowCasters = (root: THREE.Object3D) => {
      root.traverse(o => {
        const m = o as THREE.Mesh | THREE.InstancedMesh
        if ((m as THREE.Mesh).isMesh || (m as THREE.InstancedMesh).isInstancedMesh) {
          if (!m.visible) return
          m.castShadow = true
          m.receiveShadow = true
          touched.push(m)
          const mm = m.material
          if (Array.isArray(mm)) mm.forEach(x => mats.add(x))
          else if (mm) mats.add(mm)
        }
      })
    }
    for (const [id, view] of this.views) {
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        markShadowCasters(rv.build.group)
      }
      const sym = this.symmetryGroups.get(id)
      if (sym) markShadowCasters(sym)
    }
    for (const m of mats) m.needsUpdate = true

    // —— 超采样渲染 ——
    this.renderer.setPixelRatio(1)
    this.renderer.setSize(w, h, false)
    this.renderer.shadowMap.needsUpdate = true
    // r99-f1 B：恢复现场提取为 restore() 幂等闭包——toDataURL 之后、await 解码之前
    // 同步调用（旧版恢复在 finally，await Image 解码 50-300ms 期间 finally 未执行，
    // tick 每帧以超采样画布 + PCFSoft 阴影 + 全 rep castShadow 渲染；ssao/outline
    // 开启时 composer 目标还被 resize 回视口尺寸与超采样 FBO 每帧打架）。
    // 渲染段仍包 try/finally 保异常恢复（restore 幂等，重复调用零副作用）
    let rayRestored = false
    const restore = () => {
      if (rayRestored) return
      rayRestored = true
      for (const o of touched) { o.castShadow = false; o.receiveShadow = false }
      for (const m of mats) m.needsUpdate = true
      this.renderer.shadowMap.enabled = prevShadowEnabled
      this.renderer.shadowMap.type = prevShadowType
      this.keyLight.castShadow = prevKeyCast
      this.keyLight.position.copy(prevKeyPos)
      this.keyLight.target.position.copy(prevTargetPos)
      if (!prevTargetInScene) this.scene.remove(this.keyLight.target)
      this.ambientLight.intensity = prevAmbIntensity
      this.fillLight.intensity = prevFillIntensity
      this.scene.background = prevBg
      this.scene.fog = prevFog
      this.renderer.setPixelRatio(prevRatio)
      this.renderer.setSize(prevW, prevH, false)
      if (this.composer) {
        // 恢复时同步目标尺寸（含 depthTexture 对齐，防 FBO 不完整 → composer 静默空帧）
        this.syncComposerTargets(prevW, prevH, prevRatio)
      }
    }
    let url = ''
    try {
      if (opts.transparent) {
        this.scene.background = null
        this.scene.fog = null
        this.renderer.setClearColor(0x000000, 0)
        this.renderer.render(this.scene, this.activeCamera)
      } else if ((this.settings?.ssao && !this.gtaoFailed) || (this.settings?.outline && !this.edgeFailed)) {
        // ray 静帧同样享用 GTAO / 轮廓线（超采样尺寸下同步 uniforms）
        this.ensureComposer()
        if (this.composer && (this.gtaoPass || this.edgePass)) {
          const wantSsao = !!this.settings?.ssao && !this.gtaoFailed
          const wantOutline = !!this.settings?.outline && !this.edgeFailed
          // 尺寸同步：整数化 + depthTexture 对齐（分数尺寸 → FBO 不完整）
          this.syncComposerTargets(w, h, 1)
          if (this.gtaoPass) {
            this.gtaoPass.enabled = wantSsao
            this.gtaoPass.blendIntensity = this.settings?.ssaoIntensity ?? 1
            this.gtaoPass.updateGtaoMaterial({ radius: this.settings?.ssaoRadius ?? 3 })
          }
          // 轮廓线 pass 常开（背景还原 + 可选描边）
          if (this.edgePass) {
            this.edgePass.enabled = true
            // 轮廓线 WYSIWYG：粗细按超采样倍率等比补偿——导出图缩回视口尺寸时线条视觉重量与实时视口一致。
            // 旧实现用固定 px（3600px 导出里 1px 线缩回后近不可见；用户为补偿而调大参数又让视口变成线稿感
            // ——多轮遗留「ray+outline 线稿化」的根因）。补偿上限 4×，防极端宽导出线条过粗。
            const outlineScale = Math.max(1, Math.min(4, w / Math.max(1, cw * prevRatio)))
            this.syncEdgePass(w, h, outlineScale)
          }
          this.resetComposerBuffers()
          this.composer.render()
        } else {
          this.renderer.render(this.scene, this.activeCamera)
        }
      } else {
        this.renderer.render(this.scene, this.activeCamera)
      }
      // —— 真超采样（SSAA）降采样（r103-a：同步直降采样内存优化）——
      // 动机留档：旧版（r98 之前）直接导出高分辨率画布（文件名却标目标尺寸），超采样倍率从未
      // 真正发挥抗锯齿作用——导出图像素级锯齿与未超采样完全一致（用户反馈「清晰度比较低」的根因）；
      // 降采样后：边缘阶梯被高质量重采样平滑，导出尺寸与文件名/返回值诚实一致。
      // r103-a 内存收益：旧降采样路径「主画布 toDataURL（7680px 宽 → 巨型 PNG base64 字符串，
      // 可达百 MB 级）→ await Image 解码该字符串（又一份 7680px 位图 ~66MB）→ drawImage 降采样 →
      // 小画布再 toDataURL」存在 PNG 编码→字符串→解码回位图的无谓往返，两份巨型瞬时分配是
      // 4K 事件（r101 E2E 实测 3840×2× 渲染内存尖峰超沙箱预算，dev server 进程组被杀）的主源。
      // 新路径：离屏目标尺寸 2D 画布直接 drawImage WebGL 主画布——浏览器内部对 backbuffer 快照
      // 后缩放，无巨型中间字符串、无解码往返，仅对目标尺寸小画布做一次 PNG 编码；
      // 质量语义不变：imageSmoothingQuality='high' 与旧路径一致，WYSIWYG 不变。
      // 正交投影下计算与导出分辨率等比对齐的 Å 物理比例尺
      const orthoBar = computeOrthoScaleBar(this.activeCamera, targetH)
      const bgCol = new THREE.Color(this.settings?.background || '#ffffff')
      const darkBg = (0.2126 * bgCol.r + 0.7152 * bgCol.g + 0.0722 * bgCol.b) <= 0.45

      if (ss > 1.001 || orthoBar) {
        // drawImage 直降采样（或叠加正交比例尺）必须在 restore() 之前——setSize 恢复视口尺寸会清空主画布
        const off = document.createElement('canvas')
        off.width = targetW
        off.height = targetH
        const octx = off.getContext('2d')
        if (octx) {
          octx.imageSmoothingEnabled = true
          octx.imageSmoothingQuality = 'high'
          octx.drawImage(this.renderer.domElement, 0, 0, targetW, targetH)
          if (orthoBar) {
            drawScaleBarOnCanvas(octx, targetW, targetH, orthoBar, { darkBg, transparent: !!opts.transparent })
          }
          restore()
          url = off.toDataURL('image/png')
        } else {
          const hiUrl = this.renderer.domElement.toDataURL('image/png')
          restore()
          const src = new Image()
          await new Promise<void>((res, rej) => {
            src.onload = () => res()
            src.onerror = () => rej(new Error('ssaa-decode'))
            src.src = hiUrl
          })
          const off2 = document.createElement('canvas')
          off2.width = targetW
          off2.height = targetH
          const octx2 = off2.getContext('2d')
          if (octx2) {
            octx2.imageSmoothingEnabled = true
            octx2.imageSmoothingQuality = 'high'
            octx2.drawImage(src, 0, 0, targetW, targetH)
            if (orthoBar) {
              drawScaleBarOnCanvas(octx2, targetW, targetH, orthoBar, { darkBg, transparent: !!opts.transparent })
            }
            url = off2.toDataURL('image/png')
          } else {
            url = hiUrl
          }
        }
      } else {
        const hiUrl = this.renderer.domElement.toDataURL('image/png')
        restore()
        url = hiUrl
      }
    } finally {
      // —— 恢复现场（异常路径兜底；成功路径已在像素快照后同步恢复——drawImage/toDataURL 之后） ——
      restore()
    }
    return { url, w: targetW, h: targetH, ms: performance.now() - t0 }
  }

  get hasStructures() {
    return this.hasContent
  }

  dispose() {
    this.disposed = true
    useImpostorStore.getState().setRuntime(false, 0)
    if (this.lodRestoreTimer !== null) { clearTimeout(this.lodRestoreTimer); this.lodRestoreTimer = null }
    cancelAnimationFrame(this.raf)
    this.ro.disconnect()
    this.canvas.removeEventListener('mousedown', this.onMouseDown)
    this.canvas.removeEventListener('pointermove', this.onPointerMove)
    this.canvas.removeEventListener('pointerdown', this.onPointerDown)
    this.canvas.removeEventListener('pointerup', this.onPointerUp)
    this.canvas.removeEventListener('pointercancel', this.onPointerCancelDrag)
    this.canvas.removeEventListener('wheel', this.onCancelCamAnim)
    this.canvas.removeEventListener('contextmenu', this.onContextMenu)
    this.canvas.removeEventListener('dblclick', this.onDoubleClick)
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave)
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    this.clearRubberBand()
    this.controls.dispose()
    // r98：label/measure/pickMarker/hbond/contact 组卫生收尾——Sprite 材质与
    // 测量线几何是引擎分配的资源，与其他清理路径的严谨度对齐（renderer.dispose
    // 销毁上下文后主要靠 GC，此处释放防边缘复用路径泄漏）。label 清理须在
    // views.clear() 之前（labelGroup 挂在 view 上）
    for (const view of this.views.values()) {
      for (const rv of view.reps.values()) rv.build.dispose()
      for (const child of [...view.labelGroup.children]) {
        view.labelGroup.remove(child)
        disposeSprite(child as THREE.Sprite)
      }
    }
    this.views.clear()
    this.symmetryGroups.clear()
    this.clearGroupChildren(this.poreGroup)
    this.clearGroupChildren(this.mutantGroup)
    this.clearGroupChildren(this.waterMetalGroup)
    this.clearGroupChildren(this.dockingGroup)
    this.clearGroupChildren(this.glycanGroup)
    this.clearGroupChildren(this.qscoreGroup)
    this.clearGroupChildren(this.clashGroup)
    this.clearGroupChildren(this.interactionNetGroup)
    this.clearGroupChildren(this.membraneGroup)
    this.membraneBox = null
    // r98：measureGroup 含 Sprite（值标签）——Sprite 几何是 three 模块级共享资源，
    // clearGroupChildren 的 geometry.dispose 会误伤；照 updateMeasurements 的
    // 安全模式：Sprite 仅释放材质，Mesh 释放几何+材质
    for (const child of [...this.measureGroup.children]) {
      this.measureGroup.remove(child)
      if ((child as THREE.Sprite).isSprite) disposeSprite(child as THREE.Sprite)
      else {
        const m = child as THREE.Mesh
        m.geometry?.dispose()
        ;(m.material as THREE.Material)?.dispose()
      }
    }
    this.clearGroupChildren(this.pickMarkerGroup)
    this.clearGroupChildren(this.hbondGroup)
    this.clearGroupChildren(this.contactGroup)
    this.mapRebuildSeq++
    cancelPendingMcJobs()
    this.disposeMapGeometry()
    this.stereoEffect?.dispose()
    this.stereoEffect = null
    this.disposeComposer()
    if (this.recorder && this.recorder.state === 'recording') {
      try { this.recorder.stop() } catch { /* ignore */ }
    }
    // r99-f1：补齐轨道 stop（与 r98-f1 stopRecording 路径对齐）——旧版录制中 dispose
    // 只 stop recorder 不停 recorderStream 轨道，画布捕获轨道存活到引擎重建才释放
    this.recorderStream?.getTracks().forEach(t => t.stop())
    this.recorderStream = null
    this.recorder = null
    this.hbondWorker?.terminate()
    this.sasaWorker?.terminate()
    this.sasaWorker = null
    this.hbondWorker = null
    // 并发闸销毁：释放全部在飞槽（防排队任务死等）
    this.hbondSlots.dispose()
    this.sasaSlots.dispose()
    this.hbondPending.clear()
    this.sasaPending.clear()
    this.ensemblePlay = null
    this.ensembleDirty = null
    // 坐标轴指示器资源释放（几何/材质/圆盘纹理；轴字母纹理走全局缓存不单独释放）
    if (this.gizmoScene) {
      const seen = new Set<THREE.Material>()
      this.gizmoScene.traverse(o => {
        const mesh = o as THREE.Mesh
        if (mesh.isMesh) mesh.geometry.dispose()
        const sprite = o as THREE.Sprite
        const mat = (sprite.isSprite ? sprite.material : (mesh.isMesh ? mesh.material : null)) as THREE.Material | THREE.Material[] | null
        if (mat && !Array.isArray(mat) && !seen.has(mat)) { seen.add(mat); mat.dispose() }
      })
      this.gizmoDiscTex?.dispose()
      this.gizmoDiscTex = null
      this.gizmoScene = null
      this.gizmoCamera = null
      this.gizmoAxisParts = []
      this.gizmoHover = null
    }
    this.renderer.dispose()
    if (this.canvas.parentElement === this.container) this.container.removeChild(this.canvas)
    // r98-f1：window 钩子清理——旧版 dispose 从不删除 window.__molEngine，引擎卸载
    // 不重挂（回欢迎页/HMR 重挂）时整只引擎经 window 强引用滞留（含 mapLayer 残留的
    // 最高 256MB 密度体数据——disposeMapGeometry 只清 meshes/wires 不置空 layer）
    this.mapLayer = null
    if (typeof window !== 'undefined' && (window as unknown as Record<string, unknown>).__molEngine === this) {
      delete (window as unknown as Record<string, unknown>).__molEngine
    }
  }
}

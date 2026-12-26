// MolEngine：Three.js 渲染引擎（场景/相机/拾取/高亮/测量/标签/裁剪/截图/GTAO 遮蔽）
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { GpuTelemetry } from './perf-lod'
import { createCylinderImpostorMesh, createSphereImpostorMesh, shouldUseCylinderImpostor, shouldUseSphereImpostor, useImpostorStore } from './impostor-shader'
import { EngineMapLayerController, type DensityMapDef, type MapAppearancePatch } from './engine-map-layer'
import { collectVisiblePickables, pickAtomAtNdc, pickAtomsInRect, type AtomPickHit } from './engine-picking'
import { EngineCaptureController } from './engine-capture'
import { useViewportStore } from './viewport-store'
import { AnaglyphEffect } from 'three/examples/jsm/effects/AnaglyphEffect.js'
import { computeAtomColors } from './colors'
import { elementInfo } from './chemistry'
import {
  buildCartoon, buildLines, buildSpheres, buildSticks, buildSurface,
  type Pickable, type RepBuild,
} from './representations'
import type { StructureData } from './parser'
import { evaluateSelection } from './selection'
import { detectHBonds, type HBond } from './hbonds'
import { contactColor } from './contacts'
import { useContactStore } from './contacts-store'
import { usePoreStore } from './pore-store'
import type { LocResMapData, LocResPalette } from './locres'
import type { SuperposeResult } from './superpose'
import type { SasaComputeOptions, SasaStats, BuriedSasaResult } from './sasa'
import { useSasaStore } from './sasa-store'
import { useHBondStore, type HBondPairSummary } from './hbond-store'
import { useEnsembleStore } from './ensemble-store'
import { useMolStore, buildNamedMasks, dataRegistry } from './store'
import { tt } from '@/i18n'
import { patchCapMaterial, syncCapSettings, capState, applyCapSides, capUniforms } from './cap-material'
import { EngineComputeController } from './engine-compute'
import { EngineRecorderController } from './engine-recorder'
import { EngineGizmoController, AXIS_GIZMO } from './engine-gizmo'
import { EnginePerfController, type PerfStatusSnapshot } from './engine-perf'
import { EngineCameraController, type CameraPathState, type CameraStateSnapshot, type FitRef } from './engine-camera'
import { EngineEnsembleController } from './engine-ensemble'
import { EngineStructureOpsController } from './engine-structure-ops'
import { EngineAnnotationController, disposeSelectionOverlay } from './engine-annotations'
import {
  assembleCartoonRepBuild,
  assembleSurfaceRepBuild,
  buildBackboneTracePreview,
  buildSurfacePointPreview,
  cancelRepWorkerKey,
  cancelRepWorkerStructure,
  canUseRepWorker,
  requestCartoonGeometryAsync,
  requestSurfaceGeometryAsync,
  shouldUseCartoonWorker,
  shouldUseSurfaceWorker,
  terminateRepWorker,
} from './rep-worker'
import {
  clearGroupChildren, EngineOverlayController,
  type ClashOverlayItem, type InteractionNetOverlayItem,
} from './engine-overlays'
import type {
  MutantOverlayItem, WaterMetalOverlayData, DockingPoseOverlayData,
  GlycanOverlayData, QScoreOverlayData,
} from './overlays'
import type { AtomLabel, Measurement, RepConfig, Settings, StructureEntry } from './types'

export { AXIS_GIZMO }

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
const TMP_V_UP = new THREE.Vector3()
// r98：tick 热路径复用向量（slab 每帧分配 GC 压力）
const TMP_SLAB_DIR = new THREE.Vector3()
/** 超过该原子数时氢键检测走 Web Worker（小结构同步更快） */
const HBOND_WORKER_MIN_ATOMS = 2000
/** 超过该原子数时 SASA 计算走 Web Worker；ΔSASA 三路计算阈值更低 */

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
  private annotationController = new EngineAnnotationController({
    measureGroup: this.measureGroup,
    pickMarkerGroup: this.pickMarkerGroup,
    getRenderer: () => this.renderer,
    getSettings: () => this.settings,
    getViews: () => this.views,
    isLightBackground,
    atomChainGroups,
  })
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
  // 接触界面连线（分析面板触发计算，引擎仅负责渲染）
  private contactGroup = new THREE.Group()
  // 3D 分析覆盖层控制器（孔道/膜板/突变/水金属/对接/糖链/Q-score/碰撞/互作网络，已抽离至 engine-overlays.ts）
  private overlayController = new EngineOverlayController()
  // 氢键 / SASA / ΔSASA 异步 Web Worker 控制器（已抽离至 engine-compute.ts）
  private computeController = new EngineComputeController({
    onHBondResultReady: (structureId, key, hbonds) => {
      this.hbondCache.set(structureId, { key, hbonds })
      if (this.lastHbondState && this.settings?.showHBonds) {
        this.updateHBonds(this.lastHbondState)
      } else {
        useHBondStore.getState().setComputing(this.computeController.hasPendingHBond())
      }
    },
  })
  /** 最近一次 updateHBonds 的 state（异步结果到达时重渲用） */
  private lastHbondState: Parameters<MolEngine['sync']>[0] | null = null

  /** 挂起 color sasa 烘焙：SASA worker 完成后自动按暴露度着色（store.applyColor 调用） */
  queueSasaBake(structureId: string) {
    this.computeController.queueSasaBake(structureId)
  }
  private lastPicksKey = ''
  // NMR ensemble 多构象动画与构象缓存失效控制器（已抽离至 engine-ensemble.ts）
  private ensembleController = new EngineEnsembleController({
    rebuildStructureVisuals: (data, opts) => this.rebuildStructureVisuals(data, opts),
    invalidateSasaFor: (id) => this.computeController.invalidateSasaFor(id),
    refreshMembrane: () => this.refreshMembrane(),
    onPauseRefreshHBonds: (sid) => {
      this.hbondCache.delete(sid)
      this.computeController.clearHBondPendingFor(sid)
      this.lastHbondKey = ''
      this.updateHBonds(useMolStore.getState())
    },
  })
  // 相机预设、书签缓动、Catmull-Rom 巡航路径与摇摆控制器（已抽离至 engine-camera.ts）
  private cameraController = new EngineCameraController({
    getCamera: () => this.camera,
    getOrthoCamera: () => this.orthoCamera,
    getActiveCamera: () => this.activeCamera,
    getControls: () => this.controls,
    getSettings: () => this.settings,
    getMembraneBox: () => this.overlayController.membraneBox,
    syncOrthoPose: () => this.syncOrthoPose(),
    updateOrthoFrustum: () => this.updateOrthoFrustum(),
    syncOrbitFrame: () => this.syncOrbitFrame(),
    updateOrbitClampDynamic: () => this.updateOrbitClampDynamic(),
    maybeExemptOrbit: (px, py, pz, tx, ty, tz) => this.maybeExemptOrbit(px, py, pz, tx, ty, tz),
    setOrthoMode: (wantOrtho: boolean) => {
      if (wantOrtho && this.activeCamera !== this.orthoCamera) {
        this.orthoCamera.position.copy(this.camera.position)
        this.orthoCamera.quaternion.copy(this.camera.quaternion)
        this.orthoCamera.up.copy(this.camera.up)
        this.orthoCamera.zoom = 1
        this.updateOrthoFrustum()
        this.activeCamera = this.orthoCamera
        this.controls.object = this.orthoCamera
      } else if (!wantOrtho && this.activeCamera !== this.camera) {
        this.camera.position.copy(this.orthoCamera.position)
        this.camera.quaternion.copy(this.orthoCamera.quaternion)
        this.camera.up.copy(this.orthoCamera.up)
        this.activeCamera = this.camera
        this.controls.object = this.camera
      }
      if (this.settings) {
        this.settings = { ...this.settings, ortho: wantOrtho }
      }
    },
  })
  private lastTickT = 0
  private ro: ResizeObserver
  private pickablesCache: { obj: THREE.Object3D; pick: Pickable; structureId: string }[] | null = null
  private hasContent = false
  // 灯光引用（applySettings 调节强度）
  private keyLight!: THREE.DirectionalLight
  private fillLight!: THREE.DirectionalLight
  private ambientLight!: THREE.AmbientLight
  private envTarget: THREE.WebGLRenderTarget | null = null
  // 红蓝立体（AnaglyphEffect 懒建；关闭即释放）
  private stereoEffect: AnaglyphEffect | null = null
  // 电子密度图层（委托 EngineMapLayerController 管理等值面、裁剪、着色、RSCC 与后台 Worker MC）
  private mapGroup = new THREE.Group()
  private mapController = new EngineMapLayerController({
    mapGroup: this.mapGroup,
    getClippingPlanes: () => this.clippingPlanes,
    isDisposed: () => this.disposed,
    shouldForceProgressive: () => this.pointerDragging && this.perfController.isLodEnabled,
  })
  // 晶体对称伴侣、晶胞盒与结构叠合控制器（已抽离至 engine-structure-ops.ts）
  private structureOpsController = new EngineStructureOpsController({
    cellGroup: this.cellGroup,
    getView: (id) => this.views.get(id),
    invalidatePickables: () => { this.pickablesCache = null },
    rebuildStructureVisuals: (data, opts) => this.rebuildStructureVisuals(data, opts),
    refreshMembrane: () => this.refreshMembrane(),
  })
  // GTAO / 轮廓线后处理与超清截屏/Ray 渲染控制器（已抽离至 engine-capture.ts）
  private captureController = new EngineCaptureController({
    getContainer: () => this.container,
    getRenderer: () => this.renderer,
    getScene: () => this.scene,
    getActiveCamera: () => this.activeCamera,
    getOrthoCamera: () => this.orthoCamera,
    getSettings: () => this.settings,
    getLights: () => ({
      keyLight: this.keyLight,
      fillLight: this.fillLight,
      ambientLight: this.ambientLight,
    }),
    getViews: () => this.views,
    getSymmetryGroup: (id) => this.structureOpsController.getSymmetryGroup(id),
    collectFitPoints: () => this.collectFitPoints(undefined),
    isLightBackground,
  })
  // 缓存视口尺寸（避免每帧强制读取 layout）
  private viewW = 1
  private viewH = 1
  // 屏幕空间四元数轨迹球旋转状态（PyMOL/ChimeraX 语义，零极点衰减）
  private trackballActive = false
  private trackballPointerId: number | null = null
  private trackballLastX = 0
  private trackballLastY = 0
  private trackballVelX = 0
  private trackballVelY = 0
  // 性能监控、自动降级 watchdog 与交互期动态 LOD 控制器（已抽离至 engine-perf.ts）
  private perfController = new EnginePerfController({
    getRenderer: () => this.renderer,
    getSettings: () => this.settings,
    getTotalAtomCount: () => this.getTotalAtomCount(),
    isSwipeActive: () => this.swipeCompare !== null,
    isDisposed: () => this.disposed,
    isPointerDragging: () => this.pointerDragging,
    onRequestRender: () => this.renderOnce(),
  })
  // WebM 画布视频录制控制器（已抽离至 engine-recorder.ts）
  private recorderController = new EngineRecorderController(() => this.canvas)
  // 视口右上角 3D 坐标轴指示器（朝向罗盘，已抽离至 engine-gizmo.ts）
  private gizmoController = new EngineGizmoController({
    getContainer: () => this.container,
    getRenderer: () => this.renderer,
    getActiveCamera: () => this.activeCamera,
    isVisible: () => !!this.settings?.showAxes && !this.settings.stereo && this.hasContent,
  })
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
    this.overlayController.attachToScene(this.scene)
    this.scene.add(this.mapGroup)

    // 环境光照（亮度配平：RoomEnvironment 贡献≈0.45×，叠加主光后总照度≈1.3 —— 过高会经 ACES 把饱和色
    // 冲成灰白「褪色」（用户反馈彩虹上色不显色的根因）；分数 DPR 下另见 syncComposerTargets）
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const roomEnv = new RoomEnvironment()
    const env = pmrem.fromScene(roomEnv, 0.06)
    roomEnv.dispose()
    this.envTarget = env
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
    this.captureController.syncSize(w, h, this.renderer.getPixelRatio())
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
    this.perfController.beginFrame(now)
    this.updateEnsemble()
    // 屏幕空间四元数轨迹球（自由模式下替代 OrbitControls 球坐标旋转）：
    // 任意视角/带膜俯视下，水平拖拽恒绕当前屏幕竖轴旋转、竖直拖拽恒绕屏幕横轴旋转，
    // 彻底消除球坐标 sin(φ) 水平衰减与极点死区，并按帧无关指数阻尼平滑收尾
    if (!this.cameraController.isFlying && (Math.abs(this.trackballVelX) > 1e-6 || Math.abs(this.trackballVelY) > 1e-6)) {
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
    } else if (this.cameraController.isFlying) {
      this.trackballVelX = 0
      this.trackballVelY = 0
    }
    // OrbitControls 逐帧 update：damping 惯性与 autoRotate 自动旋转、平移/缩放需要持续驱动
    this.syncOrbitFrame()
    this.updateOrbitClampDynamic()
    this.controls.update()
    this.wrapPoleGuard()
    // 书签过渡、Catmull-Rom 巡航路径与 rock 摇摆（委托 EngineCameraController）
    this.cameraController.stepAnimations(now, dt)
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
      // GTAO 遮蔽 / 轮廓线：经 EngineCaptureController 渲染；交互期动态 LOD 激活时临时旁路
      this.captureController.renderMainFrame(cam, this.viewW, this.viewH, this.perfController.shouldSuppressPostFx)
    }
    // 主渲染后叠加坐标轴指示器（右上角小视口；stereo 红蓝模式下跳过避免串色）
    this.gizmoController.render(cam)
    // 序列条视口聚焦：相机/切层/结构变化时重算残基可见性（节流 150ms）
    this.updateViewportVisibility(now)
    // 帧尾统计与自动性能 watchdog（委托 EnginePerfController）
    this.perfController.endFrame(now)
  }

  // ---------- 自动性能模式（watchdog）与动态 LOD（委托 engine-perf.ts） ----------

  /** 统计当前可见结构总原子数（用于动态 LOD 与 GPU 压力评估） */
  private getTotalAtomCount(): number {
    let total = 0
    for (const [id, v] of this.views.entries()) {
      if (v.group.visible) total += dataRegistry.get(id)?.atoms.count ?? 0
    }
    return total
  }

  private applyPixelRatio() {
    this.perfController.applyPixelRatio()
  }

  private beginInteractiveLod(): void {
    this.perfController.beginInteractiveLod()
  }

  private scheduleInteractiveLodRestore(): void {
    this.perfController.scheduleInteractiveLodRestore()
  }

  /** 开关交互期动态 LOD（命令行 perf lod on|off） */
  setInteractiveLodEnabled(enabled: boolean): void {
    this.perfController.setInteractiveLodEnabled(enabled)
  }

  /** 获取当前 GPU 渲染与显存资源快照 */
  getGpuTelemetry(): GpuTelemetry {
    return this.perfController.getGpuTelemetry()
  }

  /** 命令行 perf status / 恢复入口 */
  perfStatus(): PerfStatusSnapshot {
    return this.perfController.perfStatus()
  }

  /** 手动恢复（perf restore）：按基线还原 */
  perfManualRestore(): boolean {
    return this.perfController.perfManualRestore()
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
        const wz = v.z * 0.5 + 0.5
        if (wz < z0) z0 = wz
        if (wz > z1) z1 = wz
      }
    }
    if (!isFinite(z0)) return
    capUniforms.uCapZ0.value = z0
    capUniforms.uCapZ1.value = Math.max(z1, z0 + 1e-4)
  }

  // ---------- 坐标轴指示器（朝向罗盘，委托 engine-gizmo.ts） ----------

  /** 指示器点击拾取：容器内坐标 → 最近的 ±X/±Y/±Z 轴（屏幕投影距离阈值内）；UI 覆盖层调用 */
  gizmoAxisFromPoint(clientX: number, clientY: number): THREE.Vector3 | null {
    return this.gizmoController.axisFromPoint(clientX, clientY)
  }

  /** 设置罗盘 hover 轴（带符号单位向量；null = 移出）——驱动轴端发光反馈 */
  setGizmoHover(dir: THREE.Vector3 | null) {
    this.gizmoController.setHover(dir)
  }

  /** 沿轴方向对齐视角（点击指示器轴端）：保持目标点与距离，平滑过渡；|Y| 向用 Z 作 up 防退化 */
  orientAlongAxis(dir: THREE.Vector3, dur = 520) {
    this.cameraController.orientAlongAxis(dir, dur)
  }

  // （GTAO / 轮廓线后处理管线已抽离至 engine-capture.ts）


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
    this.cameraController.cancelAnimations(true)
    this.trackballVelX = 0
    this.trackballVelY = 0
    // r95：拖拽交互窗口开启（旋转/平移/推拉——hover 拾取抑制至松手）
    this.pointerDragging = true
    this.beginInteractiveLod()
    // rock 摇摆中用户拖动：以拖动后视角为新基准
    this.cameraController.resetRock()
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
    this.cameraController.cancelAnimations(true)
    this.beginInteractiveLod()
    this.scheduleInteractiveLodRestore()
  }

  /** movie 序列播放器用：用户中断相机动画的累计次数 */
  cameraCancelCount(): number {
    return this.cameraController.cancelCount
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

  // ---------- 拾取（委托 engine-picking.ts） ----------

  private collectPickables() {
    if (this.pickablesCache) return this.pickablesCache
    this.pickablesCache = collectVisiblePickables(this.views)
    return this.pickablesCache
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
    const x = Math.min(bs.x0, bs.x1)
    const y = Math.min(bs.y0, bs.y1)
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
    return pickAtomsInRect(
      this.collectPickables(),
      this.activeCamera,
      this.canvas.getBoundingClientRect(),
      px0,
      py0,
      px1,
      py1,
      (id) => dataRegistry.get(id),
    )
  }

  private pickAt(ndc: THREE.Vector2): AtomPickHit | null {
    return pickAtomAtNdc(
      this.collectPickables(),
      this.raycaster,
      this.activeCamera,
      ndc,
      (id) => dataRegistry.get(id),
    )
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
          cancelRepWorkerKey(`${entry.id}:${repId}`)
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
          cancelRepWorkerKey(`${entry.id}:${rep.id}`)
          view.repContainer.remove(existing.build.group)
          existing.build.dispose()
          view.reps.delete(rep.id)
          this.pickablesCache = null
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
      this.structureOpsController.syncSymmetryForEntry(entry, data, view, filtersKey)
    }
    // 移除消失的结构
    for (const [id, view] of this.views) {
      if (!seen.has(id)) {
        cancelRepWorkerStructure(id)
        this.ensembleController.onStructureRemoved(id)
        this.scene.remove(view.group)
        for (const rv of view.reps.values()) rv.build.dispose()
        this.annotationController.disposeViewLabels(view)
        if (view.highlight) { disposeSelectionOverlay(view.highlight); view.highlight = null }
        if (view.preview) { disposeSelectionOverlay(view.preview); view.preview = null }
        this.views.delete(id)
        this.structureOpsController.clearStructure(id)
        this.hbondCache.delete(id)
        this.computeController.clearStructure(id)
        // r98：repAtomCache 只 set 不 delete——长会话反复载删单调增长（GC 无法回收，
        // registry 已断链但缓存仍持 Int32Array 引用）
        this.repAtomCache.delete(id)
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
    this.structureOpsController.updateCellBox(state)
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
      this.computeController.clearAllHBondPending()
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
    useHBondStore.getState().setComputing(this.computeController.hasPendingHBond())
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

  // ---------- 3D 分析覆盖层（委托 engine-overlays.ts） ----------

  private clearGroupChildren(group: THREE.Group) {
    clearGroupChildren(group)
  }

  updatePore() {
    this.overlayController.updatePore()
  }

  getMutantOverlays() {
    return this.overlayController.getMutantOverlays()
  }

  setMutantOverlay(overlayInput: MutantOverlayItem | MutantOverlayItem[] | null) {
    this.overlayController.setMutantOverlay(overlayInput)
  }

  /** 兼容显式触发单帧重绘的调用点（tick 循环已持续驱动渲染） */
  private renderOnce(): void {
    // 连续 rAF tick 循环会自动渲染下一帧
  }

  setWaterMetalOverlay(overlay: WaterMetalOverlayData | null): void {
    this.overlayController.setWaterMetalOverlay(overlay)
    this.renderOnce()
  }

  setDockingPoseOverlay(pose: DockingPoseOverlayData | null): void {
    this.overlayController.setDockingPoseOverlay(pose)
    this.renderOnce()
  }

  setGlycanOverlay(overlay: GlycanOverlayData | null): void {
    this.overlayController.setGlycanOverlay(overlay)
    this.renderOnce()
  }

  setQScoreOverlay(overlay: QScoreOverlayData | null): void {
    this.overlayController.setQScoreOverlay(overlay)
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

  setClashOverlay(clashes: ClashOverlayItem[] | null): void {
    this.overlayController.setClashOverlay(clashes)
    this.renderOnce()
  }

  setInteractionNetOverlay(items: InteractionNetOverlayItem[] | null): void {
    this.overlayController.setInteractionNetOverlay(items)
    this.renderOnce()
  }

  refreshMembrane() {
    this.overlayController.refreshMembrane()
  }

  private updateMembrane(state: { structures: StructureEntry[]; activeId: string | null; settings: Settings }) {
    this.overlayController.updateMembrane(state)
  }

  // ---------- 氢键 Web Worker（委托 engine-compute.ts） ----------

  private requestHBondDetect(structureId: string, detKey: string, data: StructureData, s: Settings): boolean {
    return this.computeController.requestHBondDetect(structureId, detKey, data, s)
  }

  // ---------- NMR ensemble 多构象动画（委托 engine-ensemble.ts） ----------

  playEnsemble(structureId: string) {
    this.ensembleController.playEnsemble(structureId)
  }

  pauseEnsemble() {
    this.ensembleController.pauseEnsemble()
  }

  setEnsembleFrame(structureId: string, frame: number) {
    this.ensembleController.setEnsembleFrame(structureId, frame)
  }

  resetEnsemble(structureId: string) {
    this.ensembleController.resetEnsemble(structureId)
  }

  private updateEnsemble() {
    this.ensembleController.updateEnsemble()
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
      this.computeController.clearHBondPendingFor(data.id)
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
        this.structureOpsController.rebuildSymmetry(entry, data, view, symKey, entrySym.radius)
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

  // ---------- 晶体对称伴侣、晶胞盒与结构叠合（委托 engine-structure-ops.ts） ----------

  updateSymmetry(structureId: string, radius: number): { ok: boolean; count: number; message: string } {
    return this.structureOpsController.updateSymmetry(structureId, radius)
  }

  superpose(mobileId: string, refId: string, mobileChain?: string, refChain?: string): SuperposeResult {
    return this.structureOpsController.superpose(mobileId, refId, mobileChain, refChain)
  }

  applyRigidTransformToStructure(
    structureId: string,
    quat: [number, number, number, number],
    translation: [number, number, number],
  ): boolean {
    return this.structureOpsController.applyRigidTransformToStructure(structureId, quat, translation)
  }

  /** 计算当前电子密度图正密度区域（≥ isoSigma σ）的密度加权质心（世界 Å 坐标） */
  getMapPositiveCentroid(isoSigma?: number): [number, number, number] | null {
    return this.mapController.getPositiveCentroid(isoSigma)
  }

  resetTransform(structureId: string): { ok: boolean; message: string } {
    return this.structureOpsController.resetTransform(structureId)
  }

  // ---------- SASA / ΔSASA / 跨结构 ΔSASA（委托 engine-compute.ts） ----------

  requestSasa(structureId: string, opts: SasaComputeOptions = {}): { done: boolean; stats?: SasaStats } {
    return this.computeController.requestSasa(structureId, opts)
  }

  requestBuriedSasa(
    structureId: string,
    maskA: Uint8Array,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: BuriedSasaResult } {
    return this.computeController.requestBuriedSasa(structureId, maskA, maskB, opts)
  }

  requestCrossBuriedSasa(
    idA: string,
    maskA: Uint8Array,
    idB: string,
    maskB: Uint8Array,
    opts: SasaComputeOptions = {},
  ): { done: boolean; result?: { buriedA: number; buriedB: number; coreA: number[]; coreB: number[]; atomsA: number; atomsB: number; ms: number } } {
    return this.computeController.requestCrossBuriedSasa(idA, maskA, idB, maskB, opts)
  }

  // ---------- 电子密度图（委托 EngineMapLayerController） ----------

  setDensityMap(def: DensityMapDef) {
    this.mapController.setDensityMap(def)
  }

  setMapZone(zone: { centers: Float32Array; radius: number; label: string } | null) {
    this.mapController.setMapZone(zone)
  }

  setMapColorZone(cz: {
    centers: Float32Array
    colors: Float32Array
    radius: number
    baseColor: string
    label: string
    mode: 'chain' | 'model' | 'custom'
  } | null) {
    this.mapController.setMapColorZone(cz)
  }

  setMapLocalResolution(lr: {
    map: LocResMapData
    minA: number
    maxA: number
    palette: LocResPalette
  } | null) {
    this.mapController.setMapLocalResolution(lr)
  }

  setMapAppearance(patch: MapAppearancePatch) {
    this.mapController.setMapAppearance(patch)
  }

  removeDensityMap() {
    this.mapController.removeDensityMap()
  }

  getMapInfo() {
    return this.mapController.getMapInfo()
  }

  getMapLayerSnapshot() {
    return this.mapController.getMapLayerSnapshot()
  }

  sampleMapSigmaAtPoints(coords: Float32Array): Float32Array | null {
    return this.mapController.sampleMapSigmaAtPoints(coords)
  }

  computeResidueRscc(
    residues: { start: number; end: number; water: boolean }[],
    positions: Float32Array,
    elements: string[],
    resolution?: number,
  ): Float32Array | null {
    return this.mapController.computeResidueRscc(residues, positions, elements, resolution)
  }



  // ---------- 动画录制（WebM，委托 engine-recorder.ts） ----------

  get isRecording(): boolean {
    return this.recorderController.isRecording
  }

  get recordingElapsed(): number {
    return this.recorderController.recordingElapsed
  }

  startRecording(fps = 30, bitrate = 16_000_000): boolean {
    return this.recorderController.startRecording(fps, bitrate)
  }

  stopRecording(): Promise<Blob | null> {
    return this.recorderController.stopRecording()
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
    const impostorTag = (rep.type === 'spacefill' || rep.type === 'sticks' || rep.type === 'ballstick') ? `|imp:${useImpostorStore.getState().mode}` : ''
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
        const impMode = useImpostorStore.getState().mode
        const isWebGL2 = this.renderer.capabilities.isWebGL2
        if (rep.type === 'ballstick') {
          if (isWebGL2 && shouldUseSphereImpostor(atomIdx.length, impMode)) {
            const n = atomIdx.length
            const centers = new Float32Array(n * 3)
            const radii = new Float32Array(n)
            const colArr = new Float32Array(n * 3)
            const atomMap = new Int32Array(n)
            const pos = data.atoms.positions
            const fixedR = 0.22 * rep.ballScale
            for (let k = 0; k < n; k++) {
              const i = atomIdx[k]
              const k3 = k * 3
              const i3 = i * 3
              centers[k3] = pos[i3]
              centers[k3 + 1] = pos[i3 + 1]
              centers[k3 + 2] = pos[i3 + 2]
              radii[k] = fixedR
              colArr[k3] = colors[i3]
              colArr[k3 + 1] = colors[i3 + 1]
              colArr[k3 + 2] = colors[i3 + 2]
              atomMap[k] = i
            }
            const ballMesh = createSphereImpostorMesh(centers, radii, colArr, {
              radiusScale: 1.0,
              specular: settings.specular ? 0.22 : 0,
            })
            ballMesh.userData.isSphereImpostor = true
            ballMesh.userData.impostorAtoms = n
            ballMesh.userData.impostorPick = { centers, radii, atomMap }
            group.add(ballMesh)
            pickables.push({ mesh: ballMesh, kind: 'spheres', atomMap })
            disposes.push(() => {
              ballMesh.geometry.dispose()
              ;(ballMesh.material as THREE.Material).dispose()
            })
          } else {
            const b = buildSpheres(data, atomIdx, colors, 'fixed', 0.22 * rep.ballScale, opts)
            group.add(b.group); pickables.push(...b.pickables); disposes.push(b.dispose)
          }
        }
        // 统计可见共价键数，满足阈值或强制 ON 时启用 WebGL2 Instanced Cylinder Impostor
        const bonds = data.bonds
        const pairA: number[] = []
        const pairB: number[] = []
        for (let b = 0; b < bonds.count; b++) {
          const a = bonds.a[b], c = bonds.b[b]
          if (mask[a] && mask[c]) { pairA.push(a); pairB.push(c) }
        }
        if (isWebGL2 && shouldUseCylinderImpostor(pairA.length, impMode)) {
          const nb = pairA.length
          const posA = new Float32Array(nb * 3)
          const posB = new Float32Array(nb * 3)
          const radii = new Float32Array(nb)
          const colorA = new Float32Array(nb * 3)
          const colorB = new Float32Array(nb * 3)
          const atomMapA = new Int32Array(nb)
          const atomMapB = new Int32Array(nb)
          const rectAtomMap = new Int32Array(nb * 2)
          const pos = data.atoms.positions
          for (let k = 0; k < nb; k++) {
            const ai = pairA[k], bi = pairB[k]
            const k3 = k * 3
            const a3 = ai * 3, b3 = bi * 3
            posA[k3] = pos[a3]; posA[k3 + 1] = pos[a3 + 1]; posA[k3 + 2] = pos[a3 + 2]
            posB[k3] = pos[b3]; posB[k3 + 1] = pos[b3 + 1]; posB[k3 + 2] = pos[b3 + 2]
            radii[k] = rep.stickRadius
            colorA[k3] = colors[a3]; colorA[k3 + 1] = colors[a3 + 1]; colorA[k3 + 2] = colors[a3 + 2]
            colorB[k3] = colors[b3]; colorB[k3 + 1] = colors[b3 + 1]; colorB[k3 + 2] = colors[b3 + 2]
            atomMapA[k] = ai
            atomMapB[k] = bi
            rectAtomMap[k * 2] = ai
            rectAtomMap[k * 2 + 1] = bi
          }
          const cylMesh = createCylinderImpostorMesh(posA, posB, radii, colorA, colorB, {
            radiusScale: 1.0,
            specular: settings.specular ? 0.22 : 0,
          })
          cylMesh.userData.isCylinderImpostor = true
          cylMesh.userData.impostorBonds = nb
          cylMesh.userData.cylinderImpostorPick = { posA, posB, radii, atomMapA, atomMapB }
          group.add(cylMesh)
          pickables.push({ mesh: cylMesh, kind: 'cylinders', atomMap: rectAtomMap })
          disposes.push(() => {
            cylMesh.geometry.dispose()
            ;(cylMesh.material as THREE.Material).dispose()
          })
        } else {
          const s = buildSticks(data, mask, atomIdx.length, colors, rep.stickRadius, opts)
          group.add(s.group); pickables.push(...s.pickables); disposes.push(s.dispose)
        }
        build = { group, pickables, dispose: () => disposes.forEach(d => d()) }
        break
      }
      case 'lines':
        build = buildLines(data, mask, colors)
        break
      case 'cartoon':
      case 'putty': {
        const isPutty = rep.type === 'putty'
        if (canUseRepWorker() && shouldUseCartoonWorker(atomIdx.length)) {
          const hash = JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)])
          const preview = buildBackboneTracePreview(data, mask, colors)
          preview.group.visible = rep.visible
          preview.group.traverse(o => {
            const m = (o as THREE.LineSegments).material
            if (m && !Array.isArray(m)) m.clippingPlanes = this.clippingPlanes
          })
          view.repContainer.add(preview.group)
          view.reps.set(rep.id, { hash, build: preview })
          const repKey = `${entry.id}:${rep.id}`
          void requestCartoonGeometryAsync(repKey, data, mask, colors, rep.cartoonWidth, opts.quality, {
            putty: isPutty,
            puttyRange: rep.puttyRange,
          }).then((outcome) => {
            if (this.disposed || outcome.superseded) return
            const curView = this.views.get(entry.id)
            const curRv = curView?.reps.get(rep.id)
            if (!curView || !curRv || curRv.build !== preview) return
            const asyncBuild = assembleCartoonRepBuild(outcome.meshes)
            const visible = preview.group.visible
            curView.repContainer.remove(preview.group)
            preview.dispose()
            this.finalizeRepBuild(entry.id, rep.id, curView, curRv.hash, asyncBuild, visible)
          })
          return
        }
        build = buildCartoon(data, mask, colors, rep.cartoonWidth, opts, isPutty ? { putty: true, puttyRange: rep.puttyRange } : {})
        break
      }
      case 'surface': {
        if (canUseRepWorker() && shouldUseSurfaceWorker(atomIdx.length)) {
          const hash = JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)])
          const isWebGL2 = this.renderer.capabilities.isWebGL2
          const preview = buildSurfacePointPreview(data, atomIdx, colors, rep.opacity, isWebGL2)
          preview.group.visible = rep.visible
          preview.group.traverse(o => {
            const m = (o as THREE.Mesh).material
            if (m && !Array.isArray(m)) m.clippingPlanes = this.clippingPlanes
          })
          view.repContainer.add(preview.group)
          view.reps.set(rep.id, { hash, build: preview })
          const repKey = `${entry.id}:${rep.id}`
          const opacity = rep.opacity
          void requestSurfaceGeometryAsync(repKey, data, atomIdx, colors, rep.probe).then((outcome) => {
            if (this.disposed || outcome.superseded) return
            const curView = this.views.get(entry.id)
            const curRv = curView?.reps.get(rep.id)
            if (!curView || !curRv || curRv.build !== preview) return
            const asyncBuild = assembleSurfaceRepBuild(outcome.payload, opacity)
            const visible = preview.group.visible
            curView.repContainer.remove(preview.group)
            preview.dispose()
            this.finalizeRepBuild(entry.id, rep.id, curView, curRv.hash, asyncBuild, visible)
          })
          return
        }
        build = buildSurface(data, atomIdx, colors, rep)
        break
      }
      default:
        build = { group: new THREE.Group(), pickables: [], dispose: () => {} }
    }
    const hash = JSON.stringify([rep, entry.rev, entry.colorRev, filtersKey, this.repDynSelKey(entry, rep)])
    this.finalizeRepBuild(entry.id, rep.id, view, hash, build, rep.visible)
  }

  /** 挂载已完成构建的 RepBuild（同步与 Worker 异步回传共用）：拾取标签、buildSeq、裁剪平面与封盖材质 */
  private finalizeRepBuild(
    structureId: string,
    repId: string,
    view: StructureView,
    hash: string,
    build: RepBuild,
    visible: boolean,
  ) {
    build.group.visible = visible
    for (const p of build.pickables) {
      p.mesh.userData.enginePick = { pick: p, structureId }
    }
    view.repContainer.add(build.group)
    // 存储哈希与 sync() 侧计算保持一致（否则 rep 永不命中缓存逐帧重建）；
    // r99-f1：哈希并入 colorRev + 自增 buildSeq（对称克隆失效链权威源）+ r99-main dynSelKey
    view.buildSeq++
    view.reps.set(repId, { hash, build })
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

  // ---------- 选择/预览高亮、3D 标签、测量与拾取标记（委托 engine-annotations.ts） ----------

  previewHighlight(structureId: string, indices: number[]) {
    this.annotationController.previewHighlight(structureId, indices)
  }

  clearPreviewHighlight() {
    this.annotationController.clearPreviewHighlight()
  }

  private updateHighlight(view: StructureView, data: StructureData, indices: number[]) {
    this.annotationController.updateHighlight(view, data, indices)
  }

  private updateLabels(labels: AtomLabel[]) {
    this.annotationController.updateLabels(labels)
  }

  private updateMeasurements(measurements: Measurement[]) {
    this.annotationController.updateMeasurements(measurements)
  }

  private updatePickMarkers(picks: { structureId: string; atoms: number[] } | null) {
    this.annotationController.updatePickMarkers(picks)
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
    this.perfController.onSettingsChanged(prev, settings)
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
    if (!settings.rock) this.cameraController.resetRock()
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
    const up = this.cameraController.isFlying ? this.camera.up : this.activeCamera.up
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
    // 飞行中（书签过渡/巡航路径）：动画完全接管轨迹——限位全程放开
    if (this.cameraController.isFlying) {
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
    if (this.orbitExempt && inRange && !this.cameraController.isAnimating && performance.now() - this.orbitExemptT > 900) {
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
    if (this.cameraController.isFlying) return       // 飞行动画拥有相机，不越权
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
    if (this.cameraController.isFlying) return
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
      if (mesh.userData?.isSphereImpostor || mesh.userData?.isCylinderImpostor) {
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

  /** v7.0-C / v7.2：汇总当前可见 Sphere & Cylinder Impostor 原子与键规模并上报 useImpostorStore */
  private syncImpostorRuntime() {
    let activeAtoms = 0
    let activeBonds = 0
    for (const view of this.views.values()) {
      if (!view.group.visible) continue
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        rv.build.group.traverse(o => {
          if (o.userData?.isSphereImpostor && typeof o.userData.impostorAtoms === 'number') {
            activeAtoms += o.userData.impostorAtoms
          }
          if (o.userData?.isCylinderImpostor && typeof o.userData.impostorBonds === 'number') {
            activeBonds += o.userData.impostorBonds
          }
        })
      }
    }
    useImpostorStore.getState().setRuntime(activeAtoms > 0 || activeBonds > 0, activeAtoms, activeBonds)
  }

  /** v7.0-C / v7.2：将 slab 主裁剪面同步至活跃 Sphere & Cylinder Impostor 的视图空间 uniform */
  private syncImpostorClipUniforms(cam: THREE.Camera) {
    if (!useImpostorStore.getState().active) return
    const slabOn = !!this.settings?.slab
    const viewPlane = slabOn ? this.clippingPlanes[0].clone().applyMatrix4(cam.matrixWorldInverse) : null
    for (const view of this.views.values()) {
      if (!view.group.visible) continue
      for (const rv of view.reps.values()) {
        if (!rv.build.group.visible) continue
        rv.build.group.traverse(o => {
          if (!o.userData?.isSphereImpostor && !o.userData?.isCylinderImpostor) return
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

  // ---------- 视角与相机动画（委托 engine-camera.ts） ----------

  zoomTo(structureId: string, indices?: number[], opts: { animate?: boolean; buffer?: number } = { animate: true }): void {
    this.cameraController.zoomTo(structureId, indices, opts)
  }

  fitView(refs?: FitRef[], opts: { animate?: boolean; buffer?: number } = {}) {
    this.cameraController.fitView(refs, opts)
  }

  resetView() {
    this.cameraController.resetView()
  }

  viewFrom(refs?: FitRef[]): boolean {
    return this.cameraController.viewFrom(refs)
  }

  orient(refs?: FitRef[], mode: 'pca' | 'membrane' = 'pca'): boolean {
    return this.cameraController.orient(refs, mode)
  }

  isCameraAnimating(): boolean {
    return this.cameraController.isAnimating
  }

  getCameraState(): CameraStateSnapshot {
    return this.cameraController.getCameraState()
  }

  setCameraState(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }) {
    this.cameraController.setCameraState(s)
  }

  private syncCameraPeer() {
    this.cameraController.syncCameraPeer()
  }

  turnCamera(axis: 'x' | 'y' | 'z', deg: number) {
    this.cameraController.turnCamera(axis, deg)
  }

  moveCamera(axis: 'x' | 'y' | 'z', dist: number) {
    this.cameraController.moveCamera(axis, dist)
  }

  dollyCamera(factor: number) {
    this.cameraController.dollyCamera(factor)
  }

  setAxisView(name: string): boolean {
    return this.cameraController.setAxisView(name)
  }

  animateCameraTo(s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }, dur?: number) {
    this.cameraController.animateCameraTo(s, dur)
  }

  animateCameraPath(poses: { pos: number[]; target: number[]; up?: number[]; fov?: number }[], segDurs: number[]) {
    return this.cameraController.animateCameraPath(poses, segDurs)
  }

  getCameraPathState(): CameraPathState | null {
    return this.cameraController.getCameraPathState()
  }

  private collectFitPoints(refs?: FitRef[]): number[][] {
    return this.cameraController.collectFitPoints(refs)
  }

  // ---------- 截图与 Ray 静帧导出（委托 engine-capture.ts） ----------

  capture(opts: { scale?: number; transparent?: boolean } = {}): string {
    return this.captureController.capture(opts)
  }

  /** PyMOL ray 风格高质量静帧渲染（软阴影 + SSAA 同步直降采样 + 正交比例尺），委托 EngineCaptureController */
  async rayRender(opts: { width?: number; supersample?: number; transparent?: boolean } = {}): Promise<{ url: string; w: number; h: number; ms: number }> {
    return this.captureController.rayRender(opts)
  }

  get hasStructures() {
    return this.hasContent
  }

  dispose() {
    this.disposed = true
    useImpostorStore.getState().setRuntime(false, 0)
    this.perfController.dispose()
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
    // label 清理须在 views.clear() 之前（labelGroup 挂在 view 上）
    for (const view of this.views.values()) {
      for (const rv of view.reps.values()) rv.build.dispose()
      if (view.highlight) { disposeSelectionOverlay(view.highlight); view.highlight = null }
      if (view.preview) { disposeSelectionOverlay(view.preview); view.preview = null }
      this.annotationController.disposeViewLabels(view)
    }
    this.views.clear()
    this.structureOpsController.dispose()
    this.overlayController.dispose()
    this.annotationController.dispose()
    this.clearGroupChildren(this.hbondGroup)
    this.clearGroupChildren(this.contactGroup)
    terminateRepWorker()
    this.mapController.dispose()
    this.stereoEffect?.dispose()
    this.stereoEffect = null
    this.captureController.dispose()
    this.recorderController.dispose()
    this.computeController.dispose()
    this.ensembleController.dispose()
    this.gizmoController.dispose()
    this.envTarget?.dispose()
    this.envTarget = null
    this.renderer.dispose()
    if (this.canvas.parentElement === this.container) this.container.removeChild(this.canvas)
    // r98-f1：window 钩子清理（密度体数据已在 mapController.dispose() 中释放）
    if (typeof window !== 'undefined' && (window as unknown as Record<string, unknown>).__molEngine === this) {
      delete (window as unknown as Record<string, unknown>).__molEngine
    }
  }
}

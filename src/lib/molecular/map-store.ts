// 电子密度图层 UI 状态（引擎持有几何；本 store 镜像信息供面板渲染）
import { create } from 'zustand'
import type { MapKind } from './sffourier'

export interface MapInfoMirror {
  name: string
  dims: [number, number, number]
  iso: number
  /** 差图负峰独立 σ 级别（非差图 = iso） */
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  /** 差图模式（Fo−Fc ±σ 正绿/负红双等值面） */
  difference: boolean
  color: string
  /** 差图负峰颜色 */
  negColor: string
  opacity: number
  visible: boolean
  /** Cryo-EM 双层多阈值嵌套等值面（高阈值核心 + 低阈值半透明外包络） */
  dualContour: boolean
  outerIso: number
  outerColor: string
  outerOpacity: number
  triangles: number
  truncated: boolean
  mean: number
  rms: number
  min: number
  max: number
  voxel: [number, number, number]
  /** 来源：'sf'（结构因子计算）、'file'（CCP4/MRC 上传）或 'emdb'（EMDB Cryo-EM 在线拉取） */
  source: 'sf' | 'file' | 'emdb'
  /** SF 来源的 PDB 编号（会话存档/恢复用；文件来源缺省） */
  pdbId?: string
  /** EMDB 来源编号（如 EMD-8194） */
  emdbId?: string
  /** EMDB 推荐等值面阈值（绝对密度值）或分辨率（Å） */
  emdbResolution?: number
  /** EMDB 关联拟合 PDB 编号（用于一键叠加原子模型） */
  emdbPdb?: string
  /** EMDB 条目标题 */
  emdbTitle?: string
  /** 体素下采样步长（1=全分辨率；>1 表示隔点下采样） */
  downsample?: number
  /** 下采样前的原始网格尺寸 */
  origDims?: [number, number, number]
  /** SF 来源的图类型（会话存档/恢复用） */
  kind?: MapKind
  /** 选区局部裁剪（Zone Carve）状态（无裁剪时为 null） */
  zone?: { radius: number; label: string; atomCount: number } | null
  /** ChimeraX 风格按模型/链逐顶点着色（Color Zone）状态 */
  colorZone?: { radius: number; label: string; atomCount: number; mode: 'chain' | 'model' | 'custom'; baseColor: string } | null
  /** 计算耗时（ms） */
  ms: number
}

/** 单个残基的 Map-to-Model 电子密度拟合指标 */
export interface ResidueMapFit {
  resIdx: number
  chainId: string
  resName: string
  resSeq: number
  iCode: string
  polymer: boolean
  /** 残基重原子平均 σ（落在密度图外为 NaN） */
  meanSigma: number
  /** 残基重原子最小 σ */
  minSigma: number
  /** 残基局部实空间相关系数 RSCC（-1..1；体素不足或图外为 NaN） */
  rscc: number
  /** 主链重原子（N/CA/C/O）平均 σ（无主链原子为 NaN） */
  backboneSigma: number
  /** 侧链重原子平均 σ（无侧链重原子为 NaN） */
  sidechainSigma: number
  /** 0–1 拟合优度（结合相对当前等值面的平均 σ、RSCC 与重原子正密度占比） */
  fitScore: number
  /** 参与采样的重原子数 / 落入图内重原子数 */
  heavyCount: number
  inMapCount: number
  /** 是否被判定为弱密度 / 低拟合残基 */
  isWeak: boolean
  /** 是否完全落在密度图包围盒之外 */
  outOfMap: boolean
}

/** 按链汇总的 Map-to-Model 拟合统计（供按链分布柱状图渲染） */
export interface ChainMapFitStat {
  chainId: string
  /** 与 3D 链着色对齐的十六进制颜色 */
  color: string
  totalResidues: number
  inMapResidues: number
  strongCount: number
  weakCount: number
  lowRsccCount: number
  meanSigma: number
  meanRscc: number
  meanFitScore: number
}

/** 整套结构的 Map-to-Model 电子密度拟合评估报告 */
export interface MapFitReport {
  structureId: string
  structureName: string
  mapName: string
  isoRef: number
  weakThreshold: number
  /** 当前 3D 与序列条的拟合着色指标（'sigma' | 'rscc'） */
  colorMetric: 'sigma' | 'rscc'
  /** 评估总残基数（不含水） */
  totalResidues: number
  /** 落入密度图内的残基数 */
  inMapResidues: number
  /** 落在密度图外的残基数 */
  outOfMapResidues: number
  /** 弱密度残基数（inMap 且 meanSigma < weakThreshold） */
  weakCount: number
  /** 低相关性残基数（rscc < 0.6） */
  lowRsccCount: number
  /** 强拟合残基数（meanSigma >= isoRef） */
  strongCount: number
  /** 整体重原子残基平均 σ */
  overallMeanSigma: number
  /** 整体中位 σ */
  medianSigma: number
  /** 整体残基平均 RSCC */
  overallMeanRscc: number
  /** 整体残基中位 RSCC */
  medianRscc: number
  /** 整体平均拟合优度（0–1） */
  overallFitScore: number
  /** RSCC 5 档分布直方图计数：[<0.4, 0.4–0.6, 0.6–0.75, 0.75–0.85, ≥0.85] */
  rsccHistogram: [number, number, number, number, number]
  /** 按链汇总统计（按链顺序排列） */
  chainStats: ChainMapFitStat[]
  /** 按 resIdx 索引的残基平均 σ 查表（供 SequenceBar O(1) 着色与悬浮提示） */
  residueSigma: Float32Array
  /** 按 resIdx 索引的残基 RSCC 查表（供 SequenceBar O(1) 着色与悬浮提示） */
  residueRscc: Float32Array
  /** 全量非水残基拟合列表（按 resIdx 升序） */
  residues: ResidueMapFit[]
  /** 按拟合度升序排列的弱密度/最差拟合残基列表（优先排 inMap 残基，其次 outOfMap） */
  worstResidues: ResidueMapFit[]
  ms: number
}

interface MapState {
  info: MapInfoMirror | null
  computing: boolean
  computeMsg: string
  fitReport: MapFitReport | null
  setInfo: (info: MapInfoMirror | null) => void
  setComputing: (computing: boolean, msg?: string) => void
  setFitReport: (fitReport: MapFitReport | null) => void
}

export const useMapStore = create<MapState>()(set => ({
  info: null,
  computing: false,
  computeMsg: '',
  fitReport: null,
  setInfo: info => set(s => ({
    info,
    computing: false,
    computeMsg: '',
    // 清空地图或切换为另一张地图时，自动失效旧的拟合打分报告
    fitReport: (!info || (s.fitReport && s.fitReport.mapName !== info.name)) ? null : s.fitReport,
  })),
  setComputing: (computing, msg = '') => set({ computing, computeMsg: msg }),
  setFitReport: fitReport => set({ fitReport }),
}))

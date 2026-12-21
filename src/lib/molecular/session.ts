// 会话持久化：结构源文本 + reps + 设置 + 相机 + 密度图设置 → localStorage 保存/恢复
// 密度图栅格本身不入档（数十 MB）；存 SF 来源与外观参数，恢复时自动重算（Worker）
import { dataRegistry, engineRef, useMolStore } from './store'
import { tt } from '@/i18n'
import { parseStructure } from './parser'
import { defaultSettings, type RepConfig, type Settings, type RigidTransform } from './types'
import { textRegistry } from './text-registry'
import { applyRigidTransform } from './superpose'
import { useMapStore } from './map-store'
import { fetchAndComputeMap, removeMap } from './map-load'
import { useViewsStore, type ViewBookmark } from './views-store'
import { useSceneStore, type MolScene } from './scene-store'
import { whenEngineReady } from './engine-ready'
import { stopMovie, useMovieStore } from './movie'
import { useEnsembleStore } from './ensemble-store'
import { useRecordStore } from './record-store'

const KEY = 'molvision-session-v1'
/** 文本总预算（localStorage 通常 5MB） */
const TEXT_BUDGET = 3.2 * 1024 * 1024

export interface SessionStructure {
  name: string
  format: 'pdb' | 'cif'
  text: string
  reps: RepConfig[]
  colorOverrides: Record<number, string>
  /** r99-f1 E：无选择域整体改色前的 reps 原始配色备份（按 repId 键；旧档缺省 = 从未改色）。
 *  随档透传使 resetColors('structure') 在恢复/导入后仍能回到原始 scheme */
  colorBackup?: Record<string, { colorScheme: RepConfig['colorScheme']; uniformColor?: string }>
  visible: boolean
  /** 叠合累计刚体变换（恢复时重放） */
  transform?: RigidTransform
  /** 晶体对称伴侣（恢复时重放生成） */
  symmetry?: { radius: number; count: number }
  /** 链组级隔离（isolate / chains hide）：被隐藏的链组索引（恢复时重放） */
  hiddenChains?: number[]
}

export interface SessionData {
  version: 1
  savedAt: number
  activeIndex: number
  structures: SessionStructure[]
  settings: Settings
  camera: { pos: [number, number, number]; target: [number, number, number]; up?: [number, number, number]; fov?: number } | null
  namedSelections: { name: string; structureIndex: number; expr: string | null; indices: number[] | null; count: number }[]
  /** SF 计算的密度图设置（恢复时自动重拉结构因子 + Worker 重算；文件来源不入档） */
  map?: SessionMap
  /** 视角书签（随会话存档携带——r73：书签属于会话上下文，恢复时一并还原） */
  views?: ViewBookmark[]
  /** 场景快照（同上：随会话存档携带/恢复） */
  scenes?: MolScene[]
}

// ---------- 会话边界（r73：书签/场景 = 会话上下文，修复「新会话泄漏旧视角」） ----------

/** 本页面生命周期内是否已跨越过会话边界（恢复/导入/合并/新建）。
 *  跨越过后，后续结构加载不再触发「开新会话清孤儿」判定。 */
let sessionBoundaryHandled = false

/** 标记会话边界已处理（restoreSession / importSessionFile / mergeSessionFile / newSession 调用） */
function markSessionBoundary() {
  sessionBoundaryHandled = true
}

/** 欢迎页跳过「继续上次会话」直接加载新结构 = 开新会话：
 *  清除遗留的视角书签/场景快照（孤儿数据——其宿主会话存档即将被 autosave 覆盖，
 *  保留只会泄漏到新会话，用户无从辨别来源）。
 *  仅在本生命周期首次结构加载且未跨越过任何会话边界时判定一次。
 *  由 loader.loadStructureText 接线（所有结构加载入口的汇点）。 */
export function beginFreshSessionIfSkipped(): void {
  if (sessionBoundaryHandled) return
  const s = useMolStore.getState()
  if (s.everHadStructures) {
    // 已有结构（本 run 更早的加载/恢复已过）——不是「跳过恢复」窗口
    sessionBoundaryHandled = true
    return
  }
  sessionBoundaryHandled = true
  const vs = useViewsStore.getState()
  const sc = useSceneStore.getState()
  if (!vs.hydrated) vs.hydrate()
  if (!sc.hydrated) sc.hydrate()
  const nViews = useViewsStore.getState().bookmarks.length
  const nScenes = useSceneStore.getState().scenes.length
  if (!nViews && !nScenes) return
  useViewsStore.getState().clearBookmarks()
  useSceneStore.getState().clearScenes()
  useMolStore.getState().appendLog('out', tt({
    zh: `已开始新会话：清除上个会话遗留的 ${nViews} 个视角书签${nScenes ? ` · ${nScenes} 个场景快照` : ''}（未恢复旧会话）`,
    en: `New session started: cleared ${nViews} view bookmark${nViews === 1 ? '' : 's'}${nScenes ? ` · ${nScenes} scene snapshot${nScenes === 1 ? '' : 's'}` : ''} left from the previous session (old session not restored)`,
  }))
}

export interface SessionMap {
  pdbId: string
  kind: '2fofc' | 'fofc'
  iso: number
  isoNeg: number
  mode: 'surface' | 'mesh' | 'both'
  color: string
  negColor: string
  opacity: number
  visible: boolean
}

export function saveSession(): boolean {
  const s = useMolStore.getState()
  if (!s.structures.length) {
    // 仅在本次生命周期确实加载过结构后才清除存档（用户主动清空）；
    // 若从未加载过（如恢复失败），保留存档避免被空自动保存永久抹掉
    if (s.everHadStructures) {
      try { localStorage.removeItem(KEY) } catch { /* ignore */ }
    }
    return false
  }
  // 序列化结构（预算内），并建立原结构 id → 入档下标映射（防大结构被跳过后 activeIndex / namedSelections 索引错位）
  const structs: SessionStructure[] = []
  const savedIds: string[] = []
  const idToSavedIndex = new Map<string, number>()
  let budget = TEXT_BUDGET
  let skipped = 0
  for (const st of s.structures) {
    const text = textRegistry.get(st.id) ?? ''
    if (!text || text.length > budget) {
      if (text) skipped++
      continue
    }
    budget -= text.length
    idToSavedIndex.set(st.id, structs.length)
    savedIds.push(st.id)
    structs.push({
      name: st.name,
      format: st.format,
      text,
      reps: st.reps,
      colorOverrides: st.colorOverrides,
      // r99-f1 E：配色备份随档（体积可忽略：每 rep 一条 {colorScheme, uniformColor}）
      colorBackup: st.colorBackup,
      visible: st.visible,
      transform: st.transform,
      symmetry: st.symmetry,
      hiddenChains: st.hiddenChains?.length ? st.hiddenChains : undefined,
    })
  }
  // 防脱节保护：内存有结构但全部拿不到源文本（HMR 模块替换后 textRegistry 重建、
  // 或 registry 意外丢失）时，拒绝写入空会话覆盖旧档——保留旧存档等下次有效保存
  if (structs.length === 0 && s.structures.length > 0) {
    console.warn('[session] structures have no registered source text (HMR/registry desync) — skip saving to preserve existing archive')
    return false
  }
  const eng = engineRef.current
  const cam = eng
    ? {
        pos: eng.camera.position.toArray() as [number, number, number],
        target: eng.controls.target.toArray() as [number, number, number],
        // r54：up/fov 入档——旧档无此二字段时恢复保持默认（向后兼容）；
        // 否则滚动过的视角/变焦存档丢失，恢复后构图漂移
        up: eng.camera.up.toArray().map(v => +v.toFixed(4)) as [number, number, number],
        fov: +eng.camera.fov.toFixed(2),
      }
    : null
  const activeIndex = s.activeId !== null ? (idToSavedIndex.get(s.activeId) ?? 0) : -1
  // 密度图设置（仅 SF 来源；栅格重载后自动重算）
  const mapInfo = useMapStore.getState().info
  const map = (mapInfo && mapInfo.source === 'sf' && mapInfo.pdbId && mapInfo.kind)
    ? {
      pdbId: mapInfo.pdbId,
      kind: mapInfo.kind,
      iso: mapInfo.iso,
      isoNeg: mapInfo.isoNeg,
      mode: mapInfo.mode,
      color: mapInfo.color,
      negColor: mapInfo.negColor,
      opacity: mapInfo.opacity,
      visible: mapInfo.visible,
    }
    : undefined
  // 视角书签 + 场景快照随存档入档（r73：会话上下文；未 hydrate 时先读 localStorage
  // ——ViewBar/SceneBar 挂载前触发的 autosave 也不丢书签）
  const vs = useViewsStore.getState()
  if (!vs.hydrated) vs.hydrate()
  const sc = useSceneStore.getState()
  if (!sc.hydrated) sc.hydrate()
  const views = useViewsStore.getState().bookmarks
  const scenes = useSceneStore.getState().scenes
  const buildData = (keptStructs: SessionStructure[], keptIds: string[]): SessionData => {
    const idxMap = new Map<string, number>()
    keptIds.forEach((id, i) => idxMap.set(id, i))
    return {
      version: 1,
      savedAt: Date.now(),
      activeIndex: s.activeId !== null ? (idxMap.get(s.activeId) ?? 0) : -1,
      structures: keptStructs,
      ...(views.length ? { views } : {}),
      ...(scenes.length ? { scenes } : {}),
      // 氢键网络为按需分析叠加层：不随会话自动恢复（否则每次加载结构都会冒出
      // 青绿虚线网络且用户难以察觉来源——曾连续两轮用户反馈；按 B 可随时重开）。
      // 参数（距离/含水/仅选择集）仍持久化，只剥离总开关。
      settings: { ...s.settings, showHBonds: false },
      camera: cam,
      map,
      namedSelections: s.namedSelections.map(ns => ({
        name: ns.name,
        structureIndex: idxMap.get(ns.structureId) ?? -1,
        expr: ns.expr,
        indices: ns.indices,
        count: ns.count,
      })).filter(ns => ns.structureIndex >= 0),
    }
  }
  const data = buildData(structs, savedIds)
  void activeIndex
  try {
    localStorage.setItem(KEY, JSON.stringify(data))
    if (skipped > 0) {
      console.warn(`[MolVision] ${skipped} 个结构过大，未包含在会话存档中`)
    }
    return true
  } catch {
    // 超出 localStorage 容量：先剥离体积较大的场景/书签缩略图，再按体积逐个舍弃最大结构；
    // 绝不写入 text:'' 的不可恢复死档覆盖旧有效存档
    const shrinkStructs = [...structs]
    const shrinkIds = [...savedIds]
    while (shrinkStructs.length > 0) {
      try {
        const candidate = buildData(shrinkStructs, shrinkIds)
        delete candidate.scenes
        localStorage.setItem(KEY, JSON.stringify(candidate))
        return true
      } catch {
        // 丢弃当前源文本最大的结构再试
        let maxI = 0
        for (let i = 1; i < shrinkStructs.length; i++) {
          if (shrinkStructs[i].text.length > shrinkStructs[maxI].text.length) maxI = i
        }
        shrinkStructs.splice(maxI, 1)
        shrinkIds.splice(maxI, 1)
      }
    }
    console.warn('[MolVision] 会话超出 localStorage 容量，保留原有存档未覆盖')
    return false
  }
}

export function hasSession(): boolean {
  try {
    return !!localStorage.getItem(KEY)
  } catch {
    return false
  }
}

/** 恢复会话（localStorage 存档）；返回恢复的结构数量 */
/** 捕获当前 3D 场景的内存快照（不写 localStorage，用于 Agent 单轮操作前自动 Checkpoint / 一键撤销）。
 *  空场景也返回快照（structures: []）——首轮从欢迎页加载结构的场景需要「撤销回空白」；
 *  但结构存在却缺少源文本时返回 null（无法忠实还原，撤销会丢结构，宁可不给撤销入口）。 */
export function captureSessionData(): SessionData | null {
  const s = useMolStore.getState()
  const structs: SessionStructure[] = []
  const idxMap = new Map<string, number>()
  for (const st of s.structures) {
    const text = textRegistry.get(st.id) ?? ''
    if (!text) continue
    idxMap.set(st.id, structs.length)
    structs.push({
      name: st.name,
      format: st.format,
      text,
      reps: st.reps.map(r => ({ ...r })),
      colorOverrides: { ...st.colorOverrides },
      colorBackup: st.colorBackup
        ? Object.fromEntries(Object.entries(st.colorBackup).map(([k, v]) => [k, { ...v }]))
        : undefined,
      visible: st.visible,
      transform: st.transform
        ? {
          quat: [...st.transform.quat] as [number, number, number, number],
          translation: [...st.transform.translation] as [number, number, number],
        }
        : undefined,
      symmetry: st.symmetry ? { ...st.symmetry } : undefined,
      hiddenChains: st.hiddenChains?.length ? [...st.hiddenChains] : undefined,
    })
  }
  // 有结构却一个都没抓到源文本 → 无法忠实还原 → 放弃快照（撤销会丢结构）
  if (s.structures.length && !structs.length) return null
  const eng = engineRef.current
  const cam = eng
    ? {
      pos: eng.camera.position.toArray() as [number, number, number],
      target: eng.controls.target.toArray() as [number, number, number],
      up: eng.camera.up.toArray().map(v => +v.toFixed(4)) as [number, number, number],
      fov: +eng.camera.fov.toFixed(2),
    }
    : null
  const mapInfo = useMapStore.getState().info
  const map = (mapInfo && mapInfo.source === 'sf' && mapInfo.pdbId && mapInfo.kind)
    ? {
      pdbId: mapInfo.pdbId,
      kind: mapInfo.kind,
      iso: mapInfo.iso,
      isoNeg: mapInfo.isoNeg,
      mode: mapInfo.mode,
      color: mapInfo.color,
      negColor: mapInfo.negColor,
      opacity: mapInfo.opacity,
      visible: mapInfo.visible,
    }
    : undefined
  const views = useViewsStore.getState().bookmarks
  const scenes = useSceneStore.getState().scenes
  return {
    version: 1,
    savedAt: Date.now(),
    activeIndex: s.activeId !== null ? (idxMap.get(s.activeId) ?? 0) : -1,
    structures: structs,
    ...(views.length ? { views: views.map(v => ({ ...v })) } : {}),
    ...(scenes.length ? { scenes: scenes.map(sc => ({ ...sc })) } : {}),
    settings: { ...s.settings },
    camera: cam,
    map,
    namedSelections: s.namedSelections
      .map(ns => ({
        name: ns.name,
        structureIndex: idxMap.get(ns.structureId) ?? -1,
        expr: ns.expr,
        indices: ns.indices ? [...ns.indices] : null,
        count: ns.count,
      }))
      .filter(ns => ns.structureIndex >= 0),
  }
}

export function restoreSession(): number {
  let data: SessionData | null = null
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) data = JSON.parse(raw) as SessionData
  } catch { /* ignore */ }
  if (!data || data.version !== 1) return 0
  return restoreSessionData(data)
}

/** 从快照数据恢复会话（r85：localStorage 存档与分享链接共用的恢复核心）。
 *  替换语义——结构/设置/相机/命名选择/书签/场景全部按快照重建；
 *  调用方负责在恢复前清理现有场景（导入/分享路径）或依赖欢迎页空场（存档路径）。 */
export function restoreSessionData(data: SessionData): number {
  if (!data || data.version !== 1 || !Array.isArray(data.structures)) return 0
  markSessionBoundary()
  let restored = 0
  const indexToId = new Map<number, string>()
  data.structures.forEach((ss, idx) => {
    if (!ss.text) return
    try {
      const parsed = parseStructure(ss.text, ss.name, ss.format)
      if (parsed.atoms.count === 0) return
      // 重放叠合变换（在 addStructure 前应用，使摘要/包围盒反映变换后坐标）
      if (ss.transform) {
        applyRigidTransform(parsed, ss.transform.quat, ss.transform.translation)
        useMolStore.getState().appendLog('out', tt({ zh: `已重放叠合变换：${ss.name}`, en: `Replayed superposition transform: ${ss.name}` }))
      }
      const store = useMolStore.getState()
      const id = store.addStructure(parsed, ss.name, 0)
      indexToId.set(idx, id)
      // 登记源文本：恢复后的自动保存 / 会话导出才能包含结构数据
      textRegistry.set(id, ss.text)
      // 覆盖 reps / overrides / visible / transform（r99-f1：colorBackup 随档透传；rev+1 保持原语义不动）
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === id
          ? { ...x, reps: ss.reps, colorOverrides: ss.colorOverrides, colorBackup: ss.colorBackup, visible: ss.visible, transform: ss.transform, hiddenChains: ss.hiddenChains?.length ? ss.hiddenChains : undefined, rev: x.rev + 1 }
          : x),
      }))
      // 重放对称伴侣（引擎视图就绪后由 sync 构建；此处仅写入设置）
      const symR = ss.symmetry?.radius ?? 0
      if (symR > 0) {
        whenEngineReady(() => { engineRef.current?.updateSymmetry(id, symR) })
      }
      restored++
    } catch { /* 单结构失败不阻断 */ }
  })
  // 空快照（Agent 撤销到空白场景）：没有结构可重建，但设置/相机仍要回滚
  const emptySnapshot = data.structures.length === 0
  if (restored === 0 && !emptySnapshot) return 0
  // 恢复设置（对旧存档中泄漏的 showHBonds=true 强制关闭——分析叠加层不随会话恢复；
  // 同时把中毒存档的全局氢键语义归位为「仅选择集」，避免重开后又是一屏虚线）
  const archivedHBondsOn = !!data.settings?.showHBonds
  useMolStore.setState(s => ({
    settings: {
      ...defaultSettings(),
      ...data.settings,
      showHBonds: false,
      ...(archivedHBondsOn ? { hbondSelOnly: true } : {}),
      // r92：存档恢复一律解除俯仰限位。旧档（r91 之前）的 orbitClamp:true 是当时的
      // 默认值而非用户选择——直接沿用会让「转到一定程度就转不动」随每次恢复复活
      // （r92 用户二次反馈「必须修复」；E2E 实证：带 true 的旧档恢复后引擎限位
      // [12°,168°] 重新武装）。需要限位的用户可在场景面板随时重新开启（当次会话生效）。
      orbitClamp: false,
    },
  }))
  // 恢复活动结构
  const activeId = indexToId.get(Math.max(0, data.activeIndex))
  if (activeId) useMolStore.setState({ activeId })
  // 恢复命名选择
  const named = (data.namedSelections ?? [])
    .map(ns => {
      const sid = indexToId.get(ns.structureIndex)
      return sid ? { name: ns.name, structureId: sid, expr: ns.expr, indices: ns.indices, count: ns.count } : null
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
  if (named.length) useMolStore.setState({ namedSelections: named })
  // 恢复相机（引擎挂载并 sync 完成后覆盖 fitView——欢迎页首发时引擎晚于结构就位）
  // r54：up/fov 一并恢复（走 setCameraState——极点位姿豁免/俯仰限位/正交同步统一处理）
  if (data.camera) {
    const { pos, target, up, fov } = data.camera
    whenEngineReady(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const eng = engineRef.current
          if (!eng) return
          eng.setCameraState({ pos, target, ...(up ? { up } : {}), ...(typeof fov === 'number' && fov > 5 && fov < 120 ? { fov } : {}) })
          useMolStore.getState().bumpVisual()
        })
      })
    })
  }
  // 恢复密度图：栅格不入档，按保存的 SF 来源与外观自动重算（Worker 后台，不阻塞）
  if (data.map) {
    const m = data.map
    const host = useMolStore.getState().structures.find(x => x.meta.pdbId === m.pdbId)
      ?? (useMolStore.getState().structures.length === 1 ? useMolStore.getState().structures[0] : undefined)
    useMolStore.getState().appendLog('out', tt({
      zh: `正在恢复电子密度图（${m.pdbId} ${m.kind === 'fofc' ? 'Fo−Fc' : '2Fo−Fc'}）——结构因子重拉 + Worker 重算，稍候…`,
      en: `Restoring electron density map (${m.pdbId} ${m.kind === 'fofc' ? 'Fo−Fc' : '2Fo−Fc'}) — re-fetching structure factors + Worker recompute, please wait…`,
    }))
    void fetchAndComputeMap(m.pdbId, m.kind, {
      iso: m.iso, isoNeg: m.isoNeg, mode: m.mode,
      color: m.color, negColor: m.negColor, opacity: m.opacity, visible: m.visible,
    }, host?.id)
  }
  if (restored > 0) {
    useMolStore.getState().appendLog('out', tt({ zh: `已恢复上次会话：${restored} 个结构`, en: `Last session restored: ${restored} ${restored === 1 ? 'structure' : 'structures'}` }))
  }
  // 视角书签 + 场景快照随会话恢复（r73：替换语义——存档是保存时刻的权威快照；
  // 旧存档无此二字段时不劦本地键，向后兼容）
  if (Array.isArray(data.views) || Array.isArray(data.scenes)) {
    const nv = Array.isArray(data.views) ? useViewsStore.getState().importBookmarks(data.views) : -1
    const nsx = Array.isArray(data.scenes) ? useSceneStore.getState().importScenes(data.scenes) : -1
    if (nv > 0 || nsx > 0) {
      const parts: string[] = []
      if (nv > 0) parts.push(tt({ zh: `${nv} 个视角书签`, en: `${nv} view bookmark${nv === 1 ? '' : 's'}` }))
      if (nsx > 0) parts.push(tt({ zh: `${nsx} 个场景快照`, en: `${nsx} scene snapshot${nsx === 1 ? '' : 's'}` }))
      useMolStore.getState().appendLog('out', tt({ zh: `已随会话恢复：${parts.join(' · ')}`, en: `Restored with the session: ${parts.join(' · ')}` }))
    }
  }
  // 旧存档带着氢键网络总开关恢复时：已强制关闭（分析叠加层不随会话自动恢复），
  // 给出明确交代与重开路径——彻底断绝「一加载就冒绿线且来源不明」
  if (archivedHBondsOn) {
    useMolStore.getState().appendLog('out', tt({
      zh: '已自动关闭存档中的氢键网络显示（分析叠加不随会话恢复，且已归位为「仅选择集」模式）。按 B 键可随时重新开启。',
      en: 'H-bond network display saved in the archive was turned off automatically (analysis overlays are not restored with a session, and the mode was reset to "selection only"). Press B to re-enable at any time.',
    }))
  }
  return restored
}

export function clearSession() {
  try { localStorage.removeItem(KEY) } catch { /* ignore */ }
}

/**
 * 场景替换式恢复（Agent「撤销本轮修改」专用）。
 *  restoreSessionData 本身是「按快照新建结构」的追加语义（其调用方负责先清空场景，
 *  见 share-link / importSessionFile 路径）——直接拿来撤销会把当前结构变成重复副本。
 *  这里先清空全部结构再恢复，得到与快照一致的替换结果；空快照则回到空白场景
 *  （结构清空 + 设置/相机回滚）。返回恢复的结构数量。
 */
export function restoreSceneSnapshot(data: SessionData): number {
  if (!data || data.version !== 1 || !Array.isArray(data.structures)) return 0
  const store = useMolStore.getState()
  for (const st of [...store.structures]) store.removeStructure(st.id)
  return restoreSessionData(data)
}

/**
 * 新建会话：清空当前场景与全部关联状态（结构/表示法/选择/测量/标签/命名选择/
 * 视角书签/movie 时间轴/ensemble 播放/密度图/录制），并清除本地存档。
 * 确认交互由 UI 层负责（有结构时弹确认）。返回被关闭的结构数。
 */
export function newSession(): number {
  markSessionBoundary()
  const s = useMolStore.getState()
  const closed = s.structures.length
  // 1) 停止播放与编排
  stopMovie()
  const ms = useMovieStore.getState()
  ms.clearTimeline()
  ms.setTimelineOpen(false)
  const ens = useEnsembleStore.getState()
  ens.setPlaying(false)
  ens.setTarget(null, 0)
  // 2) 正在录制则先落盘（尊重用户数据，不静默丢弃）
  const eng = engineRef.current
  if (eng?.isRecording) {
    void eng.stopRecording().then(blob => {
      useRecordStore.getState().setRecording(false)
      if (!blob) return
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `molvision-newsession-${Date.now()}.webm`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      useMolStore.getState().appendLog('out', tt({ zh: '新建会话前已保存未完成的录制（WebM 自动下载）', en: 'Saved the in-progress recording before starting a new session (WebM auto-download)' }))
    })
  }
  // 3) 密度图
  removeMap()
  // 4) 结构与按结构关联的状态（removeStructure 连带清理标签/测量/命名选择/选择）
  for (const st of [...useMolStore.getState().structures]) {
    useMolStore.getState().removeStructure(st.id)
  }
  // 5) 残余全局状态兜底 + 复位测量模式
  useMolStore.setState({
    measurements: [], measurePicks: null, labels: [], namedSelections: [],
    selection: { structureId: null, indices: [], rev: useMolStore.getState().selection.rev + 1 },
    measureMode: 'off',
    everHadStructures: false,
  })
  // 6) 视角书签 + 场景快照 + 时间轴持久化键（r73：补清 scenes——旧实现漏清）
  useViewsStore.getState().clearBookmarks()
  useSceneStore.getState().clearScenes()
  try { localStorage.removeItem('molvision-movie-v1') } catch { /* ignore */ }
  // 7) 本地会话存档
  clearSession()
  // 8) 相机复位（空场景）
  requestAnimationFrame(() => {
    engineRef.current?.resetView()
    useMolStore.getState().bumpVisual()
  })
  useMolStore.getState().appendLog('out', closed > 0
    ? tt({ zh: `已新建会话（关闭 ${closed} 个结构 · 书签/场景/时间轴/密度图已清空）`, en: `New session started (closed ${closed} ${closed === 1 ? 'structure' : 'structures'} · bookmarks/scenes/timeline/map cleared)` })
    : tt({ zh: '已新建会话（清空书签/场景/时间轴/密度图）', en: 'New session started (bookmarks/scenes/timeline/map cleared)' }))
  return closed
}

// ---------- 会话文件导出 / 导入（.molvision） ----------

const SESSION_FILE_FORMAT = 'molvision-session'

function timestampName(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `molvision-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.molvision`
}

/** 导出当前会话为 .molvision 文件（含结构源文本/表示法/设置/相机/命名选择/视角书签） */
export function exportSessionFile(): boolean {
  saveSession()
  let raw: string | null = null
  try { raw = localStorage.getItem(KEY) } catch { /* ignore */ }
  if (!raw) return false
  let data: SessionData
  try { data = JSON.parse(raw) as SessionData } catch { return false }
  if (!data.structures?.length) return false
  // 视角书签 + 场景快照随文件携带（首次访问时确保已从 localStorage 装载）
  const vs = useViewsStore.getState()
  if (!vs.hydrated) vs.hydrate()
  const vss = useSceneStore.getState()
  if (!vss.hydrated) vss.hydrate()
  const views = useViewsStore.getState().bookmarks
  const scenes = useSceneStore.getState().scenes
  const withFormat = {
    format: SESSION_FILE_FORMAT,
    ...data,
    ...(views.length ? { views } : {}),
    ...(scenes.length ? { scenes } : {}),
  }
  const blob = new Blob([JSON.stringify(withFormat)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = timestampName()
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  return true
}

/** 从 .molvision 文件恢复会话：替换当前场景。返回恢复的结构数（-1 = 文件无效） */
export async function importSessionFile(file: File): Promise<number> {
  const text = await file.text()
  let data: (SessionData & { format?: string }) | null = null
  try { data = JSON.parse(text) as SessionData & { format?: string } } catch {
    throw new Error(tt({ zh: '文件不是有效的 JSON', en: 'File is not valid JSON' }))
  }
  if (!data || data.format !== SESSION_FILE_FORMAT || data.version !== 1 || !Array.isArray(data.structures)) {
    throw new Error(tt({ zh: '不是有效的 MolVision 会话文件（.molvision）', en: 'Not a valid MolVision session file (.molvision)' }))
  }
  if (!data.structures.some(s => s.text)) {
    throw new Error(tt({ zh: '会话文件中没有包含结构数据（可能导出时被裁剪）', en: 'The session file contains no structure data (possibly trimmed during export)' }))
  }
  // 替换模式：清空现有结构后恢复（restoreSession 内部：mark 会话边界 +
  // 从刚写入的 KEY 恢复结构/设置/相机/命名选择/书签/场景——r73 起书签与场景
  // 由 restoreSession 统一恢复，此处不再重复导入）
  const store = useMolStore.getState()
  for (const st of [...store.structures]) store.removeStructure(st.id)
  try { localStorage.setItem(KEY, JSON.stringify({ ...data, format: undefined, savedAt: Date.now() })) } catch { /* ignore */ }
  const restored = restoreSession()
  return restored
}

/**
 * 合并导入 .molvision 文件：不清空当前场景，把文件中的结构追加进来。
 * · 名称冲突自动加序号后缀（如 4HHB-2）；保留文件中的叠合位姿与对称设置
 * · 命名选择随结构合并（重名跳过）；视角书签与场景快照追加（重名跳过）
 * · 当前设置/相机/密度图保持不变（合并只动结构与书签）
 * 返回新增结构数（-1 = 文件无效）。
 */
export async function mergeSessionFile(file: File): Promise<number> {
  markSessionBoundary()
  const text = await file.text()
  let data: (SessionData & { format?: string }) | null = null
  try { data = JSON.parse(text) as SessionData & { format?: string } } catch {
    throw new Error(tt({ zh: '文件不是有效的 JSON', en: 'File is not valid JSON' }))
  }
  if (!data || data.format !== SESSION_FILE_FORMAT || data.version !== 1 || !Array.isArray(data.structures)) {
    throw new Error(tt({ zh: '不是有效的 MolVision 会话文件（.molvision）', en: 'Not a valid MolVision session file (.molvision)' }))
  }
  if (!data.structures.some(s => s.text)) {
    throw new Error(tt({ zh: '会话文件中没有包含结构数据（可能导出时被裁剪）', en: 'The session file contains no structure data (possibly trimmed during export)' }))
  }

  const store = useMolStore.getState()
  // 名称去重：同名结构自动加序号后缀
  const taken = new Set(store.structures.map(x => x.name))
  const uniqueName = (want: string) => {
    if (!taken.has(want)) { taken.add(want); return want }
    for (let k = 2; k < 100; k++) {
      const cand = `${want}-${k}`
      if (!taken.has(cand)) { taken.add(cand); return cand }
    }
    const fallback = `${want}-${Date.now() % 10000}`
    taken.add(fallback)
    return fallback
  }
  // 命名选择重名检测（全局名称空间）
  const takenSelNames = new Set(store.namedSelections.map(ns => ns.name))

  let added = 0
  for (const ss of data.structures) {
    if (!ss.text) continue
    try {
      const parsed = parseStructure(ss.text, ss.name, ss.format)
      if (parsed.atoms.count === 0) continue
      const finalName = uniqueName(ss.name)
      // 保留文件中的叠合位姿（合并语义：按原样放到当前场景）
      if (ss.transform) applyRigidTransform(parsed, ss.transform.quat, ss.transform.translation)
      const st = useMolStore.getState()
      const id = st.addStructure(parsed, finalName, 0)
      textRegistry.set(id, ss.text)
      useMolStore.setState(s => ({
        structures: s.structures.map(x => x.id === id
          ? { ...x, reps: ss.reps, colorOverrides: ss.colorOverrides, colorBackup: ss.colorBackup, visible: ss.visible, transform: ss.transform, hiddenChains: ss.hiddenChains?.length ? ss.hiddenChains : undefined, rev: x.rev + 1 }
          : x),
      }))
      if (ss.symmetry?.radius && ss.symmetry.radius > 0) {
        engineRef.current?.updateSymmetry(id, ss.symmetry.radius)
      }
      added++
    } catch { /* 单结构失败不阻断合并 */ }
  }

  // 命名选择合并（重名跳过；structureIndex 按当前结构顺序重新映射）
  if (Array.isArray(data.namedSelections)) {
    // 恢复后的结构位于数组尾部：导出时 structureIndex 指向文件内结构序——
    // 合并时新增结构依次排在原有结构之后，映射 = 原有数 + 文件内序号（仅当全部成功添加）
    const base = useMolStore.getState().structures.length - added
    const existing = useMolStore.getState().namedSelections
    const merged = [...existing]
    for (const ns of data.namedSelections) {
      if (!ns?.name || takenSelNames.has(ns.name)) continue
      if (base < 0) break
      const sid = useMolStore.getState().structures[base + ns.structureIndex]?.id
      if (!sid) continue
      takenSelNames.add(ns.name)
      merged.push({ name: ns.name, structureId: sid, expr: ns.expr, indices: ns.indices, count: ns.count })
    }
    if (merged.length > existing.length) useMolStore.setState({ namedSelections: merged })
  }

  // 视角书签合并（追加，重名跳过）
  if (Array.isArray(data.views)) {
    const n = useViewsStore.getState().mergeBookmarks(data.views)
    if (n > 0) useMolStore.getState().appendLog('out', tt({ zh: `已合并 ${n} 个视角书签（重名跳过）`, en: `Merged ${n} view bookmarks (duplicates skipped)` }))
  }

  // 场景快照合并（追加，重名跳过——r73：随书签一同合并）
  if (Array.isArray(data.scenes)) {
    const n = useSceneStore.getState().mergeScenes(data.scenes)
    if (n > 0) useMolStore.getState().appendLog('out', tt({ zh: `已合并 ${n} 个场景快照（重名跳过）`, en: `Merged ${n} scene snapshots (duplicates skipped)` }))
  }

  // 合并后快照到本地存档（含原有 + 新增结构）
  saveSession()
  useMolStore.getState().appendLog('out', added > 0
    ? tt({ zh: `已合并会话（来自 ${file.name}）：新增 ${added} 个结构（名称冲突已自动编号）`, en: `Session merged (from ${file.name}): ${added} ${added === 1 ? 'structure' : 'structures'} added (name conflicts auto-numbered)` })
    : tt({ zh: `会话合并完成，但文件中没有可恢复的结构（${file.name}）`, en: `Session merge finished, but the file has no recoverable structures (${file.name})` }))
  return added
}

/** 供命令行/调试 */
export function sessionInfo(): string {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return tt({ zh: '无会话存档', en: 'No session archive' })
    const d = JSON.parse(raw) as SessionData
    const age = Math.round((Date.now() - d.savedAt) / 1000)
    return tt({
      zh: `存档时间 ${age < 60 ? age + ' 秒前' : Math.round(age / 60) + ' 分钟前'}，${d.structures.length} 个结构${d.camera ? '，含相机' : ''}`,
      en: `Saved ${age < 60 ? age + ' s' : Math.round(age / 60) + ' min'} ago, ${d.structures.length} ${d.structures.length === 1 ? 'structure' : 'structures'}${d.camera ? ', with camera' : ''}`,
    })
  } catch {
    return tt({ zh: '会话存档损坏', en: 'Session archive corrupted' })
  }
}

/** 欢迎页会话摘要：结构数 / 名称（前 3 个）/ 存档时间；无存档或损坏返回 null（SSR 安全） */
export function sessionSnapshot(): { count: number; names: string[]; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const d = JSON.parse(raw) as SessionData
    if (!Array.isArray(d.structures) || d.structures.length === 0) return null
    if (!Number.isFinite(d.savedAt)) return null
    return {
      count: d.structures.length,
      names: d.structures.slice(0, 3).map(s => s.name).filter(Boolean),
      savedAt: d.savedAt,
    }
  } catch {
    return null
  }
}

// 动力学、对称性与录制命令域：symmetry / record / morph / movie / ensemble
import { useMolStore, engineRef, dataRegistry } from '../store'
import { useEnsembleStore } from '../ensemble-store'
import { useRecordStore } from '../record-store'
import { MAX_BOOKMARKS, useViewsStore } from '../views-store'
import { buildMorph, buildMultiMorph } from '../morph'
import { playMovie, stopMovie, useMovieStore } from '../movie'
import { structureToPdbText } from '../pdbwriter'
import { textRegistry } from '../text-registry'
import type { StructureData } from '../parser'
import { tt, loc } from '@/i18n'
import { clampNum, type CommandContext } from './types'

const DYNAMICS_CMDS = new Set(['symmetry', 'symmates', 'record', 'rec', 'morph', 'movie', 'ensemble', 'ens'])

export function tryRunDynamicsCommand(ctx: CommandContext): boolean {
  if (!DYNAMICS_CMDS.has(ctx.cmd)) return false
  const { input, parts, cmd, ok, err } = ctx
  const run = (): void => {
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
  }
  run()
  return true
}

'use client'

// 孔道剖面卡（r72：pore 命令的读图面板，视口右侧非模态叠加）
// ─────────────────────────────────────────────────────────────────────────────
// 与 3D 孔道管面/环带「同屏共阅」：HOLE 式剖面曲线（红/绿/蓝分区着色面积 + 交互十字线）+
// 收缩点标注（虚线 + 半径读数）+ 关键统计 + 3D 样式切换 + 一键聚焦收缩点侧链 + SVG 导出。
import { useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Cylinder, Download, Eye, EyeOff, Focus, X } from 'lucide-react'
import { toast } from 'sonner'
import { usePoreStore, type PoreResult, type PoreStyle } from '@/lib/molecular/pore-store'
import { clearPore, HOLE_MAX_GREEN, HOLE_NARROW, poreZoneColor } from '@/lib/molecular/pore'
import { dataRegistry, engineRef, useMolStore } from '@/lib/molecular/store'
import { downloadSvg } from '@/lib/molecular/svg-export'
import { useI18n, tt } from '@/i18n'
import { cn } from '@/lib/utils'

/** 图表内边距与尺寸（SVG 用户单位 = px） */
const W = 288
const H = 158
const PL = 34 // y 轴标签
const PR = 10
const PT = 10
const PB = 22 // x 轴标签

function fmt(n: number, d = 1): string {
  return n.toFixed(d)
}

/** 剖面 SVG（分区着色面积带 + 收缩点标注 + 交互十字线 + 双轴刻度 + 膜区背景带） */
function ProfileChart({
  result,
  svgRef,
  onSelectT,
}: {
  result: PoreResult
  svgRef: React.RefObject<SVGSVGElement | null>
  onSelectT: (tVal: number) => void
}) {
  const { t } = useI18n()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const { samples, maxR, constriction, zone } = result
  const n = samples.length
  if (n < 2) return null
  const t0 = samples[0].t
  const t1 = samples[n - 1].t
  const x = (tv: number) => PL + ((tv - t0) / (t1 - t0 || 1)) * (W - PL - PR)
  const y = (r: number) => H - PB - (Math.max(0, Math.min(r, maxR)) / maxR) * (H - PT - PB)

  // 分区着色面积带：相邻采样点间的梯形按区间平均半径取分区色（HOLE 剖面惯例）
  const bands: { d: string; fill: string }[] = []
  for (let i = 0; i < n - 1; i++) {
    const a = samples[i]
    const b = samples[i + 1]
    const rm = (a.r + b.r) / 2
    bands.push({
      d: `M${x(a.t).toFixed(1)},${(H - PB).toFixed(1)} L${x(a.t).toFixed(1)},${y(a.r).toFixed(1)} L${x(b.t).toFixed(1)},${y(b.r).toFixed(1)} L${x(b.t).toFixed(1)},${(H - PB).toFixed(1)} Z`,
      fill: poreZoneColor(rm),
    })
  }
  const line = samples.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(s.t).toFixed(1)},${y(s.r).toFixed(1)}`).join(' ')
  const yTicks = Array.from({ length: Math.floor(maxR / 2) + 1 }, (_, k) => k * 2).filter(v => v <= maxR)
  const xTicks = Array.from({ length: 4 }, (_, k) => t0 + ((t1 - t0) * k) / 3)

  const hoverSample = hoverIdx !== null ? samples[hoverIdx] : null
  const handlePointer = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    const sx = ((e.clientX - rect.left) / rect.width) * W
    const frac = Math.max(0, Math.min(1, (sx - PL) / (W - PL - PR)))
    const targetT = t0 + frac * (t1 - t0)
    let best = 0
    let bestD = Infinity
    for (let i = 0; i < n; i++) {
      const dd = Math.abs(samples[i].t - targetT)
      if (dd < bestD) { bestD = dd; best = i }
    }
    setHoverIdx(best)
  }

  return (
    <svg
      ref={svgRef}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${W} ${H}`}
      className="w-full cursor-crosshair"
      role="img"
      aria-label="Pore radius profile"
      onPointerMove={handlePointer}
      onPointerLeave={() => setHoverIdx(null)}
      onClick={() => { if (hoverSample) onSelectT(hoverSample.t) }}
    >
      {/* 膜区背景带 */}
      {zone && (
        <g>
          <rect
            x={x(Math.max(t0, zone.center - zone.halfWidth))}
            width={Math.max(0, x(Math.min(t1, zone.center + zone.halfWidth)) - x(Math.max(t0, zone.center - zone.halfWidth)))}
            y={PT}
            height={H - PT - PB}
            fill="#e0913c"
            fillOpacity={0.1}
          />
          <line x1={x(Math.max(t0, zone.center - zone.halfWidth))} x2={x(Math.max(t0, zone.center - zone.halfWidth))} y1={PT} y2={H - PB} stroke="#e0913c" strokeOpacity={0.35} strokeWidth={0.75} strokeDasharray="2 2" />
          <line x1={x(Math.min(t1, zone.center + zone.halfWidth))} x2={x(Math.min(t1, zone.center + zone.halfWidth))} y1={PT} y2={H - PB} stroke="#e0913c" strokeOpacity={0.35} strokeWidth={0.75} strokeDasharray="2 2" />
        </g>
      )}
      {/* 网格 */}
      {yTicks.map(v => (
        <g key={`y${v}`}>
          <line x1={PL} x2={W - PR} y1={y(v)} y2={y(v)} stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
          <text x={PL - 5} y={y(v) + 3} textAnchor="end" fontSize="8" fill="currentColor" fillOpacity="0.55" className="font-mono">{v}</text>
        </g>
      ))}
      {xTicks.map((v, i) => (
        <text key={`x${i}`} x={x(v)} y={H - PB + 11} textAnchor="middle" fontSize="8" fill="currentColor" fillOpacity="0.55" className="font-mono">{fmt(v, 0)}</text>
      ))}
      {/* 分区色带 */}
      {bands.map((b, i) => (
        <path key={i} d={b.d} fill={b.fill} fillOpacity="0.55" />
      ))}
      {/* 剖面描边 */}
      <path d={line} fill="none" stroke="currentColor" strokeOpacity="0.75" strokeWidth="1.4" strokeLinejoin="round" />
      {/* 收缩点：虚线 + 圆点 + 读数 */}
      <line x1={x(constriction.t)} x2={x(constriction.t)} y1={PT} y2={H - PB} stroke="#dc2626" strokeOpacity="0.7" strokeWidth="1" strokeDasharray="3 2" />
      <circle cx={x(constriction.t)} cy={y(constriction.r)} r="3" fill="#dc2626" />
      <text
        x={x(constriction.t) + (x(constriction.t) > W - 70 ? -6 : 6)}
        y={Math.max(PT + 8, y(constriction.r) - 6)}
        textAnchor={x(constriction.t) > W - 70 ? 'end' : 'start'}
        fontSize="9" fontWeight="700" fill="#dc2626" className="font-mono"
      >
        {`${constriction.r.toFixed(2)} Å`}
      </text>
      {/* 交互十字线读数 */}
      {hoverSample && (
        <g className="pointer-events-none">
          <line x1={x(hoverSample.t)} x2={x(hoverSample.t)} y1={PT} y2={H - PB} stroke="currentColor" strokeOpacity="0.45" strokeWidth="0.9" strokeDasharray="2 2" />
          <circle cx={x(hoverSample.t)} cy={y(hoverSample.r)} r="3.2" fill={poreZoneColor(hoverSample.r)} stroke="#ffffff" strokeWidth="1" />
          <text
            x={x(hoverSample.t) + (x(hoverSample.t) > W - 82 ? -6 : 6)}
            y={PT + 9}
            textAnchor={x(hoverSample.t) > W - 82 ? 'end' : 'start'}
            fontSize="8.5" fontWeight="600" fill="currentColor" className="font-mono"
          >
            {`t=${hoverSample.t.toFixed(1)} · r=${hoverSample.r.toFixed(2)}Å`}
          </text>
        </g>
      )}
      {/* 轴题 */}
      <text x={(PL + W - PR) / 2} y={H - 2} textAnchor="middle" fontSize="8" fill="currentColor" fillOpacity="0.6">{t({ zh: '位置 / Å（点击截面聚焦 3D 侧链）', en: 'Position / Å (click slice to focus 3D)' })}</text>
      <text x={10} y={PT + 4} fontSize="8" fill="currentColor" fillOpacity="0.6" transform={`rotate(-90 10 ${PT + 4})`} textAnchor="end">r / Å</text>
    </svg>
  )
}

export function PoreProfile() {
  const { t } = useI18n()
  const result = usePoreStore(s => s.result)
  const visible = usePoreStore(s => s.visible)
  const style = usePoreStore(s => s.style)
  const setVisible = usePoreStore(s => s.setVisible)
  const setStyle = usePoreStore(s => s.setStyle)
  const [collapsed, setCollapsed] = useState(false)
  const svgRef = useRef<SVGSVGElement | null>(null)
  if (!result) return null

  const toggleRings = () => {
    const v = !visible
    setVisible(v)
    engineRef.current?.updatePore()
  }

  const changeStyle = (s: PoreStyle) => {
    setStyle(s)
    engineRef.current?.updatePore()
  }

  // 聚焦指定轴向切片（默认收缩点），并自动以元素色棍状显示该处衬壁蛋白侧链
  const focusSlice = (tVal: number) => {
    const data = dataRegistry.get(result.structureId)
    if (!data) return
    const px = result.origin[0] + result.dir[0] * tVal
    const py = result.origin[1] + result.dir[1] * tVal
    const pz = result.origin[2] + result.dir[2] * tVal
    const pos = data.atoms.positions
    const resHit = new Set<number>()
    const indices: number[] = []
    const rSearch = Math.max(5.5, result.constriction.r + 4.5)
    const r2 = rSearch * rSearch
    for (let i = 0; i < data.atoms.count; i++) {
      const ri = data.atomResidue[i]
      const res = data.residues[ri]
      if (!res.polymer || res.water) continue
      const dx = pos[i * 3] - px
      const dy = pos[i * 3 + 1] - py
      const dz = pos[i * 3 + 2] - pz
      if (dx * dx + dy * dy + dz * dz <= r2) {
        resHit.add(ri)
        indices.push(i)
      }
    }
    if (resHit.size > 0) {
      const byChain = new Map<string, Set<number>>()
      for (const ri of resHit) {
        const r = data.residues[ri]
        const ch = r.chainId.trim()
        let set = byChain.get(ch)
        if (!set) { set = new Set(); byChain.set(ch, set) }
        set.add(r.resSeq)
      }
      const clauses: string[] = []
      for (const [ch, seqs] of byChain) {
        const list = [...seqs].sort((a, b) => a - b).join('+')
        clauses.push(ch ? `(chain ${ch} and resi ${list})` : `(resi ${list})`)
      }
      const sel = `(${clauses.join(' or ')}) and (sidechain or name CA)`
      const st = useMolStore.getState()
      const entry = st.structures.find(x => x.id === result.structureId)
      const existing = entry?.reps.find(r => r.type === 'sticks' && r.selection === sel)
      if (existing) {
        if (!existing.visible) st.updateRep(result.structureId, existing.id, { visible: true })
      } else {
        st.addRep(result.structureId, { type: 'sticks', selection: sel, colorScheme: 'element' })
      }
    }
    if (indices.length) {
      engineRef.current?.fitView([{ structureId: result.structureId, indices }], { buffer: 3.5 })
      toast.success(tt({ zh: `已聚焦 t=${tVal.toFixed(1)}Å 截面并显示 ${resHit.size} 个衬壁侧链`, en: `Focused slice t=${tVal.toFixed(1)}Å with ${resHit.size} lining sidechains` }))
    }
  }

  const exportProfileSvg = () => {
    if (!svgRef.current) return
    const raw = new XMLSerializer().serializeToString(svgRef.current)
    downloadSvg(raw, `${result.structureName}-pore-profile`)
    toast.success(tt({ zh: '已导出孔道剖面矢量图 (SVG)', en: 'Exported pore profile vector (SVG)' }))
  }

  return (
    <div
      className={cn(
        'pointer-events-auto absolute right-[104px] top-3 z-10 w-[268px] select-none rounded-lg border border-border bg-card/95 p-2.5 mol-elevate backdrop-blur-sm',
        !visible && 'opacity-70',
      )}
      aria-label={t({ zh: '孔道剖面分析卡', en: 'Pore profile analysis card' })}
    >
      {/* 标题行：图标 + 结构名 + 轴来源徽标 + 动作钮 */}
      <div className="flex items-center gap-1.5">
        <Cylinder className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
        <span className="text-[11px] font-semibold leading-none">{t({ zh: '孔道剖面', en: 'Pore profile' })}</span>
        <span className="truncate font-mono text-[9px] text-muted-foreground">{result.structureName}</span>
        <span
          className="shrink-0 rounded-sm border border-border/70 bg-muted/60 px-1 py-px font-mono text-[8px] leading-tight text-muted-foreground"
          title={t({
            zh: result.method === 'symmetry' ? '通道轴 = 同构亚基间刚体旋转轴（寡聚体对称轴，自动检测）' : result.method === 'bio' ? '通道轴 = 生物装配对称轴（REMARK 350 BIOMT 元数据——单链沉积 + 晶体对称生成寡聚体的结构，自动检测）' : '通道轴 = 聚合物主方差轴（PCA）',
            en: result.method === 'symmetry' ? 'Channel axis = rigid-body rotation axis between homologous subunits (oligomer symmetry, auto-detected)' : result.method === 'bio' ? 'Channel axis = biological-assembly symmetry axis (REMARK 350 BIOMT metadata — for structures deposited as a single chain with the oligomer generated by crystal symmetry; auto-detected)' : 'Channel axis = polymer principal-variance axis (PCA)',
          })}
        >
          {result.method === 'symmetry' ? t({ zh: '对称轴', en: 'SYM' }) : result.method === 'bio' ? t({ zh: '装配轴', en: 'BIOMT' }) : 'PCA'}
        </span>
        <span className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            onClick={toggleRings}
            title={t({ zh: visible ? '隐藏 3D 孔道（剖面卡保留）' : '显示 3D 孔道', en: visible ? 'Hide 3D pore (chart kept)' : 'Show 3D pore' })}
            aria-label={t({ zh: '孔道显隐', en: 'Toggle pore' })}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
          >
            {visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(c => !c)}
            title={t({ zh: collapsed ? '展开剖面卡' : '折叠剖面卡', en: collapsed ? 'Expand the profile card' : 'Collapse the profile card' })}
            aria-label={t({ zh: '折叠剖面卡', en: 'Collapse the profile card' })}
            aria-expanded={!collapsed}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
          >
            {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => clearPore()}
            title={t({ zh: '关闭并清除孔道分析（pore off）', en: 'Close and clear the pore analysis (pore off)' })}
            aria-label={t({ zh: '关闭孔道分析', en: 'Close pore analysis' })}
            className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </span>
      </div>

      {!collapsed && (
        <>
          {/* 3D 样式切换：管面+环带 / 半透明管面 / 经典环带 */}
          <div className="mt-2 flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 p-0.5 text-[9.5px]">
            {([
              { k: 'both', label: { zh: '管面+环带', en: 'Both' } },
              { k: 'surface', label: { zh: '半透明管面', en: 'Surface' } },
              { k: 'rings', label: { zh: '经典环带', en: 'Rings' } },
            ] as const).map(opt => (
              <button
                key={opt.k}
                type="button"
                onClick={() => changeStyle(opt.k)}
                className={cn(
                  'flex-1 rounded py-0.5 font-medium transition cursor-pointer',
                  style === opt.k ? 'bg-primary text-primary-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t(opt.label)}
              </button>
            ))}
          </div>
          {/* 剖面图（悬停读数 + 点击聚焦 3D 衬壁侧链） */}
          <div className="mt-1.5 text-foreground">
            <ProfileChart result={result} svgRef={svgRef} onSelectT={focusSlice} />
          </div>
          {/* HOLE 分区图例 */}
          <div className="mt-1.5 flex items-center gap-2 text-[9px] text-muted-foreground">
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: '#dc2626' }} />{`<${HOLE_NARROW} Å ${t({ zh: '过窄', en: 'narrow' })}`}</span>
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: '#16a34a' }} />{t({ zh: '可过', en: 'passable' })}</span>
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm" style={{ background: '#2563eb' }} />{`>${HOLE_MAX_GREEN} Å ${t({ zh: '宽敞', en: 'wide' })}`}</span>
          </div>
          {/* 关键统计 */}
          <div className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-0.5 border-t border-border/70 pt-1.5 font-mono text-[9.5px] text-muted-foreground">
            <span className="text-foreground/80">{t({ zh: '收缩半径', en: 'Constriction' })}: <b className="text-foreground">{result.constriction.r.toFixed(2)} Å</b></span>
            <span>{t({ zh: '位置', en: 'at' })}: {result.constriction.t.toFixed(1)} Å</span>
            <span>{t({ zh: '孔长', en: 'Pore span' })}: {result.span.toFixed(0)} Å</span>
            <span>{result.nAtoms.toLocaleString()} {t({ zh: '原子', en: 'atoms' })} · {result.ms.toFixed(0)} ms</span>
          </div>
          {/* 快捷动作：聚焦收缩点显示衬壁侧链 + 导出 SVG */}
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => focusSlice(result.constriction.t)}
              className="flex flex-1 items-center justify-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary transition hover:bg-primary/20 cursor-pointer"
            >
              <Focus className="h-3 w-3" /> {t({ zh: '聚焦收缩点侧链', en: 'Focus constriction' })}
            </button>
            <button
              type="button"
              onClick={exportProfileSvg}
              className="flex items-center justify-center gap-1 rounded-md border border-border bg-background/60 px-2 py-1 text-[10px] font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground cursor-pointer"
              title={t({ zh: '导出剖面曲线矢量图 (SVG)', en: 'Export profile vector (SVG)' })}
            >
              <Download className="h-3 w-3" /> SVG
            </button>
          </div>
        </>
      )}
    </div>
  )
}

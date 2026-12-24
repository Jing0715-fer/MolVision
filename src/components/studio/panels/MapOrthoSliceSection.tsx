'use client'

// 2D 正交密度切片器（XY / XZ / YZ Ortho-Slice，纯 Canvas 2D + 现有体素网格，零额外依赖）
// 用于直观排查 Cryo-EM 取向偏好（preferred orientation）、截断伪影与低信噪比区域
import { useEffect, useMemo, useRef, useState } from 'react'
import { Camera, Crosshair, Grid, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { engineRef } from '@/lib/molecular/store'
import { useMapStore } from '@/lib/molecular/map-store'
import { useI18n, tt } from '@/i18n'
import { Slider } from '@/components/ui/slider'
import { cn } from '@/lib/utils'

type SliceAxis = 'XY' | 'XZ' | 'YZ'
type SlicePalette = 'gray' | 'viridis' | 'rdbu'

function mapSigmaToRgb(sigma: number, maxSigma: number, palette: SlicePalette): [number, number, number] {
  const t = Math.max(0, Math.min(1, (sigma + maxSigma) / (2 * maxSigma)))
  if (palette === 'gray') {
    const g = Math.round(t * 255)
    return [g, g, g]
  }
  if (palette === 'rdbu') {
    // -max -> red (220,38,38), 0 -> neutral (245,245,245), +max -> blue (29,78,216)
    if (t < 0.5) {
      const u = t * 2
      return [
        Math.round(220 + (245 - 220) * u),
        Math.round(38 + (245 - 38) * u),
        Math.round(38 + (245 - 38) * u),
      ]
    }
    const u = (t - 0.5) * 2
    return [
      Math.round(245 + (29 - 245) * u),
      Math.round(245 + (78 - 245) * u),
      Math.round(245 + (216 - 245) * u),
    ]
  }
  // viridis-like 5-stop LUT
  const stops: [number, number, number][] = [
    [68, 1, 84],
    [59, 82, 139],
    [33, 145, 140],
    [94, 201, 98],
    [253, 231, 37],
  ]
  const scaled = t * (stops.length - 1)
  const idx = Math.min(stops.length - 2, Math.floor(scaled))
  const f = scaled - idx
  const a = stops[idx]
  const b = stops[idx + 1]
  return [
    Math.round(a[0] + (b[0] - a[0]) * f),
    Math.round(a[1] + (b[1] - a[1]) * f),
    Math.round(a[2] + (b[2] - a[2]) * f),
  ]
}

export function MapOrthoSliceSection() {
  const { t } = useI18n()
  const info = useMapStore(s => s.info)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [axis, setAxis] = useState<SliceAxis>('XY')
  const [sliceFrac, setSliceFrac] = useState(0.5)
  const [contrastSigma, setContrastSigma] = useState(3.0)
  const [palette, setPalette] = useState<SlicePalette>('gray')
  const [probe, setProbe] = useState<{ u: number; v: number; ix: number; iy: number; iz: number; sigma: number } | null>(null)

  const snap = useMemo(() => {
    if (!info) return null
    return engineRef.current?.getMapLayerSnapshot() ?? null
    // info.name & info.dims & info.triangles capture map reload/diff updates
  }, [info])

  const dims = snap?.dims ?? [1, 1, 1]
  const [nx, ny, nz] = dims
  const maxSlice = axis === 'XY' ? Math.max(0, nz - 1) : axis === 'XZ' ? Math.max(0, ny - 1) : Math.max(0, nx - 1)
  const sliceIdx = Math.max(0, Math.min(maxSlice, Math.round(sliceFrac * maxSlice)))

  const sliceWidth = axis === 'XY' ? nx : axis === 'XZ' ? nx : ny
  const sliceHeight = axis === 'XY' ? ny : axis === 'XZ' ? nz : nz

  const voxelSize = useMemo<[number, number, number]>(() => {
    if (!snap) return [1, 1, 1]
    return [
      Math.max(0.05, snap.cell.a * snap.fracStep[0]),
      Math.max(0.05, snap.cell.b * snap.fracStep[1]),
      Math.max(0.05, snap.cell.c * snap.fracStep[2]),
    ]
  }, [snap])

  const sliceAxisAngstrom = useMemo(() => {
    const step = axis === 'XY' ? voxelSize[2] : axis === 'XZ' ? voxelSize[1] : voxelSize[0]
    return (sliceIdx * step).toFixed(1)
  }, [axis, sliceIdx, voxelSize])

  // 绘制正交切片 Canvas 2D
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !snap || snap.grid.length === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const w = Math.max(1, sliceWidth)
    const h = Math.max(1, sliceHeight)
    canvas.width = w
    canvas.height = h

    const img = ctx.createImageData(w, h)
    const data = img.data
    const grid = snap.grid
    const mean = snap.mean
    const invRms = snap.rms > 1e-12 ? 1 / snap.rms : 1

    for (let v = 0; v < h; v++) {
      // Y 轴翻转，使大索引在上方更符合常规笛卡尔坐标系
      const row = h - 1 - v
      for (let u = 0; u < w; u++) {
        let ix = 0, iy = 0, iz = 0
        if (axis === 'XY') {
          ix = u; iy = v; iz = sliceIdx
        } else if (axis === 'XZ') {
          ix = u; iy = sliceIdx; iz = v
        } else {
          ix = sliceIdx; iy = u; iz = v
        }
        // 与 engine.ts sampleMapSigmaAtPoints 保持一致：(iz * ny + iy) * nx + ix
        const flat = (iz * ny + iy) * nx + ix
        const raw = grid[flat] ?? mean
        const sigma = (raw - mean) * invRms
        const [r, g, b] = mapSigmaToRgb(sigma, contrastSigma, palette)
        const p = (row * w + u) * 4
        data[p] = r
        data[p + 1] = g
        data[p + 2] = b
        data[p + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }, [snap, axis, sliceIdx, sliceWidth, sliceHeight, nx, ny, nz, contrastSigma, palette])

  if (!info || !snap) return null

  const handlePointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas || !snap) return
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const fx = Math.max(0, Math.min(0.9999, (e.clientX - rect.left) / rect.width))
    const fy = Math.max(0, Math.min(0.9999, 1 - (e.clientY - rect.top) / rect.height))
    const u = Math.floor(fx * sliceWidth)
    const v = Math.floor(fy * sliceHeight)
    let ix = 0, iy = 0, iz = 0
    if (axis === 'XY') { ix = u; iy = v; iz = sliceIdx }
    else if (axis === 'XZ') { ix = u; iy = sliceIdx; iz = v }
    else { ix = sliceIdx; iy = u; iz = v }
    const raw = snap.grid[(iz * ny + iy) * nx + ix] ?? snap.mean
    const sigma = (raw - snap.mean) / (snap.rms > 1e-12 ? snap.rms : 1)
    setProbe({ u, v, ix, iy, iz, sigma })
  }

  const exportPng = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    // 放大到至少 512px 宽，导出清晰 PNG
    const scale = Math.max(1, Math.ceil(512 / Math.max(canvas.width, canvas.height)))
    const out = document.createElement('canvas')
    out.width = canvas.width * scale
    out.height = canvas.height * scale
    const ctx = out.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(canvas, 0, 0, out.width, out.height)
    const url = out.toDataURL('image/png')
    const a = document.createElement('a')
    a.href = url
    a.download = `${snap.name.replace(/\.[^.]+$/, '')}-${axis.toLowerCase()}-slice${sliceIdx}.png`
    a.click()
    toast.success(tt({ zh: `已导出 ${axis} 切片 #${sliceIdx} PNG`, en: `Exported ${axis} slice #${sliceIdx} PNG` }))
  }

  return (
    <div className="space-y-2 rounded-md border border-border/80 bg-muted/25 p-2.5">
      <div className="flex items-center justify-between gap-1.5">
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
          <Grid className="h-3.5 w-3.5 text-primary" />
          {t({ zh: '2D 正交密度切片 (Ortho-Slice)', en: '2D Ortho-Slice Viewer' })}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => { setSliceFrac(0.5); setContrastSigma(3.0); setProbe(null) }}
            className="rounded border border-border bg-background p-1 text-muted-foreground transition hover:border-primary/40 hover:text-foreground"
            title={t({ zh: '重置到中心切片', en: 'Reset to center slice' })}
          >
            <RotateCcw className="h-2.5 w-2.5" />
          </button>
          <button
            type="button"
            onClick={exportPng}
            className="flex items-center gap-0.5 rounded border border-border bg-background px-1.5 py-0.5 text-[9.5px] font-medium text-foreground transition hover:border-primary/40 hover:text-primary"
            title={t({ zh: '导出当前切片 PNG', en: 'Export current slice PNG' })}
          >
            <Camera className="h-2.5 w-2.5" />
            PNG
          </button>
        </div>
      </div>

      {/* 三轴切换 + 色带切换 */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex rounded border border-border bg-background p-0.5">
          {(['XY', 'XZ', 'YZ'] as SliceAxis[]).map(ax => (
            <button
              key={ax}
              type="button"
              onClick={() => { setAxis(ax); setProbe(null) }}
              className={cn(
                'rounded px-2 py-0.5 font-mono text-[9.5px] font-semibold transition',
                axis === ax
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {ax}
            </button>
          ))}
        </div>
        <div className="flex rounded border border-border bg-background p-0.5">
          {([
            { id: 'gray', label: t({ zh: '灰度', en: 'Gray' }) },
            { id: 'viridis', label: 'Vir' },
            { id: 'rdbu', label: 'RdBu' },
          ] as const).map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPalette(p.id)}
              className={cn(
                'rounded px-1.5 py-0.5 text-[9px] font-medium transition',
                palette === p.id
                  ? 'bg-primary/15 font-semibold text-primary'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Canvas 切片预览区 */}
      <div className="relative overflow-hidden rounded border border-border/80 bg-black/90">
        <canvas
          ref={canvasRef}
          onPointerMove={handlePointer}
          onPointerDown={handlePointer}
          onPointerLeave={() => setProbe(null)}
          className="block h-[180px] w-full cursor-crosshair object-contain"
          style={{ imageRendering: 'pixelated' }}
        />
        <div className="pointer-events-none absolute left-1.5 top-1 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9px] text-white/90">
          {axis} #{sliceIdx}/{maxSlice} · {sliceAxisAngstrom} Å
        </div>
        {probe && (
          <div className="pointer-events-none absolute bottom-1 left-1.5 right-1.5 flex items-center justify-between rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9px] text-white/95">
            <span className="flex items-center gap-1">
              <Crosshair className="h-2.5 w-2.5 text-amber-400" />
              ({probe.ix}, {probe.iy}, {probe.iz})
            </span>
            <span className={cn(
              'font-semibold',
              probe.sigma >= info.iso ? 'text-emerald-400' : probe.sigma <= -info.iso ? 'text-rose-400' : 'text-sky-300',
            )}>
              {probe.sigma >= 0 ? '+' : ''}{probe.sigma.toFixed(2)} σ
            </span>
          </div>
        )}
      </div>

      {/* 切片层滑块 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[9.5px] text-muted-foreground">
          <span>{t({ zh: `${axis === 'XY' ? 'Z' : axis === 'XZ' ? 'Y' : 'X'} 轴切片层`, en: `${axis === 'XY' ? 'Z' : axis === 'XZ' ? 'Y' : 'X'}-axis slice` })}</span>
          <span className="font-mono tabular-nums text-foreground">{sliceIdx} / {maxSlice} ({Math.round(sliceFrac * 100)}%)</span>
        </div>
        <Slider
          value={[sliceIdx]}
          min={0}
          max={Math.max(1, maxSlice)}
          step={1}
          onValueChange={v => setSliceFrac(maxSlice > 0 ? v[0] / maxSlice : 0.5)}
          aria-label={t({ zh: '正交切片索引', en: 'Ortho-slice index' })}
        />
      </div>

      {/* 对比度窗口 ±σ */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[9.5px] text-muted-foreground">
          <span>{t({ zh: '灰度对比度窗口', en: 'Contrast window' })}</span>
          <span className="font-mono tabular-nums text-foreground">±{contrastSigma.toFixed(1)} σ</span>
        </div>
        <Slider
          value={[contrastSigma]}
          min={1.0}
          max={6.0}
          step={0.2}
          onValueChange={v => setContrastSigma(v[0])}
          aria-label={t({ zh: '对比度窗口 σ', en: 'Contrast window σ' })}
        />
      </div>
    </div>
  )
}

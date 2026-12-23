// 正交投影 Å 物理比例尺计算与出版级绘制工具（视口 HUD / Ray PNG / 矢量 SVG 共用）
import * as THREE from 'three'

const NICE_ANGSTROMS = [1, 2, 5, 10, 20, 50, 100, 200, 500]

export interface OrthoScaleBar {
  /** 物理长度（Å） */
  angstroms: number
  /** 在目标画布高度下对应的精确像素宽度 */
  barPx: number
  /** 展示文本（如 "10 Å"） */
  label: string
}

/**
 * 基于当前正交相机与目标画布高度（px）计算最合适的 Å 物理比例尺。
 * 透视相机下比例随景深变化，严格返回 null（不误导物理尺寸）。
 */
export function computeOrthoScaleBar(
  cam: THREE.Camera | null | undefined,
  canvasHeightPx: number,
): OrthoScaleBar | null {
  if (!cam || !(cam as THREE.OrthographicCamera).isOrthographicCamera) return null
  const oc = cam as THREE.OrthographicCamera
  const worldH = Math.abs(oc.top - oc.bottom) / Math.max(1e-6, oc.zoom)
  if (!isFinite(worldH) || worldH <= 1e-6 || canvasHeightPx <= 0) return null

  const pxPerA = canvasHeightPx / worldH
  // 按画布高度自适应理想比例尺像素长度（720px 视口约 96px，2560px 导出约等比放大）
  const scale = Math.max(0.75, canvasHeightPx / 720)
  const idealPx = 98 * scale

  let bestA = NICE_ANGSTROMS[0]
  let bestErr = Infinity
  for (const a of NICE_ANGSTROMS) {
    const px = a * pxPerA
    const err = Math.abs(Math.log(Math.max(1, px) / idealPx))
    if (err < bestErr) {
      bestErr = err
      bestA = a
    }
  }
  const barPx = bestA * pxPerA
  if (!isFinite(barPx) || barPx < 18 || barPx > canvasHeightPx * 0.6) return null
  return { angstroms: bestA, barPx, label: `${bestA} Å` }
}

/** 在 Ray PNG 离屏 2D 画布右下角绘制出版级 Å 物理比例尺 */
export function drawScaleBarOnCanvas(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  bar: OrthoScaleBar,
  opts: { darkBg: boolean; transparent: boolean },
): void {
  const s = Math.max(1, height / 720)
  const marginX = Math.round(28 * s)
  const marginY = Math.round(26 * s)
  const tickH = Math.round(5.5 * s)
  const lineW = Math.max(2, Math.round(2.4 * s))
  const fontSize = Math.round(12.5 * s)

  const x2 = width - marginX
  const x1 = x2 - bar.barPx
  const y = height - marginY

  const fg = opts.darkBg && !opts.transparent ? '#f8fafc' : '#0f172a'
  const halo = opts.darkBg && !opts.transparent ? 'rgba(15,23,42,0.85)' : 'rgba(255,255,255,0.92)'

  ctx.save()
  ctx.lineCap = 'square'
  ctx.lineJoin = 'miter'

  // 外描边底衬（保证在透明底或复杂分子边缘上依然清晰）
  ctx.strokeStyle = halo
  ctx.lineWidth = lineW + Math.round(3 * s)
  ctx.beginPath()
  ctx.moveTo(x1, y - tickH)
  ctx.lineTo(x1, y)
  ctx.lineTo(x2, y)
  ctx.lineTo(x2, y - tickH)
  ctx.stroke()

  // 主比例尺线
  ctx.strokeStyle = fg
  ctx.lineWidth = lineW
  ctx.beginPath()
  ctx.moveTo(x1, y - tickH)
  ctx.lineTo(x1, y)
  ctx.lineTo(x2, y)
  ctx.lineTo(x2, y - tickH)
  ctx.stroke()

  // 文本（带描边底衬）
  ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'bottom'
  const tx = (x1 + x2) / 2
  const ty = y - tickH - Math.round(4 * s)
  ctx.lineWidth = Math.max(3, Math.round(3.5 * s))
  ctx.strokeStyle = halo
  ctx.strokeText(bar.label, tx, ty)
  ctx.fillStyle = fg
  ctx.fillText(bar.label, tx, ty)
  ctx.restore()
}

/** 生成矢量 SVG 右下角出版级 Å 物理比例尺 <g id="scale-bar"> */
export function buildScaleBarSvg(
  width: number,
  height: number,
  bar: OrthoScaleBar,
  darkBg: boolean,
): string {
  const s = Math.max(1, height / 720)
  const marginX = 20 * s
  const y = height - 30 * s
  const tickH = 5.5 * s
  const strokeW = Math.max(2, 2.2 * s)
  const fontSize = Math.round(12 * s)
  const x2 = width - marginX
  const x1 = x2 - bar.barPx
  const f = (v: number) => Math.round(v * 10) / 10
  const fg = darkBg ? '#f8fafc' : '#0f172a'
  const halo = darkBg ? '#0f172a' : '#ffffff'
  const pathD = `M${f(x1)} ${f(y - tickH)}L${f(x1)} ${f(y)}L${f(x2)} ${f(y)}L${f(x2)} ${f(y - tickH)}`
  const tx = f((x1 + x2) / 2)
  const ty = f(y - tickH - 4 * s)
  return [
    `<g id="scale-bar">`,
    `<path d="${pathD}" fill="none" stroke="${halo}" stroke-width="${f(strokeW + 3)}" stroke-linecap="square" stroke-linejoin="miter" stroke-opacity="0.9"/>`,
    `<path d="${pathD}" fill="none" stroke="${fg}" stroke-width="${f(strokeW)}" stroke-linecap="square" stroke-linejoin="miter"/>`,
    `<text x="${tx}" y="${ty}" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="${fontSize}" font-weight="700" fill="${fg}" paint-order="stroke" stroke="${halo}" stroke-width="${f(3.2 * s)}" stroke-linejoin="round">${bar.label}</text>`,
    `</g>`,
  ].join('')
}

// MolVision v6.6-A 轻量多面板科研组图器（Figure Composer 2.0）单元测试
import { describe, expect, test } from 'bun:test'
import {
  buildFigureGridSvg,
  computeDpiPixelSize,
  FIGURE_GRID_LAYOUTS,
  svgToDataUrl,
  type FigureGridDoc,
  type FigureGridLayoutId,
} from '../figure-grid'

const DUMMY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

describe('figure-grid (v6.6-A)', () => {
  test('all 4 journal layout presets have non-overlapping boxes within canvas bounds', () => {
    const ids: FigureGridLayoutId[] = ['2x2', '1+2', '1x3', '2x1']
    for (const id of ids) {
      const spec = FIGURE_GRID_LAYOUTS[id]
      expect(spec.boxes.length).toBe(spec.slotCount)
      for (let i = 0; i < spec.boxes.length; i++) {
        const a = spec.boxes[i]
        expect(a.x).toBeGreaterThanOrEqual(0)
        expect(a.y).toBeGreaterThanOrEqual(0)
        expect(a.x + a.w).toBeLessThanOrEqual(spec.width)
        expect(a.y + a.h).toBeLessThanOrEqual(spec.height)
        for (let j = i + 1; j < spec.boxes.length; j++) {
          const b = spec.boxes[j]
          const overlap =
            a.x < b.x + b.w &&
            a.x + a.w > b.x &&
            a.y < b.y + b.h &&
            a.y + a.h > b.y
          expect(overlap).toBe(false)
        }
      }
    }
  })

  test('computeDpiPixelSize matches standard 180 mm double-column 300 DPI geometry', () => {
    const res = computeDpiPixelSize(180, 1120, 840, 300)
    expect(res.widthPx).toBe(2126)
    expect(res.heightPx).toBe(1595)

    const singleCol = computeDpiPixelSize(89, 1120, 560, 300)
    expect(singleCol.widthPx).toBe(1051)
    expect(singleCol.heightPx).toBe(526)
  })

  test('buildFigureGridSvg renders mixed viewport + chart slots, badges, scale bar, and XML-escapes metadata', () => {
    const chartUrl = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>')
    const doc: FigureGridDoc = {
      layout: '1+2',
      title: 'Figure 1 · Cryo-EM <2.8 Å> & SAR',
      footnote: 'Panels A–C compare apo vs. bound states at 300 DPI.',
      theme: 'light',
      labelStyle: 'badge',
      slots: [
        { id: 'A', kind: 'viewport', title: 'Global Overview', subtitle: '4HHB', scaleBarLabel: '10 Å', dataUrl: DUMMY_PNG, sourceKind: 'viewport' },
        { id: 'B', kind: 'chart', title: '3DVA Trajectory', dataUrl: chartUrl, sourceKind: 'traj' },
        { id: 'C', kind: 'empty', title: '' },
        { id: 'D', kind: 'empty', title: '' },
      ],
    }

    const previewSvg = buildFigureGridSvg(doc)
    expect(previewSvg).toContain('&lt;2.8 Å&gt; &amp; SAR')
    expect(previewSvg).toContain('Global Overview')
    expect(previewSvg).toContain('10 Å')
    expect(previewSvg).toContain('3DVA Trajectory')
    expect(previewSvg).toContain('Click Snap 3D or Attach Chart')

    const exportSvg = buildFigureGridSvg(doc, { hideEmptyPlaceholders: true })
    expect(exportSvg).not.toContain('Click Snap 3D or Attach Chart')
    expect(exportSvg).toContain('Global Overview')
    expect(exportSvg).toContain('3DVA Trajectory')
  })
})

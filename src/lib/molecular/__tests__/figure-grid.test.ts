// MolVision v6.6-A 轻量多面板科研组图器（Figure Composer 2.0）单元测试
import { describe, expect, test } from 'bun:test'
import {
  buildFigureGridSvg,
  computeDpiPixelSize,
  FIGURE_GRID_LAYOUTS,
  parseFigureRecipe,
  serializeFigureRecipe,
  svgToDataUrl,
  useFigureGridStore,
  type FigureGridDoc,
  type FigureGridLayoutId,
} from '../figure-grid'
import { engineRef, useMolStore } from '../store'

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

  test('live recipe serialize/parse roundtrip strips dataUrl and validates schema', () => {
    const doc: FigureGridDoc = {
      layout: '2x2',
      title: 'Figure 2 · Active Site Refinement',
      footnote: 'Refined model v2',
      theme: 'light',
      labelStyle: 'corner',
      slots: [
        {
          id: 'A',
          kind: 'viewport',
          title: 'Global',
          subtitle: 'model_v1.pdb',
          dataUrl: DUMMY_PNG,
          sourceKind: 'viewport',
          recipe: {
            camera: { pos: [0, 0, 50], target: [1, 2, 3], up: [0, 1, 0], fov: 40, ortho: false },
            structureName: 'model_v1.pdb',
            map: { iso: 1.8, visible: true },
            capturedAt: '2026-12-25T00:00:00.000Z',
          },
        },
        { id: 'B', kind: 'empty', title: '' },
        { id: 'C', kind: 'empty', title: '' },
        { id: 'D', kind: 'empty', title: '' },
      ],
    }
    const bundle = serializeFigureRecipe(doc)
    expect(bundle.schema).toBe('molvision-figure-recipe/v1')
    expect((bundle.slots[0] as Record<string, unknown>).dataUrl).toBeUndefined()
    expect(bundle.slots[0].recipe?.camera.pos).toEqual([0, 0, 50])

    const parsed = parseFigureRecipe(JSON.stringify(bundle))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.bundle.layout).toBe('2x2')
      expect(parsed.bundle.slots[0].recipe?.map?.iso).toBe(1.8)
    }

    const bad = parseFigureRecipe({ schema: 'wrong/v0' })
    expect(bad.ok).toBe(false)
  })

  test('captureViewportToSlot, restoreSlotView, and rerenderAllSlots replay camera recipes & restore original view', () => {
    let currentCam = { pos: [0, 0, 40], target: [0, 0, 0], up: [0, 1, 0], fov: 40, ortho: false }
    let captureIdx = 0
    const setCamCalls: number[][] = []
    const prevEngine = engineRef.current
    const prevStructures = useMolStore.getState().structures
    const prevActiveId = useMolStore.getState().activeId

    engineRef.current = {
      capture: () => `data:image/png;base64,SNAP_${++captureIdx}`,
      getCameraState: () => ({
        pos: [...currentCam.pos],
        target: [...currentCam.target],
        up: [...currentCam.up],
        fov: currentCam.fov,
        ortho: currentCam.ortho,
      }),
      setCameraState: (s: { pos?: number[]; target?: number[]; up?: number[]; fov?: number; ortho?: boolean }) => {
        currentCam = {
          pos: s.pos ? [...s.pos] : currentCam.pos,
          target: s.target ? [...s.target] : currentCam.target,
          up: s.up ? [...s.up] : currentCam.up,
          fov: s.fov ?? currentCam.fov,
          ortho: s.ortho ?? currentCam.ortho,
        }
        setCamCalls.push([...currentCam.pos])
      },
      getMapInfo: () => ({ iso: 2.2, visible: true }),
      setEnsembleFrame: () => {},
    } as unknown as typeof engineRef.current

    useMolStore.setState({
      structures: [{ id: 's1', name: 'target_v1.pdb' } as (typeof prevStructures)[number]],
      activeId: 's1',
    })

    try {
      const store = useFigureGridStore.getState()
      store.clearAll()
      store.setLayout('2x1')

      currentCam = { pos: [10, 0, 30], target: [0, 0, 0], up: [0, 1, 0], fov: 35, ortho: false }
      expect(store.captureViewportToSlot(0, 'Overview').ok).toBe(true)

      currentCam = { pos: [2, 3, 12], target: [1, 1, 1], up: [0, 1, 0], fov: 30, ortho: false }
      expect(store.captureViewportToSlot(1, 'Active Site').ok).toBe(true)

      // 模拟用户热替换新版精修结构 target_v2.pdb 并把当前视角移到别处
      useMolStore.setState({
        structures: [{ id: 's2', name: 'target_v2.pdb' } as (typeof prevStructures)[number]],
        activeId: 's2',
      })
      currentCam = { pos: [99, 99, 99], target: [0, 0, 0], up: [0, 1, 0], fov: 45, ortho: false }
      setCamCalls.length = 0

      const rerender = useFigureGridStore.getState().rerenderAllSlots()
      expect(rerender.ok).toBe(true)
      expect(rerender.updated).toBe(2)
      expect(rerender.skipped).toBe(0)
      // 依次切到槽位 A、B 拍摄，最后恢复原视角 [99,99,99]
      expect(setCamCalls).toEqual([
        [10, 0, 30],
        [2, 3, 12],
        [99, 99, 99],
      ])
      expect(currentCam.pos).toEqual([99, 99, 99])
      const updatedSlots = useFigureGridStore.getState().slots
      expect(updatedSlots[0].subtitle).toBe('target_v2.pdb')
      expect(updatedSlots[1].subtitle).toBe('target_v2.pdb')
      expect(updatedSlots[0].dataUrl).toContain('SNAP_3')
      expect(updatedSlots[1].dataUrl).toContain('SNAP_4')

      // 验证单槽还原视角
      expect(useFigureGridStore.getState().restoreSlotView(1).ok).toBe(true)
      expect(currentCam.pos).toEqual([2, 3, 12])
    } finally {
      engineRef.current = prevEngine
      useMolStore.setState({ structures: prevStructures, activeId: prevActiveId })
      useFigureGridStore.getState().clearAll()
    }
  })
})

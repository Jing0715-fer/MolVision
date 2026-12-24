import { describe, expect, test } from 'bun:test'
import {
  downsampleScalarGrid,
  evaluateGpuMemoryPressure,
  evaluateInteractiveLod,
  LOD_EXTREME_ATOM_THRESHOLD,
  LOD_LARGE_ATOM_THRESHOLD,
  marchingCubesLod,
} from '../perf-lod'

describe('v6.3-A interactive LOD & GPU telemetry', () => {
  test('inactive when not interacting or disabled or small structure without swipe', () => {
    expect(evaluateInteractiveLod({
      totalAtoms: 60_000,
      swipeActive: false,
      interacting: false,
      enabled: true,
      basePixelRatio: 2,
    }).active).toBe(false)

    expect(evaluateInteractiveLod({
      totalAtoms: 100_000,
      swipeActive: true,
      interacting: true,
      enabled: false,
      basePixelRatio: 2,
    }).active).toBe(false)

    expect(evaluateInteractiveLod({
      totalAtoms: 12_000,
      swipeActive: false,
      interacting: true,
      enabled: true,
      basePixelRatio: 2,
    }).active).toBe(false)
  })

  test('triggers large-complex, extreme-complex, and swipe-dual-pass policies accurately', () => {
    const large = evaluateInteractiveLod({
      totalAtoms: LOD_LARGE_ATOM_THRESHOLD,
      swipeActive: false,
      interacting: true,
      enabled: true,
      basePixelRatio: 2,
    })
    expect(large.active).toBe(true)
    expect(large.reason).toBe('large-complex')
    expect(large.suppressPostFx).toBe(true)
    expect(large.pixelRatioCap).toBe(1.0)

    const extreme = evaluateInteractiveLod({
      totalAtoms: LOD_EXTREME_ATOM_THRESHOLD,
      swipeActive: false,
      interacting: true,
      enabled: true,
      basePixelRatio: 2,
    })
    expect(extreme.active).toBe(true)
    expect(extreme.reason).toBe('extreme-complex')
    expect(extreme.pixelRatioCap).toBe(0.75)

    const swipe = evaluateInteractiveLod({
      totalAtoms: 5_000,
      swipeActive: true,
      interacting: true,
      enabled: true,
      basePixelRatio: 1.5,
    })
    expect(swipe.active).toBe(true)
    expect(swipe.reason).toBe('swipe-dual-pass')
    expect(swipe.pixelRatioCap).toBe(1.0)
  })

  test('classifies GPU memory pressure tiers', () => {
    expect(evaluateGpuMemoryPressure({ geometries: 20, textures: 5, triangles: 120_000, totalAtoms: 4_000 }).level).toBe('ok')
    expect(evaluateGpuMemoryPressure({ geometries: 220, textures: 12, triangles: 500_000, totalAtoms: 20_000 }).level).toBe('elevated')
    expect(evaluateGpuMemoryPressure({ geometries: 500, textures: 30, triangles: 2_500_000, totalAtoms: 150_000 }).level).toBe('high')
  })

  test('downsampleScalarGrid preserves spatial bounds and marchingCubesLod extracts valid mesh', () => {
    const nx = 16, ny = 16, nz = 16
    const grid = new Float32Array(nx * ny * nz)
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const dx = i - 7.5, dy = j - 7.5, dz = k - 7.5
          grid[(k * ny + j) * nx + i] = Math.exp(-(dx * dx + dy * dy + dz * dz) / 14)
        }
      }
    }
    const ds = downsampleScalarGrid(grid, nx, ny, nz, 2)
    expect(ds.nx).toBe(8)
    expect(ds.ny).toBe(8)
    expect(ds.nz).toBe(8)
    expect(ds.stride).toBe(2)

    const full = marchingCubesLod(grid, nx, ny, nz, 0.5, 50_000, { interactive: false })
    expect(full.lodStride).toBe(1)
    expect(full.count).toBeGreaterThan(0)
  })
})

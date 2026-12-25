// MolVision v7.5 本地精修目录热监听引擎与 CLI 单元测试
import { afterEach, describe, expect, test } from 'bun:test'
import { tryRunV5AnalysisCommand } from '../commands/v5-analysis'
import {
  advanceStabilityState,
  computeEvictableStructureIds,
  computeRefinementDelta,
  inferStructureFormat,
  isWatchableStructureFile,
  naturalCompareNames,
  seedDirectorySnapshot,
  useRefinementWatchStore,
  type FsDirectoryHandleLike,
  type FsFileHandleLike,
} from '../refinement-watch'
import { useMolStore } from '../store'
import { textRegistry } from '../text-registry'
import type { AutoQcReceiptV1 } from '../auto-qc'
import type { RevisionDiffReport } from '../revision-diff'

function makeMiniPdb(shiftX = 0): string {
  const f = (n: number) => n.toFixed(3).padStart(8, ' ')
  return [
    `ATOM      1  N   ALA A   1    ${f(0.0 + shiftX)}${f(0.0)}${f(0.0)}  1.00 20.00           N`,
    `ATOM      2  CA  ALA A   1    ${f(1.458 + shiftX)}${f(0.0)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      3  C   ALA A   1    ${f(2.009 + shiftX)}${f(1.42)}${f(0.0)}  1.00 20.00           C`,
    `ATOM      4  O   ALA A   1    ${f(1.251 + shiftX)}${f(2.39)}${f(0.0)}  1.00 20.00           O`,
    `ATOM      5  N   GLY A   2    ${f(3.32 + shiftX)}${f(1.52)}${f(0.0)}  1.00 22.00           N`,
    `ATOM      6  CA  GLY A   2    ${f(3.98 + shiftX)}${f(2.82)}${f(0.0)}  1.00 22.00           C`,
    `ATOM      7  C   GLY A   2    ${f(5.48 + shiftX)}${f(2.68)}${f(0.0)}  1.00 22.00           C`,
    `ATOM      8  O   GLY A   2    ${f(6.05 + shiftX)}${f(1.62)}${f(0.0)}  1.00 22.00           O`,
    'END',
  ].join('\n')
}

interface MockFileEntry {
  name: string
  text: string
  lastModified: number
  sizeOverride?: number
}

function makeMockDirHandle(dirName: string, files: MockFileEntry[]): FsDirectoryHandleLike {
  return {
    kind: 'directory',
    name: dirName,
    values() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const f of files) {
            const fh: FsFileHandleLike = {
              kind: 'file',
              name: f.name,
              async getFile() {
                return {
                  name: f.name,
                  size: f.sizeOverride ?? f.text.length,
                  lastModified: f.lastModified,
                  async text() {
                    return f.text
                  },
                }
              },
            }
            yield fh
          }
        },
      }
    },
  }
}

afterEach(() => {
  useRefinementWatchStore.getState().stopWatch()
  useRefinementWatchStore.getState().clearHistory()
  const ids = useMolStore.getState().structures.map((s) => s.id)
  for (const id of ids) {
    useMolStore.getState().removeStructure(id)
    textRegistry.delete(id)
  }
})

describe('MolVision v7.5 Phase 1 refinement-watch pure helpers', () => {
  test('filters watchable structure filenames, infers format, and compares names naturally', () => {
    expect(isWatchableStructureFile('refine_001.pdb')).toBe(true)
    expect(isWatchableStructureFile('model.mmcif')).toBe(true)
    expect(isWatchableStructureFile('model.CIF')).toBe(true)
    expect(isWatchableStructureFile('pdb1ubq.ent')).toBe(true)

    expect(isWatchableStructureFile('.refine_001.pdb')).toBe(false)
    expect(isWatchableStructureFile('refine_001.pdb.tmp')).toBe(false)
    expect(isWatchableStructureFile('refine_001.pdb~')).toBe(false)
    expect(isWatchableStructureFile('notes.txt')).toBe(false)

    expect(inferStructureFormat('model.cif')).toBe('cif')
    expect(inferStructureFormat('model.mmcif')).toBe('cif')
    expect(inferStructureFormat('refine_002.pdb')).toBe('pdb')

    const sorted = ['refine_10.pdb', 'refine_2.pdb', 'refine_1.pdb'].sort(naturalCompareNames)
    expect(sorted).toEqual(['refine_1.pdb', 'refine_2.pdb', 'refine_10.pdb'])
  })

  test('two-sample stability state machine blocks partial writes and emits only once stable', () => {
    // 初始目录已有 refine_001.pdb，seed 后不应重复触发
    let committed = seedDirectorySnapshot([{ name: 'refine_001.pdb', size: 1200, lastModified: 1000 }])
    let pending = {}

    // Tick 1：新文件 refine_002.pdb 正在写入（size=500）
    let step = advanceStabilityState(
      [
        { name: 'refine_001.pdb', size: 1200, lastModified: 1000 },
        { name: 'refine_002.pdb', size: 500, lastModified: 2000 },
      ],
      committed,
      pending,
      2,
    )
    expect(step.ready.length).toBe(0)
    expect(step.pending['refine_002.pdb']?.stableTicks).toBe(1)
    committed = step.committed
    pending = step.pending

    // Tick 2：文件仍在增长（size=1400）→ 重置 stableTicks=1，不释放
    step = advanceStabilityState(
      [
        { name: 'refine_001.pdb', size: 1200, lastModified: 1000 },
        { name: 'refine_002.pdb', size: 1400, lastModified: 2100 },
      ],
      committed,
      pending,
      2,
    )
    expect(step.ready.length).toBe(0)
    expect(step.pending['refine_002.pdb']?.stableTicks).toBe(1)
    committed = step.committed
    pending = step.pending

    // Tick 3：size/lastModified 稳定连续 2 次 → 释放至 ready 并写入 committed
    step = advanceStabilityState(
      [
        { name: 'refine_001.pdb', size: 1200, lastModified: 1000 },
        { name: 'refine_002.pdb', size: 1400, lastModified: 2100 },
      ],
      committed,
      pending,
      2,
    )
    expect(step.ready.map((r) => r.name)).toEqual(['refine_002.pdb'])
    expect(step.pending['refine_002.pdb']).toBeUndefined()
    committed = step.committed
    pending = step.pending

    // Tick 4：无变化，不再重复触发
    step = advanceStabilityState(
      [
        { name: 'refine_001.pdb', size: 1200, lastModified: 1000 },
        { name: 'refine_002.pdb', size: 1400, lastModified: 2100 },
      ],
      committed,
      pending,
      2,
    )
    expect(step.ready.length).toBe(0)
  })

  test('computes Auto-QC + Revision Diff deltas and flags genuine improvements', () => {
    const prevQc = {
      format: 'molvision-autoqc',
      version: 1,
      profile: 'cryoem',
      structureId: 's1',
      structureName: 'refine_001.pdb',
      verdict: 'warn',
      generatedAt: '2026-12-25T00:00:00Z',
      ms: 10,
      summary: { clashscore: 12.4 },
      totalDetected: 7,
      topIssues: [],
      draftPinIds: [],
    } as AutoQcReceiptV1

    const nextQc = {
      ...prevQc,
      structureId: 's2',
      structureName: 'refine_002.pdb',
      verdict: 'pass',
      summary: { clashscore: 6.1 },
      totalDetected: 3,
    } as AutoQcReceiptV1

    const diff = {
      globalCaRmsd: 0.42,
      ramaOutlierDelta: -1,
      regressedCount: 0,
      fixedCount: 3,
      movedCount: 2,
    } as RevisionDiffReport

    const improvedDelta = computeRefinementDelta(prevQc, nextQc, diff)
    expect(improvedDelta.clashscoreDelta).toBeCloseTo(-6.3, 2)
    expect(improvedDelta.ramaOutlierDelta).toBe(-1)
    expect(improvedDelta.totalIssuesDelta).toBe(-4)
    expect(improvedDelta.globalCaRmsd).toBeCloseTo(0.42, 4)
    expect(improvedDelta.improved).toBe(true)

    // 存在回退 Hunk 时 improved 必须为 false
    const regressedDelta = computeRefinementDelta(prevQc, nextQc, { ...diff, regressedCount: 1 })
    expect(regressedDelta.improved).toBe(false)
  })

  test('evicts oldest intermediate structures beyond maxRetained while protecting Base/Head', () => {
    const { evict, remaining } = computeEvictableStructureIds(
      ['s1', 's2', 's3', 's4'],
      2,
      new Set(['s3', 's4']),
    )
    expect(evict).toEqual(['s1', 's2'])
    expect(remaining).toEqual(['s3', 's4'])

    // 若 s1 被保护，则跳过 s1 回收 s2
    const prot = computeEvictableStructureIds(['s1', 's2', 's3'], 2, new Set(['s1', 's3']))
    expect(prot.evict).toEqual(['s2'])
    expect(prot.remaining).toEqual(['s1', 's3'])
  })
})

describe('MolVision v7.5 Phase 1 useRefinementWatchStore end-to-end watch & VRAM window', () => {
  test('watches mock directory, waits for 2 stable ticks, runs Revision Diff + Auto-QC, and evicts stale structures', async () => {
    const files: MockFileEntry[] = [
      { name: 'refine_001.pdb', text: makeMiniPdb(0), lastModified: 1000 },
    ]
    const dirHandle = makeMockDirHandle('phenix_run_01', files)
    const store = useRefinementWatchStore.getState()
    store.setMaxRetained(2)

    const started = await store.startWatch({ dirHandle, loadLatestBaseline: true, profile: 'cryoem' })
    expect(started.ok).toBe(true)
    expect(useRefinementWatchStore.getState().status).toBe('watching')
    expect(useRefinementWatchStore.getState().dirName).toBe('phenix_run_01')
    expect(useRefinementWatchStore.getState().history.length).toBe(1)
    expect(useRefinementWatchStore.getState().history[0].fileName).toBe('refine_001.pdb')

    // 落盘 refine_002.pdb（先模拟半写状态 → 稳定 2 tick 后自动载入并跑 Diff）
    files.push({ name: 'refine_002.pdb', text: makeMiniPdb(0.6), lastModified: 2000 })
    const p1 = await useRefinementWatchStore.getState().pollOnce()
    expect(p1.ingested).toBe(0)
    const p2 = await useRefinementWatchStore.getState().pollOnce()
    expect(p2.ingested).toBe(1)

    const hist2 = useRefinementWatchStore.getState().history
    expect(hist2.length).toBe(2)
    expect(hist2[0].fileName).toBe('refine_002.pdb')
    expect(hist2[0].baseFileName).toBe('refine_001.pdb')
    expect(hist2[0].delta.globalCaRmsd).not.toBeNull()

    // 再落盘 refine_003.pdb → maxRetained=2 应自动回收最老的 refine_001.pdb
    files.push({ name: 'refine_003.pdb', text: makeMiniPdb(1.2), lastModified: 3000 })
    await useRefinementWatchStore.getState().pollOnce()
    const p4 = await useRefinementWatchStore.getState().pollOnce()
    expect(p4.ingested).toBe(1)

    const loadedNames = useMolStore.getState().structures.map((s) => s.name)
    expect(loadedNames).not.toContain('refine_001.pdb')
    expect(loadedNames).toContain('refine_002.pdb')
    expect(loadedNames).toContain('refine_003.pdb')
    expect(useRefinementWatchStore.getState().trackedStructureIds.length).toBe(2)

    // pause → resume → stop 状态流转
    useRefinementWatchStore.getState().pauseWatch()
    expect(useRefinementWatchStore.getState().status).toBe('paused')
    useRefinementWatchStore.getState().resumeWatch()
    expect(useRefinementWatchStore.getState().status).toBe('watching')
    useRefinementWatchStore.getState().stopWatch()
    expect(useRefinementWatchStore.getState().status).toBe('idle')
    expect(useRefinementWatchStore.getState().dirName).toBeNull()
  })

  test('dispatches watch CLI commands (interval / retain / status)', () => {
    const logs: string[] = []
    const mkCtx = (parts: string[]) => ({
      cmd: 'watch',
      parts,
      input: parts.join(' '),
      lower: parts.join(' ').toLowerCase(),
      ok: (m: string) => logs.push(m),
      err: (m: string) => logs.push(`ERR:${m}`),
      store: {} as never,
    })

    expect(tryRunV5AnalysisCommand(mkCtx(['watch', 'interval', '4']))).toBe(true)
    expect(useRefinementWatchStore.getState().intervalMs).toBe(4000)

    expect(tryRunV5AnalysisCommand(mkCtx(['watch', 'retain', '5']))).toBe(true)
    expect(useRefinementWatchStore.getState().maxRetained).toBe(5)

    expect(tryRunV5AnalysisCommand(mkCtx(['watch', 'status']))).toBe(true)
    expect(logs[logs.length - 1]).toContain('4.0s')
  })
})

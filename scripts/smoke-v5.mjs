#!/usr/bin/env node
// MolVision v5.1–v5.5 零依赖核心链路静态完整性与回归自检脚本
// 用法：node scripts/smoke-v5.mjs [--live http://localhost:3014]
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
let passed = 0
let failed = 0

function assert(cond, msg) {
  if (cond) {
    console.log(`  [PASS] ${msg}`)
    passed++
  } else {
    console.error(`  [FAIL] ${msg}`)
    failed++
  }
}

function read(rel) {
  const full = path.join(ROOT, rel)
  if (!fs.existsSync(full)) return null
  return fs.readFileSync(full, 'utf8')
}

console.log('=== MolVision v5.x Core Integrity & Regression Smoke Check ===')

// 1. 核心引擎与 UI 组件文件存在性检查
const requiredFiles = [
  'src/lib/molecular/locres.ts',
  'src/lib/molecular/conservation.ts',
  'src/lib/molecular/cxc-export.ts',
  'src/lib/molecular/pml-export.ts',
  'src/lib/molecular/fit-in-map.ts',
  'src/lib/molecular/mutation.ts',
  'src/lib/molecular/membrane-fit.ts',
  'src/lib/molecular/antibody.ts',
  'src/lib/molecular/multi-compare.ts',
  'src/lib/molecular/water-metal.ts',
  'src/lib/molecular/docking.ts',
  'src/lib/molecular/assessment-report.ts',
  'src/lib/molecular/glycans.ts',
  'src/lib/molecular/heavy-scheduler.ts',
  'src/lib/molecular/worker-pool.ts',
  'src/lib/molecular/workspace-preset.ts',
  'src/lib/molecular/overlays.ts',
  'src/lib/molecular/map-filter.ts',
  'src/lib/molecular/bridge.ts',
  'src/lib/molecular/sar-workbench.ts',
  'src/lib/molecular/auto-qc.ts',
  'src/lib/molecular/revision-diff.ts',
  'src/lib/molecular/perf-lod.ts',
  'src/lib/molecular/delivery-bundle.ts',
  'src/lib/molecular/bridge-client.ts',
  'src/lib/molecular/embed-mode.ts',
  'src/lib/molecular/trajectory-analysis.ts',
  'src/lib/molecular/figure-grid.ts',
  'src/lib/molecular/perf-benchmark.ts',
  'src/lib/molecular/qc-calibration.ts',
  'src/lib/molecular/impostor-shader.ts',
  'src/lib/molecular/mc-worker.ts',
  'public/bridge-demo.html',
  'public/embed-card-demo.html',
  'public/perf-bench.html',
  'public/molvision-embed-sdk.js',
  'docs/upstream-integration-guide.md',
  'src/lib/molecular/commands/types.ts',
  'src/lib/molecular/commands/v5-analysis.ts',
  'src/lib/molecular/annotations.ts',
  'src/lib/molecular/qscore.ts',
  'scripts/validate-science.mjs',
  'src/components/studio/panels/QScoreSection.tsx',
  'src/components/studio/AnnotationOverlay.tsx',
  'src/components/studio/SwipeCurtainOverlay.tsx',
  'src/components/studio/EmbedCardOverlay.tsx',
  'src/components/studio/panels/ReviewSection.tsx',
  'src/components/studio/panels/MapOrthoSliceSection.tsx',
  'src/components/studio/panels/MutagenesisSection.tsx',
  'src/components/studio/panels/ConservationSection.tsx',
  'src/components/studio/panels/MembraneSection.tsx',
  'src/components/studio/panels/AntibodySection.tsx',
  'src/components/studio/panels/MultiCompareSection.tsx',
  'src/components/studio/panels/WaterMetalSection.tsx',
  'src/components/studio/panels/DockingSection.tsx',
  'src/components/studio/panels/GlycanSection.tsx',
  'src/components/studio/panels/SarWorkbenchSection.tsx',
  'src/components/studio/panels/RevisionDiffSection.tsx',
  'src/components/studio/panels/TrajectorySection.tsx',
  'src/components/studio/panels/FigureGridSection.tsx',
]
for (const f of requiredFiles) {
  assert(fs.existsSync(path.join(ROOT, f)), `File exists: ${f}`)
}

// 2. AnalysisPanel / MapsPanel / ScenePanel / AgentPanel 挂载校验
const analysisPanel = read('src/components/studio/panels/AnalysisPanel.tsx') || ''
for (const comp of [
  '<MutagenesisSection />',
  '<ConservationSection />',
  '<MembraneSection />',
  '<AntibodySection />',
  '<WaterMetalSection />',
  '<DockingSection />',
  '<GlycanSection />',
  '<MultiCompareSection />',
  '<ReviewSection />',
  '<SarWorkbenchSection />',
  '<RevisionDiffSection />',
  '<TrajectorySection />',
  '<FigureGridSection />',
]) {
  assert(analysisPanel.includes(comp), `AnalysisPanel mounts ${comp}`)
}

const mapsPanel = read('src/components/studio/panels/MapsPanel.tsx') || ''
assert(mapsPanel.includes('<MapOrthoSliceSection'), 'MapsPanel mounts <MapOrthoSliceSection />')
assert(mapsPanel.includes('<QScoreSection'), 'MapsPanel mounts <QScoreSection />')
assert(mapsPanel.includes('runLocalRealSpaceFit'), 'MapsPanel wires local real-space fit')

const scenePanel = read('src/components/studio/panels/ScenePanel.tsx') || ''
assert(scenePanel.includes('slabAxis') && scenePanel.includes('slabInvert'), 'ScenePanel wires multi-axis clipping & invert')

const agentPanel = read('src/components/studio/AgentPanel.tsx') || ''
assert(agentPanel.includes('buildSceneChimeraXScript') && agentPanel.includes('buildScenePymolScript'), 'AgentPanel wires .cxc and .pml exports')

const paePanel = read('src/components/studio/panels/PaeMatrixSection.tsx') || ''
assert(paePanel.includes('parsePaeTextAsync') && paePanel.includes('detectPaeDomainsAsync'), 'PaeMatrixSection uses WebWorker async kernels')
assert(paePanel.includes('pinBoxToReview') && paePanel.includes('pinInterfaceToReview'), 'PaeMatrixSection closes loop to 3D Review pins')

const workerPoolTs = read('src/lib/molecular/worker-pool.ts') || ''
const qscoreTs = read('src/lib/molecular/qscore.ts') || ''
const multiCompareTs = read('src/lib/molecular/multi-compare.ts') || ''
const leftPanelTs = read('src/components/studio/LeftPanel.tsx') || ''
const sarTs = read('src/lib/molecular/sar-workbench.ts') || ''
const bridgeTs = read('src/lib/molecular/bridge.ts') || ''
assert(workerPoolTs.includes("'qscore-pearson'") && workerPoolTs.includes("'rmsd-pairwise'") && workerPoolTs.includes("'sar-ifp'"), 'worker-pool.ts registers qscore-pearson, rmsd-pairwise & sar-ifp kernels')
assert(qscoreTs.includes("runWorkerKernel") && qscoreTs.includes("'qscore-pearson'"), 'qscore.ts offloads shell correlation to WebWorker pool')
assert(multiCompareTs.includes("runWorkerKernel") && multiCompareTs.includes("'rmsd-pairwise'"), 'multi-compare.ts offloads pairwise Kabsch RMSD to WebWorker pool')
assert(sarTs.includes("runWorkerKernel") && sarTs.includes("'sar-ifp'"), 'sar-workbench.ts offloads batch IFP to WebWorker pool')
assert(bridgeTs.includes("'RUN_AUTO_QC'") && bridgeTs.includes("'AUTO_QC_COMPLETED'") && bridgeTs.includes("sp.get('autoqc')"), 'v6.1-B bridge.ts wires RUN_AUTO_QC, AUTO_QC_COMPLETED & ?autoqc= bootstrap')
assert(bridgeTs.includes("'RUN_DIFF'") && bridgeTs.includes("'DIFF_COMPLETED'") && bridgeTs.includes("'REVIEW_SIGNED_OFF'"), 'v6.3-C bridge.ts wires RUN_DIFF, DIFF_COMPLETED & REVIEW_SIGNED_OFF')
assert(bridgeTs.includes('isBridgeOriginAllowed') && bridgeTs.includes('BRIDGE_CAPABILITIES'), 'v7.0-B bridge.ts wires loopback allowlist & READY capabilities handshake')
assert(leftPanelTs.includes('WORKSPACE_PRESETS') && analysisPanel.includes('isAnalysisSectionVisible'), 'v5.9 workspace presets wired in LeftPanel & AnalysisPanel')
const autoQcTs = read('src/lib/molecular/auto-qc.ts') || ''
assert(autoQcTs.includes('computeAdaptiveThresholds') && autoQcTs.includes('attenuateMembraneBeltIssue'), 'v7.0-A auto-qc.ts wires adaptive resolution thresholds & membrane belt OOD guard')
const perfBenchTs = read('src/lib/molecular/perf-benchmark.ts') || ''
assert(perfBenchTs.includes('estimateImpostorTriangleSavings') && perfBenchTs.includes('benchmarkSyntheticMarchingCubes'), 'v7.0-C perf-benchmark.ts wires Sphere Impostor & Progressive Marching Cubes metrics')

// 3. CLI 命令与 Agent 白名单一致性校验（含拆分后的 commands/ 子模块）
const commandsTs = (read('src/lib/molecular/commands.ts') || '') + '\n' + (read('src/lib/molecular/commands/v5-analysis.ts') || '')
const routeTs = read('src/app/api/agent/route.ts') || ''
const expectedHeads = ['locres', 'conservation', 'cxc', 'pml', 'report', 'clip', 'antibody', 'cdr', 'matrix', 'water', 'metal', 'docking', 'glycans', 'pin', 'review', 'qscore', 'workspace', 'mapfilter', 'sar', 'autoqc', 'diff', 'embed', 'traj', 'fig']
for (const h of expectedHeads) {
  assert(commandsTs.includes(`'${h}'`), `commands modules handle '${h}'`)
  assert(routeTs.includes(`'${h}'`), `route.ts KNOWN_CMD_HEADS includes '${h}'`)
}

// 4. Engine 3D 叠加层方法与 dispose 清理校验
const engineTs = read('src/lib/molecular/engine.ts') || ''
for (const fn of ['setMutantOverlay', 'setWaterMetalOverlay', 'setDockingPoseOverlay', 'setGlycanOverlay', 'setQScoreOverlay', 'setSwipeCompare', 'setInteractiveLodEnabled', 'getGpuTelemetry', 'refreshMembrane', 'refreshStructureGeometry']) {
  assert(engineTs.includes(`${fn}(`), `engine.ts exposes ${fn}()`)
}
for (const grp of ['this.mutantGroup', 'this.waterMetalGroup', 'this.dockingGroup', 'this.glycanGroup', 'this.qscoreGroup']) {
  assert(engineTs.includes(`this.clearGroupChildren(${grp})`), `engine.ts disposes ${grp}`)
}
assert(engineTs.includes('createSphereImpostorMesh('), 'engine.ts wires WebGL2 createSphereImpostorMesh in spacefill path')
assert(engineTs.includes('syncImpostorRuntime('), 'engine.ts reports Sphere Impostor runtime state')
assert(engineTs.includes('runProgressiveMarchingCubes('), 'engine.ts wires progressive Marching Cubes in density map path')
assert(engineTs.includes('cancelPendingMcJobs('), 'engine.ts cancels stale Marching Cubes jobs on rebuild/remove/dispose')
assert(engineTs.includes('terminateMcWorker('), 'engine.ts terminates Marching Cubes Worker on dispose')
const mcWorkerEntry = read('src/lib/molecular/mc-isosurface.worker.ts') || ''
assert(mcWorkerEntry.includes('set-volume') && mcWorkerEntry.includes('collectTransfers'), 'mc-isosurface.worker.ts implements resident volume & Transferable ArrayBuffer return')
const statusBarTs = read('src/components/studio/StatusBar.tsx') || ''
assert(statusBarTs.includes('useImpostorStore'), 'StatusBar.tsx displays WebGL2 Sphere Impostor status badge')
const molViewerTs = read('src/components/molecular/MolViewer.tsx') || ''
assert(molViewerTs.includes('useImpostorStore.subscribe'), 'MolViewer.tsx syncs engine on Impostor mode change')

// 5. 可选在线 Dev Server 探活
const liveIdx = process.argv.indexOf('--live')
if (liveIdx !== -1 && process.argv[liveIdx + 1]) {
  const url = process.argv[liveIdx + 1]
  try {
    const res = await fetch(url)
    assert(res.ok, `Live server reachable (${url} -> HTTP ${res.status})`)
  } catch (e) {
    assert(false, `Live server check failed (${url}): ${e.message}`)
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

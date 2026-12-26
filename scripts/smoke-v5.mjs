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
  'src/lib/molecular/mc-isosurface.worker.ts',
  'src/lib/molecular/rep-worker.ts',
  'src/lib/molecular/rep-geometry.worker.ts',
  'src/lib/molecular/__tests__/rep-worker.test.ts',
  'src/lib/molecular/__tests__/engine-submodules.test.ts',
  'src/lib/molecular/engine-map-layer.ts',
  'src/lib/molecular/engine-picking.ts',
  'src/lib/molecular/engine-capture.ts',
  'src/lib/molecular/engine-overlays.ts',
  'src/lib/molecular/engine-compute.ts',
  'src/lib/molecular/engine-recorder.ts',
  'src/lib/molecular/engine-gizmo.ts',
  'src/lib/molecular/engine-perf.ts',
  'src/lib/molecular/engine-camera.ts',
  'src/lib/molecular/engine-ensemble.ts',
  'src/lib/molecular/engine-structure-ops.ts',
  'src/lib/molecular/engine-annotations.ts',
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
assert(perfBenchTs.includes('estimateImpostorTriangleSavings') && perfBenchTs.includes('benchmarkSyntheticMarchingCubes') && perfBenchTs.includes('benchmarkMemoryChurn'), 'perf-benchmark.ts wires Sphere Impostor, Progressive MC & 20x Memory Churn guard')
const impostorTs = read('src/lib/molecular/impostor-shader.ts') || ''
const engineTs = read('src/lib/molecular/engine.ts') || ''
assert(impostorTs.includes('createCylinderImpostorMesh') && impostorTs.includes('pickCylinderImpostorRay') && engineTs.includes('shouldUseCylinderImpostor'), 'v7.2 Cylinder Impostor wired in impostor-shader.ts & engine.ts')

// 3. CLI 命令与 Agent 白名单一致性校验（含拆分后的 commands/ 子模块）
const commandsTs = (read('src/lib/molecular/commands.ts') || '') + '\n' + (read('src/lib/molecular/commands/v5-analysis.ts') || '')
const routeTs = read('src/app/api/agent/route.ts') || ''
const expectedHeads = ['locres', 'conservation', 'cxc', 'pml', 'report', 'clip', 'antibody', 'cdr', 'matrix', 'water', 'metal', 'docking', 'glycans', 'pin', 'review', 'qscore', 'workspace', 'mapfilter', 'sar', 'autoqc', 'diff', 'embed', 'traj', 'fig']
for (const h of expectedHeads) {
  assert(commandsTs.includes(`'${h}'`), `commands modules handle '${h}'`)
  assert(routeTs.includes(`'${h}'`), `route.ts KNOWN_CMD_HEADS includes '${h}'`)
}

// 4. Engine 3D 叠加层方法与 dispose 清理校验
for (const fn of ['setMutantOverlay', 'setWaterMetalOverlay', 'setDockingPoseOverlay', 'setGlycanOverlay', 'setQScoreOverlay', 'setSwipeCompare', 'setInteractiveLodEnabled', 'getGpuTelemetry', 'refreshMembrane', 'refreshStructureGeometry']) {
  assert(engineTs.includes(`${fn}(`), `engine.ts exposes ${fn}()`)
}
assert(engineTs.includes('this.overlayController.dispose()'), 'engine.ts disposes overlayController')
assert(engineTs.includes('createSphereImpostorMesh('), 'engine.ts wires WebGL2 createSphereImpostorMesh in spacefill path')
assert(engineTs.includes('syncImpostorRuntime('), 'engine.ts reports Sphere Impostor runtime state')
assert(engineTs.includes('new EngineMapLayerController('), 'engine.ts delegates density-map pipeline to EngineMapLayerController')
assert(engineTs.includes('pickAtomAtNdc('), 'engine.ts delegates ray picking to engine-picking.ts')
assert(engineTs.includes('new EngineCaptureController('), 'engine.ts delegates post-fx & capture/rayRender to EngineCaptureController')
assert(engineTs.includes('new EngineGizmoController('), 'engine.ts delegates 3D axis gizmo to EngineGizmoController')
assert(engineTs.includes('new EnginePerfController('), 'engine.ts delegates perf watchdog & dynamic LOD to EnginePerfController')
assert(engineTs.includes('new EngineCameraController('), 'engine.ts delegates camera presets, animations & rock to EngineCameraController')
assert(engineTs.includes('new EngineEnsembleController('), 'engine.ts delegates NMR ensemble animation to EngineEnsembleController')
assert(engineTs.includes('new EngineStructureOpsController('), 'engine.ts delegates symmetry, unit cell & superposition to EngineStructureOpsController')
assert(engineTs.includes('new EngineAnnotationController('), 'engine.ts delegates selection highlight, labels & measurements to EngineAnnotationController')
const pickingTs = read('src/lib/molecular/engine-picking.ts') || ''
assert(pickingTs.includes('pickSphereImpostorRay(') && pickingTs.includes('buildMeshTriangleBvh') && pickingTs.includes('raycastMeshWithBvh'), 'engine-picking.ts resolves Impostor analytical hits & high-poly BVH raycasts')
const deliveryTs = read('src/lib/molecular/delivery-bundle.ts') || ''
assert(deliveryTs.includes('cropAndQuantizeDensityMap') && deliveryTs.includes('packOfflineDeliveryV2') && deliveryTs.includes('unpackOfflineDeliveryV2') && deliveryTs.includes('encryptDeliveryPayload') && deliveryTs.includes('decryptDeliveryPayload'), 'delivery-bundle.ts supports V2 <=15MB ROI Uint8 quantized, Gzip & AES-GCM encrypted offline review bundles')
const annotOverlayTsx = read('src/components/studio/AnnotationOverlay.tsx') || ''
assert(annotOverlayTsx.includes('offlineWatermark') && annotOverlayTsx.includes('AES-GCM'), 'AnnotationOverlay.tsx renders offline read-only watermark badge with AES-GCM indicator')
const refWatchTs = read('src/lib/molecular/refinement-watch.ts') || ''
assert(refWatchTs.includes('advanceStabilityState') && refWatchTs.includes('computeRefinementDelta') && refWatchTs.includes('useRefinementWatchStore'), 'refinement-watch.ts provides live refinement folder watch, two-sample debounce & Auto-QC delta')
const statusBarTsx = read('src/components/studio/StatusBar.tsx') || ''
assert(statusBarTsx.includes('RefinementWatchBadge'), 'StatusBar.tsx renders narrow-subscribed RefinementWatchBadge')
const localCatalogTs = read('src/lib/molecular/local-catalog.ts') || ''
assert(localCatalogTs.includes('sniffPdbHeader') && localCatalogTs.includes('sniffCifHeader') && localCatalogTs.includes('sniffMrcHeader') && localCatalogTs.includes('useLocalCatalogStore'), 'local-catalog.ts provides zero-upload PDB/mmCIF/MRC header sniffing & local catalog store')
const structuresPanelTsx = read('src/components/studio/panels/StructuresPanel.tsx') || ''
assert(structuresPanelTsx.includes('LocalCatalogCard'), 'StructuresPanel.tsx mounts LocalCatalogCard without expanding 20-module analysis ceiling')
const captureTs = read('src/lib/molecular/engine-capture.ts') || ''
assert(captureTs.includes('rayRender(') && captureTs.includes('renderMainFrame('), 'engine-capture.ts owns GTAO/Edge composer & rayRender pipeline')
const overlaysCtrlTs = read('src/lib/molecular/engine-overlays.ts') || ''
assert(overlaysCtrlTs.includes('EngineOverlayController') && overlaysCtrlTs.includes('updateMembrane('), 'engine-overlays.ts owns 3D analysis overlay layers & membrane slab')
const computeCtrlTs = read('src/lib/molecular/engine-compute.ts') || ''
assert(computeCtrlTs.includes('EngineComputeController') && computeCtrlTs.includes('requestCrossBuriedSasa('), 'engine-compute.ts owns HBond & SASA/ΔSASA Web Worker orchestration')
const recorderCtrlTs = read('src/lib/molecular/engine-recorder.ts') || ''
assert(recorderCtrlTs.includes('EngineRecorderController') && recorderCtrlTs.includes('stopRecording('), 'engine-recorder.ts owns WebM canvas MediaRecorder lifecycle')
const gizmoCtrlTs = read('src/lib/molecular/engine-gizmo.ts') || ''
assert(gizmoCtrlTs.includes('EngineGizmoController') && gizmoCtrlTs.includes('axisFromPoint('), 'engine-gizmo.ts owns top-right 3D axis gizmo')
const perfCtrlTs = read('src/lib/molecular/engine-perf.ts') || ''
assert(perfCtrlTs.includes('EnginePerfController') && perfCtrlTs.includes('beginInteractiveLod('), 'engine-perf.ts owns auto-perf watchdog & interactive dynamic LOD')
const cameraCtrlTs = read('src/lib/molecular/engine-camera.ts') || ''
assert(cameraCtrlTs.includes('EngineCameraController') && cameraCtrlTs.includes('animateCameraPath(') && cameraCtrlTs.includes('stepAnimations('), 'engine-camera.ts owns camera presets, Catmull-Rom path & rock animation')
const ensembleCtrlTs = read('src/lib/molecular/engine-ensemble.ts') || ''
assert(ensembleCtrlTs.includes('EngineEnsembleController') && ensembleCtrlTs.includes('updateEnsemble('), 'engine-ensemble.ts owns NMR ensemble playback & derived cache invalidation')
const structOpsCtrlTs = read('src/lib/molecular/engine-structure-ops.ts') || ''
assert(structOpsCtrlTs.includes('EngineStructureOpsController') && structOpsCtrlTs.includes('superpose(') && structOpsCtrlTs.includes('updateSymmetry('), 'engine-structure-ops.ts owns symmetry mates, unit cell & superposition')
const annotCtrlTs = read('src/lib/molecular/engine-annotations.ts') || ''
assert(annotCtrlTs.includes('EngineAnnotationController') && annotCtrlTs.includes('updateLabels(') && annotCtrlTs.includes('previewHighlight('), 'engine-annotations.ts owns selection/preview shaders, 3D labels & measurements')
const mapLayerTs = read('src/lib/molecular/engine-map-layer.ts') || ''
assert(mapLayerTs.includes('runProgressiveMarchingCubes('), 'engine-map-layer.ts wires progressive Marching Cubes in density map path')
assert(mapLayerTs.includes('cancelPendingMcJobs('), 'engine-map-layer.ts cancels stale Marching Cubes jobs on rebuild/remove/dispose')
assert(mapLayerTs.includes('terminateMcWorker('), 'engine-map-layer.ts terminates Marching Cubes Worker on dispose')
const mcWorkerEntry = read('src/lib/molecular/mc-isosurface.worker.ts') || ''
assert(mcWorkerEntry.includes('set-volume') && mcWorkerEntry.includes('collectTransfers'), 'mc-isosurface.worker.ts implements resident volume & Transferable ArrayBuffer return')
const repWorkerTs = read('src/lib/molecular/rep-worker.ts') || ''
const repWorkerEntry = read('src/lib/molecular/rep-geometry.worker.ts') || ''
assert(repWorkerTs.includes('requestSurfaceGeometryAsync') && repWorkerTs.includes('requestCartoonGeometryAsync') && repWorkerTs.includes('buildBackboneTracePreview') && repWorkerTs.includes('buildSurfacePointPreview'), 'rep-worker.ts exports async surface/cartoon builders & first-frame previews')
assert(repWorkerEntry.includes('build-surface') && repWorkerEntry.includes('build-cartoon') && repWorkerEntry.includes('collectSurfaceTransfers'), 'rep-geometry.worker.ts builds surface & cartoon with Transferable ArrayBuffer return')
assert(engineTs.includes('requestSurfaceGeometryAsync(') && engineTs.includes('requestCartoonGeometryAsync(') && engineTs.includes('buildBackboneTracePreview(') && engineTs.includes('terminateRepWorker()'), 'engine.ts wires rep-worker, first-frame previews & dispose')
const figureGridTs = read('src/lib/molecular/figure-grid.ts') || ''
assert(figureGridTs.includes('serializeFigureRecipe') && figureGridTs.includes('rerenderAllSlots') && figureGridTs.includes('restoreSlotView') && figureGridTs.includes('setMapLook'), 'figure-grid.ts supports live camera/map recipes and batch re-rendering')
const reproLockTs = read('src/lib/molecular/repro-lock.ts') || ''
assert(reproLockTs.includes('REPRO_LOCK_SCHEMA') && reproLockTs.includes('buildReproLock') && reproLockTs.includes('verifyReproLock') && reproLockTs.includes('applyReproLock') && reproLockTs.includes('buildMethodsParameterTable'), 'repro-lock.ts implements .mvlock.json SHA-256 lockfile & Methods table generator')
const figureGridSectionTsx = read('src/components/studio/panels/FigureGridSection.tsx') || ''
assert(figureGridSectionTsx.includes('useReproLockStore') && figureGridSectionTsx.includes('buildMethodsParameterTable'), 'FigureGridSection.tsx mounts .mvlock.json & Methods parameter table UI without expanding 20-module ceiling')
assert(refWatchTs.includes('evaluateRedlineBreaches') && refWatchTs.includes('extractRegressedQueue') && refWatchTs.includes('buildCootRefinementScript') && refWatchTs.includes('buildChimeraXRefinementScript') && refWatchTs.includes('evaluateRefinementConvergence') && refWatchTs.includes('flyToRegressedResidue'), 'refinement-watch.ts implements v7.7 Refinement Action Loop (redlines, fly-to 12A carve, Coot/ChimeraX export, convergence)')
const statusBarTs = read('src/components/studio/StatusBar.tsx') || ''
assert(statusBarTs.includes('useImpostorStore') && statusBarTs.includes('useRepWorkerStore') && statusBarTs.includes('hasRedlineAlert') && statusBarTs.includes('Ready for Deposition'), 'StatusBar.tsx displays Impostor, rep-worker, redline pulse & Ready-for-Deposition badges')
const reviewSectionTsx = read('src/components/studio/panels/ReviewSection.tsx') || ''
assert(reviewSectionTsx.includes('buildCootRefinementScript') && reviewSectionTsx.includes('buildChimeraXRefinementScript') && reviewSectionTsx.includes('flyToRegressedResidue'), 'ReviewSection.tsx mounts Refinement Action Loop fly-to queue and Coot/ChimeraX export')
const v5CmdTs = read('src/lib/molecular/commands/v5-analysis.ts') || ''
assert(v5CmdTs.includes("cmd === 'lock'") && v5CmdTs.includes("arg1 === 'redline'") && v5CmdTs.includes("arg1 === 'converge'"), 'v5-analysis.ts exposes lock/methods and watch Action Loop CLI commands')
const agentRouteTs = read('src/app/api/agent/route.ts') || ''
const agentRunnerTs = read('src/lib/molecular/agent/runner.ts') || ''
assert(agentRouteTs.includes("'lock'") && agentRouteTs.includes("'watch'") && agentRunnerTs.includes("'lock'") && agentRunnerTs.includes("'watch'"), 'Agent route KNOWN_CMD_HEADS and runner AUTO_PREFIXES include lock & watch parity')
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

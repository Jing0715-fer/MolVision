# Changelog

All notable changes to **MolVision** are documented in this file.

## [7.6.0] — 2026-12-25

Delivers the **Zero-Upload Local Structure Catalog** (`local-catalog.ts`, `LocalCatalogCard.tsx`, `StructuresPanel.tsx`, `commands/v5-analysis.ts`) — zero extra npm dependencies, holding the 20-module analysis ceiling: recursively scans local PDB / mmCIF / MRC folders via the **File System Access API** (with `<input webkitdirectory>` non-Chromium fallback) using fast header-only sniffing (title, method, resolution, chains, non-solvent ligands, first-model atom counts, and 1024-byte MRC dims/voxel size), supports instant multi-facet filtering & sorting, and enables 1-click batch loading into **3D Viewport**, **RMSD Matrix**, **MedChem SAR**, or **3D Revision Diff**.

### Zero-Upload Local Structure Catalog (v7.6 Phase 1 & Phase 2)
- **Fast Header Sniffers & Local Catalog Store (`local-catalog.ts`, `local-catalog.test.ts`)**: adds pure-TS `sniffPdbHeader`, `sniffCifHeader` (multi-line titles, `_em_3d_reconstruction.resolution` / `_refine.ls_d_res_high` precedence, first-model `_atom_site` scan), `sniffMrcHeader` (1024-byte little/big-endian header parsing), `filterAndSortCatalog`, `collectCatalogFacets`, and `useLocalCatalogStore` (depth-bounded recursive directory indexing, hidden/temp file exclusion, `indexFileList` fallback, 8-item selection cap, and downstream `loadSelected('viewport' | 'rmsd' | 'sar' | 'diff')` workflow dispatch).
- **Structures Panel UI, `catalog` CLI & Regression Fix (`LocalCatalogCard.tsx`, `StructuresPanel.tsx`, `commands/v5-analysis.ts`, `smoke-v5.mjs`, `engine-submodules.test.ts`)**: mounts collapsible dual-theme `zh`/`en` `<LocalCatalogCard />` in `StructuresPanel` (empty & active states) with search, kind/resolution/sort controls, clickable ligand facet chips, and batch Load/RMSD/SAR/Diff bar; adds `catalog [status|filter|ligand|res|sort|reset|clear]` CLI commands and smoke guards; aligns `EngineCameraController` method calls in `engine-submodules.test.ts` (`animateCameraTo` / `isFlying` / `cancelAnimations`).

## [7.5.0] — 2026-12-25

Delivers **Local Refinement Folder Live Watch** powered by the native **File System Access API** — zero extra npm dependencies, holding the 20-module analysis ceiling: monitors local Phenix / Coot / CryoSPARC refinement output folders in read-only mode, guards against partial writes with a two-sample stability state machine, automatically triggers `Base → Head` **3D Revision Diff + Auto-QC Delta**, enforces sliding-window VRAM eviction, and exposes a narrow-subscribed `StatusBar` pulse badge, Review panel controls, and `watch` CLI commands.

### Local Refinement Folder Live Watch (v7.5 Phase 1 & Phase 2)
- **Live Watch Engine & Stability Debounce (`refinement-watch.ts`, `refinement-watch.test.ts`)**: adds read-only `showDirectoryPicker` polling with two-sample `(size, lastModified)` stability debounce (`advanceStabilityState`), natural filename ordering (`refine_2.pdb < refine_10.pdb`), automatic `Base → Head` 3D Revision Diff + Auto-QC Delta (`computeRefinementDelta`), sliding-window VRAM eviction protecting active Base/Head (`computeEvictableStructureIds`), and `ingestManualCycle` fallback for non-Chromium browsers.
- **StatusBar Pulse Badge, Review Panel & CLI (`StatusBar.tsx`, `ReviewSection.tsx`, `commands/v5-analysis.ts`, `smoke-v5.mjs`)**: adds narrow-subscribed `<RefinementWatchBadge />` (zero re-renders when idle; click to pause/resume), compact Watch Folder + `+ Cycle` controls and clickable 4-cycle Delta mini-timeline in `ReviewSection`, `watch [status|pause|resume|stop|interval <1-10s>|retain <2-10>|clear]` CLI commands, and full unit test + smoke-guard coverage.

## [7.4.0] — 2026-12-25

Delivers **Zero-Dependency Triangle BVH Picking Acceleration** for high-poly surfaces/cartoons and the **≤15 MB Encrypted Offline 3D Review Bundle (`MolVisionDeliveryV2`)** — zero extra npm dependencies, holding the 20-module analysis ceiling: adds flat-`TypedArray` BVH raycasting (>90% triangle pruning) with `WeakMap` auto-GC caching, ROI sub-volume Uint8 density quantization ($\le 0.06\sigma$ step) + native Web Streams Gzip compression + optional Web Crypto `PBKDF2-SHA256`/`AES-GCM-256` encryption, an unobtrusive offline read-only viewport watermark badge, and full CLI support (`delivery export` / `review deliver-v2` / `delivery status`).

### High-Poly Surface/Cartoon BVH Picking Acceleration (v7.4-A)
- **Zero-Dependency Flat-TypedArray Triangle BVH (`engine-picking.ts`, `engine-submodules.test.ts`, `smoke-v5.mjs`)**: builds a flat-buffer midpoint BVH (`bounds`, `leftOrStart`, `rightChild`, `leafCount`, `triOrder`; `BVH_TRIANGLE_THRESHOLD = 2000`, `BVH_LEAF_MAX_TRIS = 16`, `BVH_MAX_DEPTH = 28`) lazily cached per `BufferGeometry` via `WeakMap` (auto-GC on `geo.dispose()`). Traverses nearest-child-first with a 64-slot `Int32Array` stack, Kay–Kajiya slab AABB pruning, and double-sided Möller–Trumbore intersection supporting arbitrary translation, rotation, and non-uniform scaling across indexed & non-indexed meshes (>90% triangle pruning in unit tests).

### ≤15 MB Offline 3D Review Bundle V2 & AES-GCM Encryption (v7.4-B)
- **ROI Sub-Volume Uint8 Quantization + Native Gzip + Web Crypto AES-GCM-256 (`delivery-bundle.ts`, `ReviewSection.tsx`, `AnnotationOverlay.tsx`, `commands/v5-analysis.ts`, `delivery-bundle.test.ts`, `smoke-v5.mjs`)**: embeds PDB/mmCIF coordinates (`textRegistry`), crops active Cryo-EM/X-ray density maps around 3D pin/selection anchors ($12\text{ \AA}$ default padding via `orthoMatrix(cell).oi`), quantizes $[-3\sigma, +12\sigma]$ to `Uint8Array` ($\le 0.06\sigma$ step) with automatic voxel-cap striding, compresses via native `CompressionStream('gzip')` under a hard `15 MB` budget (with 1-pass auto-stride retry), and supports optional `PBKDF2-SHA256` (210k iterations) + `AES-GCM-256` (`MV2E` binary header) encryption with inline password export/unlock UI, dual-theme bottom-left offline read-only watermark badge, and CLI commands (`delivery export [pass=...] [watermark=...] [radius=...] [nomap]`, `review deliver-v2`, `delivery status`).

## [7.3.0] — 2026-12-25

Delivers the **Zero-Wait First Frame & Background Geometry Pipeline** — zero extra npm dependencies, holding the 20-module analysis ceiling: offloads heavy **Gaussian Molecular Surface & large-complex Cartoon/Putty** mesh construction to a dedicated **Web Worker with `Transferable ArrayBuffer` zero-copy return**, mounts **instant `<2ms` Cα/P backbone-trace & strided Sphere-Impostor envelope first-frame previews** with a narrow-subscribed `StatusBar` pulse badge, and locks in **behavioral unit tests across core `engine-*.ts` submodules plus a 20× load/dispose VRAM leak guard**.

### Background Representation Geometry Web Worker (v7.3 Phase 1)
- **Zero-Copy Surface & Cartoon/Putty Worker (`rep-geometry.worker.ts`, `rep-worker.ts`, `representations.ts`, `engine.ts`, `rep-worker.test.ts`, `smoke-v5.mjs`)**: extracts pure-CPU `computeSurfaceBuffers` with exact vertex-count buffer slicing (cutting VRAM overhead vs. fixed 400k-triangle pre-allocation); runs `surface` (≥ 400 atoms) and `cartoon`/`putty` (≥ 6,000 atoms) geometry builds in a Next.js Module Worker with `Transferable ArrayBuffer` zero-copy return (`positions`, `normals`, `colors`, `aResIndex`, `indices`), per-`repKey` monotonic `jobId` cancellation, non-detaching `.slice()` inputs, `cancelRepWorkerKey`/`cancelRepWorkerStructure`/`terminateRepWorker` lifecycle wiring, and seamless main-thread fallback in SSR/Node/restricted environments.

### Progressive Zero-Wait First-Frame Previews (v7.3 Phase 2)
- **Instant Backbone Trace & Volumetric Envelope Previews (`rep-worker.ts`, `engine.ts`, `StatusBar.tsx`, `rep-worker.test.ts`, `smoke-v5.mjs`)**: adds `buildBackboneTracePreview` (single-draw-call `Cα`/`P` trace for large `cartoon`/`putty`) and `buildSurfacePointPreview` (strided single-draw-call WebGL2 Sphere Impostor / Points envelope for `surface`), mounting immediately with clipping-plane sync and hot-swapping cleanly upon Worker completion (`preview.dispose()`); adds narrow-subscribed `useRepWorkerStore` and `<RepWorkerBadge />` in `StatusBar` (zero re-renders when idle, dual-theme & `zh`/`en` i18n).

### Submodule Behavioral Unit Tests & 20× Memory Leak Guard (v7.3 Phase 3)
- **Core Controller Behavioral Tests & Memory Churn Benchmark (`engine-submodules.test.ts`, `perf-benchmark.ts`, `smoke-v5.mjs`)**: adds behavioral unit tests covering `EngineCameraController` (state round-trip, bookmark flights, Catmull-Rom paths & cancel counter), `engine-picking.ts` (hidden-rep filtering, Sphere + Cylinder Impostor analytical ray picking & rect box selection), `engine-structure-ops.ts` (`cloneGroupShallowUserData` circular `enginePick` safety), and `EngineAnnotationController` (selection overlay & preview dim/restore); adds `benchmarkMemoryChurn(20)` (`Δgeo=0, Δtex=0`) wired into `runLiveWebglBenchmark` and `buildBenchmarkMarkdown`.

## [7.2.0] — 2026-12-25

Completes **Figure Composer 2.0 Live Recipes**, extends **WebGL2 GLSL3 Instanced Impostors** from spacefill spheres to **`sticks` & `ballstick` covalent-bond cylinders**, and finishes a **9-cut architectural modularization of `engine.ts`** (7,700+ → 2,776 lines across 12 focused controller modules) — zero extra npm dependencies, holding the 20-module analysis ceiling.

### Figure Composer 2.0 Live Recipes (v7.2-A)
- **Live Camera Recipes & Batch Re-Render (`figure-grid.ts`, `FigureGridSection.tsx`, `commands/v5-analysis.ts`, `figure-grid.test.ts`, `smoke-v5.mjs`)**: attaches live camera/scene recipes to 3D figure slots (`serializeFigureRecipe`, `restoreSlotView`, `rerenderAllSlots`), supports JSON recipe import/export, 1-click slot view restoration, and batch re-rendering of all 3D slots after style/lighting tweaks (`fig [recipe|restore|rerender]`).

### WebGL2 Instanced Cylinder Impostor for Sticks & Ball-and-Stick (v7.2-B)
- **GLSL3 Analytical Ray-Cylinder Impostors (`impostor-shader.ts`, `engine-picking.ts`, `engine.ts`, `StatusBar.tsx`, `commands.ts`, `v7-perf.test.ts`, `smoke-v5.mjs`)**: implements `createCylinderImpostorMesh`, `pickCylinderImpostorRay`, and `shouldUseCylinderImpostor` using `InstancedBufferGeometry` + GLSL ES 3.00 analytical ray-cylinder intersection with two-tone half-bond coloring, exact `gl_FragDepth`, view-space clip-plane sync, analytical ray picking, and live `StatusBar` telemetry alongside Sphere Impostors.

### `engine.ts` 12-Submodule Architectural Decomposition (v7.2-C)
- **9-Cut Progressive Modularization (`engine.ts`, `engine-*.ts`, `smoke-v5.mjs`)**: trims `src/lib/molecular/engine.ts` from 7,700+ lines to **2,776 lines** by extracting 12 cohesive controllers with strict TypeScript host-context interfaces and full `dispose()` lifecycle hygiene: `engine-map-layer.ts` (density maps & progressive MC), `engine-picking.ts` (ray/box/impostor picking), `engine-capture.ts` (GTAO/Outline composer, HD PNG & `rayRender`), `engine-overlays.ts` (3D analysis overlays & membrane slab), `engine-compute.ts` (H-bond & SASA/ΔSASA Web Workers), `engine-recorder.ts` (WebM MediaRecorder), `engine-gizmo.ts` (top-right 3D axis gizmo), `engine-perf.ts` (auto-perf watchdog & dynamic LOD), `engine-camera.ts` (camera presets, Catmull-Rom paths & rock animation), `engine-ensemble.ts` (NMR ensemble playback), `engine-structure-ops.ts` (symmetry mates, unit cell & superposition), and `engine-annotations.ts` (selection/preview highlight shaders, 3D labels, measurements & pick markers).

## [7.1.0] — 2026-12-25

Upgrades MolVision's large-complex and large-volume rendering pipeline from standalone engines to **live production WebGL2 & background Web Worker execution** — zero extra npm dependencies, zero UI bloat (holding the 20-module ceiling): wires **WebGL2 Instanced Sphere Impostors** into live `spacefill`/`vdw` rendering with analytical ray picking & `StatusBar` telemetry, connects **Progressive Async Marching Cubes** to live density-map contours, and offloads Marching Cubes into a **true background Web Worker with resident volume caching and `Transferable ArrayBuffer` zero-copy return**.

### True Background Marching Cubes Web Worker (v7.1.0)
- **Resident-Volume Worker & Zero-Copy Transfer (`mc-isosurface.worker.ts`, `mc-worker.ts`, `engine.ts`, `v7-perf.test.ts`, `smoke-v5.mjs`)**: adds a Next.js bundled module worker (`mc-isosurface.worker.ts`) that caches a `volumeKey`-deduplicated copy (`data.slice()`) of the active density grid so main-thread `l.grid` is never detached; σ-slider drags send lightweight `extract` messages only, executing Coarse (`stride=2`) → Fine (`stride=1`) two-pass extraction with automatic `retryMaxTriangles` expansion off the main thread and returning `positions.buffer` / `normals.buffer` via `Transferable[]` zero-copy; wires `clearMcWorkerVolume` into `removeDensityMap()` and `terminateMcWorker` into `dispose()`, with seamless main-thread fallback in SSR/Node/restricted environments and Mock Worker unit tests.

### Live Engine Wiring: Sphere Impostor & Progressive Density Maps (v7.0.1 – v7.0.2)
- **Live Spacefill/vdW Sphere Impostors (`engine.ts`, `impostor-shader.ts`, `MolViewer.tsx`, `StatusBar.tsx`, `v7-perf.test.ts`, `smoke-v5.mjs`)**: wires `createSphereImpostorMesh`, `pickSphereImpostorRay`, slab clip-plane uniform sync, and specular toggle directly into `engine.ts` `spacefill` rendering (`auto` ≥ 25k atoms, or `perf impostor on|off`), syncing live active atom counts to `useImpostorStore` and surfacing a real-time `Impostor` badge in `StatusBar`.
- **Live Progressive Density-Map Contours (`engine.ts`, `mc-worker.ts`, `v7-perf.test.ts`, `smoke-v5.mjs`)**: replaces synchronous `rebuildMapMesh()` extraction with `runProgressiveMarchingCubes` and `runProgressiveMarchingCubesBatch` (single, dual-contour, and Fo−Fc difference maps under one shared `jobId`), guarded by monotonic `mapRebuildSeq` stale-job cancellation across rapid σ-slider drags, `removeDensityMap()`, and `dispose()`.

## [7.0.0] — 2026-12-25

Hardens MolVision into a **scientifically calibrated, cross-platform 3D visualization & sign-off backbone** with zero new npm dependencies and zero UI panel bloat (holding the 20-module ceiling): adds **Pintilie resolution-adaptive Auto-QC calibration & membrane/LocRes OOD guards**, upgrades **`molvision-bridge/v1` with cross-port loopback allowlist & `READY` capabilities handshake**, and introduces **WebGL2 GLSL3 Instanced Sphere Impostors** plus **Progressive Async Marching Cubes** for 100k-atom & large-volume responsiveness.

### Resolution-Adaptive Scientific Calibration & OOD Guards (v7.0-A)
- **Pintilie Q-score Calibration & OOD Guard Engine (`qc-calibration.ts`, `auto-qc.ts`, `qc-calibration.test.ts`, `ReviewSection.tsx`, `commands/v5-analysis.ts`, `smoke-v5.mjs`)**: replaces fixed Cryo-EM Q-score cutoffs with a strictly monotonic Pintilie (2020) resolution-adaptive curve (`expectedQScoreForResolution`, 1.2–8.0 Å) and `computeAdaptiveThresholds` (exact v6.1 legacy fallback when resolution is unavailable); adds membrane micelle/headgroup belt attenuation (`attenuateMembraneBeltIssue`) and local-resolution loop guards (`adjustIssueForLocalResolution`) with structured `OodWarningCode` badges; surfaces compact resolution/regime controls and calibration pills inside the existing Auto-QC preflight bar and extends `autoqc cryoem [res=3.8] [membrane|soluble]` CLI.

### Cross-Port Loopback Bridge, Calibration Forwarding & Capabilities Handshake (v7.0-B)
- **Bridge v1 & Host SDK Hardening (`bridge.ts`, `bridge-client.ts`, `public/molvision-embed-sdk.js`, `bridge.test.ts`, `embed-sdk.test.ts`, `smoke-v5.mjs`)**: adds `isBridgeOriginAllowed` with default cross-port loopback support (`localhost` / `127.0.0.1` / `[::1]`) plus `NEXT_PUBLIC_BRIDGE_ALLOWED_ORIGINS` production allowlist; emits `BRIDGE_CAPABILITIES` in `READY` handshakes and exposes `getCapabilities()` / `onReady(caps)` in both TS and UMD host SDKs; forwards `resolutionA` and `regime` across URL `?res=&regime=`, `MolVisionBundleV1`, and `RUN_AUTO_QC`; aligns `public/molvision-embed-sdk.js` inbound commands to flat protocol fields while retaining legacy `payload` unwrap fallback.

### WebGL2 Instanced Sphere Impostor & Progressive Async Marching Cubes (v7.0-C)
- **GLSL3 Billboard Sphere Impostor (`impostor-shader.ts`, `v7-perf.test.ts`)**: implements `InstancedBufferGeometry` + GLSL ES 3.00 analytical ray-sphere intersection with exact `gl_FragDepth` depth-writing, Blinn-Phong/hemisphere shading, and view-space clip-plane support, reducing 100k-atom sphere geometry from >35M triangles to 200k (>98.5% reduction) with auto-threshold (`25,000` atoms) and VRAM savings estimation.
- **Progressive Async Isosurface Scheduler & Benchmark Integration (`mc-worker.ts`, `perf-benchmark.ts`, `commands.ts`, `v7-perf.test.ts`, `smoke-v5.mjs`)**: introduces two-pass Coarse (`stride=2`) → Fine (`stride=1`) progressive Marching Cubes (`runProgressiveMarchingCubes`) with monotonic `jobId` cancellation (`cancelPendingMcJobs`) for stale slider drags; wires `impostorEstimate` and `isosurfaceBench` into `PerfBenchmarkReport` / `buildBenchmarkMarkdown` and adds `perf impostor [auto|on|off]` & `perf iso [dim]` CLI commands.

## [6.7.0] — 2026-12-24

Adds an **offline deterministic 50k–100k atom WebGL2 performance benchmark harness (`perf bench`)** with automated LOD ON vs. LOD OFF telemetry and pass/fail gates, plus a **zero-dependency drop-in host SDK (`public/molvision-embed-sdk.js`)** and **upstream platform integration guide** for Target-Eval-Web, VS-Platform, and SMART-L4.

### Large-Complex 50k–100k Atom WebGL2 Benchmark Harness (v6.7-A)
- **Synthetic Complex Generator & Live Benchmark Runner (`perf-benchmark.ts`, `perf-benchmark.test.ts`, `commands.ts`, `public/perf-bench.html`, `smoke-v5.mjs`)**: deterministically synthesizes 10k / 50k / 100k-atom multi-chain α-helical assemblies (`generateSyntheticComplex`) with valid covalent/peptide bonds for offline stress testing; runs automated orbital-rotation sampling comparing interactive LOD ON vs. OFF (`meanFps`, `minFps`, `p95FrameMs`, `drawCalls`, `triangles`, `geometries`, `textures`, `jsHeapMB`, and `lodSpeedup`) against tier gates (10k ≥ 45 / 50k ≥ 30 / 100k ≥ 20 FPS); adds `perf bench [10k|50k|100k|export]` CLI with Markdown scorecard export and ships `public/perf-bench.html`.

### Zero-Dep Drop-In Host SDK & Upstream Integration Guide (v6.7-B)
- **Standalone UMD/CommonJS Host SDK & Guide (`public/molvision-embed-sdk.js`, `docs/upstream-integration-guide.md`, `embed-sdk.test.ts`, `smoke-v5.mjs`)**: ships a zero-dep drop-in browser/CommonJS script (`window.MolVisionSDK`) exposing `buildEmbedCardUrl`, `buildEmbedIframeSnippet`, `buildBridgeLaunchUrl`, 1-line DOM `mountEmbedCard`, and strict-origin `createMolVisionBridge`; documents Target-Eval-Web `?embed=card` embedding, VS-Platform / SMART-L4 bidirectional `molvision-bridge/v1` receipt wiring, security/CSP checklist, and benchmark acceptance thresholds.

## [6.6.0] — 2026-12-24

Adds **Figure Composer 2.0 (`fig`)**, a lightweight multi-panel scientific figure grid builder supporting 4 journal-ready presets (`2x2`, `1+2`, `1x3`, `2x1`), multi-viewport 2× 3D snapshots, direct chart ingestion (3DVA trajectory / 2D LigPlot / AF3 PAE), unified `A/B/C/D` panel labels, and **300 DPI PNG / vector SVG** export — still with zero extra npm dependencies.

### Multi-Panel Figure Grid Engine & Composer Panel (v6.6-A)
- **Journal Grid Layout & 300 DPI Export Engine (`figure-grid.ts`, `figure-grid.test.ts`)**: defines 4 non-overlapping publication layouts (`2x2`, `1+2`, `1x3`, `2x1`), computes exact double-column (180 mm → 2126 px) and single-column (89 mm) 300 DPI dimensions (`computeDpiPixelSize`), renders unified `A/B/C/D` corner/badge labels, optional scale bar pills, and wrapped footnotes in `buildFigureGridSvg`, rasterizes 300 DPI PNGs via native Canvas (`exportFigureGridPng`), and exposes `useFigureGridStore` with 2× viewport capture, chart attachment, slot swapping, and 1-click **3DVA Auto-Fill**.
- **Composer Panel & Presets (`FigureGridSection.tsx`, `AnalysisPanel.tsx`, `workspace-preset.ts`)**: registers module #20 (`figureGrid`) across all 4 workspace presets (`Full Studio`, `Cryo-EM QC`, `MedChem SAR`, `Antibody`) with per-slot thumbnail previews, inline captions, Snap 3D / 3DVA / LigPlot / PAE triggers, slot swap/clear controls, and 1-click **300 DPI PNG** & **Vector SVG** export.

### `fig` CLI, Cross-Module Push & Smoke Guard (v6.6-B)
- **`fig` CLI & Cross-Module Integration (`commands/v5-analysis.ts`, `route.ts`, `TrajectorySection.tsx`, `RevisionDiffSection.tsx`, `smoke-v5.mjs`)**: registers `fig [layout|snap|chart|export|clear]` in CLI & Agent whitelist, adds 1-click **Send to Figure** (`入组图`) buttons to both `TrajectorySection` (3DVA curves) and `RevisionDiffSection` (live 2× Diff/Swipe viewport snapshots), and extends `smoke-v5.mjs` to guard `figure-grid.ts`, `FigureGridSection.tsx`, `AnalysisPanel` mount, and `fig` command head.

## [6.5.0] — 2026-12-24

Adds a **3DVA / Conformational Ensemble Time-Series Workbench (`traj`)** with synchronized interactive curves, automatic gate/hinge discovery, inter-chain contact tracking, 1-click keyframe 3D Review pins, and publication SVG/CSV export — still with zero extra npm dependencies.

### Deterministic 3DVA Trajectory Engine & Interactive Time-Series Panel (v6.5-A)
- **Trajectory Analytics & Auto-Gate Discovery (`trajectory-analysis.ts`, `trajectory-analysis.test.ts`)**: computes per-frame Cα RMSD, Radius of Gyration ($R_g$), per-residue RMSF, Top-3 non-redundant high-amplitude gate/hinge residue pairs (`Auto-Gate`), custom residue-pair distance monitors (`A:142` / `B:85` / `A:142@CA`), multi-chain interface contact time-series ($N_c(t)$ at 8.0 Å / 4.5 Å), deduplicated auto-keyframes (`Start`, `Peak RMSD`, `Peak Opening`, `Min Contacts`, `End`), plus light/dark vector SVG and per-frame CSV export.
- **Bidirectional 3D Scrubbing Panel & Presets (`TrajectorySection.tsx`, `AnalysisPanel.tsx`, `workspace-preset.ts`)**: registers module #19 (`trajectory`) in `Full Studio` and `Cryo-EM QC` presets; renders an interactive SVG chart (`RMSD / Rg`, `Gate Dist`, `Contacts`) with a live playhead synced to `useEnsembleStore.frame` where clicking or dragging along the curve scrubs the 3D conformation in real time, plus 1-click keyframe jump and 3D Review Pin creation.

### EnsembleBar Live Telemetry, `traj` CLI & Figure Composer Integration (v6.5-B)
- **Playback Bar Telemetry & 1-Click Frame Pin (`EnsembleBar.tsx`)**: displays live per-frame Cα RMSD & primary gate distance badge alongside a 1-click **Pin Current Frame** button without affecting 60fps playback.
- **`traj` CLI, Figure Composer Panel B & Smoke Guard (`commands/v5-analysis.ts`, `route.ts`, `figure-composer.ts`, `smoke-v5.mjs`)**: adds `traj [analyze|dist|frame|pin|export]` to CLI & Agent whitelist, adds an optional `trajectory` curve channel to `figure-composer.ts` Panel B for publication 4-panel SVGs, and extends `smoke-v5.mjs` to guard the new files, panel mount, and `traj` command head.

## [6.4.0] — 2026-12-24

Adds a **minimalist embeddable 3D card mode (`?embed=card`)** so external scientific reports, LIMS dashboards, Target-Eval detail pages, and notebooks can embed live interactive 3D MolVision viewports and Base A | Head B swipe-curtain comparisons with a single `<iframe>` — still with zero extra npm dependencies.

### Minimalist Embeddable 3D Card Shell & URL Direct Launch (v6.4-A)
- **URL Bootstrap & Full-Bleed Card Shell (`embed-mode.ts`, `EmbedCardOverlay.tsx`, `page.tsx`, `embed-mode.test.ts`, `smoke-v5.mjs`)**: parses `?embed=card` alongside `&pdb=`, `&head=`, `&swipe=1`, `&spin=1`, `&caption=`, `&bg=light|dark`, and `&hidehud=1`; hides all studio chrome (`Toolbar`, `LeftPanel`, `SequenceBar`, `StatusBar`, `ConsoleBar`, `AgentPanel`, `WelcomeScreen`) in card mode and renders a compact bottom overlay with caption/atom/RMSD/QC badges plus 4 quick controls (**Reset View**, **Spin**, **Swipe A|B**, **Open Full Studio**).

### One-Click `<iframe>` Embed Snippets, CLI & Multi-Card Demo (v6.4-B)
- **Host SDK Snippet Builders, CLI & Report Demo (`bridge-client.ts`, `RevisionDiffSection.tsx`, `commands/v5-analysis.ts`, `route.ts`, `public/embed-card-demo.html`)**: adds `buildEmbedCardUrl` and `buildEmbedIframeSnippet` to `bridge-client.ts`, adds a 1-click **Copy 3D Swipe `<iframe>`** button in `RevisionDiffSection`, registers `embed [card|studio|copy]` in CLI & Agent whitelist, and ships `public/embed-card-demo.html` demonstrating side-by-side single-structure and dual-revision swipe 3D cards.

## [6.3.0] — 2026-12-24

Hardens WebGL2 interactivity for **large Cryo-EM complexes (≥30k–80k atoms) & dual-pass Swipe Compare** with dynamic interactive LOD and GPU telemetry, adds **1-click read-only 3D Review Delivery Bundles (`.molvision-delivery.json`) with expert sign-off receipts**, and upgrades **`molvision-bridge/v1`** with dual-revision PR Diff / sign-off receipts plus a **zero-dep typed host SDK (`bridge-client.ts`)**.

### Large-Complex WebGL2 Interactive LOD & GPU Telemetry (v6.3-A)
- **Interactive Dynamic LOD & Map Downsampling (`perf-lod.ts`, `perf-store.ts`, `engine.ts`, `StatusBar.tsx`, `commands.ts`, `perf-lod.test.ts`, `smoke-v5.mjs`)**: automatically bypasses post-processing (`SSAO`/`Outline`, keeping `EffectComposer` warm) and caps pixel ratio (`1.0` for ≥30k atoms or Swipe dual-pass, `0.75` for ≥80k atoms) while dragging/zooming, restoring full fidelity 150ms after release without mutating saved user settings; wraps `marchingCubes` with `marchingCubesLod` (`stride=2` coarse preview for >4M-voxel maps while dragging); exposes `setInteractiveLodEnabled`, `getGpuTelemetry`, a status-bar `LOD` badge, and `perf lod [on|off]` + enriched `perf status`.

### One-Click Read-Only 3D Review Delivery Bundle & Sign-Off (v6.3-B)
- **Self-Contained Delivery Bundle & Sign-Off Receipts (`delivery-bundle.ts`, `AnnotationOverlay.tsx`, `share-link.ts`, `ReviewSection.tsx`, `assessment-report.ts`, `commands/v5-analysis.ts`, `delivery-bundle.test.ts`)**: bundles Auto-QC receipts, 3D Revision Diff hunks/approvals, and 3D Review pins into `.molvision-delivery.json` (`review deliver` / `diff deliver` / `Deliver` button; auto-detected on import); supports `?mode=review&readonly=1` read-only review mode with an inline **Sign Off** popover (`Approve` / `Request Changes` + downloadable `.molvision-signoff.json`); upgrades offline HTML assessment reports with Auto-QC Gate, 3D Revision Diff, and Review/Sign-Off sections.

### Upstream Platform Bridge Dual-Revision Diff & Host SDK (v6.3-C)
- **Bridge v1 PR Diff, Sign-Off Events & Typed Host SDK (`bridge.ts`, `bridge-client.ts`, `public/bridge-demo.html`, `bridge.test.ts`, `smoke-v5.mjs`)**: extends `MolVisionBundleV1` with `headReceptor`, `autoDiff`, `autoSwipe`, and `readOnly`; adds inbound `RUN_DIFF` & `SET_SWIPE` and outbound `DIFF_COMPLETED` & `REVIEW_SIGNED_OFF`; ships zero-dep `createMolVisionBridge` + `buildBridgeLaunchUrl` host SDK and upgrades `public/bridge-demo.html` with 1-click dual-revision PR Diff + Swipe & live sign-off receipt cards.

## [6.2.0] — 2026-12-24

Adds a **GitHub PR-style 3D Revision Diff workbench (`diff`)** for comparing two structure revisions (**Base A vs. Head B**) with residue-level regressed/fixed/moved hunks, plus a **single-WebGL-context `setScissor` 3D Swipe Curtain** for interactive horizontal split-screen inspection — still with zero extra npm dependencies.

### Deterministic 3D Revision Diff Engine & PR Review Panel (v6.2-A)
- **Dual-Version Diff & Hunk Aggregation (`revision-diff.ts`, `revision-diff.test.ts`)**: superposes Head onto Base via Horn-Kabsch alignment, computes per-residue Cα shift, heavy-atom max shift, ΔB-factor, clash delta, and Ramachandran transition, classifies residues into `regressed | fixed | moved | unchanged`, merges adjacent residues into reviewable hunks, and verifies classification & hunk merging via `bun test`.
- **PR-Style Review Panel, Presets & CLI (`RevisionDiffSection.tsx`, `AnalysisPanel.tsx`, `workspace-preset.ts`, `commands/v5-analysis.ts`, `route.ts`, `smoke-v5.mjs`)**: renders 4-metric delta KPIs (`Cα RMSD`, `Clashscore`, `Rama Outliers`, `Approved`), A/B Blink toggles (`Overlay / Base / Head`), hunk category filters, 1-click 3D focus, hunk approval tracking, 1-click **Pin to Draft Review**, JSON report export, integration into `cryoem` and `medchem` presets (18 modules total), and `diff [clear|blink|export]` CLI + Agent whitelist.

### Single-Context 3D Swipe Curtain Compare (v6.2-B)
- **Dual-Pass `setScissor` Engine & Draggable Curtain (`engine.ts`, `SwipeCurtainOverlay.tsx`, `page.tsx`, `revision-diff.ts`, `RevisionDiffSection.tsx`, `commands/v5-analysis.ts`, `smoke-v5.mjs`)**: adds `setSwipeCompare(cfg | null)` and dual-pass `setScissor` left/right Base A vs. Head B rendering sharing one WebGL2 context and camera, mounts a draggable `Base (A) | Head (B)` curtain divider with exit pill over the 3D viewport, adds the **Swipe A|B** toggle to `RevisionDiffSection`, wires `diff swipe [on|off|0-100]`, and adds `SwipeCurtainOverlay.tsx` + `setSwipeCompare` checks to `smoke-v5.mjs`.

## [6.1.0] — 2026-12-24

Adds a **zero-backend deterministic Auto-QC preflight engine (`autoqc`)** with **Top-5 Draft 3D evidence pins**, extends **`molvision-bridge/v1`** with `?autoqc=` / `RUN_AUTO_QC` / `AUTO_QC_COMPLETED` bidirectional receipts, and adds **automatic `.sdf` SD-tag activity extraction (`IC50` / `pIC50` / `DockingScore`)** for the MedChem SAR workbench plus an **opt-in AI suggestion draft** button — still with zero extra npm dependencies.

### Deterministic Auto-QC & Draft 3D Evidence Pins (v6.1-A)
- **Draft Review Pins & Human Confirmation (`annotations.ts`, `ReviewSection.tsx`, `AnnotationOverlay.tsx`)**: adds `draft?: boolean`, `source?: 'manual' | 'autoqc' | 'ai-draft'`, `metrics`, `addDraftPinAt`, `promoteDraft`, and `clearAutoQcDrafts` (backward-compatible with `localStorage` and `.molvision-review.json`); renders dashed `D#` 3D pin badges and a 1-click **Confirm** button so Auto-QC findings never auto-sign-off.
- **Zero-Backend Auto-QC Orchestrator (`auto-qc.ts`, `commands/v5-analysis.ts`, `route.ts`, `auto-qc.test.ts`, `smoke-v5.mjs`)**: runs deterministic `cryoem` (Clashscore, `cis-nonPro`, Ramachandran, Q-score dangling sidechains / low-Q / unmodeled density peaks) and `medchem` (metal geometry, docking clashes, SAR Activity Cliff) pipelines, outputs a strict numeric `AutoQcReceiptV1` (`pass | warn | fail`), hard-caps to **Top-5** deduplicated high-confidence Draft pins, and registers `autoqc [cryoem|medchem|clear|export]`.

### Bridge Auto-QC Receipts & SDF SD-Tag Activity Parsing (v6.1-B/C)
- **Bidirectional Bridge Receipts (`bridge.ts`, `public/bridge-demo.html`)**: adds `autoQc` to `MolVisionBundleV1`, `?autoqc=cryoem|medchem` URL bootstrap, inbound `RUN_AUTO_QC`, and automatic outbound `AUTO_QC_COMPLETED` receipts (plus `draft`/`source` metadata on `PIN_CREATED`); upgrades `public/bridge-demo.html` with Auto-QC triggers and a live receipt summary card.
- **Automatic `.sdf` SD-Tag Extraction & Opt-In AI Draft (`docking.ts`, `sar-workbench.ts`, `ReviewSection.tsx`)**: extracts `DockingScore`/`Affinity`, `IC50` (with nM/µM/mM conversion and automatic `pIC50` derivation), and `pIC50`/`pKi` tags directly from `.sdf` files into `DockingPose` and the SAR workbench without manual CSV pasting; adds a default-off **Optional: AI-assisted suggestion draft** button in `ReviewSection` that never alters the deterministic `pass/warn/fail` verdict.

## [6.0.0] — 2026-12-24

Turns MolVision into an **embeddable structural-biology hub** and **multi-ligand MedChem SAR workbench** — adding the **`MolVisionBundleV1` data contract & bidirectional URL / `postMessage` Bridge (`molvision-bridge/v1`)** for direct integration with external LIMS/FEP/SPA platforms, plus a **WebWorker-accelerated Multi-Ligand SAR IFP Matrix, Conserved Water Displacement & Activity Cliff Workbench (`sar`)** — still with zero extra npm dependencies.

### External Platform Direct-Connect Bridge (v6.0-A)
- **`MolVisionBundleV1` & `molvision-bridge/v1` Protocol (`bridge.ts`, `page.tsx`, `public/bridge-demo.html`)**: accepts `?bundle=<url>` / `?bundle64=<base64>` bootstrap payloads and live `window.postMessage` commands (`LOAD_BUNDLE`, `SET_WORKSPACE`, `FOCUS_TARGET`, `TOGGLE_LIGANDS`), auto-hydrating PDB/mmCIF/EMDB/PAE/workspace/ligand/activity contexts; emits structured `READY`, `BUNDLE_LOADED`, `PIN_CREATED`, and `SAR_NOTE_EXPORTED` events back to host platforms, with a standalone `public/bridge-demo.html` test harness.

### Multi-Ligand MedChem SAR Workbench (v6.0-B/C)
- **WebWorker Batch IFP Kernel & Conserved Water Displacement (`worker-pool.ts`, `sar-workbench.ts`, `scripts/validate-science.mjs`)**: adds the `sar-ifp` off-thread kernel computing per-ligand × per-pocket-residue interaction bitmasks (`H-bond`, `Halogen`, `Salt/Polar`, `Hydrophobic`, `CYS SG Covalent`) and conserved crystal-water displacement (`< 2.2 Å`) across docking poses or aligned multi-ligand structures, verified by a dedicated golden numerical test in `scripts/validate-science.mjs`.
- **Interactive SAR Matrix, Activity Cliff Diff & 3D Review Loop (`SarWorkbenchSection.tsx`, `AnalysisPanel.tsx`, `workspace-preset.ts`, `commands/v5-analysis.ts`, `route.ts`, `scripts/smoke-v5.mjs`)**: pastes `IC50 (nM)` / `pIC50` CSV tables matched to ligands, renders an interactive IFP heatmap (click any cell to switch pose & focus the 3D residue), computes pairwise **Activity Cliff** gained/lost interactions and newly displaced waters, exports full SAR CSV (`sar csv`), pins diffs to 3D Review + emits `SAR_NOTE_EXPORTED` to host (`sar pin`), and sits at the top of the `medchem` workspace preset.

## [5.9.0] — 2026-12-24

Adds **3 scientist-focused Workspace Presets (`workspace`)**, a **real-time Cryo-EM 3D Map B-factor Sharpen/Blur filter (`mapfilter`)**, a **zero-dependency Golden Science Numerical Regression Suite (`npm run validate:science`)**, and **core engine modularization & WebWorker offloading**.

### Scenario Workspace Presets & Cryo-EM Map B-factor Filter
- **3 Role-Focused Workspace Presets (`workspace-preset.ts`, `LeftPanel.tsx`, `AnalysisPanel.tsx`, `commands/v5-analysis.ts`, `route.ts`)**: collapses the 17 analysis modules into 3 one-click workflows (**Cryo-EM QC**, **MedChem SAR**, **Antibody**) alongside **Full Studio**, with `?workspace=` URL launch, `localStorage` persistence, a focus banner in `AnalysisPanel`, and `workspace [all|cryoem|medchem|antibody]` CLI.
- **Zero-Dep 3D Map B-factor Sharpen/Blur (`map-filter.ts`, `MapsPanel.tsx`, `commands/v5-analysis.ts`, `route.ts`)**: applies a separable 3D `1-2-1` Gaussian unsharp-mask (`sharpen`) or low-pass (`blur`) filter with lossless raw-grid caching (`raw`) directly in `MapsPanel` and via `mapfilter [raw|sharpen|blur]`.

### Engineering Modularization, WebWorker Offload & Golden Science Tests
- **Domain Split & Worker Offloading (`commands/types.ts`, `commands/v5-analysis.ts`, `overlays.ts`, `engine.ts`, `worker-pool.ts`, `qscore.ts`, `multi-compare.ts`, `package.json`)**: extracted v5/v6 analysis commands from `commands.ts` (~380 lines) and 5 v5 3D overlays from `engine.ts` (~260 lines); added `qscore-pearson` and exact 4×4 Horn quaternion Kabsch `rmsd-pairwise` kernels to `worker-pool.ts` and wired `qscore.ts` & `multi-compare.ts`; pruned 17 unused npm dependencies and 4 unused `db:*` scripts.
- **Golden Science Numerical Validation (`scripts/validate-science.mjs`)**: zero-dep Node `vm` benchmark verifying exact Horn-Kabsch 3D rigid-rotation invariance, Pintilie 25-point shell Q-score correlation & backbone/sidechain bucketing, AF3/Boltz PAE domain splitting, and `sar-ifp` bitmasks (`npm run validate:science`).

## [5.8.0] — 2026-12-24

Upgrades the **2D LigPlot ligand-protein interaction diagram** with halogen bond detection, draggable anti-overlap residue layout, click-to-focus 3D linkage, and 1-click 3D Review pinning, and adds **Cryo-EM per-residue Q-score & unmodeled positive residual density peak analysis (`qscore`)**.

### Interactive 2D-3D Linked LigPlot
- **Halogen Bonds, Draggable Layout & 3D Review Loop (`ligand-2d.ts`, `Ligand2DSection.tsx`)**: adds `C–Cl/Br/I…O/N/S` (≤ 3.7 Å) halogen bond detection, exposes 2D residue coordinates with an interactive SVG overlay allowing pointer-drag repositioning (preserved in SVG & 2× PNG exports) plus 1-click Reset Layout, click-to-focus 3D interaction highlighting, and 1-click Pin to 3D Review.

### Cryo-EM Per-Residue Q-score & Unmodeled Density Peaks
- **Pintilie Shell-Gaussian Q-score & Residual Peak Scanner (`qscore.ts`, `QScoreSection.tsx`, `engine.ts`, `MapsPanel.tsx`, `assessment-report.ts`, `commands.ts`, `route.ts`, `scripts/smoke-v5.mjs`)**: computes per-residue total / backbone / sidechain Q-score against a 25-point spherical-shell Gaussian reference (`σ = 0.6 Å`), flags dangling sidechains (`backboneQ ≥ 0.35 && sidechainQ < 0.20`), scans Top-15 unmodeled positive residual density peaks (`2.4–6.5 Å` from modeled atoms), renders 3D outlier spheres & peak octahedra in `qscoreGroup` (disposed cleanly), exports Coot/Phenix/ChimeraX CSV checklists, integrates into HTML assessment report Section 3, and registers `qscore [color|off]`.

## [5.7.0] — 2026-12-24

Adds a **zero-dependency inline Blob WebWorker compute pool (`worker-pool.ts`)** and upgrades the **AF3 / Boltz / Chai-1 PAE & Confidence Assessment Workbench (`pae.ts`, `PaeMatrixSection.tsx`)** with native/estimated `pTM` / `ipTM` / `Ranking Score`, 4-band `pLDDT` distribution, 1-click 3D Review Pin integration, and HTML report export.

### WebWorker Compute Pool
- **Inline Blob Worker Pool (`worker-pool.ts`)**: provides a 2-slot off-thread compute pool with Transferable `ArrayBuffer` zero-copy returns, 30s timeout protection, telemetry (`getWorkerPoolStats`), and automatic fallback to `runHeavyTask` in SSR/restricted environments; offloads large PAE JSON parsing, `pTM`/`ipTM` estimation, and domain segmentation (`pae-parse`, `pae-domains`) without blocking the main UI thread.

### AF3 / Boltz / Chai-1 PAE & Confidence Workbench
- **Native & PAE-Estimated Confidence Metrics (`pae.ts`, `PaeMatrixSection.tsx`, `assessment-report.ts`, `scripts/smoke-v5.mjs`)**: supports multi-file upload combining PAE JSON with `summary_confidences.json` / Boltz `confidence_*.json` / Chai-1 `scores.json`; extracts or estimates `Ranking Score`, `ipTM`, `pTM`, per-chain-pair `ipTM`, `has_clash`, and `fraction_disordered`, alongside active-structure 4-band `pLDDT` distribution (auto-detecting 0–1 vs. 0–100 scale).
- **Closed-Loop 3D Review & Report Integration**: adds 1-click **Pin to 3D Review** (`pinBoxToReview` / `pinInterfaceToReview`) directly from dragged PAE blocks or chain-pair interface rows, and adds Section 9 (**AF3 / Boltz / AlphaFold PAE & Confidence**) to the standalone HTML Structural Assessment Report.

## [5.6.0] — 2026-12-24

Adds the **3D Async Review & Collaboration Layer ("Figma for Structural Biology")**: spatially anchored 3D review pins, auto-captured view thumbnails, `?mode=review` shareable tour links, floating Review Mode Tour Bar, and cross-revision `Δr / ΔB` remapping & sign-off.

### 3D Spatial Annotations & Review Tour Mode
- **Pinned 3D Annotations & Projection Overlay (`annotations.ts`, `AnnotationOverlay.tsx`, `ReviewSection.tsx`, `page.tsx`, `AnalysisPanel.tsx`)**: pins review notes (`issue` / `refine` / `hotspot` / `approved`, `P0` / `P1` / `info`) to 3D residue/selection anchors with saved camera, slab, and ~200×120 px JPEG thumbnails; projects interactive numbered pin badges onto the 3D viewport with threaded replies, resolve/reopen sign-off, `.molvision-review.json` import/export, and a floating top-center **Review Mode Tour Bar** (`← / →` stepping).
- **Shareable Review Links, Revision Remap & CLI (`share-link.ts`, `assessment-report.ts`, `commands.ts`, `route.ts`, `scripts/smoke-v5.mjs`)**: encodes pins and `?mode=review` state into shareable URLs (`copyReviewShareLinkToClipboard`); adds `remapPinsToActiveStructure()` to track per-pin spatial shift `Δr (Å)` and `ΔB` across refined model versions; embeds Section 8 (**3D Review Annotations & Sign-Off**) with thumbnails and revision deltas into the HTML report; registers `pin <note>` and `review [tour|share|remap|export|show|hide|clear]`.

## [5.5.0] — 2026-12-24

Adds **N/O-glycosylation SNFG 3D geometric symbol rendering (`glycans`)**, a **global 2-slot non-blocking async heavy-task scheduler**, and a **zero-dependency v5.x core regression & integrity smoke-test script (`scripts/smoke-v5.mjs`)**.

### N/O-Glycosylation SNFG 3D Symbols & Tree Topology
- **SNFG 3D Glycan Engine & Overlay (`glycans.ts`, `GlycanSection.tsx`, `engine.ts`, `AnalysisPanel.tsx`, `assessment-report.ts`, `commands.ts`, `route.ts`)**: automatically detects standard monosaccharides (`NAG / NDG / BMA / MAN / FUC / GAL / GLC / SIA / NGA / XYS`), glycosidic linkages, and covalent protein attachment sites (`ASN` N-linked / `SER` & `THR` O-linked), groups them into glycan trees, renders official 3D SNFG geometric symbols (blue cube GlcNAc, green sphere Man, red cone Fuc, yellow sphere Gal, purple octahedron Neu5Ac) + linker cylinders in `glycanGroup`, integrates into the HTML Structural Assessment Report, and exposes `glycans [on|off]`.

### Non-Blocking Heavy-Task Scheduler & Regression Smoke Suite
- **2-Slot Async Scheduler (`heavy-scheduler.ts`)**: provides `requestAnimationFrame` paint-frame yielding and a 2-slot concurrency gate wired across `GlycanSection`, `MembraneSection`, `AntibodySection`, `WaterMetalSection`, and `MultiCompareSection` to keep large complexes responsive.
- **v5.x Core Regression Smoke Check (`scripts/smoke-v5.mjs`)**: standalone zero-dependency verification script checking all 23 v5.1–v5.5 modules, panel mounts, CLI/Agent whitelist parity, 3D overlay disposal, and optional `--live` dev-server health check.

## [5.4.0] — 2026-12-24

Adds **multi-pose Docking Pose Browser (`.sdf` / `.mol2` / Vina `.pdbqt`)**, **pocket water-bridge network & metal coordination geometry diagnostics**, **one-click standalone HTML Structural Assessment Report**, and **PyMOL `.pml` scene & workflow export** — still with zero extra npm dependencies.

### Docking Pose Browser
- **Multi-Conformer Parser, Live Interaction Scoring & 3D Switcher (`docking.ts`, `DockingSection.tsx`, `engine.ts`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: parses multi-pose `.sdf`, `.mol2`, and AutoDock Vina `.pdbqt` files (extracting affinity scores), includes a 1-click demo pose generator, scores each pose live against the active receptor for H-bonds, hydrophobic contacts, steric clashes, and heavy-atom RMSD vs. Pose #1, renders CPK ball-and-stick + dashed H-bond/clash overlays in 3D, exports merged receptor+pose `.pdb` complexes, and exposes `docking [demo|<n>|off]`.

### Pocket Water Network & Metal Coordination Geometry
- **Bridging Water & Metal Site Diagnostics (`water-metal.ts`, `WaterMetalSection.tsx`, `engine.ts`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: detects protein-water-ligand bridging waters, inter-chain bridging waters, and low-B ordered pocket waters ranked by conservation score; diagnoses Zn²⁺/Mg²⁺/Ca²⁺/Fe²⁺/Mn²⁺/Cu²⁺/Na⁺/K⁺ coordination shells (CN, mean vs. ideal bond distance, L–M–L angle deviation, inferred Tetrahedral/Octahedral/Square Planar/Trigonal geometry, OK/WARN/BAD status), renders 3D overlays, exports CSV, and exposes `water` / `metal [off]`.

### One-Click Structural Assessment Report & PyMOL `.pml` Export
- **Standalone HTML Assessment Report (`assessment-report.ts`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: captures a 2× 3D viewport PNG and compiles active structure metadata, MolProbity Clashscore & Ramachandran stats, Cryo-EM density & local resolution, membrane auto-fit, antibody CDR/paratope table, water/metal coordination, docking pose ranking, multi-structure RMSD matrix, and embedded `.pml` + `.cxc` script appendices into a print-ready offline HTML report (`report`).
- **PyMOL `.pml` Scene & Session Exporter (`pml-export.ts`, `AgentPanel.tsx`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: exports the live 3D scene (structures, representations, color schemes, density isosurfaces, clipping/caps, ray template) or Agent session history as a runnable PyMOL `.pml` script (`pml [filename]`).

## [5.3.0] — 2026-12-24

Adds **2D Cryo-EM orthogonal density slicer (XY/XZ/YZ)**, **local ligand & single-residue real-space refinement (`fitinmap local`)**, **χ1+χ2 multi-site combinatorial mutagenesis with empirical ΔΔG**, **OPM-style membrane plane auto-fitting (`membrane fit`)**, **local antibody VH/VL & CDR-H1–L3 annotation (`antibody` / `cdr`)**, **multi-axis clipping plane + surface cap (`clip x|y|z|invert`)**, **multi-structure pairwise Cα RMSD heatmap & pocket comparison matrix (`matrix`)**, plus **SequenceBar ConSurf/ΔCα tracks**, **4-panel ConSurf/LocRes publication SVG**, and **ChimeraX `.cxc` script export (`save scene.cxc`)** — still with zero extra npm dependencies.

### Cryo-EM Ortho-Slice & Local Real-Space Fit
- **2D Orthogonal Density Slicer (`MapOrthoSliceSection.tsx`, `MapsPanel.tsx`)**: pure Canvas 2D XY/XZ/YZ slice viewer reading the active volume grid with ±σ contrast control, Gray/Viridis/RdBu palettes, interactive voxel/σ crosshair probe, and PNG export.
- **Local Real-Space Refinement (`fit-in-map.ts`, `engine.ts`, `MapsPanel.tsx`, `commands.ts`)**: auto-detects single-residue side-chain χ1/χ2 torsion scan vs. ligand/selection 6-DOF rigid-body refinement with receptor clash penalty, live before/after σ, local RSCC, and Clash comparison card, 1-click undo, and `fitinmap local [reset]` CLI.

### Combinatorial Mutagenesis, Membrane Auto-Fit & Antibody CDR Annotation
- **χ1 + χ2 Rotamers, Empirical ΔΔG & Multi-Site Combo (`mutation.ts`, `MutagenesisSection.tsx`)**: adds simplified Dunbrack χ1/χ2 rotamer sampling for long side chains, empirical ΔΔG estimation (kcal/mol), multi-site combo stacking with summed `ΣΔΔG / ΣΔVol / ΣΔQ`, simultaneous multi-mutant 3D overlay, and 1-click multi-mutant `.pdb` export.
- **Membrane Plane Auto-Fit (`membrane-fit.ts`, `MembraneSection.tsx`, `engine.ts`, `AnalysisPanel.tsx`, `commands.ts`)**: OPM-inspired hydrophobic-moment + Trp/Tyr aromatic belt optimization for membrane normal, center, and thickness; 1-click **Extracellular / Transmembrane / Intracellular** zone selection (`membrane fit`, `membrane select tm|extra|intra`).
- **Antibody CDR & Paratope Annotation (`antibody.ts`, `AntibodySection.tsx`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: local IMGT/Chothia anchor detection for VH/VL and CDR-H1/H2/H3, CDR-L1/L2/L3 with per-CDR 1-click selection, antigen-antibody 4.5 Å paratope/epitope contacts, and estimated ΔBSA (`antibody` / `cdr`).

### Multi-Axis Clipping, Multi-Structure Matrix & Publication Workflow
- **Multi-Axis Clipping Plane + Surface Cap (`types.ts`, `engine.ts`, `ScenePanel.tsx`, `commands.ts`, `route.ts`)**: extends slab clipping with `camera / x / y / z` axis selector and direction invert (`clip [on|off|camera|x|y|z|invert|cap]`).
- **Multi-Structure Pairwise RMSD Heatmap & Pocket Matrix (`multi-compare.ts`, `MultiCompareSection.tsx`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: computes all-vs-all Cα RMSD heatmap (click any cell to superpose in 3D), binding pocket volume/hydrophobicity/ligand-contact comparison table, and CSV export (`matrix` / `rmsdmatrix`).
- **SequenceBar Tracks, 4-Panel ConSurf/LocRes SVG & ChimeraX `.cxc` Export (`SequenceBar.tsx`, `figure-composer.ts`, `cxc-export.ts`, `ConservationSection.tsx`, `AgentPanel.tsx`)**: adds ConSurf (`conservation`) and ΔCα/RMSF (`rmsd`) coloring tracks to `SequenceBar`, ConSurf & Local Resolution modes to 4-panel publication SVG, and 1-click ChimeraX `.cxc` script export (`cxc` / `save scene.cxc`).

## [5.2.0] — 2026-12-24

Adds **Cryo-EM local resolution surface coloring (`locres`)**, **interactive in-silico mutagenesis & χ1 rotamer clash explorer (`MutagenesisSection`)**, and **ConSurf-style MSA sequence conservation 3D mapping (`color conservation`)** — still with zero extra npm dependencies.

### Cryo-EM Local Resolution Surface Coloring
- **Local Resolution Map Overlay (`locres.ts`, `map-load.ts`, `engine.ts`, `MapsPanel.tsx`, `ColorLegend.tsx`, `commands.ts`, `route.ts`)**: upload a `locres.mrc` / `.ccp4` local-resolution volume to color the primary Cryo-EM density isosurface and wireframe vertices via world-Å trilinear interpolation (filtering out `0` and sentinel background voxels, mutually exclusive with `Color Zone`); provides configurable `minA–maxA` Å range, 4 palettes (`chimerax` / `rainbow` / `viridis` / `rdbu`), a live floating Å color-bar in `ColorLegend`, and `map locres [range <min> <max> | palette <name> | off]` / `locres` CLI commands.

### Interactive In-Silico Mutagenesis & Rotamer Clash Explorer
- **Full χ1 Rotamer Enumeration & Interactive Panel (`mutation.ts`, `MutagenesisSection.tsx`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: exports all ranked `RotamerCandidate` conformers and `useMutationStore`; adds a dedicated **Mutagenesis & Rotamer Explorer** section in `AnalysisPanel` with 1-click "Pick from selection", a 20-AA chemistry-grouped mutation grid, clickable χ1 rotamer switcher badges with color-coded clash counts updating the 3D side-chain + steric-clash overlay live, ΔVolume / ΔCharge / ΔKD & burial summary, lost/gained H-bond & salt-bridge diff, 1-click mutant `.pdb` download (`buildMutantPdbText`), and `mutate rotamer <n>` CLI switching.

### Sequence Conservation 3D Mapping (ConSurf 1–9)
- **MSA Conservation Parser, Scoring & 3D Mapping (`conservation.ts`, `parser.ts`, `colors.ts`, `ColorsPanel.tsx`, `ColorLegend.tsx`, `ConservationSection.tsx`, `AnalysisPanel.tsx`, `commands.ts`, `route.ts`)**: parses **FASTA**, **Clustal (`.aln`)**, and **Stockholm (`.sto`)** alignments; computes **Jensen-Shannon Divergence (BLOSUM62 background)** or **Shannon entropy** mapped to **ConSurf 1–9** grades (cyan `#10c8d1` → white → maroon `#8c1d40`); aligns MSA sequences to target chains via Needleman-Wunsch with optional propagation to homologous chains; adds the `'conservation'` `ColorScheme` (`color conservation|consurf`), a HiDPI interactive ConSurf bar chart with hover/drag-select synced to 3D, 1-click synthetic 16-seq demo MSA, high-conserved (`≥8`) / variable (`≤2`) selection, CSV export, and `conservation [demo|color|conserved|variable|csv|off]` CLI commands.

## [5.1.0] — 2026-12-24

Adds **per-residue ΔCα conformational shift & RMSF profiling (`color rmsd`)**, **whole-protein stabilizing interaction networks (disulfide / salt bridge / π-π stacking)**, **two new 4-panel publication SVG modes**, **Cryo-EM rigid-body Fit-in-Map auto-alignment**, **dual MRC/CCP4 density difference maps (`Map Diff`)**, and **major 3D interaction upgrades (atom-dot + chemical-bond selection highlight & screen-space quaternion trackball rotation)** — still with zero extra npm dependencies.

### Conformational Dynamics & Stabilizing Interaction Networks
- **Per-Residue ΔCα Shift & Multi-Structure / Ensemble RMSF (`rmsd-profile.ts`, `RmsdProfileSection.tsx`, `colors.ts`, `ColorLegend.tsx`, `commands.ts`)**: computes pairwise aligned ΔCα displacement, multi-structure Cα RMSF, and NMR/Morph ensemble RMSF; introduces the `'rmsd'` 3D color scheme (`color rmsd|dca|rmsf|shift`, dynamic `ColorLegend`), HiDPI interactive curve with threshold presets & drag box-selection synced to 3D, CSV export, `dca` / `rmsf` CLI commands, and 1-click **4-panel publication SVG** export (`figure-composer.ts`, `mol-tools.ts`, `inspect.ts`: Panel B vector curve + top-4 switch loops + KPI card).
- **Whole-Protein Stabilizing Interaction Network (`stabilizing-net.ts`, `StabilizingNetSection.tsx`, `engine.ts`, `commands.ts`, `route.ts`)**: detects intramolecular & inter-chain **disulfide bonds** (`1.6–2.4 Å`), **salt bridges** (`≤4.0 Å`, deduplicated), and **π-π stacking** (`2.8–5.5 Å`, parallel `≤35°` / T-shaped `≥55°`); renders 3D overlays (`interactionNetGroup`: gold S–S cylinders, purple dashed salt bridges, cyan dashed π-π vectors + ring centroid spheres), provides type/scope (`all`/`intra`/`inter`) filter chips, Top-50 clickable list, CSV export, `net` / `stabilize` / `disulfide` / `saltbridge` / `pipi` CLI commands, and 1-click **4-panel publication SVG** export (`includeStabilizingNet`: Panel B intra- vs inter-chain stacked bar chart + top-4 pairs).

### Cryo-EM Rigid-Body Fit-in-Map & Dual-Map Difference (Map Diff)
- **Cryo-EM Rigid-Body Fit-in-Map (`fit-in-map.ts`, `engine.ts`, `MapsPanel.tsx`, `commands.ts`, `route.ts`)**: 4-scale 6-DOF coordinate search maximizing mean σ over up to 600 sampled heavy atoms (with optional positive-density centroid pre-centering `center`), composes directly into `entry.transform` with 1-click undo (`resetTransform`), auto-refreshes Map-to-Model RSCC (`evaluateMapModelFit`), and exposes `fitinmap` / `map fitinmap [center|reset]`.
- **Dual MRC/CCP4 Local Density Difference (`map-diff.ts`, `map-load.ts`, `engine.ts`, `MapsPanel.tsx`, `commands.ts`, `route.ts`)**: upload a second `.mrc`/`.ccp4` map to compute `A − B` (same-grid fast path + cross-grid trilinear world-Å resampling) in `'zscore'` (Z-σ) or `'raw'` normalization, rendering dual positive/negative ±σ isosurfaces with overlap & ±3σ voxel stats, 1-click restore to base map A, and `map diff [zscore|raw|reset|status]` / `mapdiff` CLI commands.

### 3D Selection Highlight & Rotation Smoothness Overhaul
- **Crisp Atom-Dot + Chemical-Bond Selection Overlay (`engine.ts`)**: replaces the hazy translucent sphere cloud with a unified high-contrast overlay — every selected atom renders a camera-biased bordered dot (`THREE.Points`, auto-contrasted for light/dark backgrounds) connected by all intra-selection chemical bonds (`data.bonds` as thin 3D cylinders for small/residue selections `≤80` atoms, or single-draw-call camera-biased `LineSegments` for whole chains/domains; Fresnel rim fallback for unbonded ions).
- **Silky Screen-Space Trackball Rotation & Zero-Reallocation Composer (`engine.ts`)**: replaces spherical `OrbitControls` rotation in free mode (`orbitClamp = false`) with frame-rate-independent screen-space quaternion trackball rotation (`setPointerCapture` + exponential inertia damping), eliminating `sin(φ)` horizontal slowdown when viewing tilted/membrane-embedded structures; caches viewport/composer dimensions and GTAO radius to stop per-frame layout reflows and fractional-DPR FBO/DepthTexture reallocations.

## [5.0.0] — 2026-12-23

Major visualization and structural-validation milestone adding a **complete Cryo-EM density & Map-to-Model RSCC workflow**, **AlphaFold PAE domain & multichain ipAE suite**, **MolProbity-grade 3D steric clash (Clashscore) & Ramachandran validation**, **interactive B-factor / pLDDT flexibility profiling & 1-click IDR hiding**, **unified Ray HD PNG + Vector SVG publication export**, and **workbench UX polish** — still with zero extra npm dependencies.

### Cryo-EM Density & Map-to-Model RSCC Suite
- **Online EMDB Fetch & Fitted PDB Overlay (`/api/emdb/[id]`, `ccp4.ts`, `map-load.ts`, `MapsPanel.tsx`)**: fetches `emd_<id>.map.gz` with server-side streaming `gunzipSync`, MRC2014 `ORIGIN` preservation, and memory-safe strided downsampling (`自动≤128³` / `1×` / `2×` / `4×`); CLI `load EMD-xxxxx [步长|full] [withmodel]` and `map emdb` auto-overlay associated fitted PDB models.
- **Zone Carving, Dual Nested Contours & Per-Chain Vertex Coloring (`engine.ts`, `map-store.ts`, `MapsPanel.tsx`, `commands.ts`)**: ChimeraX-compatible `map zone` / `volume zone` spherical sub-grid carving, simultaneous high-σ solid core + low-σ translucent outer envelope (`map dual`), and per-chain / per-model / selection vertex coloring (`map colorzone` / `volume color zone`).
- **Residue-Level Map-to-Model Fit & RSCC (`colors.ts`, `ColorLegend.tsx`, `SequenceBar.tsx`, `MapsPanel.tsx`, `commands.ts`)**: computes trilinear residue mean σ and local Gaussian-scattering Pearson RSCC; adds `'mapfit'` 3D & SequenceBar coloring, 4-cell KPI, 5-bin RSCC histogram, clickable per-chain distribution bar chart, RSCC threshold slider (`0.20–0.85`) with 1-click **Select** & **Zone Carve** for low-RSCC residues, and UTF-8 BOM CSV export (`map fit [rscc|sigma|weak|lowrscc|csv|clear]`).

### MolProbity Validation & B-factor / pLDDT Flexibility Suite
- **Full-Model Steric Clash (Clashscore) & Geometry Diagnostics (`clash.ts`, `clash-store.ts`, `engine.ts`, `ClashValidationSection.tsx`)**: BFS depth-3 covalent exclusion, 4.0 Å spatial hash, 0.40 Å polar H-bond allowance, metal/disulfide exclusion, chain-break and `cis-nonPro` detection, MolProbity-style 3D dashed vectors + oriented `TorusGeometry` overlap rings, Cryo-EM RSCC dual-issue alerts, CSV export, and `validate` / `molprobity` / `clash` CLI commands.
- **Upgraded Ramachandran QC (`RamaSection.tsx`)**: adds `Pre-Pro` filter and inline cross-validation badges flagging outliers that coincide with steric clashes or low Cryo-EM RSCC (`r < 0.6`).
- **Interactive B-factor / AlphaFold pLDDT Profile (`bfactor-profile.ts`, `BfactorProfileSection.tsx`, `commands.ts`)**: auto-detects AlphaFold pLDDT vs experimental B-factor, renders a HiDPI interactive 1D curve with hover/click/drag range selection synced to 3D & `SequenceBar`, extracts contiguous disordered/flexible segments, provides non-destructive 1-click **Hide / Restore disordered regions** (`RepConfig.excludeSelections`) and Putty tube mapping, CSV export, and `plddt` / `bfactor [select|hide|show|putty|csv|<阈值>]` commands.

### AlphaFold PAE Suite & Upgraded 4-Panel Publication Figures
- **AlphaFold PAE Proxy, Domain Splitting & Multichain ipAE (`/api/pae/[id]`, `pae.ts`, `PaeMatrixSection.tsx`, `mol-tools.ts`, `commands.ts`)**: auto-fetches AFDB v6/v4 PAE matrices (plus AF3 / ColabFold local JSON), renders an interactive `228×228` Canvas heatmap with drag box-selection synced to 3D & `SequenceBar`, multichain boundary lines, inter-chain `ipAE` scoring, auto-domain 3D coloring, `pae` CLI suite, and read-only `analyze_pae_domains` Agent tool.
- **Publication 4-Panel Composite SVG (`figure-composer.ts`, `inspect.ts`, `mol-tools.ts`, `MapsPanel.tsx`, `ClashValidationSection.tsx`, `PaeMatrixSection.tsx`)**: Panel B now supports **Cryo-EM per-chain RSCC bar chart + 5-bin histogram** (`includeMapFit=true`), **AlphaFold PAE heatmap** (`includePae=true`), 2D LigPlot, or Apo pockets; Panel C & D automatically embed **MolProbity Clashscore, chain breaks & `cis-nonPro`** validation metrics alongside Ramachandran stats.

### Publication Export, SequenceBar, Pore 3D & Workbench UX
- **Unified Ray HD PNG + Vector SVG Export (`RayExportDialog.tsx`, `svg-export.ts`, `scale-bar.ts`, `engine.ts`)**: dynamic `4096×4096` shadow maps for `≥2560px` Ray renders, orthographic Å physical scale bar, anti-overlap spring-repulsion 3D/SVG residue labels, and `svg [宽px] [transparent]` command.
- **2D LigPlot+, Pore 3D, SequenceBar & Camera Polish (`Ligand2DSection.tsx`, `PoreProfile.tsx`, `SequenceBar.tsx`, `MovieTimeline.tsx`, `StructuresPanel.tsx`, `commands.ts`)**: upgraded `680×460` LigPlot+ styling with 2× PNG export, lofted 3D volumetric pore mesh, dedicated `SSTrack` + 6-mode color switcher (`属性/SS/B因子/pLDDT/疏水/Map Fit`) in `SequenceBar`, Smooth/Hold MovieTimeline with single-segment previews & 16 Mbps WebM recording, 1-click Morph & RMSD dual-color comparison, and enhanced `zoom in|out <factor|x|%>` parsing.

## [4.0.0] — 2026-12-22

Adds **batch alanine-scanning hotspot discovery (V4-A)**, **live 3D mutant side-chain & steric-clash overlay (V4-B)**, **per-representation local hide/show & offline-safe fonts (V4-C)**, **HD FXAA + Scharr outline rendering**, and **full-chain outbound network resilience with hot-caching and browser CORS/CSP fallback** — bringing the autonomous ReAct Agent to **21 tools** with zero new npm dependencies.

### Scientific Engines & 3D Visualization (V4-A / V4-B / V4-C)
- **Batch Alanine Scanning (`scan_alanine_hotspots`, `src/lib/molecular/alanine-scan.ts`)**: scans up to 60 non-Ala/Gly residues (`X→ALA`) across any selection (interface, ligand pocket, or custom region), ranks energetic/structural hotspots via a 0–10 heuristic impact score (lost H-bonds/salt bridges/metal coordination, burial, ΔVolume, ΔHydropathy), emits a ready-to-run `hotspotSelectExpr`, and renders a dedicated horizontal bar-chart SVG (`MolVision Alanine Scan`) with one-click `molvision-alanine-scan.svg` download.
- **3D Mutant Side-Chain & Clash Overlay (`mutate <A:H58W>` / `mutate off`)**: extends `mutation.ts` and `engine.ts` (`mutantGroup` + `setMutantOverlay`) to render the best-rotamer mutant side chain in-situ over the native structure as magenta/element sticks alongside `depthTest: false` dashed red/amber steric-clash vectors; whitelisted for autonomous Agent execution in `runner.ts`.
- **Per-Representation Local `hide`/`show` & Offline Build Stability**: adds `excludeSelections?: string[]` to `RepConfig` with bitmask subtraction in `engine.ts` so `hide <rep> <sel>` and `show <rep> <sel>` toggle local regions symmetrically without wiping the whole representation; removes `next/font/google` in favor of local system/academic font stacks (`layout.tsx`, `globals.css`) for zero external build-time network calls; extends `zoom in|out` to accept optional numeric factors (`zoom out 0.75`, `zoom in 1.5`).

### HD Rendering & Outbound Network Resilience
- **Crisper Outlines & High-Quality Geometry (`edge-shader.ts`, `representations.ts`, `engine.ts`, `figure-templates.ts`)**: upgrades `EdgeShader` with single-pass edge-directed FXAA, an isotropic Scharr `3-10-3` outline kernel, `0.72×` sub-pixel step, tinted hairlines, and suppressed rainbow color-edge noise; scales cartoon ribbon tessellation by quality (`high`: 8 seg/res, 14-gon profile, tuned roughness/envMap) with a `1.5×` supersampling floor on 1× displays.
- **Multi-Mirror Proxy, Hot Cache & Browser CORS Fallback**: upgrades `/api/pdb/[id]` (RCSB + PDBe multi-mirror + 24-entry LRU cache), `/api/sf/[id]` (retry + 8-entry cache + clean 404 when no SF deposited), and `/api/agent/bio` (12s per-attempt timeout + 429/5xx retry + 48-entry 10m cache); adds client-side CORS fallback on 502 in `loader.ts`, `map-load.ts`, and `share-link.ts` (including `AF-` share links), with `next.config.ts` CSP `connect-src` allowing `https://files.rcsb.org`, `https://www.ebi.ac.uk`, and `https://alphafold.ebi.ac.uk`.

### Verification
- `node node_modules/typescript/bin/tsc --noEmit`: exit 0
- `npm run build` (Next.js 16.1.3 standalone + `patch-standalone`, zero Google Fonts warnings): exit 0
- `node scripts/eval-agent.mjs --live --url=http://localhost:3210`: **85/85** checks green (79 offline + 6 live; +1 offline check added for `zoom in|out <factor>` → 80 offline)

## [3.0.0] — 2026-12-21

Adds **in-silico point mutation impact simulation (V3-A)** and a **publication-grade 4-panel composite SVG figure composer (V3-B)** to the autonomous ReAct Agent (now **20 tools**), plus PyMOL command safety/compatibility hardening and SVG persistence upgrades — still with zero new npm dependencies.

### Scientific Engines & Figure Composer (V3-A / V3-B)
- **In-Silico Point Mutation Simulator (`simulate_mutation`, `src/lib/molecular/mutation.ts`)**: reconstructs all 20 standard amino-acid side chains in the native backbone `(N, CA, C)` frame (with L-AA tetrahedral `Cβ` reconstruction for `GLY → X`), scans 9 canonical χ1 rotamers to minimize vdW steric clashes, compares wild-type vs mutant H-bonds, salt bridges, and metal coordination (`lostInteractions` / `gainedInteractions`), computes Zamyatnin ΔVolume, ΔCharge, Kyte-Doolittle ΔHydropathy, and 6 Å burial state, and returns a stability `verdict` plus a ready-to-run `focusCommand`. Supports shorthand mutations (`A:H87A`, `H58W`) and explicit parameters.
- **Publication 4-Panel Composite SVG Figure Composer (`compose_figure`, `src/lib/molecular/figure-composer.ts`)**: generates a print-ready `1120 × 760` vector SVG combining **Panel A** (live 3D viewport capture after camera settle), **Panel B** (2D LigPlot interaction diagram when a ligand is present, or top Apo pocket volume/druggability chart), **Panel C** (Ramachandran φ/ψ scatter plot with favored/allowed/outlier stats), and **Panel D** (quantitative structural summary with word-wrapped 2-line footnote). Rendered inline with a dedicated `molvision-figure.svg` download button and persisted across reloads (up to 300 KB SVG budget with 48 KB quota fallback).

### Runtime & PyMOL Compatibility Fixes
- **Safe `hide` & `label` semantics (`commands.ts`)**: `hide labels` clears only labels instead of wiping all representations; unknown representation names return a clear error rather than clearing the scene; `label` strictly enforces `on`/`off` with corrective hints; `set` accepts PyMOL comma syntax (`set transparency, 0.25`).
- **Agent Safety & Loop Control**: whitelisted `focus` in `runner.ts`; added a hard 2-capture-per-turn cap to `capture_viewport` (preventing non-vision models from hitting the 32-turn ceiling); excluded `simulate_mutation` and `compose_figure` from `.pml` script exports (`workflow-export.ts`); tightened prompts to report empty `wtInteractions` faithfully.

### Verification
- `node node_modules/typescript/bin/tsc --noEmit`: exit 0
- `npm run build` (Next.js 16.1.3 standalone + `patch-standalone`): exit 0
- `node scripts/eval-agent.mjs --live --url=http://localhost:3210`: **73/73** checks green (67 offline + 6 live)

## [2.0.0] — 2026-12-20

Major upgrade introducing the **Pi/ReAct autonomous multi-turn molecular Agent**, scientific analysis tools, AlphaFold DB / EMDB integration, 2D LigPlot SVG rendering, apo pocket detection, multi-structure comparison, reproducible `.pml` script export, standalone HTML lab reports, and user custom skill templates — with zero new npm dependencies.

### Runtime & Interaction (P0 / P2)
- **Pi-Agent-Core-aligned ReAct runtime** (`src/lib/molecular/agent/pi-runtime.ts`): stateful multi-turn tool calling, `maxTurns = 32`, visible `limitReached` notice, empty-stream error guard, and cross-mount `activeRuntime` preservation across Welcome → Studio transitions.
- **Mid-run Steering & Thinking Stream**: inject steering instructions mid-run (`steering_queued` toast + inline `[中途纠偏]` timeline), stream `reasoning_content` / `thinking_delta` live.
- **Command Batching (`run_mol_commands`)**: execute 2–8 non-destructive commands per turn with stop-on-error and amber partial-success badge on cards.
- **One-Click Scene Undo**: `restoreSceneSnapshot()` with replace semantics (including undo back to empty scene).
- **Interactive Destructive Confirmation**: `confirm` commands pause cleanly and auto-resume the ReAct loop after user Confirm/Skip.
- **Dual-Model Routing & Observability**: optional `visionModel` for `capture_viewport` turns (`ProviderSettingsDialog.tsx`), per-turn `turns · duration · tokens` badge, 429/5xx exponential backoff retries, HTTP 200 SSE error-frame propagation, `.molvision/` standalone config persistence via `MOLVISION_DATA_DIR`, and `classic` mode converged to automatic fallback.

### Scientific & Bioinformatics Tools (P1 / V2-A / V2-C)
- **18 Registered Agent Tools** (`mol-tools.ts`, `inspect.ts`):
  - Structure & scene inspection: `inspect_structure`, `get_ligand_contacts` (H/D & bonded-pair aligned with `contacts`), `query_selection_stats`, `inspect_density_map`, `capture_viewport` (with 2-check throttle).
  - Structural analysis engines: `analyze_interface` (ΔSASA/BSA + hotspots), `check_geometry` (Ramachandran φ/ψ), `inspect_pore` (HOLE-style channel radius), `inspect_pockets` (14-ray LIGSITE grid burial + 6-connected flood-fill in `pockets.ts`), `compare_structures` (Cα RMSD, approx TM-score, sequence identity, mutations, SS changes, absolute/relative top-5 hotspots).
  - 2D Interaction Diagram: `generate_ligand_2d_plot` (`ligand-2d.ts`, LigPlot-style 560×400 SVG classifying metal coordination, salt bridges, H-bonds, π-π stacking, and hydrophobic contacts) stored in dedicated `plotSvg` field with one-click SVG download.
  - External databases (`/api/agent/bio` with network retry & `User-Agent` header, `/api/pdb/[id]`): `fetch_pdb_metadata` (RCSB), `fetch_uniprot_features` (UniProt), `fetch_alphafold_info` + `load AF-<UNIPROT>` (AlphaFold DB v6), `fetch_emdb_info` (EMDB).

### Workflow Productization & PyMOL Compatibility (V2-B / V2-C)
- **Reproducible `.pml` Script Export** (`workflow-export.ts`): lossless `executedCommands` capture (preserving partially succeeded batches and excluding read-only tools), session-level `.pml` download + per-turn Copy Script.
- **Standalone Printable HTML Lab Report** (`buildSessionHtmlReport`): zero external dependencies (`file://` ready), embedding live 3D viewport snapshot, all 2D `plotSvg` diagrams, findings, metrics, and reproducible `.pml` appendix.
- **User Custom Skill Templates** (`custom-skills.ts`, `CustomSkillDialog.tsx`): localStorage-backed custom skills with natural-language trigger matching, JSON import/export, `load_skill_guide` integration, and per-turn "Save as skill".
- **PyMOL Compatibility Polish**: `color bfactor, rainbow` → `spectrum b, rainbow` auto-translation, `transparency` whitelisted in `runner.ts`, and PyMOL named colors (`tv_orange`, `marine`, `deepteal`, `gray00`–`gray99`, etc.) in `colors.ts`.

### Verification
- `node node_modules/typescript/bin/tsc --noEmit`: exit 0
- `npm run build` (Next.js 16.1.3 standalone + `patch-standalone`): exit 0
- `node scripts/eval-agent.mjs --live --url=http://localhost:3210`: 58/58 checks green (offline contract + live API)

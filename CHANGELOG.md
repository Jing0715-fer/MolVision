# Changelog

All notable changes to **MolVision** are documented in this file.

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

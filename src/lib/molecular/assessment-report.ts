// 一键结构评估交付报告（自包含离线可打印 HTML，汇聚 3D 截图、MolProbity、Cryo-EM RSCC、膜拟合、抗体 CDR、水/金属配位、对接位姿、多结构 RMSD 矩阵及 PyMOL/ChimeraX 脚本）
import { dataRegistry, engineRef, useMolStore } from './store'
import { useClashStore } from './clash-store'
import { useMapStore } from './map-store'
import { useLocResStore } from './locres'
import { useMembraneFitStore } from './membrane-fit'
import { useAntibodyStore } from './antibody'
import { useWaterMetalStore } from './water-metal'
import { useDockingStore } from './docking'
import { useGlycanStore } from './glycans'
import { useMultiCompareStore } from './multi-compare'
import { useAnnotationStore } from './annotations'
import { useAutoQcStore } from './auto-qc'
import { useRevisionDiffStore } from './revision-diff'
import { useDeliveryStore } from './delivery-bundle'
import { useQScoreStore } from './qscore'
import { computeChainInterfacePae, computeStructurePlddtSummary, estimateConfidenceFromPae, extractPaeChains, getCachedPae, renderPaeHeatmapDataUrl } from './pae'
import { computeRama } from './rama'
import { buildScenePymolScript } from './pml-export'
import { buildSceneChimeraXScript } from './cxc-export'

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 生成当前工作台全量结构评估离线 HTML 交付报告 */
export function buildStructuralAssessmentHtml(opts?: { title?: string }): {
  html: string
  fileName: string
  sectionsIncluded: string[]
} {
  const st = useMolStore.getState()
  const active = st.structures.find((s) => s.id === st.activeId) ?? st.structures[0] ?? null
  const activeData = active ? dataRegistry.get(active.id) ?? null : null

  const clashReport = useClashStore.getState().report
  const mapInfo = useMapStore.getState().info
  const locRes = useLocResStore.getState()
  const memFit = useMembraneFitStore.getState().fit
  const abReport = useAntibodyStore.getState().report
  const wmReport = useWaterMetalStore.getState().report
  const dock = useDockingStore.getState()
  const glycan = useGlycanStore.getState().report
  const multi = useMultiCompareStore.getState().result
  const reviewPins = useAnnotationStore.getState().annotations
  const autoQcRep = useAutoQcStore.getState().receipt
  const diffStore = useRevisionDiffStore.getState()
  const diffRep = diffStore.report
  const signOff = useDeliveryStore.getState().lastSignOff
  const qscoreRep = useQScoreStore.getState().report
  const cachedPae = active ? getCachedPae(active.id) : null

  const rama = activeData ? computeRama(activeData) : null
  const snapshot = engineRef.current?.capture({ scale: 2 }) ?? null
  const pml = buildScenePymolScript()
  const cxc = buildSceneChimeraXScript()

  const now = new Date()
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const reportTitle = opts?.title || (active ? `MolVision Structural Assessment — ${active.name}` : 'MolVision Structural Assessment Report')

  const sectionsIncluded: string[] = ['Overview']
  const bodyBlocks: string[] = []

  // 1. 3D Snapshot
  if (snapshot) {
    sectionsIncluded.push('3D Viewport')
    bodyBlocks.push(`
      <section class="card">
        <h2>1. 3D Structural Snapshot</h2>
        <div class="fig-wrap">
          <img src="${snapshot}" alt="MolVision 3D Viewport" />
          <div class="caption">Captured live from MolVision WebGL2 studio · ${esc(active?.name ?? 'Workspace')} (${esc(stamp)})</div>
        </div>
      </section>
    `)
  }

  // 2. Geometry & MolProbity QC
  if (clashReport || rama) {
    sectionsIncluded.push('Validation QC')
    const ramaTotal = rama ? rama.points.length : 0
    const favPct = rama && ramaTotal > 0 ? ((rama.favored / ramaTotal) * 100).toFixed(1) : '—'
    const outPct = rama && ramaTotal > 0 ? ((rama.outlier / ramaTotal) * 100).toFixed(2) : '—'
    bodyBlocks.push(`
      <section class="card">
        <h2>2. Model Geometry &amp; MolProbity Validation</h2>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">Clashscore</div><div class="kpi-val">${clashReport ? clashReport.clashscore.toFixed(1) : '—'}</div><div class="kpi-sub">${clashReport ? `${clashReport.clashes.length} steric overlaps` : 'Not run'}</div></div>
          <div class="kpi"><div class="kpi-label">Ramachandran Favored</div><div class="kpi-val">${favPct}%</div><div class="kpi-sub">${rama ? `${rama.favored}/${ramaTotal} residues` : '—'}</div></div>
          <div class="kpi"><div class="kpi-label">Ramachandran Outliers</div><div class="kpi-val">${outPct}%</div><div class="kpi-sub">${rama ? `${rama.outlier} outliers` : '—'}</div></div>
          <div class="kpi"><div class="kpi-label">Chain Breaks / cis-nonPro</div><div class="kpi-val">${clashReport ? `${clashReport.chainBreaks.length} / ${clashReport.cisNonProCount}` : '—'}</div><div class="kpi-sub">Backbone integrity</div></div>
        </div>
      </section>
    `)
  }

  // 3. Cryo-EM Density & Local Resolution
  if (mapInfo) {
    sectionsIncluded.push('Cryo-EM Density')
    const mapLabel = mapInfo.emdbId || mapInfo.name || mapInfo.source
    bodyBlocks.push(`
      <section class="card">
        <h2>3. Cryo-EM / Electron Density Summary</h2>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">Density Source</div><div class="kpi-val">${esc(mapLabel)}</div><div class="kpi-sub">${mapInfo.dims[0]}×${mapInfo.dims[1]}×${mapInfo.dims[2]} voxels</div></div>
          <div class="kpi"><div class="kpi-label">Contour Level</div><div class="kpi-val">${mapInfo.iso.toFixed(2)} σ</div><div class="kpi-sub">${esc(mapInfo.mode)}</div></div>
          <div class="kpi"><div class="kpi-label">Local Resolution</div><div class="kpi-val">${locRes.active ? `${locRes.minA.toFixed(1)}–${locRes.maxA.toFixed(1)} Å` : '—'}</div><div class="kpi-sub">${locRes.active ? esc(locRes.mapName || 'Active') : 'Not loaded'}</div></div>
          ${qscoreRep ? `<div class="kpi"><div class="kpi-label">Mean Q-score</div><div class="kpi-val">${qscoreRep.meanQ.toFixed(2)}</div><div class="kpi-sub">BB ${qscoreRep.meanBackboneQ.toFixed(2)} / SC ${qscoreRep.meanSidechainQ.toFixed(2)} · Dangling ${qscoreRep.danglingCount} · Peaks ${qscoreRep.peaks.length}</div></div>` : ''}
        </div>
      </section>
    `)
  }

  // 4. Membrane Fit, Antibody CDR & N/O-Glycans
  const hasGlycan = Boolean(glycan && glycan.nodes.length > 0)
  if (memFit || abReport || hasGlycan) {
    if (memFit) sectionsIncluded.push('Membrane Fit')
    if (abReport) sectionsIncluded.push('Antibody CDR')
    if (hasGlycan) sectionsIncluded.push('Glycan SNFG')
    bodyBlocks.push(`
      <section class="card">
        <h2>4. Specialized Structural Annotations</h2>
        ${memFit ? `
          <h3>Membrane Bilayer Auto-Fit (${esc(memFit.structureName)})</h3>
          <p class="meta">Thickness: <strong>${memFit.thickness.toFixed(1)} Å</strong> · Confidence: <strong>${memFit.confidence}%</strong> · Extracellular: ${memFit.extraResidues} res · Transmembrane: ${memFit.tmResidues} res · Intracellular: ${memFit.intraResidues} res · Trp/Tyr Aromatic Belt: ${memFit.aromaticBeltCount}</p>
        ` : ''}
        ${abReport ? `
          <h3>Antibody VH/VL &amp; CDR-H1–L3 (${esc(abReport.structureName)})</h3>
          <p class="meta">Antibody chains: <strong>${abReport.chains.map((c) => `${esc(c.chainId)} (${c.kind})`).join(', ')}</strong> · Antigen chains: ${esc(abReport.antigenChains.join(', ') || 'None')} · Paratope: ${abReport.paratopeResCount} res · Epitope: ${abReport.epitopeResCount} res · Est. ΔBSA: ~${abReport.estimatedInterfaceBsaA2} Å²</p>
          <table>
            <thead><tr><th>CDR Loop</th><th>Chain</th><th>Range</th><th>Sequence</th><th>Ag Contacts (≤4.5 Å)</th></tr></thead>
            <tbody>
              ${abReport.chains.flatMap((ch) => ch.cdrs).map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(c.chainId)}</td><td>${c.startResSeq}–${c.endResSeq}</td><td class="mono">${esc(c.sequence)}</td><td>${c.antigenContacts}</td></tr>`).join('')}
            </tbody>
          </table>
        ` : ''}
        ${hasGlycan && glycan ? `
          <h3>N/O-Glycosylation SNFG Trees (${esc(glycan.structureName)})</h3>
          <p class="meta">Monosaccharides: <strong>${glycan.nodes.length}</strong> · Glycan trees: <strong>${glycan.trees.length}</strong></p>
          <table>
            <thead><tr><th>Site / Tree</th><th>Linkage</th><th>Sugars</th><th>Composition</th></tr></thead>
            <tbody>
              ${glycan.trees.map((tr) => `<tr><td class="mono"><strong>${esc(tr.id)}</strong></td><td>${esc(tr.linkageType)}</td><td class="mono">${tr.nodes.length}</td><td class="mono">${esc(tr.composition)}</td></tr>`).join('')}
            </tbody>
          </table>
        ` : ''}
      </section>
    `)
  }

  // 5. Water Network & Metal Coordination
  if (wmReport) {
    sectionsIncluded.push('Water & Metals')
    bodyBlocks.push(`
      <section class="card">
        <h2>5. Pocket Water Network &amp; Metal Coordination</h2>
        <p class="meta">Total waters: ${wmReport.totalWaters} · Bridging waters: <strong>${wmReport.bridgingWaters.length}</strong> · Ordered pocket waters: ${wmReport.orderedPocketWaters.length} · Metal sites: <strong>${wmReport.metalSites.length}</strong></p>
        ${wmReport.metalSites.length > 0 ? `
          <table>
            <thead><tr><th>Metal</th><th>CN</th><th>Geometry</th><th>Mean Dist (Ideal)</th><th>Angle Err</th><th>Status</th><th>Donors</th></tr></thead>
            <tbody>
              ${wmReport.metalSites.map((m) => `<tr><td><strong>${esc(m.label)}</strong></td><td>${m.coordinationNumber}</td><td>${esc(m.geometry)}</td><td class="mono">${m.meanDistance.toFixed(2)} Å (${m.idealDistance.toFixed(2)})</td><td class="mono">${m.meanAngleErrorDeg.toFixed(1)}°</td><td><span class="badge badge-${m.status}">${m.status.toUpperCase()}</span></td><td class="mono">${esc(m.donors.map((d) => `${d.label}(${d.distance}Å)`).join(', '))}</td></tr>`).join('')}
            </tbody>
          </table>
        ` : ''}
        ${wmReport.bridgingWaters.length > 0 ? `
          <h3>Top Bridging Waters</h3>
          <table>
            <thead><tr><th>Water</th><th>Type</th><th>B-factor</th><th>Score</th><th>Protein Partners</th><th>Ligand Partners</th></tr></thead>
            <tbody>
              ${wmReport.bridgingWaters.slice(0, 10).map((w) => `<tr><td class="mono"><strong>${esc(w.waterLabel)}</strong></td><td>${esc(w.kind)}</td><td class="mono">${w.bfactor.toFixed(1)}</td><td class="mono">${w.conservedScore}</td><td class="mono">${esc(w.proteinPartners.map((p) => `${p.label}(${p.distance}Å)`).join(', '))}</td><td class="mono">${esc(w.ligandPartners.map((l) => `${l.label}(${l.distance}Å)`).join(', ') || '—')}</td></tr>`).join('')}
            </tbody>
          </table>
        ` : ''}
      </section>
    `)
  }

  // 6. Docking Poses
  if (dock.poses.length > 0) {
    sectionsIncluded.push('Docking Poses')
    bodyBlocks.push(`
      <section class="card">
        <h2>6. Docking Pose Ranking (${esc(dock.fileName || 'Poses')})</h2>
        <table>
          <thead><tr><th>#</th><th>Pose</th><th>Affinity (kcal/mol)</th><th>H-Bonds</th><th>Hydrophobic</th><th>Clashes</th><th>RMSD vs #1</th></tr></thead>
          <tbody>
            ${dock.poses.slice(0, 15).map((p, i) => `<tr${i === dock.activeIndex ? ' class="highlight"' : ''}><td>${i + 1}</td><td><strong>${esc(p.title)}</strong></td><td class="mono">${p.affinityKcal !== null ? p.affinityKcal.toFixed(2) : '—'}</td><td class="mono">${p.hbonds.length}</td><td class="mono">${p.hydrophobicCount}</td><td class="mono">${p.clashes.length}</td><td class="mono">${p.rmsdToFirst.toFixed(2)} Å</td></tr>`).join('')}
          </tbody>
        </table>
      </section>
    `)
  }

  // 7. Multi-Structure RMSD Matrix
  if (multi) {
    sectionsIncluded.push('Multi-Structure Matrix')
    bodyBlocks.push(`
      <section class="card">
        <h2>7. Multi-Structure Pairwise Cα RMSD &amp; Pocket Matrix</h2>
        <p class="meta">Structures: ${multi.ids.length} · RMSD range: <strong>${multi.minRmsd.toFixed(2)}–${multi.maxRmsd.toFixed(2)} Å</strong> (mean ${multi.meanRmsd.toFixed(2)} Å)</p>
        <table>
          <thead><tr><th>Structure</th>${multi.names.map((n) => `<th>${esc(n)}</th>`).join('')}</tr></thead>
          <tbody>
            ${multi.names.map((n, i) => `<tr><td><strong>${esc(n)}</strong></td>${multi.rmsdMatrix[i].map((v, j) => `<td class="mono">${i === j ? '—' : v !== null ? `${v.toFixed(2)} Å` : 'N/A'}</td>`).join('')}</tr>`).join('')}
          </tbody>
        </table>
      </section>
    `)
  }

  // 8. 3D Review Annotations & Sign-Off
  if (reviewPins.length > 0) {
    sectionsIncluded.push('3D Review Pins')
    const safeImg = (src?: string | null) =>
      typeof src === 'string' && /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : ''
    const openPins = reviewPins.filter((p) => p.status === 'open').length
    bodyBlocks.push(`
      <section class="card">
        <h2>8. 3D Review Annotations &amp; Sign-Off</h2>
        <p class="meta">Total pins: <strong>${reviewPins.length}</strong> · Open: <strong>${openPins}</strong> · Resolved: ${reviewPins.length - openPins}</p>
        <table>
          <thead><tr><th>#</th><th>Anchor</th><th>Category / Severity</th><th>Status</th><th>Title &amp; Notes</th><th>Author</th></tr></thead>
          <tbody>
            ${reviewPins.map((p, idx) => { const thumb = safeImg(p.thumbnail); return `<tr><td class="mono">#${idx + 1}</td><td class="mono">${esc(p.anchorLabel)}${p.revisionDelta?.matched ? `<br/><small>Δr ${Number(p.revisionDelta.shiftA).toFixed(2)}Å / ΔB ${Number(p.revisionDelta.deltaB) >= 0 ? '+' : ''}${Number(p.revisionDelta.deltaB).toFixed(1)}</small>` : ''}</td><td>${esc(String(p.category).toUpperCase())} · ${esc(String(p.severity))}</td><td><span class="badge ${p.status === 'resolved' ? 'badge-ok' : 'badge-warn'}">${esc(String(p.status).toUpperCase())}</span></td><td>${thumb ? `<img src="${esc(thumb)}" alt="${esc(p.title)}" style="width:120px;height:72px;object-fit:cover;border-radius:4px;border:1px solid #e2e8f0;margin-bottom:4px;display:block;" />` : ''}<strong>${esc(p.title)}</strong>${p.body ? `<br/>${esc(p.body)}` : ''}${p.replies.length > 0 ? `<br/><em>${p.replies.length} reply(ies)</em>` : ''}</td><td>${esc(p.author)}</td></tr>` }).join('')}
          </tbody>
        </table>
      </section>
    `)
  }

  // 9. AF3 / Boltz / AlphaFold PAE & Confidence Summary
  if (cachedPae) {
    sectionsIncluded.push('AF3 / PAE Confidence')
    const chainIds = activeData
      ? activeData.residues.filter((r) => r.polymer).map((r) => r.chainId || 'A')
      : undefined
    const conf = cachedPae.confidence ?? estimateConfidenceFromPae(cachedPae, chainIds)
    const plddt = activeData ? computeStructurePlddtSummary(activeData) : null
    const spans = extractPaeChains(cachedPae, chainIds)
    const ifaces = spans.length >= 2 ? computeChainInterfacePae(cachedPae, spans) : []
    const paeImg = renderPaeHeatmapDataUrl(cachedPae, 220)
    bodyBlocks.push(`
      <section class="card">
        <h2>9. AF3 / Boltz / AlphaFold PAE &amp; Confidence</h2>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">Ranking Score</div><div class="kpi-val">${conf.rankingScore.toFixed(2)}</div><div class="kpi-sub">${esc(conf.estimated ? 'PAE-estimated' : conf.sourceKind.toUpperCase())}</div></div>
          <div class="kpi"><div class="kpi-label">ipTM</div><div class="kpi-val">${conf.iptm !== null ? conf.iptm.toFixed(2) : '—'}</div><div class="kpi-sub">Inter-chain confidence</div></div>
          <div class="kpi"><div class="kpi-label">pTM</div><div class="kpi-val">${conf.ptm.toFixed(2)}</div><div class="kpi-sub">Global fold</div></div>
          <div class="kpi"><div class="kpi-label">Mean pLDDT</div><div class="kpi-val">${plddt ? plddt.mean.toFixed(1) : '—'}</div><div class="kpi-sub">${plddt ? `&gt;90: ${plddt.veryHighPct}% · &lt;50: ${plddt.veryLowPct}%` : 'N/A'}</div></div>
        </div>
        ${paeImg ? `<div style="margin-top:12px;text-align:center"><img src="${paeImg}" alt="PAE Heatmap" style="width:220px;height:220px;border-radius:6px;border:1px solid #e2e8f0" /></div>` : ''}
        ${ifaces.length > 0 ? `<table><thead><tr><th>Chain Pair</th><th>ipAE</th><th>min PAE</th><th>ipTM</th><th>&lt;10 Å</th><th>Confidence</th></tr></thead><tbody>${ifaces.map((x) => `<tr><td class="mono"><strong>${esc(x.chainA)}↔${esc(x.chainB)}</strong></td><td class="mono">${x.interfacePae.toFixed(1)} Å</td><td class="mono">${x.minPae.toFixed(1)} Å</td><td class="mono">${x.iptm != null ? x.iptm.toFixed(2) : '—'}</td><td class="mono">${x.lowErrorPct}%</td><td><span class="badge ${x.confidence === 'high' ? 'badge-ok' : 'badge-warn'}">${x.confidence.toUpperCase()}</span></td></tr>`).join('')}</tbody></table>` : ''}
      </section>
    `)
  }

  // 10. Deterministic Auto-QC Gate Receipt (v6.1/v6.3-B)
  if (autoQcRep) {
    sectionsIncluded.push('Auto-QC Receipt')
    const vCls = autoQcRep.verdict === 'pass' ? 'badge-ok' : autoQcRep.verdict === 'warn' ? 'badge-warn' : 'badge-bad'
    bodyBlocks.push(`
      <section class="card">
        <h2>10. Deterministic Auto-QC Gate Receipt</h2>
        <p class="meta">Profile: <strong>${esc(String(autoQcRep.profile).toUpperCase())}</strong> · Verdict: <span class="badge ${vCls}">${esc(String(autoQcRep.verdict).toUpperCase())}</span> · Detected ${esc(String(Number(autoQcRep.totalDetected) || 0))} issue(s), Top-${autoQcRep.topIssues.length} pinned as Draft (${esc(String(Number(autoQcRep.ms) || 0))} ms)</p>
        ${autoQcRep.topIssues.length > 0 ? `<table><thead><tr><th>Severity</th><th>Anchor</th><th>Finding</th><th>Detail</th></tr></thead><tbody>${autoQcRep.topIssues.map((it) => `<tr><td><span class="badge ${it.severity === 'P0' ? 'badge-bad' : it.severity === 'P1' ? 'badge-warn' : 'badge-ok'}">${esc(it.severity)}</span></td><td class="mono">${esc(it.anchorLabel)}</td><td><strong>${esc(it.title)}</strong></td><td>${esc(it.detail)}</td></tr>`).join('')}</tbody></table>` : '<p class="meta">No high-confidence Auto-QC issues flagged.</p>'}
      </section>
    `)
  }

  // 11. 3D Revision Diff (PR Base A vs Head B, v6.2/v6.3-B)
  if (diffRep) {
    sectionsIncluded.push('3D Revision Diff')
    bodyBlocks.push(`
      <section class="card">
        <h2>11. 3D Revision Diff (${esc(diffRep.baseName)} → ${esc(diffRep.headName)})</h2>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">Global Cα RMSD</div><div class="kpi-val">${Number(diffRep.globalCaRmsd || 0).toFixed(2)} Å</div><div class="kpi-sub">${esc(String(Number(diffRep.matchedResidues) || 0))} matched residues</div></div>
          <div class="kpi"><div class="kpi-label">Clashscore Δ</div><div class="kpi-val">${esc(String(Number(diffRep.clashscoreBase) || 0))} → ${esc(String(Number(diffRep.clashscoreHead) || 0))}</div><div class="kpi-sub">Δ ${Number(diffRep.clashscoreDelta) > 0 ? '+' : ''}${esc(String(Number(diffRep.clashscoreDelta) || 0))}</div></div>
          <div class="kpi"><div class="kpi-label">Rama Outliers</div><div class="kpi-val">${esc(String(Number(diffRep.ramaOutlierBase) || 0))} → ${esc(String(Number(diffRep.ramaOutlierHead) || 0))}</div><div class="kpi-sub">Regressed ${esc(String(Number(diffRep.regressedCount) || 0))} · Fixed ${esc(String(Number(diffRep.fixedCount) || 0))} · Moved ${esc(String(Number(diffRep.movedCount) || 0))}</div></div>
          <div class="kpi"><div class="kpi-label">Approved Hunks</div><div class="kpi-val">${diffStore.approvedIds.length}/${diffRep.hunks.length}</div><div class="kpi-sub">PR sign-off progress</div></div>
        </div>
        ${diffRep.hunks.length > 0 ? `<table><thead><tr><th>Kind</th><th>Region</th><th>Summary</th><th>Approved</th></tr></thead><tbody>${diffRep.hunks.slice(0, 25).map((h) => `<tr><td><span class="badge ${h.kind === 'regressed' ? 'badge-bad' : h.kind === 'fixed' ? 'badge-ok' : 'badge-warn'}">${esc(h.kind.toUpperCase())}</span></td><td class="mono"><strong>${esc(h.label)}</strong></td><td>${esc(h.summary)}</td><td>${diffStore.approvedIds.includes(h.id) ? '✓' : '—'}</td></tr>`).join('')}</tbody></table>` : ''}
      </section>
    `)
  }

  // 12. 3D Review Pins & Expert Sign-Off
  if (reviewPins.length > 0 || signOff) {
    sectionsIncluded.push('3D Review & Sign-Off')
    const draftCnt = reviewPins.filter((p) => p.draft).length
    const openCnt = reviewPins.filter((p) => p.status === 'open').length
    bodyBlocks.push(`
      <section class="card">
        <h2>12. 3D Review Pins &amp; Expert Sign-Off</h2>
        ${signOff ? `<p class="meta">Sign-Off: <span class="badge ${signOff.decision === 'approved' ? 'badge-ok' : 'badge-warn'}">${esc(signOff.decision.toUpperCase())}</span> by <strong>${esc(signOff.reviewer)}</strong> at ${esc(signOff.signedAt)}${signOff.comment ? ` — ${esc(signOff.comment)}` : ''}</p>` : ''}
        <p class="meta">Total pins: <strong>${reviewPins.length}</strong> · Open: ${openCnt} · Drafts awaiting human confirm: ${draftCnt}</p>
        ${reviewPins.length > 0 ? `<table><thead><tr><th>#</th><th>Type</th><th>Anchor</th><th>Title</th><th>Status</th></tr></thead><tbody>${reviewPins.map((p, idx) => `<tr><td class="mono">${p.draft ? `D${idx + 1}` : idx + 1}</td><td><span class="badge ${p.draft ? 'badge-warn' : 'badge-ok'}">${p.draft ? 'DRAFT' : esc(p.category.toUpperCase())}</span></td><td class="mono">${esc(p.anchorLabel)}</td><td><strong>${esc(p.title)}</strong>${p.body ? `<br/><span style="color:#475569">${esc(p.body)}</span>` : ''}</td><td>${esc(p.status)}</td></tr>`).join('')}</tbody></table>` : ''}
      </section>
    `)
  }

  // Reproducible Scripts Appendix
  sectionsIncluded.push('PyMOL & ChimeraX Scripts')
  bodyBlocks.push(`
    <section class="card">
      <h2>Reproducible Visualization Scripts</h2>
      <details open>
        <summary>PyMOL Script (.pml · ${pml.lineCount} commands)</summary>
        <pre>${esc(pml.script)}</pre>
      </details>
      <details>
        <summary>UCSF ChimeraX Script (.cxc · ${cxc.lineCount} commands)</summary>
        <pre>${esc(cxc.script)}</pre>
      </details>
    </section>
  `)

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${esc(reportTitle)}</title>
<style>
  :root { --bg:#f8fafc; --card:#ffffff; --ink:#0f172a; --muted:#475569; --line:#e2e8f0; --accent:#0d9488; }
  * { box-sizing:border-box; }
  body { margin:0; padding:28px; background:var(--bg); color:var(--ink); font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:980px; margin:0 auto; }
  header { display:flex; justify-content:space-between; align-items:flex-end; border-bottom:2px solid var(--ink); padding-bottom:14px; margin-bottom:22px; }
  h1 { margin:0; font-size:22px; letter-spacing:-0.02em; }
  .sub { color:var(--muted); font-size:12px; margin-top:4px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:18px 20px; margin-bottom:16px; break-inside:avoid; }
  h2 { margin:0 0 12px; font-size:15px; color:var(--accent); text-transform:uppercase; letter-spacing:0.04em; }
  h3 { margin:14px 0 8px; font-size:13.5px; }
  .meta { margin:0 0 10px; color:var(--muted); font-size:12.5px; }
  .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; }
  .kpi { background:#f8fafc; border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
  .kpi-label { font-size:11px; color:var(--muted); text-transform:uppercase; }
  .kpi-val { font-size:18px; font-weight:700; margin:2px 0; }
  .kpi-sub { font-size:11px; color:var(--muted); }
  .fig-wrap img { width:100%; max-height:460px; object-fit:contain; border-radius:8px; border:1px solid var(--line); background:#0f172a; }
  .caption { font-size:11.5px; color:var(--muted); margin-top:6px; text-align:center; }
  table { width:100%; border-collapse:collapse; font-size:12px; margin-top:8px; }
  th,td { border-bottom:1px solid var(--line); padding:6px 8px; text-align:left; vertical-align:top; }
  th { background:#f1f5f9; font-weight:600; color:#334155; }
  tr.highlight { background:#f0fdfa; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11.5px; }
  .badge { display:inline-block; padding:1px 6px; border-radius:4px; font-size:10.5px; font-weight:600; }
  .badge-ok { background:#dcfce7; color:#166534; }
  .badge-warn { background:#fef3c7; color:#92400e; }
  .badge-bad { background:#fee2e2; color:#991b1b; }
  details { margin-top:8px; }
  summary { cursor:pointer; font-weight:600; font-size:12.5px; color:#334155; }
  pre { background:#0f172a; color:#e2e8f0; padding:12px; border-radius:8px; overflow-x:auto; font-size:11.5px; line-height:1.45; }
  @media print { body { background:#fff; padding:0; } .card { border-color:#cbd5e1; } details { display:none; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${esc(reportTitle)}</h1>
      <div class="sub">Generated by MolVision v6.3 · ${esc(stamp)} · Loaded structures: ${st.structures.map((s) => esc(s.name)).join(', ') || 'None'}</div>
    </div>
    <div class="sub">${activeData ? `${activeData.atoms.count.toLocaleString()} atoms · ${activeData.residues.length} residues · ${activeData.chains.length} chains` : ''}</div>
  </header>
  ${bodyBlocks.join('\n')}
</div>
</body>
</html>`

  const slug = (active?.name || 'molvision').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').slice(0, 28)
  return { html, fileName: `${slug}-assessment-report.html`, sectionsIncluded }
}

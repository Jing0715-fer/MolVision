#!/usr/bin/env node
// MolVision v5.9 科学数值计算黄金基准回归测试（零外部依赖）
// 直接提取并沙盒执行 worker-pool.ts 内嵌数值计算核，验证：
// 1. Horn 四元数 Kabsch RMSD（任意 3D 刚体旋转+平移零误差 + 已知解析扰动精确值）
// 2. Pintilie 25 点球壳高斯 Q-score（理想正相/反相/平场 + 主链/侧链分桶聚合精确性）
// 3. AF3/Boltz PAE 解析、pTM/ipTM/Ranking Score 计算与结构域划分
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const ROOT = process.cwd()
const workerSrc = fs.readFileSync(path.join(ROOT, 'src/lib/molecular/worker-pool.ts'), 'utf8')
const match = workerSrc.match(/const WORKER_SCRIPT = `([\s\S]*?)`\r?\n\r?\ninterface WorkerSlot/)
if (!match) {
  console.error('[FAIL] Could not extract WORKER_SCRIPT from worker-pool.ts')
  process.exit(1)
}

const posted = []
const sandbox = {
  self: {
    postMessage: (msg) => posted.push(msg),
    onmessage: null,
  },
  performance: { now: () => Date.now() },
  Float32Array,
  Float64Array,
  Int32Array,
  Uint8Array,
  Math,
  Number,
  Array,
  JSON,
  Error,
  String,
  isFinite,
}
vm.createContext(sandbox)
vm.runInContext(match[1], sandbox)

function invokeKernel(kernel, payload) {
  posted.length = 0
  sandbox.self.onmessage({ data: { id: 1, kernel, payload } })
  const msg = posted[0]
  if (!msg || !msg.ok) {
    throw new Error(`Kernel ${kernel} failed: ${msg?.error || 'no response'}`)
  }
  return msg.data
}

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
function assertClose(actual, expected, tol, msg) {
  const ok = Number.isFinite(actual) && Math.abs(actual - expected) <= tol
  assert(ok, `${msg} (got ${actual}, expected ${expected} ± ${tol})`)
}

console.log('=== MolVision v5.9 Golden Science Numerical Validation ===')

// ---------- 1. Horn-Kabsch RMSD ----------
{
  const n = 12
  const base = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const t = i * 1.1
    base[i * 3] = 2.3 * Math.cos(t)
    base[i * 3 + 1] = 2.3 * Math.sin(t)
    base[i * 3 + 2] = 1.5 * i
  }
  // Rodrigues rotation by 60 deg around normalized axis (1, 2, 3) + translation (12.5, -7.3, 4.1)
  const axLen = Math.hypot(1, 2, 3)
  const ux = 1 / axLen, uy = 2 / axLen, uz = 3 / axLen
  const ang = Math.PI / 3
  const c = Math.cos(ang), s = Math.sin(ang), oc = 1 - c
  const R = [
    c + ux * ux * oc,      ux * uy * oc - uz * s, ux * uz * oc + uy * s,
    uy * ux * oc + uz * s, c + uy * uy * oc,      uy * uz * oc - ux * s,
    uz * ux * oc - uy * s, uz * uy * oc + ux * s, c + uz * uz * oc,
  ]
  const rigid = new Float32Array(n * 3)
  const perturbed = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const x = base[i * 3], y = base[i * 3 + 1], z = base[i * 3 + 2]
    const rx = R[0] * x + R[1] * y + R[2] * z + 12.5
    const ry = R[3] * x + R[4] * y + R[5] * z - 7.3
    const rz = R[6] * x + R[7] * y + R[8] * z + 4.1
    rigid[i * 3] = rx; rigid[i * 3 + 1] = ry; rigid[i * 3 + 2] = rz
    // Alternating ±0.5 Å shift along X (mean shift = 0, exact analytical RMSD <= 0.5 Å)
    const dx = i % 2 === 0 ? 0.5 : -0.5
    perturbed[i * 3] = x + dx; perturbed[i * 3 + 1] = y; perturbed[i * 3 + 2] = z
  }

  const resPairs = invokeKernel('rmsd-pairwise', {
    pairs: [
      { a: base, b: rigid },
      { a: base, b: base },
      { a: base, b: perturbed },
    ],
  })
  assertClose(resPairs.rmsds[0], 0, 1e-4, 'Horn-Kabsch RMSD under exact 60° 3D rotation + translation = 0')
  assertClose(resPairs.rmsds[1], 0, 1e-6, 'Horn-Kabsch self-RMSD = 0')
  assert(resPairs.rmsds[2] > 0.35 && resPairs.rmsds[2] <= 0.501, `Horn-Kabsch perturbed RMSD within optimal bound (${resPairs.rmsds[2].toFixed(4)} Å)`)

  const resSets = invokeKernel('rmsd-pairwise', { sets: [base, rigid, perturbed] })
  assert(resSets.size === 3, 'rmsd-pairwise sets mode returns 3×3 matrix')
  assertClose(resSets.matrix[1], resSets.matrix[3], 1e-6, 'rmsd-pairwise matrix is symmetric')
  assertClose(resSets.matrix[1], 0, 1e-4, 'rmsd-pairwise sets[0] vs rigid sets[1] = 0')
}

// ---------- 2. Pintilie 25-point Shell Q-score ----------
{
  const radii = [0.0, 0.5, 1.0, 1.5, 2.0]
  const refG = [1.0]
  for (let si = 1; si < radii.length; si++) {
    const g = Math.exp(-(radii[si] * radii[si]) / (2 * 0.6 * 0.6))
    for (let d = 0; d < 6; d++) refG.push(g)
  }
  const refMean = refG.reduce((a, b) => a + b, 0) / 25
  const refNorm = Math.sqrt(refG.reduce((a, g) => a + (g - refMean) * (g - refMean), 0))

  // 3 atoms across 2 residues:
  // Atom 0 (res 0, backbone): ideal +g(r) -> Q = +1.0
  // Atom 1 (res 0, sidechain): inverted -g(r) -> Q = -1.0
  // Atom 2 (res 1, backbone): constant flat field -> Q = 0.0
  const sampled = new Float32Array(3 * 25)
  for (let k = 0; k < 25; k++) {
    sampled[k] = 3.0 * refG[k] + 0.4
    sampled[25 + k] = -2.0 * refG[k] + 1.0
    sampled[50 + k] = 1.5
  }
  const out = invokeKernel('qscore-pearson', {
    sampled,
    ptsPerAtom: 25,
    refG,
    refMean,
    refNorm,
    atomResSlot: new Int32Array([0, 0, 1]),
    atomIsBackbone: new Uint8Array([1, 0, 1]),
    resCount: 2,
  })
  assertClose(out.resSumBb[0] / out.resCntBb[0], 1.0, 1e-5, 'Q-score ideal Gaussian field = +1.000')
  assertClose(out.resSumSc[0] / out.resCntSc[0], -1.0, 1e-5, 'Q-score inverted Gaussian field = -1.000')
  assertClose(out.resSumAll[0] / out.resCntAll[0], 0.0, 1e-5, 'Q-score residue mean aggregates bb(+1) & sc(-1) -> 0.000')
  assertClose(out.resSumBb[1] / out.resCntBb[1], 0.0, 1e-5, 'Q-score constant flat field = 0.000')
  assert(out.resCntAll[0] === 2 && out.resCntBb[0] === 1 && out.resCntSc[0] === 1, 'Q-score backbone/sidechain bucket counts exact')
}

// ---------- 3. AF3/Boltz PAE Parse & Domain Detection ----------
{
  const n = 60
  const pae = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => {
      const sameDom = (r < 30 && c < 30) || (r >= 30 && c >= 30)
      return sameDom ? 1.2 : 22.0
    }),
  )
  const tokenChainIds = Array.from({ length: n }, (_, i) => (i < 30 ? 'A' : 'B'))
  const jsonText = JSON.stringify({
    predicted_aligned_error: pae,
    max_predicted_aligned_error: 31.75,
    token_chain_ids: tokenChainIds,
    ptm: 0.85,
    iptm: 0.72,
  })
  const parsed = invokeKernel('pae-parse', { text: jsonText })
  assert(parsed.length === 60, 'PAE parse length = 60')
  assert(parsed.confidence.sourceKind === 'af3', 'PAE parse detects AF3 sourceKind')
  assertClose(parsed.confidence.rankingScore, 0.8 * 0.72 + 0.2 * 0.85, 1e-3, 'PAE rankingScore = 0.8*ipTM + 0.2*pTM')

  const domains = invokeKernel('pae-domains', { values: parsed.values, length: 60, threshold: 6.5, minLen: 20 })
  assert(domains.length === 2, `PAE domain detector recovers 2 rigid domains (got ${domains.length})`)
  assert(domains[0].start === 0 && domains[0].end >= 25 && domains[1].start >= 28, 'PAE domain boundaries align with 30|30 split')
}

// ---------- 4. MedChem SAR IFP & Conserved Water Displacement ----------
{
  const out = invokeKernel('sar-ifp', {
    ligands: [
      {
        // Lig 0: O at (0,0,0) -> H-bond & Salt to ASP O at (2.8,0,0), Covalent to CYS SG at (0,3.1,0), Displaces Water 0 at (1.0,0,0)
        //        CL at (0,0,3.4) -> Halogen to backbone O at (0,0,6.8), Hydrophobic C at (10,0,0) -> LEU C at (13.6,0,0)
        coords: new Float32Array([0, 0, 0, 0, 0, 3.4, 10, 0, 0]),
        elements: ['O', 'CL', 'C'],
      },
      {
        // Lig 1: Far away control (no interactions, no displaced water)
        coords: new Float32Array([50, 50, 50]),
        elements: ['C'],
      },
    ],
    residues: [
      { coords: new Float32Array([2.8, 0, 0]), elements: ['O'], charged: true, cysSgIdx: -1 },
      { coords: new Float32Array([0, 3.1, 0]), elements: ['S'], charged: false, cysSgIdx: 0 },
      { coords: new Float32Array([0, 0, 6.8]), elements: ['O'], charged: false, cysSgIdx: -1 },
      { coords: new Float32Array([13.6, 0, 0]), elements: ['C'], charged: false, cysSgIdx: -1 },
    ],
    waters: { coords: new Float32Array([1.0, 0, 0, 30, 30, 30]) },
  })
  assert((out.masks[0] & 1) !== 0 && (out.masks[0] & 4) !== 0, 'sar-ifp detects H-bond (bit 1) + charged Salt/Polar (bit 4) at 2.8 Å')
  assert((out.masks[1] & 16) !== 0, 'sar-ifp detects CYS SG covalent proximity (bit 16) at 3.1 Å')
  assert((out.masks[2] & 2) !== 0, 'sar-ifp detects Cl···O halogen bond (bit 2) at 3.4 Å')
  assert((out.masks[3] & 8) !== 0, 'sar-ifp detects C···C hydrophobic contact (bit 8) at 3.6 Å')
  assert(out.masks[4] === 0 && out.masks[5] === 0 && out.masks[6] === 0 && out.masks[7] === 0, 'sar-ifp distal ligand produces zero mask')
  assert(out.displacedWaters[0].length === 1 && out.displacedWaters[0][0] === 0, 'sar-ifp detects conserved water displacement (< 2.2 Å)')
  assert(out.displacedWaters[1].length === 0, 'sar-ifp distal ligand displaces zero waters')
}

console.log(`\nScience Validation Summary: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

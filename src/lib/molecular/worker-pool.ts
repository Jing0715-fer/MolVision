// 零依赖 WebWorker 重计算底座：
// - 以内联 Blob Worker 池（最多 2 槽位）卸载 PAE 大矩阵 JSON 解析、pTM/ipTM 估算与结构域划分，避免主线程卡顿
// - 支持 Transferable ArrayBuffer 零拷贝回传与超时保护
// - 在 SSR 或受限 CSP 环境下自动无缝回退至主线程 runHeavyTask（帧让渡）
import { runHeavyTask } from './heavy-scheduler'

export interface WorkerPoolStats {
  mode: 'worker' | 'main-thread'
  poolSize: number
  activeJobs: number
  completedTasks: number
  lastTaskMs: number
  lastKernel: string | null
}

const stats: WorkerPoolStats = {
  mode: typeof Worker !== 'undefined' && typeof Blob !== 'undefined' ? 'worker' : 'main-thread',
  poolSize: 0,
  activeJobs: 0,
  completedTasks: 0,
  lastTaskMs: 0,
  lastKernel: null,
}

const statsListeners = new Set<(s: WorkerPoolStats) => void>()

export function getWorkerPoolStats(): WorkerPoolStats {
  return { ...stats }
}

export function subscribeWorkerPoolStats(fn: (s: WorkerPoolStats) => void): () => void {
  statsListeners.add(fn)
  return () => { statsListeners.delete(fn) }
}

function emitStats(): void {
  const snap = { ...stats }
  for (const fn of statsListeners) {
    try { fn(snap) } catch { /* ignore */ }
  }
}

// 内联 Worker 脚本（纯 ES5/ES6，零外部依赖，兼容 Next.js standalone 与离线构建）
const WORKER_SCRIPT = `
'use strict';

function d0ForLen(n) {
  var eff = Math.max(19, n);
  return Math.max(0.5, 1.24 * Math.cbrt(eff - 15) - 1.8);
}

function blockMean(values, n, r1, r2, c1, c2) {
  var loR = Math.max(0, Math.min(r1, r2));
  var hiR = Math.min(n - 1, Math.max(r1, r2));
  var loC = Math.max(0, Math.min(c1, c2));
  var hiC = Math.min(n - 1, Math.max(c1, c2));
  var sum = 0, cnt = 0;
  var stepR = Math.max(1, Math.floor((hiR - loR + 1) / 80));
  var stepC = Math.max(1, Math.floor((hiC - loC + 1) / 80));
  for (var r = loR; r <= hiR; r += stepR) {
    var off = r * n;
    for (var c = loC; c <= hiC; c += stepC) {
      sum += values[off + c];
      cnt++;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function estimatePtmIptm(values, n, chainIds) {
  if (n <= 0) return { ptm: 0, iptm: null };
  var d0 = d0ForLen(n);
  var invD0Sq = 1 / (d0 * d0);
  var step = Math.max(1, Math.floor(n / 180));
  var maxRowTm = 0;
  var maxInterTm = -1;
  var hasMulti = false;
  if (chainIds && chainIds.length === n) {
    var first = chainIds[0];
    for (var k = 1; k < n; k++) {
      if (chainIds[k] !== first) { hasMulti = true; break; }
    }
  }
  for (var r = 0; r < n; r += step) {
    var off = r * n;
    var rowSum = 0, rowCnt = 0;
    var interSum = 0, interCnt = 0;
    var chR = hasMulti ? chainIds[r] : null;
    for (var c = 0; c < n; c += step) {
      var e = values[off + c];
      var tm = 1 / (1 + e * e * invD0Sq);
      rowSum += tm;
      rowCnt++;
      if (hasMulti && chainIds[c] !== chR) {
        interSum += tm;
        interCnt++;
      }
    }
    if (rowCnt > 0) {
      var rowAvg = rowSum / rowCnt;
      if (rowAvg > maxRowTm) maxRowTm = rowAvg;
    }
    if (interCnt > 0) {
      var interAvg = interSum / interCnt;
      if (interAvg > maxInterTm) maxInterTm = interAvg;
    }
  }
  return {
    ptm: Number(Math.min(1, Math.max(0, maxRowTm)).toFixed(3)),
    iptm: maxInterTm >= 0 ? Number(Math.min(1, Math.max(0, maxInterTm)).toFixed(3)) : null
  };
}

function handleParsePae(payload) {
  var raw = JSON.parse(payload.text);
  var root = Array.isArray(raw) ? raw[0] : raw;
  if (!root || typeof root !== 'object') {
    throw new Error('无效的 PAE JSON 格式');
  }
  var mat2d = root.predicted_aligned_error || root.pae;
  var n = 0;
  var values = null;
  var maxFound = 0;
  var chainIds = undefined;

  if (Array.isArray(mat2d) && mat2d.length > 0 && Array.isArray(mat2d[0])) {
    n = mat2d.length;
    values = new Float32Array(n * n);
    for (var r = 0; r < n; r++) {
      var row = mat2d[r];
      var off = r * n;
      for (var c = 0; c < n; c++) {
        var v = Number(row[c]) || 0;
        values[off + c] = v;
        if (v > maxFound) maxFound = v;
      }
    }
    var rawChains = root.token_chain_ids || root.chain_ids;
    if (Array.isArray(rawChains) && rawChains.length === n) {
      chainIds = rawChains.map(function(c) { return String(c || 'A'); });
    }
  } else if (Array.isArray(root.residue1) && Array.isArray(root.residue2) && Array.isArray(root.distance)) {
    var r1 = root.residue1, r2 = root.residue2, dist = root.distance;
    for (var i = 0; i < r1.length; i++) {
      if (r1[i] > n) n = r1[i];
      if (r2[i] > n) n = r2[i];
    }
    if (n <= 0 || n > 8000) throw new Error('PAE 矩阵尺寸超出范围');
    values = new Float32Array(n * n);
    var len = Math.min(r1.length, r2.length, dist.length);
    for (var j = 0; j < len; j++) {
      var ri = r1[j] - 1;
      var ci = r2[j] - 1;
      if (ri >= 0 && ri < n && ci >= 0 && ci < n) {
        var dv = Number(dist[j]) || 0;
        values[ri * n + ci] = dv;
        if (dv > maxFound) maxFound = dv;
      }
    }
  } else {
    throw new Error('未识别的 PAE JSON 结构（需含 predicted_aligned_error 或 pae 二维数组）');
  }

  var maxPae = (typeof root.max_predicted_aligned_error === 'number' && root.max_predicted_aligned_error > 0)
    ? root.max_predicted_aligned_error
    : Math.max(30, maxFound);

  var effChains = chainIds || (Array.isArray(payload.fallbackChainIds) && payload.fallbackChainIds.length === n ? payload.fallbackChainIds : null);
  var est = estimatePtmIptm(values, n, effChains);

  var numOrNull = function(x) { return (typeof x === 'number' && isFinite(x)) ? x : null; };
  var nativePtm = numOrNull(root.ptm);
  var nativeIptm = numOrNull(root.iptm);
  if (nativeIptm === null) nativeIptm = numOrNull(root.protein_iptm);
  var nativeRanking = numOrNull(root.ranking_score);
  if (nativeRanking === null) nativeRanking = numOrNull(root.confidence_score);
  if (nativeRanking === null) nativeRanking = numOrNull(root.aggregate_score);

  var ptm = nativePtm !== null ? nativePtm : est.ptm;
  var iptm = nativeIptm !== null ? nativeIptm : est.iptm;
  var rankingScore = nativeRanking !== null
    ? nativeRanking
    : (iptm !== null ? Number((0.8 * iptm + 0.2 * ptm).toFixed(3)) : ptm);

  var sourceKind = 'estimated';
  if (root.token_chain_ids || root.chain_pair_iptm || root.fraction_disordered !== undefined) sourceKind = 'af3';
  else if (root.confidence_score !== undefined || root.complex_plddt !== undefined) sourceKind = 'boltz';
  else if (root.aggregate_score !== undefined) sourceKind = 'chai1';
  else if (nativePtm !== null || nativeIptm !== null) sourceKind = 'colabfold';

  var confidence = {
    ptm: ptm,
    iptm: iptm,
    rankingScore: rankingScore,
    chainPairIptm: Array.isArray(root.chain_pair_iptm) ? root.chain_pair_iptm : undefined,
    fractionDisordered: numOrNull(root.fraction_disordered),
    hasClash: typeof root.has_clash === 'number' ? root.has_clash > 0 : (typeof root.has_clash === 'boolean' ? root.has_clash : null),
    sourceKind: sourceKind,
    estimated: nativePtm === null && nativeIptm === null
  };

  return {
    data: { length: n, values: values, maxPae: maxPae, chainIds: chainIds, confidence: confidence },
    transfer: [values.buffer]
  };
}

function handleDetectDomains(payload) {
  var values = payload.values;
  var n = payload.length;
  var threshold = payload.threshold || 6.5;
  var minLen = payload.minLen || 22;
  if (n < minLen) {
    return {
      data: n > 0 ? [{ start: 0, end: n - 1, meanPae: blockMean(values, n, 0, n - 1, 0, n - 1) }] : [],
      transfer: []
    };
  }
  var domains = [];
  var i = 0;
  var win = 8;
  while (i < n) {
    var probeEnd = Math.min(n - 1, i + win);
    if (blockMean(values, n, i, probeEnd, i, probeEnd) > threshold * 1.15) {
      i += 4;
      continue;
    }
    var start = i;
    var end = probeEnd;
    while (end + 1 < n) {
      var nextEnd = Math.min(n - 1, end + 6);
      var c1 = blockMean(values, n, start, end, end + 1, nextEnd);
      var c2 = blockMean(values, n, end + 1, nextEnd, start, end);
      if ((c1 + c2) * 0.5 <= threshold) {
        end = nextEnd;
      } else {
        break;
      }
    }
    if (end - start + 1 >= minLen) {
      domains.push({ start: start, end: end, meanPae: blockMean(values, n, start, end, start, end) });
    }
    i = end + 1;
  }
  return { data: domains, transfer: [] };
}

function handleQScorePearson(payload) {
  var sampled = payload.sampled;
  var pts = payload.ptsPerAtom || 25;
  var refG = payload.refG;
  var refMean = payload.refMean;
  var refNorm = payload.refNorm;
  var atomResSlot = payload.atomResSlot;
  var atomIsBackbone = payload.atomIsBackbone;
  var resCount = payload.resCount;

  var resSumAll = new Float64Array(resCount);
  var resCntAll = new Int32Array(resCount);
  var resSumBb = new Float64Array(resCount);
  var resCntBb = new Int32Array(resCount);
  var resSumSc = new Float64Array(resCount);
  var resCntSc = new Int32Array(resCount);

  var atomCount = atomResSlot.length;
  for (var i = 0; i < atomCount; i++) {
    var off = i * pts;
    var sum = 0;
    var ok = true;
    for (var k = 0; k < pts; k++) {
      var v = sampled[off + k];
      if (!isFinite(v)) { ok = false; break; }
      sum += v;
    }
    if (!ok) continue;
    var mean = sum / pts;
    var cov = 0;
    var varV = 0;
    for (var k2 = 0; k2 < pts; k2++) {
      var dv = sampled[off + k2] - mean;
      var dg = refG[k2] - refMean;
      cov += dv * dg;
      varV += dv * dv;
    }
    var denom = Math.sqrt(varV) * refNorm;
    var q = denom < 1e-6 ? 0 : Math.max(-1, Math.min(1, cov / denom));
    var slot = atomResSlot[i];
    resSumAll[slot] += q;
    resCntAll[slot]++;
    if (atomIsBackbone[i]) {
      resSumBb[slot] += q;
      resCntBb[slot]++;
    } else {
      resSumSc[slot] += q;
      resCntSc[slot]++;
    }
  }
  return {
    data: {
      resSumAll: resSumAll,
      resCntAll: resCntAll,
      resSumBb: resSumBb,
      resCntBb: resCntBb,
      resSumSc: resSumSc,
      resCntSc: resCntSc
    },
    transfer: [
      resSumAll.buffer,
      resCntAll.buffer,
      resSumBb.buffer,
      resCntBb.buffer,
      resSumSc.buffer,
      resCntSc.buffer
    ]
  };
}

function hornKabschRmsd(a, b) {
  var len = Math.min(Math.floor(a.length / 3), Math.floor(b.length / 3));
  if (len < 3) return NaN;
  var cax = 0, cay = 0, caz = 0;
  var cbx = 0, cby = 0, cbz = 0;
  for (var i = 0; i < len; i++) {
    var o = i * 3;
    cax += a[o]; cay += a[o + 1]; caz += a[o + 2];
    cbx += b[o]; cby += b[o + 1]; cbz += b[o + 2];
  }
  cax /= len; cay /= len; caz /= len;
  cbx /= len; cby /= len; cbz /= len;

  var sxx = 0, sxy = 0, sxz = 0;
  var syx = 0, syy = 0, syz = 0;
  var szx = 0, szy = 0, szz = 0;
  var gp = 0, gq = 0;
  for (var k = 0; k < len; k++) {
    var ok = k * 3;
    var px = a[ok] - cax, py = a[ok + 1] - cay, pz = a[ok + 2] - caz;
    var qx = b[ok] - cbx, qy = b[ok + 1] - cby, qz = b[ok + 2] - cbz;
    gp += px * px + py * py + pz * pz;
    gq += qx * qx + qy * qy + qz * qz;
    sxx += px * qx; sxy += px * qy; sxz += px * qz;
    syx += py * qx; syy += py * qy; syz += py * qz;
    szx += pz * qx; szy += pz * qy; szz += pz * qz;
  }

  // Horn 4x4 symmetric matrix
  var m = [
    sxx + syy + szz, syz - szy,       szx - sxz,       sxy - syx,
    syz - szy,       sxx - syy - szz, sxy + syx,       szx + sxz,
    szx - sxz,       sxy + syx,      -sxx + syy - szz, syz + szy,
    sxy - syx,       szx + sxz,       syz + szy,      -sxx - syy + szz
  ];

  // Cyclic Jacobi eigenvalues for 4x4 symmetric matrix
  for (var sweep = 0; sweep < 25; sweep++) {
    var maxOff = 0;
    for (var p = 0; p < 3; p++) {
      for (var q = p + 1; q < 4; q++) {
        var mpq = m[p * 4 + q];
        var am = Math.abs(mpq);
        if (am > maxOff) maxOff = am;
        if (am < 1e-12) continue;
        var mpp = m[p * 4 + p];
        var mqq = m[q * 4 + q];
        var tau = (mqq - mpp) / (2 * mpq);
        var t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        var c = 1 / Math.sqrt(1 + t * t);
        var s = t * c;
        m[p * 4 + p] = mpp - t * mpq;
        m[q * 4 + q] = mqq + t * mpq;
        m[p * 4 + q] = 0;
        m[q * 4 + p] = 0;
        for (var r = 0; r < 4; r++) {
          if (r === p || r === q) continue;
          var mrp = m[r * 4 + p];
          var mrq = m[r * 4 + q];
          var nrp = c * mrp - s * mrq;
          var nrq = s * mrp + c * mrq;
          m[r * 4 + p] = nrp; m[p * 4 + r] = nrp;
          m[r * 4 + q] = nrq; m[q * 4 + r] = nrq;
        }
      }
    }
    if (maxOff < 1e-12) break;
  }

  var lamMax = Math.max(m[0], m[5], m[10], m[15]);
  var msd = (gp + gq - 2 * lamMax) / len;
  return Math.sqrt(msd > 0 ? msd : 0);
}

function handleRmsdPairwise(payload) {
  if (Array.isArray(payload.pairs)) {
    var pairs = payload.pairs;
    var rmsds = new Float32Array(pairs.length);
    for (var pi = 0; pi < pairs.length; pi++) {
      var pr = pairs[pi];
      rmsds[pi] = (pr && pr.a && pr.b) ? hornKabschRmsd(pr.a, pr.b) : NaN;
    }
    return {
      data: { rmsds: rmsds },
      transfer: [rmsds.buffer]
    };
  }
  var sets = payload.sets || [];
  var sz = sets.length;
  var matrix = new Float32Array(sz * sz);
  for (var a = 0; a < sz; a++) {
    matrix[a * sz + a] = 0;
    for (var b = a + 1; b < sz; b++) {
      var r = hornKabschRmsd(sets[a], sets[b]);
      matrix[a * sz + b] = r;
      matrix[b * sz + a] = r;
    }
  }
  return {
    data: { size: sz, matrix: matrix },
    transfer: [matrix.buffer]
  };
}

function handleSarIfp(payload) {
  var ligands = payload.ligands || [];
  var residues = payload.residues || [];
  var waters = payload.waters || null;
  var nLig = ligands.length;
  var nRes = residues.length;
  var masks = new Uint8Array(nLig * nRes);
  var minDists = new Float32Array(nLig * nRes);
  minDists.fill(99.9);
  var displacedWaters = [];

  var isPolar = function(el) { return el === 'N' || el === 'O' || el === 'S' || el === 'F'; };
  var isHalogen = function(el) { return el === 'CL' || el === 'BR' || el === 'I'; };
  var isCarbon = function(el) { return el === 'C'; };

  for (var li = 0; li < nLig; li++) {
    var lig = ligands[li];
    var lc = lig.coords;
    var le = lig.elements;
    var nLa = le.length;

    for (var ri = 0; ri < nRes; ri++) {
      var res = residues[ri];
      var rc = res.coords;
      var re = res.elements;
      var nRa = re.length;
      var isCharged = !!res.charged;
      var cysSgIdx = typeof res.cysSgIdx === 'number' ? res.cysSgIdx : -1;
      var mask = 0;
      var bestD2 = 9999;

      for (var a = 0; a < nLa; a++) {
        var lx = lc[a * 3], ly = lc[a * 3 + 1], lz = lc[a * 3 + 2];
        var ela = le[a];
        var laPol = isPolar(ela);
        var laHal = isHalogen(ela);
        var laCar = isCarbon(ela);
        for (var b = 0; b < nRa; b++) {
          var dx = lx - rc[b * 3];
          var dy = ly - rc[b * 3 + 1];
          var dz = lz - rc[b * 3 + 2];
          var d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > 17.64) continue; // > 4.2 A
          if (d2 < bestD2) bestD2 = d2;
          var elb = re[b];
          if (b === cysSgIdx && d2 <= 12.25) mask |= 16; // Covalent <= 3.5 A
          if (laPol && isPolar(elb) && d2 <= 12.25) mask |= 1; // H-bond <= 3.5 A
          if (laHal && (elb === 'O' || elb === 'N' || elb === 'S') && d2 <= 13.69) mask |= 2; // Halogen <= 3.7 A
          if (isCharged && laPol && (elb === 'N' || elb === 'O') && d2 <= 17.64) mask |= 4; // Salt/Polar charged <= 4.2 A
          if ((laCar || laHal) && isCarbon(elb) && d2 <= 16.0) mask |= 8; // Hydrophobic <= 4.0 A
        }
      }
      masks[li * nRes + ri] = mask;
      minDists[li * nRes + ri] = bestD2 < 9999 ? Math.sqrt(bestD2) : 99.9;
    }

    // 保守水置换检测（配体重原子距参考晶体水 < 2.2 A）
    var disp = [];
    if (waters && waters.coords && waters.coords.length >= 3) {
      var wc = waters.coords;
      var nW = Math.floor(wc.length / 3);
      for (var wi = 0; wi < nW; wi++) {
        var wx = wc[wi * 3], wy = wc[wi * 3 + 1], wz = wc[wi * 3 + 2];
        for (var a2 = 0; a2 < nLa; a2++) {
          var dx2 = lc[a2 * 3] - wx;
          var dy2 = lc[a2 * 3 + 1] - wy;
          var dz2 = lc[a2 * 3 + 2] - wz;
          if (dx2 * dx2 + dy2 * dy2 + dz2 * dz2 < 4.84) {
            disp.push(wi);
            break;
          }
        }
      }
    }
    displacedWaters.push(disp);
  }

  return {
    data: { masks: masks, minDists: minDists, displacedWaters: displacedWaters },
    transfer: [masks.buffer, minDists.buffer]
  };
}

self.onmessage = function(ev) {
  var msg = ev.data;
  var id = msg.id;
  var t0 = performance.now();
  try {
    var res;
    if (msg.kernel === 'pae-parse') {
      res = handleParsePae(msg.payload);
    } else if (msg.kernel === 'pae-domains') {
      res = handleDetectDomains(msg.payload);
    } else if (msg.kernel === 'qscore-pearson') {
      res = handleQScorePearson(msg.payload);
    } else if (msg.kernel === 'rmsd-pairwise') {
      res = handleRmsdPairwise(msg.payload);
    } else if (msg.kernel === 'sar-ifp') {
      res = handleSarIfp(msg.payload);
    } else {
      throw new Error('Unknown worker kernel: ' + msg.kernel);
    }
    var elapsed = Math.round(performance.now() - t0);
    self.postMessage({ id: id, ok: true, data: res.data, elapsedMs: elapsed }, res.transfer || []);
  } catch (e) {
    self.postMessage({ id: id, ok: false, error: e && e.message ? e.message : String(e) });
  }
};
`

interface WorkerSlot {
  worker: Worker
  busy: boolean
}

interface PendingJob {
  id: number
  kernel: string
  payload: unknown
  transfer: Transferable[]
  resolve: (value: { data: unknown; elapsedMs: number; inWorker: boolean }) => void
  reject: (err: Error) => void
}

const MAX_POOL = 2
let pool: WorkerSlot[] | null = null
let workerBroken = false
let nextJobId = 1
const jobQueue: PendingJob[] = []
const activeResolvers = new Map<number, { slot: WorkerSlot; job: PendingJob; timer: ReturnType<typeof setTimeout> }>()

function ensurePool(): WorkerSlot[] | null {
  if (workerBroken || typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    stats.mode = 'main-thread'
    return null
  }
  if (pool) return pool
  try {
    const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' })
    const url = URL.createObjectURL(blob)
    const count = Math.min(MAX_POOL, Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? Math.floor(navigator.hardwareConcurrency / 2) : 2))
    const created: WorkerSlot[] = []
    for (let i = 0; i < count; i++) {
      const w = new Worker(url)
      const slot: WorkerSlot = { worker: w, busy: false }
      w.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { id: number; ok: boolean; data?: unknown; error?: string; elapsedMs?: number }
        const rec = activeResolvers.get(msg.id)
        if (!rec) return
        clearTimeout(rec.timer)
        activeResolvers.delete(msg.id)
        rec.slot.busy = false
        stats.activeJobs = Math.max(0, stats.activeJobs - 1)
        stats.completedTasks++
        stats.lastTaskMs = msg.elapsedMs ?? 0
        stats.lastKernel = rec.job.kernel
        emitStats()
        if (msg.ok) {
          rec.job.resolve({ data: msg.data, elapsedMs: msg.elapsedMs ?? 0, inWorker: true })
        } else {
          rec.job.reject(new Error(msg.error || 'Worker task failed'))
        }
        pumpQueue()
      }
      w.onerror = () => {
        failAllPoolJobs('Worker thread crashed; falling back to main thread')
      }
      created.push(slot)
    }
    URL.revokeObjectURL(url)
    pool = created
    stats.mode = 'worker'
    stats.poolSize = created.length
    emitStats()
    return pool
  } catch {
    workerBroken = true
    stats.mode = 'main-thread'
    emitStats()
    return null
  }
}

function failAllPoolJobs(reason: string): void {
  workerBroken = true
  if (pool) {
    for (const slot of pool) {
      try { slot.worker.terminate() } catch { /* ignore */ }
    }
    pool = null
  }
  const err = new Error(reason)
  for (const [, rec] of activeResolvers) {
    clearTimeout(rec.timer)
    rec.job.reject(err)
  }
  activeResolvers.clear()
  while (jobQueue.length > 0) {
    jobQueue.shift()!.reject(err)
  }
  stats.mode = 'main-thread'
  stats.poolSize = 0
  stats.activeJobs = 0
  emitStats()
}

/** 显式销毁全局 Worker 池（释放 Blob Worker 线程与挂起任务） */
export function terminateWorkerPool(): void {
  if (pool) {
    for (const slot of pool) {
      try { slot.worker.terminate() } catch { /* ignore */ }
    }
    pool = null
  }
  const err = new Error('Worker pool terminated')
  for (const [, rec] of activeResolvers) {
    clearTimeout(rec.timer)
    rec.job.reject(err)
  }
  activeResolvers.clear()
  while (jobQueue.length > 0) {
    jobQueue.shift()!.reject(err)
  }
  stats.poolSize = 0
  stats.activeJobs = 0
  emitStats()
}

function pumpQueue(): void {
  if (!pool || jobQueue.length === 0) return
  const freeSlot = pool.find((s) => !s.busy)
  if (!freeSlot) return
  const job = jobQueue.shift()!
  freeSlot.busy = true
  stats.activeJobs++
  emitStats()

  const timer = setTimeout(() => {
    const rec = activeResolvers.get(job.id)
    if (!rec) return
    activeResolvers.delete(job.id)
    // 超时 Worker 可能已卡死，立即终止并移出池，避免复用阻塞后续任务
    try { rec.slot.worker.terminate() } catch { /* ignore */ }
    if (pool) {
      pool = pool.filter((s) => s !== rec.slot)
      stats.poolSize = pool.length
      if (pool.length === 0) {
        pool = null
        workerBroken = true
        stats.mode = 'main-thread'
      }
    }
    stats.activeJobs = Math.max(0, stats.activeJobs - 1)
    emitStats()
    job.reject(new Error(`Worker kernel "${job.kernel}" timed out`))
    if (!pool) {
      const err = new Error('Worker pool exhausted after timeout')
      while (jobQueue.length > 0) jobQueue.shift()!.reject(err)
    } else {
      pumpQueue()
    }
  }, 30000)

  activeResolvers.set(job.id, { slot: freeSlot, job, timer })
  try {
    freeSlot.worker.postMessage({ id: job.id, kernel: job.kernel, payload: job.payload }, job.transfer)
  } catch (e) {
    clearTimeout(timer)
    activeResolvers.delete(job.id)
    freeSlot.busy = false
    stats.activeJobs = Math.max(0, stats.activeJobs - 1)
    emitStats()
    job.reject(e instanceof Error ? e : new Error(String(e)))
    pumpQueue()
  }
}

export type WorkerKernelName = 'pae-parse' | 'pae-domains' | 'qscore-pearson' | 'rmsd-pairwise' | 'sar-ifp'

/**
 * 在 WebWorker 池中执行重计算核；若 Worker 不可用则自动降级到主线程 runHeavyTask 兜底函数。
 */
export async function runWorkerKernel<T>(
  kernel: WorkerKernelName,
  payload: unknown,
  fallback: () => T | Promise<T>,
  transfer: Transferable[] = [],
): Promise<{ data: T; elapsedMs: number; inWorker: boolean }> {
  const slots = ensurePool()
  if (slots) {
    try {
      const res = await new Promise<{ data: unknown; elapsedMs: number; inWorker: boolean }>((resolve, reject) => {
        jobQueue.push({ id: nextJobId++, kernel, payload, transfer, resolve, reject })
        pumpQueue()
      })
      return { data: res.data as T, elapsedMs: res.elapsedMs, inWorker: res.inWorker }
    } catch {
      // Worker 运行异常时回退主线程兜底，确保功能不中断
    }
  }
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const data = await runHeavyTask(fallback)
  const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0)
  stats.completedTasks++
  stats.lastTaskMs = elapsedMs
  stats.lastKernel = kernel
  emitStats()
  return { data, elapsedMs, inWorker: false }
}

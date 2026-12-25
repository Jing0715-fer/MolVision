import { describe, expect, test } from 'bun:test'
import { parseDeliveryV2CliArgs, tryRunV5AnalysisCommand } from '../commands/v5-analysis'
import {
  buildDeliveryBundle,
  buildSignOffReceipt,
  cropAndQuantizeDensityMap,
  decryptDeliveryPayload,
  DELIVERY_V2_MAX_BYTES,
  dequantizeDensityMap,
  encryptDeliveryPayload,
  isEncryptedDeliveryV2,
  isGzipBytes,
  packOfflineDeliveryV2,
  parseDeliveryBundle,
  unpackOfflineDeliveryV2,
  useDeliveryStore,
  type DensityMapSnapshot,
} from '../delivery-bundle'

function makeSyntheticCryoMap(dim = 64): DensityMapSnapshot {
  const total = dim * dim * dim
  const grid = new Float32Array(total)
  const cx = dim * 0.5
  const cy = dim * 0.5
  const cz = dim * 0.5
  let sum = 0
  let sumSq = 0
  let min = Infinity
  let max = -Infinity

  for (let z = 0; z < dim; z++) {
    for (let y = 0; y < dim; y++) {
      for (let x = 0; x < dim; x++) {
        const dx = x - cx
        const dy = y - cy
        const dz = z - cz
        const r2 = dx * dx + dy * dy + dz * dz
        // 中心高斯强峰 + 远场弱背景，模拟真实 Cryo-EM 密度图
        const v = 10.0 * Math.exp(-r2 / 18) + 0.05 * Math.sin(x * 0.3) * Math.cos(y * 0.3)
        const idx = (z * dim + y) * dim + x
        grid[idx] = v
        sum += v
        sumSq += v * v
        if (v < min) min = v
        if (v > max) max = v
      }
    }
  }
  const mean = sum / total
  const rms = Math.sqrt(Math.max(1e-12, sumSq / total - mean * mean))

  return {
    name: 'EMD-test.mrc',
    grid,
    dims: [dim, dim, dim],
    fracOrigin: [0, 0, 0],
    fracStep: [1 / dim, 1 / dim, 1 / dim],
    cell: { a: dim, b: dim, c: dim, alpha: 90, beta: 90, gamma: 90 },
    mean,
    rms,
    min,
    max,
    iso: 3.0,
    isoNeg: 3.0,
    mode: 'surface',
    difference: false,
    color: '#38bdf8',
    negColor: '#f43f5e',
    opacity: 0.72,
    visible: true,
  }
}

describe('v6.3-B read-only 3D review delivery bundle & sign-off', () => {
  test('builds and parses a valid MolVisionDeliveryV1 round-trip', () => {
    useDeliveryStore.getState().clearSignOff()
    const bundle = buildDeliveryBundle({ title: 'Cryo-EM Delivery #42', readOnly: true })
    expect(bundle.format).toBe('molvision-delivery')
    expect(bundle.version).toBe(1)
    expect(bundle.title).toBe('Cryo-EM Delivery #42')
    expect(bundle.readOnly).toBe(true)

    const parsed = parseDeliveryBundle(JSON.stringify(bundle))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.bundle.title).toBe('Cryo-EM Delivery #42')
      expect(parsed.bundle.readOnly).toBe(true)
      expect(Array.isArray(parsed.bundle.annotations)).toBe(true)
    }
  })

  test('rejects malformed or wrong-format delivery JSON', () => {
    expect(parseDeliveryBundle('not-json').ok).toBe(false)
    expect(parseDeliveryBundle(JSON.stringify({ format: 'other', version: 1 })).ok).toBe(false)
    expect(parseDeliveryBundle(JSON.stringify({ format: 'molvision-delivery', version: 2, annotations: [] })).ok).toBe(false)
  })

  test('creates structured sign-off receipt and updates delivery store', () => {
    const receipt = useDeliveryStore.getState().submitSignOff({
      reviewer: 'Dr. Lin',
      decision: 'approved',
      comment: 'All P0/P1 clashes resolved',
      title: 'Target X v2',
    })
    expect(receipt.format).toBe('molvision-signoff')
    expect(receipt.version).toBe(1)
    expect(receipt.reviewer).toBe('Dr. Lin')
    expect(receipt.decision).toBe('approved')
    expect(useDeliveryStore.getState().lastSignOff?.reviewer).toBe('Dr. Lin')

    const direct = buildSignOffReceipt({ reviewer: '', decision: 'changes-requested' })
    expect(direct.reviewer).toBe('Reviewer')
    expect(direct.decision).toBe('changes-requested')
  })
})

describe('v7.4 MolVisionDeliveryV2 <=15 MB offline 3D review bundle (ROI Uint8 + native Gzip)', () => {
  test('crops ROI sub-volume, quantizes to Uint8 with <=0.1 sigma step, and dequantizes accurately', () => {
    const map = makeSyntheticCryoMap(64)
    const packed = cropAndQuantizeDensityMap(map, {
      roiCenters: [[32, 32, 32]],
      roiRadiusA: 8,
    })

    // 64^3 = 262,144 → 17^3 = 4,913（体积缩减 >98%）
    expect(packed.origDims).toEqual([64, 64, 64])
    expect(packed.dims[0]).toBeLessThan(24)
    expect(packed.dims[1]).toBeLessThan(24)
    expect(packed.dims[2]).toBeLessThan(24)
    expect(packed.stride).toBe(1)
    expect(packed.roiRadiusA).toBe(8)
    expect(packed.quantStepSigma).toBeGreaterThan(0)
    expect(packed.quantStepSigma).toBeLessThanOrEqual(0.1)

    const restored = dequantizeDensityMap(packed)
    expect(restored.dims).toEqual(packed.dims)
    expect(restored.grid.length).toBe(packed.dims[0] * packed.dims[1] * packed.dims[2])
    expect(restored.mean).toBe(map.mean)
    expect(restored.rms).toBe(map.rms)
    expect(restored.iso).toBe(map.iso)

    // 校验中心体素反量化误差不超过半个量化步长（+浮点容差）
    const ox = Math.round((packed.fracOrigin[0] - map.fracOrigin[0]) / map.fracStep[0])
    const oy = Math.round((packed.fracOrigin[1] - map.fracOrigin[1]) / map.fracStep[1])
    const oz = Math.round((packed.fracOrigin[2] - map.fracOrigin[2]) / map.fracStep[2])
    const lx = 32 - ox
    const ly = 32 - oy
    const lz = 32 - oz
    const origVal = map.grid[(32 * 64 + 32) * 64 + 32]
    const clampedOrig = Math.max(packed.qMin, Math.min(packed.qMax, origVal))
    const restoredVal = restored.grid[(lz * packed.dims[1] + ly) * packed.dims[0] + lx]
    const maxErr = (packed.qMax - packed.qMin) / 255 + 1e-4
    expect(Math.abs(restoredVal - clampedOrig)).toBeLessThanOrEqual(maxErr)
  })

  test('auto-strides oversized volumes to respect maxVoxels cap', () => {
    const map = makeSyntheticCryoMap(32)
    const packed = cropAndQuantizeDensityMap(map, { maxVoxels: 2000 })
    expect(packed.stride).toBeGreaterThanOrEqual(2)
    expect(packed.dims[0] * packed.dims[1] * packed.dims[2]).toBeLessThanOrEqual(4096)
    expect(packed.fracStep[0]).toBeCloseTo(map.fracStep[0] * packed.stride, 6)
  })

  test('packs and unpacks gzipped MolVisionDeliveryV2 offline bundle within 15 MB budget', async () => {
    const map = makeSyntheticCryoMap(48)
    const samplePdb = [
      'ATOM      1  N   ALA A   1      24.000  24.000  24.000  1.00 18.00           N',
      'ATOM      2  CA  ALA A   1      25.458  24.000  24.000  1.00 18.00           C',
      'ATOM      3  C   ALA A   1      26.009  25.420  24.000  1.00 18.00           C',
      'END',
    ].join('\n')

    const packed = await packOfflineDeliveryV2({
      title: 'Cryo-EM Offline Review #7',
      readOnly: true,
      embeddedStructures: [
        { id: 's_demo', name: 'demo.pdb', format: 'pdb', text: samplePdb, atoms: 3, residues: 1, chains: 1 },
      ],
      densityMap: map,
      roiCenters: [[24, 24, 24]],
      roiRadiusA: 8,
    })

    expect(packed.ok).toBe(true)
    if (!packed.ok) return

    expect(isGzipBytes(packed.bytes)).toBe(true)
    expect(packed.stats.budgetBytes).toBe(DELIVERY_V2_MAX_BYTES)
    expect(packed.stats.withinBudget).toBe(true)
    expect(packed.stats.compressedBytes).toBeLessThan(packed.stats.rawBytes)
    expect(packed.bundle.manifest.roiCropped).toBe(true)
    expect(packed.bundle.manifest.hasOfflineStructures).toBe(true)
    expect(packed.bundle.manifest.hasOfflineMap).toBe(true)

    const unpacked = await unpackOfflineDeliveryV2(packed.bytes)
    expect(unpacked.ok).toBe(true)
    if (!unpacked.ok) return

    expect(unpacked.bundle.version).toBe(2)
    expect(unpacked.bundle.title).toBe('Cryo-EM Offline Review #7')
    expect(unpacked.bundle.embeddedStructures.length).toBe(1)
    expect(unpacked.bundle.embeddedStructures[0].text).toBe(samplePdb)
    expect(unpacked.bundle.densityMap).not.toBeNull()

    const restoredMap = dequantizeDensityMap(unpacked.bundle.densityMap!)
    expect(restoredMap.name).toBe('EMD-test.mrc')
    expect(restoredMap.grid.length).toBe(unpacked.bundle.manifest.mapVoxelCount)
  })

  test('enforces maxBudgetBytes ceiling and rejects malformed V2 payloads', async () => {
    const over = await packOfflineDeliveryV2({
      title: 'Tiny Budget Test',
      maxBudgetBytes: 32,
      includeMap: false,
      embeddedStructures: [],
    })
    expect(over.ok).toBe(false)
    expect(over.stats.withinBudget).toBe(false)
    if (!over.ok) expect(over.error).toContain('exceeds budget')

    expect((await unpackOfflineDeliveryV2('not-json')).ok).toBe(false)
    expect((await unpackOfflineDeliveryV2(JSON.stringify({ format: 'molvision-delivery', version: 1, annotations: [] }))).ok).toBe(false)
    expect((await unpackOfflineDeliveryV2(JSON.stringify({ format: 'molvision-delivery', version: 2, annotations: [] }))).ok).toBe(false)
  })

  test('encrypts and decrypts V2 offline bundle with native Web Crypto AES-GCM-256, rejects wrong/tampered payloads, and manages offlineWatermark', async () => {
    const raw = new TextEncoder().encode('molvision-aes-gcm-check')
    const encDirect = await encryptDeliveryPayload(raw, 'cryo-secret-2026', 10_000)
    expect(isEncryptedDeliveryV2(encDirect)).toBe(true)
    const decDirect = await decryptDeliveryPayload(encDirect, 'cryo-secret-2026')
    expect(new TextDecoder().decode(decDirect)).toBe('molvision-aes-gcm-check')

    const packed = await packOfflineDeliveryV2({
      title: 'Confidential Cryo-EM Target',
      readOnly: true,
      passphrase: 'pi-review-passphrase',
      watermarkLabel: 'Lab-Internal · Confidential',
      includeMap: false,
      embeddedStructures: [],
    })
    expect(packed.ok).toBe(true)
    if (!packed.ok) return

    expect(packed.stats.encrypted).toBe(true)
    expect(isEncryptedDeliveryV2(packed.bytes)).toBe(true)
    expect(isGzipBytes(packed.bytes)).toBe(false)

    // 缺省口令应返回 needsPassphrase=true
    const missingPass = await unpackOfflineDeliveryV2(packed.bytes)
    expect(missingPass.ok).toBe(false)
    if (!missingPass.ok) expect(missingPass.needsPassphrase).toBe(true)

    // 错误口令应被 AES-GCM 认证标签拦截
    const wrongPass = await unpackOfflineDeliveryV2(packed.bytes, { passphrase: 'wrong-password' })
    expect(wrongPass.ok).toBe(false)
    if (!wrongPass.ok) expect(wrongPass.needsPassphrase).toBe(true)

    // 篡改密文末字节应被 AES-GCM 认证标签拦截
    const tampered = new Uint8Array(packed.bytes)
    tampered[tampered.length - 1] ^= 0xff
    const tamperedRes = await unpackOfflineDeliveryV2(tampered, { passphrase: 'pi-review-passphrase' })
    expect(tamperedRes.ok).toBe(false)

    // 正确口令解包并写入 offlineWatermark 状态，退出只读模式时自动清理
    const imported = await useDeliveryStore.getState().importDeliveryV2(packed.bytes, { passphrase: 'pi-review-passphrase' })
    expect(imported.ok).toBe(true)
    expect(imported.encrypted).toBe(true)
    const wm = useDeliveryStore.getState().offlineWatermark
    expect(wm).not.toBeNull()
    expect(wm?.encrypted).toBe(true)
    expect(wm?.label).toBe('Lab-Internal · Confidential')
    expect(wm?.title).toBe('Confidential Cryo-EM Target')

    useDeliveryStore.getState().setReadOnlyReview(false)
    expect(useDeliveryStore.getState().offlineWatermark).toBeNull()
  })

  test('parses DeliveryV2 CLI arguments and dispatches delivery/review status commands', () => {
    const parsed = parseDeliveryV2CliArgs(['pass=secret123', 'watermark=CryoLab', 'radius=15', 'nomap'])
    expect(parsed.passphrase).toBe('secret123')
    expect(parsed.watermarkLabel).toBe('CryoLab')
    expect(parsed.roiRadiusA).toBe(15)
    expect(parsed.includeMap).toBe(false)

    const logs: string[] = []
    const handled = tryRunV5AnalysisCommand({
      cmd: 'delivery',
      parts: ['delivery', 'status'],
      input: 'delivery status',
      lower: 'delivery status',
      ok: (msg) => logs.push(msg),
      err: (msg) => logs.push(`ERR:${msg}`),
      store: {} as never,
    })
    expect(handled).toBe(true)
    expect(logs.length).toBe(1)
    expect(logs[0]).toContain('15 MB')
  })
})

// MolVision v7.7+ 真实脏数据与对抗边界生产验收测试套件（Phase D1）
// 覆盖：脏 PDB/mmCIF 解析 + Auto-QC、Local Catalog 脏目录与恶意 MRC 头、
// Refinement Watch 半写抖动容错、.mvlock.json SHA-256 篡改检出与 DeliveryV2 错密/坏流防护、
// 以及 Bridge postMessage 安全来源红队校验。
import { afterEach, describe, expect, test } from 'bun:test'
import { parseStructure } from '../parser'
import { parseCcp4 } from '../ccp4'
import { useMolStore } from '../store'
import { textRegistry } from '../text-registry'
import { useAutoQcStore } from '../auto-qc'
import { useRevisionDiffStore } from '../revision-diff'
import {
  sniffCifHeader,
  sniffMrcHeader,
  useLocalCatalogStore,
  type CatalogFileLike,
} from '../local-catalog'
import {
  advanceStabilityState,
  useRefinementWatchStore,
} from '../refinement-watch'
import {
  buildReproLock,
  parseReproLock,
  verifyReproLock,
} from '../repro-lock'
import {
  gzipDecompress,
  packOfflineDeliveryV2,
  unpackOfflineDeliveryV2,
} from '../delivery-bundle'
import { isBridgeOriginAllowed } from '../bridge'

/** 构造贴近真实精修现场的“脏 PDB”：空白链 ID、负残基号、altLoc A/B、插入码 100A、修饰残基 MSE/SEP/NAG、截断 B-factor、CRLF、无 END */
function makeDirtyPdb(): string {
  const f = (n: number) => n.toFixed(3).padStart(8, ' ')
  return [
    'TITLE     DIRTY REAL-WORLD REFINEMENT SNAPSHOT',
    'REMARK   2 RESOLUTION.    3.15 ANGSTROMS.',
    // 空白链 ID（第 22 列空格）+ 负残基号 -2 + altLoc A/B
    `ATOM      1  N  AMSE    -2    ${f(0.0)}${f(0.0)}${f(0.0)}  0.60 45.20           N`,
    `ATOM      2  N  BMSE    -2    ${f(0.15)}${f(0.05)}${f(0.0)}  0.40 46.10           N`,
    `ATOM      3  CA  MSE    -2    ${f(1.46)}${f(0.0)}${f(0.0)}  1.00 42.00           C`,
    `ATOM      4  C   MSE    -2    ${f(2.01)}${f(1.42)}${f(0.0)}  1.00 41.00           C`,
    `ATOM      5  O   MSE    -2    ${f(1.25)}${f(2.39)}${f(0.0)}  1.00 40.00           O`,
    // 链 A + 插入码 100A + 磷酸化修饰残基 SEP + 截断列（无 B-factor / 元素列）
    `ATOM      6  N   SEP A 100A   ${f(3.32)}${f(1.52)}${f(0.0)}`,
    `ATOM      7  CA  SEP A 100A   ${f(3.98)}${f(2.82)}${f(0.0)}  1.00 33.50           C`,
    `ATOM      8  C   SEP A 100A   ${f(5.48)}${f(2.68)}${f(0.0)}  1.00 32.10           C`,
    `ATOM      9  O   SEP A 100A   ${f(6.05)}${f(1.62)}${f(0.0)}  1.00 31.80           O`,
    // 糖基化 NAG + 非水配体 + 水
    `HETATM   10  C1  NAG A 501    ${f(8.20)}${f(3.10)}${f(0.50)}  1.00 50.00           C`,
    `HETATM   11  C1  STI A 601    ${f(10.50)}${f(2.20)}${f(1.10)}  1.00 28.00           C`,
    `HETATM   12  O   HOH A 701    ${f(12.00)}${f(1.00)}${f(0.00)}  1.00 35.00           O`,
  ].join('\r\n') // 故意使用 CRLF 且省略 END
}

/** 构造含 5 字符配体 ID、缺失链标识 ?、缺失分辨率的脏 mmCIF */
function makeDirtyCif(): string {
  return [
    'data_dirty_cif',
    "_struct.title 'Dirty Cryo-EM model with 5-char ligand'",
    "_exptl.method 'ELECTRON MICROSCOPY'",
    '_em_3d_reconstruction.resolution ?',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.label_atom_id',
    '_atom_site.auth_comp_id',
    '_atom_site.auth_asym_id',
    '_atom_site.auth_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.type_symbol',
    'ATOM 1 N ALA ? -1 0.0 0.0 0.0 N',
    'ATOM 2 CA ALA ? -1 1.45 0.0 0.0 C',
    'ATOM 3 C ALA ? -1 2.0 1.4 0.0 C',
    'ATOM 4 O ALA ? -1 1.2 2.4 0.0 O',
    'HETATM 5 C1 LIG01 A 901 4.2 1.1 0.3 C',
    'HETATM 6 O HOH A 902 6.0 1.0 0.5 O',
  ].join('\n')
}

function makeMaliciousMrcHeader(nx: number, ny: number, nz: number): ArrayBuffer {
  const buf = new ArrayBuffer(1024)
  const dv = new DataView(buf)
  const u8 = new Uint8Array(buf)
  dv.setInt32(0, nx, true)
  dv.setInt32(4, ny, true)
  dv.setInt32(8, nz, true)
  dv.setInt32(12, 2, true) // float32
  dv.setInt32(28, nx, true)
  dv.setFloat32(40, 100.0, true)
  const magic = 'MAP '
  for (let i = 0; i < 4; i++) u8[208 + i] = magic.charCodeAt(i)
  return buf
}

function makeMockCatalogFile(name: string, payload: string | ArrayBuffer): CatalogFileLike {
  const isStr = typeof payload === 'string'
  const buf = isStr ? new TextEncoder().encode(payload).buffer : payload
  const txt = isStr ? payload : ''
  return {
    name,
    size: buf.byteLength,
    lastModified: 1_700_000_000_000,
    webkitRelativePath: `dirty_dir/${name}`,
    async text() { return txt },
    async arrayBuffer() { return buf },
    slice(start = 0, end = buf.byteLength) {
      const sliced = buf.slice(start, end)
      return {
        async arrayBuffer() { return sliced },
        async text() { return new TextDecoder().decode(sliced) },
      }
    },
  }
}

function makeOrigin(scheme: 'http' | 'https', host: string): string {
  return `${scheme}://${host}`
}

afterEach(() => {
  useLocalCatalogStore.getState().clearCatalog()
  useRefinementWatchStore.getState().stopWatch()
  useRefinementWatchStore.getState().clearHistory()
  useAutoQcStore.getState().clear()
  useRevisionDiffStore.getState().clear()
  const ids = useMolStore.getState().structures.map((s) => s.id)
  for (const id of ids) {
    useMolStore.getState().removeStructure(id)
    textRegistry.delete(id)
  }
})

describe('Phase D1: Dirty-data & adversarial production acceptance', () => {
  test('1. parses dirty PDB (blank chain, neg resSeq, altLoc, iCode, MSE/SEP/NAG, truncated cols, CRLF) & runs Auto-QC safely', () => {
    const dirtyPdb = makeDirtyPdb()
    const data = parseStructure(dirtyPdb, 'dirty_refine.pdb', 'pdb')
    expect(data.atoms.count).toBeGreaterThanOrEqual(10)
    for (let i = 0; i < data.atoms.positions.length; i++) {
      expect(Number.isFinite(data.atoms.positions[i])).toBe(true)
    }

    const id = useMolStore.getState().addStructure(data, 'dirty_refine.pdb', 1)
    textRegistry.set(id, dirtyPdb)

    const receipt = useAutoQcStore.getState().run('cryoem', { resolutionA: 3.15 })
    expect(receipt).not.toBeNull()
    expect(['pass', 'warn', 'block']).toContain(receipt!.verdict)
  })

  test('2. parses dirty mmCIF (? chain, ? resolution, 5-char ligand LIG01) in parser and Local Catalog sniffer', async () => {
    const dirtyCif = makeDirtyCif()
    const parsed = parseStructure(dirtyCif, 'dirty_em.cif', 'cif')
    expect(parsed.atoms.count).toBe(6)

    const meta = sniffCifHeader(dirtyCif)
    expect(meta.method).toBe('Cryo-EM')
    expect(meta.resolution).toBeNull()
    expect(meta.ligands).toEqual(['LIG01'])
    expect(meta.chains).toEqual(['A'])

    // 混合恶意超大 MRC 头、截断 64B MRC、0B 空 PDB 与临时文件
    const files: CatalogFileLike[] = [
      makeMockCatalogFile('dirty_em.cif', dirtyCif),
      makeMockCatalogFile('empty.pdb', ''),
      makeMockCatalogFile('bomb_header.mrc', makeMaliciousMrcHeader(999_999, 999_999, 999_999)),
      makeMockCatalogFile('truncated.mrc', new ArrayBuffer(64)),
      makeMockCatalogFile('refine.pdb.tmp', makeDirtyPdb()),
      makeMockCatalogFile('.DS_Store', 'junk'),
    ]
    const res = await useLocalCatalogStore.getState().indexFileList(files)
    expect(res.ok).toBe(true)
    // 跳过 .tmp 和 .DS_Store，保留 4 个合法后缀文件且全程无崩溃
    expect(res.count).toBe(4)

    const bomb = useLocalCatalogStore.getState().entries.find((e) => e.name === 'bomb_header.mrc')
    expect(bomb?.mapDims).toBeNull()

    // 确认 parseCcp4 对恶意超大维度头返回结构化错误而非 OOM
    const mrcCheck = parseCcp4(makeMaliciousMrcHeader(999_999, 999_999, 999_999))
    expect('error' in mrcCheck).toBe(true)
    expect(sniffMrcHeader(new ArrayBuffer(64)).mapDims).toBeNull()
  })

  test('3. Refinement Watch rejects 0-byte & flapping partial writes and survives chain/residue drift across cycles', async () => {
    // 0 字节文件不入队；尺寸抖动重置 stableTicks=1
    const step1 = advanceStabilityState(
      [
        { name: 'zero.pdb', size: 0, lastModified: 1000 },
        { name: 'writing.pdb', size: 1024, lastModified: 1000 },
      ],
      {},
      {},
      2,
    )
    expect(step1.ready.length).toBe(0)
    expect(step1.pending['zero.pdb']).toBeUndefined()
    expect(step1.pending['writing.pdb']?.stableTicks).toBe(1)

    const step2 = advanceStabilityState(
      [{ name: 'writing.pdb', size: 2048, lastModified: 1500 }],
      step1.committed,
      step1.pending,
      2,
    )
    expect(step2.ready.length).toBe(0)
    expect(step2.pending['writing.pdb']?.stableTicks).toBe(1)

    // 连续两轮稳定后才释放
    const step3 = advanceStabilityState(
      [{ name: 'writing.pdb', size: 2048, lastModified: 1500 }],
      step2.committed,
      step2.pending,
      2,
    )
    expect(step3.ready.map((r) => r.name)).toEqual(['writing.pdb'])

    // 两轮脏结构之间增删残基，仍可安全产出 Delta
    const rec1 = await useRefinementWatchStore.getState().ingestManualCycle('cycle_1.pdb', makeDirtyPdb())
    expect(rec1.cycle).toBe(1)
    const rec2 = await useRefinementWatchStore.getState().ingestManualCycle(
      'cycle_2.pdb',
      makeDirtyPdb() + '\r\nATOM     13  CA  GLY A 101      7.100   3.900   0.200  1.00 25.00           C\r\nEND',
    )
    expect(rec2.cycle).toBe(2)
    expect(rec2.baseFileName).toBe('cycle_1.pdb')
  })

  test('4. .mvlock.json detects SHA-256 coordinate tampering & DeliveryV2 rejects wrong passphrase and corrupt gzip', async () => {
    const pdb = makeDirtyPdb()
    const data = parseStructure(pdb, 'locked_model.pdb', 'pdb')
    const id = useMolStore.getState().addStructure(data, 'locked_model.pdb', 1)
    textRegistry.set(id, pdb)

    const lock = await buildReproLock({ title: 'Acceptance Lock' })
    const vOk = await verifyReproLock(lock)
    expect(vOk.status).toBe('verified')
    expect(vOk.driftedCount).toBe(0)

    // 篡改坐标文本中的 1 个字符 → 必须检出 SHA-256 漂移
    textRegistry.set(id, pdb.replace('45.20', '45.21'))
    const vDrift = await verifyReproLock(lock)
    expect(vDrift.status).toBe('drift-warning')
    expect(vDrift.driftedCount).toBe(1)

    // 损坏 JSON 与非法 schema 被 parseReproLock 安全拦截
    expect(parseReproLock('{not-valid-json').ok).toBe(false)
    expect(parseReproLock(JSON.stringify({ schema: 'wrong/v0' })).ok).toBe(false)

    // DeliveryV2 加密包：正确口令可解，错误口令必报错
    const packed = await packOfflineDeliveryV2({
      title: 'Encrypted Dirty Acceptance',
      includeMap: false,
      passphrase: 'Correct-Horse-Battery-42',
    })
    expect(packed.encrypted).toBe(true)

    let wrongPassFailed = false
    try {
      await unpackOfflineDeliveryV2(packed.bytes, { passphrase: 'Wrong-Password' })
    } catch {
      wrongPassFailed = true
    }
    expect(wrongPassFailed).toBe(true)

    const unpacked = await unpackOfflineDeliveryV2(packed.bytes, { passphrase: 'Correct-Horse-Battery-42' })
    expect(unpacked.bundle.structures.length).toBe(1)

    // 损坏 Gzip 字节流必须安全抛错而不挂死
    let corruptGzipFailed = false
    try {
      await gzipDecompress(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]))
    } catch {
      corruptGzipFailed = true
    }
    expect(corruptGzipFailed).toBe(true)
  })

  test('5. Bridge origin allowlist blocks null, javascript:, spoofed-localhost & foreign origins while allowing valid hosts', () => {
    const allowedA = makeOrigin('https', 'app.example.com')
    const allowedB = makeOrigin('https', 'portal.example.org')
    const opts = {
      currentOrigin: makeOrigin('http', 'localhost:3014'),
      envAllowed: `${allowedA}, ${allowedB}`,
      localStorageAllowed: null,
    }

    // 红队恶意来源全部拦截
    expect(isBridgeOriginAllowed('', opts)).toBe(false)
    expect(isBridgeOriginAllowed('null', opts)).toBe(false)
    expect(isBridgeOriginAllowed(['javascript', 'void(0)'].join(':'), opts)).toBe(false)
    expect(isBridgeOriginAllowed(makeOrigin('http', 'localhost.example.com'), opts)).toBe(false)
    expect(isBridgeOriginAllowed(makeOrigin('http', '127.0.0.1.example.com'), opts)).toBe(false)
    expect(isBridgeOriginAllowed(makeOrigin('https', 'untrusted.example.net'), opts)).toBe(false)

    // 合法同源、本机跨端口回环与显式生产白名单放行
    expect(isBridgeOriginAllowed(makeOrigin('http', 'localhost:3014'), opts)).toBe(true)
    expect(isBridgeOriginAllowed(makeOrigin('http', 'localhost:3003'), opts)).toBe(true)
    expect(isBridgeOriginAllowed(makeOrigin('http', '127.0.0.1:8080'), opts)).toBe(true)
    expect(isBridgeOriginAllowed(allowedA, opts)).toBe(true)
    expect(isBridgeOriginAllowed(allowedB, opts)).toBe(true)
  })
})

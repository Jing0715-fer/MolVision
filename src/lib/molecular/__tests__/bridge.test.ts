import { describe, expect, test } from 'bun:test'
import {
  BRIDGE_CAPABILITIES,
  BRIDGE_PROTOCOL,
  isBridgeOriginAllowed,
  parseMolVisionBundle,
  type BridgeOutboundMessage,
} from '../bridge'
import { buildBridgeLaunchUrl, buildEmbedCardUrl, createMolVisionBridge } from '../bridge-client'

describe('v6.3-C MolVision Bridge v1 contract & host SDK', () => {
  test('parses dual-revision MolVisionBundleV1 with headReceptor, autoDiff, and readOnly', () => {
    const res = parseMolVisionBundle({
      version: 1,
      workspace: 'cryoem',
      readOnly: true,
      autoDiff: true,
      autoSwipe: true,
      receptor: { name: 'Model v1', pdbId: '4HHB' },
      headReceptor: { name: 'Model v2', pdbId: '2HHB' },
      meta: { sourceApp: 'TargetEval', projectId: 'P-101' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.bundle.headReceptor?.pdbId).toBe('2HHB')
      expect(res.bundle.autoDiff).toBe(true)
      expect(res.bundle.readOnly).toBe(true)
    }
  })

  test('buildBridgeLaunchUrl encodes bundle64 and read-only query flags', () => {
    const url = buildBridgeLaunchUrl('https://molvision.local/', {
      version: 1,
      readOnly: true,
      receptor: { name: '1CRN', pdbId: '1CRN' },
    })
    expect(url).toContain('bundle64=')
    expect(url).toContain('mode=review&readonly=1')
  })

  test('createMolVisionBridge dispatches inbound commands, enforces origin, and resolves READY', async () => {
    const sent: Array<{ msg: unknown; origin: string }> = []
    let listener: ((ev: MessageEvent) => void) | null = null
    const mockTarget = {
      postMessage: (msg: unknown, origin: string) => { sent.push({ msg, origin }) },
    }
    const mockHost = {
      addEventListener: (_t: 'message', fn: (ev: MessageEvent) => void) => { listener = fn },
      removeEventListener: () => { listener = null },
    }

    const client = createMolVisionBridge(mockTarget, {
      targetOrigin: 'https://molvision.local',
      hostWindow: mockHost,
    })

    const received: BridgeOutboundMessage[] = []
    client.on((m) => received.push(m))

    client.runDiff({ baseName: '4HHB', headName: '2HHB', swipe: true })
    client.setSwipe(true, 0.4)
    expect(sent.length).toBe(2)
    expect((sent[0].msg as { type: string }).type).toBe('RUN_DIFF')
    expect((sent[1].msg as { type: string; split?: number }).split).toBe(0.4)

    // Untrusted origin is ignored
    const dispatch = (ev: MessageEvent) => (listener as ((e: MessageEvent) => void) | null)?.(ev)
    dispatch({
      origin: 'https://evil.example',
      data: { protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1 },
    } as MessageEvent)
    expect(received.length).toBe(0)

    // Trusted origin resolves waitForReady
    const readyPromise = client.waitForReady(2000)
    dispatch({
      origin: 'https://molvision.local',
      data: { protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1 },
    } as MessageEvent)
    await readyPromise
    expect(received.length).toBe(1)
    expect(received[0].type).toBe('READY')

    client.destroy()
    expect(listener).toBeNull()
  })
})

describe('v7.0-B cross-port loopback allowlist, calibration forwarding & capabilities handshake', () => {
  test('isBridgeOriginAllowed allows localhost cross-port, env allowlist, and blocks unapproved external origins', () => {
    expect(isBridgeOriginAllowed('http://localhost:3000', { currentOrigin: 'http://localhost:3014' })).toBe(true)
    expect(isBridgeOriginAllowed('http://localhost:3014', { currentOrigin: 'http://localhost:3014' })).toBe(true)
    expect(isBridgeOriginAllowed('https://molvision.local', { envAllowed: 'https://molvision.local' })).toBe(true)
    expect(isBridgeOriginAllowed('https://molvision.local', { currentOrigin: 'http://localhost:3014' })).toBe(false)
  })

  test('forwards resolutionA/regime in embed URL & RUN_AUTO_QC and resolves READY capabilities', async () => {
    const url = buildEmbedCardUrl('http://localhost:3014/', {
      pdb: '4HHB',
      autoqc: 'cryoem',
      res: 3.8,
      regime: 'membrane',
    })
    expect(url).toContain('autoqc=cryoem')
    expect(url).toContain('res=3.8')
    expect(url).toContain('regime=membrane')

    const sent: unknown[] = []
    let listener: ((ev: MessageEvent) => void) | null = null
    const client = createMolVisionBridge(
      { postMessage: (m) => sent.push(m) },
      {
        targetOrigin: 'http://localhost:3014',
        hostWindow: {
          addEventListener: (_t, fn) => { listener = fn },
          removeEventListener: () => { listener = null },
        },
      },
    )
    let readyCaps: readonly string[] = []
    client.onReady((c) => { readyCaps = c })
    const p = client.waitForReady(1000)
    ;(listener as ((e: MessageEvent) => void) | null)?.({
      origin: 'http://localhost:3014',
      data: { protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1, capabilities: BRIDGE_CAPABILITIES },
    } as MessageEvent)
    const caps = await p
    expect(caps).toContain('adaptive-calibration')
    expect(caps).toContain('delivery-v2')
    expect(caps).toContain('lockfile-v1')
    expect(readyCaps).toContain('autoqc-v2')
    expect(client.getCapabilities()).toContain('signoff')

    client.runAutoQc('cryoem', { resolutionA: 4.1, regime: 'membrane' })
    client.exportLockfile({ title: 'Milestone Lock' })
    client.exportMethodsTable({ format: 'latex', title: 'Fig 2 Methods' })
    expect(sent[0]).toEqual({
      protocol: BRIDGE_PROTOCOL,
      type: 'RUN_AUTO_QC',
      profile: 'cryoem',
      resolutionA: 4.1,
      regime: 'membrane',
    })
    expect(sent[1]).toEqual({
      protocol: BRIDGE_PROTOCOL,
      type: 'EXPORT_LOCKFILE',
      title: 'Milestone Lock',
    })
    expect(sent[2]).toEqual({
      protocol: BRIDGE_PROTOCOL,
      type: 'EXPORT_METHODS_TABLE',
      format: 'latex',
      title: 'Fig 2 Methods',
    })
    client.destroy()
  })
})

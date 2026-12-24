import { describe, expect, test } from 'bun:test'
import { BRIDGE_PROTOCOL, parseMolVisionBundle, type BridgeOutboundMessage } from '../bridge'
import { buildBridgeLaunchUrl, createMolVisionBridge } from '../bridge-client'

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
    listener?.({
      origin: 'https://evil.example',
      data: { protocol: BRIDGE_PROTOCOL, type: 'READY', version: 1 },
    } as MessageEvent)
    expect(received.length).toBe(0)

    // Trusted origin resolves waitForReady
    const readyPromise = client.waitForReady(2000)
    listener?.({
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

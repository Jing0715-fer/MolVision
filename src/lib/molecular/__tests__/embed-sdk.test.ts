// MolVision v6.7-B 零依赖跨仓库宿主脚本 public/molvision-embed-sdk.js 单元测试
import { describe, expect, test } from 'bun:test'
import path from 'node:path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdk = require(path.resolve(process.cwd(), 'public/molvision-embed-sdk.js'))

describe('public/molvision-embed-sdk.js (v6.7-B)', () => {
  test('builds embed card URLs, iframe snippets, and bundle64 launch URLs', () => {
    const url = sdk.buildEmbedCardUrl('http://localhost:3014/', {
      pdb: '4HHB',
      head: '2HHB',
      swipe: true,
      spin: true,
      caption: 'Base vs Head',
      bg: 'dark',
    })
    expect(url).toContain('embed=card')
    expect(url).toContain('pdb=4HHB')
    expect(url).toContain('head=2HHB')
    expect(url).toContain('swipe=1')
    expect(url).toContain('bg=dark')

    const snippet = sdk.buildEmbedIframeSnippet(url, { title: 'Test <Card>', height: 400 })
    expect(snippet).toContain('<iframe ')
    expect(snippet).toContain('title="Test &lt;Card&gt;"')
    expect(snippet).toContain('height="400"')

    const launch = sdk.buildBridgeLaunchUrl('http://localhost:3014/', {
      protocol: sdk.BRIDGE_PROTOCOL,
      workspace: 'cryoem',
      readOnly: true,
    })
    expect(launch).toContain('bundle64=')
    expect(launch).toContain('mode=review&readonly=1')
  })

  test('createMolVisionBridge completes READY handshake and dispatches inbound/outbound events', async () => {
    const sent: Array<{ msg: unknown; origin: string }> = []
    let registeredListener: ((ev: { origin: string; data: unknown }) => void) | null = null

    const mockTarget = {
      postMessage: (msg: unknown, origin: string) => {
        sent.push({ msg, origin })
      },
    }
    const mockHost = {
      addEventListener: (_type: string, fn: (ev: { origin: string; data: unknown }) => void) => {
        registeredListener = fn
      },
      removeEventListener: () => {
        registeredListener = null
      },
    }

    const bridge = sdk.createMolVisionBridge(mockTarget, {
      targetOrigin: 'http://localhost:3014',
      hostWindow: mockHost,
    })

    const received: unknown[] = []
    bridge.on((msg: unknown) => received.push(msg))

    const readyPromise = bridge.waitForReady(500)
    let onReadyCaps: string[] = []
    bridge.onReady((caps: string[]) => { onReadyCaps = caps })
    const dispatch = (ev: { origin: string; data: unknown }) =>
      (registeredListener as ((e: { origin: string; data: unknown }) => void) | null)?.(ev)
    dispatch({
      origin: 'http://localhost:3014',
      data: { protocol: sdk.BRIDGE_PROTOCOL, type: 'READY', version: 1, capabilities: ['autoqc-v2', 'adaptive-calibration'] },
    })
    const caps = await readyPromise
    expect(caps).toContain('adaptive-calibration')
    expect(onReadyCaps).toContain('autoqc-v2')
    expect(bridge.getCapabilities()).toContain('adaptive-calibration')

    bridge.runAutoQc('cryoem', { resolutionA: 3.8, regime: 'membrane' })
    bridge.runDiff({ swipe: true })
    bridge.setSwipe(true, 0.5)
    expect(sent.length).toBe(3)
    expect(sent[0].msg).toEqual({
      protocol: sdk.BRIDGE_PROTOCOL,
      type: 'RUN_AUTO_QC',
      profile: 'cryoem',
      resolutionA: 3.8,
      regime: 'membrane',
    })
    expect((sent[1].msg as { type: string; swipe?: boolean }).type).toBe('RUN_DIFF')
    expect((sent[1].msg as { swipe?: boolean }).swipe).toBe(true)
    expect((sent[2].msg as { type: string; split?: number }).split).toBe(0.5)

    // 校验非目标 origin 的消息被隔离
    dispatch({
      origin: 'http://evil.local:9999',
      data: { protocol: sdk.BRIDGE_PROTOCOL, type: 'REVIEW_SIGNED_OFF' },
    })
    expect(received.length).toBe(1) // 仅含 READY

    bridge.destroy()
    expect(registeredListener).toBeNull()
  })
})

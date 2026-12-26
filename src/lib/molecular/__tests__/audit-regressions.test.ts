import { describe, expect, test } from 'bun:test'
import { sanitizeBaseURL } from '../agent/providers'
import { isBridgeOriginAllowed } from '../bridge'
import { buildEmbedIframeSnippet } from '../bridge-client'
import { parseActivityCsv } from '../sar-workbench'
import { parseStructure } from '../parser'
import { dataRegistry, useMolStore } from '../store'
import { computeRevisionDiff } from '../revision-diff'

describe('Security & P0 Audit Regression Guards', () => {
  test('sanitizeBaseURL blocks cloud IMDS / link-local / unspecified hosts while allowing valid endpoints', () => {
    expect(sanitizeBaseURL('http://169.254.169.254/latest/meta-data').ok).toBe(false)
    expect(sanitizeBaseURL('http://metadata.google.internal/computeMetadata/v1').ok).toBe(false)
    expect(sanitizeBaseURL('http://0.0.0.0:8080/v1').ok).toBe(false)
    expect(sanitizeBaseURL('http://[fe80::1]/v1').ok).toBe(false)
    expect(sanitizeBaseURL('https://api.openai.com/v1').ok).toBe(true)
    expect(sanitizeBaseURL('http://127.0.0.1:11434/v1').ok).toBe(true)
  })

  test('isBridgeOriginAllowed rejects opaque null origin and remote->loopback cross-origin', () => {
    expect(isBridgeOriginAllowed('null', { currentOrigin: 'https://molvision.example' })).toBe(false)
    expect(isBridgeOriginAllowed('', { currentOrigin: 'https://molvision.example' })).toBe(false)
    expect(isBridgeOriginAllowed('http://localhost:3000', { currentOrigin: 'https://molvision.example' })).toBe(false)
    expect(isBridgeOriginAllowed('http://localhost:3000', { currentOrigin: 'http://localhost:3014' })).toBe(true)
  })

  test('buildEmbedIframeSnippet rejects javascript: and data: URL injection', () => {
    expect(() => buildEmbedIframeSnippet('javascript:alert(1)')).toThrow()
    expect(() => buildEmbedIframeSnippet('data:text/html,<script>alert(1)</script>')).toThrow()
    expect(() => buildEmbedIframeSnippet('//evil.example/card')).toThrow()
    expect(buildEmbedIframeSnippet('https://molvision.local/?embed=card&pdb=4HHB', { height: Number.NaN })).toContain('height="420"')
  })

  test('parseActivityCsv does not misreport pIC50 column as IC50_nM', () => {
    const map = parseActivityCsv('Name,pIC50\nCmpd1,5.0\nCmpd2,8.2\n')
    const c1 = map.get('cmpd1')
    const c2 = map.get('cmpd2')
    expect(c1?.pIC50).toBe(5)
    expect(c1?.ic50nM).toBeNull()
    expect(c2?.pIC50).toBe(8.2)
    expect(c2?.ic50nM).toBeNull()
  })

  test('computeRevisionDiff transforms rotated head coordinates with 3x3 quatToMatrix without NaN', () => {
    const baseLines: string[] = []
    const headLines: string[] = []
    const coords = [
      [0, 0, 0],
      [3.8, 0, 0],
      [3.8, 3.8, 0],
      [7.6, 3.8, 2.0],
      [7.6, 7.6, 2.0],
    ]
    const theta = Math.PI / 2
    const c = Math.cos(theta)
    const s = Math.sin(theta)
    coords.forEach(([x, y, z], i) => {
      const seq = i + 1
      baseLines.push(`ATOM  ${String(seq).padStart(5)}  CA  ALA A${String(seq).padStart(4)}    ${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00           C`)
      const rx = x * c - y * s + 10
      const ry = x * s + y * c - 5
      const rz = z + 3
      headLines.push(`ATOM  ${String(seq).padStart(5)}  CA  ALA A${String(seq).padStart(4)}    ${rx.toFixed(3).padStart(8)}${ry.toFixed(3).padStart(8)}${rz.toFixed(3).padStart(8)}  1.00 20.00           C`)
    })
    baseLines.push('END')
    headLines.push('END')

    const baseData = parseStructure(baseLines.join('\n'), 'rev_base', 'pdb', 'rev_base_id')
    const headData = parseStructure(headLines.join('\n'), 'rev_head', 'pdb', 'rev_head_id')
    const st = useMolStore.getState()
    const baseId = st.addStructure(baseData, 'rev_base', 1)
    const headId = st.addStructure(headData, 'rev_head', 1)
    dataRegistry.set(baseId, baseData)
    dataRegistry.set(headId, headData)

    try {
      const rep = computeRevisionDiff(baseId, headId, 1.0)
      expect(rep).not.toBeNull()
      expect(Number.isFinite(rep!.globalCaRmsd)).toBe(true)
      expect(rep!.globalCaRmsd).toBeLessThan(0.01)
      expect(rep!.movedCount).toBe(0)
    } finally {
      useMolStore.getState().removeStructure(baseId)
      useMolStore.getState().removeStructure(headId)
    }
  })
})

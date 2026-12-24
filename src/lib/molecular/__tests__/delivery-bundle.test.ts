import { describe, expect, test } from 'bun:test'
import {
  buildDeliveryBundle,
  buildSignOffReceipt,
  parseDeliveryBundle,
  useDeliveryStore,
} from '../delivery-bundle'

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

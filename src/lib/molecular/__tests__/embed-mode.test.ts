import { describe, expect, test } from 'bun:test'
import { buildFullStudioUrl, parseEmbedSearchParams } from '../embed-mode'
import { buildEmbedCardUrl, buildEmbedIframeSnippet } from '../bridge-client'

describe('v6.4 embeddable 3D card mode (?embed=card) & snippet builders', () => {
  test('defaults to studio mode when embed param is absent', () => {
    const cfg = parseEmbedSearchParams('?pdb=1CRN')
    expect(cfg.mode).toBe('studio')
    expect(cfg.pdb).toBe('1CRN')
    expect(cfg.swipe).toBe(false)
    expect(cfg.spin).toBe(false)
    expect(cfg.hideHud).toBe(false)
  })

  test('parses full dual-revision swipe card params accurately', () => {
    const cfg = parseEmbedSearchParams('?embed=card&pdb=4HHB&head=2HHB&swipe=1&spin=true&bg=dark&caption=Hb%20Diff&hidehud=1')
    expect(cfg.mode).toBe('card')
    expect(cfg.pdb).toBe('4HHB')
    expect(cfg.head).toBe('2HHB')
    expect(cfg.swipe).toBe(true)
    expect(cfg.spin).toBe(true)
    expect(cfg.bg).toBe('dark')
    expect(cfg.caption).toBe('Hb Diff')
    expect(cfg.hideHud).toBe(true)
  })

  test('buildFullStudioUrl strips embed and hidehud while keeping structure params', () => {
    const full = buildFullStudioUrl('http://localhost:3014/?embed=card&pdb=4HHB&head=2HHB&hidehud=1&mode=review')
    expect(full).not.toContain('embed=')
    expect(full).not.toContain('hidehud=')
    expect(full).toContain('pdb=4HHB')
    expect(full).toContain('head=2HHB')
    expect(full).toContain('mode=review')
  })

  test('buildEmbedCardUrl & buildEmbedIframeSnippet produce valid escaped HTML iframe', () => {
    const url = buildEmbedCardUrl('http://localhost:3014/', {
      pdb: '4HHB',
      head: '2HHB',
      swipe: true,
      bg: 'dark',
      caption: 'Hb A vs B',
    })
    expect(url).toContain('embed=card')
    expect(url).toContain('pdb=4HHB')
    expect(url).toContain('head=2HHB')
    expect(url).toContain('swipe=1')

    const html = buildEmbedIframeSnippet(url, { title: 'Hb "A&B"', height: 480 })
    expect(html).toContain('<iframe ')
    expect(html).toContain('height="480"')
    expect(html).toContain('title="Hb &quot;A&amp;B&quot;"')
    expect(html).toContain('allowfullscreen')
  })
})

// @vitest-environment jsdom
// Identify in loud rooms (wizard-music#130, switch club-identify): Hunts says short clips match better and shows how
// many windows heard each match; with the switch off the sheet is unchanged.
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

const id = '11111111-2222-4333-8444-555555555555'
const hunt = (duration_s: number, status = 'has_leads') => ({
  id, created_at: '2026-11-30T20:00:00Z', status, duration_s, retention_state: 'active', best_title: status === 'has_leads' ? 'Losing It' : null, best_artist: status === 'has_leads' ? 'FISHER' : null,
  audio_url: '/a', original_url: '/a?kind=original', export_url: '/a?kind=export',
  candidates: status === 'has_leads' ? [{ id: 1, title: 'Losing It', artist: 'FISHER', provider: 'shazam', confidence: 5, raw_json: { consensus: { windows: 3, agree: 2, score: 5, of: 3, preprocess: 'normalized-window' } } }] : [],
  attempts: [{ id: 1, provider: 'shazamio', outcome: status === 'has_leads' ? 'match' : 'no_match', preprocess: 'normalized-window', segment_start_s: 2, segment_end_s: 12, confidence: status === 'has_leads' ? 5 : null }],
})
let root: Root | undefined

async function render(on: boolean, h: ReturnType<typeof hunt>) {
  vi.resetModules()
  localStorage.clear()
  const transaction = () => {
    const t: any = {}
    queueMicrotask(() => queueMicrotask(() => t.oncomplete?.()))
    t.objectStore = () => ({ put: () => undefined, delete: () => undefined, getAll: () => { const q: any = { result: [] }; queueMicrotask(() => q.onsuccess?.()); return q } })
    return t
  }
  vi.stubGlobal('indexedDB', { open: () => { const r: any = { result: { transaction, close: () => undefined } }; queueMicrotask(() => r.onsuccess?.()); return r } })
  vi.stubGlobal('WizardApp', { capture: { pending: async () => [], ack: async () => undefined }, view: { isVisible: () => false }, shell: { toast: () => undefined } })
  vi.stubGlobal('WzSheet', { open: (d: HTMLDialogElement) => d.setAttribute('open', ''), close: (d: HTMLDialogElement) => d.removeAttribute('open') })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    if (url.includes('/api/view/switches')) return ok({ switches: [{ id: 'club-identify', on }] })
    if (url.endsWith('/captures')) return ok({ captures: [h] })
    if (url.includes('/captures/')) return ok(h)
    return ok({})
  }))
  const { identifyControl } = await import('../src/music/identify')
  const { IdentifyView } = await import('../src/music/IdentifyView')
  await identifyControl.refresh(); identifyControl.open()
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => root!.render(<IdentifyView notify={() => undefined} />))
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
  const list = host.textContent || ''
  await act(async () => { await identifyControl.detail(id) })
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
  return { list, sheet: document.querySelector('dialog')?.textContent || '' }
}

afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.innerHTML = ''; vi.unstubAllGlobals() })

it('switch on: a short unmatched clip says longer clips match better, in the list and the sheet', async () => {
  const { list, sheet } = await render(true, hunt(7.2, 'no_match'))
  expect(list).toContain('No match · audio kept · Longer clips match better')
  expect(sheet).toContain('This clip is 7 seconds. Longer clips match better: 12 seconds or more.')
  expect(sheet).toContain('2–12 s')
})

it('switch on: a match shows how many windows heard it and its score', async () => {
  const { sheet } = await render(true, hunt(13.2))
  expect(sheet).toContain('Heard in 3 of 3 windows · same spot in the song')
  expect(sheet).toContain('score 5')
  expect(sheet).not.toContain('Longer clips match better')
})

it('switch off: nothing new in Hunts', async () => {
  const { list, sheet } = await render(false, hunt(7.2, 'no_match'))
  expect(list).not.toContain('Longer clips')
  expect(sheet).not.toContain('Longer clips')
  expect(sheet).not.toContain('2–12 s')
  const matched = await render(false, hunt(13.2))
  expect(matched.sheet).not.toContain('Heard in')
  expect(matched.sheet).not.toContain('score')
})

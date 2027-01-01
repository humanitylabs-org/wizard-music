// @vitest-environment jsdom
// wizard-os#2017: a link from the agent's tools (#playlist=<id>) opens exactly that playlist, cold, while Music is open,
// over a genre page, and for one made a moment ago; one that is gone says so.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MusicApp } from '../src/music/MusicApp'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)) }) }
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const A = 'a'.repeat(24), B = 'b'.repeat(24), NEW = 'c'.repeat(24)
const list = (id: string, name: string) => ({ id, name, description: '', trackIds: [`yt:${id}`], count: 1, createdAt: 1, updatedAt: 1 })
const full = (id: string, name: string) => ({ ...list(id, name), tracks: [{ id: `yt:${id}`, title: `Song of ${name}`, artist: 'Artist', album: '', durationMs: 1000, source: 'youtube', art: '', stream: '' }] })
const song = { id: 'yt:l', title: 'Liked one', artist: 'Artist', album: '', durationMs: 1000, source: 'youtube', art: '', stream: '', liked: true }
let homeHeld: Promise<void> | undefined
let root: Root | null, host: HTMLDivElement, said: string[], scrolled: string[]

beforeEach(() => {
  said = []; scrolled = []; root = null; homeHeld = undefined
  history.replaceState({ wizardMusic: 'root' }, '', '/')
  Element.prototype.scrollIntoView = function () { scrolled.push(this.textContent || '') }
  vi.stubGlobal('WizardApp', { back: { register: () => () => undefined, useHistory: () => () => undefined }, view: { isVisible: () => true } })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/song-playlists')) return ok({ playlists: [list(A, 'Morning run'), list(B, 'Dinner')] })
    const one = { [A]: 'Morning run', [B]: 'Dinner', [NEW]: 'Made just now' }[url.split('/').at(-1)!]
    if (url.includes('/api/song-playlists/')) return one ? ok(full(url.split('/').at(-1)!, one)) : { ok: false, status: 404, json: async () => ({}) }
    if (url.includes('/api/home')) await homeHeld
    if (url.includes('/api/home')) return ok({ sources: [], vibes: [], liked: [song], recent: [], library: [], taste: { avoid: [] } })
    if (url.includes('/api/liked/genres')) return ok({ total: 1, tagged: 1, untagged: 0, pending: 0, genres: [{ genre: 'house', label: 'House', count: 1, subs: [] }] })
    if (url.includes('/api/liked/genre?')) return ok({ genre: 'house', label: 'House', sub: '', subLabel: '', count: 1, subs: [], tracks: [{ ...song, genres: ['House'] }] })
    return ok({})
  }))
})
afterEach(async () => { await act(async () => { root?.unmount() }); host?.remove(); vi.unstubAllGlobals() })

async function mount() {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => { root!.render(<MusicApp onOpenNowPlaying={() => undefined} notify={(m) => said.push(m)} />) })
  await settle()
}
const tap = async (id: string) => { await act(async () => { location.hash = '#playlist=' + id }); await settle() }
const open = () => [...host.querySelectorAll('.music-song-playlists [aria-expanded="true"]')].map((b) => b.textContent)

it('opens the linked playlist on a cold start and drops the link', async () => {
  history.replaceState(null, '', '/#playlist=' + B)
  await mount()
  expect(open()).toHaveLength(1); expect(open()[0]).toContain('Dinner'); expect(host.textContent).toContain('Song of Dinner')
  expect(location.hash).toBe(''); expect(scrolled.at(-1)).toContain('Dinner')
})

it('scrolls to it only once Home has put its sections above it', async () => {
  let go = () => undefined as void
  homeHeld = new Promise((r) => { go = () => r() })
  history.replaceState(null, '', '/#playlist=' + B)
  await mount()
  expect(open()[0]).toContain('Dinner'); expect(scrolled).toEqual([])
  go(); await settle()
  expect(scrolled.at(-1)).toContain('Dinner')
})

it('opens it while Music is open, over a genre page, and one made a moment ago', async () => {
  await mount(); await tap(A)
  expect(open()[0]).toContain('Morning run')
  await act(async () => { (host.querySelector('[aria-label="Your genres"] button') as HTMLElement).click() }); await settle()
  expect(host.querySelector('.music-song-playlists')).toBeNull()
  await tap(B)
  expect(open()).toHaveLength(1); expect(open()[0]).toContain('Dinner')
  await tap(NEW)
  expect(open()).toHaveLength(1); expect(open()[0]).toContain('Made just now'); expect(scrolled.at(-1)).toContain('Made just now')
})

it('says so when the playlist is gone', async () => {
  await mount(); await tap('d'.repeat(24))
  expect(open()).toHaveLength(0); expect(said).toContain('That playlist is gone.')
})

it('stops under the search bar, and closes the New playlist sheet', async () => {
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('music-searchbar') ? 84 : 0 })
  await mount()
  await act(async () => { ([...host.querySelectorAll('button')].find((b) => b.textContent === 'New playlist') as HTMLElement).click() })
  const sheet = () => document.querySelector('[aria-label="New playlist"]')
  expect(sheet()).not.toBeNull()
  await tap(A)
  expect(sheet()).toBeNull()
  expect((host.querySelector('.music-song-playlists [aria-expanded="true"]')!.closest('.music-list > div') as HTMLElement).style.scrollMarginTop).toBe('92px')
  height.mockRestore()
})

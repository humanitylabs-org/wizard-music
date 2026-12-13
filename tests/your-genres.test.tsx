// @vitest-environment jsdom
// wizard-music#154: Your genres. Liked songs grouped by genre (switch liked-genres, off by default): a chip row in
// Liked (Home and View all), a genre page with Play all / Shuffle and sub-style chips, a per-song genre fix, Back
// genre page -> chip row -> Home, and MCP liked_genres / liked_by_genre. With the switch off nothing changes.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MusicApp } from '../src/music/MusicApp'
import { installMusicBack } from '../src/music/back'
import { SWITCHES } from '../server/switches.mjs'
import { musicRoute } from '../server/music.mjs'
import { likedGenreRequest as genreRequest, handleMcp } from '../server/mcp.mjs'
import { readFileSync } from 'node:fs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve() }
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
const track = (n: number) => ({ id: `yt:t${n}`, title: `Song ${n}`, artist: 'Artist', album: '', durationMs: 200000, source: 'youtube', art: '', stream: '', liked: true })
const ALL = Array.from({ length: 12 }, (_, n) => track(n))
const HOME = { sources: [], vibes: [], liked: ALL, recent: [], library: [], taste: { avoid: [] } }
const GENRES = { total: 12, tagged: 11, untagged: 1, pending: 0, genres: [
  { genre: 'synthwave', label: 'Synthwave', count: 7, subs: [{ genre: 'darksynth', label: 'Darksynth', count: 3 }, { genre: 'outrun', label: 'Outrun', count: 2 }] },
  { genre: 'deep house', label: 'Deep house', count: 4, subs: [] },
  { genre: 'untagged', label: 'Untagged', count: 1, subs: [] },
] }
const page = (sub: string) => ({ genre: 'synthwave', label: 'Synthwave', sub, subLabel: sub ? 'Darksynth' : '', count: sub ? 3 : 7, subs: GENRES.genres[0].subs,
  tracks: ALL.slice(0, sub ? 3 : 7).map((t) => ({ ...t, genres: ['Synthwave'] })) })

type Handler = { canGoBack: () => boolean; back: () => boolean }
let handlers: Handler[], isRoot: (() => boolean) | null, root: Root | null, host: HTMLDivElement | null
let uninstall: (() => void) | null, switchOn: boolean, calls: { url: string; body?: string }[], loaded: unknown[]
const wizardBack = {
  register(h: Handler) { handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } },
  useHistory({ isRoot: fn }: { isRoot: () => boolean }) { isRoot = fn; const h = { canGoBack: () => false, back: () => false }; handlers.push(h); return () => { handlers = handlers.filter((x) => x !== h) } },
}
const shellBack = () => { for (let i = handlers.length - 1; i >= 0; i--) { const h = handlers[i]; if (h.canGoBack()) return h.back() } return false }

beforeEach(() => {
  handlers = []; isRoot = null; uninstall = null; switchOn = false; calls = []; loaded = []
  history.replaceState({ wizardMusic: 'root' }, '')
  localStorage.clear()
  vi.stubGlobal('WizardApp', { back: wizardBack, view: { isVisible: () => true } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body as string | undefined })
    if (url.includes('/api/view/switches')) return ok({ switches: [{ id: 'liked-genres', on: switchOn }] })
    if (url.includes('/api/home')) return ok(HOME)
    if (url.includes('/api/liked/genres')) return ok(GENRES)
    if (url.includes('/api/liked/genre-fix')) return ok({ id: 'yt:t0', genres: ['Deep house'] })
    if (url.includes('/api/liked/genre?')) return ok(page(new URL(url, 'http://x').searchParams.get('sub') || ''))
    if (url.includes('/api/liked')) return ok({ tracks: ALL })
    return ok({})
  }))
})
afterEach(async () => {
  await act(async () => { await flush(); root?.unmount() })
  uninstall?.(); host?.remove(); root = null; host = null
  document.querySelectorAll('dialog').forEach((d) => d.remove())
  vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear()
})

async function mountMusic() {
  host = document.createElement('div'); document.body.append(host)
  root = createRoot(host)
  await act(async () => { root!.render(<MusicApp onOpenNowPlaying={() => undefined} notify={() => undefined} />); await flush() })
  await act(async () => { await flush() })
  uninstall = installMusicBack(wizardBack, { identifyOpen: () => false, identifyBack: () => false, nowPlaying: () => false, closeNowPlaying: () => undefined })
  return host
}
const chipsIn = (el: Element | null) => [...(el?.querySelectorAll('[aria-label="Your genres"] button') ?? [])].map((b) => b.textContent)
const click = async (el: Element | undefined | null) => { await act(async () => { (el as HTMLElement).click(); await flush() }); await act(async () => { await flush() }) }

describe('Your genres (wizard-music#154)', () => {
  it('ships behind one off-by-default app switch linked to the issue; routes and tools only answer when on', async () => {
    const sw = SWITCHES.find((x) => x.id === 'liked-genres')!
    expect(sw.default).toBe(false)
    expect(sw.issues).toEqual(['humanitylabs-org/wizard-music#154'])
    expect(musicRoute('GET', '/api/liked/genres')).toBe('api')
    expect(musicRoute('GET', '/api/liked/genre')).toBe('api')
    expect(musicRoute('POST', '/api/liked/genre-fix')).toBe('api')
    expect(readFileSync('server/index.mjs', 'utf8')).toMatch(/liked\\\/\(genres\|genre\|genre-fix\).*switchOn\('liked-genres'\)/)
    expect(genreRequest('liked_genres', {})).toBe('/wizard-music/api/liked/genres')
    expect(genreRequest('liked_by_genre', { genre: 'deep house' })).toBe('/wizard-music/api/liked/genre?name=deep+house')
    expect(genreRequest('liked_by_genre', { genre: 'synthwave', sub: 'darksynth' })).toBe('/wizard-music/api/liked/genre?name=synthwave&sub=darksynth')
    expect(genreRequest('liked_by_genre', {})).toBeNull()
    expect(genreRequest('liked_genres', { x: 1 })).toBeNull()
    const list = async (likedGenres: boolean) => {
      let sent: { result?: { tools: { name: string }[] } } = {}
      const req = (async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) })() as unknown as { method: string; headers: Record<string, string> }
      Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' } })
      await handleMcp(req, {}, (_res: unknown, _status: number, body: typeof sent) => { sent = body }, 1, { likedGenres })
      return sent.result!.tools.map((t) => t.name)
    }
    expect(await list(false)).not.toContain('liked_genres')
    expect(await list(true)).toEqual(expect.arrayContaining(['liked_genres', 'liked_by_genre', 'playlist_list']))
  })

  it('switch off: no chip row and no genre request', async () => {
    const view = await mountMusic()
    expect(view.querySelector('[aria-label="Your genres"]')).toBeNull()
    expect(calls.some((c) => c.url.includes('/api/liked/genre'))).toBe(false)
  })

  it('switch on: chips in Liked on Home (biggest first, Untagged last), a genre page with Play all, Shuffle and sub chips; Back goes chip row then Home', async () => {
    switchOn = true
    const view = await mountMusic()
    expect(chipsIn(view.querySelector('section[aria-label="Liked songs"]'))).toEqual(['Synthwave7', 'Deep house4', 'Untagged1'])
    expect(view.querySelector('[aria-label="Your genres"] h4')!.textContent).toBe('Your genres')
    // View all shows the same row above the full list
    await click([...view.querySelectorAll('button')].find((b) => b.textContent === 'View all'))
    const all = view.querySelector('section[aria-label="All liked songs"]')!
    expect(chipsIn(all)).toEqual(['Synthwave7', 'Deep house4', 'Untagged1'])
    expect(all.querySelector('[aria-label="Your genres"] + .music-list, [aria-label="Your genres"] ~ .music-list')).not.toBeNull()
    await click(all.querySelector('[aria-label="Your genres"] button'))
    const genre = view.querySelector('section[aria-label="Synthwave, liked songs"]')!
    expect(genre).not.toBeNull()
    expect(genre.querySelectorAll('.music-row').length).toBe(7)
    expect([...genre.querySelectorAll('.music-section-actions button')].map((b) => b.textContent)).toEqual(['Play all', 'Shuffle'])
    expect([...genre.querySelectorAll('[aria-label="Styles in Synthwave"] button')].map((b) => b.textContent)).toEqual(['All', 'Darksynth3', 'Outrun2'])
    expect(history.state?.wizardMusic).toBe('genre')
    expect(isRoot!()).toBe(false)
    await click([...genre.querySelectorAll('button')].find((b) => b.textContent === 'Darksynth3'))
    expect(view.querySelectorAll('section[aria-label="Synthwave, liked songs"] .music-row').length).toBe(3)
    expect(calls.some((c) => c.url.includes('name=synthwave&sub=darksynth'))).toBe(true)
    // Back: genre page -> the View all chip row -> Home, never out of Music
    await act(async () => { expect(shellBack()).toBe(true); await flush() })
    expect(view.querySelector('section[aria-label="All liked songs"] [aria-label="Your genres"]')).not.toBeNull()
    await act(async () => { expect(shellBack()).toBe(true); await flush() })
    expect(view.querySelector('section[aria-label="Liked songs"]')).not.toBeNull()
    expect(isRoot!()).toBe(true)
  })

  it('a song menu offers Not <genre> and Add genre…, and the fix is sent to the hub', async () => {
    switchOn = true
    const view = await mountMusic()
    await click(view.querySelector('section[aria-label="Liked songs"] [aria-label="Your genres"] button'))
    await click(view.querySelector('button[aria-label="Genres of Song 0"]'))
    const sheet = document.querySelector('dialog[aria-label="Genres of Song 0"]')!
    expect(sheet.classList.contains('music-playlist-sheet')).toBe(true) // the opaque sheet
    const not = [...sheet.querySelectorAll('button')].find((b) => b.textContent === 'Not synthwave')!
    await click(not)
    const fix = calls.find((c) => c.url.includes('/api/liked/genre-fix'))!
    expect(JSON.parse(fix.body!)).toEqual({ id: 'yt:t0', genre: 'synthwave', how: 'not' })
  })

  it('a long press on a song (touch, for iOS) opens its menu and the tap that ends it does not play', async () => {
    switchOn = true
    const view = await mountMusic()
    await click(view.querySelector('section[aria-label="Liked songs"] [aria-label="Your genres"] button'))
    const row = view.querySelector('.music-genre-row')!
    vi.useFakeTimers()
    try {
      await act(async () => { row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true })); vi.advanceTimersByTime(600) })
      const end = new TouchEvent('touchend', { bubbles: true, cancelable: true })
      await act(async () => { row.dispatchEvent(end) })
      expect(end.defaultPrevented).toBe(true)
    } finally { vi.useRealTimers() }
    await act(async () => { await flush() })
    expect(document.querySelector('dialog[aria-label="Genres of Song 0"]')).not.toBeNull()
    const quick = new TouchEvent('touchend', { bubbles: true, cancelable: true })
    row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true })); row.dispatchEvent(quick)
    expect(quick.defaultPrevented).toBe(false) // a normal tap still plays
  })

  it('the agent open link ?liked-genre= opens that genre', async () => {
    switchOn = true
    history.replaceState({ wizardMusic: 'root' }, '', '?liked-genre=synthwave')
    const view = await mountMusic()
    expect(view.querySelector('section[aria-label="Synthwave, liked songs"]')).not.toBeNull()
    history.replaceState({ wizardMusic: 'root' }, '', location.pathname)
  })
})

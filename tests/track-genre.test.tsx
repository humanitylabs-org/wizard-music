// @vitest-environment jsdom
// What style is this? (wizard-music#152, on for everyone): the page route, the agent tool and the answer card.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StyleButton, sourceLine, styleLine, type StyleAnswer } from '../src/music/StyleCard'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore plain ESM module without types
import { createMusicProxy, musicRoute } from '../server/music.mjs'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore plain ESM module without types
import { genreRequest, handleMcp } from '../server/mcp.mjs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve() }
const answer = (over: Partial<StyleAnswer> = {}): StyleAnswer => ({ genre: 'Dark synthwave', neighbours: ['vaporwave'], why: 'Slow, heavy reverb.', meaning: 'Synthwave is retro synth music.', basis: 'tags', sources: ['video title', 'MusicBrainz artist tags'], cached: false, state: 'ai', hint: '', track: { id: 'yt:aaaaaaaaaaa', title: 'XXXDrug', artist: 'Zane Alexander' }, ...over })

describe('the page route', () => {
  it('reaches the hub with its query', async () => {
    expect(musicRoute('GET', '/api/genre')).toBe('api')
    expect(musicRoute('POST', '/api/genre')).toBe(null)
    const seen: string[] = []
    const hub = createServer((req, res) => { seen.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
    const handle = createMusicProxy({ origin: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, token: 't' })
    const front = createServer((req, res) => { void handle(req, res, new URL(req.url ?? '/', 'http://x'), (r: import('node:http').ServerResponse, s: number, v: unknown) => { r.writeHead(s); r.end(JSON.stringify(v)) }) })
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve))
    try { await (await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/wizard-music/api/genre?id=yt%3Aaaaaaaaaaaa&refresh=1`)).text() } finally { hub.close(); front.close() }
    expect(seen).toEqual(['/api/genre?id=yt%3Aaaaaaaaaaaa&refresh=1'])
  })
})

describe('track_genre (agent tool)', () => {
  async function call(method: string, params?: unknown) {
    let out: { result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean }; error?: unknown } = {}
    const req = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })) })(), { method: 'POST', headers: { 'content-type': 'application/json' } })
    await handleMcp(req, {}, (_res: unknown, _code: number, value: typeof out) => { out = value }, 9)
    return out
  }
  afterEach(() => { vi.unstubAllGlobals() })
  it('is listed, takes exactly one of track_id or query, and is read-only', async () => {
    expect((await call('tools/list')).result?.tools?.map((t) => t.name)).toContain('track_genre')
    expect(genreRequest({ track_id: 'yt:aaaaaaaaaaa' })).toBe('id=yt%3Aaaaaaaaaaaa')
    expect(genreRequest({ query: ' Kerri Chandler Rain ' })).toBe('q=Kerri+Chandler+Rain')
    expect(genreRequest({})).toBe(null)
    expect(genreRequest({ track_id: 'yt:aaaaaaaaaaa', query: 'x' })).toBe(null)
    expect(genreRequest({ track_id: '../x' })).toBe(null)
    expect(genreRequest({ query: 'x', refresh: true })).toBe(null)
  })
  it('answers the card fields as JSON', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => { asked.push(`${init?.method ?? 'GET'} ${url}`); return new Response(JSON.stringify({ ...answer(), cached: true }), { status: 200 }) }))
    const out = await call('tools/call', { name: 'track_genre', arguments: { query: 'XXXDrug' } })
    expect(asked).toEqual(['GET http://127.0.0.1:9/wizard-music/api/genre?q=XXXDrug'])
    expect(JSON.parse(out.result?.content?.[0].text ?? '{}')).toMatchObject({ genre: 'Dark synthwave', neighbours: ['vaporwave'], why: 'Slow, heavy reverb.', meaning: 'Synthwave is retro synth music.', basis: 'tags', sources: ['video title', 'MusicBrainz artist tags'], cached: true })
    expect((await call('tools/call', { name: 'track_genre', arguments: {} })).error).toBeTruthy()
  })
})

describe('the answer card', () => {
  let root: Root | null = null
  afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ''; vi.unstubAllGlobals() })
  it('says the genre in plain words and where it came from', () => {
    expect(styleLine({ genre: 'deep house', neighbours: ['Downtempo'] })).toBe('Deep house, leaning downtempo')
    expect(styleLine({ genre: 'Synthwave', neighbours: [] })).toBe('Synthwave')
    expect(sourceLine({ basis: 'tags', state: 'ai', sources: ['MusicBrainz artist tags', 'video title'] })).toBe('From tags: MusicBrainz artist tags, video title')
    expect(sourceLine({ basis: 'ai_guess', state: 'ai', sources: [] })).toBe('AI guess, no tags found')
  })
  async function open(reply: (url: string) => unknown) {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify(reply(url)), { status: 200, headers: { 'content-type': 'application/json' } }) }))
    const host = document.createElement('div'); document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<StyleButton song={{ id: 'yt:aaaaaaaaaaa', title: 'XXXDrug', artist: 'Zane Alexander' }} notify={() => undefined} />))
    const button = host.querySelector<HTMLButtonElement>('.music-style-ask')!
    expect(button.textContent).toBe('What style is this?')
    await act(async () => { button.click(); await flush() })
    return { asked, sheet: () => document.querySelector<HTMLDialogElement>('dialog.music-style-sheet')! }
  }
  it('shows Genre, Why, What it means, Source and More like this', async () => {
    const { sheet, asked } = await open(() => answer())
    expect(asked[0]).toMatch(/api\/genre\?id=yt%3Aaaaaaaaaaaa$/)
    expect(sheet().textContent).toContain('Dark synthwave, leaning vaporwave')
    expect(sheet().textContent).toContain('Slow, heavy reverb.')
    expect(sheet().textContent).toContain('Synthwave is retro synth music.')
    expect(sheet().textContent).toContain('From tags: video title, MusicBrainz artist tags')
    expect(sheet().querySelector('.music-style-more')?.textContent).toBe('More like this')
  })
  it('without an AI: the tag genre and a link to Connection Router', async () => {
    const { sheet } = await open(() => answer({ state: 'tags', hint: 'no_ai', why: '', meaning: '', genre: 'Synthwave' }))
    expect(sheet().textContent).toContain('From tags')
    expect(sheet().querySelector('a')?.getAttribute('href')).toBe('/wizard-connection-router/')
    expect(sheet().textContent).toContain('Connect an AI in Connection Router for a fuller answer')
  })
  it('no tags and no AI: No style info, and Retry asks again without the kept answer', async () => {
    const { sheet, asked } = await open(() => answer({ state: 'none', hint: 'no_ai', genre: '', neighbours: [], sources: [] }))
    expect(sheet().textContent).toContain('No style info for this song yet.')
    await act(async () => { sheet().querySelector<HTMLButtonElement>('.music-style-retry')!.click(); await flush() })
    expect(asked.filter((u) => u.includes('api/genre?')).at(-1)).toMatch(/refresh=1/)  // the deeper dive's own peek (#153) asks too
  })
})

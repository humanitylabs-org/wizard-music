// @vitest-environment jsdom
// Deeper dive on the style answer (wizard-music#153): the page route, the agent tool's deep flag and the card block.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StyleButton, type DeepAnswer, type StyleAnswer } from '../src/music/StyleCard'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore plain ESM module without types
import { createMusicProxy, musicRoute } from '../server/music.mjs'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore plain ESM module without types
import { genreRequest, handleMcp } from '../server/mcp.mjs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve() }
const fast: StyleAnswer = { genre: 'Synthwave', neighbours: ['vaporwave'], why: 'Slow, heavy reverb.', meaning: 'Retro synth music.', basis: 'tags', sources: ['video title'], cached: true, state: 'ai', hint: '', track: { id: 'yt:aaaaaaaaaaa', title: 'XXXDrug', artist: 'Zane Alexander' } }
const found: DeepAnswer = { state: 'ok', message: '', cached: false, genre: 'darksynth', tagGenre: 'Synthwave', differs: true, note: 'Tags say synthwave; listeners mostly call it darksynth.', discussion: ['Listeners call it darksynth', 'Slow, grimy synth bass'], sources: [{ title: 'r/darksynth thread', url: 'https://www.reddit.com/r/darksynth/comments/x/' }, { title: 'Discogs', url: 'https://www.discogs.com/release/1' }] }

describe('the page route', () => {
  it('reaches the hub with its query', async () => {
    expect(musicRoute('GET', '/api/genre/deep')).toBe('api')
    expect(musicRoute('POST', '/api/genre/deep')).toBe(null)
    const seen: string[] = []
    const hub = createServer((req, res) => { seen.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}') })
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
    const handle = createMusicProxy({ origin: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`, token: 't' })
    const front = createServer((req, res) => { void handle(req, res, new URL(req.url ?? '/', 'http://x'), (r: import('node:http').ServerResponse, s: number, v: unknown) => { r.writeHead(s); r.end(JSON.stringify(v)) }) })
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve))
    try { await (await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/wizard-music/api/genre/deep?id=yt%3Aaaaaaaaaaaa&peek=1`)).text() } finally { hub.close(); front.close() }
    expect(seen).toEqual(['/api/genre/deep?id=yt%3Aaaaaaaaaaaa&peek=1'])
  })
})

describe('track_genre deep: true (agent tool)', () => {
  async function call(params: unknown) {
    let out: { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown } = {}
    const req = Object.assign((async function* () { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })) })(), { method: 'POST', headers: { 'content-type': 'application/json' } })
    await handleMcp(req, {}, (_res: unknown, _code: number, value: typeof out) => { out = value }, 9)
    return out
  }
  afterEach(() => { vi.unstubAllGlobals() })
  it('takes deep as a boolean only', () => {
    expect(genreRequest({ track_id: 'yt:aaaaaaaaaaa', deep: true })).toBe('id=yt%3Aaaaaaaaaaaa')
    expect(genreRequest({ query: 'XXXDrug', deep: 'yes' })).toBe(null)
  })
  it('adds discussion[] and cited sources[{title,url}] to the fast fields', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify(url.includes('/deep?') ? found : fast), { status: 200 }) }))
    const out = await call({ name: 'track_genre', arguments: { query: 'Zane Alexander XXXDrug', deep: true } })
    expect(asked).toEqual(['http://127.0.0.1:9/wizard-music/api/genre?q=Zane+Alexander+XXXDrug', 'http://127.0.0.1:9/wizard-music/api/genre/deep?id=yt%3Aaaaaaaaaaaa'])
    const got = JSON.parse(out.result?.content?.[0].text ?? '{}')
    expect(got).toMatchObject({ genre: 'Synthwave', why: 'Slow, heavy reverb.', tag_sources: ['video title'], deep_state: 'ok', deep_genre: 'darksynth', note: found.note, discussion: found.discussion, sources: found.sources })
  })
  it('without deep, nothing changes and no web search is asked for', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify(fast), { status: 200 }) }))
    const got = JSON.parse((await call({ name: 'track_genre', arguments: { track_id: 'yt:aaaaaaaaaaa' } })).result?.content?.[0].text ?? '{}')
    expect(asked).toHaveLength(1)
    expect(got.sources).toEqual(['video title'])
    expect(got).not.toHaveProperty('discussion')
  })
})

describe('the Deeper dive on the answer card', () => {
  let root: Root | null = null
  afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ''; vi.unstubAllGlobals() })
  async function open(deep: (url: string) => DeepAnswer) {
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { asked.push(url); return new Response(JSON.stringify(url.includes('/deep?') ? deep(url) : fast), { status: 200, headers: { 'content-type': 'application/json' } }) }))
    const host = document.createElement('div'); document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<StyleButton song={{ id: 'yt:aaaaaaaaaaa', title: 'XXXDrug', artist: 'Zane Alexander' }} notify={() => undefined} />))
    await act(async () => { host.querySelector<HTMLButtonElement>('.music-style-ask')!.click(); await flush() })
    return { asked, sheet: () => document.querySelector<HTMLDialogElement>('dialog.music-style-sheet')! }
  }
  it('runs only on request and adds the cited answer under the fast one', async () => {
    const { sheet, asked } = await open((url) => url.includes('peek=1') ? { state: 'ready', message: '' } : found)
    expect(asked.filter((u) => u.includes('/deep?'))).toEqual([expect.stringMatching(/peek=1$/)])  // opening never searches
    expect(sheet().textContent).toContain('Synthwave, leaning vaporwave')
    const go = sheet().querySelector<HTMLButtonElement>('.music-style-deep-go')!
    expect(go.textContent).toBe('Deeper dive')
    await act(async () => { go.click(); await flush() })
    expect(asked.at(-1)).toMatch(/api\/genre\/deep\?id=yt%3Aaaaaaaaaaaa$/)
    const text = sheet().textContent ?? ''
    expect(text).toContain('Synthwave, leaning vaporwave')  // the fast answer stays
    expect(text).toContain('Tags say synthwave; listeners mostly call it darksynth.')
    expect(text).toContain('Slow, grimy synth bass')
    const links = [...sheet().querySelectorAll<HTMLAnchorElement>('.music-style-links a')]
    expect(links.map((a) => [a.href, a.target])).toEqual([['https://www.reddit.com/r/darksynth/comments/x/', '_blank'], ['https://www.discogs.com/release/1', '_blank']])
    expect(text.indexOf('Synthwave, leaning vaporwave')).toBeLessThan(text.indexOf('Deeper dive'))
  })
  it('shows progress in plain words while it looks', async () => {
    let finish: (v: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('/deep?') && !url.includes('peek=1') ? new Promise<Response>((r) => { finish = r }) : Promise.resolve(new Response(JSON.stringify(url.includes('peek=1') ? { state: 'ready', message: '' } : fast), { status: 200 }))))
    const host = document.createElement('div'); document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(<StyleButton song={{ id: 'yt:aaaaaaaaaaa', title: 'XXXDrug', artist: 'Zane Alexander' }} notify={() => undefined} />))
    await act(async () => { host.querySelector<HTMLButtonElement>('.music-style-ask')!.click(); await flush() })
    const sheet = document.querySelector('dialog.music-style-sheet')!
    await act(async () => { sheet.querySelector<HTMLButtonElement>('.music-style-deep-go')!.click(); await flush() })
    expect(sheet.textContent).toContain('Looking for discussions about this track…')
    expect(sheet.textContent).toContain('Synthwave, leaning vaporwave')
    await act(async () => { finish(new Response(JSON.stringify(found), { status: 200 })); await flush() })
    expect(sheet.textContent).toContain('listeners mostly call it darksynth')
  })
  it('a kept dive shows at once when the card opens', async () => {
    const { sheet, asked } = await open(() => ({ ...found, cached: true }))
    expect(asked.filter((u) => u.includes('/deep?'))).toHaveLength(1)
    expect(sheet().textContent).toContain('listeners mostly call it darksynth')
  })
  it('no Search or AI: the button says what to connect, never a dead tap', async () => {
    const { sheet } = await open(() => ({ state: 'unavailable', message: 'Connect the Search app to dive deeper', connect: { what: 'search', label: 'Connect the Search app to dive deeper', url: '/wizard-search/' } }))
    const link = sheet().querySelector<HTMLAnchorElement>('.music-style-deep-connect a')!
    expect(link.textContent).toBe('Connect the Search app to dive deeper')
    expect(link.getAttribute('href')).toBe('/wizard-search/')
    expect(sheet().querySelector('.music-style-deep-go')).toBe(null)
  })
  it('nothing found keeps the fast answer; an error offers Retry, which asks again', async () => {
    let reply: DeepAnswer = { state: 'ready', message: '' }
    const { sheet, asked } = await open(() => reply)
    reply = { state: 'none', message: 'No discussions found for this song' }
    await act(async () => { sheet().querySelector<HTMLButtonElement>('.music-style-deep-go')!.click(); await flush() })
    expect(sheet().textContent).toContain('No discussions found for this song')
    expect(sheet().textContent).toContain('Synthwave, leaning vaporwave')
    reply = { state: 'error', message: "The deeper dive didn't finish. Try again." }
    await act(async () => { sheet().querySelector<HTMLButtonElement>('.music-style-deep-retry')!.click(); await flush() })
    expect(asked.at(-1)).toMatch(/refresh=1$/)
    expect(sheet().querySelector('[role=alert]')?.textContent).toContain("The deeper dive didn't finish. Try again.")
  })
})

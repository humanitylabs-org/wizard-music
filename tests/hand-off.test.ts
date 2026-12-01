// @vitest-environment jsdom
// wizard-os#1186: inside the Wizard phone app, Podcasts can take the phone's one player while Music's page stays loaded.
// Coming back to Music must start it again the way a freshly opened Music does, and Play must never be refused.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NativeEngine, WebEngine, RESUME_AUTOPLAY_MS, type MusicTrack } from '../src/music/engine'

const song = (n: number): MusicTrack => ({ id: 'yt:' + n, title: 'Song ' + n, artist: 'A', album: 'B', durationMs: 200000, stream: '/wizard-music/stream/yt:' + n, art: '/wizard-music/art/yt:' + n, source: 'youtube' })
const QUEUE = [song(1), song(2), song(3)]
type Cmd = { method: string; [k: string]: unknown }

/** The phone player as Music sees it through the bridge; `answer` feeds a snapshot back. */
function phone() {
  const sent: Cmd[] = []
  const bridge = { onmessage: null as null | ((e: { data: string }) => void), postMessage(raw: string) { sent.push(JSON.parse(raw)) } }
  const answer = (o: Record<string, unknown>) => bridge.onmessage?.({ data: JSON.stringify({ sessionId: 'phone', ...o }) })
  const ours = (o: Record<string, unknown> = {}) => answer({ queue: QUEUE, queueRevision: 3, index: 1, playing: true, wantPlaying: true, positionMs: 61000, durationMs: 200000, ...o })
  /** What BackgroundAudioService answers an app that no longer owns the player. */
  const taken = () => answer({ appId: 'wizard-music', index: -1, playing: false, wantPlaying: false, buffering: false, positionMs: 0, durationMs: 0, queueRevision: -1, queue: [] })
  return { sent, bridge, ours, taken, methods: () => sent.map((c) => c.method) }
}
// The phone page (screen on/off, Wizard app in front or not) and Music's own window (the shell parks a window on another
// desk as hidden: wizard-ux app.js frameSetHidden keeps that in document.__wosVis).
let page = 'visible'
const shellVis = { hidden: false }
const visibleNow = () => (shellVis.hidden || page === 'hidden' ? 'hidden' : 'visible')
const fire = () => document.dispatchEvent(new Event('visibilitychange'))
/** You switch to another desk or window ('hidden') or back to Music ('visible'). */
function setVisible(v: 'visible' | 'hidden') { shellVis.hidden = v === 'hidden'; fire() }
/** The screen goes off or on, or you leave the Wizard app and come back: Music's window itself stays where it was. */
function setScreen(v: 'visible' | 'hidden') { page = v; fire() }
beforeEach(() => {
  page = 'visible'; shellVis.hidden = false
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: visibleNow })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => visibleNow() === 'hidden' })
  ;(document as Document & { __wosVis?: unknown }).__wosVis = shellVis
})
afterEach(() => { vi.useRealTimers() })

describe('Music takes the phone player back from Podcasts (wizard-os#1186)', () => {
  it('back in view after a podcast took the player: Music loads its own song at its spot and plays', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours()
    setVisible('hidden')
    setVisible('visible')
    p.sent.length = 0
    p.taken()
    const load = p.sent.find((c) => c.method === 'load')
    expect(load).toBeTruthy()
    expect((load!.queue as MusicTrack[]).map((t) => t.id)).toEqual(['yt:1', 'yt:2', 'yt:3'])
    expect(load!.index).toBe(1)
    expect(load!.positionMs).toBe(61000)
    expect(p.methods()).not.toContain('pause')
    expect(engine.snapshot()).toMatchObject({ index: 1, wantPlaying: true, error: '' })
  })

  it('paused before the podcast: coming back leaves the podcast playing and shows the song paused', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours({ playing: false, wantPlaying: false })
    setVisible('hidden'); setVisible('visible')
    p.sent.length = 0
    p.taken()
    expect(p.methods()).not.toContain('load')
    const s = engine.snapshot()
    expect(s.queue[s.index]?.title).toBe('Song 2')
    expect(s).toMatchObject({ playing: false, wantPlaying: false, stale: false, reconnecting: false, error: '' })
    engine.toggle()
    expect(p.sent.at(-1)).toMatchObject({ method: 'load', index: 1, positionMs: 61000 })
  })

  it('taken while Music is on screen: no fight for the player; Play, Next and a queued song load Music again', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours()
    p.sent.length = 0
    p.taken(); p.taken()
    expect(p.methods().filter((m) => m !== 'state')).toEqual([])
    expect(engine.snapshot().queue).toHaveLength(3)
    engine.pause(); engine.seek(5000); engine.setVolume(0.5)
    expect(p.methods().filter((m) => m !== 'state')).toEqual([])
    engine.play()
    expect(p.sent.at(-1)).toMatchObject({ method: 'load', index: 1, positionMs: 5000 })
    p.ours({ index: 1 })
    p.taken()
    engine.next()
    expect(p.sent.filter((c) => c.method === 'load').at(-1)).toMatchObject({ index: 2 })
    p.ours({ index: 2 })
    p.taken()
    engine.jump(0)
    expect(p.sent.filter((c) => c.method === 'load').at(-1)).toMatchObject({ index: 0 })
    expect(p.sent.filter((c) => c.method === 'load').at(-1)).not.toHaveProperty('positionMs')
  })

  it("the shell's routine refresh (visibilitychange while Music stays in view) never takes the player back", () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours()
    p.taken()
    for (let i = 0; i < 3; i++) { setVisible('visible'); p.taken() }
    expect(p.methods()).not.toContain('load')
    expect(engine.snapshot()).toMatchObject({ playing: false, wantPlaying: false })
  })

  it('screen off and on (or leaving the Wizard app) with Music showing never takes the player back', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours()
    p.taken() // a podcast started next to Music on the same desk
    for (let i = 0; i < 2; i++) { setScreen('hidden'); p.taken(); setScreen('visible'); p.taken() }
    expect(p.methods()).not.toContain('load')
    expect(engine.snapshot()).toMatchObject({ playing: false, wantPlaying: false })
  })

  it('screen off and on with Music showing, podcast started from elsewhere meanwhile: not taken back either', () => {
    const p = phone(); new NativeEngine(p.bridge)
    p.ours()
    setScreen('hidden')
    p.sent.length = 0
    setScreen('visible')
    p.taken()
    expect(p.methods()).not.toContain('load')
  })

  it('a podcast started while Music was on screen is not taken back when you switch away and back later', () => {
    const p = phone(); new NativeEngine(p.bridge)
    p.ours()
    p.taken() // taken in view: Music knew it
    setVisible('hidden'); p.taken()
    setVisible('visible')
    p.sent.length = 0
    p.taken()
    expect(p.methods()).not.toContain('load')
  })

  it('taken in view but Music had not heard yet: the read sent as you switch away tells it, so no take-back', () => {
    const p = phone(); new NativeEngine(p.bridge)
    p.ours()
    setVisible('hidden')
    expect(p.sent.at(-1)?.method).toBe('state')
    p.taken() // the answer to that read: already taken
    setVisible('visible')
    p.sent.length = 0
    p.taken()
    expect(p.methods()).not.toContain('load')
  })

  it('switched away, screen off and on on the other desk, then switched back: Music takes it back', () => {
    const p = phone(); new NativeEngine(p.bridge)
    p.ours()
    setVisible('hidden'); p.ours() // still Music's when you left
    setScreen('hidden'); setScreen('visible')
    p.sent.length = 0
    p.taken()
    expect(p.methods()).not.toContain('load')
    setVisible('visible')
    p.taken()
    expect(p.methods()).toContain('load')
  })

  it('once Music has the player again, Play and Pause go to the player as before', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours(); p.taken(); engine.play(); p.ours()
    engine.pause(); engine.play()
    expect(p.methods().slice(-2)).toEqual(['pause', 'play'])
  })

  it('more than 30 minutes since Music last played: coming back does not start it by itself', () => {
    vi.useFakeTimers()
    const p = phone(); new NativeEngine(p.bridge)
    p.ours()
    setVisible('hidden')
    vi.advanceTimersByTime(RESUME_AUTOPLAY_MS + 1000)
    setVisible('visible')
    p.sent.length = 0
    p.taken()
    expect(p.methods()).not.toContain('load')
  })

  it('a phone player that restarted (new session) is not mistaken for another app taking it', () => {
    const p = phone(); const engine = new NativeEngine(p.bridge)
    p.ours()
    p.sent.length = 0
    p.bridge.onmessage?.({ data: JSON.stringify({ sessionId: 'new', queue: [], queueRevision: 0, index: -1, playing: false }) })
    expect(engine.snapshot().queue).toEqual([])
    engine.play()
    expect(p.sent.at(-1)?.method).toBe('play')
  })
})

describe('web player: a pause another app caused is undone when Music comes back (wizard-os#1186)', () => {
  function audio() {
    const el = Object.assign(new EventTarget(), { paused: true, ended: false, currentTime: 0, duration: 200, volume: 1, preload: '', src: '', plays: 0,
      play() { el.paused = false; el.plays++; el.dispatchEvent(new Event('play')); return Promise.resolve() },
      pause() { el.paused = true; el.dispatchEvent(new Event('pause')) }, load() {}, removeAttribute() {} })
    return el
  }
  async function playingEngine() {
    const el = audio()
    const engine = new WebEngine(el as unknown as HTMLAudioElement, async () => new Response('{}'))
    await engine.load(QUEUE, 0, null)
    el.dispatchEvent(new Event('playing'))
    return { el, engine }
  }

  it('screen off and on with Music showing: a pause from outside stays paused', async () => {
    const { el } = await playingEngine()
    setScreen('hidden')
    el.pause()
    setScreen('visible')
    expect(el.paused).toBe(true)
  })

  it('the system paused it (another app took the audio): back in view it plays again', async () => {
    const { el } = await playingEngine()
    setVisible('hidden')
    el.pause() // the podcast took the audio focus
    const before = el.plays
    setVisible('visible')
    expect(el.plays).toBe(before + 1)
    expect(el.paused).toBe(false)
  })

  it("the shell's routine refresh while Music stays in view does not restart it", async () => {
    const { el } = await playingEngine()
    el.pause() // another app took the audio while Music is on screen
    setVisible('visible'); setVisible('visible')
    expect(el.paused).toBe(true)
  })

  it('you paused it yourself: coming back keeps it paused', async () => {
    const { el, engine } = await playingEngine()
    engine.pause()
    setVisible('hidden'); setVisible('visible')
    expect(el.paused).toBe(true)
  })

  it('more than 30 minutes later: coming back keeps it paused', async () => {
    const { el, engine } = await playingEngine()
    el.pause()
    engine.resumeAfterHandOff(Date.now() + RESUME_AUTOPLAY_MS + 1000)
    expect(el.paused).toBe(true)
  })
})

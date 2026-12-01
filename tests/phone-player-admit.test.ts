// @vitest-environment jsdom
// wizard-music#137: Music reaches the phone's own media player (Android notification) also when the shell admits
// it after the page started, and hands the phone player addresses it accepts (no media ticket).
import { afterEach, describe, expect, it } from 'vitest'
import { moveToPhonePlayer, musicEngine, NativeEngine, phoneMediaUrl, resetMusicEngineForTests, SESSION_KEY, WebEngine, type MusicTrack } from '../src/music/engine'

class FakeAudio extends EventTarget {
  src = ''
  paused = true
  ended = false
  currentTime = 0
  duration = 60
  volume = 1
  preload = ''
  play() { this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve() }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')) }
  load() {}
  removeAttribute(name: string) { if (name === 'src') this.src = '' }
  getAttribute(name: string) { return name === 'src' ? this.src || null : null }
}
const ticketed = (id: string): MusicTrack => ({ id, title: 'Song ' + id, artist: 'Tester', album: '', durationMs: 60000,
  art: `/wizard-music/art/${encodeURIComponent(id)}?t=tpr400.abcdefghijklmnopqrstuv`, stream: `/wizard-music/stream/${encodeURIComponent(id)}?t=tpr400.abcdefghijklmnopqrstuv` } as MusicTrack)
type Sent = { method: string; queue?: MusicTrack[]; index?: number; track?: MusicTrack }
function phone() {
  const sent: Sent[] = []
  const bridge = { onmessage: null as null | ((e: { data: string }) => void), postMessage(raw: string) {
    const r = JSON.parse(raw) as Sent; sent.push(r)
    const answer = { sessionId: 'phone', index: -1, playing: false, queue: [], queueRevision: 0 }
    queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify(answer) }))
  } }
  return { sent, bridge }
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)) }

afterEach(() => { resetMusicEngineForTests(null); delete window.WizardNativeMusic; localStorage.clear() })

describe('phone media player addresses', () => {
  it('drops the media ticket from song and art addresses only', () => {
    expect(phoneMediaUrl('/wizard-music/stream/yt%3Aabc?t=x.y')).toBe(`${location.origin}/wizard-music/stream/yt%3Aabc`)
    expect(phoneMediaUrl('/wizard-music/art/lib%3Aabc?t=x.y')).toBe(`${location.origin}/wizard-music/art/lib%3Aabc`)
    expect(phoneMediaUrl('/wizard-music/api/station/0123456789abcdef/more')).toBe(`${location.origin}/wizard-music/api/station/0123456789abcdef/more`)
  })

  it('loads and queues songs on the phone without tickets', async () => {
    const { sent, bridge } = phone()
    const engine = new NativeEngine(bridge)
    await engine.load([ticketed('yt:aaaaaaaaaaa'), ticketed('lib:0123456789abcdef0123')], 0, null)
    engine.enqueueNext(ticketed('yt:bbbbbbbbbbb'))
    const load = sent.find((m) => m.method === 'load')!
    expect(load.queue!.map((t) => t.stream)).toEqual([`${location.origin}/wizard-music/stream/yt%3Aaaaaaaaaaaa`, `${location.origin}/wizard-music/stream/lib%3A0123456789abcdef0123`])
    expect(load.queue!.every((t) => !t.art.includes('?'))).toBe(true)
    expect(sent.find((m) => m.method === 'enqueueNext')!.track!.stream).toBe(`${location.origin}/wizard-music/stream/yt%3Abbbbbbbbbbb`)
  })
})

describe('admitted after the page started', () => {
  it('stays put while the shell has not admitted Music', () => {
    const web = new WebEngine(new FakeAudio() as unknown as HTMLAudioElement, undefined, localStorage)
    resetMusicEngineForTests(web)
    expect(moveToPhonePlayer()).toBeNull()
    expect(musicEngine()).toBe(web)
  })

  it('moves the playing song, spot and queue to the phone and silences the page', async () => {
    const audio = new FakeAudio()
    const web = new WebEngine(audio as unknown as HTMLAudioElement, undefined, localStorage)
    resetMusicEngineForTests(web)
    await web.load([ticketed('yt:aaaaaaaaaaa'), ticketed('yt:bbbbbbbbbbb')], 1, null)
    audio.currentTime = 12
    expect(audio.paused).toBe(false)
    const { sent, bridge } = phone()
    window.WizardNativeMusic = bridge
    const native = moveToPhonePlayer()
    expect(native).toBeInstanceOf(NativeEngine)
    expect(musicEngine()).toBe(native)
    expect(audio.paused).toBe(true)
    expect(audio.src).toBe('')
    await flush()
    const load = sent.find((m) => m.method === 'load')!
    expect(load.index).toBe(1)
    expect(load.queue![1].stream).toBe(`${location.origin}/wizard-music/stream/yt%3Abbbbbbbbbbb`)
    expect(sent.some((m) => m.method === 'seek')).toBe(true)
    expect(sent.some((m) => m.method === 'pause')).toBe(false) // it was playing: it keeps playing
    // The silenced page never overwrites the session the phone now keeps.
    const saved = localStorage.getItem(SESSION_KEY)
    audio.dispatchEvent(new Event('pause'))
    expect(localStorage.getItem(SESSION_KEY)).toBe(saved)
  })

  it('hands over a saved session that was still waiting to resume', async () => {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ v: 1, queue: [ticketed('yt:aaaaaaaaaaa')], index: 0, station: null, positionMs: 5000, playing: true, savedAt: Date.now() }))
    resetMusicEngineForTests(new WebEngine(new FakeAudio() as unknown as HTMLAudioElement, undefined, localStorage))
    const { sent, bridge } = phone()
    window.WizardNativeMusic = bridge
    expect(moveToPhonePlayer()).toBeInstanceOf(NativeEngine)
    await flush()
    expect(sent.find((m) => m.method === 'load')!.queue![0].title).toBe('Song yt:aaaaaaaaaaa')
  })
})

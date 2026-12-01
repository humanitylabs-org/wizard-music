import { hostedAudioBridge } from './backgroundAudio'
import { clampLevel, readLevel } from './level'
// Wizard Music playback engine.
//
// One interface, two implementations:
//  - NativeEngine: the Wizard Android shell's Media3 player (background playback,
//    lock screen, Bluetooth/headset buttons, audio focus). Used whenever the
//    `WizardNativeMusic` bridge exists.
//  - WebEngine: an <audio> element plus Media Session metadata, for browsers and
//    older shells.
// The UI is a pure view of `MusicSnapshot`; both engines refill endless stations.

export type MusicTrack = {
  id: string
  title: string
  artist: string
  album: string
  durationMs: number
  source: 'youtube' | 'library' | string
  art: string
  stream: string
  liked?: boolean
}

/** picks/profile: a More like this station (wizard-music#90): 'pending' while the AI picks, 'ai', or 'radio' (no AI). */
export type MusicStation = { id: string; title: string; more: string; picks?: 'pending' | 'ai' | 'radio'; profile?: string }

export type MusicSnapshot = {
  queue: MusicTrack[]
  index: number
  wantPlaying?: boolean
  playing: boolean
  buffering: boolean
  positionMs: number
  durationMs: number
  station: MusicStation | null
  error: string
  engine: 'native' | 'web'
  /** The phone player may have moved on while Music was out of sight; hide the song until it answers. */
  stale?: boolean
  /** Back in view but the phone player has not answered yet: the song shown may be old, so it is never shown as playing (wizard-music#115). */
  reconnecting?: boolean
}

export interface MusicEngine {
  readonly kind: 'native' | 'web'
  snapshot(): MusicSnapshot
  subscribe(listener: (snapshot: MusicSnapshot) => void): () => void
  load(queue: MusicTrack[], index: number, station: MusicStation | null): Promise<void>
  play(): void
  pause(): void
  toggle(): void
  seek(ms: number): void
  next(): void
  previous(): void
  jump(index: number): void
  enqueueNext(track: MusicTrack): void
  removeCurrent(): void
  /** End the listening session (the X): silence, empty queue, nothing saved to resume. */
  stop(): void
  /** Drop upcoming tracks (never the one playing). */
  removeUpcoming(ids: string[]): void
  /** Player gain 0..1 on top of the phone's media volume, inside the Music level. */
  volume(): number
  setVolume(value: number): void
  /** Music level (wizard-music#35): a ceiling 0.05..1 the player gain is scaled by. 1 = no ceiling. */
  level(): number
  setLevel(value: number): void
  /** Ask the phone player again after it stopped answering (the Try again under "did not answer"). */
  reconnect?(): void
}

export const REFILL_THRESHOLD = 5
/** What Music says when the phone player stopped answering. */
export const NO_ANSWER = 'Background music did not answer.'
/** Where the web engine keeps the listening session, so a Wizard restart picks up the same song, spot and station. */
export const SESSION_KEY = 'wizard-music.session.v1'
/** Music that was playing when Wizard closed resumes on its own if you come back within this window; later it waits paused. */
export const RESUME_AUTOPLAY_MS = 30 * 60 * 1000
const SESSION_SAVE_MS = 4000
/** Songs already played stay at the front of the queue (YouTube Music style), so you can see and replay them. */
export const HISTORY_KEEP = 50
const SESSION_KEEP_BEHIND = HISTORY_KEEP
const SESSION_KEEP_AHEAD = 80

export type SavedSession = { v: 1; queue: MusicTrack[]; index: number; station: MusicStation | null; positionMs: number; playing: boolean; savedAt: number }
export type SessionStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** The saved session, or null when there is nothing usable to resume. */
export function readSession(store: SessionStore | null): SavedSession | null {
  if (!store) return null
  try {
    const value = JSON.parse(store.getItem(SESSION_KEY) || 'null') as SavedSession | null
    if (!value || value.v !== 1 || !Array.isArray(value.queue) || !value.queue.length) return null
    const index = Math.min(Math.max(0, Math.floor(Number(value.index) || 0)), value.queue.length - 1)
    if (!value.queue[index]?.stream) return null
    return { ...value, index, positionMs: Math.max(0, Number(value.positionMs) || 0), savedAt: Number(value.savedAt) || 0 }
  } catch { return null }
}
/** Remembers the listening session in storage: track, queue and station changes at once, the spot every few seconds. */
export class SessionSaver {
  private key = ''
  private at = 0
  constructor(readonly store: SessionStore | null) {}
  save(state: Pick<MusicSnapshot, 'queue' | 'index' | 'station' | 'positionMs'>, playing: boolean, force = false) {
    if (!this.store) return
    const { queue, index, station, positionMs } = state
    const track = queue[index]
    if (!track) return
    const key = `${queue.length}|${index}|${track.id}|${station?.id ?? ''}|${playing}`
    const now = Date.now()
    if (!force && key === this.key && now - this.at < SESSION_SAVE_MS) return
    const from = Math.max(0, index - SESSION_KEEP_BEHIND)
    const session: SavedSession = { v: 1, queue: queue.slice(from, index + 1 + SESSION_KEEP_AHEAD), index: index - from, station, positionMs, playing, savedAt: now }
    try { this.store.setItem(SESSION_KEY, JSON.stringify(session)); this.key = key; this.at = now } catch { /* storage full or blocked */ }
  }
}
/** Whether a saved session should start playing again by itself (it was playing and you're back soon). */
/**
 * Music's own window is out of view while the phone page itself is showing: you switched to another desk or window
 * (the Wizard shell parks an app off screen as hidden, wizard-ux app.js frameSetHidden). The screen going off, leaving
 * the Wizard app, or the shell's routine refresh are not this: Music is still the window you are looking at (wizard-os#1186).
 */
export function ownWindowAway(doc: Document = document): boolean {
  const shell = (doc as Document & { __wosVis?: { hidden?: unknown } }).__wosVis
  if (shell && typeof shell.hidden === 'boolean') return shell.hidden
  if (doc.visibilityState !== 'hidden') return false
  try { const w = doc.defaultView; return !!w && w.parent !== w && w.parent.document.visibilityState !== 'hidden' } catch { return false }
}

/** Calls `leave` when you switch away from Music's own window and `back` when you switch to it again (see ownWindowAway). */
export function watchOwnWindow(leave: () => void, back: () => void, doc: Document = document) {
  let away = ownWindowAway(doc)
  doc.addEventListener('visibilitychange', () => {
    const now = ownWindowAway(doc)
    if (now === away || (!now && doc.visibilityState === 'hidden')) return
    away = now
    if (now) leave(); else back()
  })
}

export function resumeAutoplay(session: SavedSession, now = Date.now()) { return session.playing && now - session.savedAt < RESUME_AUTOPLAY_MS }

/** The songs played before the current one, oldest first, with their queue positions (for jump). */
export function playedTracks(snapshot: Pick<MusicSnapshot, 'queue' | 'index'>, max = HISTORY_KEEP): { item: MusicTrack; position: number }[] {
  const end = Math.min(snapshot.index, snapshot.queue.length)
  if (end <= 0) return []
  const from = Math.max(0, end - max)
  return snapshot.queue.slice(from, end).map((item, offset) => ({ item, position: from + offset }))
}

/** Failed tracks in a row before playback stops and says so. */
export const MAX_SKIPS = 2
export const SOURCE_DOWN = 'Songs aren\u2019t playing on this Wizard right now. See Online sources on Music\u2019s home.'
/** Said when a song fails and nothing follows it; Now Playing shows a Try again button under it. */
export function couldNotPlay(track?: MusicTrack) {
  return track?.source === 'youtube' || track?.id.startsWith('yt:') ? 'Couldn\u2019t reach YouTube for this one. Tap Try again.' : 'This track could not be played. Tap Try again.'
}
/** How long past a song's known length the player may run before Music treats the rest as silence. */
export const END_GRACE_MS = 1500

/**
 * The song's real length when the player reports a much longer one, else null.
 *
 * YouTube audio arrives as fragmented MP4. While a song plays as it downloads (wizard-music#46) the hub cannot
 * rewrite it yet, and Safari/the Mac app read such a file as about twice its real length, so the song ended
 * halfway along the bar and a minute or more of silence followed. The catalogue length is right, so trust it
 * whenever the player claims far more. Ordinary files (within 40% + 5 s of it) and unknown lengths are untouched.
 */
export function trueEndMs(knownMs: number, playerSeconds: number): number | null {
  if (!(knownMs > 0) || !Number.isFinite(playerSeconds)) return null
  return playerSeconds * 1000 > knownMs * 1.4 + 5000 ? knownMs : null
}

export const EMPTY_SNAPSHOT: MusicSnapshot = { queue: [], index: -1, playing: false, buffering: false, positionMs: 0, durationMs: 0, station: null, error: '', engine: 'web' }

export function absoluteMusicUrl(path: string): string {
  return new URL(path, window.location.origin).toString()
}

type FetchLike = typeof fetch

export async function fetchStationMore(station: MusicStation, fetchImpl: FetchLike = fetch, count = 10): Promise<MusicTrack[]> {
  const url = new URL(station.more, window.location.origin)
  url.searchParams.set('n', String(count))
  const response = await fetchImpl(url.toString(), { credentials: 'include', headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`station refill failed (${response.status})`)
  const payload = await response.json() as { tracks?: MusicTrack[] }
  return Array.isArray(payload.tracks) ? payload.tracks : []
}

class Emitter {
  private listeners = new Set<(snapshot: MusicSnapshot) => void>()
  subscribe(listener: (snapshot: MusicSnapshot) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(snapshot: MusicSnapshot) { for (const listener of [...this.listeners]) listener(snapshot) }
}

// ------------------------------------------------------------------ Web engine
export class WebEngine implements MusicEngine {
  readonly kind = 'web' as const
  private audio: HTMLAudioElement
  private state: MusicSnapshot = { ...EMPTY_SNAPSHOT, engine: 'web' }
  private emitter = new Emitter()
  private refilling = false
  private startAfterRefill = false
  private refillAttempts = 0
  private fetchImpl: FetchLike
  private store: SessionStore | null
  private saver: SessionSaver
  /** A restored spot waiting for the track's metadata; the clock shows it until the seek lands. */
  private pendingSeekMs: number | null = null
  /** Whether you want music on. Survives pauses the system causes (Wizard closing, the WebView stopping). */
  private wantPlaying = false
  /** Consecutive tracks that failed to load. */
  private failures = 0
  /** When something else stopped the music you wanted on (another app took the audio), wizard-os#1186. */
  private systemPausedAt = 0

  constructor(audio: HTMLAudioElement = new Audio(), fetchImpl: FetchLike = (...args) => fetch(...args), store: SessionStore | null = null) {
    this.audio = audio
    this.fetchImpl = fetchImpl
    this.store = store
    this.saver = new SessionSaver(store)
    this.gain = Number.isFinite(audio.volume) ? audio.volume : 1
    audio.preload = 'auto'
    const sync = () => {
      const realMs = trueEndMs(this.current()?.durationMs ?? 0, audio.duration)
      // Past the song's real end in a file the player misreads as longer: what follows is silence, so move on.
      if (realMs !== null && this.pendingSeekMs === null && !audio.paused && audio.currentTime * 1000 >= realMs + END_GRACE_MS) {
        audio.pause()  // as if it had ended: no more silence, then the same next step as 'ended'
        this.advance(1, true)
        return
      }
      this.set({
        playing: this.markPlaying(!audio.paused && !audio.ended),
        positionMs: this.pendingSeekMs ?? Math.round(audio.currentTime * 1000),
        durationMs: realMs ?? (Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : this.current()?.durationMs ?? 0),
      })
    }
    audio.addEventListener('timeupdate', sync)
    audio.addEventListener('durationchange', sync)
    audio.addEventListener('play', sync)
    audio.addEventListener('pause', sync)
    audio.addEventListener('waiting', () => this.set({ buffering: true }))
    audio.addEventListener('playing', () => this.set({ buffering: false, error: '' }))
    audio.addEventListener('canplay', () => this.set({ buffering: false }))
    audio.addEventListener('ended', () => this.advance(1, true))
    audio.addEventListener('playing', () => { this.failures = 0; this.systemPausedAt = 0 })
    // Your own pause clears wantPlaying first, so a pause while it is still set came from outside (another app's audio).
    // Only while you are in another window: what happens with Music on screen stays as it is (wizard-os#1186).
    audio.addEventListener('pause', () => { if (this.wantPlaying && !audio.ended && this.current() && typeof document !== 'undefined' && ownWindowAway()) this.systemPausedAt = Date.now() })
    audio.addEventListener('error', () => {
      if (!audio.src) return
      // Nothing to skip to (a saved mix, the last song of a queue): stop with a retry instead of a silent no-load.
      if (this.state.index >= this.state.queue.length - 1 && !this.state.station) {
        this.wantPlaying = false
        this.set({ playing: false, buffering: false, error: couldNotPlay(this.current()) })
        return
      }
      // One bad song skips; a run of failures means the source itself is down. Stop
      // instead of silently clicking through the whole queue.
      if (++this.failures >= MAX_SKIPS) {
        this.wantPlaying = false
        this.set({ playing: false, buffering: false, error: SOURCE_DOWN })
        return
      }
      this.set({ buffering: false, error: 'This track could not be played. Skipping.' })
      window.setTimeout(() => this.advance(1, true), 900)
    })
    this.installMediaSession()
    if (store && typeof window !== 'undefined') {
      // Save the exact spot whenever Wizard hides or closes this app.
      window.addEventListener('pagehide', () => this.saveSession(true))
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.saveSession(true) })
    }
    // Only switching to Music counts: not the shell's routine refresh, not the screen going off and on.
    if (typeof document !== 'undefined') watchOwnWindow(() => { this.systemPausedAt = 0 }, () => this.resumeAfterHandOff())
  }

  /**
   * Back in view after another app took the audio (a podcast inside Wizard): play again, by the same rule a freshly
   * opened Music uses for its saved song (it was playing in the last 30 minutes). wizard-os#1186.
   */
  resumeAfterHandOff(now = Date.now()) {
    const at = this.systemPausedAt
    if (!at || !this.wantPlaying || !this.audio.paused || !this.current()) return
    this.systemPausedAt = 0
    if (now - at < RESUME_AUTOPLAY_MS) this.play()
  }

  snapshot() { return this.state }
  subscribe(listener: (snapshot: MusicSnapshot) => void) { return this.emitter.subscribe(listener) }

  private current() { return this.state.queue[this.state.index] }
  private set(patch: Partial<MusicSnapshot>) {
    this.state = { ...this.state, ...patch }
    this.emitter.emit(this.state)
    this.saveSession()
  }

  /** Track changes, queue changes and play/pause save at once; the playing position at most every few seconds. */
  saveSession(force = false) { if (!this.retired) this.saver.save(this.state, this.wantPlaying, force) }

  /** Set once the phone's player took over: this one stays silent and never writes the session again. */
  private retired = false
  /**
   * The phone's player takes over (wizard-music#137): stop here for good and give it this session, playing only
   * if you wanted music on. Null when nothing was loaded.
   */
  handOver(): SavedSession | null {
    const track = this.current()
    const session: SavedSession | null = track ? { v: 1, queue: [...this.state.queue], index: this.state.index, station: this.state.station,
      positionMs: Math.max(0, Math.round(this.pendingSeekMs ?? this.audio.currentTime * 1000) || this.state.positionMs || 0), playing: this.wantPlaying, savedAt: Date.now() } : null
    this.wantPlaying = false
    this.pendingSeekMs = null
    this.retired = true
    this.audio.pause()
    this.audio.removeAttribute('src')
    try { this.audio.load() } catch { /* jsdom */ }
    const media = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
    if (media) {
      for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekto'] as MediaSessionAction[]) { try { media.setActionHandler(action, null) } catch { /* partial support */ } }
      try { media.metadata = null; media.playbackState = 'none' } catch { /* read-only on some shells */ }
    }
    return session
  }

  /** Pick up where the last session left off: same queue, song, spot and station. Returns whether it is playing. */
  resume(session: SavedSession, now = Date.now()): boolean {
    const autoplay = resumeAutoplay(session, now)
    this.state = { ...this.state, queue: [...session.queue], index: -1, station: session.station, error: '' }
    this.start(session.index, autoplay, session.positionMs)
    return autoplay
  }

  async load(queue: MusicTrack[], index: number, station: MusicStation | null) {
    // A new station or search keeps what you already heard in front of it, so Played and Previous still reach it.
    const { queue: was, index: at } = this.state
    const played = at >= 0 ? was.slice(Math.max(0, at + 1 - HISTORY_KEEP), at + 1) : []
    this.set({ queue: [...played, ...queue], index: -1, station, error: '' })
    this.start(played.length + index)
  }

  private start(index: number, autoplay = true, fromMs = 0) {
    const track = this.state.queue[index]
    if (!track) return
    this.startAfterRefill = false
    this.refillAttempts = 0
    this.pendingSeekMs = fromMs > 0 ? fromMs : null
    this.wantPlaying = autoplay
    this.set({ index, positionMs: fromMs, durationMs: track.durationMs, buffering: autoplay })
    const src = absoluteMusicUrl(track.stream)
    this.audio.src = src
    if (fromMs > 0) {
      this.audio.addEventListener('loadedmetadata', () => {
        if (this.audio.src !== src || this.pendingSeekMs === null) return
        const end = Number.isFinite(this.audio.duration) ? this.audio.duration : Infinity
        this.audio.currentTime = Math.min(this.pendingSeekMs / 1000, Math.max(0, end - 1))
        this.pendingSeekMs = null
      }, { once: true })
    }
    this.updateMediaSession(track)
    if (autoplay) void this.audio.play().catch(() => this.set({ playing: false, buffering: false }))
    void this.maybeRefill()
  }

  private advance(step: number, auto = false) {
    const next = this.state.index + step
    if (next >= 0 && next < this.state.queue.length) { this.start(next); return }
    if (auto && step > 0) void this.maybeRefill(true)
  }

  async maybeRefill(startAfter = false) {
    // A track can end while a refill is in flight; remember to continue then.
    if (startAfter) this.startAfterRefill = true
    const { station, queue, index } = this.state
    if (!station || this.refilling || queue.length - index - 1 > REFILL_THRESHOLD) return
    this.refilling = true
    let added = false
    try {
      const known = new Set(this.state.queue.map((track) => track.id))
      const more = (await fetchStationMore(station, this.fetchImpl)).filter((track) => !known.has(track.id))
      if (more.length && this.state.station?.id === station.id) {
        this.set({ queue: [...this.state.queue, ...more] })
        added = true
      }
    } catch {
      this.set({ error: 'Could not reach your music right now.' })
    } finally { this.refilling = false }
    if (!this.startAfterRefill) return
    if (added) { this.startAfterRefill = false; this.start(this.state.index + 1); return }
    if (this.refillAttempts++ < 3) void this.maybeRefill(true)
    else { this.startAfterRefill = false; this.refillAttempts = 0 }
  }

  play() { if (!this.current()) return; this.wantPlaying = true; void this.audio.play().catch(() => undefined); this.saveSession(true) }
  pause() { this.wantPlaying = false; this.audio.pause(); this.saveSession(true) }
  stop() {
    this.wantPlaying = false
    this.pendingSeekMs = null
    this.audio.pause()
    this.audio.removeAttribute('src')
    try { this.audio.load() } catch { /* jsdom */ }
    this.state = { ...EMPTY_SNAPSHOT, engine: this.state.engine }
    try { this.store?.removeItem(SESSION_KEY) } catch { /* storage blocked */ }
    this.emitter.emit(this.state)
  }
  toggle() { if (this.audio.paused) this.play(); else this.pause() }
  seek(ms: number) { this.pendingSeekMs = null; this.audio.currentTime = Math.max(0, ms / 1000); this.set({ positionMs: ms }) }
  next() { this.advance(1, true) }
  previous() {
    if (this.audio.currentTime > 4 || this.state.index <= 0) { this.seek(0); return }
    this.advance(-1)
  }
  jump(index: number) { this.start(index) }
  enqueueNext(track: MusicTrack) {
    const queue = this.state.queue.filter((item, position) => item.id !== track.id || position <= this.state.index)
    queue.splice(this.state.index + 1, 0, track)
    this.set({ queue })
  }
  removeCurrent() {
    // Silence first: the rejected song must stop now, even if the next one still has to load.
    this.audio.pause()
    const queue = [...this.state.queue]
    queue.splice(this.state.index, 1)
    const index = this.state.index
    if (index < queue.length) { this.set({ queue, index: -1 }); this.start(index); return }
    this.audio.removeAttribute('src')
    this.set({ queue, index: queue.length - 1, playing: false, buffering: Boolean(this.state.station), positionMs: 0 })
    if (this.state.station) void this.maybeRefill(true)
  }
  removeUpcoming(ids: string[]) {
    const drop = new Set(ids)
    if (!drop.size) return
    const queue = this.state.queue.filter((track, position) => position <= this.state.index || !drop.has(track.id))
    if (queue.length === this.state.queue.length) return
    this.set({ queue })
    void this.maybeRefill()
  }
  private gain = 1
  private ceiling = 1
  volume() { return this.gain }
  setVolume(value: number) { this.gain = Math.min(1, Math.max(0, value)); this.applyGain() }
  level() { return this.ceiling }
  setLevel(value: number) { this.ceiling = clampLevel(value); this.applyGain() }
  private applyGain() { this.audio.volume = Math.min(1, Math.max(0, this.gain * this.ceiling)) }

  /** Media Session play state: Android's media controls read it, and the Wizard OS shell checks it before reloading. */
  private markPlaying(playing: boolean): boolean {
    const session = typeof navigator !== 'undefined' && !this.retired ? navigator.mediaSession : undefined
    if (session) { try { session.playbackState = playing ? 'playing' : 'paused' } catch { /* read-only on some shells */ } }
    return playing
  }

  private installMediaSession() {
    const session = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
    if (!session) return
    try {
      session.setActionHandler('play', () => this.play())
      session.setActionHandler('pause', () => this.pause())
      session.setActionHandler('nexttrack', () => this.next())
      session.setActionHandler('previoustrack', () => this.previous())
      session.setActionHandler('seekto', (details) => { if (details.seekTime !== undefined) this.seek(details.seekTime * 1000) })
    } catch { /* partial Media Session support */ }
  }

  private updateMediaSession(track: MusicTrack) {
    const session = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
    if (!session || typeof MediaMetadata === 'undefined') return
    session.metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: track.album, artwork: [{ src: absoluteMusicUrl(track.art), sizes: '544x544', type: 'image/jpeg' }] })
  }
}

// --------------------------------------------------------------- Native engine
/**
 * A song as the phone's player takes it: full addresses with no media ticket. The ticket (`?t=`, media-ticket.mjs)
 * is only for a sandboxed page; the phone app plays and shows art only from Music's plain stream/art paths and
 * refuses any address with a query ("Untrusted track"), so a ticketed queue never reached Android's media player
 * (wizard-music#137).
 */
export function phoneMediaUrl(path: string): string {
  const url = new URL(absoluteMusicUrl(path))
  if (/\/(?:stream|art)\/[^/]+$/.test(url.pathname)) url.searchParams.delete('t')
  return url.toString()
}
function phoneTrack(track: MusicTrack): MusicTrack { return { ...track, stream: phoneMediaUrl(track.stream), art: phoneMediaUrl(track.art) } }

type NativeMessage = { data: string }
export type NativeMusicBridge = { postMessage(value: string): void | Promise<void>; onmessage: ((event: NativeMessage) => void) | null }
type NativeSnapshot = Partial<Omit<MusicSnapshot, 'queue' | 'station' | 'engine'>> & { queue?: MusicTrack[]; queueRevision?: number; station?: MusicStation | null }

declare global {
  interface Window { WizardNativeMusic?: NativeMusicBridge }
}

export class NativeEngine implements MusicEngine {
  readonly kind = 'native' as const
  private state: MusicSnapshot = { ...EMPTY_SNAPSHOT, engine: 'native' }
  private emitter = new Emitter()
  private queueRevision = -1
  private sessionId = ""
  private subscribers = 0
  private poll = 0
  private bridge: NativeMusicBridge
  private saver: SessionSaver
  /** Set once the player has answered, so a restore knows whether it came back empty. */
  private answered: Promise<void>
  private markAnswered!: () => void
  /** Anything you start yourself wins over an in-flight restore. */
  private userLoaded = false
  /**
   * Another app (Podcasts) took the phone's one player and Music's queue left it (wizard-os#1186). Music keeps its
   * song on screen, paused, and loads it again on Play instead of sending commands the player refuses.
   */
  private taken = false
  /** When Music last knew its song was meant to be playing on the phone player. */
  private wantedAt = 0
  /** You just switched back to Music: the next answer decides whether it takes the player back. */
  private comeback = false
  /** Music still had the player when you switched away from it (a podcast started on screen next to Music is not taken back). */
  private leftOwning = false
  /** The answer to the read sent as you switched away is still due. */
  private leaving = false

  constructor(bridge: NativeMusicBridge, store: SessionStore | null = null) {
    this.bridge = bridge
    this.saver = new SessionSaver(store)
    this.answered = new Promise((resolve) => { this.markAnswered = resolve })
    bridge.onmessage = (event) => {
      try { this.accept(JSON.parse(String(event.data)) as NativeSnapshot) } catch { /* ignore malformed */ }
    }
    if (store && typeof window !== 'undefined') {
      // An app update or a killed phone app drops the native player's memory; keep our own copy.
      const flush = () => this.saveSession(true)
      window.addEventListener('pagehide', flush)
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
    }
    if (typeof document !== 'undefined') {
      // Out of sight the player keeps going but nobody asks it; coming back must never flash the old song.
      // Only switching to Music (another desk or window, then Music) may take the player back; never the shell's routine
      // refresh, the screen going off and on, or leaving the Wizard app with Music showing (wizard-os#1186).
      watchOwnWindow(
        () => { this.comeback = false; this.leftOwning = !this.taken; this.leaving = true; void this.send('state') },
        () => { this.comeback = this.leftOwning; this.leftOwning = false; this.leaving = false },
      )
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { this.markStale(); return }
        if (this.state.stale) this.refresh(); else this.send('state')
      })
      window.addEventListener('pageshow', () => this.refresh())
      window.addEventListener('focus', () => { if (this.state.stale) this.refresh() })
    }
    this.send('state')
  }

  private acceptCount = 0
  private freshTicket = 0
  private clearOnNextAccept = 0
  markStale() {
    if (this.state.stale || !this.state.queue[this.state.index]) return
    this.freshTicket++ // an earlier return's timers must not reveal this one early
    this.clearOnNextAccept = 0
    this.state = { ...this.state, stale: true }
    this.emitter.emit(this.state)
  }
  /** The player answered after Music came back: show the song it is really on. */
  private unstale(ticket: number) {
    if (ticket !== this.freshTicket || !(this.state.stale || this.state.reconnecting)) return
    this.clearOnNextAccept = 0
    this.state = { ...this.state, stale: false, reconnecting: false }
    this.emitter.emit(this.state)
  }
  /** No answer yet: show the song dimmed as "Reconnecting…", never as playing (wizard-music#115). */
  private startReconnecting(ticket: number) {
    if (ticket !== this.freshTicket || !this.state.stale) return
    this.state = { ...this.state, stale: false, reconnecting: true }
    this.emitter.emit(this.state)
  }
  private giveUp(ticket: number) {
    if (ticket !== this.freshTicket || !this.state.reconnecting || this.state.error) return
    this.state = { ...this.state, error: NO_ANSWER }
    this.emitter.emit(this.state)
  }
  /** Ask the player right now (not at the next poll) and show the song once its answer is in. */
  refresh() {
    if (!this.state.stale && !this.state.reconnecting) { this.send('state'); return }
    const ticket = ++this.freshTicket, before = this.acceptCount
    void this.send('state', { fresh: true }).then(() => {
      if (this.acceptCount > before && !this.state.error) this.unstale(ticket)
      else this.clearOnNextAccept = ticket // bridges that answer later via onmessage
    })
    window.setTimeout(() => this.startReconnecting(ticket), 1500) // never leave the player blank, never show it as live
    window.setTimeout(() => this.giveUp(ticket), 5000) // the plain error with Try again, not 22 s of silence
  }
  reconnect() {
    if (!this.state.queue[this.state.index]) { this.send('state'); return }
    this.state = { ...this.state, reconnecting: true, error: '' }
    this.emitter.emit(this.state)
    this.refresh()
  }

  private saveSession(force = false) { this.saver.save(this.state, this.state.wantPlaying ?? this.state.playing, force) }

  /**
   * After an app update the native player starts empty. Put the saved song back at the saved spot,
   * playing only if it was playing a moment ago. Leaves a live native session alone.
   */
  async restoreIfEmpty(session: SavedSession, now = Date.now(), waitMs = 6000): Promise<boolean> {
    const answered = await Promise.race([this.answered.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), waitMs))])
    if (!answered || this.userLoaded || (this.state.queue.length > 0 && this.state.index >= 0)) return false
    // The player takes at most 100 songs: keep the ones just played and what comes next.
    const from = Math.max(0, session.index - 40)
    const queue = session.queue.slice(from, from + 100)
    const autoplay = resumeAutoplay(session, now)
    try { await this.sendLoad(queue, session.index - from, session.station) } catch { return false }
    if (this.userLoaded) return true
    if (!autoplay) this.pause()
    if (session.positionMs > 0) this.seek(session.positionMs)
    return true
  }

  private send(method: string, params: Record<string, unknown> = {}) {
    return Promise.resolve(this.bridge.postMessage(JSON.stringify({ method, knownQueueRevision: this.queueRevision, ...params }))).catch((error: Error) => {
      this.state = { ...this.state, error: error.message }; this.emitter.emit(this.state)
      if (method === "load") throw error
    })
  }

  /** Another app has the player now: keep Music's song here, paused; coming back into view may take it back. */
  private takenAway() {
    const resume = this.comeback && this.wantedAt > 0 && Date.now() - this.wantedAt < RESUME_AUTOPLAY_MS
    this.comeback = false
    this.taken = true
    this.queueRevision = -1
    this.acceptCount++
    this.clearOnNextAccept = 0
    // No session save: the saved song stays as it was, so a freshly opened Music picks it up the same way.
    this.state = { ...this.state, playing: false, wantPlaying: false, buffering: false, stale: false, reconnecting: false, error: '' }
    this.heard = true; this.markAnswered()
    this.emitter.emit(this.state)
    if (resume) void this.takeBack(this.state.index, true)
  }
  /** Load Music's own queue into the player again (taking it from the other app), at `index`, and play it. */
  private async takeBack(index: number, play: boolean) {
    const { queue, station } = this.state
    if (!queue.length) return
    const at = Math.max(0, Math.min(queue.length - 1, index))
    const positionMs = at === this.state.index ? Math.max(0, Math.round(this.state.positionMs)) : 0
    const from = Math.max(0, at - 40)
    this.userLoaded = true
    this.taken = false
    this.state = { ...this.state, index: at, positionMs, wantPlaying: play, buffering: play, error: '' }
    this.emitter.emit(this.state)
    try { await this.sendLoad(queue.slice(from, from + 100), at - from, station, positionMs) } catch { return }
    if (!play) this.pause()
    if (this.gain * this.ceiling < 1) this.sendGain()
  }

  private accept(value: NativeSnapshot) {
    const leaving = this.leaving
    this.leaving = false
    const identity = value as NativeSnapshot & { sessionId?: string; volume?: number }
    if (identity.sessionId && identity.sessionId !== this.sessionId) { this.sessionId = identity.sessionId; this.queueRevision = -1; this.state = { ...EMPTY_SNAPSHOT, engine: "native" } }
    // The player answers an app that does not own it with an empty queue at revision -1 (another app took it).
    if (Array.isArray(value.queue) && value.queue.length === 0 && value.queueRevision === -1 && this.state.queue[this.state.index]) {
      if (leaving) this.leftOwning = false // it was taken while Music was still on screen
      this.takenAway()
      return
    }
    if (typeof identity.volume === "number") {
      // The player reports what it plays (gain × level); keep the gain inside the level.
      this.gain = Math.min(1, Math.max(0, identity.volume / this.ceiling))
      // A fresh player (after an update or a restart) starts at full volume: hold it to the Music level.
      if (this.ceiling < 1 && identity.volume > this.ceiling + 0.005) this.sendGain()
    }
    const patch: Partial<MusicSnapshot> = {}
    if (Array.isArray(value.queue)) { patch.queue = value.queue; this.queueRevision = value.queueRevision ?? this.queueRevision }
    if (identity.sessionId !== undefined || Array.isArray(value.queue)) {
      this.taken = false
      // Paused (by you, or by the phone) means it stays paused when Music comes back.
      const wants = value.wantPlaying ?? value.playing
      if (wants !== undefined) this.wantedAt = wants ? Date.now() : 0
      this.comeback = false
    }
    for (const key of ['index', 'playing', 'wantPlaying', 'buffering', 'positionMs', 'durationMs', 'error'] as const) {
      if (value[key] !== undefined) (patch as Record<string, unknown>)[key] = value[key]
    }
    if (value.station !== undefined) patch.station = value.station
    // A real player answer (not a bridge error) after coming back ends hiding and reconnecting.
    const live = identity.sessionId !== undefined || value.index !== undefined || Array.isArray(value.queue)
    if (live && this.clearOnNextAccept && this.clearOnNextAccept === this.freshTicket) { this.clearOnNextAccept = 0; patch.stale = false }
    if (live && this.state.reconnecting) patch.reconnecting = false
    this.acceptCount++
    this.state = { ...this.state, ...patch }
    if (identity.sessionId || Array.isArray(value.queue)) { this.heard = true; this.markAnswered() }
    this.emitter.emit(this.state)
    this.saveSession()
  }

  snapshot() { return this.state }
  subscribe(listener: (snapshot: MusicSnapshot) => void) {
    const stop = this.emitter.subscribe(listener)
    this.subscribers++
    this.send('state')
    if (!this.poll) this.poll = window.setInterval(() => { if (document.visibilityState === 'visible') this.send('state') }, 1000)
    return () => {
      stop()
      if (--this.subscribers === 0) { clearInterval(this.poll); this.poll = 0 }
    }
  }

  async load(queue: MusicTrack[], index: number, station: MusicStation | null) {
    this.userLoaded = true
    await this.sendLoad(queue, index, station)
  }
  private async sendLoad(queue: MusicTrack[], index: number, station: MusicStation | null, positionMs = 0) {
    this.wantedAt = Date.now()
    await this.send('load', {
      index,
      ...(positionMs > 0 ? { positionMs } : {}),
      queue: queue.map(phoneTrack),
      station: station ? { ...station, more: absoluteMusicUrl(station.more) } : null,
    })
  }
  // While another app holds the player, these act on Music's own queue and Play loads it again (wizard-os#1186).
  play() { if (this.taken) { void this.takeBack(this.state.index, true); return } this.wantedAt = Date.now(); this.send('play') }
  pause() { if (this.taken) return; this.wantedAt = 0; this.send('pause') }
  toggle() { if (this.taken) { this.play(); return } if (this.state.wantPlaying ?? this.state.playing) this.pause(); else this.play() }
  seek(ms: number) { if (!this.taken) this.send('seek', { positionMs: Math.max(0, Math.round(ms)) }); this.state = { ...this.state, positionMs: ms }; this.emitter.emit(this.state) }
  next() { if (this.taken) { if (this.state.index + 1 < this.state.queue.length) void this.takeBack(this.state.index + 1, true); return } this.send('next') }
  previous() { if (this.taken) { void this.takeBack(this.state.positionMs > 4000 ? this.state.index : this.state.index - 1, true); return } this.send('previous') }
  jump(index: number) { if (this.taken) { void this.takeBack(index, true); return } this.send('jump', { index }) }
  enqueueNext(track: MusicTrack) {
    if (this.taken) {
      const queue = this.state.queue.filter((item, position) => item.id !== track.id || position <= this.state.index)
      queue.splice(this.state.index + 1, 0, track)
      this.state = { ...this.state, queue }; this.emitter.emit(this.state); return
    }
    this.send('enqueueNext', { track: phoneTrack(track) })
  }
  removeCurrent() {
    if (this.taken) {
      const queue = this.state.queue.filter((_, position) => position !== this.state.index)
      this.state = { ...this.state, queue, index: Math.min(this.state.index, queue.length - 1), positionMs: 0 }; this.emitter.emit(this.state); return
    }
    this.send('removeCurrent')
  }
  stop() {
    this.userLoaded = true // a pending restore must not refill what you just closed
    if (!this.taken) void this.send('stop')
    this.taken = false
    this.state = { ...EMPTY_SNAPSHOT, engine: 'native' }
    try { this.saver.store?.removeItem(SESSION_KEY) } catch { /* storage blocked */ }
    this.emitter.emit(this.state)
  }
  removeUpcoming(ids: string[]) {
    if (this.taken) { const drop = new Set(ids); this.state = { ...this.state, queue: this.state.queue.filter((t, i) => i <= this.state.index || !drop.has(t.id)) }; this.emitter.emit(this.state); return }
    this.send('removeUpcoming', { ids })
  }
  private gain = 1
  private ceiling = 1
  volume() { return this.gain }
  setVolume(value: number) { this.gain = Math.min(1, Math.max(0, value)); this.sendGain() }
  level() { return this.ceiling }
  setLevel(value: number) {
    const next = clampLevel(value)
    if (next === this.ceiling) return
    this.ceiling = next
    // Before the player has answered its gain is unknown; its first answer is held to the level (see accept).
    if (this.heard) this.sendGain()
  }
  private heard = false
  private sendGain() { if (this.taken) return; this.send('volume', { value: Math.round(this.gain * this.ceiling * 1000) / 1000 }) }
}

let engine: MusicEngine | null = null
/** The phone's player, if the Wizard shell admits this page to it right now. */
function phoneBridge(): NativeMusicBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = window.WizardNativeMusic ||= hostedAudioBridge()
  return bridge && typeof bridge.postMessage === 'function' ? bridge : undefined
}
export function musicEngine(): MusicEngine {
  if (engine) return engine
  const bridge = phoneBridge()
  engine = bridge ? new NativeEngine(bridge, browserSessionStore()) : new WebEngine(undefined, undefined, browserSessionStore())
  engine.setLevel(readLevel(browserSessionStore()))
  return engine
}
/** Whether Music runs inside a Wizard shell that has a phone player (one that may admit Music a moment later). */
export function insidePlayerShell(): boolean {
  try {
    if (typeof window === 'undefined' || window.parent === window) return false
    return Boolean((window.parent as Window & { WizBackgroundAudio?: unknown }).WizBackgroundAudio)
  } catch { return false }
}
/** Whether the Wizard shell around Music runs in the phone app, which has its own media player (Android or iPhone). */
export function phonePlayerPresent(): boolean {
  try {
    if (!insidePlayerShell()) return false
    const host = window.parent as Window & { wizardAudioPort?: { postMessage?: unknown }; webkit?: { messageHandlers?: { wizardAudio?: unknown } } }
    return Boolean(host.wizardAudioPort?.postMessage || host.webkit?.messageHandlers?.wizardAudio)
  } catch { return false }
}
/**
 * The shell can admit Music's window to the phone's player a moment after the page started (a cold start of the
 * phone app, its app list or window registration landing late). Music must not stay on the in-page player for the
 * life of the page then: that one never shows in Android's media notification (wizard-music#137). Once the shell
 * admits it, the queue, song, spot and station move to the phone's player and the in-page one goes silent for good.
 * Returns the phone's engine when it moved now, else null.
 */
export function moveToPhonePlayer(): NativeEngine | null {
  if (!(engine instanceof WebEngine)) return null
  const bridge = phoneBridge()
  if (!bridge) return null
  const web = engine
  // Nothing loaded yet (a restore still waiting for the shell): the saved session goes over as it is.
  const session = web.handOver() ?? readSession(browserSessionStore())
  const native = new NativeEngine(bridge, browserSessionStore())
  native.setLevel(web.level())
  engine = native
  if (session) void native.restoreIfEmpty(session)
  return native
}
export function browserSessionStore(): SessionStore | null {
  try { return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null } catch { return null }
}
export function resetMusicEngineForTests(next: MusicEngine | null = null) { engine = next }

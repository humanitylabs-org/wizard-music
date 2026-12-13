import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { browserSessionStore, EMPTY_SNAPSHOT, insidePlayerShell, moveToPhonePlayer, musicEngine, NativeEngine, phonePlayerPresent, playedTracks, readSession, WebEngine, type MusicEngine, type MusicSnapshot, type MusicStation, type MusicTrack } from './engine'
import { hostedAudioBridge } from './backgroundAudio'
if (typeof window !== 'undefined' && !window.WizardNativeMusic) window.WizardNativeMusic = hostedAudioBridge()
import { shareSong } from './share'
import { SwipeDeck, type SwipeDirection } from './swipe'
import { Playlists } from './Playlists'
import { AddGlyph, SongPlaylists } from './SongPlaylists'
import { songPlaylistControl } from './songPlaylists'
import { StyleButton, type DeepAnswer, type StyleAnswer } from './StyleCard'
import { cacheSwitches, cachedSwitches, fetchSwitches, LEVEL_MIN, readLevel, writeLevel, type SwitchStates } from './level'
import { genreBack, leaveEntry, likedBack, searchBack } from './back'
import { GenreChips, GenreView, LIKES_CHANGED, MoreGlyph, type GenreOpen } from './YourGenres'
import './music.css'

const BASE = new URL('./', document.baseURI).pathname

type MusicSource = { id: string; name: string; status: string; detail: string; ok: boolean; open?: string }
type MusicHome = { settings?: { online: boolean }; sources: MusicSource[]; vibes: { id: string; label: string }[]; liked: MusicTrack[]; recent: MusicTrack[]; library: MusicTrack[]; taste?: { avoid: string[] } }
type FeedbackAction = 'like' | 'unlike' | 'dislike' | 'played' | 'skipped'
type FeedbackResult = { track: MusicTrack; drop?: string[]; learned?: { artists: string[]; genre: string; similar: string[] } | null }

async function musicJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'include', ...init, headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } })
  if (!response.ok) throw new Error(response.status === 503 ? 'Music is not connected on this Wizard yet.' : 'Your music hub did not answer. Try again in a moment.')
  return response.json() as Promise<T>
}
export const musicApi = {
  home: () => musicJson<MusicHome>(BASE + 'api/home'),
  /** Every liked song (wizard-music#63, on for everyone since #72). */
  liked: () => musicJson<{ tracks: MusicTrack[] }>(BASE + 'api/liked'),
  settings: (online: boolean) => musicJson<{online: boolean}>(BASE + 'api/settings', { method: 'POST', body: JSON.stringify({online}) }),
  search: (q: string, signal?: AbortSignal) => musicJson<{ tracks: MusicTrack[] }>(`${BASE}api/search?q=${encodeURIComponent(q)}`, { signal }),
  station: (seed: { trackId?: string; query?: string; label?: string; curate?: boolean; note?: string }) => musicJson<{ station: MusicStation; tracks: MusicTrack[] }>(BASE + 'api/station', { method: 'POST', body: JSON.stringify(seed) }),
  /** What style is this? (wizard-music#152): a song's genre card; refresh asks again without the kept answer. */
  genre: (song: { id?: string; title: string; artist: string }, refresh = false) => musicJson<StyleAnswer>(`${BASE}api/genre?${new URLSearchParams({ ...(song.id ? { id: song.id } : { title: song.title, artist: song.artist }), ...(refresh ? { refresh: '1' } : {}) })}`),
  /** Deeper dive (wizard-music#153): what listeners call the song, from a web search; peek never searches. */
  genreDeep: (song: { id?: string; title: string; artist: string }, mode: 'peek' | 'run' | 'refresh') => musicJson<DeepAnswer>(`${BASE}api/genre/deep?${new URLSearchParams({ ...(song.id ? { id: song.id } : { title: song.title, artist: song.artist }), ...(mode === 'peek' ? { peek: '1' } : mode === 'refresh' ? { refresh: '1' } : {}) })}`),
  /** A More like this station's header and seed (wizard-music#90); wait=true waits for the AI's picks. */
  stationView: (id: string, wait = false) => musicJson<{ station: MusicStation; seed: MusicTrack | null; tracks: MusicTrack[] }>(`${BASE}api/station/${id}?wait=${wait ? 1 : 0}&peek=0`),
  feedback: (id: string, action: FeedbackAction, upcoming: string[] = []) => musicJson<FeedbackResult>(BASE + 'api/feedback', { method: 'POST', body: JSON.stringify({ id, action, upcoming }) }),
  /** A spoken request as heard ("play music guy barato trap"): the hub fixes misheard names and picks a station. */
  play: (said: string) => fetch(BASE + 'api/play', { method: 'POST', credentials: 'include', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ said }) })
    .then(async (response) => {
      const body = await response.json().catch(() => ({})) as SpokenPlay & { error?: string }
      if (!response.ok) throw new Error(response.status === 404 ? body.error || 'Couldn’t find that.' : response.status === 503 ? 'Music is not connected on this Wizard yet.' : 'Your music hub did not answer. Try again in a moment.')
      return body
    }),
}
export type SpokenPlay = { kind: string; said: string; query: string; heard: string; corrected?: string; station: MusicStation | null; tracks: MusicTrack[] }

/** Tell the hub, and drop anything still queued that no longer fits your taste. */
function sendFeedback(trackId: string, action: FeedbackAction): Promise<FeedbackResult | null> {
  const engine = engineIfStarted()
  const snap = engine?.snapshot()
  const upcoming = snap ? snap.queue.slice(Math.max(0, snap.index + (action === 'dislike' ? 0 : 1))).map((item) => item.id).filter((id) => id !== trackId).slice(0, 60) : []
  return musicApi.feedback(trackId, action, upcoming).then((result) => {
    // A successful taste change invalidates in-flight recommendations even if no
    // currently queued IDs need pruning. Older retained engines may lack this method.
    if (action === 'like' || action === 'unlike' || action === 'dislike' || result.drop?.length) {
      engineIfStarted()?.removeUpcoming?.(result.drop ?? [])
    }
    if (action === 'like' || action === 'unlike' || action === 'dislike') window.dispatchEvent(new Event(LIKES_CHANGED)) // Your genres (wizard-music#154)
    return result
  })
}

const artistKeys = (artist: string) => artist.split(/\s*(?:,|&|\bfeat\.?(?=\s)|\bft\.?(?=\s)|\bfeaturing\b|\s[x×]\s)\s*/i)
  .map((name) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '')).filter((key) => key && key !== 'yourlibrary' && key !== 'variousartists')

/** Thumbs down: stop the song now, skip it, and teach the hub to avoid that kind of music. */
export function thumbsDown(track: MusicTrack, notify: (message: string) => void) {
  const engine = engineIfStarted()
  if (engine) {
    // Same artist queued next? Drop it first so the skip never lands on more of the same.
    const names = new Set(artistKeys(track.artist))
    const snap = engine.snapshot()
    engine.removeUpcoming(snap.queue.slice(snap.index + 1).filter((item) => !item.liked && artistKeys(item.artist).some((key) => names.has(key))).map((item) => item.id))
    engine.removeCurrent()
  }
  notify('Skipped. Noted you don’t like this.')
  sendFeedback(track.id, 'dislike').then((result) => {
    // The hub may also rule out the song that just started (a similar artist or the same genre).
    const now = engineIfStarted()?.snapshot()
    const playing = now?.queue[now.index]
    if (playing && result?.drop?.includes(playing.id)) engineIfStarted()?.removeCurrent()
    const learned = result?.learned
    const who = learned?.artists.length ? learned.artists.slice(0, 2).join(' & ') : ''
    if (who) notify(`Got it — no more ${who}, and less music like it.`)
  }).catch(() => notify('Skipped, but your music hub didn’t save that. Try again later.'))
}

let createdEngine: MusicEngine | null = null
function engineIfStarted(): MusicEngine | null {
  if (!createdEngine && typeof window !== 'undefined' && window.WizardNativeMusic) createdEngine = musicEngine()
  return createdEngine
}
function startEngine(): MusicEngine {
  const moved = moveToPhonePlayer()
  createdEngine = musicEngine()
  if (moved) noteEngineStarted()
  return createdEngine
}
const startListeners = new Set<() => void>()
function noteEngineStarted() { for (const listener of [...startListeners]) listener() }

/** Ask the shell for the phone's player again: on a tap, on coming back into view, and twice a second for a minute. */
const PHONE_PLAYER_WATCH_MS = 60_000
function watchForPhonePlayer() {
  if (!insidePlayerShell()) return
  const since = Date.now()
  let timer = 0
  const stop = () => {
    window.clearInterval(timer)
    document.removeEventListener('pointerdown', ask, true)
    document.removeEventListener('visibilitychange', ask)
  }
  function ask() {
    if (createdEngine && !(createdEngine instanceof WebEngine)) { stop(); return }
    if (moveToPhonePlayer()) { createdEngine = musicEngine(); noteEngineStarted(); stop(); return }
    if (timer && Date.now() - since > PHONE_PLAYER_WATCH_MS) { window.clearInterval(timer); timer = 0 }
  }
  timer = window.setInterval(ask, 500)
  // Capture: the shell is asked before the tap's own play handler runs, so that play already goes to the phone.
  document.addEventListener('pointerdown', ask, true)
  document.addEventListener('visibilitychange', ask)
}

/** After a Wizard restart or an app update, pick up the last song, spot, queue and station. */
export function restoreMusicSession(): boolean {
  if (typeof window === 'undefined' || createdEngine) return false
  const session = readSession(browserSessionStore())
  const engine = startEngine()
  // Settled on the in-page player because the shell had not admitted Music yet: keep asking (wizard-music#137).
  if (engine instanceof WebEngine) watchForPhonePlayer()
  if (engine instanceof NativeEngine) {
    // The phone's player outlives this page but not an app update; refill it only if it came back empty.
    if (session) void engine.restoreIfEmpty(session)
    noteEngineStarted()
    return Boolean(session)
  }
  if (!session || !(engine instanceof WebEngine)) return false
  if (phonePlayerPresent()) {
    // In the phone app the song belongs on the phone's player: give the shell a moment to admit Music before
    // anything plays inside the page (a move hands the saved session over itself).
    window.setTimeout(() => {
      if (createdEngine !== engine || engine.snapshot().index >= 0) return
      engine.resume(session)
      noteEngineStarted()
    }, PHONE_ADMIT_GRACE_MS)
    return true
  }
  engine.resume(session)
  noteEngineStarted()
  return true
}
/** How long a restore in the phone app waits for the shell to admit Music before it plays inside the page. */
const PHONE_ADMIT_GRACE_MS = 3000

/** Box switches for this page (wizard.app-switches/1, read through api/view/switches), cached on the device. */
let switchStates: SwitchStates = cachedSwitches(browserSessionStore())
const switchListeners = new Set<() => void>()
let switchesAsked = 0
export function refreshSwitches(): Promise<void> {
  const ticket = ++switchesAsked
  return fetchSwitches(BASE).then((states) => {
    if (!states || ticket !== switchesAsked) return
    switchStates = states
    cacheSwitches(browserSessionStore(), states)
    switchListeners.forEach((listener) => listener())
  })
}
export function useSwitchOn(id: string): boolean {
  useEffect(() => {
    void refreshSwitches()
    const again = () => { if (document.visibilityState === 'visible') void refreshSwitches() }
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [])
  return useSyncExternalStore((listener) => { switchListeners.add(listener); return () => { switchListeners.delete(listener) } }, () => switchStates[id] === true, () => false)
}

/** Music level (wizard-music#35): how loud Music plays at most, below the phone's own volume. Kept on this device. */
export function MusicLevel({ engine }: { engine: MusicEngine }) {
  const [level, setLevelState] = useState(() => readLevel(browserSessionStore()))
  const change = (value: number) => {
    const next = writeLevel(browserSessionStore(), value)
    setLevelState(next)
    engine.setLevel(next)
  }
  return <label className="music-level">
    <span className="music-level-head"><span>Music level</span><output>{Math.round(level * 100)}%</output></span>
    <input type="range" min={Math.round(LEVEL_MIN * 100)} max={100} step={1} value={Math.round(level * 100)} aria-label="Music level" aria-valuetext={`${Math.round(level * 100)}%`}
      onChange={(event) => change(Number(event.target.value) / 100)} />
    <small>Lower it so the phone volume buttons give finer steps when you listen quietly.</small>
  </label>
}

/** Which screen you were on (Now Playing or the library), so Music reopens there. */
const VIEW_KEY = 'wizard-music.view.v1'
export function rememberView(view: 'now' | 'home') { try { browserSessionStore()?.setItem(VIEW_KEY, view) } catch { /* storage blocked */ } }
export function lastViewWasNowPlaying() { try { return browserSessionStore()?.getItem(VIEW_KEY) === 'now' } catch { return false } }
/** Calls back once a song is loaded (restored or already playing), or never if none arrives in time. */
export function whenTrackLoaded(callback: () => void, waitMs = 10000): () => void {
  const engine = engineIfStarted()
  if (!engine) return () => undefined
  const has = () => { const snap = engine.snapshot(); return Boolean(snap.queue[snap.index]) }
  if (has()) { callback(); return () => undefined }
  let done = false
  const stop = engine.subscribe(() => { if (!done && has()) { done = true; stop(); clearTimeout(timer); callback() } })
  const timer = window.setTimeout(() => { done = true; stop() }, waitMs)
  return () => { done = true; stop(); clearTimeout(timer) }
}

// "Search for Home Tides" by voice shows the results list (it never picks one and plays it).
// MusicApp owns the search box and registers the handler; the shell closes Now Playing so the list shows.
let searchHandler: ((query: string) => Promise<number>) | null = null
const searchShown = new Set<() => void>()

/** What voice commands drive: the same engine and feedback paths as the buttons. */
export const musicControl = {
  engine: engineIfStarted,
  async play(tracks: MusicTrack[], station: MusicStation | null) {
    await startEngine().load(tracks, 0, station)
    noteEngineStarted()
  },
  feedback: sendFeedback,
  /** Fill the search box with `query` and show its results. Resolves to the number of results. */
  async search(query: string): Promise<number> {
    searchShown.forEach((fn) => fn())
    if (searchHandler) return searchHandler(query)
    return (await musicApi.search(query)).tracks.length
  },
  onSearchShown(fn: () => void) { searchShown.add(fn); return () => { searchShown.delete(fn) } },
}

export function useMusicSnapshot(): MusicSnapshot {
  const subscribe = useCallback((listener: () => void) => {
    let stop = engineIfStarted()?.subscribe(listener) ?? (() => undefined)
    const onStart = () => { stop(); stop = engineIfStarted()?.subscribe(listener) ?? (() => undefined); listener() }
    startListeners.add(onStart)
    return () => { stop(); startListeners.delete(onStart) }
  }, [])
  return useSyncExternalStore(subscribe, () => engineIfStarted()?.snapshot() ?? EMPTY_SNAPSHOT, () => EMPTY_SNAPSHOT)
}

function useFeedbackReporter(snapshot: MusicSnapshot) {
  const reported = useRef('')
  const current = snapshot.queue[snapshot.index]
  useEffect(() => {
    if (snapshot.engine === 'native' || !current || reported.current === current.id || !snapshot.playing) return
    reported.current = current.id
    void sendFeedback(current.id, 'played').catch(() => undefined)
  }, [current, snapshot.playing])
}

const time = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
const sourceLabel = (source: string) => source === 'library' ? 'Library' : source === 'youtube' ? 'YouTube Music' : source

const PlayGlyph = ({ size = 22 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5L7 4.5Z" fill="currentColor" /></svg>
const PauseGlyph = ({ size = 22 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h3.6v16H7zM13.4 4H17v16h-3.6z" fill="currentColor" /></svg>
const NextGlyph = () => <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14l10-7L5 5Zm11 0h2.5v14H16z" fill="currentColor" /></svg>
const PrevGlyph = () => <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v14L9 12l10-7ZM5.5 5H8v14H5.5z" fill="currentColor" /></svg>
const THUMB_PATH = 'M7.5 10.5 11 3.6c.3-.6 1-.9 1.6-.6 1.2.5 1.9 1.8 1.6 3.1L13.6 9h5.2c1.3 0 2.3 1.2 2 2.5l-1.5 7c-.2.9-1 1.5-1.9 1.5H7.5m0-9.5v9.5m0-9.5H4.2c-.4 0-.7.3-.7.7v8.1c0 .4.3.7.7.7h3.3'
const ThumbUpGlyph = ({ filled = false, size = 24 }: { filled?: boolean; size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d={THUMB_PATH} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" /></svg>
const ThumbDownGlyph = ({ size = 24 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ transform: 'rotate(180deg)' }}><path d={THUMB_PATH} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" /></svg>
const SearchGlyph = () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8" /><path d="m15.5 15.5 5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
const PlayNextGlyph = () => <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h11M4 11h11M4 16h6M17 13v8m-4-4h8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
// The same share glyph as Copy · Share under a chat reply.
const ShareGlyph = () => <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
const BackGlyph = () => <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 6-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
const CloseGlyph = ({ size = 22 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" /></svg>
/** The X: end this song and session (YouTube Music style). Minimising keeps it; this does not. */
export function endListening() {
  engineIfStarted()?.stop()
  rememberView('home')
}
const ChevronDown = () => <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>
const ChevronRight = () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" /></svg>
const ShuffleGlyph = () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h3.5c2 0 3.2 1 4.3 2.7l2.4 4.6c1 1.7 2.3 2.7 4.3 2.7H20M4 17h3.5c1.3 0 2.3-.4 3.1-1.2M14.4 8.2c.8-.8 1.8-1.2 3.1-1.2H20m-2.5-2.5L20 7l-2.5 2.5m0 5L20 17l-2.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
const RefreshGlyph = () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
const ListGlyph = () => <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h11M4 12h11M4 17h7m6-1.5V5l4-1" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /><circle cx="15.5" cy="16.5" r="2" fill="none" stroke="currentColor" strokeWidth="1.8" /></svg>
/** Station tiles cycle through the skin's own colour roles, so every skin tints them its way. */
const STATION_TINTS = ['var(--wiz)', 'var(--wz-success, var(--ok))', 'var(--wz-warning, var(--wiz-deep))', 'var(--wz-danger, var(--wiz))', 'var(--wz-accent, var(--wiz-deep))']

function Art({ track, size }: { track?: MusicTrack; size: 'row' | 'card' | 'hero' | 'mini' }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [track?.id])
  return <span className={`music-art music-art-${size}`}>{track && !failed ? <img src={track.art} alt="" loading="lazy" onError={() => setFailed(true)} /> : <span className="music-art-fallback">♪</span>}</span>
}

function TrackRow({ track, active, played, onPlay, onPlayNext, onAdd, onMore }: { track: MusicTrack; active?: boolean; played?: boolean; onPlay: () => void; onPlayNext?: () => void; onAdd?: () => void; onMore?: () => void }) {
  return <div className={`music-row${active ? ' active' : ''}${played ? ' played' : ''}`} aria-current={active ? 'true' : undefined}>
    <button type="button" className="music-row-main" onClick={onPlay}>
      <Art track={track} size="row" />
      <span className="music-row-text"><strong>{track.title}</strong><small>{track.artist}{track.source === 'library' ? <em className="music-source-badge">Library</em> : null}</small></span>
      {track.durationMs > 0 && <span className="music-row-time">{time(track.durationMs)}</span>}
    </button>
    {onAdd && <button type="button" className="music-icon-button" aria-label={`Add ${track.title} to a playlist`} title="Add to playlist" onClick={onAdd}><AddGlyph /></button>}
    {onPlayNext && <button type="button" className="music-icon-button" aria-label={`Play ${track.title} next`} onClick={onPlayNext}><PlayNextGlyph /></button>}
    {onMore && <button type="button" className="music-icon-button" aria-label={`Genres of ${track.title}`} title="Genres" onClick={onMore}><MoreGlyph /></button>}
  </div>
}

// A tapped song opens Now Playing at once with a loading wheel while its station is fetched and the
// audio starts; the sheet swaps to the real player the moment the engine has it.
let pendingStart: MusicTrack | null = null
let pendingFailed = false
const pendingListeners = new Set<() => void>()
function setPendingStart(track: MusicTrack | null) { pendingStart = track; pendingListeners.forEach((listener) => listener()) }
export function usePendingStart(): MusicTrack | null {
  return useSyncExternalStore((listener) => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener) } }, () => pendingStart, () => null)
}
/** A saved long mix (no known length yet, or 20 minutes and more) downloads whole before it plays. */
export const longStart = (track: MusicTrack) => track.id.startsWith('yt:') && (!track.durationMs || track.durationMs >= 20 * 60_000)

const LoadingWheel = ({ label }: { label: string }) => <span className="music-wheel" role="progressbar" aria-label={label} />

/** `lead` is the one Identify entry, first on the home page (kept out of this module so Identify stays its own). */
// ---- Navidrome library + phone music apps (wizard-music#92) ---------------------------------------------------
type PhoneAppsInfo = { on: boolean; bundled: boolean; server: string }
/** Under Sources: the address a Subsonic phone app needs. Tailscale signs it in. */
export function PhoneApps() {
  const [info, setInfo] = useState<PhoneAppsInfo | null>(null)
  useEffect(() => {
    let live = true
    fetch(BASE + 'api/view/navidrome', { credentials: 'include', headers: { Accept: 'application/json' } })
      .then((response) => response.ok ? response.json() as Promise<PhoneAppsInfo> : null)
      .then((value) => { if (live) setInfo(value) }, () => { if (live) setInfo(null) })
    return () => { live = false }
  }, [])
  if (!info?.on) return null
  return <section className="music-phone-apps" aria-label="Phone music apps">
    <strong>Phone music apps</strong>
    {info.server
      ? <>
        <p>Any Subsonic app (Symfonium, Substreamer, play:Sub, Amperfy) can play your library and playlists while your phone is on your tailnet.</p>
        <dl>
          <dt>Server</dt><dd><code>{info.server}</code></dd>
          <dt>User and password</dt><dd>Anything: your tailnet signs you in.</dd>
        </dl>
      </>
      : <p>Navidrome isn’t part of this Music install yet. Update Music, then come back here.</p>}
  </section>
}

// ---- More like this stations (wizard-music#90) -----------------------------------------------------------------
type StationHead = Pick<MusicStation, 'picks' | 'profile'>
const stationHeads = new Map<string, StationHead>()
const headListeners = new Set<() => void>()
const headAsked = new Set<string>()
/** The line under a station's title: its sound profile, "Picking songs like this…", or "Radio (no AI picks)". */
export function stationLine(head: StationHead | null | undefined): string {
  if (!head?.picks) return ''
  if (head.picks === 'pending') return 'Picking songs like this…'
  if (head.picks === 'radio') return 'Radio (no AI picks)'
  return head.profile || ''
}
/** The station's header, kept up to date: a station still picking is asked once (the hub answers when the picks land). */
export function useStationHead(station: MusicStation | null): StationHead | null {
  const id = station?.picks ? station.id : ''
  const head = useSyncExternalStore((listener) => { headListeners.add(listener); return () => { headListeners.delete(listener) } }, () => (id ? stationHeads.get(id) : undefined), () => undefined)
  useEffect(() => {
    if (!id || !station?.picks) return
    if (!stationHeads.has(id)) { stationHeads.set(id, { picks: station.picks, profile: station.profile || '' }); headListeners.forEach((l) => l()) }
    if (stationHeads.get(id)?.picks !== 'pending' || headAsked.has(id)) return
    headAsked.add(id)
    const ask = (tries: number): void => {
      musicApi.stationView(id, true).then(({ station: next }) => {
        stationHeads.set(id, { picks: next.picks, profile: next.profile || '' })
        headListeners.forEach((l) => l())
        if (next.picks === 'pending' && tries > 0) ask(tries - 1)
      }).catch(() => { headAsked.delete(id) })
    }
    ask(3)
  }, [id, station?.picks, station?.profile])
  return id ? head ?? { picks: station!.picks, profile: station!.profile || '' } : null
}
/** ?station=<id>: play a station the agent started (station_curate), the seed first, the picks after it. */
async function openStationRoute(onOpenNowPlaying: () => void): Promise<void> {
  const id = new URL(location.href).searchParams.get('station') || ''
  if (!/^[a-f0-9]{16}$/.test(id)) return
  const view = await musicApi.stationView(id).catch(() => null)
  if (!view?.seed) return
  await startEngine().load([view.seed], 0, view.station)
  noteEngineStarted()
  onOpenNowPlaying()
}

export function MusicApp({ onOpenNowPlaying, notify, lead }: { onOpenNowPlaying: () => void; notify: (message: string) => void; lead?: ReactNode }) {
  const snapshot = useMusicSnapshot()
  useFeedbackReporter(snapshot)
  const [home, setHome] = useState<MusicHome | null>(null)
  const [savingConsent, setSavingConsent] = useState(false)
  const [homeError, setHomeError] = useState('')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<MusicTrack[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [starting, setStarting] = useState('')
  const searchSeq = useRef(0)
  const searchTimer = useRef(0)
  const searchAbort = useRef<AbortController | null>(null)
  const current = snapshot.queue[snapshot.index]
  // Back (phone Back, Android Back, Escape) on search results returns to Music's home, like the search box's ×.
  // Results own one history entry (like Now Playing). They are part of Music's one Back order (src/music/back.ts,
  // issue 47): main.tsx answers the shell, so an open Now Playing still closes first and Music is never "at root"
  // while results show.
  const resultsRef = useRef<MusicTrack[] | null>(null)
  resultsRef.current = results
  const clearSearch = useCallback(() => { ++searchSeq.current; window.clearTimeout(searchTimer.current); searchAbort.current?.abort(); setQuery(''); setResults(null); setSearching(false) }, [])
  const showingResults = results !== null
  useEffect(() => {
    const at = history.state?.wizardMusic
    if (showingResults && at !== 'search' && at !== 'now') history.pushState({ wizardMusic: 'search' }, '')
    // results gone by ×, Back, an emptied box or Online sources off: step back over the results' own entry, only
    // when the entry behind is Music's (else the shell's guard would pop and Music would close)
    if (!showingResults) leaveEntry('search')
  }, [showingResults])
  useEffect(() => {
    const onPop = () => {
      const at = history.state?.wizardMusic
      if (at !== 'search' && at !== 'now' && resultsRef.current !== null) { ++searchSeq.current; setQuery(''); setResults(null); setSearching(false) }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  useLayoutEffect(() => searchBack.attach({
    open: () => resultsRef.current !== null,
    // Leave the results' history entry now, inside the Back press (as Now Playing does), not in a later effect.
    clear: () => { resultsRef.current = null; clearSearch(); leaveEntry('search') },
  }), [clearSearch])

  // Liked > View all (issue 63): the full Liked list replaces the home sections until Back (its own history entry,
  // like search results; part of the one Back order in back.ts, after search results).
  const [likedAll, setLikedAll] = useState<{ tracks: MusicTrack[] | null; error: string } | null>(null)
  const likedOpenRef = useRef(false)
  likedOpenRef.current = likedAll !== null
  const likedSeq = useRef(0)
  const loadLikedAll = useCallback(() => {
    const seq = ++likedSeq.current
    setLikedAll({ tracks: null, error: '' })
    musicApi.liked().then(({ tracks }) => { if (seq === likedSeq.current) setLikedAll({ tracks, error: '' }) })
      .catch((error: Error) => { if (seq === likedSeq.current) setLikedAll({ tracks: null, error: error.message }) })
  }, [])
  const openLikedAll = useCallback(() => {
    if (history.state?.wizardMusic !== 'liked') history.pushState({ wizardMusic: 'liked' }, '')
    loadLikedAll()
    const main = document.querySelector('.music-shell-main'); if (main) main.scrollTop = 0 // open at the top of the list
  }, [loadLikedAll])
  const closeLikedAll = useCallback(() => { ++likedSeq.current; likedOpenRef.current = false; setLikedAll(null); leaveEntry('liked') }, [])
  useEffect(() => {
    const onPop = () => {
      const at = history.state?.wizardMusic
      if (at !== 'liked' && at !== 'genre' && at !== 'search' && at !== 'now' && likedOpenRef.current) { ++likedSeq.current; likedOpenRef.current = false; setLikedAll(null) }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  useLayoutEffect(() => likedBack.attach({ open: () => likedOpenRef.current, clear: closeLikedAll }), [closeLikedAll])

  // Your genres (wizard-music#154, switch liked-genres): one genre's liked songs replace the page until Back, which
  // returns to the chip row it came from (Liked > View all, or Liked on Home). Its own history entry, like View all.
  const genresOn = useSwitchOn('liked-genres')
  const [genreOpen, setGenreOpen] = useState<GenreOpen | null>(null)
  const genreOpenRef = useRef(false)
  genreOpenRef.current = genresOn && genreOpen !== null
  const openGenre = useCallback((open: GenreOpen) => {
    if (history.state?.wizardMusic !== 'genre') history.pushState({ wizardMusic: 'genre' }, '')
    setGenreOpen(open)
    const main = document.querySelector('.music-shell-main'); if (main) main.scrollTop = 0
  }, [])
  const closeGenre = useCallback(() => { genreOpenRef.current = false; setGenreOpen(null); leaveEntry('genre') }, [])
  useEffect(() => {
    const onPop = () => {
      const at = history.state?.wizardMusic
      if (at !== 'genre' && at !== 'search' && at !== 'now' && genreOpenRef.current) { genreOpenRef.current = false; setGenreOpen(null) }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  useLayoutEffect(() => genreBack.attach({ open: () => genreOpenRef.current, clear: closeGenre }), [closeGenre])
  // ?liked-genre=<genre>[&sub=<style>]: the agent's open link (MCP liked_by_genre) shows that genre with Play all.
  const genreRouted = useRef(false)
  useEffect(() => {
    if (!genresOn || genreRouted.current) return
    genreRouted.current = true
    const params = new URL(location.href).searchParams, genre = (params.get('liked-genre') || '').slice(0, 80)
    if (genre) openGenre({ genre, sub: (params.get('sub') || '').slice(0, 80) })
  }, [genresOn, openGenre])

  const loadHome = useCallback(() => {
    setHomeError('')
    musicApi.home().then(setHome).catch((error: Error) => setHomeError(error.message))
  }, [])
  useEffect(() => { loadHome() }, [loadHome])

  const runSearch = useCallback(async (text: string, quiet = false): Promise<number> => {
    window.clearTimeout(searchTimer.current)
    searchAbort.current?.abort()
    const controller = new AbortController()
    searchAbort.current = controller
    const q = text.trim()
    const seq = ++searchSeq.current
    if (!q) { setSearching(false); setResults(null); return 0 }
    setSearching(true)
    if (quiet) setResults((was) => was ?? [])
    try {
      const payload = await musicApi.search(q, controller.signal)
      if (seq === searchSeq.current) setResults(payload.tracks)
      return payload.tracks.length
    } catch (error) {
      if (seq !== searchSeq.current) return 0
      if (quiet) throw error
      notify((error as Error).message)
      return 0
    } finally { if (seq === searchSeq.current) setSearching(false) }
  }, [notify])
  const changeQuery = (text: string) => {
    // Paint in the input event, before the debounce or any network. Invalidate old replies now, not 250 ms later.
    ++searchSeq.current
    window.clearTimeout(searchTimer.current)
    searchAbort.current?.abort()
    setQuery(text); setSearching(!!text.trim()); setResults(text.trim() ? [] : null)
    if (text.trim()) searchTimer.current = window.setTimeout(() => { void runSearch(text) }, 250)
  }
  useEffect(() => () => { ++searchSeq.current; window.clearTimeout(searchTimer.current); searchAbort.current?.abort() }, [])
  // Voice: "search for X" fills the box and lists the results, top of the page.
  useEffect(() => {
    searchHandler = (q) => { setQuery(q); window.scrollTo?.(0, 0); return runSearch(q, true) }
    return () => { searchHandler = null }
  }, [runSearch])

  const startSeq = useRef(0)
  const startStation = useCallback(async (seed: { trackId?: string; query?: string; label?: string }, key: string, tapped?: MusicTrack) => {
    const seq = ++startSeq.current
    setStarting(key)
    if (tapped) { pendingFailed = false; setPendingStart(tapped); onOpenNowPlaying() }
    try {
      const { station, tracks } = await musicApi.station(seed)
      if (seq !== startSeq.current) return // a newer tap won
      await startEngine().load(tracks, 0, station)
      noteEngineStarted()
      if (!tapped) onOpenNowPlaying()
    } catch (error) {
      if (seq === startSeq.current) { pendingFailed = Boolean(tapped); notify((error as Error).message || 'Could not start that station.') }
    } finally {
      if (seq === startSeq.current) { setStarting(''); if (tapped) setPendingStart(null) }
    }
  }, [notify, onOpenNowPlaying])

  const playNext = useCallback((track: MusicTrack) => {
    const engine = engineIfStarted()
    if (!engine || !snapshot.queue.length) { void startStation({ trackId: track.id }, track.id, track); return }
    engine.enqueueNext(track)
    notify(`${track.title} plays next`)
  }, [notify, snapshot.queue.length, startStation])

  const playRow = (track: MusicTrack) => void startStation({ trackId: track.id }, track.id, track)
  useEffect(() => { void openStationRoute(onOpenNowPlaying) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Issue 68: an older hub (before the consent switch) sends no settings and cannot change it from here; its own
  // online source row says whether it runs online. Then Music hides the switch instead of showing a wrong, broken one,
  // and the account library too: such a hub predates it (no /api/account-library), so it could only show an error.
  const fixedHub = Boolean(home && !home.settings)
  const online = fixedHub ? Boolean(home?.sources?.some((s) => s.id === 'youtube' && s.status === 'enabled')) : Boolean(home?.settings?.online)
  const nothingYet = Boolean(home && home.library.length === 0 && home.liked.length === 0)
  // The switch is the first step while Music is offline (or empty); once it is on it moves to the quiet footer.
  const consentFirst = Boolean(home && (!online || nothingYet))
  const consent = home && !fixedHub && <section className={`music-card music-consent${consentFirst ? ' first' : ''}`} aria-label="Online sources">
    <label><span>Online sources</span><input type="checkbox" role="switch" aria-label="Online sources" checked={online} disabled={savingConsent} onChange={async (event) => {
      const enabled = event.target.checked
      setSavingConsent(true)
      try {
        await musicApi.settings(enabled)
        if (!enabled) { ++searchSeq.current; setResults(null); setQuery(''); endListening() }
        setHome(await musicApi.home())
      } catch (error) { notify((error as Error).message) }
      finally { setSavingConsent(false) }
    }} /></label>
    <p>When on, Music uses your music connector apps (like YouTube Music) and looks up song details with Deezer, Apple and MusicBrainz.</p>
  </section>

  return <section className="music-workspace" aria-label="Wizard Music">
    <div className="music-searchbar"><form className="music-search" role="search" onSubmit={(event) => { event.preventDefault(); void runSearch(query) }}>
      {searching ? <LoadingWheel label="Searching music" /> : <SearchGlyph />}
      <input type="search" value={query} placeholder="Song, artist, or vibe" aria-label="Search music" enterKeyHint="search" data-wz-key="/" data-wz-key-label="Search" onClick={(event) => event.currentTarget.focus()} onChange={(event) => changeQuery(event.target.value)} />
      {query && <button type="button" className="music-clear" aria-label="Clear search" onClick={clearSearch}>×</button>}
    </form></div>

    {consentFirst && consent}

    {starting && <p className="music-status" role="status">Starting your station…</p>}

    {results !== null ? <section className="music-section music-results" aria-label="Search results">
      <div className="music-section-head"><h3>{searching ? 'Searching…' : `Results for “${query.trim()}”`}</h3>{query.trim() && <button type="button" className="music-pill" onClick={() => void startStation({ query: query.trim(), label: query.trim() }, 'vibe:query')}><PlayGlyph size={16} />Station from this</button>}</div>
      {!searching && !results.length && <p className="music-empty">Nothing matched. Try an artist, a song, or a mood.</p>}
      <div className="music-list">{results.map((track) => <TrackRow key={track.id} track={track} active={track.id === current?.id} onPlay={() => playRow(track)} onPlayNext={() => playNext(track)} onAdd={() => songPlaylistControl.startAdding(track)} />)}</div>
    </section> : genresOn && genreOpen ? <GenreView open={genreOpen} notify={notify}
      back={<button type="button" className="music-round" aria-label="Back" onClick={() => { genreBack.back() }}><BackGlyph /></button>}
      onSub={(sub) => setGenreOpen((open) => open && { ...open, sub })}
      onPlay={async (tracks) => { await startEngine().load(tracks, 0, null); noteEngineStarted(); onOpenNowPlaying() }}
      onAdd={(track) => songPlaylistControl.startAdding(track)}
      renderRow={(track, onMore) => <TrackRow track={track} active={track.id === current?.id} onPlay={() => playRow(track)} onPlayNext={() => playNext(track)} onMore={onMore} />} />
    : likedAll !== null ? <section className="music-section music-liked-all" aria-label="All liked songs">
      <div className="music-section-head"><div className="music-liked-title"><button type="button" className="music-round" aria-label="Back to Music home" onClick={() => { likedBack.back() }}><BackGlyph /></button><h3>Liked</h3>{likedAll.tracks && <small>{likedAll.tracks.length} song{likedAll.tracks.length === 1 ? '' : 's'}</small>}</div>
        {likedAll.tracks && likedAll.tracks.length > 0 && <button type="button" className="music-pill music-pill-solid" onClick={async () => { await startEngine().load(likedAll.tracks!, 0, null); noteEngineStarted(); onOpenNowPlaying() }}><PlayGlyph size={16} />Play all</button>}</div>
      {genresOn && <GenreChips onOpen={openGenre} />}
      {likedAll.error ? <div className="music-card music-error"><p>{likedAll.error}</p><button type="button" className="music-pill" onClick={loadLikedAll}>Try again</button></div>
        : !likedAll.tracks ? <p className="music-status" role="status">Loading your liked songs…</p>
        : !likedAll.tracks.length ? <p className="music-empty">No liked songs yet. Tap the thumbs up on a song you love.</p>
        : <div className="music-list">{likedAll.tracks.map((track) => <TrackRow key={track.id} track={track} active={track.id === current?.id} onPlay={() => playRow(track)} onPlayNext={() => playNext(track)} onAdd={() => songPlaylistControl.startAdding(track)} />)}</div>}
    </section> : <>
      {lead}
      {homeError && <div className="music-card music-error"><p>{homeError}</p><button type="button" className="music-pill" onClick={loadHome}>Try again</button></div>}

      {home && home.recent.length > 0 && <section className="music-section" aria-label="Recently played">
        <div className="music-section-head"><h3>Recently played</h3></div>
        <div className="music-shelf">
          {home.recent.map((track) => <button type="button" key={track.id} className={`music-tile${track.id === current?.id ? ' active' : ''}`} onClick={() => playRow(track)}>
            <span className="music-tile-art"><Art track={track} size="card" /><span className="music-tile-play" aria-hidden="true"><PlayGlyph size={18} /></span></span>
            <strong>{track.title}</strong><small>{track.artist}</small>
          </button>)}
        </div>
      </section>}

      {home && home.vibes.length > 0 && <section className="music-section" aria-label="Start a station">
        <div className="music-section-head"><h3>Start a station</h3></div>
        <div className="music-stations">
          {home.vibes.map((vibe, index) => <button key={vibe.id} type="button" className="music-station" style={{ '--tint': STATION_TINTS[index % STATION_TINTS.length] } as CSSProperties} disabled={Boolean(starting)} aria-busy={starting === `vibe:${vibe.id}`} onClick={() => void startStation({ query: vibe.label, label: vibe.label }, `vibe:${vibe.id}`)}>
            <span className="music-station-name">{vibe.label}</span>
            <span className="music-station-play" aria-hidden="true">{starting === `vibe:${vibe.id}` ? <LoadingWheel label="Starting" /> : <PlayGlyph size={16} />}</span>
          </button>)}
        </div>
      </section>}

      <SongPlaylists notify={notify} onPlay={async (tracks, index) => { await playAccountTracks(tracks, index); onOpenNowPlaying() }} />

      <Playlists onPlay={async (tracks) => { await musicControl.play(tracks, null); onOpenNowPlaying() }} />

      {home && home.liked.length > 0 && <section className="music-section" aria-label="Liked songs">
        <div className="music-section-head"><h3>Liked</h3>{(() => {
          const playAll = <button type="button" className="music-pill music-pill-solid" onClick={async () => { const station: MusicStation | null = null; await startEngine().load(home.liked, 0, station); noteEngineStarted(); onOpenNowPlaying() }}><PlayGlyph size={16} />Play all</button>
          return <div className="music-section-actions">{playAll}<button type="button" className="music-pill music-pill-solid" onClick={openLikedAll}>View all</button></div>
        })()}</div>
        {genresOn && <GenreChips onOpen={openGenre} />}
        <div className="music-list">{home.liked.slice(0, 8).map((track) => <TrackRow key={track.id} track={track} active={track.id === current?.id} onPlay={() => playRow(track)} onPlayNext={() => playNext(track)} />)}</div>
      </section>}

      {online && !fixedHub && <AccountLibrarySection onOpenNowPlaying={onOpenNowPlaying} notify={notify} />}

      {home && home.library.length > 0 && <section className="music-section" aria-label="Your library">
        <div className="music-section-head"><h3>On your Wizard</h3><button type="button" className="music-pill music-pill-solid" onClick={async () => { await startEngine().load([...home.library].sort(() => Math.random() - 0.5), 0, null); noteEngineStarted(); onOpenNowPlaying() }}><ShuffleGlyph />Shuffle</button></div>
        <div className="music-list">{home.library.slice(0, 12).map((track) => <TrackRow key={track.id} track={track} active={track.id === current?.id} onPlay={() => playRow(track)} onPlayNext={() => playNext(track)} />)}</div>
      </section>}

      {nothingYet && <p className="music-empty">Your music starts here. {fixedHub ? (online ? 'Search for a song and tap it to play.' : '') : 'Turn on Online sources above, search for a song and tap it to play.'} Or ask your Wizard to add your own MP3, M4A, FLAC, OGG or WAV files to Music’s library folder; they appear automatically. No music or account is bundled.</p>}
      {!home && !homeError && <p className="music-status">Loading your music…</p>}

      {/* Where the music comes from and what you turned down: there when you look, never ahead of the music. */}
      {home && <details className="music-about"><summary><span>Sources{home.taste?.avoid.length ? ' & taste' : ''}</span><small>{home.sources.filter((source) => source.ok).length} of {home.sources.length} connected</small></summary><footer className="music-foot">
        <div className="music-sources" aria-label="Music sources">
          {home.sources.map((source) => {
            const body = <><span className={`music-source-dot${source.ok ? ' ok' : ''}`} aria-hidden="true" /><span className="music-row-text"><strong>{source.name}</strong><small>{source.detail}</small></span>{source.open && <ChevronRight />}</>
            return source.open
              ? <a key={source.id} href={source.open} className={`music-source${source.ok ? ' ok' : ''}`}>{body}</a>
              : <span key={source.id} className={`music-source${source.ok ? ' ok' : ''}`}>{body}</span>
          })}
        </div>
        <PhoneApps />
        {!consentFirst && consent}
        {Boolean(home.taste?.avoid.length) && <p className="music-taste" aria-label="Music you turned down">Playing less: {home.taste!.avoid.join(' · ')}</p>}
      </footer></details>}
    </>}
  </section>
}

export function MiniPlayer({ onOpen, notify }: { onOpen: () => void; notify: (message: string) => void }) {
  const snapshot = useMusicSnapshot()
  const track = snapshot.queue[snapshot.index]
  if (!track) return null
  const progress = snapshot.durationMs ? Math.min(1, snapshot.positionMs / snapshot.durationMs) : 0
  const reconnecting = Boolean(snapshot.reconnecting)
  return <div className={`music-mini${snapshot.stale ? ' music-stale' : ''}${reconnecting ? ' music-reconnecting' : ''}`} role="region" aria-label="Now playing">
    <button type="button" className="music-mini-open" onClick={onOpen} aria-label={`Open player: ${track.title} by ${track.artist}`}>
      <SwipeDeck className="music-mini-deck" gap={24} {...neighbours(snapshot)} onCommit={(direction, to) => swipeTo(direction, to, track, snapshot)}
        render={(item) => <><Art track={item} size="mini" /><span className="music-row-text"><strong>{item.title}</strong><small>{item.artist}</small></span></>} />
    </button>
    <button type="button" className="music-mini-down" aria-label="Thumbs down: stop this song" onClick={() => thumbsDown(track, notify)}><ThumbDownGlyph size={22} /></button>
    {reconnecting
      ? <button type="button" className="music-mini-toggle" aria-label={snapshot.error ? 'Try again' : 'Reconnecting'} disabled={!snapshot.error} onClick={() => engineIfStarted()?.reconnect?.()}>{snapshot.error ? <PlayGlyph /> : <LoadingWheel label="Reconnecting" />}</button>
      : <button type="button" className="music-mini-toggle" data-wz-key="p" data-wz-key-label="Play / pause" aria-label={(snapshot.wantPlaying ?? snapshot.playing) ? 'Pause' : 'Play'} onClick={() => engineIfStarted()?.toggle()}>{(snapshot.wantPlaying ?? snapshot.playing) ? <PauseGlyph /> : <PlayGlyph />}</button>}
    <button type="button" className="music-mini-next" data-wz-key="k" data-wz-key-label="Next" aria-label="Next song" onClick={() => changeTrack('next', track, snapshot)}><NextGlyph /></button>
    <button type="button" className="music-mini-close" aria-label="Close: stop this song and end the session" onClick={endListening}><CloseGlyph size={20} /></button>
    <span className="music-mini-progress" style={{ transform: `scaleX(${progress})` }} />
  </div>
}

/** Next / previous buttons: next also tells the hub the song was skipped. */
function changeTrack(direction: SwipeDirection, track: MusicTrack, snapshot: MusicSnapshot) {
  const engine = engineIfStarted()
  if (!engine) return
  if (direction === 'previous') { engine.previous(); return }
  if (snapshot.engine !== 'native') void sendFeedback(track.id, 'skipped').catch(() => undefined)
  engine.next()
}

/** A swipe lands on exactly the song it slid in (previous never just restarts the current one). */
function swipeTo(direction: SwipeDirection, to: number, track: MusicTrack, snapshot: MusicSnapshot) {
  const engine = engineIfStarted()
  if (!engine) return
  if (direction === 'previous') { engine.jump(to); return }
  if (snapshot.engine !== 'native') void sendFeedback(track.id, 'skipped').catch(() => undefined)
  engine.next()
}

function neighbours(snapshot: MusicSnapshot) {
  const at = snapshot.index, q = snapshot.queue
  return {
    prev: at > 0 && q[at - 1] ? { track: q[at - 1], at: at - 1 } : undefined,
    current: { track: q[at], at },
    next: q[at + 1] ? { track: q[at + 1], at: at + 1 } : undefined,
  }
}

/**
 * Pull the player down to minimise it (YouTube Music style): drag down from anywhere while the page is
 * scrolled to the top; past ~110px or a quick flick it slides away, otherwise it springs back.
 * Touch events (not pointer) so we can stop the page from scrolling while you pull.
 */
function useSwipeDownToClose(ref: { current: HTMLDivElement | null }, onClose: () => void) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let start: { x: number; y: number; t: number; mode: 'pending' | 'down' | 'off' } | null = null
    let dy = 0
    const body = () => el.querySelector<HTMLElement>('.music-now-body')
    const place = (y: number, animate: boolean) => {
      el.style.transition = animate ? 'transform 220ms cubic-bezier(.2,.7,.3,1)' : 'none'
      el.style.transform = y ? `translate3d(0,${Math.round(y)}px,0)` : ''
    }
    const down = (event: TouchEvent) => {
      if (event.touches.length !== 1 || (event.target as HTMLElement).closest('input,textarea,[data-no-swipe]')) { start = null; return }
      const touch = event.touches[0]
      start = { x: touch.clientX, y: touch.clientY, t: event.timeStamp, mode: 'pending' }
      dy = 0
    }
    const move = (event: TouchEvent) => {
      if (!start || start.mode === 'off') return
      const touch = event.touches[0]
      const x = touch.clientX - start.x, y = touch.clientY - start.y
      if (start.mode === 'pending') {
        if (Math.abs(x) < 10 && Math.abs(y) < 10) return
        const atTop = (body()?.scrollTop ?? 0) <= 0
        start.mode = y > 0 && y > Math.abs(x) * 1.2 && atTop && event.cancelable ? 'down' : 'off'
        if (start.mode === 'off') return
      }
      event.preventDefault()
      dy = Math.max(0, y)
      place(dy, false)
    }
    const up = (event: TouchEvent) => {
      if (!start) return
      const s = start
      start = null
      if (s.mode !== 'down') return
      const speed = dy / Math.max(1, event.timeStamp - s.t)
      if (dy > 110 || (dy > 40 && speed > 0.5)) {
        navigator.vibrate?.(8)
        place(el.clientHeight || window.innerHeight, true)
        window.setTimeout(() => close.current(), 200)
      } else place(0, true)
    }
    // Android may cancel a long drag (the system or WebView claims it). Past the threshold it still closes.
    const cancel = () => {
      const s = start; start = null
      if (s?.mode !== 'down') return
      if (dy > 110) { place(el.clientHeight || window.innerHeight, true); window.setTimeout(() => close.current(), 200) } else place(0, true)
    }
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', up)
    el.addEventListener('touchcancel', cancel)
    return () => { el.removeEventListener('touchstart', down); el.removeEventListener('touchmove', move); el.removeEventListener('touchend', up); el.removeEventListener('touchcancel', cancel) }
  }, [ref])
}

export type AccountLibrary = { state: string; connect: string; error?: string; limit: number; playlists?: { id: string; title: string; count?: number | string }[]; tracks?: MusicTrack[] }

export async function readAccountLibrary(kind: 'status' | 'playlists' | 'likes' | 'playlist', id = ''): Promise<AccountLibrary> {
  const response = await fetch(`${BASE}api/account-library/${kind}?${new URLSearchParams({ id, limit: '100' })}`, { credentials: 'include', headers: { Accept: 'application/json' } })
  const result = await response.json() as AccountLibrary
  if (!response.ok) throw new Error(result.error || 'Account library unavailable. Open YouTube Music to check your connection.')
  return result
}

export async function playAccountTracks(tracks: MusicTrack[], index = 0) {
  if (!tracks[index]) throw new Error('No playable songs in this selection.')
  await startEngine().load(tracks, index, null)
  noteEngineStarted()
}

export function AccountLibrarySection({ onOpenNowPlaying, notify }: { onOpenNowPlaying: () => void; notify: (message: string) => void }) {
  const [data, setData] = useState<AccountLibrary | null>(null)
  const [selection, setSelection] = useState<{ kind: 'status' | 'playlists' | 'likes' | 'playlist'; id?: string; title: string }>({ kind: 'status', title: 'Your YouTube Music' })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(0)
  const load = useCallback(async (next: typeof selection) => {
    const seq = ++request.current
    setSelection(next); setData(null); setLoading(true); setError('')
    try { const result = await readAccountLibrary(next.kind, next.id); if (seq === request.current) setData(result) }
    catch (e) { if (seq === request.current) setError((e as Error).message) }
    finally { if (seq === request.current) setLoading(false) }
  }, [])
  useEffect(() => { void load({ kind: 'status', title: 'Your YouTube Music' }); return () => { ++request.current } }, [load])
  const play = async (index = 0) => {
    try { await playAccountTracks(data?.tracks ?? [], index); onOpenNowPlaying() }
    catch (e) { notify((e as Error).message || 'Could not start playback.') }
  }
  const signedIn = data?.state === 'connected'
  return <section className="music-section music-account" aria-label="Your YouTube Music" aria-busy={loading}>
    <div className="music-section-head"><h3>{selection.title}</h3><button type="button" className="music-round" disabled={loading} title="Refresh" onClick={() => void load(selection)}><RefreshGlyph /><span className="music-sr">Refresh</span></button></div>
    {signedIn && <div className="music-chips" role="group" aria-label="Your YouTube library">
      {selection.kind === 'playlist' && <button type="button" className="music-chip" onClick={() => void load({ kind: 'playlists', title: 'YouTube playlists' })}>Back to playlists</button>}
      <button type="button" className={`music-chip${selection.kind === 'playlists' ? ' on' : ''}`} aria-pressed={selection.kind === 'playlists'} onClick={() => void load({ kind: 'playlists', title: 'YouTube playlists' })}>Playlists</button>
      <button type="button" className={`music-chip${selection.kind === 'likes' ? ' on' : ''}`} aria-pressed={selection.kind === 'likes'} onClick={() => void load({ kind: 'likes', title: 'YouTube liked songs' })}>Liked songs</button>
    </div>}
    {loading && <p className="music-status" role="status">Loading your YouTube library…</p>}
    {!signedIn && !loading && <div className="music-card music-connect">
      {(error || data?.error) && <p className="music-error" role="alert">{error || data?.error}</p>}
      <a href="/wizard-youtube-music/" className="music-pill music-pill-solid">{data?.state === 'signed_out' ? 'Connect YouTube Music' : 'Open YouTube Music connection'}</a>
    </div>}
    {signedIn && (error || data?.error) && <p className="music-error" role="alert">{error || data?.error}</p>}
    {data?.playlists && data.playlists.length > 0 && <div className="music-list">{data.playlists.map(p => <div className="music-row" key={p.id}><button type="button" className="music-row-main" onClick={() => void load({ kind: 'playlist', id: p.id, title: p.title })}><span className="music-art music-art-row music-art-list" aria-hidden="true"><ListGlyph /></span><span className="music-row-text"><strong>{p.title}</strong>{p.count != null && <small>{p.count} songs</small>}</span></button></div>)}</div>}
    {data?.tracks && data.tracks.length > 0 && <div className="music-section-actions"><button type="button" className="music-pill music-pill-solid" onClick={() => void play()}><PlayGlyph size={16} />Play all</button></div>}
    {data?.tracks && data.tracks.length > 0 && <div className="music-list">{data.tracks.map((track, index) => <TrackRow key={`${track.id}-${index}`} track={track} onPlay={() => void play(index)} />)}</div>}
    {(data?.tracks?.length === 0 || data?.playlists?.length === 0) && <p className="music-empty">No items returned by your account.</p>}
    {signedIn && <p className="music-note">Thumbs up and down stay on this Wizard; they don’t change your YouTube likes.{(data?.tracks || data?.playlists) ? ` Showing up to ${data!.limit} items; more can’t be browsed yet, and signing in doesn’t guarantee playback.` : ''}</p>}
    {signedIn && <a href="/wizard-youtube-music/" className="music-link">Open YouTube Music connection <ChevronRight /></a>}
  </section>
}

const SHOW_PLAYED_KEY = 'wizard-music.show-played'

export function NowPlaying({ onClose, notify }: { onClose: () => void; notify: (message: string) => void }) {
  const snapshot = useMusicSnapshot()
  useFeedbackReporter(snapshot)
  const engine = engineIfStarted()
  const track = snapshot.queue[snapshot.index]
  const pending = usePendingStart()
  const [likes, setLikes] = useState<Record<string, boolean>>({})
  const [scrub, setScrub] = useState<number | null>(null)
  const upNext = useMemo(() => snapshot.queue.slice(snapshot.index + 1, snapshot.index + 40).map((item, offset) => ({ item, position: snapshot.index + 1 + offset })), [snapshot.queue, snapshot.index])
  const played = useMemo(() => playedTracks(snapshot), [snapshot.queue, snapshot.index]) // eslint-disable-line react-hooks/exhaustive-deps
  const [showPlayed, setShowPlayedState] = useState(() => { try { return localStorage.getItem(SHOW_PLAYED_KEY) === '1' } catch { return false } })
  const sheet = useRef<HTMLDivElement>(null)
  useSwipeDownToClose(sheet, onClose)
  const head = useStationHead(snapshot.station)
  const headLine = stationLine(head)
  const [likeThis, setLikeThis] = useState('')
  // Opened for a tap whose start then failed: close back to the library rather than leave an empty layer.
  // Only the tap → failure transition closes; restores and stale native snapshots keep their old behaviour.
  // A started song can reach the snapshot a beat after the station loads (the phone's native player answers
  // asynchronously), so the wheel stays up until the song is really there.
  const lastTapped = useRef<MusicTrack | null>(null)
  if (pending) lastTapped.current = pending
  else if (track && engine && !pendingFailed) lastTapped.current = null
  useEffect(() => {
    if (pending || !pendingFailed) return
    pendingFailed = false
    if (!lastTapped.current) return // a later open (mini player) after a failure in a closed sheet
    lastTapped.current = null
    onClose()
  }, [pending]) // eslint-disable-line react-hooks/exhaustive-deps
  const loading = pending ?? (pendingFailed ? null : lastTapped.current)
  const setShowPlayed = (open: boolean) => { setShowPlayedState(open); try { localStorage.setItem(SHOW_PLAYED_KEY, open ? '1' : '0') } catch { /* storage blocked */ } }
  const loadingView = (pending: MusicTrack) => <>
    <header className="music-now-head">
      <button type="button" className="icon-button" aria-label="Close player" onClick={onClose}><ChevronDown /></button>
      <div><small>Starting</small><strong>{sourceLabel(pending.source)}</strong></div>
      <span className="music-now-spacer" />
    </header>
    <div className="music-now-body">
      <span className="music-now-pending-art"><Art track={pending} size="hero" /><LoadingWheel label={`Loading ${pending.title}`} /></span>
      <div className="music-now-meta"><div><h2>{pending.title}</h2><p>{pending.artist}{pending.album ? ` · ${pending.album}` : ''}</p></div></div>
      <p className="music-now-loading-note" role="status">Loading…</p>
    </div>
  </>
  if (loading) return <div ref={sheet} className="music-now music-now-loading" role="dialog" aria-modal="true" aria-label="Now playing" aria-busy="true">{loadingView(loading)}</div>
  if (!track || !engine) return null
  const liked = likes[track.id] ?? Boolean(track.liked)
  const duration = snapshot.durationMs || track.durationMs
  const position = scrub ?? snapshot.positionMs

  // More like this (wizard-music#90): a new station from this song, picked by the owner's AI.
  const moreLikeThis = async () => {
    if (likeThis) return
    setLikeThis(track.id)
    try {
      const { station, tracks } = await musicApi.station({ trackId: track.id })
      await startEngine().load(tracks, 0, station)
      noteEngineStarted()
    } catch (error) { notify((error as Error).message || 'Could not start that station.') } finally { setLikeThis('') }
  }

  const like = () => {
    const next = !liked
    setLikes((value) => ({ ...value, [track.id]: next }))
    if (next) notify('Liked. More like this.')
    void sendFeedback(track.id, next ? 'like' : 'unlike').catch(() => notify('Could not save that like.'))
  }

  // Back in view but the phone player has not answered: the song may be old, so it is dimmed and never shown as playing (wizard-music#115).
  const reconnecting = Boolean(snapshot.reconnecting)
  return <div ref={sheet} className={`music-now${snapshot.stale ? ' music-stale' : ''}${reconnecting ? ' music-reconnecting' : ''}`} role="dialog" aria-modal="true" aria-label="Now playing">
    <header className="music-now-head">
      <button type="button" className="icon-button" aria-label="Close player" onClick={onClose}><ChevronDown /></button>
      <div><small>{snapshot.station ? 'Station' : 'Playing'}</small><strong>{snapshot.station?.title ?? sourceLabel(track.source)}</strong>{headLine && <span className="music-now-profile" title={headLine}>{headLine}</span>}</div>
      <button type="button" className="icon-button music-add" aria-label={`Add ${track.title} to a playlist`} title="Add to playlist" onClick={() => songPlaylistControl.startAdding(track)}><AddGlyph /></button>
      <button type="button" className="icon-button music-share" aria-label={`Share ${track.title}`} title="Share" onClick={() => void shareSong(track, notify)}><ShareGlyph /></button>
      <button type="button" className="icon-button music-end" aria-label="Close: stop this song and end the session" title="Stop and close" onClick={() => { onClose(); endListening() }}><CloseGlyph /></button>
    </header>
    <div className="music-now-body">
      <SwipeDeck className="music-now-deck" label="Swipe left for next song, right for previous" {...neighbours(snapshot)} onCommit={(direction, to) => swipeTo(direction, to, track, snapshot)}
        render={(item) => <>
          <Art track={item} size="hero" />
          <div className="music-now-meta">
            <div><h2>{item.title}</h2><p>{item.artist}{item.album ? ` · ${item.album}` : ''}</p></div>
          </div>
        </>} />
      <div className="music-seek">
        <input type="range" min={0} max={Math.max(1, duration)} step={1000} value={Math.min(position, duration || position)} aria-label="Seek" disabled={reconnecting}
          onChange={(event) => setScrub(Number(event.target.value))}
          onPointerUp={() => { if (scrub !== null) { engine.seek(scrub); setScrub(null) } }}
          onKeyUp={() => { if (scrub !== null) { engine.seek(scrub); setScrub(null) } }} />
        <div className="music-seek-times"><span>{time(position)}</span><span>{reconnecting ? (snapshot.error ? 'Not connected' : 'Reconnecting…') : snapshot.buffering ? 'Loading…' : sourceLabel(track.source)}</span><span>{time(duration)}</span></div>
      </div>
      <div className="music-controls">
        <button type="button" className="music-icon-button music-thumb music-thumb-down" aria-label="Thumbs down: stop this song" onClick={() => thumbsDown(track, notify)}><ThumbDownGlyph /></button>
        <button type="button" className="music-icon-button big" data-wz-key="j" data-wz-key-label="Previous" aria-label="Previous" onClick={() => engine.previous()}><PrevGlyph /></button>
        {reconnecting
          ? <button type="button" className="music-play" aria-label={snapshot.error ? 'Not connected' : 'Reconnecting'} disabled>{snapshot.error ? null : <LoadingWheel label="Reconnecting" />}</button>
          : <button type="button" className="music-play" data-wz-key="p" data-wz-key-label="Play / pause" aria-label={(snapshot.wantPlaying ?? snapshot.playing) ? 'Pause' : 'Play'} onClick={() => engine.toggle()}>{snapshot.buffering && (snapshot.wantPlaying ?? true) ? <LoadingWheel label="Loading" /> : (snapshot.wantPlaying ?? snapshot.playing) ? <PauseGlyph size={30} /> : <PlayGlyph size={30} />}</button>}
        <button type="button" className="music-icon-button big" data-wz-key="k" data-wz-key-label="Next" aria-label="Next" onClick={() => changeTrack('next', track, snapshot)}><NextGlyph /></button>
        <button type="button" className={`music-icon-button music-thumb music-like${liked ? ' on' : ''}`} aria-pressed={liked} aria-label={liked ? 'Thumbs up (on)' : 'Thumbs up'} onClick={like}><ThumbUpGlyph filled={liked} /></button>
      </div>
      <div className="music-now-actions"><StyleButton song={track} notify={notify} /></div>
      {snapshot.buffering && (snapshot.wantPlaying ?? true) && !snapshot.error && longStart(track) && <p className="music-status music-long-note" role="status">Getting this mix ready. Long mixes can take up to a minute the first time.</p>}
      {reconnecting && !snapshot.error && <p className="music-status music-reconnecting-note" role="status">Reconnecting to the phone player…</p>}
      {snapshot.error && <p className="music-status" role="status">{snapshot.error}</p>}
      {reconnecting && snapshot.error && <button type="button" className="music-pill music-retry" onClick={() => engine.reconnect?.()}>Try again</button>}
      {!reconnecting && snapshot.error && !(snapshot.wantPlaying ?? snapshot.playing) && !snapshot.buffering && <button type="button" className="music-pill music-retry" onClick={() => engine.jump(snapshot.index)}>Try again</button>}
      <MusicLevel engine={engine} />
      <section className="music-upnext" aria-label="Queue">
        {played.length > 0 && <button type="button" className={`music-played-toggle${showPlayed ? ' open' : ''}`} aria-expanded={showPlayed} onClick={() => setShowPlayed(!showPlayed)}>
          <span>{showPlayed ? 'Hide played' : `Played · ${played.length}`}</span><ChevronDown />
        </button>}
        {showPlayed && played.length > 0 && <div className="music-played" aria-label="Played">
          {played.map(({ item, position: at }) => <TrackRow key={`${item.id}-${at}`} track={item} played onPlay={() => engine.jump(at)} />)}
          <TrackRow track={track} active onPlay={() => undefined} />
        </div>}
        <div className="music-section-head"><h3>Up next</h3>{snapshot.station && <small>Endless · keeps going</small>}<button type="button" className="music-pill music-more-like" disabled={Boolean(likeThis)} aria-busy={Boolean(likeThis)} onClick={() => void moreLikeThis()}>{likeThis ? <LoadingWheel label="Starting" /> : <PlayGlyph size={14} />}More like this</button></div>
        {upNext.map(({ item, position: at }) => <TrackRow key={`${item.id}-${at}`} track={item} onPlay={() => engine.jump(at)} />)}
        {!upNext.length && <p className="music-empty" role="status">{head?.picks === 'pending' ? 'Picking songs like this…' : snapshot.station ? 'Finding more…' : 'End of queue.'}</p>}
      </section>
    </div>
  </div>
}

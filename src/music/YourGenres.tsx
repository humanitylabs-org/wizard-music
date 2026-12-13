// Your genres (wizard-music#154, switch liked-genres): liked songs grouped by their genres, like playlists that build
// themselves. The hub tags each liked song (hub.py liked_genres); this page shows the chip row in Liked and one
// genre's songs with Play all and Shuffle. They are never playlists and never mix into Your playlists.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { MusicTrack } from './engine'
import { Sheet, shuffled } from './SongPlaylists'
import './genres.css'

const BASE = typeof document === 'undefined' ? '/' : new URL('./', document.baseURI).pathname
/** Sent on window after a like or unlike, so an open chip row or genre page asks again at once. */
export const LIKES_CHANGED = 'wizard-music:likes-changed'
/** How often an open chip row or genre page asks again, so a new like shows within ~30 s without a reload. */
export const GENRE_REFRESH_MS = 10_000

export type GenreChip = { genre: string; label: string; count: number; subs?: GenreChip[] }
export type LikedGenres = { genres: GenreChip[]; total: number; tagged: number; untagged: number; pending: number }
export type GenreTrack = MusicTrack & { genres?: string[] }
export type GenrePage = { genre: string; label: string; sub: string; subLabel: string; count: number; subs: GenreChip[]; tracks: GenreTrack[] }
export type GenreOpen = { genre: string; sub: string }

async function genreJson<T>(path: string, body?: unknown, empty?: T): Promise<T> {
  const response = await fetch(path, { credentials: 'include', ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) } })
  if (response.status === 404 && empty) return empty // the last song left this genre (unliked or fixed)
  if (!response.ok) throw new Error('Your music hub did not answer. Try again in a moment.')
  return response.json() as Promise<T>
}

export const genreApi = {
  genres: () => genreJson<LikedGenres>(BASE + 'api/liked/genres'),
  genre: (genre: string, sub = '') => genreJson<GenrePage>(`${BASE}api/liked/genre?${new URLSearchParams({ name: genre, ...(sub ? { sub } : {}) })}`, undefined,
    { genre, label: '', sub, subLabel: '', count: 0, subs: [], tracks: [] }),
  fix: (id: string, genre: string, how: 'not' | 'add') => genreJson<{ id: string; genres: string[] }>(BASE + 'api/liked/genre-fix', { id, genre, how }),
}

function musicInView(): boolean {
  try { const view = (window as { WizardApp?: { view?: { isVisible?: () => boolean } } }).WizardApp?.view; return typeof view?.isVisible === 'function' ? view.isVisible() !== false : true } catch { return true }
}

/** Load now, then again every GENRE_REFRESH_MS while Music is in view. */
function usePolled<T>(load: () => Promise<T>): { value: T | null; error: string; reload(): void } {
  const [value, setValue] = useState<T | null>(null)
  const [error, setError] = useState('')
  const seq = useRef(0)
  const reload = useCallback(() => {
    const ticket = ++seq.current
    load().then((next) => { if (ticket === seq.current) { setValue(next); setError('') } })
      .catch((e: Error) => { if (ticket === seq.current) setError(e.message) })
  }, [load])
  useEffect(() => {
    setValue(null)
    reload()
    // Asks only while Music is in view (the shell's WizardApp.view; document.hidden is unreliable in hosted frames).
    const timer = window.setInterval(() => { if (musicInView()) reload() }, GENRE_REFRESH_MS)
    window.addEventListener(LIKES_CHANGED, reload)
    return () => { window.clearInterval(timer); window.removeEventListener(LIKES_CHANGED, reload); ++seq.current }
  }, [reload])
  return { value, error, reload }
}

/** A long press opens the song's menu: touch events, because iOS Safari never sends contextmenu for one. The tap
 * that ends a long press is swallowed, so it does not also start the song. */
const LONG_PRESS_MS = 550
let pressTimer = 0, pressed = false
export function longPress(open: () => void) {
  const cancel = () => { window.clearTimeout(pressTimer); pressTimer = 0 }
  return {
    onTouchStart: () => { cancel(); pressed = false; pressTimer = window.setTimeout(() => { pressed = true; pressTimer = 0; open() }, LONG_PRESS_MS) },
    onTouchMove: cancel,
    onTouchCancel: cancel,
    onTouchEnd: (event: { preventDefault(): void }) => { cancel(); if (pressed) { pressed = false; event.preventDefault() } },
  }
}

const chipText = (chip: GenreChip) => <><span>{chip.label}</span><small>{chip.count}</small></>

/** "Your genres": one chip per genre among the liked songs, biggest first, Untagged last. */
export function GenreChips({ onOpen }: { onOpen(open: GenreOpen): void }) {
  const { value } = usePolled(genreApi.genres)
  if (!value || !value.genres.length) return null
  return <div className="music-genres" role="group" aria-label="Your genres">
    <h4>Your genres</h4>
    <div className="music-genre-chips">
      {value.genres.map((chip) => <button type="button" key={chip.genre} className={`music-chip music-genre-chip${chip.genre === 'untagged' ? ' untagged' : ''}`}
        aria-label={`${chip.label}, ${chip.count} liked song${chip.count === 1 ? '' : 's'}`} onClick={() => onOpen({ genre: chip.genre, sub: '' })}>{chipText(chip)}</button>)}
    </div>
  </div>
}

/** One genre's liked songs: sub-style chips, Play all, Shuffle, and a menu per song to fix its genres. */
export function GenreView({ open, back, onSub, onPlay, onAdd, renderRow, notify }: {
  open: GenreOpen
  back: ReactNode
  onSub(sub: string): void
  onPlay(tracks: MusicTrack[]): Promise<void>
  onAdd(track: MusicTrack): void
  renderRow(track: GenreTrack, onMore: () => void): ReactNode
  notify(message: string): void
}) {
  const load = useCallback(() => genreApi.genre(open.genre, open.sub), [open.genre, open.sub])
  const { value, error, reload } = usePolled(load)
  const [fixing, setFixing] = useState<GenreTrack | null>(null)
  const [adding, setAdding] = useState('')
  const [busy, setBusy] = useState(false)
  const tracks = value?.tracks ?? []
  const label = value?.label || ''
  const play = (list: MusicTrack[]) => { if (list.length) void onPlay(list).catch((e: Error) => notify(e.message || 'Could not start playback.')) }
  const fix = async (genre: string, how: 'not' | 'add') => {
    if (!fixing || !genre.trim()) return
    setBusy(true)
    try {
      const result = await genreApi.fix(fixing.id, genre.trim(), how)
      notify(how === 'not' ? `${fixing.title}: not ${genre.trim().toLowerCase()}` : `${fixing.title}: ${result.genres.join(', ')}`)
      setFixing(null); setAdding('')
      reload()
    } catch (e) { notify((e as Error).message) } finally { setBusy(false) }
  }
  const fixedGenre = value?.genre === 'other' ? value.sub : value?.genre
  const fixedLabel = value?.genre === 'other' ? value.subLabel : label
  return <section className="music-section music-liked-all music-genre-view" aria-label={label ? `${label}, liked songs` : 'Liked songs by genre'}>
    <div className="music-section-head"><div className="music-liked-title">{back}<h3>{label || 'Your genres'}</h3>{value && <small>{value.count} song{value.count === 1 ? '' : 's'}</small>}</div></div>
    {tracks.length > 0 && <div className="music-section-actions music-genre-actions">
      <button type="button" className="music-pill music-pill-solid" onClick={() => play(tracks)}>Play all</button>
      <button type="button" className="music-pill" onClick={() => play(shuffled(tracks))}>Shuffle</button>
    </div>}
    {value && value.subs.length > 0 && <div className="music-genre-chips" role="group" aria-label={`Styles in ${label}`}>
      <button type="button" className={`music-chip music-genre-chip${!open.sub ? ' on' : ''}`} aria-pressed={!open.sub} onClick={() => onSub('')}>All</button>
      {value.subs.map((chip) => <button type="button" key={chip.genre} className={`music-chip music-genre-chip${open.sub === chip.genre ? ' on' : ''}`} aria-pressed={open.sub === chip.genre} onClick={() => onSub(chip.genre)}>{chipText(chip)}</button>)}
    </div>}
    {error && !value ? <div className="music-card music-error"><p>{error}</p><button type="button" className="music-pill" onClick={reload}>Try again</button></div>
      : !value ? <p className="music-status" role="status">Loading your liked songs…</p>
      : !tracks.length ? <p className="music-empty">No liked songs here any more.</p>
      : <div className="music-list">{tracks.map((track) => <div key={track.id} className="music-genre-row" onContextMenu={(event) => { event.preventDefault(); setFixing(track) }} {...longPress(() => setFixing(track))}>
        {renderRow(track, () => setFixing(track))}
      </div>)}</div>}
    {fixing && <Sheet label={`Genres of ${fixing.title}`} onClose={() => { setFixing(null); setAdding('') }}>
      <div className="music-genre-fix">
        <p><strong>{fixing.title}</strong> · {(fixing.genres || []).join(', ') || 'Untagged'}</p>
        {fixedGenre && fixedGenre !== 'untagged' && <button type="button" className="music-pill" disabled={busy} onClick={() => void fix(fixedGenre, 'not')}>Not {fixedLabel.toLowerCase()}</button>}
        <button type="button" className="music-pill" onClick={() => { const song = fixing; setFixing(null); setAdding(''); onAdd(song) }}>Add to a playlist</button>
        <form onSubmit={(event) => { event.preventDefault(); void fix(adding, 'add') }}>
          <label>Add genre…<input type="text" maxLength={60} value={adding} onChange={(event) => setAdding(event.target.value)} placeholder="Deep house, jazz…" /></label>
          <button type="submit" className="music-chip" disabled={busy || !adding.trim()}>Add genre</button>
        </form>
      </div>
    </Sheet>}
  </section>
}

export const MoreGlyph = () => <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8" fill="currentColor" /><circle cx="12" cy="12" r="1.8" fill="currentColor" /><circle cx="19" cy="12" r="1.8" fill="currentColor" /></svg>

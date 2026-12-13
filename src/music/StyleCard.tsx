// What style is this? (wizard-music#152, on for everyone): one song's genre in plain words, in a sheet.
// The hub merges the tags Music can reach (title, MusicBrainz artist tags, catalog genre) and the owner's AI writes
// the card through the Connection Router; the answer is kept per song, so a second tap is instant.
import { useEffect, useRef, useState } from 'react'
import { Sheet } from './SongPlaylists'
import { musicApi, musicControl } from './MusicApp'

export type StyleAnswer = {
  genre: string; neighbours: string[]; why: string; meaning: string; basis: 'tags' | 'ai_guess'; sources: string[]
  cached: boolean; state: 'ai' | 'tags' | 'none'; hint: '' | 'no_ai' | 'ai_failed'; track: { id: string; title: string; artist: string }
}
/** Deeper dive (wizard-music#153): what listeners call the song, read from web discussions the Search app found. */
export type DeepAnswer = {
  state: 'ok' | 'none' | 'ready' | 'unavailable' | 'error'; message: string; cached?: boolean
  genre?: string; tagGenre?: string; differs?: boolean; note?: string; discussion?: string[]; sources?: { title: string; url: string }[]
  connect?: { what: 'search' | 'ai' | 'online'; label: string; url: string } | null
}
/** The song asked about: a Music track (id), or an Identify match (title and artist). */
export type StyleSong = { id?: string; title: string; artist: string }

const ROUTER_PAGE = '/wizard-connection-router/'
const sentence = (text: string) => text ? text[0].toUpperCase() + text.slice(1) : text
/** "Deep house, leaning downtempo" / "Dark synthwave, leaning vaporwave and darksynth". */
export function styleLine(a: Pick<StyleAnswer, 'genre' | 'neighbours'>): string {
  const near = a.neighbours.filter(Boolean)
  return near.length ? `${sentence(a.genre)}, leaning ${near.join(' and ').toLowerCase()}` : sentence(a.genre)
}
export function sourceLine(a: Pick<StyleAnswer, 'basis' | 'sources' | 'state'>): string {
  const from = a.sources.length ? `: ${a.sources.join(', ')}` : ''
  return a.basis === 'tags' || a.state === 'tags' ? `From tags${from}` : `AI guess${a.sources.length ? ` (weak tags${from})` : ', no tags found'}`
}

/** The answer card. Opens at once and asks the hub; Retry asks again without the kept answer. */
export function StyleSheet({ song, onClose, notify }: { song: StyleSong; onClose(): void; notify(message: string): void }) {
  const [answer, setAnswer] = useState<StyleAnswer | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [starting, setStarting] = useState(false)
  const asked = useRef(0)
  const ask = (refresh: boolean) => {
    const seq = ++asked.current
    setBusy(true); setError('')
    musicApi.genre(song, refresh)
      .then((got) => { if (seq === asked.current) setAnswer(got) })
      .catch((e: Error) => { if (seq === asked.current) setError(e.message || 'Could not reach Music.') })
      .finally(() => { if (seq === asked.current) setBusy(false) })
  }
  useEffect(() => { ask(false); return () => { asked.current++ } }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const moreLike = async () => {
    if (!answer || starting) return
    setStarting(true)
    try {
      const note = `${styleLine(answer)}${answer.why ? `. ${answer.why}` : ''}`.slice(0, 500)
      const seed = answer.track.id ? { trackId: answer.track.id } : { query: `${answer.track.artist} ${answer.track.title}`.trim() }
      const { station, tracks } = await musicApi.station({ ...seed, curate: true, note })
      await musicControl.play(tracks, station)
      onClose()
    } catch (e) { notify((e as Error).message || 'Could not start that station.') } finally { setStarting(false) }
  }
  const retry = <button type="button" className="music-pill music-style-retry" disabled={busy} onClick={() => ask(true)}>Retry</button>
  return <Sheet label="What style is this?" className="music-style-sheet" onClose={onClose}>
    <h2>What style is this?</h2>
    <p className="music-style-song">{song.title}{song.artist ? ` · ${song.artist}` : ''}</p>
    {busy && <p className="music-style-wait" role="status" aria-busy="true">Reading the tags…</p>}
    {!busy && error && <div className="music-style-empty" role="alert"><p>{error}</p>{retry}</div>}
    {!busy && !error && answer?.state === 'none' && <div className="music-style-empty" role="status">
      <p>No style info for this song yet.</p>
      {answer.hint === 'no_ai' && <p className="music-style-hint">Connect an AI in <a href={ROUTER_PAGE} target="_top">Connection Router</a> for a fuller answer.</p>}
      {retry}
    </div>}
    {!busy && !error && answer && answer.state !== 'none' && <div className="music-style-card">
      <section><h3>Genre</h3><p className="music-style-genre">{styleLine(answer)}</p></section>
      {answer.why && <section><h3>Why</h3><p>{answer.why}</p></section>}
      {answer.meaning && <section><h3>What it means</h3><p>{answer.meaning}</p></section>}
      <section><h3>Source</h3><p className="music-style-source">{sourceLine(answer)}</p></section>
      {answer.state === 'tags' && <p className="music-style-hint">{answer.hint === 'ai_failed' ? 'The AI did not answer in time. ' : ''}Connect an AI in <a href={ROUTER_PAGE} target="_top">Connection Router</a> for a fuller answer.</p>}
      <div className="music-section-actions">
        <button type="button" className="music-pill music-pill-solid music-style-more" disabled={starting} aria-busy={starting} onClick={() => void moreLike()}>{starting ? 'Starting…' : 'More like this'}</button>
        {retry}
      </div>
    </div>}
    {!busy && !error && answer && <DeepDive song={song} />}
  </Sheet>
}

const LOOKING = 'Looking for discussions about this track…'
const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url } }

/** Deeper dive (wizard-music#153): only on request; the result goes under the fast answer, never over it. */
export function DeepDive({ song }: { song: StyleSong }) {
  const [deep, setDeep] = useState<DeepAnswer | null>(null)
  const [busy, setBusy] = useState(false)
  const asked = useRef(0)
  const ask = (mode: 'peek' | 'run' | 'refresh') => {
    const seq = ++asked.current
    if (mode !== 'peek') setBusy(true)
    musicApi.genreDeep(song, mode)
      .then((got) => { if (seq === asked.current) setDeep(got) })
      .catch((e: Error) => { if (seq === asked.current) setDeep({ state: 'error', message: e.message || "The deeper dive didn't finish. Try again." }) })
      .finally(() => { if (seq === asked.current) setBusy(false) })
  }
  useEffect(() => { ask('peek'); return () => { asked.current++ } }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const retry = <button type="button" className="music-pill music-style-deep-retry" onClick={() => ask('refresh')}>Retry dive</button>
  return <section className="music-style-deep" aria-label="Deeper dive">
    {busy && <p className="music-style-wait" role="status" aria-busy="true">{LOOKING}</p>}
    {!busy && deep?.state === 'ready' && <button type="button" className="music-pill music-style-deep-go" onClick={() => ask('run')}>Deeper dive</button>}
    {!busy && deep?.state === 'unavailable' && <p className="music-style-hint music-style-deep-connect">{deep.connect?.url
      ? <a href={deep.connect.url} target="_top">{deep.connect.label}</a> : deep.message}</p>}
    {!busy && deep?.state === 'none' && <div className="music-style-empty" role="status"><p>{deep.message || 'No discussions found for this song'}</p>{retry}</div>}
    {!busy && deep?.state === 'error' && <div className="music-style-empty" role="alert"><p>{deep.message}</p>{retry}</div>}
    {!busy && deep?.state === 'ok' && <div className="music-style-card music-style-deep-card">
      <h3>Deeper dive</h3>
      {deep.note && <p className="music-style-deep-note">{deep.note}</p>}
      <p className="music-style-genre">{sentence(deep.genre || '')}</p>
      {!!deep.discussion?.length && <ul className="music-style-points">{deep.discussion.map((p) => <li key={p}>{p}</li>)}</ul>}
      {!!deep.sources?.length && <section><h3>Sources</h3><ul className="music-style-links">{deep.sources.map((s) =>
        <li key={s.url}><a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a> <span>{host(s.url)}</span></li>)}</ul></section>}
      <div className="music-section-actions">{retry}</div>
    </div>}
  </section>
}


/** The "What style is this?" pill: opens the answer card for one song. */
export function StyleButton({ song, notify, className = 'music-pill' }: { song: StyleSong; notify(message: string): void; className?: string }) {
  const [open, setOpen] = useState<StyleSong | null>(null)   // the song as it was when tapped (the queue may move on)
  return <>
    <button type="button" className={`${className} music-style-ask`} onClick={() => setOpen({ id: song.id, title: song.title, artist: song.artist })}>What style is this?</button>
    {open && <StyleSheet song={open} notify={notify} onClose={() => setOpen(null)} />}
  </>
}

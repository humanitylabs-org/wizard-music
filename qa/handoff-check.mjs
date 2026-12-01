// Live check for wizard-os#1186: Music runs hosted in a fake phone shell whose player follows the Android
// BackgroundAudioService ownership rules (wizard-ux audio/BackgroundAudioService.java): one player for Music and
// Podcasts; a load from another app takes it over and drops Music's queue; Music then gets an idle answer with an
// empty queue and queueRevision -1, and every command but attach/state/load/detach is refused.
// Coming back to Music after a podcast took the player must start Music again (as a freshly opened Music does).
// Usage: WIZARD_CORE_DIR=<wizard-ux>/web/core node qa/handoff-check.mjs <app port> <shots dir> [old]
// `old` only reports what it sees (for a Before run on an older build) and asserts nothing.
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
const [port = '9205', shots = process.env.TMPDIR || '.', mode = 'new'] = process.argv.slice(2)
const old = mode === 'old'
const core = (process.env.WIZARD_CORE_DIR || '').replace(/\/?$/, '/')
if (core === '/') throw new Error('Set WIZARD_CORE_DIR to the installed Wizard web/core directory')
const base = `http://127.0.0.1:${port}`

const SHELL = `<!doctype html><meta name=viewport content="width=device-width"><style>html,body{margin:0;background:#000}iframe{border:0;width:100vw;height:100vh;display:block}</style>
<iframe class="appframe" src="/wizard-music/"></iframe>
<script>
// The phone's one player, as BackgroundAudioService keeps it.
const s = { owner: 'wizard-music', sessionId: 'phone', tracks: [], index: -1, rev: 0, want: false, pos: 0, log: [] }
window.__phone = s
window.WizBackgroundAudio = { canAttach: () => true }
// The shell parks a window on another desk exactly like this (wizard-ux web/app.js frameSetHidden).
window.frameSetHidden = function (f, hidden) {
  const d = f.contentDocument; if (!d || d.location.href === 'about:blank') return
  if (!d.__wosVis) {
    d.__wosVis = { hidden: false }
    Object.defineProperty(d, 'hidden', { configurable: true, get: () => d.__wosVis.hidden || document.hidden })
    Object.defineProperty(d, 'visibilityState', { configurable: true, get: () => (d.__wosVis.hidden || document.hidden) ? 'hidden' : 'visible' })
  }
  if (d.__wosVis.hidden === hidden) return
  d.__wosVis.hidden = hidden
  if (!document.hidden) d.dispatchEvent(new Event('visibilitychange'))
}
/** The whole phone page goes hidden or visible (screen off/on, leaving the Wizard app): every document hears it. */
window.__pageHidden = (h) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => h ? 'hidden' : 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
  document.querySelector('iframe').contentDocument.dispatchEvent(new Event('visibilitychange'))
}
setInterval(() => { if (s.want && s.index >= 0) s.pos += 1000 }, 1000)
/** Podcasts starts an episode: it owns the player now and Music's queue is gone (adopt + load). */
window.__podcastPlays = () => { s.owner = 'wizard-podcasts'; s.tracks = [{ id: 'ep:1', title: 'A podcast episode' }]; s.index = 0; s.rev++; s.want = true; s.pos = 0 }
function snapshot(app, known) {
  if (app !== s.owner) return { v: 1, sessionId: s.sessionId, appId: app, index: -1, playing: false, wantPlaying: false, buffering: false, positionMs: 0, durationMs: 0, volume: 1, rate: 1, error: '', station: null, queueRevision: -1, reporter: 'native', queue: [] }
  const o = { v: 1, sessionId: s.sessionId, appId: s.owner, index: s.tracks.length ? s.index : -1, playing: s.want, wantPlaying: s.want, buffering: false, positionMs: s.pos, durationMs: 200000, volume: 1, rate: 1, error: '', station: null, queueRevision: s.rev, reporter: 'native' }
  if (known !== s.rev) o.queue = s.tracks
  return o
}
addEventListener('message', (e) => {
  const d = e.data
  if (d?.type !== 'wizard:background-audio:v1' || d.method === 'detach') return
  const p = d.params || {}, app = 'wizard-music', m = d.method
  s.log.push({ at: Date.now(), method: m })
  const answer = (ok, result, error) => e.source.postMessage({ type: d.type, id: d.id, ok, result, error }, location.origin)
  setTimeout(() => {
    try {
      if (!['load', 'state', 'attach'].includes(m) && p.sessionId !== s.sessionId) throw new Error('Stale audio session')
      if (s.owner !== app && !['load', 'state', 'attach'].includes(m)) throw new Error('Another app owns the player')
      if (m === 'load') { s.owner = app; s.tracks = p.queue; s.index = p.index || 0; s.rev++; s.pos = p.positionMs || 0; s.want = true }
      if (m === 'play') s.want = true
      if (m === 'pause') s.want = false
      if (m === 'seek') s.pos = p.positionMs
      if (m === 'next' && s.index + 1 < s.tracks.length) { s.index++; s.pos = 0; s.want = true }
      if (m === 'jump') { s.index = p.index; s.pos = 0; s.want = true }
      answer(true, snapshot(app, p.knownQueueRevision))
    } catch (err) { answer(false, null, 'Music command failed') }
  }, 60)
})
</script>`

const browser = await chromium.launch({ headless: true })
const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
const page = await ctx.newPage()
const errors = []; page.on('pageerror', (e) => errors.push(e.message))
await page.route('**/qa-phone-shell/', (r) => r.fulfill({ contentType: 'text/html', body: SHELL }))
await page.route('**/wizard-os-home/core/*.js', async (r) => r.fulfill({ contentType: 'text/javascript', body: await readFile(core + new URL(r.request().url()).pathname.split('/').pop()).catch(() => '') }))
await page.goto(`${base}/qa-phone-shell/`)
let f
for (let i = 0; i < 80 && !f; i++) { f = page.frames().find((x) => x.url().includes('/wizard-music/')); if (!f) await page.waitForTimeout(250) }
await f.evaluate(() => localStorage.clear())
await f.locator('.music-row').first().waitFor({ timeout: 20000 })
const home = await f.evaluate(() => fetch('/wizard-music/api/home').then((r) => r.json()))
const tracks = home.library.slice(0, 4)
assert.equal(tracks.length, 4, 'needs four library songs')
await ctx.route(/\/wizard-music\/api\/(play|station)$/, (r) => r.fulfill({ json: { tracks, index: 0, station: null } }))

const title = '.music-now .music-deck-slide:not(.side) h2'
/** You swipe to another desk (true) or back to Music's desk (false), the way the shell parks windows. */
const setHidden = (h) => page.evaluate((h) => window.frameSetHidden(document.querySelector('iframe.appframe'), h), h)
/** The screen goes off (true) / on (false), or you leave the Wizard app and come back. */
const screen = (h) => page.evaluate((h) => window.__pageHidden(h), h)
const shellRefresh = () => f.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
const phone = () => page.evaluate(() => { const s = window.__phone; return { owner: s.owner, want: s.want, song: s.tracks[s.index]?.title, pos: s.pos } })
const look = () => f.evaluate(() => ({
  title: document.querySelector('.music-now .music-deck-slide:not(.side) h2')?.textContent || document.querySelector('.music-mini h3, .music-mini strong, .music-mini-title')?.textContent || null,
  playLabel: document.querySelector('.music-now .music-play')?.getAttribute('aria-label') || null,
  status: [...document.querySelectorAll('.music-now .music-status')].map((p) => p.textContent).join(' | '),
}))
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log(ok ? 'PASS' : 'FAIL', name, detail ? JSON.stringify(detail) : '') }
const settle = (ms = 2500) => page.waitForTimeout(ms)

// Music plays a song.
await f.locator('.music-row-main').first().click()
await f.locator(title).waitFor({ timeout: 15000 })
await f.waitForFunction(() => document.querySelector('.music-play')?.getAttribute('aria-label') === 'Pause', null, { timeout: 15000 })
const song = await f.locator(title).textContent()
await f.locator('.music-next, [aria-label="Next"]').first().click().catch(() => {})
await settle(1500)
const song2 = (await phone()).song
console.log('Music playing', song, '->', song2)

// 1. Music out of view, a podcast starts, Music comes back into view: Music plays again, its own song.
{
  await settle(2000)
  const at = (await phone()).pos
  await setHidden(true); await settle(300)
  await page.evaluate(() => window.__podcastPlays())
  await settle(1500)
  await setHidden(false); await settle()
  const p = await phone(), v = await look()
  check('comeback: Music has the phone player again and it plays', p.owner === 'wizard-music' && p.want, p)
  check('comeback: the same song Music was on', p.song === song2, { want: song2, got: p.song })
  check('comeback: from about where it was (not from 0:00)', p.pos >= at - 1000, { was: at, now: p.pos })
  check('comeback: the screen shows it playing', v.title === song2 && v.playLabel === 'Pause', v)
  await page.screenshot({ path: shots + (old ? '/handoff-before.png' : '/handoff-after.png') })
}
// 2. Paused in Music before the podcast: coming back leaves the podcast alone, the song waits, Play takes over.
if (!(await look()).playLabel) check('Music shows no player after the podcast took over (sections 2-3 skipped)', false)
else {
  await f.locator('.music-now .music-play').click(); await settle(1500)
  await setHidden(true); await settle(300)
  await page.evaluate(() => window.__podcastPlays())
  await settle(1000)
  await setHidden(false); await settle()
  const p = await phone(), v = await look()
  check('paused before: the podcast keeps playing', p.owner === 'wizard-podcasts' && p.want, p)
  check('paused before: Music still shows its song, paused', v.title === song2 && v.playLabel === 'Play', v)
  if (v.playLabel) {
    await f.locator('.music-now .music-play').click(); await settle()
    const q = await phone(), w = await look()
    check('paused before: Play starts Music on the phone player', q.owner === 'wizard-music' && q.want && q.song === song2, q)
    check('paused before: no error shown', !w.status, w)
  }
}
// 3. The podcast takes over while Music stays on screen: Music does not fight for it, and Play takes it back.
if ((await look()).playLabel) {
  await page.evaluate(() => window.__podcastPlays()); await settle(3000)
  // The shell's routine refresh while Music is in view (wizard-ux app-client refreshNow): a visibilitychange while visible.
  for (let i = 0; i < 2; i++) { await f.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))); await settle(1500) }
  const p = await phone(), v = await look()
  check('in view: Music does not grab the player back by itself, also not on the shell refresh', p.owner === 'wizard-podcasts', p)
  check('in view: Music shows its song paused', v.title === song2 && v.playLabel === 'Play', v)
  if (v.playLabel) {
    await f.locator('.music-now .music-play').click(); await settle()
    const q = await phone()
    check('in view: Play takes it back', q.owner === 'wizard-music' && q.want && q.song === song2, q)
  }
}
// 4. Same desk: Music playing, a podcast starts next to it. Shell refresh, screen off/on and leaving the app and coming
//    back must all leave the podcast playing (the tester's failing cases on the earlier tries).
{
  const v0 = await look()
  if (v0.playLabel === 'Play') { await f.locator('.music-now .music-play').click(); await settle(1500) }
  check('same desk: Music plays first', (await phone()).owner === 'wizard-music' && (await phone()).want, await phone())
  await page.evaluate(() => window.__podcastPlays()); await settle(2500)
  await shellRefresh(); await settle(1500)
  check('same desk: shell refresh leaves the podcast', (await phone()).owner === 'wizard-podcasts', await phone())
  for (let i = 0; i < 2; i++) { await screen(true); await settle(800); await screen(false); await settle(2000) }
  check('same desk: screen off and on (twice) leaves the podcast', (await phone()).owner === 'wizard-podcasts', await phone())
  await screen(true); await settle(800); await shellRefresh(); await screen(false); await settle(2000); await shellRefresh(); await settle(1500)
  check('same desk: leaving the Wizard app and coming back leaves the podcast', (await phone()).owner === 'wizard-podcasts', await phone())
  check('same desk: Music shows its song paused', (await look()).playLabel === 'Play', await look())
  // Then you switch away and back to Music: the podcast started while Music was on screen, so it still is not taken.
  await setHidden(true); await settle(1500); await setHidden(false); await settle()
  check('same desk: switching away and back later still leaves that podcast', (await phone()).owner === 'wizard-podcasts', await phone())
  await page.screenshot({ path: shots + (old ? '/same-desk-before.png' : '/same-desk-after.png') })
}
// 5. Music playing, you swipe to the Podcasts desk, the screen goes off and on there, a podcast starts, you swipe back.
{
  await f.locator('.music-now .music-play').click(); await settle(2000)
  await setHidden(true); await settle(500)
  await screen(true); await settle(800); await screen(false); await settle(800)
  check('other desk: screen off and on there does not take it (Music is not even showing)', (await phone()).owner === 'wizard-music', await phone())
  await page.evaluate(() => window.__podcastPlays()); await settle(1500)
  await screen(true); await settle(800); await screen(false); await settle(1500)
  check('other desk: podcast keeps playing while you stay there', (await phone()).owner === 'wizard-podcasts', await phone())
  await setHidden(false); await settle()
  const p = await phone()
  check('other desk: swiping back to Music starts Music again', p.owner === 'wizard-music' && p.want && p.song === song2, p)
}
check('no page errors', errors.length === 0, errors)
await browser.close()
const failed = results.filter((r) => !r.ok)
console.log(failed.length ? `${failed.length} FAILED` : 'ALL PASS')
if (!old) assert.equal(failed.length, 0)

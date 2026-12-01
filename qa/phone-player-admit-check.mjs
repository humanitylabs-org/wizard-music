// Live check for wizard-music#137: Music must reach the phone's own media player (Android notification, lock screen,
// headset buttons) the way Podcasts does, also when the Wizard shell admits Music's window a moment after the page
// started (cold start of the phone app, the app list or the window registration landing late).
// Music runs hosted in a fake phone shell that loads the REAL shell code (wizard-ux web/core background-audio.js and
// background-audio-legacy.js) and a stand-in for the phone app's player port (window.wizardAudioPort, the same JSON
// the Android BackgroundAudioBridge answers). A song reaches the phone's media player exactly when the port gets a
// `load` for app wizard-music; that is what puts it in Android's notification.
// Usage: WIZARD_CORE_DIR=<wizard-ux>/web/core node qa/phone-player-admit-check.mjs <app port> [old]
// `old` only reports what it sees (Before run on an older build) and asserts nothing.
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
const [port = '9205', mode = 'new'] = process.argv.slice(2)
const old = mode === 'old'
const core = (process.env.WIZARD_CORE_DIR || '').replace(/\/?$/, '/')
if (core === '/') throw new Error('Set WIZARD_CORE_DIR to the installed Wizard web/core directory')
const base = `http://127.0.0.1:${port}`

// admitMs: when the shell admits Music's window (init of the shell's background-audio registry), after the frame
// started loading. provides: what the box's app list says Music provides.
const shell = ({ admitMs, provides }) => `<!doctype html><meta name=viewport content="width=device-width"><style>html,body{margin:0;background:#000}iframe{border:0;width:100vw;height:100vh;display:block}</style>
<script>
// The phone app's player port (Android BackgroundAudioBridge stand-in): answers every request like the real one.
const s = { log: [], queue: [], index: -1, playing: false, rev: 0 }
window.__phone = s
window.wizardAudioPort = { onmessage: null, postMessage(raw) {
  const r = JSON.parse(raw); s.log.push({ method: r.method, appId: r.appId, n: (r.queue || []).length, title: r.queue?.[r.index]?.title })
  // The phone app's own rule (wizard-ux android AudioPolicy.trusted): a Music song plays only from its plain
  // /wizard-music/stream/<id> address, no query; anything else is refused as "Untrusted track".
  const plain = (u, kind) => { try { const x = new URL(u); return x.origin === location.origin && !x.search && new RegExp('^/wizard-music/' + kind + '/(?:yt|lib)(?::|%3[aA])[A-Za-z0-9_-]{1,40}$').test(x.pathname) } catch { return false } }
  if (r.method === 'load' && !(r.queue || []).every((t) => plain(t.stream, 'stream'))) {
    s.refused = (s.refused || 0) + 1; s.lastRefused = r.queue?.[0]?.stream
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: r.id, ok: false, error: 'Untrusted track' }) }), 30); return
  }
  if (r.method === 'load') { s.queue = r.queue; s.index = r.index; s.playing = true; s.rev++; s.art = r.queue.map((t) => plain(t.art, 'art')) }
  if (r.method === 'play') s.playing = true
  if (r.method === 'pause') s.playing = false
  const result = { sessionId: 'phone', index: s.index, playing: s.playing, wantPlaying: s.playing, buffering: false, positionMs: 0, durationMs: 60000, station: null, queueRevision: s.rev, queue: s.queue, error: '' }
  setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: r.id, ok: true, result }) }), 30)
} }
</script>
<script src="/wizard-os-home/core/background-audio-legacy.js"></script>
<script src="/wizard-os-home/core/background-audio.js"></script>
<div class="win" data-win="w1"><iframe class="appframe" src="/wizard-music/"></iframe></div>
<script>
const registry = { 'wizard-music': { id: 'wizard-music', url: '/wizard-music/', provides: ${JSON.stringify(provides)} } }
const admit = () => window.WizBackgroundAudio.init(() => registry, f => f.closest('.win')?.dataset.win === 'w1')
window.__admit = admit
${admitMs < 0 ? '' : admitMs ? `setTimeout(admit, ${admitMs})` : 'admit()'}
</script>`

const browser = await chromium.launch({ headless: true })
const results = []
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log(ok ? 'PASS' : 'FAIL', name, detail ? JSON.stringify(detail) : '') }

async function run(name, opts, { reload = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
  // The in-page player (WebEngine): count every play() it makes.
  await ctx.addInitScript(() => {
    if (window === window.top) return
    const Real = window.Audio; window.__webPlays = 0
    window.__webAudio = []
    window.Audio = function (...a) { const el = new Real(...a); window.__webAudio.push(el); const p = el.play.bind(el); el.play = () => { window.__webPlays++; return p().catch(() => undefined) }; return el }
  })
  const page = await ctx.newPage()
  const errors = []; page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/qa-phone-shell-137/', (r) => r.fulfill({ contentType: 'text/html', body: shell(opts) }))
  await page.route('**/wizard-os-home/core/*.js', async (r) => r.fulfill({ contentType: 'text/javascript', body: await readFile(core + new URL(r.request().url()).pathname.split('/').pop()).catch(() => '') }))
  await page.goto(`${base}/qa-phone-shell-137/`)
  const frame = async () => { for (let i = 0; i < 80; i++) { const f = page.frames().find((x) => x.url().includes('/wizard-music/')); if (f) return f; await page.waitForTimeout(250) } }
  let f = await frame()
  await f.evaluate(() => localStorage.clear())
  await page.reload(); f = await frame()
  await f.locator('.music-row').first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(Math.max(0, (opts.admitMs || 0) + 300))
  // Play: the library's Shuffle (a tap a person makes).
  await f.getByRole('button', { name: 'Shuffle' }).first().click()
  await page.waitForTimeout(2500)
  let phone = await page.evaluate(() => ({ loads: window.__phone.log.filter((m) => m.method === 'load' && m.appId === 'wizard-music').length, refused: window.__phone.refused || 0, lastRefused: window.__phone.lastRefused, playing: window.__phone.playing, title: window.__phone.queue[window.__phone.index]?.title, artShown: (window.__phone.art || []).every(Boolean) && (window.__phone.art || []).length > 0 }))
  let web = await f.evaluate(() => window.__webPlays)
  console.log(name, 'tap Shuffle ->', JSON.stringify({ phonePlayer: phone, inPagePlays: web }))
  check(`${name}: the song goes to the phone's media player`, phone.loads >= 1 && !phone.refused && phone.playing && phone.title, phone)
  check(`${name}: the phone's media player gets the album art`, phone.artShown, phone)
  check(`${name}: no second copy plays inside the page`, web === 0, { inPagePlays: web })
  if (reload) {
    // Cold start of the phone app: the page comes back with the saved session, the shell admits it late again.
    await page.evaluate(() => { window.__phone.log = [] })
    await page.reload(); f = await frame()
    await page.waitForTimeout((opts.admitMs || 0) + 2500)
    phone = await page.evaluate(() => ({ calls: window.__phone.log.map((m) => m.method), playing: window.__phone.playing, title: window.__phone.queue[window.__phone.index]?.title }))
    web = await f.evaluate(() => window.__webPlays)
    const mini = await f.evaluate(() => document.querySelector('.music-mini')?.textContent || '')
    console.log(name, 'after cold start ->', JSON.stringify({ phonePlayer: phone, inPagePlays: web, mini }))
    check(`${name}: after a cold start Music is on the phone's player`, phone.calls.includes('attach') && phone.calls.includes('state'), phone)
    check(`${name}: after a cold start nothing plays inside the page`, web === 0, { inPagePlays: web })
    check(`${name}: after a cold start the mini player shows the phone's song`, phone.title && mini.includes(phone.title), { mini, phone: phone.title })
  }
  check(`${name}: no page errors`, errors.length === 0, errors)
  await ctx.close()
}

await run('admitted at once (legacy seed only)', { admitMs: 0, provides: ['music'] })
await run('admitted 1.5 s late (legacy seed only)', { admitMs: 1500, provides: ['music'] }, { reload: true })
await run('admitted 1.5 s late (box app list grants background-audio)', { admitMs: 1500, provides: ['music', 'background-audio'] })
// A song already plays inside the page (the shell never admitted Music so far), then the shell admits it.
{
  const name = 'admitted while a song plays inside the page'
  const ctx = await browser.newContext({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true })
  await ctx.addInitScript(() => {
    if (window === window.top) return
    const Real = window.Audio; window.__webAudio = []
    window.Audio = function (...a) { const el = new Real(...a); window.__webAudio.push(el); return el }
  })
  const page = await ctx.newPage()
  await page.route('**/qa-phone-shell-137/', (r) => r.fulfill({ contentType: 'text/html', body: shell({ admitMs: -1, provides: ['music', 'background-audio'] }) }))
  await page.route('**/wizard-os-home/core/*.js', async (r) => r.fulfill({ contentType: 'text/javascript', body: await readFile(core + new URL(r.request().url()).pathname.split('/').pop()).catch(() => '') }))
  await page.goto(`${base}/qa-phone-shell-137/`)
  let f; for (let i = 0; i < 80 && !f; i++) { f = page.frames().find((x) => x.url().includes('/wizard-music/')); if (!f) await page.waitForTimeout(250) }
  await f.evaluate(() => localStorage.clear())
  await f.locator('.music-row').first().waitFor({ timeout: 20000 })
  await f.getByRole('button', { name: 'Shuffle' }).first().click()
  await page.waitForTimeout(1500)
  const inPage = await f.evaluate(() => window.__webAudio.map((a) => ({ src: a.getAttribute('src') || '', paused: a.paused })))
  const playingTitle = await f.evaluate(() => document.querySelector('.music-now .music-deck-slide:not(.side) h2')?.textContent || document.querySelector('.music-mini')?.textContent || '')
  console.log(name, 'before admit ->', JSON.stringify({ inPage, playingTitle }))
  await page.evaluate(() => window.__admit())
  await page.waitForTimeout(2500)
  const phone = await page.evaluate(() => ({ loads: window.__phone.log.filter((m) => m.method === 'load').length, playing: window.__phone.playing, title: window.__phone.queue[window.__phone.index]?.title }))
  const after = await f.evaluate(() => window.__webAudio.map((a) => ({ src: a.getAttribute('src') || '', paused: a.paused })))
  console.log(name, 'after admit ->', JSON.stringify({ phone, inPage: after }))
  check(`${name}: the same song moves to the phone's media player, playing`, phone.loads >= 1 && phone.playing && phone.title && playingTitle.includes(phone.title), { phone, playingTitle })
  check(`${name}: the in-page player is silent`, after.every((a) => !a.src), after)
  await ctx.close()
}
await browser.close()
const failed = results.filter((r) => !r.ok)
console.log(failed.length ? `${failed.length} FAILED` : 'ALL PASS')
if (!old) assert.equal(failed.length, 0)

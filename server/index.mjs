#!/usr/bin/env node
// Wizard Music app server: static view + hub proxy, loopback only, behind the private gateway.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { ASSET, publicAsset, requestAllowed } from './request-policy.mjs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE, createMusicProxy } from './music.mjs'
import { handleMcp } from './mcp.mjs'
import { createCatalogLookup } from './catalog.mjs'
import { handleSwitches, pruneSwitches, switchesDoc, switchOn } from './switches.mjs'
import { createMediaTickets } from './media-ticket.mjs'
import { createSubsonicProxy, serverAddress, SUBSONIC } from './subsonic.mjs'

const handleCatalog = createCatalogLookup({ origin: process.env.WIZARD_MUSIC_CONNECTORS_URL || '', token: process.env.MUSIC_ADAPTER_TOKEN || '' })

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DIST = join(ROOT, 'dist')
const PORT = Number(process.env.WIZARD_MUSIC_APP_PORT || 9205)
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, ...(process.env.WIZARD_TRUSTED_ORIGINS || '').split(',').filter(Boolean)])
const HOSTS = new Set(['127.0.0.1', 'localhost', ...(process.env.WIZARD_TRUSTED_HOSTS || '').split(',').filter(Boolean)])
const HOST = process.env.WIZARD_MUSIC_APP_HOST || '127.0.0.1'
const configured = Boolean(process.env.WIZARD_MUSIC_HUB_ORIGIN && process.env.WIZARD_MUSIC_HUB_TOKEN)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' }
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"

const tickets = createMediaTickets({ secret: process.env.WIZARD_MUSIC_HUB_TOKEN || '', base: BASE })
const NAVIDROME = process.env.WIZARD_MUSIC_NAVIDROME_URL || ''   // Navidrome as the library backend, Subsonic for phone apps (wizard-music#92)
const handleSubsonic = createSubsonicProxy({ origin: NAVIDROME, base: BASE })
const handleMusic = createMusicProxy({ origin: process.env.WIZARD_MUSIC_HUB_ORIGIN || '', token: process.env.WIZARD_MUSIC_HUB_TOKEN || '', tickets })

function sendJson(response, status, value) {
  const raw = Buffer.from(JSON.stringify(value))
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': raw.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(raw)
}

async function serveStatic(response, sub, head) {
  let rel = normalize(decodeURIComponent(sub)).replace(/^([/\\])+/, '')
  if (!rel || rel.endsWith('/')) rel += 'index.html'
  const file = resolve(DIST, rel)
  if (!file.startsWith(DIST + '/')) { sendJson(response, 404, { error: 'not_found' }); return }
  let target = file
  try { if (!(await stat(target)).isFile()) throw new Error('dir') } catch { sendJson(response, 404, { error: 'not_found' }); return }
  const raw = await readFile(target)
  const immutable = target.includes(`${DIST}/assets/`)
  response.writeHead(200, {
    'Content-Type': TYPES[extname(target)] || 'application/octet-stream', 'Content-Length': raw.length,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'same-origin',
    // Public app files are readable from the app's own sandboxed frame (Origin: null); no credentials (wizard-os#133).
    ...(ASSET.test(target) ? { 'Access-Control-Allow-Origin': '*' } : {}),
  })
  response.end(head ? undefined : raw)
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://local')
    // A sandboxed Music frame loads its art and songs with a media ticket (see media-ticket.mjs, wizard-os#133).
    const media = tickets.valid(request, url)
    if (!requestAllowed(request, { hosts: HOSTS, origins: ORIGINS, asset: media || publicAsset(request, url.pathname, BASE) })) { sendJson(response, 403, { error: 'origin' }); return }
    // Subsonic phone apps (wizard-music#92): Navidrome's own API, untouched (its token parameter is also called t).
    if (url.pathname.startsWith(`${BASE}/rest/`) && SUBSONIC.test(url.pathname.slice(BASE.length))) { await handleSubsonic(request, response, url, sendJson); return }
    if (url.searchParams.has('t')) url.searchParams.delete('t')   // the ticket never reaches the hub
    if (await handleSwitches(request, response)) return   // wizard.app-switches/1 (Tracker Try it)
    // The page's own read of which switches are on (no names, no writes): same rules as every other page call.
    if (url.pathname === `${BASE}/api/view/switches` && (request.method === 'GET' || request.method === 'HEAD')) { sendJson(response, 200, { switches: switchesDoc().switches.map(({ id, on }) => ({ id, on })) }); return }
    // The page's Phone music apps card (wizard-music#92): whether it shows, and the address to type into the app.
    if (url.pathname === `${BASE}/api/view/navidrome` && (request.method === 'GET' || request.method === 'HEAD')) { sendJson(response, 200, { on: true, bundled: Boolean(NAVIDROME), server: NAVIDROME ? serverAddress(request, BASE) : '' }); return }
    if (url.pathname === '/health' || url.pathname === `${BASE}/api/status`) { sendJson(response, 200, { ok: true, app: 'wizard-music', version: '0.2.0-test.41', release: process.env.WIZARD_MUSIC_RELEASE || 'development', configured, setup: configured ? 'ready' : 'backend-unavailable' }); return }
    if (url.pathname === '/mcp') { await handleMcp(request, response, sendJson, PORT, { likedGenres: switchOn('liked-genres') }); return }
    if (url.pathname === BASE) { response.writeHead(308, { Location: `${BASE}/` }); response.end(); return }
    if (!url.pathname.startsWith(`${BASE}/`)) { sendJson(response, 404, { error: 'not_found' }); return }
    const sub = url.pathname.slice(BASE.length)

    if (sub === '/api/catalog') {
      const hubGet = (path) => fetch(`${process.env.WIZARD_MUSIC_HUB_ORIGIN}${path}`, { headers: { Authorization: `Bearer ${process.env.WIZARD_MUSIC_HUB_TOKEN}` }, signal: AbortSignal.timeout(3000) })
      const settings = await hubGet('/api/settings')
      // Issue 68: an older hub has no /api/settings; its home's online source row says whether it runs online.
      const consent = settings.status === 404
        ? { online: ((await hubGet('/api/home').then(r => r.json())).sources || []).some(s => s.id === 'youtube' && s.status === 'enabled') }
        : await settings.json()
      if (!consent.online) { sendJson(response, 403, { error: 'online_sources_disabled' }); return }
      await handleCatalog(request, response, url, sendJson); return
    }
    // Your genres (wizard-music#154): nothing new answers while its switch is off.
    if (/^\/api\/liked\/(genres|genre|genre-fix)$/.test(sub) && !switchOn('liked-genres')) { sendJson(response, 404, { error: 'switched_off' }); return }
    if (/^\/(api|stream|art)\//.test(sub)) { await handleMusic(request, response, url, sendJson); return }
    if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { error: 'method' }); return }
    await serveStatic(response, sub, request.method === 'HEAD')
  } catch {
    if (!response.headersSent) sendJson(response, 500, { error: 'server' })
    else response.destroy()
  }
})
pruneSwitches()   // e.g. the song-playlists switch, removed when Your playlists went on for everyone (wizard-music#39)
server.listen(PORT, HOST, () => console.log(`wizard-music on ${HOST}:${PORT}${BASE}/`))

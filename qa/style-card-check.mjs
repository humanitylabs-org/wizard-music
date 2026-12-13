// QA (wizard-music#152): What style is this? on Now Playing, against a running app server + hub.
// node qa/style-card-check.mjs <app port> <out dir> [expect: ai|tags|none] [title of the library song to play]
// Needs WIZARD_CORE_DIR=<wizard-ux>/web/core for the shell's app-client.js. Checks the pill, the card, Back and an
// outside tap closing the sheet without leaving Music, and the card in light and dark.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
const [port = '9205', out = 'qa-screens', expect = 'ai', song = 'XXXDrug (Dark Vaporwave/Synthwave)'] = process.argv.slice(2)
const core = process.env.WIZARD_CORE_DIR
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ headless: true })
for (const scheme of ['dark', 'light']) {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, colorScheme: scheme })
  const page = await ctx.newPage()
  const errors = []; page.on('pageerror', (e) => errors.push(e.message))
  if (core) for (const f of ['app-client.js', 'app-capture.js']) await page.route(`**/wizard-os-home/core/${f}`, (r) => r.fulfill({ path: `${core}/${f}`, contentType: 'text/javascript' }))
  // Play only the song asked about: the library Shuffle with the home list narrowed to it.
  await page.route('**/api/home', async (r) => { const res = await r.fetch(); const home = await res.json(); home.library = home.library.filter((t) => t.title === song); r.fulfill({ json: home }) })
  await page.goto(`http://127.0.0.1:${port}/wizard-music/`)
  // The Wizard skin (Appearance v1 roles) as a host would send it, light or dark.
  const skin = scheme === 'light'
    ? { base: '#f4f2ee', overlay: 'rgba(255,255,255,0.8)', canvas: '#ece9e4', text: '#1b1a18', text2: '#4a4743', muted: '#77736d', surface: '#ffffff', border: '#d8d4cd' }
    : { base: '#101014', overlay: 'rgba(28,28,34,0.8)', canvas: '#0b0b0e', text: '#f2f2f5', text2: '#c4c4cc', muted: '#8d8d96', surface: '#1c1c22', border: '#33333c' }
  await page.evaluate((v) => { const r = document.documentElement; r.setAttribute('data-wz-hosted', ''); for (const [k, x] of Object.entries({ base: v.base, overlay: v.overlay, canvas: v.canvas, text: v.text, 'text-secondary': v.text2, 'text-muted': v.muted, surface: v.surface, 'surface-raised': v.surface, border: v.border, panel: v.overlay })) r.style.setProperty(`--wz-${k}`, x) }, skin)
  await page.getByRole('button', { name: 'Shuffle' }).click()
  await page.locator('.music-now .music-now-deck h2').first().waitFor({ timeout: 10000 })
  const ask = page.locator('.music-now .music-style-ask')
  assert.equal(await ask.textContent(), 'What style is this?')
  const t0 = Date.now()
  await ask.click()
  const sheet = page.locator('dialog.music-style-sheet')
  await sheet.waitFor({ timeout: 2000 })
  await page.locator('.music-style-card, .music-style-empty').waitFor({ timeout: 25000 })
  const ms = Date.now() - t0
  const text = await sheet.textContent()
  if (expect === 'ai') { for (const part of ['Genre', 'Why', 'What it means', 'Source', 'More like this']) assert.ok(text.includes(part), part) }
  if (expect === 'tags') { assert.ok(text.includes('From tags')); assert.ok(text.includes('Connect an AI in Connection Router for a fuller answer')) }
  if (expect === 'none') { assert.ok(text.includes('No style info for this song yet.')); assert.ok(await sheet.locator('.music-style-retry').count()) }
  const bg = await sheet.evaluate((el) => getComputedStyle(el).backgroundImage + ' | ' + getComputedStyle(el).backgroundColor)
  assert.ok(!/rgba\(0, 0, 0, 0\)\s*$/.test(bg) || /gradient/.test(bg), 'sheet is opaque: ' + bg)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${out}/style-${expect}-${scheme}.png` })
  console.log(`ok ${scheme}: card (${expect}) in ${ms} ms: ${text.replace(/\s+/g, ' ').slice(0, 160)}`)
  // Back closes the sheet and stays on Now Playing, in Music.
  await page.evaluate(() => (document.activeElement)?.blur?.())
  await page.keyboard.press('Escape')   // opened on its own, app-client runs Back on Escape
  await page.waitForTimeout(300)
  assert.equal(await sheet.count() ? await sheet.evaluate((d) => d.open) : false, false, 'Back closed the sheet')
  assert.ok(await page.locator('.music-now').isVisible(), 'still on Now Playing')
  // An outside tap closes it too.
  await ask.click(); await sheet.waitFor({ timeout: 2000 })
  await page.locator('.music-style-card, .music-style-empty').waitFor({ timeout: 25000 })
  await page.mouse.click(206, 20)
  await page.waitForTimeout(300)
  assert.equal(await sheet.count() ? await sheet.evaluate((d) => d.open) : false, false, 'outside tap closed the sheet')
  assert.ok(await page.locator('.music-now').isVisible(), 'still on Now Playing')
  assert.deepEqual(errors, [])
  await ctx.close()
}
await browser.close()
console.log('ok back and outside tap close the sheet, Music stays open')

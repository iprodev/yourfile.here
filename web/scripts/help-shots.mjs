// The help pages' screenshots, taken of the real app as a person would see
// it: a server of its own (../bin/yourfile-here, from make build) and
// headless Chrome with phones in it (and a laptop), in the light theme, in
// each language. They go in help/shots/<lang>/<name>.webp.
//
//   node scripts/help-shots.mjs fa en      those languages
//   node scripts/help-shots.mjs            every language
//   SHOTS=offline,history node scripts/help-shots.mjs en    only those pictures (SCENES)
//
// The phones open http://yourfile.here, which Chrome sends to that server
// here, so the links in the pictures read yourfile.here. CHROME_PATH says
// where Chrome is, as for the end-to-end tests.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const WEB = fileURLToPath(new URL('..', import.meta.url))
const SERVER = join(WEB, '../bin/yourfile-here')
const ADDR = '127.0.0.1:18090'
const SITE = 'http://yourfile.here'
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const LANGS = ['en', 'fa', 'ckb', 'kmr', 'ar', 'tr', 'fr', 'es', 'pt', 'de', 'sv']

/** Who's in the pictures, and what they send, in each language: names people there would give. */
const CAST = {
  en: { a: 'Maya’s phone', b: 'Sam’s phone', c: 'Office laptop', files: ['Sunset.jpg', 'Trip plan.pdf'] },
  fa: { a: 'گوشی مریم', b: 'گوشی سام', c: 'لپ‌تاپ دفتر', files: ['غروب.jpg', 'برنامه سفر.pdf'] },
  ckb: { a: 'مۆبایلی شیلان', b: 'مۆبایلی ئاراس', c: 'لاپتۆپی ئۆفیس', files: ['خۆرئاوابوون.jpg', 'پلانی گەشت.pdf'] },
  kmr: { a: 'Telefona Rojînê', b: 'Telefona Azad', c: 'Laptopa ofîsê', files: ['Êvara li behrê.jpg', 'Plana rêwîtiyê.pdf'] },
  ar: { a: 'هاتف ليلى', b: 'هاتف سامي', c: 'حاسوب المكتب', files: ['غروب.jpg', 'خطة الرحلة.pdf'] },
  tr: { a: 'Elif’in telefonu', b: 'Can’ın telefonu', c: 'Ofis dizüstüsü', files: ['Gün batımı.jpg', 'Gezi planı.pdf'] },
  fr: { a: 'Téléphone de Léa', b: 'Téléphone de Hugo', c: 'Portable du bureau', files: ['Coucher de soleil.jpg', 'Plan du voyage.pdf'] },
  es: { a: 'Móvil de Lucía', b: 'Móvil de Pablo', c: 'Portátil de la oficina', files: ['Atardecer.jpg', 'Plan del viaje.pdf'] },
  pt: { a: 'Celular da Ana', b: 'Celular do Lucas', c: 'Notebook do escritório', files: ['Pôr do sol.jpg', 'Roteiro da viagem.pdf'] },
  de: { a: 'Lenas Handy', b: 'Jonas’ Handy', c: 'Büro-Laptop', files: ['Sonnenuntergang.jpg', 'Reiseplan.pdf'] },
  sv: { a: 'Elsas telefon', b: 'Oscars telefon', c: 'Kontorets laptop', files: ['Solnedgång.jpg', 'Resplan.pdf'] },
}

const PHONE = {
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Mobile Safari/537.36',
  metadata: { platform: 'Android', platformVersion: '15.0.0', architecture: '', model: 'Pixel 9', mobile: true },
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}
const IPHONE = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  metadata: { platform: 'iOS', platformVersion: '26.1', architecture: '', model: 'iPhone', mobile: true },
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}
const LAPTOP = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
  metadata: { platform: 'Windows', platformVersion: '15.0.0', architecture: 'x86', model: '', mobile: false },
  viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function startServer() {
  const server = spawn(SERVER, [], { env: { ...process.env, ADDR, ICE_SERVERS: '[]' }, stdio: 'ignore' })
  for (let tries = 0; tries < 50; tries++) {
    try {
      if ((await fetch(`http://${ADDR}/healthz`)).ok) return server
    } catch {
      // Not listening yet.
    }
    await wait(100)
  }
  server.kill()
  throw new Error(`help-shots: the server didn't start (${SERVER}: make build makes it)`)
}

/** A device in its own browser profile, as another person's would be; `history`, what it has sent and received. */
async function device(browser, kind, lang, name, history = []) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  if (process.env.SHOTS_DEBUG) {
    page.on('console', (m) => console.log(`  [${name}] ${m.type()}: ${m.text()}`))
    page.on('pageerror', (e) => console.log(`  [${name}] error: ${e.message}`))
  }
  await page.setUserAgent({ userAgent: kind.userAgent, userAgentMetadata: { brands: [], fullVersionList: [], ...kind.metadata } })
  await page.setViewport(kind.viewport)
  await page.emulateMediaFeatures([
    { name: 'prefers-color-scheme', value: 'light' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ])
  await page.evaluateOnNewDocument(
    (lang, name, history) => {
      localStorage.setItem('yourfile.lang', lang)
      localStorage.setItem('yourfile.name', name)
      localStorage.setItem('yourfile.theme', 'light')
      if (history.length) localStorage.setItem('yourfile.history', JSON.stringify(history))
      // As on a phone: no saving straight to a folder, and a share menu.
      delete window.showSaveFilePicker
      delete window.showDirectoryPicker
      if (navigator.userAgent.includes('Mobile')) {
        Object.defineProperty(Navigator.prototype, 'share', { value: async () => {}, configurable: true })
        Object.defineProperty(Navigator.prototype, 'canShare', { value: () => true, configurable: true })
      }
      // Downloads go nowhere.
      const click = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function () {
        if (!this.download) click.call(this)
      }
    },
    lang,
    name,
    history,
  )
  return page
}

/** Waits until the page has its fonts and has stopped moving, then keeps what's on screen. */
async function shot(page, lang, name) {
  await page.evaluate(() => document.fonts.ready)
  // The real site is on https: so is the link in the picture.
  await page.evaluate(() => {
    const field = document.querySelector('.link-field')
    if (field) field.value = field.value.replace(/^http:/, 'https:')
  })
  await wait(600)
  const dir = join(WEB, 'help/shots', lang)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.webp`), await page.screenshot({ type: 'webp', quality: 82 }))
  console.log(`  ${lang}/${name}`)
}

/** A photo of a sunset, drawn in the page: something worth sending, with a thumbnail. */
async function photo(page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1200
    canvas.height = 900
    const g = canvas.getContext('2d')
    const sky = g.createLinearGradient(0, 0, 0, 600)
    sky.addColorStop(0, '#2b3a67')
    sky.addColorStop(0.55, '#f08a5d')
    sky.addColorStop(1, '#f9d56e')
    g.fillStyle = sky
    g.fillRect(0, 0, 1200, 600)
    g.fillStyle = '#ffe9a8'
    g.beginPath()
    g.arc(600, 560, 110, 0, Math.PI * 2)
    g.fill()
    const sea = g.createLinearGradient(0, 600, 0, 900)
    sea.addColorStop(0, '#2f6f8f')
    sea.addColorStop(1, '#173a4f')
    g.fillStyle = sea
    g.fillRect(0, 600, 1200, 300)
    g.fillStyle = 'rgba(255, 233, 168, 0.55)'
    for (let i = 0; i < 9; i++) g.fillRect(560 - i * 9, 625 + i * 26, 80 + i * 18, 5)
    return canvas.toDataURL('image/jpeg', 0.9).split(',')[1]
  })
  return Buffer.from(data, 'base64')
}

/** The files to send, made in a folder of their own. */
async function files(page, dir, names) {
  const [image, document] = names
  const paths = [join(dir, image), join(dir, document)]
  writeFileSync(paths[0], await photo(page))
  writeFileSync(paths[1], Buffer.alloc(184_320, 37))
  return paths
}

const tile = (page, name) =>
  page.waitForFunction(
    (n) => [...document.querySelectorAll('.device')].find((d) => d.querySelector('.device__name')?.textContent === n),
    { timeout: 20_000 },
    name,
  )

async function sendByLink(browser, lang, cast, dir) {
  const maya = await device(browser, PHONE, lang, cast.a)
  await maya.goto(`${SITE}/`)
  await maya.waitForSelector('.dropzone input[type=file]')
  await shot(maya, lang, 'link-home')

  const paths = await files(maya, dir, cast.files)
  await (await maya.$('.dropzone input[type=file]')).uploadFile(...paths)
  await maya.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await maya.$eval('.link-field', (el) => el.value)
  await maya.evaluate(() => window.scrollTo(0, 0))
  await shot(maya, lang, 'link-ready')

  const sam = await device(browser, PHONE, lang, cast.b)
  await sam.goto(link)
  await sam.waitForSelector('.button--primary', { visible: true, timeout: 30_000 })
  await shot(sam, lang, 'link-receive')

  await sam.click('.button--primary')
  await maya.waitForSelector('.recipient--delivered', { timeout: 30_000 })
  await shot(maya, lang, 'link-sent')
  await maya.browserContext().close()
  await sam.browserContext().close()
}

async function nearby(browser, lang, cast, dir) {
  const maya = await device(browser, PHONE, lang, cast.a)
  const sam = await device(browser, PHONE, lang, cast.b)
  const laptop = await device(browser, LAPTOP, lang, cast.c)
  for (const page of [maya, sam, laptop]) await page.goto(`${SITE}/#nearby`)
  await tile(maya, cast.b)
  await tile(maya, cast.c)
  await shot(maya, lang, 'nearby-list')

  const paths = await files(maya, dir, cast.files)
  const input = await (await tile(maya, cast.b)).evaluateHandle((d) => d.querySelector('input[type=file]'))
  await input.asElement().uploadFile(...paths)
  await sam.waitForSelector('dialog.incoming[open] .code', { timeout: 30_000 })
  await maya.waitForFunction(
    (n) => /\d/.test([...document.querySelectorAll('.device')].find((d) => d.querySelector('.device__name')?.textContent === n)?.querySelector('.device__status')?.textContent ?? ''),
    { timeout: 30_000 },
    cast.b,
  )
  await shot(maya, lang, 'nearby-asking')
  await shot(sam, lang, 'nearby-request')

  await sam.click('dialog.incoming[open] .modal__actions .button:not(.button--quiet)')
  await sam.waitForSelector('dialog.received[open] .received__thumb', { timeout: 30_000 })
  await shot(sam, lang, 'nearby-received')
  for (const page of [maya, sam, laptop]) await page.browserContext().close()
}

/** Puts the part of the page that holds `selector` in the middle of the screen. */
const show = (page, selector) =>
  page.$eval(selector, (el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))

/** Types into a field the way React hears it, at once (a code can be long). */
const fill = (page, selector, text) =>
  page.$eval(
    selector,
    (field, value) => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set
      setter.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    },
    text,
  )

/** Clicks it where it is, even under the tab bar at the bottom of a phone's screen. */
const press = (page, selector) => page.$eval(selector, (el) => el.click())

async function pairing(browser, lang, cast) {
  const maya = await device(browser, PHONE, lang, cast.a)
  const sam = await device(browser, PHONE, lang, cast.b)
  for (const page of [maya, sam]) await page.goto(`${SITE}/#device`)
  await press(maya, 'section:has(#pair-code) .stack > .button--quiet')
  await maya.waitForSelector('.big-code')
  const code = (await maya.$eval('.big-code', (el) => el.textContent)).replace(/\D/g, '')
  await show(maya, '.big-code')
  await shot(maya, lang, 'pair-code')

  await sam.type('#pair-code', code)
  await press(sam, 'section:has(#pair-code) button[type=submit]')
  // Both show a second code, made from what they sent each other, to compare.
  await sam.waitForSelector('.code-line .code', { timeout: 20_000 })
  await show(sam, '.code-line')
  await shot(sam, lang, 'pair-check')

  const confirm = 'section:has(.code-line) .inline-form > .button:not(.button--quiet)'
  await maya.waitForSelector(confirm, { timeout: 20_000 })
  await press(maya, confirm)
  await press(sam, confirm)
  await sam.waitForSelector('.notice--live', { timeout: 20_000 })
  await show(sam, '.notice--live')
  await shot(sam, lang, 'pair-done')

  await maya.waitForSelector('.notice--live', { timeout: 20_000 })
  await press(maya, 'section:has(#room-code) .stack > .button--quiet')
  // The room's code: the pairing section has its field back by now.
  const room = 'section:not(:has(#pair-code)) > .stack > .big-code'
  await maya.waitForSelector(room, { timeout: 20_000 })
  await show(maya, room)
  await shot(maya, lang, 'room')
  for (const page of [maya, sam]) await page.browserContext().close()
}

async function offline(browser, lang, cast) {
  const maya = await device(browser, PHONE, lang, cast.a)
  const sam = await device(browser, PHONE, lang, cast.b)
  for (const page of [maya, sam]) await page.goto(`${SITE}/#nearby`)
  await tile(maya, cast.b)
  const code = 'dialog.offline[open] svg[data-code]'
  // Each pastes the other's code here, as a camera would read it.
  const take = async (page, text) => {
    await page.waitForSelector('dialog.offline[open] .offline__paste summary')
    await page.click('dialog.offline[open] .offline__paste summary')
    await fill(page, '#offline-code', text)
    await page.click('dialog.offline[open] .offline__paste button[type=submit]')
  }

  await press(maya, '.choice--card')
  await maya.waitForSelector('dialog.offline[open] .choice')
  await wait(400)
  await press(maya, 'dialog.offline[open] .choice')
  await maya.waitForSelector(code, { timeout: 20_000 })
  await shot(maya, lang, 'offline-code')
  const invite = await maya.$eval(code, (el) => el.dataset.code)

  await press(sam, '.choice--card')
  await sam.waitForSelector('dialog.offline[open] .choice')
  await wait(400)
  await press(sam, 'dialog.offline[open] .choice + .choice')
  await take(sam, invite)
  await sam.waitForSelector(code, { timeout: 20_000 })
  const reply = await sam.$eval(code, (el) => el.dataset.code)

  await press(maya, 'dialog.offline[open] .modal__actions .button:not(.button--quiet)')
  await take(maya, reply)
  await maya.waitForFunction(
    (n) => document.querySelector('dialog.offline[open] .modal__title')?.textContent.includes(n),
    { timeout: 30_000 },
    cast.b,
  )
  await press(maya, 'dialog.offline[open] .modal__actions .button')
  await maya.waitForSelector('dialog.offline[open]', { hidden: true })
  await show(maya, '.devices')
  await shot(maya, lang, 'offline-connected')
  for (const page of [maya, sam]) await page.browserContext().close()
}

async function install(browser, lang, cast) {
  const iphone = await device(browser, IPHONE, lang, cast.a)
  await iphone.goto(`${SITE}/#device`)
  await press(iphone, 'section:has(#room-code) + section .button')
  await iphone.waitForSelector('dialog.install[open] .install__steps')
  await shot(iphone, lang, 'install-iphone')
  await iphone.browserContext().close()
}

async function history(browser, lang, cast) {
  const day = (back, hours, minutes) => {
    const at = new Date()
    at.setDate(at.getDate() - back)
    at.setHours(hours, minutes, 0, 0)
    return at.getTime()
  }
  const [photo, plan] = cast.files
  const entries = [
    { id: 'a', at: day(0, 10, 24), sent: false, peer: cast.b, names: [photo, plan], files: 2, bytes: 1_684_320 },
    { id: 'b', at: day(0, 9, 5), sent: true, peer: cast.c, names: [], files: 0, bytes: 0, text: true },
    { id: 'c', at: day(1, 18, 40), sent: true, names: [photo], files: 1, bytes: 412_160 },
    { id: 'd', at: day(1, 8, 15), sent: false, peer: cast.c, names: [plan], files: 1, bytes: 184_320 },
  ]
  const maya = await device(browser, PHONE, lang, cast.a, entries)
  await maya.goto(`${SITE}/`)
  await press(maya, '.chip--icon')
  await maya.waitForSelector('dialog.history[open] .history__day')
  await shot(maya, lang, 'history')
  await maya.browserContext().close()
}

async function relay(browser, lang, cast) {
  const maya = await device(browser, PHONE, lang, cast.a)
  await maya.goto(`${SITE}/#device`)
  await maya.$eval('details.advanced', (el) => {
    el.open = true
  })
  await maya.type('#relay-address', 'turn:192.168.1.10:3478')
  await maya.type('#relay-username', 'home')
  await maya.type('#relay-password', 'a-long-password')
  await maya.$eval('.advanced__title', (el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
  await maya.evaluate(() => window.scrollBy(0, -16))
  await shot(maya, lang, 'relay')
  await maya.browserContext().close()
}

async function nearbyHelp(browser, lang, cast) {
  const maya = await device(browser, PHONE, lang, cast.a)
  await maya.goto(`${SITE}/#nearby`)
  await press(maya, '.nearby-help__open')
  await maya.waitForSelector('dialog.nearby-help[open] .prose')
  await shot(maya, lang, 'nearby-help')
  await maya.browserContext().close()
}

/** Every picture, by what makes it. */
const SCENES = { sendByLink, nearby, pairing, offline, install, history, relay, nearbyHelp }

async function main() {
  const langs = process.argv.slice(2).length ? process.argv.slice(2) : LANGS
  const unknown = langs.filter((lang) => !CAST[lang])
  if (unknown.length) throw new Error(`help-shots: no one to show in ${unknown.join(', ')} yet (CAST in this script)`)
  const server = await startServer()
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    // A UTF-8 locale, or Chrome can't open a file named in Persian.
    env: { ...process.env, LANG: 'C.UTF-8' },
    args: [
      '--no-sandbox',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      // Straight to the server here, even where a proxy is set.
      '--no-proxy-server',
      `--host-resolver-rules=MAP yourfile.here ${ADDR}`,
      `--unsafely-treat-insecure-origin-as-secure=${SITE}`,
      '--hide-scrollbars',
    ],
  })
  const dir = mkdtempSync(join(tmpdir(), 'yourfile-shots-'))
  try {
    // SHOTS=offline,history makes only those.
    const only = process.env.SHOTS?.split(',')
    for (const lang of langs) {
      console.log(lang)
      const cast = CAST[lang]
      for (const [name, scene] of Object.entries(SCENES)) if (!only || only.includes(name)) await scene(browser, lang, cast, dir)
    }
  } catch (e) {
    // What each device showed when it went wrong.
    if (process.env.SHOTS_DEBUG) {
      const pages = (await Promise.all(browser.browserContexts().map((c) => c.pages()))).flat()
      for (const [i, page] of pages.entries()) await page.screenshot({ path: join(tmpdir(), `help-shots-${i}.png`) })
      console.log(`  what the devices showed: ${join(tmpdir(), 'help-shots-*.png')}`)
    }
    throw e
  } finally {
    await browser.close()
    server.kill()
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e.message ?? e)
  process.exit(1)
})

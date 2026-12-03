// The help pages' screenshots, taken of the real app as a person would see
// it: a server of its own (../bin/yourfile-here, from make build) and
// headless Chrome with phones in it (and a laptop), in the light theme, in
// each language. They go in help/shots/<lang>/<name>.webp.
//
//   node scripts/help-shots.mjs fa en      those languages
//   node scripts/help-shots.mjs            every language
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
}

const PHONE = {
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Mobile Safari/537.36',
  metadata: { platform: 'Android', platformVersion: '15.0.0', architecture: '', model: 'Pixel 9', mobile: true },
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

/** A device in its own browser profile, as another person's would be. */
async function device(browser, kind, lang, name) {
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
    (lang, name) => {
      localStorage.setItem('yourfile.lang', lang)
      localStorage.setItem('yourfile.name', name)
      localStorage.setItem('yourfile.theme', 'light')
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
    for (const lang of langs) {
      console.log(lang)
      const cast = CAST[lang]
      await sendByLink(browser, lang, cast, dir)
      await nearby(browser, lang, cast, dir)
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

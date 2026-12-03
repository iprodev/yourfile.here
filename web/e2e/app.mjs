// The app around the transfers: the About tab and its pages, versioning and
// updates.
//
//   BASE_URL=http://127.0.0.1:8080 CHROME_PATH=/usr/bin/google-chrome node e2e/app.mjs
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { BASE, launch, makeFile, newPage, ok, scratchDir } from './helpers.mjs'

const openSheet = (page) => page.$eval('dialog[open]', (d) => d.getAttribute('aria-label')).catch(() => null)
const waitSheet = (page, title) =>
  page.waitForFunction((t) => document.querySelector('dialog[open]')?.getAttribute('aria-label') === t, {}, title)
const waitNoSheet = (page) => page.waitForFunction(() => !document.querySelector('dialog[open]'))

/** Makes the server seem to run a newer build, for this page only. */
async function pretendNewVersion(page, version) {
  await page.setBypassServiceWorker(true)
  await page.setRequestInterception(true)
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/version.json') {
      request.respond({ contentType: 'application/json', body: JSON.stringify({ version, build: 'next-build' }) })
    } else {
      request.continue()
    }
  })
}

/**
 * Stands in for nginx in front of the app, and can answer every request with
 * a 502, as nginx does while the app restarts for an update.
 */
async function frontDoor() {
  const target = new URL(BASE)
  const door = { failing: false, url: '', close: () => {} }
  const server = createServer((req, res) => {
    if (door.failing) {
      res.writeHead(502, { 'Content-Type': 'text/html' })
      res.end('<title>502 Bad Gateway</title><h1>502 Bad Gateway</h1>')
      return
    }
    const upstream = request(
      { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(res)
      },
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  door.url = `http://127.0.0.1:${server.address().port}`
  door.close = () => server.close()
  return door
}

const reloaded = (page) => page.evaluate(() => window.__mark !== 1)
const mark = (page) => page.evaluate(() => (window.__mark = 1))

console.log('app')
const browser = await launch()
const { dir, cleanup } = scratchDir()

try {
  const live = await (await fetch(`${BASE}/version.json`, { cache: 'no-store' })).json()
  assert.match(live.version, /^\d+\.\d+\.\d+/)
  assert.match(live.build, /^[0-9a-f]{12}$/)
  const sw = await (await fetch(`${BASE}/sw.js`)).text()
  assert.ok(sw.includes(`const BUILD = "${live.build}"`), 'sw.js carries the live build')
  assert.match(sw, /"\/assets\/index-[\w-]+\.js"/)
  ok(`version ${live.version}, build ${live.build}, and sw.js keeps the same build's files`)

  // About tab and its pages.
  const page = await newPage(browser)
  await page.goto(`${BASE}/#about`)
  await page.waitForSelector('.about')
  assert.equal(await page.$eval('.version .panel-section__title', (el) => el.textContent), `Version ${live.version}`)
  await page.waitForFunction(() => document.querySelector('.version .muted')?.textContent.includes('newest version'))
  ok('the About tab shows the version and that it is the newest')

  // The help pages: About links them, in the app's language, beside the app;
  // the server sends them, and /help goes to the visitor's language.
  const help = await page.$eval('.menu__item[target=_blank]', (a) => a.getAttribute('href'))
  assert.equal(help, '/help/en/')
  const topics = await fetch(`${BASE}${help}`)
  assert.equal(topics.status, 200)
  assert.ok((await topics.text()).includes('>How to use yourfile.here</h1>'))
  const persianHelp = await fetch(`${BASE}/help`, { redirect: 'manual', headers: { 'Accept-Language': 'fa-IR,fa;q=0.9' } })
  assert.equal(persianHelp.headers.get('location'), '/help/fa/')
  ok('About links the help pages in the app’s language, and /help goes to the visitor’s')

  // The language follows the browser's, and This device can pick another.
  const speaking = async (languages) => {
    const p = await newPage(await browser.createBrowserContext())
    await p.evaluateOnNewDocument((list) => {
      Object.defineProperty(navigator, 'languages', { get: () => list })
      Object.defineProperty(navigator, 'language', { get: () => list[0] })
    }, languages)
    await p.goto(BASE)
    await p.waitForSelector('.app-nav__label')
    return p
  }
  const looks = (p) =>
    p.evaluate(() => ({
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
      home: document.querySelector('.app-nav__label')?.textContent,
    }))
  const persian = await speaking(['fa-IR', 'en-US'])
  assert.deepEqual(await looks(persian), { lang: 'fa', dir: 'rtl', home: 'خانه' })
  await persian.close()
  const sorani = await speaking(['ku-IQ'])
  assert.deepEqual(await looks(sorani), { lang: 'ckb', dir: 'rtl', home: 'سەرەکی' })
  await sorani.close()
  const kurmanji = await speaking(['ku-TR', 'tr'])
  assert.deepEqual(await looks(kurmanji), { lang: 'kmr', dir: 'ltr', home: 'Mal' })
  const unknown = await speaking(['ja-JP'])
  assert.deepEqual(await looks(unknown), { lang: 'en', dir: 'ltr', home: 'Home' })
  await unknown.close()
  ok('the language follows the browser’s (Persian and Sorani right to left, Kurmanji for ku-TR), English otherwise')

  await kurmanji.goto(`${BASE}/#device`)
  await kurmanji.select('#language', 'de')
  await kurmanji.waitForFunction(() => document.documentElement.lang === 'de')
  assert.equal(await kurmanji.$eval('.app-nav__label', (el) => el.textContent), 'Start')
  await kurmanji.reload()
  await kurmanji.waitForSelector('#language')
  assert.equal(await kurmanji.$eval('#language', (el) => el.value), 'de')
  assert.equal(await kurmanji.evaluate(() => document.documentElement.lang), 'de')
  await kurmanji.select('#language', 'auto')
  await kurmanji.waitForFunction(() => document.documentElement.lang === 'kmr')
  await kurmanji.close()
  ok('This device picks another language at once, keeps it after a reload, and goes back to automatic')

  // A link can ask for a language (the link previews' language links); a language picked in This device still wins.
  const linked = await speaking(['sv-SE'])
  await linked.goto(`${BASE}/?lang=fa`)
  await linked.waitForSelector('.app-nav__label')
  assert.deepEqual(await looks(linked), { lang: 'fa', dir: 'rtl', home: 'خانه' })
  await linked.goto(`${BASE}/?lang=toString`)
  await linked.waitForSelector('.app-nav__label')
  assert.equal(await linked.evaluate(() => document.documentElement.lang), 'sv')
  await linked.goto(`${BASE}/#device`)
  await linked.waitForSelector('#language')
  await linked.select('#language', 'de')
  await linked.goto(`${BASE}/?lang=fa`)
  await linked.waitForSelector('.app-nav__label')
  assert.equal(await linked.evaluate(() => document.documentElement.lang), 'de')
  await linked.close()
  ok('?lang=fa opens the app in Persian, unless a language was picked in This device')

  // Link previews: the tags a crawler reads, without running the app.
  const origin = new URL(BASE).origin
  const fetchPage = async (path, headers = {}) => (await fetch(`${BASE}${path}`, { headers })).text()
  const tag = (html, key) => html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1]
  const home = await fetchPage('/')
  assert.equal(tag(home, 'og:title'), 'Send files straight to another device')
  assert.equal(tag(home, 'og:locale'), 'en_US')
  assert.equal(tag(home, 'og:url'), `${origin}/`)
  assert.equal(tag(home, 'twitter:card'), 'summary_large_image')
  assert.equal((home.match(/name="description"/g) ?? []).length, 1, 'one description')
  assert.ok(home.includes(`<link rel="alternate" hreflang="fa" href="${origin}/?lang=fa" />`), 'language links')
  const locales = { en: 'en_US', fa: 'fa_IR', ckb: 'cb_IQ', kmr: 'ku_TR', ar: 'ar_AR', tr: 'tr_TR', fr: 'fr_FR', es: 'es_ES', pt: 'pt_BR', de: 'de_DE', sv: 'sv_SE' }
  const titles = new Set()
  for (const [code, locale] of Object.entries(locales)) {
    const page = await fetchPage(`/?lang=${code}`)
    assert.equal(tag(page, 'og:locale'), locale, code)
    assert.equal(tag(page, 'og:url'), `${origin}/?lang=${code}`, code)
    assert.ok(page.includes(`<html lang="${code}" dir="${['fa', 'ckb', 'ar'].includes(code) ? 'rtl' : 'ltr'}">`), code)
    titles.add(tag(page, 'og:title'))
  }
  assert.equal(titles.size, Object.keys(locales).length, 'a title in every language')
  assert.equal(tag(await fetchPage('/', { 'Accept-Language': 'ku-IQ,ar;q=0.5' }), 'og:locale'), 'cb_IQ')
  const shared = await fetchPage('/ab3d5?lang=sv')
  assert.equal(tag(shared, 'robots'), 'noindex')
  assert.equal(tag(shared, 'og:url'), `${origin}/ab3d5?lang=sv`)
  assert.equal(tag(shared, 'og:title'), 'Din fil. Här.')
  const image = tag(home, 'og:image')
  assert.ok(image.startsWith(`${origin}/og.jpg?v=`), image)
  const picture = await fetch(image.replace(origin, new URL(BASE).origin))
  assert.equal(picture.headers.get('content-type'), 'image/jpeg')
  const bytes = Buffer.from(await picture.arrayBuffer())
  assert.ok(bytes.length < 300 * 1024, `the picture is ${bytes.length} bytes`)
  let size = null
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff; i += 2 + bytes.readUInt16BE(i + 2)) {
    if (bytes[i + 1] >= 0xc0 && bytes[i + 1] <= 0xc3) {
      size = `${bytes.readUInt16BE(i + 7)}x${bytes.readUInt16BE(i + 5)}`
      break
    }
  }
  assert.equal(size, `${tag(home, 'og:image:width')}x${tag(home, 'og:image:height')}`)
  assert.equal(size, '1200x630')
  ok(`link previews: Open Graph and X tags in ${titles.size} languages (?lang, Accept-Language), a shared link's own, and a 1200×630 picture of ${Math.round(bytes.length / 1024)} KB`)

  // No zooming in the app: the viewport and touch-action stop pinch and double-tap zoom, and a touchpad pinch (a wheel with Ctrl) is cancelled.
  const still = await newPage(await browser.createBrowserContext())
  await still.goto(BASE)
  await still.waitForSelector('.app-nav__label')
  const zoom = await still.evaluate(() => {
    const pinch = new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, cancelable: true, bubbles: true })
    const scroll = new WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true })
    document.body.dispatchEvent(pinch)
    document.body.dispatchEvent(scroll)
    return {
      viewport: document.querySelector('meta[name=viewport]').content,
      touch: getComputedStyle(document.documentElement).touchAction,
      pinch: pinch.defaultPrevented,
      scroll: scroll.defaultPrevented,
    }
  })
  assert.match(zoom.viewport, /maximum-scale=1, user-scalable=no/)
  assert.equal(zoom.touch, 'pan-x pan-y')
  assert.deepEqual([zoom.pinch, zoom.scroll], [true, false], 'a touchpad pinch is cancelled, scrolling is not')
  await still.close()
  ok('the app doesn’t zoom: not by pinching, double-tapping or a touchpad pinch, and it still scrolls')

  // On an iPhone, Install shows how to add the app to the Home Screen, once at the top.
  const iphone = await newPage(await browser.createBrowserContext())
  await iphone.setUserAgent(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  )
  await iphone.goto(BASE)
  await iphone.click('.chip--action ::-p-text(Install)')
  await waitSheet(iphone, 'Add it to your Home Screen')
  assert.equal(await iphone.$$eval('dialog[open] .install__steps li', (items) => items.length), 3)
  assert.match(await iphone.$eval('dialog[open] .install__steps li', (el) => el.textContent), /next to the address bar/)
  await new Promise((r) => setTimeout(r, 500))
  await iphone.click('dialog[open] ::-p-text(Got it)')
  await waitNoSheet(iphone)
  assert.equal(await iphone.$('.chip--action'), null)
  await iphone.goto(`${BASE}/#device`)
  await iphone.click('.panel-section ::-p-text(Install yourfile.here)')
  await waitSheet(iphone, 'Add it to your Home Screen')
  await iphone.close()
  ok('on an iPhone, Install shows the Home Screen steps; the button at the top goes once they’re seen')

  // On Android, Choose files opens the system's document picker (every file
  // on the phone) instead of the file input's chooser, which on some phones
  // offers only the camera and the photo picker. Here the picker is a
  // stand-in: cancelled the first time, then picks a file.
  const android = await newPage(await browser.createBrowserContext())
  await android.setUserAgent(
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
  )
  await android.evaluateOnNewDocument(() => {
    window.pickerCalls = 0
    window.showOpenFilePicker = async (options) => {
      window.pickerCalls++
      if (!options?.multiple) throw new Error('expected multiple')
      if (window.pickerCalls === 1) throw new DOMException('The user aborted a request.', 'AbortError')
      const file = new File(['sent from the document picker'], 'from-android.txt', { type: 'text/plain' })
      return [{ getFile: async () => file }]
    }
  })
  await android.goto(BASE)
  const noChooser = () =>
    android.waitForFileChooser({ timeout: 1500 }).then(
      () => assert.fail("the file input's own chooser opened"),
      () => {},
    )
  let chooser = noChooser()
  await android.click('.hero__pill ::-p-text(Choose files)')
  await chooser
  assert.equal(await android.evaluate(() => window.pickerCalls), 1)
  assert.equal(await android.$('.link-field'), null)
  chooser = noChooser()
  await android.click('.hero__pill ::-p-text(Choose files)')
  await android.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  await chooser
  assert.equal(await android.evaluate(() => window.pickerCalls), 2)
  assert.ok(await android.$('::-p-text(from-android.txt)'), 'the picked file is listed')
  await android.close()
  ok('on Android, Choose files opens the document picker; cancelling it does nothing, and a picked file gets a link')

  await page.click('a[href="#about/privacy"]')
  await waitSheet(page, 'Privacy')
  assert.equal(await page.evaluate(() => location.hash), '#about/privacy')
  await page.click('dialog[open] .prose ::-p-text(Terms of use)')
  await waitSheet(page, 'Terms of use')
  await page.click('dialog[open] .modal__done')
  await waitNoSheet(page)
  assert.equal(await page.evaluate(() => location.hash), '#about')
  ok('Privacy opens in a sheet, links on to Terms of use, and Done closes it')

  await page.click('a[href="#about/what"]')
  await waitSheet(page, 'What’s yourfile.here')
  await page.goBack()
  await waitNoSheet(page)
  assert.equal(await page.evaluate(() => location.hash), '#about')
  ok('Back closes a sheet')

  // On a phone the sheet rises nearly to the top, even sized the way Safari
  // on iPhone does it (the scrolling text not counted).
  const phone = await newPage(await browser.createBrowserContext())
  await phone.setBypassCSP(true)
  await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true })
  await phone.goto(`${BASE}/#about`)
  await phone.addStyleTag({ content: '.modal__body{flex-basis:0px!important}' })
  await phone.click('a[href="#about/what"]')
  await waitSheet(phone, 'What’s yourfile.here')
  await new Promise((r) => setTimeout(r, 900))
  const box = await phone.$eval('dialog[open]', (d) => d.getBoundingClientRect().toJSON())
  assert.ok(box.top < 100 && box.bottom >= 843, `sheet at ${Math.round(box.top)}-${Math.round(box.bottom)}`)
  ok('on a phone the sheet rises nearly to the top')

  // Like a phone's own sheets: a short drag springs back, a long one closes it.
  const drag = async (from, to) => {
    await phone.touchscreen.touchStart(195, from)
    for (let i = 1; i <= 12; i++) {
      await phone.touchscreen.touchMove(195, from + ((to - from) * i) / 12)
      await new Promise((r) => setTimeout(r, 16))
    }
    await phone.touchscreen.touchEnd()
    await new Promise((r) => setTimeout(r, 700))
  }
  const grab = box.top + 30
  await drag(grab, grab + 80)
  assert.equal(await openSheet(phone), 'What’s yourfile.here')
  assert.ok((await phone.$eval('dialog[open]', (d) => d.getBoundingClientRect().top)) < 100, 'springs back')
  await drag(grab, grab + 420)
  assert.equal(await openSheet(phone), null)
  assert.equal(await phone.evaluate(() => location.hash), '#about')
  ok('dragging a sheet down closes it; a short drag springs back')

  await page.goto('about:blank')
  await page.goto(`${BASE}/#about/terms`)
  await waitSheet(page, 'Terms of use')
  await page.keyboard.press('Escape')
  await waitNoSheet(page)
  assert.equal(await page.evaluate(() => location.hash), '#about')
  ok('a link straight to a page opens it, and Escape closes it')

  // Someone who got a link can read the pages without losing the key.
  const recipient = await newPage(browser)
  const link = `${BASE}/zzzz#AAAAAAAAAAAAAAAAAAAAAA`
  await recipient.goto(link)
  await recipient.click('.legal__link ::-p-text(Privacy)')
  await waitSheet(recipient, 'Privacy')
  assert.equal(await recipient.evaluate(() => location.href), link)
  ok('the share-link page opens Privacy in a sheet and keeps the key in its address')

  // The service worker takes over and keeps this build's files.
  const installed = await newPage(browser)
  await installed.goto(BASE)
  await installed.waitForFunction(() => navigator.serviceWorker?.controller || navigator.serviceWorker?.ready, { timeout: 20_000 })
  await installed.waitForFunction(
    async (build) => (await caches.keys()).includes(`yourfile-shell-${build}`),
    { timeout: 20_000 },
    live.build,
  )
  ok('the service worker saved this build for offline use')

  // A newer build while idle: the app reloads into it by itself, once.
  const idle = await newPage(await browser.createBrowserContext())
  await pretendNewVersion(idle, '99.0.0')
  await idle.goto(`${BASE}/#about`)
  await mark(idle)
  await idle.waitForFunction(() => window.__mark !== 1, { timeout: 15_000 })
  await idle.waitForFunction(() => document.querySelector('.version .muted')?.textContent.includes('99.0.0 is ready'))
  await new Promise((r) => setTimeout(r, 3_000))
  assert.equal(await idle.evaluate(() => sessionStorage.getItem('yourfile.reloadedFor')), 'next-build')
  await mark(idle)
  await idle.evaluate(() => window.dispatchEvent(new Event('online')))
  await new Promise((r) => setTimeout(r, 2_000))
  assert.equal(await reloaded(idle), false, 'reloads only once for the same build')
  ok('an idle app reloads into a new version by itself, and only once')

  // A newer build while a link is live: no reload, a banner instead.
  const busy = await newPage(await browser.createBrowserContext())
  const file = makeFile(dir, 'keep.bin', 1024)
  await busy.goto(BASE)
  await (await busy.$('.dropzone input[type=file]')).uploadFile(file.path)
  await busy.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  await pretendNewVersion(busy, '99.0.0')
  await mark(busy)
  await busy.evaluate(() => window.dispatchEvent(new Event('online')))
  await busy.waitForSelector('.update-banner', { visible: true, timeout: 15_000 })
  await new Promise((r) => setTimeout(r, 2_000))
  assert.equal(await reloaded(busy), false, 'a live link is never cut off')
  assert.ok(await busy.$('.link-field'))
  // Leaving still asks first, since that ends the link.
  let asked = false
  busy.on('dialog', (dialog) => {
    asked = dialog.type() === 'beforeunload'
    void dialog.accept()
  })
  await busy.evaluate(() => document.querySelector('.update-banner__button').click())
  await busy.waitForFunction(() => window.__mark !== 1, { timeout: 15_000 })
  assert.ok(asked, 'the browser asked before ending the link')
  ok('with a live link it waits and shows a banner; Restart now asks, then reloads')

  assert.equal(await openSheet(page), null)

  // While the server answers 502 (nginx while the app restarts for an
  // update, or Cloudflare's 52x pages), the app still opens from its copy.
  // Only against a local server: the stand-in for nginx speaks plain HTTP.
  if (new URL(BASE).protocol !== 'http:') {
    console.log('  --  skipped: the server-error check runs against a local server only')
  } else {
    const door = await frontDoor()
    try {
      const restarting = await newPage(await browser.createBrowserContext())
      await restarting.goto(door.url)
      await restarting.waitForFunction(
        async () => (await navigator.serviceWorker?.ready) && (await caches.keys()).some((k) => k.startsWith('yourfile-shell-')),
        { timeout: 20_000 },
      )
      door.failing = true
      await restarting.reload()
      await restarting.waitForSelector('.dropzone', { timeout: 15_000 })
      assert.notEqual(await restarting.title(), '502 Bad Gateway')
      ok('when the server answers 502, as during an update, the app opens from its saved copy')
    } finally {
      door.close()
    }
  }
  console.log('  all app checks passed')
} finally {
  cleanup()
  await browser.close()
}

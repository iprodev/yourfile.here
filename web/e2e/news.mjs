// The site's announcements and statistics (lib/notify.ts, components/News.tsx),
// against a stand-in for NotifyCenter: banners (one meant for a list among
// them: there's no list), a toast that comes live, closing things, where, how
// large, how late and how long each shows, the offer of notifications on the
// first visit, the tags, and the statistics, which carry only the
// tab's name (never a link's code or key, never a device ID), events that
// carry the device's made-up ID for crediting and nothing else, and never
// start when the browser asks not to be tracked. The page's policy lets it reach the service and nothing else.
//
// Runs its own server (bin/yourfile-here, built by `make build`) with
// NOTIFY_URL and NOTIFY_KEY; skipped when there is none.
//
//   node e2e/news.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE as MAIN, clickText, launch, newPage, ok } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const ADDR = '127.0.0.1:18095'
const BASE = `http://${ADDR}`
// Made up, shaped like NotifyCenter's.
const KEY = 'pk_ExampleExampleExample1'

console.log('news')
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: runs its own server')
  process.exit(0)
}
if (!existsSync(BIN)) {
  console.log('  --  skipped: build the server first (make build)')
  process.exit(0)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (check, what, timeout = 10_000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) if (check()) return
  throw new Error(`waited for ${what}`)
}

// The stand-in: one inbox for everyone, the state of each item per device.
const item = (id, display, title, extra = {}) => ({
  id,
  display,
  level: 'info',
  title,
  html: '',
  text: '',
  locale: 'en',
  dir: 'ltr',
  imageUrl: '',
  url: '',
  actions: [],
  data: {},
  priority: 0,
  dismissible: true,
  inbox: display === 'inbox',
  appearance: {},
  createdAt: new Date().toISOString(),
  endsAt: null,
  ...extra,
})
const items = [
  item('b1', 'banner', 'Maintenance tonight', {
    level: 'warning',
    // What the service sends is already safe; the app keeps only safe tags all the same.
    html: '<p>From <strong>22:00</strong>. <a href="javascript:alert(1)">bad</a> <a href="https://example.com/status">status</a></p><script>window.ran = 1</script><img src="x" onerror="window.ran = 2">',
  }),
  item('i1', 'inbox', 'Version 9.9 is out', { html: '<p>Try it.</p>', url: 'https://example.com/v9' }),
]
const states = new Map()
const stateOf = (user, id) => {
  const key = `${user} ${id}`
  if (!states.has(key)) states.set(key, { seen: false, read: false, clicked: false, dismissed: false })
  return states.get(key)
}
const inboxAsked = []
const events = []
const collected = []
const subscribed = []
let refusedOnce = false
const unsubscribed = []
const opened = []
const streams = new Set()
// The service's key for web push: a P-256 public key, raw, in base64url.
const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .publicKey.export({ format: 'der', type: 'spki' })
  .subarray(-65)
  .toString('base64url')

const service = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*')
  res.setHeader('Access-Control-Allow-Headers', 'X-App-Key, If-None-Match, Content-Type')
  res.setHeader('Access-Control-Expose-Headers', 'ETag')
  if (req.method === 'OPTIONS') return res.writeHead(204).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const key = req.headers['x-app-key'] ?? url.searchParams.get('key')
  if (key !== KEY) return res.writeHead(401).end()
  if (url.pathname === '/v1/inbox') {
    const user = url.searchParams.get('user')
    inboxAsked.push(Object.fromEntries(url.searchParams))
    const list = items
      .map((it) => ({ ...it, state: { ...stateOf(user, it.id) } }))
      .filter((it) => !it.state.dismissed)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ items: list, unread: 0, pollAfter: 60, analytics: true }))
  }
  if (url.pathname === '/v1/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    res.write('event: ready\ndata: {}\n\n')
    streams.add(res)
    req.on('close', () => streams.delete(res))
    return
  }
  const sent = JSON.parse(body || '{}')
  if (url.pathname === '/v1/inbox/events') {
    for (const ev of sent.events ?? []) {
      events.push(ev)
      const s = stateOf(sent.user, ev.id)
      if (ev.type === 'seen') s.seen = true
      if (ev.type === 'read') s.seen = s.read = true
      if (ev.type === 'click') s.seen = s.read = s.clicked = true
      if (ev.type === 'dismiss') s.seen = s.dismissed = true
    }
    return res.writeHead(202).end('{}')
  }
  if (url.pathname === '/v1/push/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ webPush: { enabled: true, publicKey: vapid }, fcm: { enabled: false }, telegram: { enabled: false } }))
  }
  if (url.pathname === '/v1/push/subscriptions') {
    // The first one waits, as when many devices behind one address share the limit.
    if (!refusedOnce) {
      refusedOnce = true
      return res.writeHead(429, { 'Retry-After': '1' }).end(JSON.stringify({ error: { code: 'rate_limited', message: 'Too many registrations.' } }))
    }
    // As strict as the service before 1.7, which refused fields it didn't know.
    const unknown = Object.keys(sent.subscription ?? {}).filter((k) => k !== 'endpoint' && k !== 'keys')
    if (unknown.length) return res.writeHead(400).end(JSON.stringify({ error: { code: 'invalid_body', message: `unknown field "${unknown[0]}"` } }))
    subscribed.push(sent)
    return res.writeHead(201).end('{}')
  }
  if (url.pathname === '/v1/push/unsubscribe') {
    unsubscribed.push(sent)
    return res.writeHead(202).end('{}')
  }
  if (url.pathname === '/v1/push/opened') {
    opened.push(sent)
    return res.writeHead(202).end('{}')
  }
  if (url.pathname === '/v1/collect') {
    collected.push({ raw: body, ...sent })
    return res.writeHead(202).end('{"accepted":1}')
  }
  res.writeHead(404).end()
})
await new Promise((r) => service.listen(0, '127.0.0.1', r))
const SERVICE = `http://127.0.0.1:${service.address().port}`
const changed = () => {
  for (const s of streams) s.write('event: changed\ndata: {}\n\n')
}

const server = spawn(BIN, [], {
  env: { ...process.env, ADDR, ICE_SERVERS: '[]', NOTIFY_URL: SERVICE, NOTIFY_KEY: KEY },
  stdio: 'ignore',
})
const browser = await launch()
const views = () => collected.flatMap((c) => c.events ?? []).map((e) => e.path)
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) break
    } catch {
      if (i > 100) throw new Error('the server did not start')
      await sleep(100)
    }
  }

  // The site names its service, and its pages may reach it and nothing else.
  const config = await fetch(`${BASE}/api/notify`)
  assert.deepEqual(await config.json(), { server: SERVICE, key: KEY })
  const csp = (await fetch(BASE)).headers.get('content-security-policy')
  assert.match(csp, new RegExp(`connect-src 'self' ${SERVICE};`))
  assert.match(csp, new RegExp(`img-src 'self' data: blob: ${SERVICE};`))
  if (MAIN.startsWith('http://127.0.0.1') || MAIN.startsWith('http://localhost')) {
    const none = await fetch(`${MAIN}/api/notify`).catch(() => null)
    if (none) assert.equal(none.status, 204, 'a site without one says so')
  }
  ok('the site names its service; its pages may reach it')

  const page = await newPage(browser)
  page.on('dialog', (dialog) => dialog.dismiss())
  await page.goto(BASE)
  const banner = await page.waitForSelector('.news-banner--warning', { visible: true })
  assert.equal(await banner.$eval('.news-text__title', (el) => el.textContent), 'Maintenance tonight')
  assert.equal(await banner.$eval('strong', (el) => el.textContent), '22:00')
  const links = await banner.$$eval('a', (as) => as.map((a) => [a.textContent, a.getAttribute('href'), a.target]))
  assert.deepEqual(links, [['status', 'https://example.com/status', '_blank']], 'only the safe link is a link')
  assert.equal(await banner.$('script, img'), null)
  assert.equal(await page.evaluate(() => window.ran), undefined, 'nothing in it ran')
  const asked = inboxAsked.at(-1)
  assert.equal(asked.platform, 'web')
  assert.equal(asked.locale, 'en')
  assert.match(asked.user, /^anon-[0-9a-f]{24}$/)
  assert.ok(asked.version)
  assert.equal(asked.tags, 'linux', 'the kind of system, as a tag')
  ok('a banner, with its safe tags and links only, for a made-up device ID')

  // The first visit offers notifications, once; not now is not again.
  await page.waitForSelector('.news-offer ::-p-text(Get announcements as notifications?)', { visible: true })
  await clickText(page, 'Not now', '.news-offer')
  await page.waitForFunction(() => !document.querySelector('.news-offer'))
  assert.equal(await page.evaluate(() => localStorage.getItem('yourfile.push.asked')), '1')
  ok('the first visit offers notifications, once')

  // One meant for a list shows as a banner too, and is seen there.
  await page.waitForSelector('.news-banner ::-p-text(Version 9.9 is out)', { visible: true })
  await until(() => events.some((e) => e.id === 'i1' && e.type === 'seen'), 'the list one seen')
  assert.equal(await page.$('.news-bell, .news-list'), null, 'no bell, no list')
  ok('one meant for a list shows as a banner, and is seen')

  // A toast that comes while the page is open: shown once, and seen.
  items.push(item('t1', 'toast', 'Something new', { level: 'success', appearance: { duration: 3 } }))
  changed()
  await page.waitForSelector('.news-toast ::-p-text(Something new)', { visible: true })
  await until(() => events.some((e) => e.id === 't1' && e.type === 'seen'), 'the toast seen')
  await page.waitForFunction(() => !document.querySelector('.news-toast'), { timeout: 8_000 })
  ok('a toast comes live, is seen, and goes by itself')

  // Closing the banners.
  await page.click('.news-banner--warning .news-close')
  await until(() => events.some((e) => e.id === 'b1' && e.type === 'dismiss'), 'the banner closed')
  await page.click('.news-banner .news-close')
  await until(() => events.some((e) => e.id === 'i1' && e.type === 'dismiss'), 'the list one closed')
  await page.waitForFunction(() => !document.querySelector('.news-banner'))
  ok('banners close for good')

  // Where, how large, how late and how long: a small banner at the bottom; a
  // toast at the top start, two seconds late; a banner for two seconds, then
  // gone without being closed, and not shown again.
  items.push(
    item('bb', 'banner', 'Down below', { appearance: { position: 'bottom', size: 'small' } }),
    item('td', 'toast', 'A little later', { appearance: { position: 'top-start', delay: 2, duration: 0 } }),
    item('bt', 'banner', 'Just a moment', { appearance: { duration: 2 } }),
  )
  changed()
  await page.waitForSelector('.news-banners--bottom .news-banner--small ::-p-text(Down below)', { visible: true })
  await page.waitForSelector('.news-banner ::-p-text(Just a moment)', { visible: true })
  assert.equal(await page.$('.news-toast'), null, 'the late toast waits')
  const late = await page.waitForSelector('.news-toast ::-p-text(A little later)', { visible: true })
  assert.match(await late.evaluate((el) => el.closest('.news-toast').className), /news-toast--top.*news-toast--start/)
  await page.waitForFunction(() => !document.body.textContent.includes('Just a moment'), { timeout: 6_000 })
  assert.ok(!events.some((e) => e.id === 'bt' && e.type === 'dismiss'), 'its time ran out: not closed')
  await sleep(1000)
  assert.ok(await page.$('.news-toast ::-p-text(A little later)'), 'a toast with no time stays')
  await page.click('.news-toast .news-close')
  await page.reload()
  await page.waitForSelector('.news-banners--bottom ::-p-text(Down below)', { visible: true })
  await sleep(1000)
  assert.ok(!(await page.evaluate(() => document.body.textContent.includes('Just a moment'))), 'shown once')
  await page.click('.news-banners--bottom .news-close')
  ok('where, how large, how late and how long each shows')

  // Statistics: the tab's name, never an address; no device ID.
  await clickText(page, 'Nearby', '.app-nav')
  await until(() => views().includes('/nearby'), 'the Nearby tab counted')
  assert.ok(views().includes('/'), 'the first page counted')
  await page.goto(`${BASE}/abcde#k3y`)
  await until(() => views().includes('/receive'), 'a link counted')
  for (const c of collected) {
    if (c.events.some((e) => e.type === 'pageview')) assert.equal(c.user, undefined, 'no device ID with the page views')
    assert.ok(!c.raw.includes('abcde') && !c.raw.includes('k3y') && !c.raw.includes('#'), c.raw)
  }
  for (const q of inboxAsked) assert.ok(!JSON.stringify(q).includes('abcde'))
  ok('statistics name the tab, never a link or the device')

  // Notifications: turned on from This device, the browser subscribes and the
  // service hears of it; a push shows as a notification, even with no page
  // open; turned off, the service forgets the browser. (The browser's own push
  // service isn't reachable from a test: subscribing is stood in for.)
  const pusher = await newPage(browser)
  await browser.defaultBrowserContext().overridePermissions(BASE, ['notifications'])
  await pusher.evaluateOnNewDocument(() => {
    const sub = {
      endpoint: 'https://push.example/one',
      options: { applicationServerKey: null },
      // As Chrome's, with the expirationTime the service once refused.
      toJSON: () => ({ endpoint: 'https://push.example/one', expirationTime: null, keys: { p256dh: 'p', auth: 'a' } }),
      unsubscribe: async () => {
        window.subscribedNow = false
        return true
      },
    }
    PushManager.prototype.getSubscription = async () => (window.subscribedNow ? sub : null)
    PushManager.prototype.subscribe = async function (options) {
      sub.options.applicationServerKey = options.applicationServerKey.buffer
      window.subscribedNow = true
      return sub
    }
  })
  await pusher.goto(`${BASE}/#device`)
  await pusher.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready)
  await clickText(pusher, 'Show them as notifications')
  await until(() => subscribed.length === 1, 'the subscription told')
  assert.equal(subscribed[0].type, 'webpush')
  assert.equal(subscribed[0].subscription.endpoint, 'https://push.example/one')
  assert.match(subscribed[0].user, /^anon-[0-9a-f]{24}$/)
  assert.equal(subscribed[0].platform, 'web')
  assert.deepEqual(subscribed[0].tags, ['linux'])
  assert.equal(await pusher.$eval('.switch__input[role=switch]', (el) => el.checked), true)

  // A push, delivered to the page's service worker as the browser would.
  const cdp = await pusher.createCDPSession()
  const registrations = []
  cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations))
  await cdp.send('ServiceWorker.enable')
  await until(() => registrations.some((r) => r.scopeURL.startsWith(BASE)), 'the service worker seen')
  const registration = registrations.find((r) => r.scopeURL.startsWith(BASE))
  const payload = {
    nc: 1,
    id: 'p1',
    title: 'Back online',
    body: 'All is well again.',
    url: 'https://example.com/status',
    delivery: 'd1',
    track: { key: KEY, user: subscribed[0].user },
  }
  // A push can reach the worker before it's ready for one, and is then lost
  // (the browser's own push service would deliver it again): sent again
  // until it shows. Its tag keeps it to one notification.
  let shown = null
  for (let tries = 0; !shown && tries < 4; tries++) {
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin: BASE,
      registrationId: registration.registrationId,
      data: JSON.stringify(payload),
    })
    shown = await pusher
      .waitForFunction(
        () =>
          navigator.serviceWorker.ready
            .then((r) => r.getNotifications())
            .then((list) => list.find((n) => n.title === 'Back online') && list.map((n) => [n.title, n.body, n.tag])),
        { polling: 200, timeout: 5_000 },
      )
      .catch(() => null)
  }
  assert.ok(shown, 'the push shown')
  assert.deepEqual(await shown.jsonValue(), [['Back online', 'All is well again.', 'nc-p1']])
  assert.ok(refusedOnce, 'told to wait once')
  ok('turned on, the browser subscribes (again when told to wait), and a push shows as a notification')

  await clickText(pusher, 'Show them as notifications')
  await until(() => unsubscribed.length === 1, 'the service told to forget it')
  assert.equal(unsubscribed[0].endpoint, 'https://push.example/one')
  await pusher.close()
  ok('turned off, the service forgets this browser')

  // A look chosen is an event, with the device's made-up ID (for crediting
  // it to an announcement opened shortly before), apart from the page views.
  await page.goto(`${BASE}/#device`)
  assert.equal(await page.$('::-p-text(Count my visits)'), null, 'no switch for the statistics')
  await clickText(page, 'Dark')
  const dark = (c) => c.events.some((e) => e.name === 'appearance' && e.props?.appearance === 'dark')
  await until(() => collected.some(dark), 'the look counted')
  const chosen = collected.find(dark)
  assert.match(chosen.user, /^anon-[0-9a-f]{24}$/)
  assert.deepEqual(chosen.events, [{ type: 'event', name: 'appearance', props: { appearance: 'dark' } }])
  ok('a look chosen is an event, credited by the device and nothing else')

  // A browser that asks not to be tracked is never counted.
  const quiet = await browser.createBrowserContext()
  const careful = await newPage(quiet)
  await careful.evaluateOnNewDocument(() => Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true }))
  const counted = collected.length
  await careful.goto(BASE)
  await careful.waitForSelector('.news-banner', { visible: true })
  await clickText(careful, 'Nearby', '.app-nav')
  await sleep(2500)
  assert.equal(collected.length, counted, 'nothing from a browser that asks not to be tracked')
  await careful.goto(`${BASE}/#device`)
  await clickText(careful, 'Dark')
  await sleep(2500)
  assert.equal(collected.length, counted, 'nor its events')
  await quiet.close()
  ok('a browser asking not to be tracked is not counted')
} finally {
  await browser.close()
  server.kill('SIGKILL')
  for (const s of streams) s.destroy()
  service.close()
}

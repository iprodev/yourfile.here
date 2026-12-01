// The relay, with the production coturn settings (deploy/turnserver.conf):
// it answers TURN and ignores STUN, a direct connection never touches it, a
// connection that can't go direct switches to it by itself, and the link and
// nearby suites pass with every byte relayed. coturn runs with the limits the
// TURN container falls back to without its queue (each session reserves a
// 32nd of 800 Mbit/s), and production's 41 relay ports, so a change that
// makes connections hold more relay sessions than they should fails here.
//
// Runs its own coturn (needs `turnserver` installed) and server
// (bin/yourfile-here, built by `make build`); skipped when either is missing.
//
//   node e2e/relay.mjs
import assert from 'node:assert/strict'
import { execSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { existsSync, readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { clickText, downloadReceived, launch, makeFile, newPage, ok, qrPhoto, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const ADDR = '127.0.0.1:18093'
const BASE = `http://${ADDR}`

console.log('relay')
const PART = process.env.E2E_PART ?? 'all'
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: runs its own relay-only checks against its own coturn')
  process.exit(0)
}
const turnserver = (() => {
  try {
    return execSync('command -v turnserver', { shell: '/bin/sh' }).toString().trim()
  } catch {
    return ''
  }
})()
if (!turnserver || !existsSync(BIN)) {
  console.log(
    `  --  skipped: ${turnserver ? 'build the server first (make build)' : 'coturn (turnserver) is not installed; CI installs it and runs this suite (on a server running yourfile.here, leave coturn uninstalled: its service would take port 3478)'}`,
  )
  process.exit(0)
}

// The machine's own network address: browsers don't use loopback relay
// addresses, so the relay has to sit on a real interface.
const HOST =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'

const { dir, cleanup } = scratchDir()
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1'
const secret = randomBytes(16).toString('hex')
const turnLog = join(dir, 'turn.log')
const turn = spawn(
  'sh',
  [
    '-c',
    `exec "$0" "$@" > "${turnLog}" 2>&1`,
    turnserver,
    '-c',
    join(ROOT, 'deploy/turnserver.conf'),
    `--listening-ip=${HOST}`,
    `--relay-ip=${HOST}`,
    // Production relays only to public addresses; here both ends are this machine.
    `--allowed-peer-ip=${HOST}`,
    '--realm=e2e.local',
    `--static-auth-secret=${secret}`,
    '--min-port=49160',
    '--max-port=49200',
    '--max-bps=3125000',
    '--bps-capacity=100000000',
    `--pidfile=${join(dir, 'turn.pid')}`,
    '--verbose',
  ],
  { stdio: 'ignore' },
)
// The relay for transfers' extra lanes: a second coturn, as in production
// (deploy/turn-entrypoint.sh), on 3479 with relay ports of its own.
const laneLog = join(dir, 'lanes.log')
const laneTurn = spawn(
  'sh',
  [
    '-c',
    `exec "$0" "$@" > "${laneLog}" 2>&1`,
    turnserver,
    '-c',
    join(ROOT, 'deploy/turnserver.conf'),
    `--listening-ip=${HOST}`,
    `--relay-ip=${HOST}`,
    `--allowed-peer-ip=${HOST}`,
    '--listening-port=3479',
    '--no-tcp',
    '--realm=e2e.local',
    `--static-auth-secret=${secret}`,
    '--min-port=49300',
    '--max-port=49400',
    '--user-quota=16',
    '--max-bps=3125000',
    `--pidfile=${join(dir, 'lanes.pid')}`,
    '--verbose',
  ],
  { stdio: 'ignore' },
)
// Someone's own relay (This device → Advanced): a third coturn, with a
// username and password, as one would run on a network of one's own.
const ownLog = join(dir, 'own.log')
const ownTurn = spawn(
  'sh',
  [
    '-c',
    `exec "$0" "$@" > "${ownLog}" 2>&1`,
    turnserver,
    '-n',
    `--listening-ip=${HOST}`,
    `--relay-ip=${HOST}`,
    `--allowed-peer-ip=${HOST}`,
    '--listening-port=3490',
    '--no-tls',
    '--no-dtls',
    '--no-cli',
    '--lt-cred-mech',
    '--user=office:open-sesame',
    '--realm=own.local',
    // As production does (deploy/turnserver.conf): a line at a time, so the count below is current.
    '--log-file=stdout',
    '--min-port=49500',
    '--max-port=49540',
    `--pidfile=${join(dir, 'own.pid')}`,
    '--verbose',
  ],
  { stdio: 'ignore' },
)
const server = spawn(BIN, [], {
  env: {
    ...process.env,
    ADDR,
    ICE_SERVERS: '[]',
    TURN_URLS: `turn:${HOST}:3478?transport=udp,turn:${HOST}:3478?transport=tcp`,
    TURN_LANE_URLS: `turn:${HOST}:3479?transport=udp`,
    TURN_SECRET: secret,
  },
  stdio: 'ignore',
})
const countIn = (log) => (readFileSync(log, 'utf8').match(/ALLOCATE processed, success/g) ?? []).length
const allocations = () => countIn(turnLog)
const laneAllocations = () => countIn(laneLog)
const ownAllocations = () => countIn(ownLog)
/** coturn writes its log a moment later: waits up to 10 s for it to say so. */
async function logged(said) {
  for (let i = 0; i < 100 && !said(); i++) await new Promise((r) => setTimeout(r, 100))
}

/** Sends one STUN-format request to coturn; resolves with the answer's message type, or null. */
function ask(type, attrs = Buffer.alloc(0)) {
  return new Promise((resolve) => {
    const socket = createSocket('udp4')
    const head = Buffer.alloc(20)
    head.writeUInt16BE(type, 0)
    head.writeUInt16BE(attrs.length, 2)
    head.writeUInt32BE(0x2112a442, 4)
    randomBytes(12).copy(head, 8)
    const timer = setTimeout(() => {
      socket.close()
      resolve(null)
    }, 1500)
    socket.on('message', (msg) => {
      clearTimeout(timer)
      socket.close()
      resolve(msg.subarray(8, 20).equals(head.subarray(8, 20)) ? msg.readUInt16BE(0) : -1)
    })
    socket.send(Buffer.concat([head, attrs]), 3478, HOST)
  })
}

const browser = await launch()
try {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok && (await ask(0x0003)) !== null) break
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100))
  }

  // E2E_PART: "checks" leaves out the relay-only run of the link and nearby
  // suites (4), "relay-only" runs only that; CI runs the two in parallel jobs.
  if (PART !== 'relay-only') {
    // 1. TURN only: no answer to STUN (what reflection attacks need), and a
    //    request for a relay without credentials gets "401", which is also
    //    what `./yourfile doctor` checks.
    assert.equal(await ask(0x0001), null, 'coturn answered a STUN binding request')
    const udp = Buffer.from([0x00, 0x19, 0x00, 0x04, 17, 0, 0, 0]) // REQUESTED-TRANSPORT: UDP
    assert.equal(await ask(0x0003, udp), 0x0113)
    ok('coturn ignores STUN and asks for credentials for TURN')

    async function transfer(label, directBlocked, { on = browser, retry = false, allow = false } = {}) {
      const pages = []
      for (const name of [`${label} A`, `${label} B`]) {
        const page = await newPage(await on.createBrowserContext(), { name })
        if (retry) await page.setUserAgent(IPHONE)
        if (directBlocked) {
          // Only relay addresses get through, as between two strict NATs.
          await page.evaluateOnNewDocument(() => {
            const direct = / typ (host|srflx|prflx)/
            const add = RTCPeerConnection.prototype.addIceCandidate
            RTCPeerConnection.prototype.addIceCandidate = function (c) {
              return c && direct.test(c.candidate ?? '') ? Promise.resolve() : add.call(this, c)
            }
            const setRemote = RTCPeerConnection.prototype.setRemoteDescription
            RTCPeerConnection.prototype.setRemoteDescription = function (d) {
              const sdp = d?.sdp?.replace(/^a=candidate:.* typ (host|srflx|prflx).*\r\n/gm, '')
              return setRemote.call(this, d && { type: d.type, sdp })
            }
          })
        }
        await page.goto(`${BASE}/#nearby`)
        pages.push(page)
      }
      const [a, b] = pages
      const before = allocations()
      const lanesBefore = laneAllocations()
      const tile = await (await a.waitForSelector(`.device ::-p-text(${label} B)`, { timeout: 15_000 })).evaluateHandle(
        (n) => n.closest('.device'),
      )
      // Through the relay it takes a few seconds, long enough to read its notice.
      const file = makeFile(dir, `${label}.bin`, allow ? 120_000_000 : retry ? 40_000_000 : directBlocked ? 30_000_000 : 2_000_000)
      const t0 = Date.now()
      await (await tile.$('input[type=file]')).uploadFile(file.path)
      await b.waitForSelector('dialog.incoming[open]', { timeout: 45_000 })
      const seconds = (Date.now() - t0) / 1000
      await clickText(b, 'Accept', 'dialog.incoming[open]')
      let noticed = false
      let shown = []
      if (allow) {
        // Both screens offer it. The sender allows it: its later connections
        // show real addresses (this one can't change; see allowWouldHelp).
        await a.bringToFront()
        await a.waitForSelector('.detour ::-p-text(Allow the camera)', { timeout: 20_000 })
        await b.waitForSelector('dialog.incoming[open] .detour ::-p-text(Allow the camera)', { timeout: 20_000 })
        await a.browserContext().overridePermissions(BASE, ['camera'])
        await clickText(a, 'Allow the camera', '.detour')
        await a.waitForSelector('.detour ::-p-text(From the next transfer on)', { timeout: 10_000 })
        shown = await a.evaluate(async () => {
          const pc = new RTCPeerConnection()
          pc.createDataChannel('probe')
          const hosts = []
          pc.onicecandidate = (e) => e.candidate && / typ host/.test(e.candidate.candidate) && hosts.push(e.candidate.address)
          await pc.setLocalDescription(await pc.createOffer())
          await new Promise((r) => setTimeout(r, 1500))
          pc.close()
          return hosts
        })
        await b.bringToFront()
      } else if (retry) {
        // The sender tries again with its local addresses, in the middle of it.
        await a.bringToFront()
        // Allowed only now: a page that may use the camera shows its addresses from the start.
        await a.browserContext().overridePermissions(BASE, ['camera'])
        await clickText(a, 'Try a direct connection', '.detour')
        await a.waitForSelector('.detour ::-p-text(Trying…)', { timeout: 15_000 })
        await b.bringToFront()
      } else if (directBlocked) {
        // Two devices on one network that don't go directly: while it arrives,
        // the notice says so.
        await b.waitForSelector('dialog.incoming[open] .detour ::-p-text(through the relay)', { timeout: 10_000 })
        noticed = true
      }
      assert.equal(sha256(await downloadReceived(b)), file.sha)
      const relaySessions = allocations() - before
      const laneSessions = laneAllocations() - lanesBefore
      for (const page of pages) await page.close()
      return { seconds, relaySessions, laneSessions, noticed, shown }
    }

    // 2. A direct connection never takes a relay session.
    const direct = await transfer('Direct', false)
    assert.equal(direct.relaySessions, 0)
    assert.equal(direct.laneSessions, 0)
    ok('a direct transfer arrived and opened no relay session, and no lanes')

    // 3. When direct can't work, the relay comes in after a few seconds, and
    //    the transfer opens extra lanes through the lanes' own relay.
    const relayed = await transfer('Relayed', true)
    assert.ok(relayed.relaySessions > 0, 'no relay session opened')
    assert.ok(relayed.noticed)
    ok(`with direct blocked it switched to the relay and arrived intact (asked after ${relayed.seconds.toFixed(1)} s)`)
    assert.ok(relayed.laneSessions >= 2, `${relayed.laneSessions} lane relay sessions`)
    ok(`it also sent over extra lanes (${relayed.laneSessions} sessions on the lanes' relay), and the file arrived intact`)

    // 3b. Safari on an iPhone hides its local addresses behind .local names, and
    //     can try again with them: the camera turns on for a moment (which makes
    //     WebKit show them on existing connections too) and ICE restarts. Here
    //     Chrome, hiding its addresses and calling itself an iPhone, checks that
    //     the transfer carries on through that restart.
    const hiding = await puppeteer.launch({
      executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
      headless: true,
      args: ['--no-sandbox', '--use-fake-device-for-media-stream'],
    })
    try {
      await transfer('Retried', true, { on: hiding, retry: true })
      ok('Try a direct connection restarts ICE in the middle of a transfer, and the file still arrives intact')

      // 3c. Chrome decides whether to show local addresses when a connection is
      //     made, so there both screens offer Allow the camera instead; once
      //     allowed, the next connection shows them, and this transfer goes on.
      const allowed = await transfer('Allowed', true, { on: hiding, allow: true })
      assert.ok(allowed.shown.length > 0 && allowed.shown.every((h) => !h.endsWith('.local')), allowed.shown.join(' '))
      ok(`in Chrome both screens offer Allow the camera; after it, a new connection shows its address (${allowed.shown[0]}), and the file arrived intact`)
    } finally {
      await hiding.close()
    }

    // 5. A relay of one's own, set in This device → Advanced.
    const typeInto = (page, selector, value) =>
      page.$eval(
        selector,
        (el, v) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
          el.dispatchEvent(new Event('input', { bubbles: true }))
        },
        value,
      )
    const press = (page, text) =>
      page.$$eval(
        '.advanced button',
        (buttons, t) => {
          const button = buttons.find((b) => b.textContent.trim() === t)
          if (!button) throw new Error(`no ${t} button`)
          button.click()
        },
        text,
      )
    const checked = (page, text) =>
      page.waitForFunction((t) => document.querySelector('.advanced__check')?.textContent.includes(t), { timeout: 20_000 }, text)
    async function advanced(page) {
      await page.goto(`${BASE}/#device`)
      await page.waitForSelector('.advanced__summary')
      await page.$eval('.advanced', (d) => {
        d.open = true
      })
    }

    const owner = await newPage(await browser.createBrowserContext(), { name: 'Own A' })
    await advanced(owner)
    const yourturn = await owner.$eval('.advanced__body', (n) => n.querySelector('a[href="https://github.com/iprodev/YourTURN"]')?.textContent)
    assert.equal(yourturn, 'YourTURN', 'no way to get a relay of one’s own')
    await typeInto(owner, '#relay-address', `turn:${HOST}:3490`)
    await typeInto(owner, '#relay-username', 'office')
    await typeInto(owner, '#relay-password', 'wrong')
    await press(owner, 'Test')
    await checked(owner, 'turned down this username or password')
    await typeInto(owner, '#relay-password', 'open-sesame')
    await press(owner, 'Test')
    await checked(owner, 'It works.')
    await typeInto(owner, '#relay-address', `turn:${HOST}:3999`)
    await press(owner, 'Test')
    await checked(owner, 'Couldn’t reach the relay')
    await typeInto(owner, '#relay-address', 'http://example.com')
    await press(owner, 'Test')
    await checked(owner, 'starting with turn: or turns:')
    ok('Test says whether one’s own relay works, turns down the password, can’t be reached, or isn’t a relay address')

    // Saved instead of ours, on the sending device only, which can't be
    // reached directly: the transfer goes through it, and never through ours.
    await typeInto(owner, '#relay-address', `turn:${HOST}:3490`)
    await owner.select('#relay-use', 'instead')
    await owner.$eval('.advanced button[type=submit]', (b) => b.click())
    await owner.waitForSelector('.advanced .notice--live')
    assert.equal(await owner.$('.advanced a[href*="YourTURN"]'), null, 'still offers a relay once there is one')
    const setup = await (async () => {
      await press(owner, 'QR code')
      return owner.$eval('.advanced .qr svg', (svg) => svg.dataset.code)
    })()
    await owner.evaluateOnNewDocument(() => {
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = function (config = {}) {
        return new Native({ ...config, iceTransportPolicy: 'relay' })
      }
      window.RTCPeerConnection.prototype = Native.prototype
      window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native)
    })
    await owner.goto(`${BASE}/#nearby`)
    // A new document, for the line above to take effect (#device to #nearby isn't one).
    await owner.reload()
    const other = await newPage(await browser.createBrowserContext(), { name: 'Own B' })
    await other.goto(`${BASE}/#nearby`)
    const [siteBefore, lanesBefore, ownBefore] = [allocations(), laneAllocations(), ownAllocations()]
    const tile = await (await owner.waitForSelector('.device ::-p-text(Own B)', { timeout: 15_000 })).evaluateHandle((n) =>
      n.closest('.device'),
    )
    const file = makeFile(dir, 'own.bin', 5_000_000)
    await (await tile.$('input[type=file]')).uploadFile(file.path)
    await other.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
    await clickText(other, 'Accept', 'dialog.incoming[open]')
    let detour = false
    const watch = setInterval(async () => {
      detour ||= (await owner.$('.nearby .detour').catch(() => null)) !== null
    }, 100)
    try {
      assert.equal(sha256(await downloadReceived(other)), file.sha)
    } finally {
      clearInterval(watch)
    }
    await logged(() => ownAllocations() > ownBefore)
    assert.ok(ownAllocations() > ownBefore, 'nothing went through one’s own relay')
    assert.equal(allocations() - siteBefore, 0, 'it used our relay too')
    assert.equal(laneAllocations() - lanesBefore, 0, 'it used our lanes’ relay')
    ok('with one’s own relay set instead of ours, on the sending side only, a transfer that can’t go directly went through it, and never through ours')
    // One's own relay on the network the two devices share keeps the data on it: not a detour.
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(HOST)) {
      assert.equal(detour, false, 'the sender said it isn’t going directly')
      ok('and since that relay is on the devices’ own network, the sender doesn’t call it a detour')
    }
    await other.close()

    // The setup link carries it to another device, once that device says yes.
    const third = await newPage(await browser.createBrowserContext(), { name: 'Own C' })
    assert.match(setup, /\/#device\/relay=[A-Za-z0-9_-]+$/)
    await third.goto(setup)
    await third.waitForSelector('.advanced__offer')
    const offer = await third.$eval('.advanced__offer', (n) => n.textContent)
    assert.ok(offer.includes(`turn:${HOST}:3490`), offer)
    assert.ok(offer.includes('uses yours, never ours'), `the offer doesn’t say how it’s used: ${offer}`)
    assert.equal(await third.evaluate(() => localStorage.getItem('yourfile.relay')), null, 'saved before the yes')
    const beforeYes = ownAllocations()
    await press(third, 'Use it')
    await third.waitForFunction(() => location.hash === '#device')
    const kept = JSON.parse(await third.evaluate(() => localStorage.getItem('yourfile.relay')))
    assert.deepEqual(kept, { urls: [`turn:${HOST}:3490`], username: 'office', credential: 'open-sesame', use: 'instead' })
    // Tested at once: whether this device reaches it is known before a transfer needs it.
    await checked(third, 'It works.')
    await logged(() => ownAllocations() > beforeYes)
    ok('its setup link adds the same relay on another device, after asking how it’s used, and tests it there')

    // Inside the app, without opening the link: an app on an iPhone's Home
    // Screen keeps its storage apart from Safari, where the link would open.
    const inApp = await newPage(await browser.createBrowserContext(), { name: 'Own E' })
    const offerShown = (page) => page.waitForSelector('.advanced__offer', { timeout: 20_000 })
    const noOffer = (page) => page.waitForFunction(() => !document.querySelector('.advanced__offer'))
    await advanced(inApp)
    // Pasted into the address: offered as if opened, and the field stays as it was.
    await typeInto(inApp, '#relay-address', setup)
    await offerShown(inApp)
    assert.equal(await inApp.$eval('#relay-address', (el) => el.value), '')
    await press(inApp, 'Cancel')
    await noOffer(inApp)
    // Scanned from a picture: anything else says so, the setup code is offered.
    await press(inApp, 'Scan a setup code')
    const photo = await inApp.waitForSelector('dialog.scan-setup[open] .offline__photo input')
    const [ink, paper] = await inApp.$eval('dialog.scan-setup[open] .modal__actions button', (b) => {
      const style = getComputedStyle(b)
      return [style.color, style.backgroundColor]
    })
    assert.notEqual(ink, paper, 'the sheet’s buttons are blank')
    await photo.uploadFile(qrPhoto(join(dir, 'not-setup.png'), `${BASE}/abc123`))
    await inApp.waitForSelector('dialog.scan-setup[open] ::-p-text(isn’t a setup code for a relay)', { timeout: 45_000 })
    await photo.uploadFile(qrPhoto(join(dir, 'setup.png'), setup))
    await offerShown(inApp)
    await inApp.waitForFunction(() => !document.querySelector('dialog.scan-setup[open]'))
    await press(inApp, 'Cancel')
    await noOffer(inApp)
    // Scan QR on the Home tab takes it too, and opens This device with it.
    await inApp.goto(BASE)
    await clickText(inApp, 'Scan QR', '.tiles')
    const homePhoto = await inApp.waitForSelector('dialog.scan-link[open] .offline__photo input')
    await homePhoto.uploadFile(join(dir, 'setup.png'))
    await offerShown(inApp)
    assert.match(await inApp.evaluate(() => location.hash), /^#device\/relay=/)
    await press(inApp, 'Cancel')
    ok('a setup code is offered when scanned inside the app (This device or Scan QR), or pasted into the address')

    // Opened while the app is already open (on a phone, the link goes to the
    // open app): only the part after the # changes, so nothing reloads, even
    // when the app was opened from its icon (/?source=app).
    await inApp.goto(`${BASE}/?source=app#nearby`)
    await inApp.waitForSelector('.app-nav')
    assert.equal(await inApp.evaluate(() => location.search), '', 'the address keeps ?source=app')
    await inApp.evaluate(() => {
      window.__stayed = true
    })
    await inApp.goto(setup)
    await offerShown(inApp)
    assert.equal(await inApp.evaluate(() => window.__stayed), true, 'the app reloaded')
    await press(inApp, 'Cancel')

    // Two windows of the app (the installed app and a tab, sharing storage):
    // saved in one, the other shows it at once.
    const appWindow = await newPage(inApp.browserContext())
    await advanced(appWindow)
    const tab = await newPage(inApp.browserContext())
    await tab.goto(setup)
    await offerShown(tab)
    const beforeTab = ownAllocations()
    await press(tab, 'Use it')
    await checked(tab, 'It works.')
    await logged(() => ownAllocations() > beforeTab)
    await appWindow.waitForFunction((address) => document.querySelector('#relay-address')?.value === address, {}, `turn:${HOST}:3490`)
    await appWindow.waitForSelector('.advanced ::-p-text(Copy setup link)')
    assert.equal(await appWindow.$eval('#relay-use', (select) => select.value), 'instead')
    ok('opened while the app is open, it’s offered without a reload; saved in one window, the others show it at once')
    await inApp.browserContext().close()
    await owner.close()

    // Always: everything through it, though a direct connection would work,
    // and the other device never gets this one's addresses.
    await advanced(third)
    await third.select('#relay-use', 'always')
    await third.$eval('.advanced button[type=submit]', (b) => b.click())
    await third.waitForSelector('.advanced .notice--live')
    await third.goto(`${BASE}/#nearby`)
    await third.reload()
    const fourth = await newPage(await browser.createBrowserContext(), { name: 'Own D' })
    const offered = []
    await fourth.evaluateOnNewDocument(() => {
      // What the other side offers, as this one hears it.
      window.__heard = []
      const add = RTCPeerConnection.prototype.addIceCandidate
      RTCPeerConnection.prototype.addIceCandidate = function (c) {
        if (c?.candidate) window.__heard.push(c.candidate)
        return add.call(this, c)
      }
      const setRemote = RTCPeerConnection.prototype.setRemoteDescription
      RTCPeerConnection.prototype.setRemoteDescription = function (d) {
        for (const line of d?.sdp?.match(/^a=candidate:.*$/gm) ?? []) window.__heard.push(line)
        return setRemote.call(this, d)
      }
    })
    await fourth.goto(`${BASE}/#nearby`)
    const [siteAlways, ownAlways] = [allocations(), ownAllocations()]
    const tile4 = await (await third.waitForSelector('.device ::-p-text(Own D)', { timeout: 15_000 })).evaluateHandle((n) =>
      n.closest('.device'),
    )
    const file4 = makeFile(dir, 'always.bin', 3_000_000)
    await (await tile4.$('input[type=file]')).uploadFile(file4.path)
    await fourth.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
    await clickText(fourth, 'Accept', 'dialog.incoming[open]')
    assert.equal(sha256(await downloadReceived(fourth)), file4.sha)
    offered.push(...(await fourth.evaluate(() => window.__heard)))
    await logged(() => ownAllocations() > ownAlways)
    assert.ok(ownAllocations() > ownAlways, 'it didn’t go through one’s own relay')
    assert.equal(allocations() - siteAlways, 0, 'it used our relay')
    assert.ok(offered.length > 0 && offered.every((c) => / typ relay/.test(c)), `the other side heard: ${offered.join(' | ')}`)
    ok('set to always, everything goes through it though a direct connection would work, and the other device hears only relay addresses')
    await third.close()
    await fourth.close()

    // Alongside ours, on both devices (one setup link), with one that can't
    // go directly: a transfer big enough for extra lanes sends them the way
    // the main connection goes, through that relay, never through ours.
    const alongside = { urls: [`turn:${HOST}:3490`], username: 'office', credential: 'open-sesame', use: 'alongside' }
    const both = []
    for (const name of ['Own F', 'Own G']) {
      const page = await newPage(await browser.createBrowserContext(), { name })
      await page.evaluateOnNewDocument((relay, onlyRelay) => {
        localStorage.setItem('yourfile.relay', relay)
        if (!onlyRelay) return
        const Native = window.RTCPeerConnection
        window.RTCPeerConnection = function (config = {}) {
          return new Native({ ...config, iceTransportPolicy: 'relay' })
        }
        window.RTCPeerConnection.prototype = Native.prototype
        window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native)
      }, JSON.stringify(alongside), both.length === 0)
      await page.goto(`${BASE}/#nearby`)
      both.push(page)
    }
    const [fifth, sixth] = both
    const [siteSide, lanesSide, ownSide] = [allocations(), laneAllocations(), ownAllocations()]
    const tile5 = await (await fifth.waitForSelector('.device ::-p-text(Own G)', { timeout: 15_000 })).evaluateHandle((n) =>
      n.closest('.device'),
    )
    const file5 = makeFile(dir, 'alongside.bin', 60_000_000)
    await (await tile5.$('input[type=file]')).uploadFile(file5.path)
    await sixth.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
    await clickText(sixth, 'Accept', 'dialog.incoming[open]')
    assert.equal(sha256(await downloadReceived(sixth)), file5.sha)
    await logged(() => ownAllocations() > ownSide)
    // Each side's main connection takes a session on it; with lanes, each lane on each side one more.
    const ownSessions = ownAllocations() - ownSide
    const laned = !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(HOST)
    if (laned) assert.ok(ownSessions >= 4, `no lanes through one’s own relay (${ownSessions} sessions on it)`)
    assert.equal(allocations() - siteSide, 0, 'it used our relay')
    assert.equal(laneAllocations() - lanesSide, 0, 'its lanes used our lanes’ relay')
    ok(
      laned
        ? `alongside ours, a transfer through one’s own relay sends its lanes that way too (${ownSessions} sessions), never through ours`
        : 'alongside ours, a transfer through one’s own relay on the devices’ network stays there, and never goes through ours',
    )
    await fifth.close()
    await sixth.close()
  }

  // 4. The whole link and nearby suites, every byte through the relay.
  for (const suite of PART === 'checks' ? [] : ['link', 'nearby']) {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL(`./${suite}.mjs`, import.meta.url))], {
      env: { ...process.env, FORCE_RELAY: '1', BASE_URL: BASE },
      encoding: 'utf8',
      timeout: 600_000,
    })
    const passed = (run.stdout.match(/^ {2}ok /gm) ?? []).length
    if (run.status !== 0) {
      process.stdout.write(run.stdout + run.stderr)
      throw new Error(`${suite} suite failed relay-only`)
    }
    ok(`the ${suite} suite passed relay-only (${passed} checks)`)
  }
} finally {
  await browser.close()
  server.kill('SIGKILL')
  turn.kill('SIGKILL')
  laneTurn.kill('SIGKILL')
  ownTurn.kill('SIGKILL')
  for (const pid of ['turn.pid', 'lanes.pid', 'own.pid']) {
    try {
      process.kill(+readFileSync(join(dir, pid), 'utf8'), 'SIGKILL')
    } catch {
      // already gone
    }
  }
  cleanup()
}

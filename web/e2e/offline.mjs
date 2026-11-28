// Losing the server: a transfer under way finishes and its device stays on
// screen, and two devices connect offline by scanning each other's QR code
// (one through a fake camera that shows whatever code we draw into it, the
// other from a photo). Then Scan QR on the Home tab, with the same camera.
//
// Runs its own server (bin/yourfile-here, built by `make build`) so it can
// stop it halfway through.
//
//   node e2e/offline.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { encode } from 'uqr'
import { clickText, downloadReceived, makeFile, newPage, ok, plain, scratchDir, sha256 } from './helpers.mjs'

const BIN = fileURLToPath(new URL('../../bin/yourfile-here', import.meta.url))
const ADDR = '127.0.0.1:18091'
const BASE = `http://${ADDR}`
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'

console.log('offline')
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: devices connected offline never use the relay')
  process.exit(0)
}
if (!existsSync(BIN)) {
  console.log('  --  skipped: build the server first (make build)')
  process.exit(0)
}

const tile = (page, name) =>
  page.waitForSelector(`.device ::-p-text(${name})`, { timeout: 15_000 }).then((el) =>
    el.evaluateHandle((n) => n.closest('.device')),
  )

async function waitStatus(page, name, pattern, timeout = 60_000) {
  await page.waitForFunction(
    (n, source) => {
      const t = [...document.querySelectorAll('.device')].find((d) => d.querySelector('.device__name')?.textContent === n)
      return t && new RegExp(source).test(t.querySelector('.device__status').textContent)
    },
    { timeout },
    name,
    pattern.source,
  )
}

const tiles = (page) => page.$$eval('.device__name', (els) => els.map((e) => e.textContent))

/** Draws a QR code (or, for null, nothing) into the fake camera's video file (a still YUV 4:2:0 frame). */
function showToCamera(file, text) {
  const W = 640
  const H = 480
  const qr = text === null ? { size: 1, data: [[false]] } : encode(text, { ecc: 'M', border: 4 })
  const px = Math.floor(400 / qr.size)
  const x0 = Math.floor((W - qr.size * px) / 2)
  const y0 = Math.floor((H - qr.size * px) / 2)
  const y = Buffer.alloc(W * H, 200)
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      const v = qr.data[r][c] ? 16 : 235
      for (let dy = 0; dy < px; dy++) y.fill(v, (y0 + r * px + dy) * W + x0 + c * px, (y0 + r * px + dy) * W + x0 + (c + 1) * px)
    }
  }
  const chroma = Buffer.alloc((W / 2) * (H / 2) * 2, 128)
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, chroma])
  writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), frame, frame]))
}

/** A QR code (or, for null, nothing) as a greyscale PNG, like a photo of the other screen. */
function qrPhoto(file, text) {
  const qr =
    text === null
      ? { size: 30, data: Array.from({ length: 30 }, () => Array(30).fill(false)) }
      : encode(text, { ecc: 'M', border: 4 })
  const px = 10
  const size = qr.size * px
  const rows = Buffer.alloc((size + 1) * size)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) rows[y * (size + 1) + 1 + x] = qr.data[(y / px) | 0][(x / px) | 0] ? 0 : 255
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length)
    head.write(type, 4)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])))
    return Buffer.concat([head, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth; colour type 0 (grey), the rest 0
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  writeFileSync(file, png)
  return file
}

function startServer() {
  const proc = spawn(BIN, [], { env: { ...process.env, ADDR, ICE_SERVERS: '[]' }, stdio: 'ignore' })
  return proc
}

async function waitHealthy() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server did not start')
}

const { dir, cleanup } = scratchDir()
const camera = join(dir, 'camera.y4m')
showToCamera(camera, 'nothing yet')
let server = startServer()
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${camera}`,
  ],
})

try {
  await waitHealthy()
  const alpha = await newPage(await browser.createBrowserContext(), { name: 'Alpha Fox' })
  // Counts the connections the page makes.
  await alpha.evaluateOnNewDocument(() => {
    const Native = window.RTCPeerConnection
    window.__connections = 0
    window.RTCPeerConnection = function (config) {
      window.__connections++
      return new Native(config)
    }
    window.RTCPeerConnection.prototype = Native.prototype
  })
  const beta = await newPage(await browser.createBrowserContext(), { name: 'Beta Owl' })
  // What can happen on phones: the first messages a device sends as the link
  // opens get lost. The link has to recover by itself.
  await beta.evaluateOnNewDocument(() => {
    const send = RTCDataChannel.prototype.send
    let dropped = 0
    RTCDataChannel.prototype.send = function (data) {
      if (this.label === 'yourfile-offline' && dropped < 2) {
        dropped++
        return
      }
      return send.call(this, data)
    }
  })
  await alpha.goto(`${BASE}/#nearby`)
  await beta.goto(`${BASE}/#nearby`)
  await tile(alpha, 'Beta Owl')
  await tile(beta, 'Alpha Fox')

  // 1. The server goes away in the middle of a transfer.
  const big = makeFile(dir, 'big.bin', 40_000_000)
  await (await (await tile(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(big.path)
  await beta.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  // The sender sees how fast it goes, how long is left, and which way the data travels.
  await waitStatus(
    alpha,
    'Beta Owl',
    /^Sending \d+%, .* (KB|MB)\/s, \d+ (s|min) left, (on your network|over the internet|through the relay)$/,
  )
  server.kill('SIGKILL')
  await alpha.waitForSelector('.chip__dot--offline', { timeout: 15_000 })
  assert.deepEqual(await tiles(alpha), ['Beta Owl'])
  ok('with the server gone, the device being sent to stays on screen')
  await waitStatus(alpha, 'Beta Owl', /^Sent$/, 120_000)
  const bytes = await downloadReceived(beta)
  const got = { size: bytes.length, sha: sha256(bytes) }
  assert.deepEqual(got, { size: big.size, sha: big.sha })
  ok('and the transfer finished intact')
  await clickText(beta, 'Close', 'dialog.incoming[open]')
  // Once it's done, a device the server can't vouch for any more goes.
  await alpha.waitForFunction(() => document.querySelectorAll('.device').length === 0, { timeout: 15_000 })
  await alpha.waitForSelector('::-p-text(You’re offline)')
  ok('then it leaves, and the page says it’s offline')

  // 2. Connect offline: Alpha shows a code, Beta scans it and shows its reply, Alpha scans that.
  await alpha.click('.choice--card')
  await clickText(alpha, 'Show my code', 'dialog.offline[open]')
  await alpha.waitForSelector('dialog.offline[open] .qr svg', { timeout: 10_000 })
  const invite = await alpha.$eval('dialog.offline[open] .qr svg', (el) => el.dataset.code)
  assert.match(invite, /^YF1\|o\|/)
  assert.ok(invite.length < 220, `invitation is ${invite.length} characters`)

  showToCamera(camera, invite)
  await beta.click('.choice--card')
  await clickText(beta, 'Scan a code', 'dialog.offline[open]')
  await beta.waitForSelector('dialog.offline[open] .qr svg', { timeout: 20_000 })
  const answer = await beta.$eval('dialog.offline[open] .qr svg', (el) => el.dataset.code)
  assert.match(answer, /^YF1\|a\|/)
  ok(`the second device scanned the code with its camera (${invite.length} characters)`)

  // The camera sees no code, so what it reads can't replace what the photos say.
  showToCamera(camera, null)
  await clickText(alpha, 'Scan their code', 'dialog.offline[open]')
  const photo = await alpha.waitForSelector('dialog.offline[open] .offline__photo input')
  // A picture with no code in it says so.
  await photo.uploadFile(qrPhoto(join(dir, 'blank.png'), null))
  // Searching a whole photo for a code takes a while on a slow machine.
  await alpha.waitForSelector('dialog.offline[open] ::-p-text(No QR code found)', { timeout: 45_000 })
  await photo.uploadFile(qrPhoto(join(dir, 'reply.png'), answer))
  // Names sit in Unicode isolates, so a Persian name can't reorder the sentence.
  await alpha.waitForSelector('dialog.offline[open] ::-p-text(Connected to \u2068Beta Owl\u2069)', { timeout: 20_000 })
  await beta.waitForSelector('dialog.offline[open] ::-p-text(Connected to \u2068Alpha Fox\u2069)', { timeout: 20_000 })
  ok('and the first read the reply from a photo: connected, with no server, though the first messages were lost')
  // The dialog says how the two reach each other.
  await alpha.waitForSelector('dialog.offline[open] ::-p-text(straight across your network)', { timeout: 15_000 })
  ok('it says the connection goes straight across the network')
  await clickText(alpha, 'Done', 'dialog.offline[open]')
  await clickText(beta, 'Done', 'dialog.offline[open]')

  const onAlpha = await tile(alpha, 'Beta Owl')
  assert.equal(await onAlpha.$eval('.device__status', (el) => el.textContent), 'Connected offline')

  // 3. A transfer over the offline link: same request, same matching code,
  // on a new channel of the link's own connection rather than a new one.
  const connections = await alpha.evaluate(() => window.__connections)
  const small = makeFile(dir, 'notes.txt', 300_000)
  await (await onAlpha.$('input[type=file]')).uploadFile(small.path)
  await beta.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  assert.equal(
    plain(await beta.$eval('dialog.incoming[open] .modal__title', (el) => el.textContent)),
    'Alpha Fox wants to send you a file',
  )
  const betaCode = await beta.$eval('dialog.incoming[open] .code', (el) => el.textContent)
  await waitStatus(alpha, 'Beta Owl', /code \d{3} \d{3}/)
  const alphaCode = (await (await tile(alpha, 'Beta Owl')).$eval('.device__status', (el) => el.textContent)).match(
    /\d{3} \d{3}/,
  )[0]
  assert.equal(alphaCode, betaCode)
  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  assert.equal(sha256(await downloadReceived(beta)), small.sha)
  await waitStatus(alpha, 'Beta Owl', /^Sent$/)
  ok(`a file went across the offline link intact, both screens showing ${betaCode}`)
  await clickText(beta, 'Close', 'dialog.incoming[open]')

  // And a second transfer, a message, on another channel of the same connection.
  await waitStatus(alpha, 'Beta Owl', /^Connected offline/, 15_000)
  await (await (await tile(alpha, 'Beta Owl')).$('.device__message')).click()
  await alpha.waitForSelector('dialog[open] textarea')
  await alpha.type('dialog[open] textarea', 'over the same connection')
  await clickText(alpha, 'Send', 'dialog[open]')
  await beta.waitForSelector('dialog.incoming[open] ::-p-text(over the same connection)', { timeout: 30_000 })
  await clickText(beta, 'Close', 'dialog.incoming[open]')
  assert.equal(await alpha.evaluate(() => window.__connections), connections)
  ok('both went over the offline connection itself: no new connection was made')

  // 4. The server comes back: still one entry per device, the direct one.
  server = startServer()
  await waitHealthy()
  // The lobby retries with backoff, up to every 30 s.
  await alpha.waitForSelector('.chip__dot--online', { timeout: 45_000 })
  // "Sent" shows for a few seconds after a transfer, then the usual status.
  await waitStatus(alpha, 'Beta Owl', /^Connected offline$/, 15_000)
  await new Promise((r) => setTimeout(r, 1500))
  assert.deepEqual(await tiles(alpha), ['Beta Owl'])
  ok('when the server is back, the device is listed once')

  // 5. Leaving ends it on the other side.
  await beta.close()
  await alpha.waitForFunction(() => document.querySelectorAll('.device').length === 0, { timeout: 45_000 })
  ok('closing the app on one device removes it from the other')

  // 6. Scan QR on the Home tab: a code that isn't a download link says so,
  // and a download link's code opens it.
  const giver = await newPage(await browser.createBrowserContext())
  await giver.goto(BASE)
  const gift = makeFile(dir, 'gift.bin', 200_000)
  await (await giver.$('.dropzone input[type=file]')).uploadFile(gift.path)
  await giver.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await giver.$eval('.link-field', (el) => el.value)
  const scanner = await newPage(await browser.createBrowserContext())
  showToCamera(camera, 'https://example.com/not-a-download')
  await scanner.goto(BASE)
  await clickText(scanner, 'Scan QR', '.tiles')
  await scanner.waitForSelector('dialog.scan-link[open] ::-p-text(isn’t a yourfile.here download link)', {
    timeout: 20_000,
  })
  ok('Scan QR says when a code isn’t a download link')
  // The fake camera reads its picture when it starts.
  showToCamera(camera, link)
  await clickText(scanner, 'Cancel', 'dialog.scan-link[open]')
  await scanner.waitForSelector('dialog.scan-link[open]', { hidden: true })
  await clickText(scanner, 'Scan QR', '.tiles')
  await scanner.waitForFunction((path) => location.pathname === path, { timeout: 20_000 }, new URL(link).pathname)
  await scanner.waitForFunction(() => document.querySelector('.slot__name')?.textContent === 'gift.bin', {
    timeout: 20_000,
  })
  ok('and opens a download link from its QR code')
} finally {
  await browser.close()
  server.kill('SIGKILL')
  cleanup()
}

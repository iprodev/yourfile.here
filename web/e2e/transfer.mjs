// End-to-end check: two real browser tabs, one real WebRTC transfer.
//
//   BASE_URL=http://127.0.0.1:8080 CHROME_PATH=/usr/bin/google-chrome npm run e2e
//
// Start the server with ICE_SERVERS='[]' when running offline, so Chrome
// does not wait on unreachable STUN servers.
//
// FORCE_RELAY=1 makes both browsers use TURN only, which checks that the TURN
// server and the credentials the app issues actually work:
//
//   FORCE_RELAY=1 BASE_URL=https://yourfile.here npm run e2e
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080'
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const SIZE = Number(process.env.FILE_BYTES ?? 24 * 1024 * 1024 + 123)
const FORCE_RELAY = process.env.FORCE_RELAY === '1'

const dir = mkdtempSync(join(tmpdir(), 'yourfile-e2e-'))
const filePath = join(dir, 'sample.bin')
const data = randomBytes(SIZE)
writeFileSync(filePath, data)
const expected = createHash('sha256').update(data).digest('hex')

const ok = (message) => console.log(`  ok  ${message}`)
const headingContains = (page, text, timeout = 30_000) =>
  page.waitForFunction((t) => document.querySelector('h1')?.textContent?.includes(t), { timeout }, text)

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-features=WebRtcHideLocalIpsWithMdns'],
})

async function newPage() {
  const page = await browser.newPage()
  if (FORCE_RELAY) {
    await page.evaluateOnNewDocument(() => {
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = function (config = {}) {
        return new Native({ ...config, iceTransportPolicy: 'relay' })
      }
      window.RTCPeerConnection.prototype = Native.prototype
    })
  }
  return page
}

if (FORCE_RELAY) console.log('  ..  relay only: every byte goes through TURN')

try {
  const sender = await newPage()
  await sender.goto(BASE)
  await (await sender.$('input[type=file]')).uploadFile(filePath)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await sender.$eval('.link-field', (el) => el.value)
  assert.match(link, /\/[a-z2-9]{4}#[A-Za-z0-9_-]{22}$/)
  ok(`sender got a link: ${link}`)

  const receiver = await newPage()
  // Force the in-memory path (no save dialog in headless) and capture the result.
  await receiver.evaluateOnNewDocument(() => {
    delete window.showSaveFilePicker
    const create = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (blob) => {
      window.__saved = blob
      return create(blob)
    }
  })
  await receiver.goto(link)
  await headingContains(receiver, 'your file is here')
  assert.equal(await receiver.$eval('.slot__name', (el) => el.textContent), 'sample.bin')
  ok('receiver decrypted the file name')

  const started = Date.now()
  await receiver.click('.button--primary')
  await receiver.waitForFunction(() => window.__saved instanceof Blob, { timeout: 180_000 })
  const seconds = (Date.now() - started) / 1000
  const actual = await receiver.evaluate(async () => {
    const digest = await crypto.subtle.digest('SHA-256', await window.__saved.arrayBuffer())
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  })
  assert.equal(actual, expected)
  ok(`${(SIZE / 1024 / 1024).toFixed(1)} MB arrived intact in ${seconds.toFixed(1)}s (sha-256 matches)`)

  await sender.waitForSelector('.recipient--delivered', { timeout: 10_000 })
  await headingContains(receiver, 'Saved')
  ok('both sides show the transfer as finished')

  const wrongKey = await newPage()
  await wrongKey.goto(link.replace(/#.*/, `#${'A'.repeat(22)}`))
  await headingContains(wrongKey, 'doesn’t match')
  ok('a link with the wrong key is refused')

  const noKey = await newPage()
  await noKey.goto(link.replace(/#.*/, ''))
  await headingContains(noKey, 'missing its key')
  ok('a link without its key says so')

  await sender.close()
  const late = await newPage()
  await late.goto(link)
  await headingContains(late, 'gone', 15_000)
  ok('the link is gone once the sender closes the tab')

  console.log('\nall end-to-end checks passed')
} finally {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
}

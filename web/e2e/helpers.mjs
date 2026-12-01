// Shared helpers for the end-to-end checks.
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import puppeteer from 'puppeteer-core'
import { encode } from 'uqr'

export const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8080'
export const FORCE_RELAY = process.env.FORCE_RELAY === '1'
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'

export const ok = (message) => console.log(`  ok  ${message}`)

export async function launch() {
  if (FORCE_RELAY) console.log('  ..  relay only: every byte goes through TURN')
  return puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  })
}

/**
 * A page that can't open save dialogs (headless) and records what it would
 * have downloaded in window.__saved. `name` presets the nearby device name;
 * `relay` makes its connections use TURN only (FORCE_RELAY does it for every page).
 */
export async function newPage(context, { name, relay = FORCE_RELAY } = {}) {
  const page = await context.newPage()
  // Desktop width: the side rail instead of the floating tab bar, which would
  // sit over whatever a test clicks near the bottom of a short window.
  await page.setViewport({ width: 1280, height: 900 })
  if (process.env.E2E_DEBUG) {
    const tag = name ?? 'page'
    page.on('console', (m) => console.log(`  [${tag}] ${m.type()}: ${m.text()}`))
    page.on('pageerror', (e) => console.log(`  [${tag}] error: ${e.message}`))
  }
  await page.evaluateOnNewDocument(
    (relay, presetName) => {
      if (presetName) localStorage.setItem('yourfile.name', presetName)
      delete window.showSaveFilePicker
      delete window.showDirectoryPicker
      // A download is a click on a link to a blob URL with a download name:
      // record the blob instead of saving it.
      window.__saved = []
      const blobs = new Map()
      const create = URL.createObjectURL.bind(URL)
      URL.createObjectURL = (blob) => {
        const url = create(blob)
        blobs.set(url, blob)
        return url
      }
      const click = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function () {
        if (this.download && blobs.has(this.href)) window.__saved.push(blobs.get(this.href))
        else click.call(this)
      }
      if (relay) {
        const Native = window.RTCPeerConnection
        window.RTCPeerConnection = function (config = {}) {
          return new Native({ ...config, iceTransportPolicy: 'relay' })
        }
        window.RTCPeerConnection.prototype = Native.prototype
        window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native)
      }
    },
    relay,
    name ?? null,
  )
  return page
}

export function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), 'yourfile-e2e-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export function makeFile(dir, name, size) {
  const data = randomBytes(size)
  const path = join(dir, name)
  writeFileSync(path, data)
  return { name, path, size, sha: sha256(data) }
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Waits for the page to record its nth download and returns its bytes. */
export async function savedBytes(page, index = 0, timeout = 180_000) {
  await page.waitForFunction((i) => window.__saved.length > i, { timeout }, index)
  const b64 = await page.evaluate(async (i) => {
    const buf = new Uint8Array(await window.__saved[i].arrayBuffer())
    let bin = ''
    for (let j = 0; j < buf.length; j += 0x8000) bin += String.fromCharCode(...buf.subarray(j, j + 0x8000))
    return btoa(bin)
  }, index)
  return Buffer.from(b64, 'base64')
}

/**
 * Waits for the sheet that shows what arrived, downloads from it and returns
 * the bytes: the file, or a ZIP of several.
 */
export async function downloadReceived(page, timeout = 180_000) {
  const before = await page.evaluate(() => window.__saved.length)
  await page.waitForSelector('dialog.received[open] .received__download', { visible: true, timeout })
  // Past the sheet's rising animation.
  await new Promise((r) => setTimeout(r, 500))
  await page.click('dialog.received[open] .received__download')
  return savedBytes(page, before)
}

/** Reads a stored (uncompressed) ZIP into [{ name, data }]. */
export function unzip(buf) {
  const entries = []
  let offset = 0
  while (buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8)
    const size = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    if (method !== 0) throw new Error('expected a stored entry')
    const name = buf.toString('utf8', offset + 30, offset + 30 + nameLen)
    const start = offset + 30 + nameLen + extraLen
    entries.push({ name, data: buf.subarray(start, start + size) })
    offset = start + size
  }
  if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('central directory missing')
  return entries
}

/** Text without the Unicode isolates the app puts around names (so a Persian name can't reorder a sentence). */
export const plain = (text) => text.replace(/[\u2068\u2069]/g, '')

export const headingContains = (page, text, timeout = 30_000) =>
  page.waitForFunction((t) => document.querySelector('h1')?.textContent?.includes(t), { timeout }, text)

export async function clickText(page, text, root = 'body') {
  const el = await page.waitForSelector(`${root} ::-p-text(${text})`, { visible: true })
  await el.click()
}

/** A QR code (or, for null, nothing) as a greyscale PNG, like a photo of the other screen. */
export function qrPhoto(file, text) {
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

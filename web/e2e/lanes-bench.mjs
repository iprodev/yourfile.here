// How much faster the app sends through the relay with extra lanes than
// without, on a realistic path (see relay-bench.mjs, which measures bare
// data channels). Two nearby devices send a file with every byte relayed:
// once through a server that offers the lanes' relay, once through one
// that doesn't, with tools/netsim between the browsers and both relays.
// Not part of the e2e suites.
//
// Steadiness, from the receiver's screen: its progress bar (bytes written,
// in order) sampled five times a second, as bytes per second; the longest
// stall (seconds below a tenth of the median second); the coefficient of
// variation of those seconds; and of the speed it shows. And duplicates:
// the sender's Part frames counted as they go out (nearby frames are in the
// clear inside DTLS), bytes sent more than once against the file's size.
//
// Needs coturn (turnserver), Go, Chrome and the server (make build):
//
//   node e2e/lanes-bench.mjs
//   BENCH_DELAY=25 BENCH_LOSS=0.001 BENCH_MB=24 BENCH_RUNS=1 node e2e/lanes-bench.mjs
//   BENCH_ONLY=lanes BENCH_RUNS=3 ...   (the run with lanes only; prints the middle run of each kind)
//   BENCH_BIN=/path/to/an/older/binary ...   (compare builds)
//   BENCH_LIVE=1 ...    (the receiver's progress every two seconds)
//   BENCH_TRACE=1 ...   (every part sent and received, to /tmp/trace-<label>.json or BENCH_TRACE_DIR)
import { execFileSync, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clickText, downloadReceived, makeFile, newPage, scratchDir, sha256 } from './helpers.mjs'
import puppeteer from 'puppeteer-core'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = process.env.BENCH_BIN ?? join(ROOT, 'bin/yourfile-here')
const HOST =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'
const DELAY = Number(process.env.BENCH_DELAY ?? 25)
const LOSS = Number(process.env.BENCH_LOSS ?? 0.001)
const MB = Number(process.env.BENCH_MB ?? 24)
const RUNS = Number(process.env.BENCH_RUNS ?? 1)
const ONLY = process.env.BENCH_ONLY ?? ''
const SPEED = /([\d.,]+)\s*(B|KB|MB|GB)\/s/
const UNITS = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const { dir, cleanup } = scratchDir()
const secret = randomBytes(16).toString('hex')
const children = []
const run = (cmd, args, env = {}) => {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: 'ignore' })
  children.push(child)
  return child
}
const coturn = (port, min, max, extra = []) =>
  run('turnserver', [
    '-c',
    join(ROOT, 'deploy/turnserver.conf'),
    `--listening-ip=${HOST}`,
    `--relay-ip=${HOST}`,
    `--allowed-peer-ip=${HOST}`,
    `--listening-port=${port}`,
    '--realm=bench.local',
    `--static-auth-secret=${secret}`,
    `--min-port=${min}`,
    `--max-port=${max}`,
    '--max-bps=25000000',
    `--pidfile=${join(dir, `${port}.pid`)}`,
    ...extra,
  ])
coturn(3478, 49160, 49200)
coturn(3479, 49300, 49500, ['--no-tcp', '--user-quota=16'])
const netsim = join(dir, 'netsim')
execFileSync('go', ['build', '-o', netsim, 'main.go'], {
  cwd: join(ROOT, 'tools/netsim'),
  stdio: 'inherit',
  env: { ...process.env, GO111MODULE: 'off' },
})
// The browsers reach both relays only through netsim, on 3480 and 3481.
run(netsim, [
  `-listen=${HOST}:3480,${HOST}:3481`,
  `-upstream=${HOST}:3478,${HOST}:3479`,
  `-delay=${DELAY}ms`,
  `-loss=${LOSS}`,
  '-up=43',
  '-down=33',
  '-queue=100ms',
])
const server = (port, lanes) =>
  run(BIN, [], {
    ADDR: `127.0.0.1:${port}`,
    ICE_SERVERS: '[]',
    TURN_URLS: `turn:${HOST}:3480?transport=udp`,
    TURN_LANE_URLS: lanes ? `turn:${HOST}:3481?transport=udp` : '',
    TURN_SECRET: secret,
  })
server(18110, true)
server(18111, false)
await sleep(1500)

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
  headless: true,
  protocolTimeout: 600_000,
  args: ['--no-sandbox', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
})

async function send(base, label) {
  const pages = []
  for (const name of [`${label} A`, `${label} B`]) {
    const page = await newPage(await browser.createBrowserContext(), { name })
    // Every byte through the relay, as between two strict NATs.
    if (process.env.BENCH_TRACE) await page.evaluateOnNewDocument(() => (window.__TRACE = true))
    await page.evaluateOnNewDocument(() => {
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = function (config = {}) {
        return new Native({ ...config, iceTransportPolicy: 'relay' })
      }
      window.RTCPeerConnection.prototype = Native.prototype
      window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native)
      // Part frames as they go out: [0x04][u32 number][chunk].
      window.__parts = { sends: new Map(), bytes: 0, again: 0 }
      const send = RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send = function (data) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null
        if (bytes && bytes[0] === 4 && bytes.length > 5) {
          const seq = new DataView(bytes.buffer, bytes.byteOffset + 1, 4).getUint32(0)
          const n = (window.__parts.sends.get(seq) ?? 0) + 1
          window.__parts.sends.set(seq, n)
          window.__parts.bytes += bytes.length - 5
          if (n > 1) window.__parts.again += bytes.length - 5
        }
        if (window.__trace && bytes && bytes[0] === 4) {
          this.__id ??= ++window.__trace.ids
          const seq = new DataView(bytes.buffer, bytes.byteOffset + 1, 4).getUint32(0)
          window.__trace.sent.push([performance.timeOrigin + performance.now(), seq, this.__id, this.label, this.bufferedAmount])
        }
        return send.call(this, data)
      }
      if (window.__TRACE) {
        window.__trace = { ids: 0, sent: [], got: [] }
        const desc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'onmessage')
        Object.defineProperty(RTCDataChannel.prototype, 'onmessage', {
          get() { return desc.get.call(this) },
          set(fn) {
            const dc = this
            dc.__id ??= ++window.__trace.ids
            desc.set.call(this, fn && ((e) => {
              const b = e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : null
              if (b && b[0] === 4) window.__trace.got.push([performance.timeOrigin + performance.now(), new DataView(b.buffer, 1, 4).getUint32(0), dc.__id, dc.label])
              return fn(e)
            }))
          },
        })
      }
    })
    await page.goto(`${base}/#nearby`)
    pages.push(page)
  }
  const [a, b] = pages
  try {
    const tile = await (await a.waitForSelector(`.device ::-p-text(${label} B)`, { timeout: 20_000 })).evaluateHandle((n) =>
      n.closest('.device'),
    )
    const file = makeFile(dir, `${label}.bin`, MB * 1024 * 1024)
    await (await tile.$('input[type=file]')).uploadFile(file.path)
    await b.waitForSelector('dialog.incoming[open]', { timeout: 60_000 })
    await clickText(b, 'Accept', 'dialog.incoming[open]')
    const t0 = Date.now()
    // The receiver's progress bar and the speed beside it, five times a second.
    const samples = []
    let sampling = true
    const sampler = (async () => {
      while (sampling) {
        const seen = await b
          .evaluate(() => {
            const dialog = document.querySelector('dialog.incoming[open]')
            const bar = dialog?.querySelector('progress')
            return bar ? { written: Number(bar.value), text: dialog.innerText } : null
          })
          .catch(() => null)
        if (seen) samples.push({ t: (Date.now() - t0) / 1000, ...seen })
        if (process.env.BENCH_LIVE && seen && samples.length % 10 === 0) console.log(`    ${samples.at(-1).t.toFixed(1)} s: ${Math.round(seen.written / 1024)} KB written; ${seen.text.split('\n').find((l) => /%/.test(l)) ?? ''}`)
        await sleep(200)
      }
    })()
    const got = await downloadReceived(b, 600_000)
    const seconds = (Date.now() - t0) / 1000
    sampling = false
    await sampler
    if (sha256(got) !== file.sha) throw new Error('the file arrived damaged')
    const parts = await a.evaluate(() => ({ bytes: window.__parts.bytes, again: window.__parts.again }))
    if (process.env.BENCH_TRACE) {
      const sent = await a.evaluate(() => window.__trace.sent)
      const got = await b.evaluate(() => window.__trace.got)
      writeFileSync(join(process.env.BENCH_TRACE_DIR ?? '/tmp', `trace-${label}.json`), JSON.stringify({ t0, sent, got }))
    }
    return { seconds, ...steadiness(samples, seconds, file.size), again: parts.again / file.size }
  } finally {
    for (const page of pages) await page.browserContext().close()
  }
}

/**
 * Per-second bytes written, from the samples, until the last byte was (not
 * counting the time to download it afterwards); the longest stall; how much
 * the seconds and the shown speed vary.
 */
function steadiness(samples, seconds, size) {
  const last = samples.findLast((s) => s.written < size)
  const end = Math.min(seconds, last ? last.t + 0.2 : seconds)
  const at = (t) => {
    let written = 0
    for (const s of samples) if (s.t <= t) written = s.written
    return t >= end ? size : written
  }
  const perSecond = []
  for (let i = 0; i < Math.ceil(end); i++) perSecond.push(at(Math.min(i + 1, end)) - at(i))
  // A last part of a second counts for what it is.
  if (perSecond.length && end % 1) perSecond[perSecond.length - 1] /= end % 1
  const sorted = [...perSecond].sort((x, y) => x - y)
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0
  let stall = 0
  let run = 0
  for (const b of perSecond) {
    run = b < median / 10 ? run + 1 : 0
    stall = Math.max(stall, run)
  }
  const cv = (xs) => {
    if (xs.length < 2) return 0
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1))
    return mean ? sd / mean : 0
  }
  // The speed on screen, once a second, once it shows.
  const shown = []
  for (let i = 1; i <= Math.floor(end); i++) {
    const s = [...samples].reverse().find((x) => x.t <= i)
    const m = s && SPEED.exec(s.text)
    if (m) shown.push(Number(m[1].replace(',', '')) * UNITS[m[2]])
  }
  if (process.env.BENCH_TRACE) {
    console.log(`    written KB per second: ${perSecond.map((b) => Math.round(b / 1024)).join(' ')}`)
    console.log(`    shown KB/s:            ${shown.map((b) => Math.round(b / 1024)).join(' ')}`)
  }
  return { stall, cv: cv(perSecond), shownCv: cv(shown), shownZero: shown.filter((x) => x < median / 10).length }
}

const rate = (s) => Math.round((MB * 1024) / s)
const line = (r) =>
  `${rate(r.seconds)} KB/s (${r.seconds.toFixed(1)} s), longest stall ${r.stall} s, variation ${r.cv.toFixed(2)}, ` +
  `shown speed variation ${r.shownCv.toFixed(2)} (${r.shownZero} s near zero), sent again ${(r.again * 100).toFixed(1)}%`
try {
  console.log(`lanes: ${MB} MiB through the relay, round trip ${DELAY * 4} ms, ${LOSS * 100}% loss, home line 43/33 Mbit/s`)
  const runs = { without: [], lanes: [] }
  for (let i = 0; i < RUNS; i++) {
    if (ONLY !== 'lanes') {
      runs.without.push(await send('http://127.0.0.1:18111', `Plain${i}`))
      console.log(`  without lanes: ${line(runs.without.at(-1))}`)
    }
    if (ONLY !== 'plain') {
      runs.lanes.push(await send('http://127.0.0.1:18110', `Lanes${i}`))
      console.log(`  with lanes:    ${line(runs.lanes.at(-1))}`)
    }
  }
  // The middle run of each kind, by time.
  for (const [kind, rs] of Object.entries(runs)) {
    if (rs.length < 2) continue
    const middle = [...rs].sort((x, y) => x.seconds - y.seconds)[Math.floor(rs.length / 2)]
    console.log(`  middle ${kind}: ${line(middle)}`)
  }
} finally {
  await browser.close()
  for (const child of children) child.kill('SIGKILL')
  cleanup()
}

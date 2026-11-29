// How much faster the app sends through the relay with extra lanes than
// without, on a realistic path (see relay-bench.mjs, which measures bare
// data channels). Two nearby devices send a file with every byte relayed:
// once through a server that offers the lanes' relay, once through one
// that doesn't, with tools/netsim between the browsers and both relays.
// Not part of the e2e suites.
//
// Needs coturn (turnserver), Go, Chrome and the server (make build):
//
//   node e2e/lanes-bench.mjs
//   BENCH_DELAY=25 BENCH_LOSS=0.001 BENCH_MB=24 BENCH_RUNS=1 node e2e/lanes-bench.mjs
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clickText, downloadReceived, makeFile, newPage, scratchDir, sha256 } from './helpers.mjs'
import puppeteer from 'puppeteer-core'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const HOST =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'
const DELAY = Number(process.env.BENCH_DELAY ?? 25)
const LOSS = Number(process.env.BENCH_LOSS ?? 0.001)
const MB = Number(process.env.BENCH_MB ?? 24)
const RUNS = Number(process.env.BENCH_RUNS ?? 1)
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
    await page.evaluateOnNewDocument(() => {
      const Native = window.RTCPeerConnection
      window.RTCPeerConnection = function (config = {}) {
        return new Native({ ...config, iceTransportPolicy: 'relay' })
      }
      window.RTCPeerConnection.prototype = Native.prototype
      window.RTCPeerConnection.generateCertificate = Native.generateCertificate.bind(Native)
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
    const got = await downloadReceived(b, 600_000)
    const seconds = (Date.now() - t0) / 1000
    if (sha256(got) !== file.sha) throw new Error('the file arrived damaged')
    return seconds
  } finally {
    for (const page of pages) await page.browserContext().close()
  }
}

try {
  console.log(`lanes: ${MB} MiB through the relay, round trip ${DELAY * 4} ms, ${LOSS * 100}% loss, home line 43/33 Mbit/s`)
  for (let i = 0; i < RUNS; i++) {
    const without = await send('http://127.0.0.1:18111', `Plain${i}`)
    const lanes = await send('http://127.0.0.1:18110', `Lanes${i}`)
    const rate = (s) => `${Math.round((MB * 1024) / s)} KB/s`
    console.log(
      `  without lanes ${without.toFixed(1)} s (${rate(without)}), with lanes ${lanes.toFixed(1)} s (${rate(lanes)}): ×${(without / lanes).toFixed(1)}`,
    )
  }
} finally {
  await browser.close()
  for (const child of children) child.kill('SIGKILL')
  cleanup()
}

// How fast data channels go through the relay on a realistic path, with one
// connection and with several in parallel. Two browsers send to each other
// through coturn (production settings, relay only), and tools/netsim sits
// between them and coturn: a delay each way, random loss, and a home line's
// speed with its router queue. Not part of the e2e suites.
//
// Needs coturn (turnserver), Go and Chrome, and takes a while: every case
// runs three times (BENCH_REPEAT) and shows the middle result, since one
// connection's speed varies a lot from run to run.
//
//   node e2e/relay-bench.mjs
//   BENCH_ONLY=c2,c3 BENCH_SETTINGS=app BENCH_CONNECTIONS=1,4 node e2e/relay-bench.mjs
//
// Each case is measured for BENCH_SECONDS (12) after a 6-second warm-up.
// BENCH_DEBUG=1 shows netsim's and coturn's counts after each run.
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const HOST =
  Object.values(networkInterfaces())
    .flat()
    .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'
const TURN_PORT = 3478
const SIM_PORT = 3479
const WARM_S = 6
const MEASURE_S = Number(process.env.BENCH_SECONDS ?? 12)

// The path between each phone and the relay. A transfer crosses it twice
// (sender to relay, relay to receiver), so the round trip a data channel
// sees is four times the delay.
const CONDITIONS = [
  { id: 'c0', name: 'no delay, no loss, no speed limit (this machine’s ceiling)', delay: 0, loss: 0, up: 0, down: 0 },
  { id: 'c1', name: 'round trip 100 ms, no loss, home line 43/33 Mbit/s', delay: 25, loss: 0, up: 43, down: 33 },
  { id: 'c2', name: 'round trip 100 ms, 0.1% loss, home line 43/33 Mbit/s', delay: 25, loss: 0.001, up: 43, down: 33 },
  { id: 'c3', name: 'round trip 100 ms, 0.5% loss, home line 43/33 Mbit/s', delay: 25, loss: 0.005, up: 43, down: 33 },
  { id: 'c4', name: 'round trip 200 ms, 0.1% loss, home line 43/33 Mbit/s', delay: 50, loss: 0.001, up: 43, down: 33 },
  { id: 'c5', name: 'round trip 100 ms, no loss, home line 43/33 Mbit/s with a 300 ms router queue', delay: 25, loss: 0, up: 43, down: 33, queue: 300 },
]
// How the sender fills each channel: the app's settings today, and smaller
// buffers with bigger messages.
const SETTINGS = [
  { id: 'app', name: '64 KiB messages, buffer up to 8 MiB', chunk: 64 * 1024, high: 8 * 1024 * 1024, low: 1024 * 1024 },
  { id: 'small', name: '224 KiB messages, buffer up to 256 KiB', chunk: 224 * 1024, high: 256 * 1024, low: 64 * 1024 },
  { id: 'mid', name: '64 KiB messages, buffer up to 1 MiB', chunk: 64 * 1024, high: 1024 * 1024, low: 256 * 1024 },
  { id: 's64', name: '64 KiB messages, buffer up to 256 KiB', chunk: 64 * 1024, high: 256 * 1024, low: 64 * 1024 },
]
const CONNECTIONS = (process.env.BENCH_CONNECTIONS ?? '1,2,4,8').split(',').map(Number)
const REPEAT = Number(process.env.BENCH_REPEAT ?? 3)
const only = process.env.BENCH_ONLY?.split(',')
const onlySettings = process.env.BENCH_SETTINGS?.split(',')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'relay-bench-'))
const secret = randomBytes(16).toString('hex')

// coturn as in production (deploy/turnserver.conf, 25 MB/s per session), on
// this machine's address with room for many sessions.
const turn = spawn(
  'turnserver',
  [
    '-c',
    join(ROOT, 'deploy/turnserver.conf'),
    `--listening-ip=${HOST}`,
    `--relay-ip=${HOST}`,
    `--allowed-peer-ip=${HOST}`,
    '--realm=bench.local',
    `--static-auth-secret=${secret}`,
    '--min-port=50000',
    '--max-port=51000',
    '--max-bps=25000000',
    `--pidfile=${join(dir, 'turn.pid')}`,
    '--log-file=stdout',
    ...(process.env.BENCH_DEBUG ? ['--verbose'] : []),
  ],
  { stdio: ['ignore', process.env.BENCH_DEBUG ? 'pipe' : 'ignore', 'ignore'] },
)
let turnLog = ''
turn.stdout?.on('data', (d) => (turnLog += d))

const netsim = join(dir, 'netsim')
execFileSync('go', ['build', '-o', netsim, 'main.go'], { cwd: join(ROOT, 'tools/netsim'), stdio: 'inherit', env: { ...process.env, GO111MODULE: 'off' } })

const PAGE = `<!doctype html><meta charset="utf-8"><script>
let pcs = [], chans = [], received = 0, stopAt = 0
// Until the relay candidate is in: the relay ignores the STUN requests that
// gathering also sends it (no-stun), so gathering only completes once they
// time out.
const gathered = (pc) => new Promise((r) => {
  if (pc.localDescription?.sdp.includes(' typ relay')) return r()
  pc.addEventListener('icecandidate', (e) => (!e.candidate || e.candidate.type === 'relay') && r())
})
window.offer = async (n, ice) => {
  pcs = []; chans = []
  for (let i = 0; i < n; i++) {
    const pc = new RTCPeerConnection({ iceServers: ice, iceTransportPolicy: 'relay' })
    const dc = pc.createDataChannel('bench'); dc.binaryType = 'arraybuffer'
    pcs.push(pc); chans.push(dc)
    await pc.setLocalDescription(await pc.createOffer())
  }
  await Promise.all(pcs.map(gathered))
  return pcs.map((pc) => pc.localDescription.toJSON())
}
window.answer = async (offers, ice) => {
  pcs = []; received = 0
  for (const o of offers) {
    const pc = new RTCPeerConnection({ iceServers: ice, iceTransportPolicy: 'relay' })
    pc.ondatachannel = (e) => { e.channel.binaryType = 'arraybuffer'; e.channel.onmessage = (m) => { received += m.data.byteLength } }
    pcs.push(pc)
    await pc.setRemoteDescription(o)
    await pc.setLocalDescription(await pc.createAnswer())
  }
  await Promise.all(pcs.map(gathered))
  return pcs.map((pc) => pc.localDescription.toJSON())
}
window.finish = async (answers) => {
  await Promise.all(pcs.map((pc, i) => pc.setRemoteDescription(answers[i])))
  await Promise.all(chans.map((dc) => dc.readyState === 'open' ? 0 : new Promise((r) => { dc.onopen = r })))
}
window.pump = (chunk, high, low, ms) => {
  const buf = new ArrayBuffer(chunk); stopAt = performance.now() + ms
  for (const dc of chans) {
    dc.bufferedAmountLowThreshold = low
    const go = () => { while (performance.now() < stopAt && dc.readyState === 'open' && dc.bufferedAmount < high) dc.send(buf) }
    dc.onbufferedamountlow = go; go()
  }
}
window.got = () => received
window.path = async () => {
  const stats = await pcs[0].getStats()
  let pair
  stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s })
  const local = pair && stats.get(pair.localCandidateId)
  return { rtt: pair?.currentRoundTripTime, type: local?.candidateType, protocol: local?.relayProtocol }
}
window.done = () => pcs.forEach((pc) => pc.close())
</script>`
const http = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE))
await new Promise((r) => http.listen(0, '127.0.0.1', r))
const pageURL = `http://127.0.0.1:${http.address().port}/`

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 60_000,
  args: [
    '--no-sandbox',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
})

let run = 0
function iceServers() {
  // A username of its own for each run, so coturn's per-user quota and
  // sessions left over from the last run don't get in the way.
  const username = `${Math.floor(Date.now() / 1000) + 3600}:bench${run++}`
  const credential = createHmac('sha1', secret).update(username).digest('base64')
  return [{ urls: `turn:${HOST}:${SIM_PORT}?transport=udp`, username, credential }]
}

async function measure(cond, setting, n) {
  const sim = spawn(
    netsim,
    [
      `-listen=${HOST}:${SIM_PORT}`,
      `-upstream=${HOST}:${TURN_PORT}`,
      `-delay=${cond.delay}ms`,
      `-loss=${cond.loss}`,
      `-up=${cond.up}`,
      `-down=${cond.down}`,
      `-queue=${cond.queue ?? 100}ms`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let simLog = ''
  sim.stderr.on('data', (d) => (simLog += d))
  await sleep(300)
  const a = await (await browser.createBrowserContext()).newPage()
  const b = await (await browser.createBrowserContext()).newPage()
  try {
    await a.goto(pageURL)
    await b.goto(pageURL)
    // A username for each side: in production both phones on one network
    // share one, and coturn's per-user quota (12 sessions) would cap the
    // connections here, not the path.
    const offers = await a.evaluate((n, ice) => window.offer(n, ice), n, iceServers())
    const answers = await b.evaluate((o, ice) => window.answer(o, ice), offers, iceServers())
    await a.evaluate((x) => window.finish(x), answers)
    const path0 = await a.evaluate(() => window.path())
    await a.evaluate((c, h, l, ms) => window.pump(c, h, l, ms), setting.chunk, setting.high, setting.low, (WARM_S + MEASURE_S + 2) * 1000)
    await sleep(WARM_S * 1000)
    const r1 = await b.evaluate(() => window.got())
    const t1 = Date.now()
    await sleep(MEASURE_S * 1000)
    const r2 = await b.evaluate(() => window.got())
    const seconds = (Date.now() - t1) / 1000
    const path = await a.evaluate(() => window.path())
    await a.evaluate(() => window.done())
    await b.evaluate(() => window.done())
    return { rate: (r2 - r1) / seconds, rtt: path.rtt ?? path0.rtt, type: path.type, protocol: path.protocol }
  } finally {
    await a.browserContext().close()
    await b.browserContext().close()
    sim.kill('SIGTERM')
    await new Promise((r) => sim.once('exit', r))
    if (process.env.BENCH_DEBUG) {
      console.log(simLog.trim().replace(/^/gm, '      '))
      console.log(turnLog.split('\n').slice(-25).join('\n').replace(/^/gm, '      | '))
    }
  }
}

const fmt = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB/s` : `${Math.round(bytes / 1024)} KB/s`

try {
  await sleep(1000)
  for (const cond of CONDITIONS.filter((c) => !only || only.includes(c.id))) {
    console.log(`\n${cond.id}: ${cond.name}`)
    for (const setting of SETTINGS.filter((s) => !onlySettings || onlySettings.includes(s.id))) {
      let one = 0
      for (const n of CONNECTIONS) {
        // Several runs of each: one connection's speed varies a lot from run to run.
        const runs = []
        for (let i = 0; i < REPEAT; i++) runs.push(await measure(cond, setting, n))
        const rates = runs.map((r) => r.rate).sort((x, y) => x - y)
        const median = rates[Math.floor(rates.length / 2)]
        const last = runs.at(-1)
        if (n === 1) one = median
        const gain = n > 1 && one ? `  ×${(median / one).toFixed(1)}` : ''
        const spread = REPEAT > 1 ? `  [${rates.map(fmt).join(', ')}]` : ''
        console.log(
          `  ${setting.id.padEnd(6)} ${String(n).padStart(2)} connection${n > 1 ? 's' : ' '}  ${fmt(median).padStart(11)}  ${(
            (median * 8) /
            1e6
          ).toFixed(1)} Mbit/s${gain}${spread}   (rtt ${last.rtt != null ? Math.round(last.rtt * 1000) + ' ms' : '?'})`,
        )
      }
    }
  }
} finally {
  await browser.close()
  http.close()
  turn.kill('SIGTERM')
  rmSync(dir, { recursive: true, force: true })
}

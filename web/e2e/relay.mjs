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
import { clickText, downloadReceived, launch, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const ADDR = '127.0.0.1:18093'
const BASE = `http://${ADDR}`

console.log('relay')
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

  // 4. The whole link and nearby suites, every byte through the relay.
  for (const suite of ['link', 'nearby']) {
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
  for (const pid of ['turn.pid', 'lanes.pid']) {
    try {
      process.kill(+readFileSync(join(dir, pid), 'utf8'), 'SIGKILL')
    } catch {
      // already gone
    }
  }
  cleanup()
}

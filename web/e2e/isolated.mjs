// Two devices on one network that can't reach each other across it (a Wi-Fi
// that keeps its clients apart), with the relay somewhere else, as it is on
// real networks: on one machine a relay's addresses are the devices' own, and
// a connection finds ways around what's being checked. Built from Linux
// network namespaces (needs root, or sudo without a password, iproute2,
// iptables, coturn and the app's command-line tool):
//
//   the server's network 10.98.1.0/24: the site and the relay at 10.98.1.2
//     └─ the router  10.98.1.10, NAT for
//          ├─ A  192.168.50.2   a browser that hides its addresses, as Safari on an iPhone
//          └─ B  192.168.51.2   the app, or another browser
//
// The server sees one address for both: they're on one network. What's
// checked: a transfer gets there through the relay whichever of the two
// sends, and Try a direct connection, tapped in the browser in the middle of
// it, doesn't cost the transfer, whether or not a way across the network
// opens up then (the browser shows its address only once it may use the
// camera; here the router lets them through to each other at that moment).
//
//   BASE is ignored: this suite starts its own server inside the namespaces.
//   CHROME_PATH=/usr/bin/google-chrome node e2e/isolated.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { clickText, downloadReceived, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const BIN = join(ROOT, 'bin/yourfile-here')
const BUILT = ['release', 'debug'].map((p) => join(ROOT, `app/target/${p}/yourfile-cli`))
const CLI = process.env.YOURFILE_CLI ?? BUILT.find((path) => existsSync(path))
const ORIGIN = 'http://10.98.1.2:18098'
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1'
// Through the relay it takes long enough to tap in the middle of it.
const BYTES = Number(process.env.FILE_BYTES ?? 120_000_000)

console.log('isolated')
const skip = (why) => {
  console.log(`  --  skipped: ${why}`)
  process.exit(0)
}
if (process.env.FORCE_RELAY === '1') skip('it builds its own network, with its own relay')
if (!existsSync(BIN)) skip('build the server first (make build)')
if (!CLI || !existsSync(CLI)) skip('build the app’s tool first (make app)')
const turnserver = (() => {
  try {
    return execFileSync('sh', ['-c', 'command -v turnserver'], { stdio: 'pipe' }).toString().trim()
  } catch {
    return ''
  }
})()
if (!turnserver) skip('coturn (turnserver) is not installed')
// Everything here needs root. Run as a whole under sudo, not command by
// command: sudo closes the pipes puppeteer talks to Chrome through.
if (process.getuid?.() !== 0) {
  try {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' })
  } catch {
    skip('needs root, or sudo without a password')
  }
  const run = spawnSync('sudo', ['-n', '-E', process.execPath, fileURLToPath(import.meta.url)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  })
  // Its own "isolated" line is already printed.
  process.stdout.write(run.stdout.replace(/^isolated\n/, ''))
  process.exit(run.status ?? 1)
}
const sh = (script) => execFileSync('sh', ['-ec', script], { stdio: 'pipe' })
try {
  execFileSync('ip', ['-V'], { stdio: 'pipe' })
  execFileSync('iptables', ['-V'], { stdio: 'pipe' })
} catch {
  skip('needs iproute2 and iptables')
}

const NS = ['yfinet', 'yfirouter', 'yfia', 'yfib']
function teardown() {
  try {
    sh(`
      for ns in ${NS.join(' ')}; do
        ip netns pids $ns 2>/dev/null | xargs -r kill 2>/dev/null || true
        ip netns del $ns 2>/dev/null || true
      done
    `)
  } catch {}
}
teardown()
sh(`
  for ns in ${NS.join(' ')}; do ip netns add $ns; ip -n $ns link set lo up; done
  # The server's network, and the router's side of it.
  ip -n yfinet link add up0 type veth peer name up1 netns yfirouter
  ip -n yfinet addr add 10.98.1.2/24 dev up0; ip -n yfinet link set up0 up
  ip -n yfirouter addr add 10.98.1.10/24 dev up1; ip -n yfirouter link set up1 up
  # The router: NAT for its two devices.
  ip -n yfirouter link add la0 type veth peer name la1 netns yfia
  ip -n yfirouter link add lb0 type veth peer name lb1 netns yfib
  ip -n yfirouter addr add 192.168.50.1/24 dev la0; ip -n yfirouter link set la0 up
  ip -n yfirouter addr add 192.168.51.1/24 dev lb0; ip -n yfirouter link set lb0 up
  ip netns exec yfirouter sysctl -qw net.ipv4.ip_forward=1
  ip netns exec yfirouter iptables -t nat -A POSTROUTING -o up1 -j MASQUERADE
  ip -n yfia addr add 192.168.50.2/24 dev la1; ip -n yfia link set la1 up
  ip -n yfia route add default via 192.168.50.1
  ip -n yfib addr add 192.168.51.2/24 dev lb1; ip -n yfib link set lb1 up
  ip -n yfib route add default via 192.168.51.1
`)
/** Whether the router keeps its two devices apart. */
const apart = (on) =>
  sh(`
    for pair in "la0 lb0" "lb0 la0"; do set -- $pair
      ip netns exec yfirouter iptables -D FORWARD -i $1 -o $2 -j DROP 2>/dev/null || true
      ${on ? 'ip netns exec yfirouter iptables -I FORWARD -i $1 -o $2 -j DROP' : ''}
    done
  `)

const { dir, cleanup } = scratchDir()
const secret = randomBytes(16).toString('hex')
// The relay, and the one for transfers' extra lanes, as in production
// (deploy/turnserver.conf), relaying between this network's own addresses.
const relays = [
  [3478, 49800, 49840, []],
  [3479, 49850, 49999, ['--no-tcp']],
].map(([port, min, max, more]) =>
  spawn(
    'sh',
    [
      '-c',
      `exec ip netns exec yfinet "$0" "$@" > "${join(dir, `turn-${port}.log`)}" 2>&1`,
      turnserver,
      '-c',
      join(ROOT, 'deploy/turnserver.conf'),
      `--listening-port=${port}`,
      '--listening-ip=10.98.1.2',
      '--relay-ip=10.98.1.2',
      '--allowed-peer-ip=10.98.1.2',
      '--allowed-peer-ip=10.98.1.10',
      '--realm=e2e.local',
      `--static-auth-secret=${secret}`,
      `--min-port=${min}`,
      `--max-port=${max}`,
      '--max-bps=3125000',
      '--user-quota=96',
      `--pidfile=${join(dir, `turn-${port}.pid`)}`,
      '--verbose',
      ...more,
    ],
    { stdio: 'ignore' },
  ),
)
const server = spawn('ip', ['netns', 'exec', 'yfinet', BIN], {
  env: {
    ...process.env,
    ADDR: '10.98.1.2:18098',
    ICE_SERVERS: '[]',
    TURN_URLS: 'turn:10.98.1.2:3478?transport=udp',
    TURN_LANE_URLS: 'turn:10.98.1.2:3479?transport=udp',
    TURN_SECRET: secret,
  },
  stdio: 'ignore',
})

/** The app's tool in device B's place, with --json; its events are read as they come. */
function tool(args) {
  // No proxy inside the namespaces: the site is right there.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)))
  const child = spawn('ip', ['netns', 'exec', 'yfib', CLI, '--json', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env })
  const events = []
  let rest = ''
  let errors = ''
  child.stdout.on('data', (data) => {
    rest += data
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const line = rest.slice(0, at).trim()
      rest = rest.slice(at + 1)
      if (line) events.push(JSON.parse(line))
    }
  })
  child.stderr.on('data', (data) => {
    errors += data
    if (process.env.E2E_DEBUG) process.stdout.write(`  [tool] ${data}`)
  })
  const exited = new Promise((done) => child.on('exit', (code) => done(code)))
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 240_000)
  exited.then(() => clearTimeout(watchdog))
  return {
    events,
    exited,
    errors: () => errors,
    kill: () => child.kill('SIGINT'),
    /** The first event that passes `test`, once it has come. */
    async next(test, timeout = 60_000) {
      const until = Date.now() + timeout
      for (;;) {
        const found = events.find(test)
        if (found) return found
        if (Date.now() > until) throw new Error(`no such event; the last were ${JSON.stringify(events.slice(-4))} ${errors.slice(-800)}`)
        await new Promise((r) => setTimeout(r, 100))
      }
    },
  }
}

/** Every file under `folder`, by its path there, with its hash. */
function tree(folder) {
  const out = []
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.push([relative(folder, path), sha256(readFileSync(path))])
    }
  }
  if (existsSync(folder)) walk(folder)
  return out.sort()
}

const browsers = []
/** A Chrome inside a namespace, talking to puppeteer over pipes. It hides its addresses, as browsers do. */
async function chromeIn(ns) {
  const wrapper = join(dir, `chrome-${ns}`)
  // What it says for itself goes to a file, for when a check fails.
  writeFileSync(wrapper, `#!/bin/sh\nexec ip netns exec ${ns} "${CHROME}" "$@" 2>> "${join(dir, `chrome-${ns}.log`)}"\n`)
  chmodSync(wrapper, 0o755)
  const browser = await puppeteer.launch({
    executablePath: wrapper,
    pipe: true,
    headless: true,
    args: ['--no-sandbox', `--unsafely-treat-insecure-origin-as-secure=${ORIGIN}`, '--use-fake-device-for-media-stream'],
  })
  browsers.push(browser)
  return browser
}

/**
 * A page on Around you that calls itself an iPhone, where Try a direct
 * connection is offered. `shows`: it may use the camera already, so it
 * shows its address from the start.
 */
async function iphone(browser, name, shows = false) {
  const context = await browser.createBrowserContext()
  if (shows) await context.overridePermissions(ORIGIN, ['camera'])
  const page = await newPage(context, { name })
  await page.setUserAgent(IPHONE)
  // An account of the first connection's setup, kept in the page for when a check fails.
  await page.evaluateOnNewDocument(() => {
    const log = (window.__setup = [])
    const at = () => (performance.now() / 1000).toFixed(1)
    const kinds = (text) => [...(text ?? '').matchAll(/ typ (\w+)/g)].map((m) => m[1]).join(',')
    for (const fn of ['setLocalDescription', 'setRemoteDescription']) {
      const real = RTCPeerConnection.prototype[fn]
      RTCPeerConnection.prototype[fn] = function (d) {
        window.__first ??= this
        const done = real.call(this, d)
        if (window.__first === this) {
          log.push(`${at()} ${fn === 'setLocalDescription' ? 'local' : 'remote'} ${d?.type ?? '?'} [${kinds(d?.sdp)}]`)
          done.catch((e) => log.push(`${at()} ${fn} failed: ${e.message}`))
          if (!this.__watched) {
            this.__watched = true
            this.addEventListener('connectionstatechange', () => log.push(`${at()} ${this.connectionState}`))
          }
        }
        return done
      }
    }
    const add = RTCPeerConnection.prototype.addIceCandidate
    RTCPeerConnection.prototype.addIceCandidate = function (c) {
      if (window.__first === this) log.push(`${at()} add ${kinds(c?.candidate) || 'end'}`)
      return add.call(this, c)
    }
  })
  await page.goto(`${ORIGIN}/#nearby`)
  return page
}

/** What a page and the tool beside it have to say, when a check fails. */
async function account(page, tool) {
  const lines = []
  try {
    lines.push(`the page says: ${(await page.evaluate(() => [...document.querySelectorAll('.device, .detour, dialog[open]')].map((el) => el.innerText.replace(/\n+/g, ' | ')).join(' || '))).slice(0, 600)}`)
    lines.push(`its connection: ${(await page.evaluate(() => (window.__setup ?? []).join('; '))).slice(0, 2500)}`)
  } catch {
    lines.push('the page is gone')
  }
  if (tool) {
    lines.push(`the app: ${JSON.stringify(tool.events.filter((e) => e.event === 'transfer').map((e) => [e.phase, e.reconnecting ? 'reconnecting' : '', e.moved]).filter((e, i, all) => i === 0 || e[0] !== all[i - 1][0] || e[1] !== all[i - 1][1])).slice(0, 600)}`)
    lines.push(`its log: ${tool.errors().slice(-3000)}`)
  }
  for (const ns of ['yfia', 'yfib']) {
    try {
      const said = readFileSync(join(dir, `chrome-${ns}.log`), 'utf8').split('\n').filter((l) => /FATAL|ERROR|crash|Check failed|Received signal/i.test(l) && !/dbus|gcm|vulkan|bluez|UPower|wifi_data/i.test(l))
      if (said.length) lines.push(`the browser in ${ns}: ${said.slice(-12).map((l) => l.slice(0, 260)).join('\n    ')}`)
    } catch {}
  }
  for (const port of [3478]) {
    try {
      const log = readFileSync(join(dir, `turn-${port}.log`), 'utf8').split('\n')
      lines.push(`the relay: ${log.filter((l) => /ALLOCATE|CREATE_PERMISSION|error|ERROR|refused|closed/.test(l)).slice(-40).map((l) => l.replace(/^\d+: : /, '').slice(0, 170)).join('\n    ')}`)
    } catch {}
  }
  return lines.join('\n  ')
}

/** Runs a check; if it fails, says what the page, the app and the relay were doing. */
async function check(page, tool, run) {
  try {
    await run()
  } catch (error) {
    console.log(`  XX  ${error.message.split('\n')[0]}\n  ${await account(page, tool)}`)
    throw error
  }
}

const tileFor = (page, name) =>
  page
    .waitForSelector(`.device ::-p-text(${name})`, { timeout: 20_000 })
    .then((el) => el.evaluateHandle((n) => n.closest('.device')))

/**
 * Taps Try a direct connection in `within`, where the notice is; the router
 * lets the two devices through to each other from then on if `opens`.
 * Resolves with whether the notice went away before the transfer was over:
 * it found the way across.
 */
async function tryDirect(page, within, opens) {
  await page.bringToFront()
  await page.waitForSelector(`${within} .detour ::-p-text(Try a direct connection)`, { timeout: 60_000 })
  // Allowed only now: a page that may use the camera shows its addresses from the start.
  await page.browserContext().overridePermissions(ORIGIN, ['camera'])
  if (opens) apart(false)
  await clickText(page, 'Try a direct connection', `${within} .detour`)
  let found = false
  const watching = setInterval(async () => {
    found ||= await page
      .evaluate((root) => {
        const here = document.querySelector(root)
        return !!here && !here.querySelector('.detour') && /on your network/.test(here.textContent)
      }, within)
      .catch(() => false)
  }, 200)
  return () => {
    clearInterval(watching)
    return found
  }
}

try {
  for (let i = 0; i < 80; i++) {
    try {
      execFileSync('ip', ['netns', 'exec', 'yfib', 'curl', '-fsS', '-o', '/dev/null', `${ORIGIN}/healthz`], { stdio: 'pipe' })
      break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  // The relays, a moment after the site.
  await new Promise((r) => setTimeout(r, 700))
  const file = makeFile(dir, 'film.bin', BYTES)
  const a = await chromeIn('yfia')
  const b = await chromeIn('yfib')

  for (const opens of [false, true]) {
    const how = opens ? 'found the way across the network that opened, and the file arrived intact' : 'with no way across, the file still arrived intact through the relay'

    // 1. The app sends to the browser. The app makes the offer and, when no
    //    direct way forms, restarts with the relay: the browser has to take
    //    that restart in its stride. Then the browser, which answered, asks
    //    for one itself.
    {
      apart(true)
      const page = await iphone(a, 'Hid Taker')
      const sender = tool(['nearby', '--site', ORIGIN, '--name', 'Copper Robot', '--to', 'Hid Taker', file.path])
      try {
        await check(page, sender, async () => {
          await page.waitForSelector('dialog.incoming[open]', { timeout: 45_000 })
          if (!opens) ok('the app reached a browser it can’t reach directly: through the relay')
          await clickText(page, 'Accept', 'dialog.incoming[open]')
          const found = await tryDirect(page, 'dialog.incoming[open]', opens)
          assert.equal(sha256(await downloadReceived(page, 200_000)), file.sha)
          if (opens) assert.ok(found(), 'it never said it goes across the network')
          else found()
          const end = await sender.next((e) => e.event === 'transfer' && ['done', 'failed', 'stopped'].includes(e.phase))
          assert.equal(end.phase, 'done', JSON.stringify(end))
        })
        ok(`the app sent to a browser, which tried a direct connection in the middle of it: ${how}`)
      } finally {
        sender.kill()
        await page.close().catch(() => {})
      }
    }

    // 2. The browser sends to the app, and tries a direct connection itself.
    {
      apart(true)
      const page = await iphone(a, 'Hid Sender')
      const into = join(dir, `to-the-app-${opens}`)
      const listener = tool(['nearby', '--site', ORIGIN, '--name', 'Tin Robot', '--yes', '--out', into])
      try {
        await check(page, listener, async () => {
          await (await (await tileFor(page, 'Tin Robot')).$('input[type=file]')).uploadFile(file.path)
          const found = await tryDirect(page, '.nearby', opens)
          const end = await listener.next(
            (e) => e.event === 'done' || (e.event === 'transfer' && ['failed', 'stopped'].includes(e.phase)),
            200_000,
          )
          assert.equal(end.event, 'done', JSON.stringify(end))
          assert.deepEqual(tree(into), [[file.name, file.sha]])
          if (opens) assert.ok(found(), 'it never said it goes across the network')
          else found()
        })
        ok(`a browser sent to the app and tried a direct connection in the middle of it: ${how}`)
      } finally {
        listener.kill()
        await page.close().catch(() => {})
      }
    }
  }

  // 3. Two browsers, the one that receives trying: it answered the first
  //    offer. (The sender shows its address: Chrome, unlike Safari, goes on
  //    hiding its own through a restart, and one of the two has to be seen.)
  {
    apart(true)
    const from = await iphone(a, 'Web Sender', true)
    const to = await iphone(b, 'Web Taker')
    try {
      await check(to, null, async () => {
        await (await (await tileFor(from, 'Web Taker')).$('input[type=file]')).uploadFile(file.path)
        await to.waitForSelector('dialog.incoming[open]', { timeout: 45_000 })
        await clickText(to, 'Accept', 'dialog.incoming[open]')
        const found = await tryDirect(to, 'dialog.incoming[open]', true)
        assert.equal(sha256(await downloadReceived(to, 200_000)), file.sha)
        assert.ok(found(), 'it never said it goes across the network')
      })
      ok('between two browsers, the one receiving tried a direct connection: it found the way across, and the file arrived intact')
    } finally {
      await from.close().catch(() => {})
      await to.close().catch(() => {})
    }
  }
} finally {
  for (const browser of browsers) await browser.close().catch(() => {})
  server.kill()
  for (const relay of relays) relay.kill()
  teardown()
  cleanup()
}

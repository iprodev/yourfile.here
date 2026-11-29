// Two devices on one home network, one of them behind a second router: the
// case Allow the camera is for. Built from Linux network namespaces (needs
// root, or sudo without a password, and iproute2 and iptables):
//
//   modem LAN 192.168.1.0/24 (a bridge on this machine)
//     ├─ device B           192.168.1.20
//     └─ router             192.168.1.30, NAT for its own LAN:
//          └─ device A      192.168.0.10
//   this machine NATs the modem LAN to the server's network (10.99.0.0/24),
//   so the server sees one address, and both devices are on one network.
//
// Each device is a Chrome of its own, hiding its local addresses behind
// .local names as on a phone. A's .local name can't be looked up from the
// modem LAN, nor B's from behind the router (multicast doesn't cross it), and
// there's no STUN server or relay, so nothing else can connect them. A can
// reach B's real address, though: once B shows it, they connect directly.
//
//   BASE is ignored: this suite starts its own server inside the namespaces.
//   CHROME_PATH=/usr/bin/google-chrome node e2e/subnets.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { clickText, downloadReceived, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const ORIGIN = 'http://10.99.0.2:18090'
console.log('subnets')
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: it builds its own network, without a relay')
  process.exit(0)
}
if (!existsSync(join(ROOT, 'bin/yourfile-here'))) {
  console.log('  --  skipped: build the server first (make build)')
  process.exit(0)
}
// Everything here needs root. Run as a whole under sudo, not command by
// command: sudo closes the pipes puppeteer talks to Chrome through.
if (process.getuid?.() !== 0) {
  let allowed = true
  try {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' })
  } catch {
    allowed = false
  }
  if (!allowed) {
    console.log('  --  skipped: needs root, or sudo without a password')
    process.exit(0)
  }
  const run = spawnSync('sudo', ['-n', '-E', process.execPath, fileURLToPath(import.meta.url)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  })
  // Its own "subnets" line is already printed.
  process.stdout.write(run.stdout.replace(/^subnets\n/, ''))
  process.exit(run.status ?? 1)
}
const sh = (script) => execFileSync('sh', ['-ec', script], { stdio: 'pipe' })
try {
  execFileSync('ip', ['-V'], { stdio: 'pipe' })
  execFileSync('iptables', ['-V'], { stdio: 'pipe' })
} catch {
  console.log('  --  skipped: needs iproute2 and iptables')
  process.exit(0)
}

const NS = ['yfinet', 'yflanb', 'yfrouter', 'yflana']
function teardown() {
  try {
    sh(`
      for ns in ${NS.join(' ')}; do
        ip netns pids $ns 2>/dev/null | xargs -r kill 2>/dev/null || true
        ip netns del $ns 2>/dev/null || true
      done
      ip link del yfbr 2>/dev/null || true
      ip link del yfi0 2>/dev/null || true
      iptables -t nat -D POSTROUTING -s 192.168.1.0/24 -d 10.99.0.0/24 -j MASQUERADE 2>/dev/null || true
      iptables -D FORWARD -i yfbr -j ACCEPT 2>/dev/null || true
      iptables -D FORWARD -o yfbr -j ACCEPT 2>/dev/null || true
    `)
  } catch {}
}
teardown()
sh(`
  sysctl -qw net.ipv4.ip_forward=1
  for ns in ${NS.join(' ')}; do ip netns add $ns; ip -n $ns link set lo up; done
  # The server's network.
  ip link add yfi0 type veth peer name yfi1 netns yfinet
  ip addr add 10.99.0.1/24 dev yfi0; ip link set yfi0 up
  ip -n yfinet addr add 10.99.0.2/24 dev yfi1; ip -n yfinet link set yfi1 up
  # The modem LAN: a bridge, NATed to the server's network, without hairpin.
  ip link add yfbr type bridge; ip addr add 192.168.1.1/24 dev yfbr; ip link set yfbr up
  iptables -t nat -A POSTROUTING -s 192.168.1.0/24 -d 10.99.0.0/24 -j MASQUERADE
  iptables -I FORWARD -i yfbr -j ACCEPT
  iptables -I FORWARD -o yfbr -j ACCEPT
  ip link add yfb0 type veth peer name yfb1 netns yflanb
  ip link set yfb0 master yfbr up
  ip -n yflanb addr add 192.168.1.20/24 dev yfb1; ip -n yflanb link set yfb1 up
  ip -n yflanb route add default via 192.168.1.1
  # The second router: on the modem LAN, with a LAN of its own behind NAT.
  ip link add yfr0 type veth peer name yfr1 netns yfrouter
  ip link set yfr0 master yfbr up
  ip -n yfrouter addr add 192.168.1.30/24 dev yfr1; ip -n yfrouter link set yfr1 up
  ip -n yfrouter route add default via 192.168.1.1
  ip -n yfrouter link add yfl0 type veth peer name yfl1 netns yflana
  ip -n yfrouter addr add 192.168.0.1/24 dev yfl0; ip -n yfrouter link set yfl0 up
  ip netns exec yfrouter sysctl -qw net.ipv4.ip_forward=1
  ip netns exec yfrouter iptables -t nat -A POSTROUTING -o yfr1 -j MASQUERADE
  ip -n yflana addr add 192.168.0.10/24 dev yfl1; ip -n yflana link set yfl1 up
  ip -n yflana route add default via 192.168.0.1
`)

const { dir, cleanup } = scratchDir()
const server = spawn('ip', ['netns', 'exec', 'yfinet', join(ROOT, 'bin/yourfile-here')], {
  env: { ...process.env, ADDR: '10.99.0.2:18090', ICE_SERVERS: '[]' },
  stdio: 'ignore',
})
const browsers = []

/** A Chrome inside a namespace, talking to puppeteer over pipes. */
async function chromeIn(ns) {
  const wrapper = join(dir, `chrome-${ns}`)
  writeFileSync(wrapper, `#!/bin/sh\nexec ip netns exec ${ns} "${CHROME}" "$@"\n`)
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

async function device(browser, name) {
  const page = await newPage(await browser.createBrowserContext(), { name })
  await page.goto(`${ORIGIN}/#nearby`)
  return page
}

/** Sends a file from one page to the other; resolves with whether it arrived, and the notice on the sender. */
async function send(from, to, toName, label, wait = 25_000) {
  const tile = await (await from.waitForSelector(`.device ::-p-text(${toName})`, { timeout: 20_000 })).evaluateHandle(
    (n) => n.closest('.device'),
  )
  const file = makeFile(dir, `${label}.bin`, 3_000_000)
  await (await tile.$('input[type=file]')).uploadFile(file.path)
  const asked = await to.waitForSelector('dialog.incoming[open]', { timeout: wait }).catch(() => null)
  if (!asked) return { arrived: false }
  await clickText(to, 'Accept', 'dialog.incoming[open]')
  const detour = await to.$('dialog.incoming[open] .detour')
  assert.equal(sha256(await downloadReceived(to)), file.sha)
  return { arrived: true, detour: detour !== null }
}

try {
  for (let i = 0; i < 50; i++) {
    try {
      execFileSync('ip', ['netns', 'exec', 'yflana', 'curl', '-fsS', '-o', '/dev/null', `${ORIGIN}/healthz`], { stdio: 'pipe' })
      break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  const [chromeA, chromeB] = await Promise.all([chromeIn('yflana'), chromeIn('yflanb')])
  const a = await device(chromeA, 'Behind Router')
  const b = await device(chromeB, 'On Modem')

  // Without the camera allowed anywhere, nothing connects them.
  const blocked = await send(a, b, 'On Modem', 'Blocked')
  assert.equal(blocked.arrived, false)
  ok('behind a second router, with addresses hidden and no relay: they see each other but can’t connect')

  // The device on the modem's own network allows it (as Allow the camera
  // does): a new connection shows its address, the other reaches it.
  await b.browserContext().overridePermissions(ORIGIN, ['camera'])
  await a.reload()
  await b.reload()
  const direct = await send(a, b, 'On Modem', 'Direct')
  assert.ok(direct.arrived, 'it still didn’t connect')
  assert.equal(direct.detour, false, 'it says it isn’t going directly')
  ok('once the device on the modem allows the camera, a transfer goes straight across, and arrives intact')
  const back = await send(b, a, 'Behind Router', 'Back')
  assert.ok(back.arrived && !back.detour)
  ok('and the other way too')
} finally {
  for (const browser of browsers) await browser.close().catch(() => {})
  server.kill()
  teardown()
  cleanup()
}

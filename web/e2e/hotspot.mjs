// A phone sharing its mobile connection (a hotspot) and a device that joined
// it. Built from Linux network namespaces (needs root, or sudo without a
// password, and iproute2 and iptables):
//
//   the carrier's network 100.64.0.0/10 (this machine is its NAT to the server's network, 10.98.0.0/24)
//     └─ the phone          100.72.14.9 on its mobile connection, and NAT for its hotspot:
//          └─ the device    192.168.43.20 on the hotspot (192.168.43.0/24)
//
// The server sees one address for both: they're on one network. As on
// Android, the phone's Chrome uses only its mobile connection (it doesn't
// gather addresses on the hotspot), so with the camera allowed it shows its
// mobile address, from the carriers' shared range. What the device sends to
// it never leaves the phone: that's the local way, and the app must say so,
// not that it goes over the internet. There's no STUN server or relay.
//
//   BASE is ignored: this suite starts its own server inside the namespaces.
//   CHROME_PATH=/usr/bin/google-chrome node e2e/hotspot.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { clickText, downloadReceived, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
const BIN = process.env.HOTSPOT_BIN ?? join(ROOT, 'bin/yourfile-here')
const ORIGIN = 'http://10.98.0.2:18091'
console.log('hotspot')
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: it builds its own network, without a relay')
  process.exit(0)
}
if (!existsSync(BIN)) {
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
  // Its own "hotspot" line is already printed.
  process.stdout.write(run.stdout.replace(/^hotspot\n/, ''))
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

const NS = ['yfhinet', 'yfhphone', 'yfhjoined']
function teardown() {
  try {
    sh(`
      for ns in ${NS.join(' ')}; do
        ip netns pids $ns 2>/dev/null | xargs -r kill 2>/dev/null || true
        ip netns del $ns 2>/dev/null || true
      done
      ip link del yfh0 2>/dev/null || true
      ip link del yfhc0 2>/dev/null || true
      iptables -t nat -D POSTROUTING -s 100.64.0.0/10 -d 10.98.0.0/24 -j MASQUERADE 2>/dev/null || true
      iptables -D FORWARD -i yfhc0 -j ACCEPT 2>/dev/null || true
      iptables -D FORWARD -o yfhc0 -j ACCEPT 2>/dev/null || true
    `)
  } catch {}
}
teardown()
sh(`
  sysctl -qw net.ipv4.ip_forward=1
  for ns in ${NS.join(' ')}; do ip netns add $ns; ip -n $ns link set lo up; done
  # The server's network.
  ip link add yfh0 type veth peer name yfh1 netns yfhinet
  ip addr add 10.98.0.1/24 dev yfh0; ip link set yfh0 up
  ip -n yfhinet addr add 10.98.0.2/24 dev yfh1; ip -n yfhinet link set yfh1 up
  # The carrier: its NAT to the server's network.
  ip link add yfhc0 type veth peer name yfhc1 netns yfhphone
  ip addr add 100.64.0.1/10 dev yfhc0; ip link set yfhc0 up
  iptables -t nat -A POSTROUTING -s 100.64.0.0/10 -d 10.98.0.0/24 -j MASQUERADE
  iptables -I FORWARD -i yfhc0 -j ACCEPT
  iptables -I FORWARD -o yfhc0 -j ACCEPT
  # The phone: its mobile connection, and its hotspot behind NAT.
  ip -n yfhphone addr add 100.72.14.9/10 dev yfhc1; ip -n yfhphone link set yfhc1 up
  ip -n yfhphone route add default via 100.64.0.1
  ip -n yfhphone link add yfhw0 type veth peer name yfhw1 netns yfhjoined
  ip -n yfhphone addr add 192.168.43.1/24 dev yfhw0; ip -n yfhphone link set yfhw0 up
  ip netns exec yfhphone sysctl -qw net.ipv4.ip_forward=1
  ip netns exec yfhphone iptables -t nat -A POSTROUTING -o yfhc1 -j MASQUERADE
  # The device that joined the hotspot.
  ip -n yfhjoined addr add 192.168.43.20/24 dev yfhw1; ip -n yfhjoined link set yfhw1 up
  ip -n yfhjoined route add default via 192.168.43.1
`)

const { dir, cleanup } = scratchDir()
const server = spawn('ip', ['netns', 'exec', 'yfhinet', BIN], {
  env: { ...process.env, ADDR: '10.98.0.2:18091', ICE_SERVERS: '[]' },
  stdio: 'ignore',
})
const browsers = []

/** A Chrome inside a namespace, talking to puppeteer over pipes. */
async function chromeIn(ns, args = []) {
  const wrapper = join(dir, `chrome-${ns}`)
  writeFileSync(wrapper, `#!/bin/sh\nexec ip netns exec ${ns} "${CHROME}" "$@"\n`)
  chmodSync(wrapper, 0o755)
  const browser = await puppeteer.launch({
    executablePath: wrapper,
    pipe: true,
    headless: true,
    args: [
      '--no-sandbox',
      `--unsafely-treat-insecure-origin-as-secure=${ORIGIN}`,
      '--use-fake-device-for-media-stream',
      ...args,
    ],
  })
  browsers.push(browser)
  return browser
}

async function device(browser, name) {
  const context = await browser.createBrowserContext()
  // Allowed, as Allow the camera leaves it: the browser shows real addresses.
  await context.overridePermissions(ORIGIN, ['camera'])
  const page = await newPage(context, { name })
  await page.goto(`${ORIGIN}/#nearby`)
  return page
}

/** Sends a file; resolves with what both screens said about the way it went. */
async function send(from, to, toName, label) {
  const tile = await (await from.waitForSelector(`.device ::-p-text(${toName})`, { timeout: 20_000 })).evaluateHandle(
    (n) => n.closest('.device'),
  )
  const file = makeFile(dir, `${label}.bin`, 3_000_000)
  await (await tile.$('input[type=file]')).uploadFile(file.path)
  await to.waitForSelector('dialog.incoming[open]', { timeout: 25_000 })
  // The route is known before the request is on screen; give it a look.
  await new Promise((r) => setTimeout(r, 500))
  const asked = (await to.$('dialog.incoming[open] .detour')) !== null
  await clickText(to, 'Accept', 'dialog.incoming[open]')
  let sending = false
  const watch = setInterval(async () => {
    sending ||= (await from.$('.nearby .detour').catch(() => null)) !== null
  }, 100)
  try {
    assert.equal(sha256(await downloadReceived(to)), file.sha)
  } finally {
    clearInterval(watch)
  }
  return { receiver: asked, sender: sending }
}

try {
  for (let i = 0; i < 50; i++) {
    try {
      execFileSync('ip', ['netns', 'exec', 'yfhjoined', 'curl', '-fsS', '-o', '/dev/null', `${ORIGIN}/healthz`], {
        stdio: 'pipe',
      })
      break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  const [phoneChrome, joinedChrome] = await Promise.all([
    // Like Chrome on Android: only the interface the default route uses.
    chromeIn('yfhphone', ['--force-webrtc-ip-handling-policy=default_public_and_private_interfaces']),
    chromeIn('yfhjoined'),
  ])
  const phone = await device(phoneChrome, 'Hotspot Phone')
  const joined = await device(joinedChrome, 'Joined Device')

  const toPhone = await send(joined, phone, 'Hotspot Phone', 'ToPhone')
  assert.deepEqual(toPhone, { receiver: false, sender: false }, 'a screen says it isn’t going directly')
  ok('to the phone sharing its connection: the file went straight across the hotspot, and neither screen says otherwise')
  const fromPhone = await send(phone, joined, 'Joined Device', 'FromPhone')
  assert.deepEqual(fromPhone, { receiver: false, sender: false }, 'a screen says it isn’t going directly')
  ok('and from the phone to the device that joined it')
} finally {
  for (const browser of browsers) await browser.close().catch(() => {})
  server.kill()
  teardown()
  cleanup()
}

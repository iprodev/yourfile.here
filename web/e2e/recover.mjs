// A transfer survives its connection dropping in the middle, by link and
// nearby: the network between the two browsers goes away, the server restarts
// while it's down (so both sides need it again to find each other), and once
// the network is back the file carries on where it stopped and arrives intact.
// While it's down, the speed on both screens falls to nothing.
//
// It cuts the network with iptables, in a chain of its own on the loopback
// interface (UDP only, never DNS), so it needs root or passwordless sudo, and
// only runs when asked to:
//
//   E2E_NETWORK_DROP=1 node e2e/recover.mjs
//
// CI runs it. Never run it on a server that hosts anything else.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clickText, downloadReceived, launch, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const ADDR = '127.0.0.1:18095'
const BASE = `http://${ADDR}`
const CHAIN = 'YF_E2E_DROP'

console.log('recovery')
if (process.env.E2E_NETWORK_DROP !== '1') {
  console.log('  --  skipped: set E2E_NETWORK_DROP=1 (it changes iptables)')
  process.exit(0)
}
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: runs its own server')
  process.exit(0)
}
if (!existsSync(BIN)) {
  console.log('  --  skipped: build the server first (make build)')
  process.exit(0)
}

const iptables = (...args) =>
  process.getuid?.() === 0
    ? execFileSync('iptables', args, { stdio: 'pipe' })
    : execFileSync('sudo', ['-n', 'iptables', ...args], { stdio: 'pipe' })
const tryIptables = (...args) => {
  try {
    iptables(...args)
  } catch {
    // Already gone.
  }
}
const HOOK = ['OUTPUT', '-o', 'lo', '-p', 'udp', '!', '--dport', '53', '-j', CHAIN]

function network(state) {
  if (state === 'slow') {
    tryIptables('-D', ...HOOK)
    tryIptables('-F', CHAIN)
    tryIptables('-X', CHAIN)
    iptables('-N', CHAIN)
    // Slow enough to stop in the middle of a few megabytes.
    iptables('-A', CHAIN, '-m', 'limit', '--limit', '1200/sec', '--limit-burst', '200', '-j', 'RETURN')
    iptables('-A', CHAIN, '-j', 'DROP')
    iptables('-I', ...HOOK)
  } else if (state === 'down') {
    iptables('-I', CHAIN, '1', '-j', 'DROP')
  } else if (state === 'up') {
    tryIptables('-D', CHAIN, '1')
  } else {
    tryIptables('-D', ...HOOK)
    tryIptables('-F', CHAIN)
    tryIptables('-X', CHAIN)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const secret = randomBytes(16).toString('hex')
let server = null

async function start() {
  server = spawn(BIN, [], { env: { ...process.env, ADDR, ICE_SERVERS: '[]', TURN_SECRET: secret }, stdio: 'ignore' })
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return
    } catch {
      // not up yet
    }
    await sleep(100)
  }
  throw new Error('the server did not start')
}

function stop() {
  return new Promise((resolve) => {
    if (!server || server.exitCode !== null) return resolve()
    server.once('exit', resolve)
    server.kill('SIGKILL')
  })
}

// Down past the point where the browsers count the connection as failed, so
// only starting it again (an ICE restart, through the server) brings it back.
const DOWN_MS = 40_000

/** Cuts the network mid-transfer, restarts the server meanwhile, and brings the network back. */
async function dropAndRestore(receiver, sender, senderShows) {
  network('down')
  const downAt = Date.now()
  await shows(receiver, 'Reconnecting…')
  await sender.bringToFront()
  await senderShows()
  // Nothing has arrived for a while: no speed but nothing, on either screen.
  await sleep(Math.max(0, downAt + 6_000 - Date.now()))
  for (const page of [receiver, sender]) assert.equal(await shownSpeed(page), 0, 'a speed is still shown with nothing arriving')
  const stoppedAt = await progress(receiver)
  await stop()
  await sleep(2_000)
  await start()
  await sleep(Math.max(0, downAt + DOWN_MS - Date.now()))
  assert.ok((await progress(receiver)) - stoppedAt < 0.01, 'bytes moved while the network was down')
  network('up')
  await receiver.bringToFront()
}

const shows = (page, text, timeout = 20_000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text)
/** The highest speed on the page ("1.2 MB/s"), in bytes per second; 0 if none. */
const shownSpeed = (page) =>
  page.evaluate(() => {
    const units = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }
    let top = 0
    for (const m of document.body.innerText.matchAll(/([\d.,]+)\s*(B|KB|MB|GB)\/s/g)) {
      top = Math.max(top, Number(m[1].replace(',', '')) * units[m[2]])
    }
    return top
  })
const progress = (page) =>
  page.evaluate(() => {
    const m = document.querySelector('progress.meter')
    return m ? m.value / m.max : 0
  })

try {
  network('off')
  network('slow')
} catch {
  console.log('  --  skipped: iptables needs root or passwordless sudo here')
  process.exit(0)
}

const browser = await launch()
const { dir, cleanup } = scratchDir()
try {
  await start()
  const file = makeFile(dir, 'recover.bin', 6_000_000)
  const sender = await newPage(browser, { name: 'sender' })
  await sender.goto(BASE)
  await (await sender.$('.dropzone input[type=file]')).uploadFile(file.path)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await sender.$eval('.link-field', (el) => el.value)

  const receiver = await newPage(browser, { name: 'receiver' })
  await receiver.goto(link)
  await receiver.waitForFunction(() => document.querySelector('.slot__name')?.textContent === 'recover.bin', {
    timeout: 30_000,
  })
  await receiver.click('.button--primary')
  await receiver.waitForFunction(
    () => {
      const m = document.querySelector('progress.meter')
      return m && m.value / m.max > 0.1
    },
    { timeout: 60_000 },
  )
  assert.ok((await progress(receiver)) < 0.9, 'the file arrived before the network could be cut')

  await dropAndRestore(receiver, sender, () => shows(sender, 'Reconnecting…'))
  assert.equal(sha256(await downloadReceived(receiver, 120_000)), file.sha)
  ok('link: the network dropped mid-transfer and the server restarted; once back, it carried on and arrived intact')

  // Nearby: the devices keep their places in the list through the restart.
  const alpha = await newPage(await browser.createBrowserContext(), { name: 'Alpha Fox' })
  const beta = await newPage(await browser.createBrowserContext(), { name: 'Beta Owl' })
  await alpha.goto(`${BASE}/#nearby`)
  await beta.goto(`${BASE}/#nearby`)
  const tile = await alpha
    .waitForSelector('.device ::-p-text(Beta Owl)', { timeout: 15_000 })
    .then((el) => el.evaluateHandle((n) => n.closest('.device')))
  const nearbyFile = makeFile(dir, 'nearby.bin', 6_000_000)
  await (await tile.$('input[type=file]')).uploadFile(nearbyFile.path)
  await beta.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  await beta.waitForFunction(
    () => {
      const m = document.querySelector('dialog.incoming[open] progress.meter')
      return m && m.value / m.max > 0.1
    },
    { timeout: 60_000 },
  )
  await dropAndRestore(beta, alpha, () =>
    alpha.waitForFunction(
      () =>
        [...document.querySelectorAll('.device__status')].some((el) => el.textContent === 'Reconnecting…'),
      { timeout: 20_000 },
    ),
  )
  assert.equal(sha256(await downloadReceived(beta, 120_000)), nearbyFile.sha)
  ok('nearby: the same, and the file arrived intact')
} finally {
  network('off')
  await browser.close()
  await stop()
  cleanup()
}

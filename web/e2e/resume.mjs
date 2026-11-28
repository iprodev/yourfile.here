// A link outlives the server restarting under it, as it does for an update,
// while its sender is offline: a recipient who opens the link meanwhile is
// asked to wait, the sender gets the same link back once it's online, and
// the file arrives. Stop sharing still ends the link for good.
//
// Runs its own server (bin/yourfile-here, built by `make build`), so it can
// stop and start it; skipped when there is none.
//
//   node e2e/resume.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clickText, downloadReceived, headingContains, launch, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BIN = join(ROOT, 'bin/yourfile-here')
const ADDR = '127.0.0.1:18094'
const BASE = `http://${ADDR}`

console.log('link resume')
if (process.env.FORCE_RELAY === '1') {
  console.log('  --  skipped: runs its own server')
  process.exit(0)
}
if (!existsSync(BIN)) {
  console.log('  --  skipped: build the server first (make build)')
  process.exit(0)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Links are signed with a secret derived from TURN_SECRET, so a server
// started again with the same one knows its links.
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

const health = async () => (await fetch(`${BASE}/healthz`)).json()
const shows = (page, text, timeout = 15_000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text)

const browser = await launch()
const { dir, cleanup } = scratchDir()
try {
  await start()
  const file = makeFile(dir, 'resume.bin', 3_000_000)
  const sender = await newPage(browser)
  await sender.goto(BASE)
  await (await sender.$('.dropzone input[type=file]')).uploadFile(file.path)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await sender.$eval('.link-field', (el) => el.value)

  // The server restarts while the sender is offline, so it can't come back yet.
  await sender.setOfflineMode(true)
  await stop()
  await shows(sender, 'Reconnecting…')
  await start()
  assert.equal((await health()).links, 0, 'the sender was back before the test let it')
  assert.equal(await sender.$eval('.link-field', (el) => el.value), link)
  ok('the server restarted; the sender shows it is reconnecting and keeps its link on screen')

  const receiver = await newPage(browser)
  await receiver.goto(link)
  await shows(receiver, 'Waiting for it to come back')
  ok('a recipient who opens the link meanwhile is asked to wait, not told it is gone')

  await sender.setOfflineMode(false)
  await receiver.waitForFunction(() => document.querySelector('.slot__name')?.textContent === 'resume.bin', {
    timeout: 30_000,
  })
  await shows(sender, 'Your link is live')
  assert.equal(await sender.$eval('.link-field', (el) => el.value), link)
  await receiver.click('.button--primary')
  assert.equal(sha256(await downloadReceived(receiver)), file.sha)
  ok('back online, the sender took the same link back, and the file arrived intact')

  // A tab in the background draws nothing, and a click waits for it to.
  await sender.bringToFront()
  await clickText(sender, 'Stop sharing')
  await sender.waitForSelector('.dropzone input[type=file]')
  const late = await newPage(browser)
  await late.goto(link)
  await headingContains(late, 'This link is gone')
  ok('Stop sharing ends the link, even on a server that has only just started')
} finally {
  await browser.close()
  await stop()
  cleanup()
}

// How links and nearby devices end when the browser's goodbye on its socket
// (a WebSocket close frame) never reaches the server, as on the live site
// behind Cloudflare and nginx: everything here goes through a front door that
// drops close frames (front-door.mjs).
//
//   BASE_URL=http://127.0.0.1:8080 node e2e/goodbye.mjs
import assert from 'node:assert/strict'
import { BASE, FORCE_RELAY, downloadReceived, headingContains, launch, makeFile, newPage, ok, scratchDir, sha256 } from './helpers.mjs'
import { frontDoor } from './front-door.mjs'

console.log('goodbye')
if (FORCE_RELAY || !BASE.startsWith('http://')) {
  console.log('  --  skipped: it puts its own front door before a local server')
  process.exit(0)
}

const door = await frontDoor(BASE)
const FRONT = door.origin
const browser = await launch()
const { dir, cleanup } = scratchDir()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function shareLink(name) {
  const file = makeFile(dir, `${name}.bin`, 2_000_000)
  const sender = await newPage(browser)
  // Leaving a page with a live link asks first; these leave anyway.
  sender.on('dialog', (dialog) => dialog.accept())
  await sender.goto(FRONT)
  await (await sender.$('.dropzone input[type=file]')).uploadFile(file.path)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const link = await sender.$eval('.link-field', (el) => el.value)
  return { sender, link, file }
}

/** Opens the link in a new tab and downloads what's there. */
async function receive(link, file) {
  const page = await newPage(browser)
  await page.goto(link)
  await headingContains(page, 'your file is here')
  await page.click('.button--primary')
  assert.equal(sha256(await downloadReceived(page)), file.sha)
  await page.close()
}

/** What a tab opening the link sees within a few seconds: 'gone', or the file. */
async function opened(link) {
  const page = await newPage(browser)
  await page.goto(link)
  const heading = await page
    .waitForFunction(
      () => {
        const h = document.querySelector('h1')?.textContent ?? ''
        return h.includes('gone') ? 'gone' : h.includes('your file is here') ? 'here' : false
      },
      { timeout: 10_000 },
    )
    .then((handle) => handle.jsonValue())
    .catch(() => 'neither')
  await page.close()
  return heading
}

try {
  // The sender closes its tab: the link ends at once, not after the wait
  // for a dropped connection (two minutes).
  const closed = await shareLink('closed')
  assert.equal(await opened(closed.link), 'here')
  await closed.sender.close({ runBeforeUnload: false })
  assert.equal(await opened(closed.link), 'gone', 'the link didn’t end when its sender closed the tab')
  ok('a sender’s closed tab ends its link at once, though its goodbye on the socket never reaches the server')

  // Even when nothing it says on the socket gets through any more: the
  // beacon it sends as the page goes still does.
  const muted = await shareLink('muted')
  assert.equal(door.mute('role=sender'), 1)
  await muted.sender.close({ runBeforeUnload: false })
  assert.equal(await opened(muted.link), 'gone', 'the beacon didn’t end the link')
  ok('and when nothing it sends on the socket gets through, the beacon as the page goes still ends it')

  // A reload too: the files and what it would take the link back with are
  // only in the page, so the link can't go on.
  const reloaded = await shareLink('reloaded')
  await reloaded.sender.reload()
  assert.equal(await opened(reloaded.link), 'gone', 'the link didn’t end when its sender reloaded')
  await reloaded.sender.close()
  ok('so does a reload, which leaves nothing to take the link back with')

  // A page put away in the back/forward cache, or a phone that just puts
  // the app in the background, keeps its link.
  const kept = await shareLink('kept')
  await kept.sender.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await sleep(1500)
  await receive(kept.link, kept.file)
  ok('a page kept for going back to keeps its link')

  // A connection that really drops leaves the link waiting for its sender,
  // which takes it back with its token and carries on.
  const receiver = await newPage(browser)
  await receiver.goto(kept.link)
  await headingContains(receiver, 'your file is here')
  assert.ok(door.cut('role=sender') > 0, 'no sender socket to cut')
  for (let i = 0; i < 150 && door.open('role=sender&code=') === 0; i++) await sleep(100)
  assert.equal(door.open('role=sender&code='), 1, 'the sender didn’t come back for its link')
  await receiver.click('.button--primary')
  assert.equal(sha256(await downloadReceived(receiver)), kept.file.sha)
  await receiver.close()
  await receive(kept.link, kept.file)
  ok('a dropped connection still leaves the link waiting for its sender, which takes it back')
  await kept.sender.close()

  // Nearby: a closed app leaves the other device's list at once.
  const one = await newPage(await browser.createBrowserContext(), { name: 'Door One' })
  const two = await newPage(await browser.createBrowserContext(), { name: 'Door Two' })
  await one.goto(`${FRONT}/#nearby`)
  await two.goto(`${FRONT}/#nearby`)
  await one.waitForSelector('.device ::-p-text(Door Two)', { timeout: 20_000 })
  await two.close({ runBeforeUnload: false })
  await one.waitForFunction(() => ![...document.querySelectorAll('.device')].some((d) => d.textContent.includes('Door Two')), {
    timeout: 10_000,
  })
  ok('nearby: a closed app leaves the other device’s list at once, without a goodbye on the socket')
} finally {
  await browser.close()
  await door.close()
  cleanup()
}

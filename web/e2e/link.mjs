// Link mode end to end: real browser tabs, real WebRTC transfers.
//
//   BASE_URL=http://127.0.0.1:8080 CHROME_PATH=/usr/bin/google-chrome node e2e/link.mjs
//
// Start the server with ICE_SERVERS='[]' when running offline, so Chrome
// does not wait on unreachable STUN servers. FORCE_RELAY=1 makes both
// browsers use TURN only, which proves TURN and its credentials work:
//
//   FORCE_RELAY=1 BASE_URL=https://yourfile.here npm run e2e
import assert from 'node:assert/strict'
import { BASE, headingContains, launch, makeFile, newPage, ok, savedBytes, scratchDir, sha256, unzip } from './helpers.mjs'

const SIZE = Number(process.env.FILE_BYTES ?? 24 * 1024 * 1024 + 123)

async function shareLink(sender, paths) {
  await sender.goto(BASE)
  await (await sender.$('.dropzone input[type=file]')).uploadFile(...paths)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  return sender.$eval('.link-field', (el) => el.value)
}

console.log('link mode')
const browser = await launch()
const { dir, cleanup } = scratchDir()

try {
  const file = makeFile(dir, 'sample.bin', SIZE)
  const sender = await newPage(browser)
  const link = await shareLink(sender, [file.path])
  assert.match(link, /\/[a-z2-9]{4}#[A-Za-z0-9_-]{22}$/)
  ok(`sender got a link: ${link}`)

  const receiver = await newPage(browser)
  await receiver.goto(link)
  await headingContains(receiver, 'your file is here')
  assert.equal(await receiver.$eval('.slot__name', (el) => el.textContent), 'sample.bin')
  ok('receiver decrypted the file name')

  const started = Date.now()
  await receiver.click('.button--primary')
  const got = await savedBytes(receiver)
  assert.equal(sha256(got), file.sha)
  ok(`${(SIZE / 1024 / 1024).toFixed(1)} MB arrived intact in ${((Date.now() - started) / 1000).toFixed(1)}s`)

  await sender.waitForSelector('.recipient--delivered', { timeout: 10_000 })
  await headingContains(receiver, 'Saved')
  ok('both sides show the transfer as finished')

  const wrongKey = await newPage(browser)
  await wrongKey.goto(link.replace(/#.*/, `#${'A'.repeat(22)}`))
  await headingContains(wrongKey, 'doesn’t match')
  ok('a link with the wrong key is refused')

  const noKey = await newPage(browser)
  await noKey.goto(link.replace(/#.*/, ''))
  await headingContains(noKey, 'missing its key')
  ok('a link without its key says so')

  await sender.close()
  const late = await newPage(browser)
  await late.goto(link)
  await headingContains(late, 'gone', 15_000)
  ok('the link is gone once the sender closes the tab')

  // Several files, including an empty one, arrive as one ZIP in browsers
  // without a folder picker.
  const files = [makeFile(dir, 'notes.txt', 1500), makeFile(dir, 'empty.dat', 0), makeFile(dir, 'photo.raw', 3_000_001)]
  const multiSender = await newPage(browser)
  const multiLink = await shareLink(
    multiSender,
    files.map((f) => f.path),
  )
  const multiReceiver = await newPage(browser)
  await multiReceiver.goto(multiLink)
  await headingContains(multiReceiver, 'your file is here')
  assert.equal(await multiReceiver.$eval('.slot__name', (el) => el.textContent), '3 files')
  await multiReceiver.click('.button--primary')
  const entries = unzip(await savedBytes(multiReceiver))
  assert.deepEqual(
    entries.map((e) => [e.name, sha256(e.data)]),
    files.map((f) => [f.name, f.sha]),
  )
  ok('three files, one of them empty, arrived intact in one ZIP')

  console.log('  all link checks passed\n')
} finally {
  await browser.close()
  cleanup()
}

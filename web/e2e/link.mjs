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
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BASE, clickText, downloadReceived, headingContains, launch, makeFile, newPage, ok, scratchDir, sha256, unzip } from './helpers.mjs'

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
  assert.match(link, /\/[a-z2-9]{5}#[A-Za-z0-9_-]{22}$/)
  ok(`sender got a link: ${link}`)

  await clickText(sender, 'QR code', '.tiles')
  const qr = await sender.waitForSelector('dialog.link-qr[open] .qr svg', { visible: true })
  assert.equal(await qr.evaluate((svg) => svg.dataset.code), link)
  await clickText(sender, 'Done', 'dialog.link-qr[open]')
  await sender.waitForSelector('dialog.link-qr[open]', { hidden: true })
  ok('QR code shows the link to scan')

  const receiver = await newPage(browser)
  await receiver.goto(link)
  await headingContains(receiver, 'your file is here')
  assert.equal(await receiver.$eval('.slot__name', (el) => el.textContent), 'sample.bin')
  ok('receiver decrypted the file name')

  const started = Date.now()
  await receiver.click('.button--primary')
  const got = await downloadReceived(receiver)
  assert.equal(sha256(got), file.sha)
  ok(`${(SIZE / 1024 / 1024).toFixed(1)} MB arrived intact in ${((Date.now() - started) / 1000).toFixed(1)}s`)

  // It arrives in a sheet: the file's name, its size, and ways to keep it.
  assert.equal(await receiver.$eval('dialog.received[open] .modal__title', (el) => el.textContent), 'Your file is here.')
  assert.equal(await receiver.$eval('dialog.received[open] .received__name', (el) => el.textContent), 'sample.bin')
  await clickText(receiver, 'Close', 'dialog.received[open]')
  await receiver.waitForSelector('dialog.received[open]', { hidden: true })
  ok('the receiver gets a sheet with the file to download, and closing it is one tap once it’s kept')

  await sender.waitForSelector('.recipient--delivered', { timeout: 10_000 })
  await headingContains(receiver, 'It arrived')
  ok('both sides show the transfer as finished')

  // Each keeps it in its history. The two pages here are one browser's, so
  // they share one list, and add to it in the same moment: both entries are
  // there, in whichever order they came.
  const stored = () => sender.evaluate(() => JSON.parse(localStorage.getItem('yourfile.history') ?? '[]'))
  for (let tries = 0; (await stored()).length < 2 && tries < 100; tries++) await new Promise((r) => setTimeout(r, 100))
  const kept = await stored()
  assert.deepEqual(
    kept.map((e) => [e.sent, e.names, e.files, e.bytes, e.peer]).sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [false, ['sample.bin'], 1, SIZE, undefined],
      [true, ['sample.bin'], 1, SIZE, undefined],
    ],
  )
  ok('the history says it was sent by link and received by link, neither entry lost to the other')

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
  const entries = unzip(await downloadReceived(multiReceiver))
  assert.deepEqual(
    entries.map((e) => [e.name, sha256(e.data)]),
    files.map((f) => [f.name, f.sha]),
  )
  ok('three files, one of them empty, arrived intact in one ZIP')

  // A folder keeps its folders: picked with the folder picker, it arrives as a
  // ZIP with the same paths inside.
  const tree = join(dir, 'Trip')
  mkdirSync(join(tree, 'Day 1'), { recursive: true })
  const inTree = [makeFile(tree, 'plan.txt', 900), makeFile(join(tree, 'Day 1'), 'beach.raw', 250_000)]
  const folderSender = await newPage(browser)
  await folderSender.goto(BASE)
  await (await folderSender.$('input[aria-label="Choose a folder to share with a link"]')).uploadFile(tree)
  await folderSender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  const folderLink = await folderSender.$eval('.link-field', (el) => el.value)
  const folderReceiver = await newPage(browser)
  await folderReceiver.goto(folderLink)
  await headingContains(folderReceiver, 'your file is here')
  await folderReceiver.click('.button--primary')
  const inZip = unzip(await downloadReceived(folderReceiver))
    .map((e) => [e.name, sha256(e.data)])
    .sort()
  assert.deepEqual(inZip, [
    ['Trip/Day 1/beach.raw', inTree[1].sha],
    ['Trip/plan.txt', inTree[0].sha],
  ])
  ok('a folder arrived with its folders, in a ZIP')

  // Text by link: written on the sender, read and copied on the other side.
  const textSender = await newPage(browser)
  await textSender.goto(BASE)
  await clickText(textSender, 'Text', '.hero')
  await textSender.waitForSelector('dialog[open] textarea')
  const message = 'سلام! The Wi-Fi password is 7f3a-91.'
  await textSender.type('dialog[open] textarea', message)
  await clickText(textSender, 'Make a link', 'dialog[open]')
  await textSender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  assert.equal(await textSender.$eval('.link-card__text', (el) => el.textContent), message)
  const textLink = await textSender.$eval('.link-field', (el) => el.value)
  const textReceiver = await newPage(browser)
  await textReceiver.goto(textLink)
  await headingContains(textReceiver, 'Your text is here')
  assert.equal(await textReceiver.$eval('.text-card p', (el) => el.textContent), message)
  assert.ok(await textReceiver.$('::-p-text(Copy text)'))
  ok('a text sent by link arrived exactly as written')

  console.log('  all link checks passed\n')
} finally {
  await browser.close()
  cleanup()
}

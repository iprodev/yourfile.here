// Nearby mode end to end: two isolated browser profiles on the same network
// find each other, verify a matching code, and exchange files and text.
//
//   BASE_URL=http://127.0.0.1:8080 node e2e/nearby.mjs
import assert from 'node:assert/strict'
import { BASE, clickText, downloadReceived, launch, makeFile, newPage, ok, plain, scratchDir, sha256, unzip } from './helpers.mjs'

const tileFor = (page, name) =>
  page.waitForSelector(`.device ::-p-text(${name})`, { timeout: 15_000 }).then((el) =>
    el.evaluateHandle((n) => n.closest('.device')),
  )

const statusOf = (tile) => tile.$eval('.device__status', (el) => el.textContent)

async function waitStatus(page, name, pattern, timeout = 60_000) {
  await page.waitForFunction(
    (n, source) => {
      const tile = [...document.querySelectorAll('.device')].find((d) => d.querySelector('.device__name')?.textContent === n)
      return tile && new RegExp(source).test(tile.querySelector('.device__status').textContent)
    },
    { timeout },
    name,
    pattern.source,
  )
}

async function dialogTitle(page) {
  await page.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  return plain(await page.$eval('dialog.incoming[open] .modal__title', (el) => el.textContent))
}

console.log('nearby mode')
const browser = await launch()
const { dir, cleanup } = scratchDir()

try {
  // Separate profiles, like two different devices.
  const alpha = await newPage(await browser.createBrowserContext(), { name: 'Alpha Fox' })
  const beta = await newPage(await browser.createBrowserContext(), { name: 'Beta Owl' })
  await alpha.goto(`${BASE}/#nearby`)
  await beta.goto(`${BASE}/#nearby`)

  await tileFor(alpha, 'Beta Owl')
  const alphaOnBeta = await tileFor(beta, 'Alpha Fox')
  assert.equal(await statusOf(alphaOnBeta), 'On this network')
  // Each device's type, under its name in the list and on the radar.
  assert.equal(await alphaOnBeta.$eval('.device__type', (el) => el.textContent), 'Linux computer')
  assert.equal(await beta.$eval('.radar__peer .radar__type', (el) => el.textContent), 'Linux computer')
  ok('devices on the same network found each other, each shown with its type')

  // The radar is a picture of the list, and tapping a device there opens the same file picker.
  const [chooser] = await Promise.all([
    alpha.waitForFileChooser({ timeout: 5_000 }),
    alpha.click('.radar__peer ::-p-text(Beta Owl)'),
  ])
  assert.ok(chooser.isMultiple())
  await chooser.cancel()
  ok('tapping a device on the radar opens its file picker')

  // "Don't see a device?": what to check, with the fixes it can open.
  await clickText(alpha, 'Don’t see a device?')
  await alpha.waitForSelector('dialog.nearby-help[open] ::-p-text(On the same network?)')
  await new Promise((r) => setTimeout(r, 500))
  // The button, not the paragraph that names it.
  await alpha.$$eval('dialog.nearby-help[open] button', (buttons) =>
    buttons.find((b) => b.textContent === 'Connect offline').click(),
  )
  await alpha.waitForSelector('dialog.offline[open]')
  await new Promise((r) => setTimeout(r, 500))
  await alpha.keyboard.press('Escape')
  await alpha.waitForSelector('dialog.offline[open]', { hidden: true })
  ok('“Don’t see a device?” explains, and opens Connect offline')

  // The chime (lib/chime.ts): the notes each page plays, as they start.
  const listen = (page) =>
    page.evaluate(() => {
      window.chimed = []
      const start = OscillatorNode.prototype.start
      OscillatorNode.prototype.start = function (...args) {
        window.chimed.push(Math.round(this.frequency.value))
        return start.apply(this, args)
      }
    })
  const chimed = (page) => page.evaluate(() => window.chimed.splice(0))
  const OFFER = [784, 1175]
  const DONE = [1047, 1319, 1568]
  await Promise.all([listen(alpha), listen(beta)])
  // A browser plays sound only once the person has done something on the page.
  await beta.keyboard.press('Shift')

  // Files, with a code both screens must agree on.
  const files = [makeFile(dir, 'a.bin', 2_000_000), makeFile(dir, 'b.txt', 777)]
  const betaOnAlpha = await tileFor(alpha, 'Beta Owl')
  await (await betaOnAlpha.$('input[type=file]')).uploadFile(...files.map((f) => f.path))
  assert.equal(await dialogTitle(beta), 'Alpha Fox wants to send you 2 files')
  const betaCode = await beta.$eval('dialog.incoming[open] .code', (el) => el.textContent)
  await waitStatus(alpha, 'Beta Owl', /code \d{3} \d{3}/)
  const alphaCode = (await statusOf(await tileFor(alpha, 'Beta Owl'))).match(/\d{3} \d{3}/)[0]
  assert.match(betaCode, /^\d{3} \d{3}$/)
  assert.equal(alphaCode, betaCode)
  ok(`both screens show the same code (${betaCode})`)

  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  // They arrive in a sheet: one shown, both to pick from, nothing saved yet.
  await beta.waitForSelector('dialog.received[open] ::-p-text(Your 2 files are here.)', { timeout: 60_000 })
  assert.equal((await beta.$$('dialog.received[open] .received__thumb')).length, 2)
  await new Promise((r) => setTimeout(r, 500))
  await clickText(beta, 'Close', 'dialog.received[open]')
  await beta.waitForSelector('dialog.received[open] ::-p-text(aren’t saved yet)')
  const entries = unzip(await downloadReceived(beta))
  assert.deepEqual(
    entries.map((e) => [e.name, sha256(e.data)]),
    files.map((f) => [f.name, f.sha]),
  )
  await waitStatus(alpha, 'Beta Owl', /^Sent$/)
  ok('two files arrived intact in a sheet that asks before dropping them, and the sender saw "Sent"')
  assert.deepEqual(await chimed(beta), [...OFFER, ...DONE])
  assert.deepEqual(await chimed(alpha), DONE)
  ok('a sound when the files were offered, and when they were done, on both devices')
  await clickText(beta, 'Close', 'dialog.received[open]')

  // A message.
  await (await (await tileFor(alpha, 'Beta Owl')).$('.device__message')).click()
  await alpha.waitForSelector('dialog[open] textarea')
  const text = 'Wi-Fi password: correct horse battery staple\nsecond line'
  await alpha.type('dialog[open] textarea', text)
  await clickText(alpha, 'Send', 'dialog[open]')
  assert.equal(await dialogTitle(beta), 'Message from Alpha Fox')
  assert.equal(await beta.$eval('dialog.incoming[open] .message', (el) => el.textContent), text)
  // Its direction follows its text, so a Persian message reads right to left.
  assert.equal(await beta.$eval('dialog.incoming[open] .message', (el) => el.dir), 'auto')
  await waitStatus(alpha, 'Beta Owl', /Message delivered/)
  ok('a message arrived exactly as typed')
  await clickText(beta, 'Close', 'dialog.incoming[open]')

  // Sound off on This device: quiet.
  await chimed(beta)
  await beta.click('.chip')
  await clickText(beta, 'Sound', '.settings .switch')
  assert.equal(await beta.evaluate(() => localStorage.getItem('yourfile.sounds')), 'off')
  await beta.click('.app-nav__item[href="#nearby"]')

  // Declining, with the keyboard's Escape.
  await (await (await tileFor(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(files[1].path)
  assert.equal(await dialogTitle(beta), 'Alpha Fox wants to send you a file')
  await new Promise((r) => setTimeout(r, 500))
  await beta.keyboard.press('Escape')
  await waitStatus(alpha, 'Beta Owl', /declined/)
  ok('Escape declines, and the sender is told')
  assert.deepEqual(await chimed(beta), [])
  await beta.click('.chip')
  await clickText(beta, 'Sound', '.settings .switch')
  assert.equal(await beta.evaluate(() => localStorage.getItem('yourfile.sounds')), null)
  // Turned on, it plays once, to hear how it sounds.
  assert.deepEqual(await chimed(beta), DONE)
  await beta.click('.app-nav__item[href="#nearby"]')
  ok('with the sound turned off, nothing sounds; turned on again, it plays once')

  // While a file arrives, Escape (or Android's Back) doesn't cancel it; the
  // Cancel button does, and the sender is told it stopped, not that it
  // couldn't connect.
  const big = makeFile(dir, 'big.bin', 300_000_000)
  await waitStatus(alpha, 'Beta Owl', /^On this network/, 15_000)
  await (await (await tileFor(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(big.path)
  await beta.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  // Enter takes it.
  await new Promise((r) => setTimeout(r, 500))
  await beta.keyboard.press('Enter')
  await beta.waitForSelector('dialog.incoming[open] progress', { timeout: 30_000 })
  await beta.keyboard.press('Escape')
  await new Promise((r) => setTimeout(r, 700))
  assert.ok(await beta.$('dialog.incoming[open] progress'), 'Escape closed the arriving file')
  await clickText(beta, 'Cancel', 'dialog.incoming[open]')
  await waitStatus(alpha, 'Beta Owl', /^Stopped before it finished\.$/, 20_000)
  ok('Enter accepts; then Escape leaves the arriving file alone, Cancel stops it, and the sender reads that it stopped')

  // The sender can stop it too: while they're asked, the request goes away;
  // as it arrives, they read that the sender stopped it. Either way the
  // device can be sent to again straight away.
  const cancelOn = async (page, name) => {
    const button = await (await tileFor(page, name)).$('.device__message')
    assert.equal(await button.evaluate((b) => b.textContent), 'Cancel')
    await button.click()
  }
  await waitStatus(alpha, 'Beta Owl', /^On this network/, 15_000)
  await (await (await tileFor(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(big.path)
  await beta.waitForSelector('dialog.incoming[open]', { timeout: 30_000 })
  await waitStatus(alpha, 'Beta Owl', /code \d{3} \d{3}/)
  await cancelOn(alpha, 'Beta Owl')
  await waitStatus(alpha, 'Beta Owl', /^On this network/, 1_000)
  await beta.waitForSelector('dialog.incoming[open]', { hidden: true, timeout: 10_000 })
  await (await (await tileFor(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(big.path)
  await beta.waitForSelector('dialog.incoming[open] ::-p-text(wants to send)', { timeout: 30_000 })
  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  await beta.waitForSelector('dialog.incoming[open] progress', { timeout: 30_000 })
  await cancelOn(alpha, 'Beta Owl')
  await beta.waitForSelector('dialog.incoming[open] ::-p-text(stopped sending before the files finished.)', { timeout: 10_000 })
  assert.equal(
    plain(await beta.$eval('dialog.incoming[open] .notice--alert', (el) => el.textContent)),
    'Alpha Fox stopped sending before the files finished.',
  )
  await clickText(beta, 'Close', 'dialog.incoming[open]')
  ok('the sender cancels: a request goes away, a file arriving says the sender stopped it')

  // A connection can go quiet, so neither side sees the other close it: the
  // one that stops says so through the server too, and the other is free at once.
  await beta.evaluate(() => {
    window.__close = [RTCPeerConnection.prototype.close, RTCDataChannel.prototype.close]
    RTCPeerConnection.prototype.close = () => {}
    RTCDataChannel.prototype.close = () => {}
  })
  await (await (await tileFor(alpha, 'Beta Owl')).$('input[type=file]')).uploadFile(big.path)
  await beta.waitForSelector('dialog.incoming[open] ::-p-text(wants to send)', { timeout: 30_000 })
  await clickText(beta, 'Accept', 'dialog.incoming[open]')
  await beta.waitForSelector('dialog.incoming[open] progress', { timeout: 30_000 })
  await clickText(beta, 'Cancel', 'dialog.incoming[open]')
  await waitStatus(alpha, 'Beta Owl', /^Stopped before it finished\.$/, 3_000)
  await beta.evaluate(() => {
    ;[RTCPeerConnection.prototype.close, RTCDataChannel.prototype.close] = window.__close
  })
  ok('stopped where the connection can’t say so, the other device is told anyway')

  // History: what arrived in full and what was delivered, the newest first.
  // What was declined or stopped isn't in it.
  const history = async (page) => {
    await page.click('.chip--icon')
    await page.waitForSelector('dialog.history[open]')
    return page.$$eval('dialog.history[open] .history__line', (rows) =>
      rows.map((row) => [
        row.querySelector('.history__title').textContent,
        row.querySelector('.history__who').textContent.replace(/[\u2068\u2069]/g, ''),
      ]),
    )
  }
  assert.deepEqual(await history(beta), [
    ['Text', 'Received from Alpha Fox'],
    ['2 files', 'Received from Alpha Fox'],
  ])
  assert.deepEqual(
    await beta.$$eval('dialog.history[open] .history__names li', (names) => names.map((n) => n.textContent)),
    ['a.bin', 'b.txt'],
  )
  await clickText(beta, 'Done', 'dialog.history[open]')
  assert.deepEqual(await history(alpha), [
    ['Text', 'Sent to Beta Owl'],
    ['2 files', 'Sent to Beta Owl'],
  ])
  // A message's words aren't kept, only that there was one.
  assert.ok(!(await alpha.evaluate(() => localStorage.getItem('yourfile.history'))).includes('correct horse'))
  await clickText(alpha, 'Clear history', 'dialog.history[open]')
  await alpha.waitForSelector('dialog.history[open] ::-p-text(Nothing here yet.)')
  await clickText(alpha, 'Done', 'dialog.history[open]')
  ok('each device’s history lists what it sent and received, without a message’s words, and clears')

  // Turned off in This device, it's emptied and says where to turn it on.
  await beta.click('.chip')
  await clickText(beta, 'Keep a history', '.settings')
  assert.equal(await beta.evaluate(() => localStorage.getItem('yourfile.history')), null)
  assert.deepEqual(await history(beta), [])
  await beta.waitForSelector('dialog.history[open] ::-p-text(History is off.)')
  await clickText(beta, 'Done', 'dialog.history[open]')
  await beta.click('.app-nav__item[href="#nearby"]')
  ok('turning the history off clears it')

  // Pairing with a six-digit code, from the "This device" tab. Then both
  // screens show a code made from what the two devices exchanged, to compare.
  const showPairCode = async () => {
    await clickText(alpha, 'Show a pairing code', '.settings')
    const el = await alpha.waitForSelector('.settings .big-code')
    return (await el.evaluate((n) => n.textContent)).replace(/\D/g, '')
  }
  const comparing = () =>
    Promise.all(
      [alpha, beta].map((page) => page.waitForSelector('.settings .code-line .code').then((el) => el.evaluate((n) => n.textContent))),
    )
  await alpha.click('.chip')
  await beta.click('.chip')
  await beta.type('.settings input[inputmode=numeric]', await showPairCode())
  await clickText(beta, 'Pair', '.settings form')
  const [first, again] = await comparing()
  assert.match(first, /^\d{3} \d{3}$/)
  assert.equal(first, again)
  // The codes differ, say: cancelled on one, the other says so.
  await clickText(beta, 'Cancel', '.settings .inline-form')
  await alpha.waitForSelector('.settings ::-p-text(Pairing was cancelled on the other device.)')
  assert.equal(await alpha.evaluate(() => localStorage.getItem('yourfile.pairings')), null)
  ok('comparing codes, cancelled on one device: the other says so, and neither is paired')

  // Typed on a Persian keyboard: ۱۲۳…
  const persian = [...(await showPairCode())].map((d) => String.fromCharCode(0x06f0 + Number(d))).join('')
  await beta.type('.settings input[inputmode=numeric]', persian)
  await clickText(beta, 'Pair', '.settings form')
  const [code, same] = await comparing()
  assert.equal(code, same)
  assert.notEqual(code, first)
  await clickText(alpha, 'Pair', '.settings .inline-form')
  await alpha.waitForSelector('.settings ::-p-text(Tap Pair on \u2068Beta Owl\u2069 too.)')
  await clickText(beta, 'Pair', '.settings .inline-form')
  await beta.waitForFunction(() => document.querySelector('.settings')?.textContent.includes('Paired with \u2068Alpha Fox\u2069'))
  await alpha.waitForFunction(() => document.querySelector('.settings')?.textContent.includes('Paired with \u2068Beta Owl\u2069'))
  // Both keep the same secret; the server knows the pairing by an id made from it.
  const [kept, theirs] = await Promise.all(
    [alpha, beta].map((page) => page.evaluate(() => JSON.parse(localStorage.getItem('yourfile.pairings')))),
  )
  assert.equal(kept.length, 1)
  assert.equal(kept[0].key, theirs[0].key)
  assert.equal(kept[0].secret, theirs[0].secret)
  assert.equal(Buffer.from(kept[0].secret, 'base64url').length, 32)
  assert.match(kept[0].key, /^[0-9a-f]{64}$/)
  assert.notEqual(kept[0].key, Buffer.from(kept[0].secret, 'base64url').toString('hex'))
  ok('pairing with a code typed in Persian digits, then comparing codes, worked on both sides')

  // A temporary room.
  await clickText(alpha, 'Create a room', '.settings')
  await alpha.waitForSelector('.settings [aria-label^="Room "]')
  const roomCode = await alpha.$eval('.settings [aria-label^="Room "]', (el) => el.textContent)
  assert.match(roomCode, /^[A-Z]{5}$/)
  await beta.type('.settings input[autocapitalize=characters]', roomCode)
  await clickText(beta, 'Join', '.settings')
  await beta.waitForSelector(`.settings ::-p-text(${roomCode})`)
  await beta.click('.app-nav__item[href="#nearby"]')
  await waitStatus(beta, 'Alpha Fox', new RegExp(`On this network, Paired, Room ${roomCode}`), 10_000)
  ok(`paired and in room ${roomCode}: both shown on the device`)

  // Paired, what one sends the other is saved without asking: it arrives in
  // the sheet to keep, with no code to compare and nothing to answer.
  await alpha.click('.app-nav__item[href="#nearby"]')
  await (await (await tileFor(beta, 'Alpha Fox')).$('input[type=file]')).uploadFile(files[0].path)
  await alpha.waitForSelector('dialog.received[open] ::-p-text(Your file is here.)', { timeout: 30_000 })
  assert.equal(sha256(await downloadReceived(alpha)), files[0].sha)
  await waitStatus(beta, 'Alpha Fox', /^Sent$/)
  await clickText(alpha, 'Close', 'dialog.received[open]')
  ok('from a paired device, a file arrived without asking')

  // Turned off on This device, a paired device asks first too.
  await alpha.click('.chip')
  await clickText(alpha, 'Accept from paired devices without asking', '.settings')
  assert.equal(await alpha.evaluate(() => localStorage.getItem('yourfile.acceptPaired')), 'off')
  await alpha.click('.app-nav__item[href="#nearby"]')
  await waitStatus(beta, 'Alpha Fox', /^On this network/, 15_000)
  await (await (await tileFor(beta, 'Alpha Fox')).$('input[type=file]')).uploadFile(files[1].path)
  assert.equal(await dialogTitle(alpha), 'Beta Owl wants to send you a file')
  await clickText(alpha, 'Decline', 'dialog.incoming[open]')
  await waitStatus(beta, 'Alpha Fox', /declined/)
  ok('turned off, a paired device asks first too')

  // A pairing from before pairing was end to end (the server made up its key)
  // asks first, whatever the server says, and says what to do about it.
  await alpha.click('.chip')
  await clickText(alpha, 'Accept from paired devices without asking', '.settings')
  assert.equal(await alpha.evaluate(() => localStorage.getItem('yourfile.acceptPaired')), null)
  await alpha.evaluate(() => {
    const list = JSON.parse(localStorage.getItem('yourfile.pairings'))
    localStorage.setItem('yourfile.pairings', JSON.stringify(list.map(({ secret: _, ...p }) => p)))
  })
  await alpha.reload()
  await alpha.click('.chip')
  await alpha.waitForSelector('.settings ::-p-text(Pair again to receive from it without asking.)')
  await alpha.click('.app-nav__item[href="#nearby"]')
  await waitStatus(beta, 'Alpha Fox', /Paired/, 15_000)
  await (await (await tileFor(beta, 'Alpha Fox')).$('input[type=file]')).uploadFile(files[1].path)
  assert.equal(await dialogTitle(alpha), 'Beta Owl wants to send you a file')
  await clickText(alpha, 'Decline', 'dialog.incoming[open]')
  await waitStatus(beta, 'Alpha Fox', /declined/)
  ok('paired the old way, a device asks first, and the pairing says to pair again')

  // Renaming shows up on the other side.
  await alpha.click('.app-nav__item[href="#nearby"]')
  await beta.click('.chip')
  const nameField = await beta.waitForSelector('.settings input.field')
  await nameField.click({ clickCount: 3 })
  await nameField.type('Gamma Seal')
  await clickText(beta, 'Save', '.settings')
  await tileFor(alpha, 'Gamma Seal')
  ok('a rename reaches the other device')

  console.log('  all nearby checks passed\n')
} finally {
  await browser.close()
  cleanup()
}

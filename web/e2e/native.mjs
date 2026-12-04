// The app's core (app/, Rust) against the web app, end to end: its
// command-line tool receives what a browser shares and shares what a browser
// receives, through the same server, and the two tools send to each other;
// then the same in nearby mode, where the tool is one of a browser's nearby
// devices and both screens have to show the same code.
//
//   cargo build --release --manifest-path app/Cargo.toml
//   BASE_URL=http://127.0.0.1:8080 node e2e/native.mjs
//
// YOURFILE_CLI says where the tool is; without it, the suite skips itself
// when the tool isn't built. With coturn (turnserver) installed, it also runs
// its own relay and a server that hands it out, and checks the app with a
// browser that can only use the relay, as one behind a strict NAT.
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join, relative, resolve } from 'node:path'
import {
  BASE,
  clickText,
  downloadReceived,
  headingContains,
  launch,
  makeFile,
  newPage,
  ok,
  plain,
  qrPhoto,
  scratchDir,
  sha256,
  unzip,
} from './helpers.mjs'

const BUILT = ['release', 'debug'].map((p) => resolve(import.meta.dirname, `../../app/target/${p}/yourfile-cli`))
const CLI = process.env.YOURFILE_CLI ?? BUILT.find((path) => existsSync(path))
if (!CLI || !existsSync(CLI)) {
  if (process.env.YOURFILE_CLI) throw new Error(`no command-line tool at ${CLI}`)
  console.log('native app: skipped (build it first: cargo build --release in app/)\n')
  process.exit(0)
}
const SIZE = Number(process.env.FILE_BYTES ?? 24 * 1024 * 1024 + 123)

/** Runs the tool with --json; its events are read as they come. */
function tool(args) {
  const child = spawn(CLI, ['--json', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  const events = []
  let waiting = []
  let rest = ''
  let errors = ''
  child.stdout.on('data', (data) => {
    rest += data
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const line = rest.slice(0, at).trim()
      rest = rest.slice(at + 1)
      if (line) events.push(JSON.parse(line))
    }
    for (const wake of waiting) wake()
    waiting = []
  })
  child.stderr.on('data', (data) => (errors += data))
  const exited = new Promise((done) => child.on('exit', (code) => done(code)))
  // One that hangs fails its check (no exit code) instead of the whole run.
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 180_000)
  exited.then(() => clearTimeout(watchdog))
  return {
    events,
    exited,
    kill: () => child.kill('SIGINT'),
    /** A line on its stdin: nearby mode's answers to requests. */
    say: (line) => child.stdin.write(`${line}\n`),
    /** The first event that passes `test`, once it has come. */
    async next(test, timeout = 60_000) {
      const until = Date.now() + timeout
      for (;;) {
        const found = events.find(test)
        if (found) return found
        if (Date.now() > until) throw new Error(`no such event; got ${JSON.stringify(events)} ${errors}`)
        await Promise.race([new Promise((r) => waiting.push(r)), exited, new Promise((r) => setTimeout(r, 250))])
      }
    },
  }
}

/** Every file under `dir`, by its path there, with its hash. */
function tree(dir) {
  const out = []
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.push([relative(dir, path), sha256(readFileSync(path))])
    }
  }
  walk(dir)
  return out.sort()
}

// A nearby device's tile in a browser, and what it says (as e2e/nearby.mjs reads them).
const tileFor = (page, name) =>
  page
    .waitForSelector(`.device ::-p-text(${name})`, { timeout: 20_000 })
    .then((el) => el.evaluateHandle((n) => n.closest('.device')))
const statusOf = (tile) => tile.$eval('.device__status', (el) => el.textContent)
async function waitStatus(page, name, pattern, timeout = 90_000) {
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

/** Nearby mode: the app as one of a browser's nearby devices, both ways. */
async function nearbyChecks(browser, dir, big, small, message) {
  const page = await newPage(await browser.createBrowserContext(), { name: 'Gamma Hare' })
  await page.goto(`${BASE}/#nearby`)
  const into = join(dir, 'nearby')
  const listener = tool(['nearby', '--site', BASE, '--name', 'Tin Robot', '--out', into])
  const tile = await tileFor(page, 'Tin Robot')
  assert.equal(await statusOf(tile), 'On this network')
  assert.equal(await tile.$eval('.device__type', (el) => el.textContent), 'Linux computer')
  const seen = await listener.next((e) => e.event === 'peers' && e.peers.some((p) => p.name === 'Gamma Hare'))
  assert.deepEqual(seen.peers.find((p) => p.name === 'Gamma Hare').via, ['network'])
  ok('the app and a browser on one network see each other')

  // A browser sends; both show the same code; the app saves.
  await (await tile.$('input[type=file]')).uploadFile(big.path, small.path)
  const request = await listener.next((e) => e.event === 'request')
  assert.equal(request.name, 'Gamma Hare')
  assert.deepEqual(
    request.files.map((f) => [f.name, f.size]),
    [big, small].map((f) => [f.name, f.size]),
  )
  await waitStatus(page, 'Tin Robot', /code \d{3} \d{3}/)
  const onPage = (await statusOf(await tileFor(page, 'Tin Robot'))).match(/\d{3} \d{3}/)[0]
  assert.equal(request.code, onPage)
  listener.say(`accept ${request.sid}`)
  const done = await listener.next((e) => e.event === 'done' && e.sid === request.sid)
  assert.equal(done.saved.length, 2)
  assert.deepEqual(tree(into), [[big.name, big.sha], [small.name, small.sha]].sort())
  await waitStatus(page, 'Tin Robot', /^Sent$/)
  ok(`a browser sent two files to the app nearby, both showing ${onPage}`)

  // One the app says no to.
  await (await (await tileFor(page, 'Tin Robot')).$('input[type=file]')).uploadFile(small.path)
  const unwanted = await listener.next((e) => e.event === 'request' && e.sid !== request.sid)
  listener.say(`decline ${unwanted.sid}`)
  await waitStatus(page, 'Tin Robot', /declined/)
  ok('and the browser is told when the app declines')

  // A message from the browser.
  await (await (await tileFor(page, 'Tin Robot')).$('.device__message')).click()
  await page.waitForSelector('dialog[open] textarea')
  await page.type('dialog[open] textarea', message)
  await clickText(page, 'Send', 'dialog[open]')
  const note = await listener.next((e) => e.event === 'request' && e.files.length === 0)
  assert.equal(note.text, message)
  assert.equal(note.files.length, 0)
  ok('and a message, exactly as written')

  // The app sends; the browser's dialog shows the code the app has.
  const sender = tool(['nearby', '--site', BASE, '--name', 'Copper Robot', '--to', 'Gamma Hare', big.path, small.path])
  assert.equal(await dialogTitle(page), 'Copper Robot wants to send you 2 files')
  const shown = await page.$eval('dialog.incoming[open] .code', (el) => el.textContent)
  const waiting = await sender.next((e) => e.event === 'transfer' && e.phase === 'waiting')
  assert.match(shown, /^\d{3} \d{3}$/)
  assert.equal(waiting.code, shown)
  await clickText(page, 'Accept', 'dialog.incoming[open]')
  await page.waitForSelector('dialog.received[open] ::-p-text(Your 2 files are here.)', { timeout: 90_000 })
  const entries = unzip(await downloadReceived(page))
  assert.deepEqual(
    entries.map((e) => [e.name, sha256(e.data)]),
    [big, small].map((f) => [f.name, f.sha]),
  )
  assert.equal(await sender.exited, 0)
  await clickText(page, 'Close', 'dialog.received[open]')
  ok(`the app sent two files to a browser nearby, both showing ${shown}`)

  // And a message from the app; then one the browser says no to.
  const noter = tool(['nearby', '--site', BASE, '--name', 'Copper Robot', '--to', 'Gamma Hare', '--text', message])
  assert.equal(await dialogTitle(page), 'Message from Copper Robot')
  assert.equal(await page.$eval('dialog.incoming[open] .message', (el) => el.textContent), message)
  assert.equal(await noter.exited, 0)
  await clickText(page, 'Close', 'dialog.incoming[open]')
  const refused = tool(['nearby', '--site', BASE, '--name', 'Copper Robot', '--to', 'Gamma Hare', small.path])
  assert.match(await dialogTitle(page), /^Copper Robot wants to send you/)
  await clickText(page, 'Decline', 'dialog.incoming[open]')
  assert.equal((await refused.next((e) => e.event === 'transfer' && e.phase === 'declined')).outgoing, true)
  assert.notEqual(await refused.exited, 0)
  ok('a message from the app arrived, and the app is told when the browser declines')

  listener.kill()
  await listener.exited
  await page.close()
}

/**
 * A computer nobody watches: the app pairs with a browser by the code the
 * browser shows (pair), both confirm the second code they show, the app
 * keeps the pairing, and then (nearby --paired) saves what that browser
 * sends without asking, once it proves it's that browser, and turns down
 * one it isn't paired with.
 */
async function pairedChecks(browser, dir, file) {
  const state = join(dir, 'paired', 'state.json')
  const page = await newPage(await browser.createBrowserContext(), { name: 'Pine Fox' })
  await page.goto(`${BASE}/#nearby`)
  await page.click('.chip')
  const showCode = async () => {
    await clickText(page, 'Show a pairing code', '.settings')
    const el = await page.waitForSelector('.settings .big-code')
    return (await el.evaluate((n) => n.textContent)).replace(/\D/g, '')
  }
  const codeOnPage = () => page.waitForSelector('.settings .code-line .code').then((el) => el.evaluate((n) => n.textContent))

  // The codes are said not to match: cancelled on the app, the browser says so.
  const first = await showCode()
  const refused = tool(['--state', state, 'pair', '--site', BASE, '--name', 'Home Server', first])
  const check = await refused.next((e) => e.event === 'pair-check')
  assert.equal(check.code, await codeOnPage())
  refused.say('cancel')
  assert.equal((await refused.next((e) => e.event === 'error')).error, 'pair')
  assert.notEqual(await refused.exited, 0)
  await page.waitForSelector('.settings ::-p-text(Pairing was cancelled on the other device.)')
  assert.equal(existsSync(state), false)
  ok('comparing codes with a browser, cancelled on the app: the browser says so, and nothing is kept')

  const code = await showCode()
  // Typed as it's shown, in two halves.
  const pairing = tool(['--state', state, 'pair', '--site', BASE, '--name', 'Home Server', `${code.slice(0, 3)} ${code.slice(3)}`])
  const compare = await pairing.next((e) => e.event === 'pair-check')
  assert.equal(compare.name, 'Pine Fox')
  assert.match(compare.code, /^\d{3} \d{3}$/)
  assert.equal(compare.code, await codeOnPage())
  assert.notEqual(compare.code, check.code)
  pairing.say('confirm')
  await pairing.next((e) => e.event === 'pair-confirmed')
  await page.waitForSelector('.settings ::-p-text(Does \u2068Home Server\u2069’s screen show the same code?)')
  await clickText(page, 'Pair', '.settings .inline-form')
  const paired = await pairing.next((e) => e.event === 'paired')
  assert.equal(paired.name, 'Pine Fox')
  assert.equal(paired.endToEnd, true)
  assert.equal(await pairing.exited, 0)
  await page.waitForFunction(() => document.querySelector('.settings')?.textContent.includes('Paired with \u2068Home Server\u2069'))
  // Both keep the same pairing: its key, and the secret the server never saw.
  const kept = JSON.parse(readFileSync(state, 'utf8')).pairings
  assert.deepEqual(
    kept.map((p) => p.name),
    ['Pine Fox'],
  )
  const theirs = await page.evaluate(() => JSON.parse(localStorage.getItem('yourfile.pairings')))
  assert.equal(theirs[0].key, kept[0].key)
  assert.equal(theirs[0].secret, kept[0].secret)
  assert.equal(Buffer.from(kept[0].secret, 'base64url').length, 32)
  const listed = tool(['--state', state, 'pair', '--list'])
  assert.deepEqual((await listed.next((e) => e.event === 'pairings')).pairings, [{ name: 'Pine Fox', endToEnd: true }])
  assert.equal(await listed.exited, 0)
  ok('the app paired with a browser by the code the browser showed, both confirmed the second code, and kept the pairing')

  const into = join(dir, 'paired', 'inbox')
  const server = tool(['--state', state, 'nearby', '--site', BASE, '--name', 'Home Server', '--paired', '--out', into])
  assert.deepEqual((await server.next((e) => e.event === 'pairings')).pairings, [{ name: 'Pine Fox', endToEnd: true }])
  await page.click('.app-nav__item[href="#nearby"]')
  await waitStatus(page, 'Home Server', /Paired/)
  await (await (await tileFor(page, 'Home Server')).$('input[type=file]')).uploadFile(file.path)
  const asked = await server.next((e) => e.event === 'request')
  assert.equal(asked.paired, true)
  await server.next((e) => e.event === 'done' && e.sid === asked.sid)
  assert.deepEqual(tree(into), [[file.name, file.sha]])
  await waitStatus(page, 'Home Server', /^Sent$/)
  ok('nearby --paired saved what the paired browser sent, without asking')

  const stranger = await newPage(await browser.createBrowserContext(), { name: 'Odd Crow' })
  await stranger.goto(`${BASE}/#nearby`)
  await (await (await tileFor(stranger, 'Home Server')).$('input[type=file]')).uploadFile(file.path)
  const other = await server.next((e) => e.event === 'request' && e.sid !== asked.sid)
  assert.equal(other.paired, false)
  await server.next((e) => e.event === 'declined' && e.sid === other.sid)
  await waitStatus(stranger, 'Home Server', /declined/)
  assert.deepEqual(tree(into), [[file.name, file.sha]])
  ok('and turned down a browser it isn’t paired with')

  // The app sends to the browser it's paired with: it proves it, and the
  // browser takes it without asking.
  const homeward = tool(['--state', state, 'nearby', '--site', BASE, '--name', 'Home Desk', '--to', 'Pine Fox', file.path])
  await page.waitForSelector('dialog.received[open] ::-p-text(Your file is here.)', { timeout: 60_000 })
  assert.equal(await homeward.exited, 0)
  await clickText(page, 'Close', 'dialog.received[open]')
  ok('and the browser took what the app it’s paired with sent, without asking')

  // The same pairing without its secret, as an older version kept one: the
  // server still says the two are paired, but that isn't enough.
  server.kill()
  await server.exited
  const old = JSON.parse(readFileSync(state, 'utf8'))
  writeFileSync(state, JSON.stringify({ pairings: old.pairings.map(({ secret: _, ...p }) => p) }))
  const careful = tool(['--state', state, 'nearby', '--site', BASE, '--name', 'Home Server', '--paired', '--out', into])
  await careful.next((e) => e.event === 'pairings')
  await waitStatus(page, 'Home Server', /Paired/)
  await (await (await tileFor(page, 'Home Server')).$('input[type=file]')).uploadFile(file.path)
  const unproven = await careful.next((e) => e.event === 'request')
  assert.equal(unproven.paired, false)
  await careful.next((e) => e.event === 'declined' && e.sid === unproven.sid)
  await waitStatus(page, 'Home Server', /declined/)
  careful.kill()
  await careful.exited
  writeFileSync(state, JSON.stringify(old))
  ok('and a pairing without its secret (the old kind) is no reason to take anything')

  const forget = tool(['--state', state, 'pair', '--forget', 'pine fox'])
  assert.equal((await forget.next((e) => e.event === 'forgotten')).count, 1)
  assert.equal(await forget.exited, 0)
  assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')).pairings, [])
  ok('and forgets a pairing when told')
  await page.close()
  await stranger.close()
}

/**
 * Connect offline: the app and a browser find each other by the codes they
 * show, with no server between them, whichever of the two invites. The
 * browser reads the app's code from a photo of it.
 */
async function offlineChecks(browser, dir, big, small) {
  const connected = (page, name) =>
    // Names sit in Unicode isolates, so a Persian name can't reorder the sentence.
    page.waitForSelector(`dialog.offline[open] ::-p-text(Connected to \u2068${name}\u2069)`, { timeout: 30_000 })

  // A browser invites; the app joins and answers.
  const page = await newPage(await browser.createBrowserContext(), { name: 'Delta Wren' })
  await page.goto(`${BASE}/#nearby`)
  await page.click('.choice--card')
  await clickText(page, 'Show my code', 'dialog.offline[open]')
  await page.waitForSelector('dialog.offline[open] .qr svg', { timeout: 10_000 })
  const invite = await page.$eval('dialog.offline[open] .qr svg', (el) => el.dataset.code)
  const into = join(dir, 'offline')
  const joiner = tool(['offline', '--join', invite, '--name', 'Tin Robot', '--out', into])
  const answer = (await joiner.next((e) => e.event === 'code')).code
  assert.match(answer, /^YF1\|a\|/)
  assert.ok(answer.length < 220, `the answer is ${answer.length} characters`)
  await clickText(page, 'Scan their code', 'dialog.offline[open]')
  await (await page.waitForSelector('dialog.offline[open] .offline__photo input')).uploadFile(
    qrPhoto(join(dir, 'answer.png'), answer),
  )
  await connected(page, 'Tin Robot')
  assert.equal((await joiner.next((e) => e.event === 'hello')).name, 'Delta Wren')
  await clickText(page, 'Done', 'dialog.offline[open]')
  const tile = await tileFor(page, 'Tin Robot')
  assert.equal(await statusOf(tile), 'Connected offline')
  ok('the app joined a browser’s Connect offline invitation, and each knows the other’s name')

  await (await tile.$('input[type=file]')).uploadFile(big.path, small.path)
  const request = await joiner.next((e) => e.event === 'request')
  await waitStatus(page, 'Tin Robot', /code \d{3} \d{3}/)
  const onPage = (await statusOf(await tileFor(page, 'Tin Robot'))).match(/\d{3} \d{3}/)[0]
  assert.equal(request.code, onPage)
  joiner.say(`accept ${request.sid}`)
  await joiner.next((e) => e.event === 'done' && e.sid === request.sid)
  assert.deepEqual(tree(into), [[big.name, big.sha], [small.name, small.sha]].sort())
  await waitStatus(page, 'Tin Robot', /^Sent$/)
  ok(`and took two files from it, both showing ${onPage}`)
  joiner.kill()
  await joiner.exited
  await page.close()

  // The app invites; a browser reads its code, and the app is given the browser's answer.
  const inviter = tool(['offline', '--name', 'Copper Robot', big.path, small.path])
  const invitation = (await inviter.next((e) => e.event === 'code')).code
  assert.match(invitation, /^YF1\|o\|/)
  const other = await newPage(await browser.createBrowserContext(), { name: 'Echo Lynx' })
  await other.goto(`${BASE}/#nearby`)
  await other.click('.choice--card')
  await clickText(other, 'Scan a code', 'dialog.offline[open]')
  await (await other.waitForSelector('dialog.offline[open] .offline__photo input')).uploadFile(
    qrPhoto(join(dir, 'invitation.png'), invitation),
  )
  await other.waitForSelector('dialog.offline[open] .qr svg', { timeout: 20_000 })
  inviter.say(await other.$eval('dialog.offline[open] .qr svg', (el) => el.dataset.code))
  await connected(other, 'Copper Robot')
  await clickText(other, 'Done', 'dialog.offline[open]')
  // Connected, it sends what it was given.
  assert.equal(await dialogTitle(other), 'Copper Robot wants to send you 2 files')
  const shown = await other.$eval('dialog.incoming[open] .code', (el) => el.textContent)
  assert.equal((await inviter.next((e) => e.event === 'transfer' && e.phase === 'waiting')).code, shown)
  await clickText(other, 'Accept', 'dialog.incoming[open]')
  await other.waitForSelector('dialog.received[open] ::-p-text(Your 2 files are here.)', { timeout: 90_000 })
  const entries = unzip(await downloadReceived(other))
  assert.deepEqual(
    entries.map((e) => [e.name, sha256(e.data)]),
    [big, small].map((f) => [f.name, f.sha]),
  )
  assert.equal(await inviter.exited, 0)
  ok(`a browser joined the app’s invitation and took two files from it, both showing ${shown}`)
  await other.close()
}

async function shareLink(sender, paths, input = '.dropzone input[type=file]') {
  await sender.goto(BASE)
  await (await sender.$(input)).uploadFile(...paths)
  await sender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
  return sender.$eval('.link-field', (el) => el.value)
}

/**
 * The relay: a browser that can only use it sends to the app and receives
 * from it, through coturn and a server of their own (as e2e/relay.mjs runs them).
 * Then the same coturn as the app's own relay (as YourTURN sets one up).
 */
// Two apps on one network: they find each other by themselves (mDNS), and
// send over QUIC rather than WebRTC, with the server or without it.
async function directChecks(dir, big, small) {
  const into = join(dir, 'direct')
  const shelf = tool(['nearby', '--site', BASE, '--name', 'Oak Shelf', '--yes', '--out', into])
  await shelf.next((e) => e.event === 'status' && e.status === 'online')
  const started = Date.now()
  const desk = tool(['nearby', '--site', BASE, '--name', 'Oak Desk', '--to', 'Oak Shelf', big.path, small.path])
  const sent = await desk.next((e) => e.event === 'transfer' && e.outgoing && e.phase === 'done', 90_000)
  const got = await shelf.next((e) => e.event === 'transfer' && !e.outgoing && e.phase === 'done')
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  assert.equal(await desk.exited, 0)
  assert.ok(sent.direct && got.direct, 'it didn’t go over QUIC')
  assert.match(sent.code, /^\d{3} \d{3}$/)
  assert.equal(got.code, sent.code)
  await shelf.next((e) => e.event === 'done' && e.sid === got.sid)
  assert.deepEqual(tree(into), [[big.name, big.sha], [small.name, small.sha]].sort())
  // The server lists each and each finds the other on the network: shown
  // once. The sender found the receiver there (it sent over QUIC); the
  // receiver may not have found the sender yet when it left.
  const seen = (who, name) => who.events.filter((e) => e.event === 'peers').map((e) => e.peers.filter((p) => p.name === name))
  assert.ok(seen(desk, 'Oak Shelf').some((l) => l.length === 1 && l[0].direct))
  for (const lists of [seen(shelf, 'Oak Desk'), seen(desk, 'Oak Shelf')]) {
    assert.ok(lists.every((l) => l.length <= 1), 'a device was shown twice')
  }
  shelf.kill()
  ok(`two apps on one network found each other and sent over QUIC, both showing ${sent.code}, in ${seconds}s`)

  // Paired with each other: over QUIC too, the one sending proves it, and
  // the other (nearby --paired) takes it without asking.
  const [cedarState, birchState] = [join(dir, 'cedar.json'), join(dir, 'birch.json')]
  const owner = tool(['--state', cedarState, 'pair', '--site', BASE, '--name', 'Cedar Shelf'])
  const shown = (await owner.next((e) => e.event === 'pair-code')).code
  const joiner = tool(['--state', birchState, 'pair', '--site', BASE, '--name', 'Birch Desk', shown])
  const [ownerSees, joinerSees] = await Promise.all([owner, joiner].map((t) => t.next((e) => e.event === 'pair-check')))
  assert.equal(ownerSees.code, joinerSees.code)
  assert.deepEqual([ownerSees.name, joinerSees.name], ['Birch Desk', 'Cedar Shelf'])
  owner.say('confirm')
  joiner.say('y')
  await Promise.all([owner, joiner].map((t) => t.next((e) => e.event === 'paired')))
  assert.deepEqual(await Promise.all([owner.exited, joiner.exited]), [0, 0])
  const pairedInto = join(dir, 'direct-paired')
  const cedar = tool(['--state', cedarState, 'nearby', '--site', BASE, '--name', 'Cedar Shelf', '--paired', '--out', pairedInto])
  await cedar.next((e) => e.event === 'status' && e.status === 'online')
  const birch = tool(['--state', birchState, 'nearby', '--site', BASE, '--name', 'Birch Desk', '--to', 'Cedar Shelf', small.path])
  const proved = await cedar.next((e) => e.event === 'request', 90_000)
  assert.equal(proved.paired, true)
  const arrived = await cedar.next((e) => e.event === 'transfer' && !e.outgoing && e.phase === 'done')
  assert.ok(arrived.direct, 'it didn’t go over QUIC')
  assert.equal(await birch.exited, 0)
  await cedar.next((e) => e.event === 'done' && e.sid === arrived.sid)
  assert.deepEqual(tree(pairedInto), [[small.name, small.sha]])
  cedar.kill()
  await cedar.exited
  ok('two apps paired with each other: over QUIC, one proved it, and the other took it without asking')

  // No server at all.
  const nowhere = 'http://127.0.0.1:9'
  const alone = join(dir, 'direct-alone')
  const pine = tool(['nearby', '--site', nowhere, '--name', 'Pine Shelf', '--yes', '--out', alone])
  const pineDesk = tool(['nearby', '--site', nowhere, '--name', 'Pine Desk', '--to', 'Pine Shelf', small.path])
  const lone = await pineDesk.next((e) => e.event === 'transfer' && e.outgoing && e.phase === 'done', 60_000)
  assert.ok(lone.direct)
  assert.equal(await pineDesk.exited, 0)
  await pine.next((e) => e.event === 'done')
  assert.deepEqual(tree(alone), [[small.name, small.sha]])
  pine.kill()
  ok('and with no server at all')

  // Neither the server nor mDNS: one finds the other at the address someone
  // typed (as on a network that drops what mDNS sends), and both show each other.
  await pine.exited
  const typedInto = join(dir, 'direct-by-address')
  const bay = tool(['--no-mdns', 'nearby', '--site', nowhere, '--name', 'Bay Shelf', '--yes', '--out', typedInto])
  await bay.next((e) => e.event === 'status' && e.status === 'offline')
  const far = tool(['--no-mdns', 'nearby', '--site', nowhere, '--name', 'Bay Far', '--find', '8.8.8.8'])
  const notHere = await far.next((e) => e.event === 'error')
  assert.equal(notHere.error, 'find')
  assert.match(notHere.message, /isn't on this network/)
  far.kill()
  const bayDesk = tool(['--no-mdns', 'nearby', '--site', nowhere, '--name', 'Bay Desk', '--find', '127.0.0.1', '--to', 'Bay Shelf', small.path])
  const there = await bayDesk.next((e) => e.event === 'found' || e.event === 'error', 30_000)
  assert.equal(there.event, 'found', JSON.stringify(there))
  // Every app that answers there is shown (another one left running on this machine would be too).
  await bayDesk.next((e) => e.event === 'peers' && e.peers.some((p) => p.name === 'Bay Shelf' && p.direct))
  const typed = await bayDesk.next((e) => e.event === 'transfer' && e.outgoing && e.phase === 'done', 60_000)
  assert.ok(typed.direct, 'it didn’t go over QUIC')
  assert.equal(await bayDesk.exited, 0)
  await bay.next((e) => e.event === 'done')
  assert.deepEqual(tree(typedInto), [[small.name, small.sha]])
  assert.ok(bay.events.some((e) => e.event === 'peers' && e.peers.some((p) => p.name === 'Bay Desk')), 'the one asked didn’t show the one asking')
  bay.kill()
  await Promise.all([bay.exited, far.exited])
  ok('and with neither: one found the other by its address')

  // Told not to: through the server, over WebRTC, as before.
  const plain = join(dir, 'direct-off')
  const elm = tool(['--no-direct', 'nearby', '--site', BASE, '--name', 'Elm Shelf', '--yes', '--out', plain])
  await elm.next((e) => e.event === 'status' && e.status === 'online')
  const elmDesk = tool(['--no-direct', 'nearby', '--site', BASE, '--name', 'Elm Desk', '--to', 'Elm Shelf', small.path])
  const webrtc = await elmDesk.next((e) => e.event === 'transfer' && e.outgoing && e.phase === 'done', 60_000)
  assert.equal(webrtc.direct, false)
  assert.equal(await elmDesk.exited, 0)
  await elm.next((e) => e.event === 'done')
  assert.deepEqual(tree(plain), [[small.name, small.sha]])
  elm.kill()
  ok('and over WebRTC through the server when told not to')
}

// Two apps on different networks: through the site's relay for apps (an iroh
// relay, with a certificate of its own that the site gives the apps), where
// a direct path can't be had. One of them can only use the relay, like a
// device behind a firewall that lets nothing in or out directly.
async function p2pChecks(dir, file) {
  const bin = resolve(import.meta.dirname, '../../bin/yourfile-here')
  const relayBin = [process.env.IROH_RELAY, 'iroh-relay'].find((p) => p && found(p))
  const docker = !relayBin && found('docker')
  if (!existsSync(bin) || (!relayBin && !docker)) {
    console.log(`  --  relay for apps skipped: ${existsSync(bin) ? 'no iroh-relay (IROH_RELAY, or docker)' : 'build the server first (make build)'}`)
    return
  }
  const host =
    Object.values(networkInterfaces())
      .flat()
      .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'
  const work = join(dir, 'p2p-relay')
  mkdirSync(work, { recursive: true })
  execSync(
    `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=relay.e2e.local ` +
      `-addext "subjectAltName=IP:${host}" -keyout relay.key -out relay.crt`,
    { cwd: work, stdio: 'ignore' },
  )
  const token = randomBytes(16).toString('hex')
  const addr = '127.0.0.1:18097'
  const site = `http://${addr}`
  writeFileSync(
    join(work, 'relay.toml'),
    [
      'enable_relay = true',
      'enable_metrics = false',
      `http_bind_addr = "${host}:3343"`,
      'enable_quic_addr_discovery = true',
      `access.http.url = "${site}/api/p2p/relay-auth"`,
      `access.http.bearer_token = "${token}"`,
      '[tls]',
      `https_bind_addr = "${host}:3342"`,
      `quic_bind_addr = "${host}:7843"`,
      'cert_mode = "Manual"',
      `manual_cert_path = "${relayBin ? join(work, 'relay.crt') : '/relay/relay.crt'}"`,
      `manual_key_path = "${relayBin ? join(work, 'relay.key') : '/relay/relay.key'}"`,
      '',
    ].join('\n'),
  )
  const relayLog = join(work, 'relay.log')
  const relay = relayBin
    ? spawn('sh', ['-c', `exec "$0" "$@" > "${relayLog}" 2>&1`, relayBin, '--config-path', join(work, 'relay.toml')])
    : spawn('docker', ['run', '--rm', '--name', 'yourfile-e2e-relay', '--network', 'host', '-v', `${work}:/relay:ro`,
        'n0computer/iroh-relay:v1.5.0', '--config-path', '/relay/relay.toml'], { stdio: 'ignore' })
  const server = spawn(bin, [], {
    env: {
      ...process.env,
      ADDR: addr,
      ICE_SERVERS: '[]',
      P2P_RELAY_URLS: `https://${host}:3342`,
      P2P_RELAY_QUIC_PORT: '7843',
      P2P_RELAY_CERT: join(work, 'relay.crt'),
      P2P_RELAY_AUTH_TOKEN: token,
    },
    stdio: 'ignore',
  })
  try {
    for (let i = 0; i < 300 && !((await healthy(site)) && (await tcpAnswers(host, 3342))); i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    const config = await (await fetch(`${site}/api/config`)).json()
    assert.equal(config.p2pRelays?.[0]?.url, `https://${host}:3342`)

    const into = join(dir, 'through-the-relay-for-apps')
    const shelf = tool(['nearby', '--site', site, '--name', 'Far Shelf', '--yes', '--out', into])
    await shelf.next((e) => e.event === 'status' && e.status === 'online')
    const desk = tool(['--relay-only', 'nearby', '--site', site, '--name', 'Far Desk', '--to', 'Far Shelf', file.path])
    const sent = await desk.next((e) => e.event === 'transfer' && e.outgoing && ['done', 'failed'].includes(e.phase), 90_000)
    assert.equal(sent.phase, 'done', `the transfer failed: ${JSON.stringify(desk.events.filter((e) => e.event === 'transfer').at(-1))}`)
    assert.ok(sent.direct && sent.relayed, 'it didn’t go over QUIC through the relay')
    const got = await shelf.next((e) => e.event === 'transfer' && !e.outgoing && e.phase === 'done')
    assert.equal(got.code, sent.code)
    assert.equal(await desk.exited, 0)
    await shelf.next((e) => e.event === 'done')
    assert.deepEqual(tree(into), [[file.name, file.sha]])
    shelf.kill()
    // Both say they reached the relay, and the sender which way it went.
    for (const app of [desk, shelf]) {
      assert.ok(app.events.some((e) => e.event === 'relay-for-apps' && e.online), 'an app never said it reached the relay')
    }
    const way = desk.events.find((e) => e.event === 'way')
    assert.deepEqual([way?.over, way?.relayed_last, way?.bytes], ['quic', true, file.size])
    ok(`an app that can only use the relay sent to another over QUIC through the relay for apps, both showing ${sent.code}`)

    // Two that don't look for each other on the network meet through the
    // relay, free to connect directly from there.
    const into2 = join(dir, 'met-through-the-relay-for-apps')
    const shelf2 = tool(['--no-mdns', 'nearby', '--site', site, '--name', 'Met Shelf', '--yes', '--out', into2])
    await shelf2.next((e) => e.event === 'status' && e.status === 'online')
    const desk2 = tool(['--no-mdns', 'nearby', '--site', site, '--name', 'Met Desk', '--to', 'Met Shelf', file.path])
    const sent2 = await desk2.next((e) => e.event === 'transfer' && e.outgoing && ['done', 'failed'].includes(e.phase), 90_000)
    assert.equal(sent2.phase, 'done', `the transfer failed: ${JSON.stringify(sent2)}`)
    // Said right after, on a line that may not have been read yet.
    const way2 = await desk2.next((e) => e.event === 'way')
    assert.equal(way2.over, 'quic', 'it didn’t go over QUIC')
    assert.equal(await desk2.exited, 0)
    await shelf2.next((e) => e.event === 'done')
    shelf2.kill()
    assert.deepEqual(tree(into2), [[file.name, file.sha]])
    const went = way2.relayed_ever ? (way2.relayed_last ? 'through the relay' : 'through the relay, then directly') : 'directly'
    ok(`two apps that don’t look on the network met through the relay for apps and sent over QUIC, ${went}`)
  } finally {
    server.kill()
    relay.kill()
    if (docker) spawn('docker', ['rm', '-f', 'yourfile-e2e-relay'], { stdio: 'ignore' })
  }
}

/** Whether a program is on the PATH (or at that path). */
function found(program) {
  try {
    execSync(`command -v "${program}"`, { shell: '/bin/sh', stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Whether something listens on a TCP port. */
function tcpAnswers(host, port) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.setTimeout(500)
    socket.once('connect', () => (socket.destroy(), resolve(true)))
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => (socket.destroy(), resolve(false)))
  })
}

async function relayChecks(file, small) {
  const turnserver = (() => {
    try {
      return execSync('command -v turnserver', { shell: '/bin/sh' }).toString().trim()
    } catch {
      return ''
    }
  })()
  const bin = resolve(import.meta.dirname, '../../bin/yourfile-here')
  if (!turnserver || !existsSync(bin)) {
    console.log(`  --  relay checks skipped: ${turnserver ? 'build the server first (make build)' : 'coturn (turnserver) is not installed'}`)
    return
  }
  // Browsers don't use loopback relay addresses: the relay sits on a real interface.
  const host =
    Object.values(networkInterfaces())
      .flat()
      .find((a) => a?.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1'
  const secret = randomBytes(16).toString('hex')
  const log = join(dir, 'turn.log')
  const root = resolve(import.meta.dirname, '../..')
  const turn = spawn(
    'sh',
    [
      '-c',
      `exec "$0" "$@" > "${log}" 2>&1`,
      turnserver,
      '-c',
      join(root, 'deploy/turnserver.conf'),
      '--listening-port=3488',
      `--listening-ip=${host}`,
      `--relay-ip=${host}`,
      // Production relays only to public addresses; here both ends are this machine.
      `--allowed-peer-ip=${host}`,
      '--realm=e2e.local',
      `--static-auth-secret=${secret}`,
      '--min-port=49600',
      '--max-port=49640',
      // A relay's per-session limit, as in relay.mjs: what lanes are for.
      '--max-bps=3125000',
      // Every device here is this one machine, one network to the relay: room
      // for all of them at once, and for sessions an ended check leaves behind.
      '--user-quota=96',
      `--pidfile=${join(dir, 'turn.pid')}`,
      '--verbose',
    ],
    { stdio: 'ignore' },
  )
  // The relay for transfers' extra lanes, a second coturn as in production.
  const laneLog = join(dir, 'lanes.log')
  const laneTurn = spawn(
    'sh',
    [
      '-c',
      `exec "$0" "$@" > "${laneLog}" 2>&1`,
      turnserver,
      '-c',
      join(root, 'deploy/turnserver.conf'),
      '--listening-port=3489',
      `--listening-ip=${host}`,
      `--relay-ip=${host}`,
      `--allowed-peer-ip=${host}`,
      '--no-tcp',
      '--realm=e2e.local',
      `--static-auth-secret=${secret}`,
      '--min-port=49650',
      '--max-port=49799',
      '--max-bps=3125000',
      '--user-quota=96',
      `--pidfile=${join(dir, 'lanes.pid')}`,
      '--verbose',
    ],
    { stdio: 'ignore' },
  )
  const addr = '127.0.0.1:18095'
  const site = `http://${addr}`
  const server = spawn(bin, [], {
    env: {
      ...process.env,
      ADDR: addr,
      ICE_SERVERS: '[]',
      TURN_URLS: `turn:${host}:3488?transport=udp`,
      TURN_LANE_URLS: `turn:${host}:3489?transport=udp`,
      TURN_SECRET: secret,
    },
    stdio: 'ignore',
  })
  const allocations = (from = log) => (readFileSync(from, 'utf8').match(/ALLOCATE processed, success/g) ?? []).length
  try {
    for (
      let i = 0;
      i < 50 && !((await healthy(site)) && (await turnAnswers(host, 3488)) && (await turnAnswers(host, 3489)));
      i++
    ) {
      await new Promise((r) => setTimeout(r, 100))
    }

    const before = allocations()
    const lanesBefore = allocations(laneLog)
    const relaySender = await newPage(browser, { relay: true })
    await relaySender.goto(site)
    await (await relaySender.$('.dropzone input[type=file]')).uploadFile(file.path)
    await relaySender.waitForFunction(() => document.querySelector('.link-field')?.value.includes('#'))
    const link = await relaySender.$eval('.link-field', (el) => el.value)
    const into = join(dir, 'through-the-relay')
    const receiver = tool(['receive', link, '--yes', '--out', into])
    assert.equal(await receiver.exited, 0)
    assert.deepEqual(tree(into), [[file.name, file.sha]])
    assert.ok(allocations() > before, 'the relay gave out no session')
    // Lanes: the sender opened more connections, and the app took them.
    const lanes = Math.max(0, ...receiver.events.filter((e) => e.event === 'lanes').map((e) => e.open))
    assert.ok(lanes >= 1, `no lane opened: ${JSON.stringify(receiver.events.filter((e) => e.event === 'lanes'))}`)
    assert.ok(allocations(laneLog) > lanesBefore, 'the lanes’ relay gave out no session')
    ok(`a browser that can only use the relay sent to the app through it, on ${lanes + 1} connections at once`)

    const middle = allocations()
    const lanesMiddle = allocations(laneLog)
    const sender = tool(['send', '--site', site, '--once', file.path])
    const url = (await sender.next((e) => e.event === 'link')).url
    const relayReceiver = await newPage(browser, { relay: true })
    await relayReceiver.goto(url)
    await headingContains(relayReceiver, 'your file is here', 60_000)
    await relayReceiver.click('.button--primary')
    assert.equal(sha256(await downloadReceived(relayReceiver)), file.sha)
    assert.equal(await sender.exited, 0)
    assert.ok(allocations() > middle, 'the relay gave out no session')
    const sent = Math.max(0, ...sender.events.filter((e) => e.event === 'peer').map((e) => e.lanes ?? 0))
    assert.ok(sent >= 1, `the app opened no lane: ${JSON.stringify(sender.events.filter((e) => e.event === 'peer').map((e) => [e.phase, e.confirmed, e.lanes]))}`)
    assert.ok(allocations(laneLog) > lanesMiddle, 'the lanes’ relay gave out no session')
    ok(`and received from the app through it, on ${sent + 1} connections at once`)

    // Two apps, one that can only use the relay: lanes between them too.
    const lanesBetween = allocations(laneLog)
    const appSender = tool(['--relay-only', 'send', '--site', site, '--once', file.path])
    const appUrl = (await appSender.next((e) => e.event === 'link')).url
    const appInto = join(dir, 'app-to-app-through-the-relay')
    const appReceiver = tool(['receive', appUrl, '--yes', '--out', appInto])
    assert.equal(await appReceiver.exited, 0)
    assert.equal(await appSender.exited, 0)
    assert.deepEqual(tree(appInto), [[file.name, file.sha]])
    const dialed = Math.max(0, ...appSender.events.filter((e) => e.event === 'peer').map((e) => e.lanes ?? 0))
    const answered = Math.max(0, ...appReceiver.events.filter((e) => e.event === 'lanes').map((e) => e.open))
    assert.ok(dialed >= 1 && answered >= 1, `lanes: sent on ${dialed}, received on ${answered}`)
    assert.ok(allocations(laneLog) > lanesBetween, 'the lanes’ relay gave out no session')
    ok(`an app that can only use the relay sent to another app on ${dialed + 1} connections at once`)

    // The app's own relay, with credentials as coturn's shared secret makes them.
    const user = `${Math.floor(Date.now() / 1000) + 3600}:app`
    const password = createHmac('sha1', secret).update(user).digest('base64')
    const own = (url = `turn:${host}:3488`, pass = password) => ['--relay', url, '--relay-user', user, '--relay-password', pass]
    const check = async (args) => (await tool([...args, 'relay-check']).next((e) => e.event === 'relay')).result
    assert.equal(await check(own()), 'works')
    assert.equal(await check(own(undefined, 'not-the-password')), 'refused')
    assert.equal(await check(own(`turn:${host}:3488?transport=tcp`)), 'no-udp')
    ok('the app checks its own relay: it works, a wrong password is turned down, and TCP alone is no use to it')

    // Everything through it, on a site that has no relay at all: whatever the
    // relay hands out is the app's own doing.
    const third = allocations()
    const giver = tool([...own(), '--relay-use', 'always', 'send', '--site', BASE, '--once', small.path])
    const shared = (await giver.next((e) => e.event === 'link')).url
    const ownInto = join(dir, 'through-its-own-relay')
    const taker = tool(['receive', shared, '--yes', '--out', ownInto])
    assert.equal(await taker.exited, 0)
    assert.deepEqual(tree(ownInto), [[small.name, small.sha]])
    assert.equal(await giver.exited, 0)
    assert.ok(allocations() > third, 'the app’s own relay gave out no session')
    ok('an app whose own relay takes everything sent through it, on a site with no relay')

    // Nearby too, to another app on its network: QUIC there would show the
    // other app its address, so not that either.
    const fourth = allocations()
    const nearInto = join(dir, 'nearby-through-its-own-relay')
    const shelf = tool(['nearby', '--site', BASE, '--name', 'Own Shelf', '--yes', '--out', nearInto])
    await shelf.next((e) => e.event === 'status' && e.status === 'online')
    const desk = tool([...own(), '--relay-use', 'always', 'nearby', '--site', BASE, '--name', 'Own Desk', '--to', 'Own Shelf', small.path])
    const nearSent = await desk.next((e) => e.event === 'transfer' && e.outgoing && ['done', 'failed'].includes(e.phase), 60_000)
    assert.equal(nearSent.phase, 'done', `the transfer failed: ${JSON.stringify(nearSent)}`)
    assert.equal(nearSent.direct, false, 'it went over QUIC, around its own relay')
    assert.equal(await desk.exited, 0)
    await shelf.next((e) => e.event === 'done')
    shelf.kill()
    assert.deepEqual(tree(nearInto), [[small.name, small.sha]])
    assert.ok(allocations() > fourth, 'the app’s own relay gave out no session')
    ok('and nearby, to another app on its network: through its own relay, not over QUIC')
  } finally {
    server.kill()
    turn.kill()
    laneTurn.kill()
    for (const pid of ['turn.pid', 'lanes.pid']) {
      try {
        process.kill(Number(readFileSync(join(dir, pid), 'utf8')))
      } catch {
        // Gone already.
      }
    }
  }
}

async function healthy(site) {
  try {
    return (await fetch(`${site}/healthz`)).ok
  } catch {
    return false
  }
}

/** Whether coturn answers a request for a relay (with "401": no credentials). */
function turnAnswers(host, port) {
  return new Promise((resolve) => {
    const socket = createSocket('udp4')
    const head = Buffer.alloc(20)
    head.writeUInt16BE(0x0003, 0)
    head.writeUInt32BE(0x2112a442, 4)
    randomBytes(12).copy(head, 8)
    const timer = setTimeout(() => {
      socket.close()
      resolve(false)
    }, 500)
    socket.on('message', () => {
      clearTimeout(timer)
      socket.close()
      resolve(true)
    })
    socket.send(head, port, host)
  })
}

console.log('native app')
const browser = await launch()
const { dir, cleanup } = scratchDir()

try {
  // A browser shares; the app receives.
  const big = makeFile(dir, 'sample.bin', SIZE)
  const notes = makeFile(dir, 'notes.txt', 1500)
  const empty = makeFile(dir, 'empty.dat', 0)
  const sender = await newPage(browser)
  const link = await shareLink(sender, [big.path, notes.path, empty.path])
  const into = join(dir, 'from-browser')
  const started = Date.now()
  const receiver = tool(['receive', link, '--yes', '--out', into])
  const offer = await receiver.next((e) => e.event === 'offer')
  assert.deepEqual(
    offer.files.map((f) => [f.name, f.size]),
    [big, notes, empty].map((f) => [f.name, f.size]),
  )
  assert.equal(await receiver.exited, 0)
  assert.deepEqual(
    tree(into),
    [big, notes, empty].map((f) => [f.name, f.sha]).sort(),
  )
  ok(`the app received three files from a browser, one empty, ${(SIZE / 1e6).toFixed(1)} MB in all, in ${((Date.now() - started) / 1000).toFixed(1)}s`)
  await sender.waitForSelector('.recipient--delivered', { timeout: 10_000 })
  ok('and the browser shows them delivered')

  // A folder keeps its folders.
  const trip = join(dir, 'Trip')
  mkdirSync(join(trip, 'Day 1'), { recursive: true })
  const inTrip = [makeFile(trip, 'plan.txt', 900), makeFile(join(trip, 'Day 1'), 'beach.raw', 250_000)]
  const folderSender = await newPage(browser)
  const folderLink = await shareLink(folderSender, [trip], 'input[aria-label="Choose a folder to share with a link"]')
  const folderInto = join(dir, 'folder-from-browser')
  const folderReceiver = tool(['receive', folderLink, '--yes', '--out', folderInto])
  assert.equal(await folderReceiver.exited, 0)
  assert.deepEqual(tree(folderInto), [
    [join('Trip', 'Day 1', 'beach.raw'), inTrip[1].sha],
    [join('Trip', 'plan.txt'), inTrip[0].sha],
  ])
  ok('a folder from a browser arrived with its folders')

  // A wrong key: the offer doesn't open, and the app says so.
  const wrong = tool(['receive', link.replace(/#.*/, `#${'A'.repeat(22)}`), '--yes', '--out', join(dir, 'wrong')])
  assert.equal((await wrong.next((e) => e.event === 'error')).error, 'bad-key')
  assert.notEqual(await wrong.exited, 0)
  ok('a link with the wrong key is refused')

  // The app shares; a browser receives.
  const appSender = tool(['send', '--site', BASE, '--once', big.path])
  const { url } = await appSender.next((e) => e.event === 'link')
  assert.match(url, /\/[a-z2-9]{5}#[A-Za-z0-9_-]{22}$/)
  const browserReceiver = await newPage(browser)
  await browserReceiver.goto(url)
  await headingContains(browserReceiver, 'your file is here')
  assert.equal(await browserReceiver.$eval('.slot__name', (el) => el.textContent), 'sample.bin')
  const sentAt = Date.now()
  await browserReceiver.click('.button--primary')
  assert.equal(sha256(await downloadReceived(browserReceiver)), big.sha)
  ok(`a browser received ${(SIZE / 1e6).toFixed(1)} MB from the app in ${((Date.now() - sentAt) / 1000).toFixed(1)}s`)
  assert.equal(await appSender.exited, 0)
  assert.ok(appSender.events.some((e) => e.event === 'peer' && e.phase === 'delivered'))
  ok('and the app saw it delivered, and stopped (--once)')

  // Several files, an empty one and a folder from the app: one ZIP, folders kept.
  const several = tool(['send', '--site', BASE, '--once', notes.path, empty.path, trip])
  const severalLink = (await several.next((e) => e.event === 'link')).url
  const zipReceiver = await newPage(browser)
  await zipReceiver.goto(severalLink)
  await headingContains(zipReceiver, 'your file is here')
  assert.equal(await zipReceiver.$eval('.slot__name', (el) => el.textContent), '4 files')
  await zipReceiver.click('.button--primary')
  const inZip = unzip(await downloadReceived(zipReceiver))
    .map((e) => [e.name, sha256(e.data)])
    .sort()
  assert.deepEqual(inZip, [
    ['Trip/Day 1/beach.raw', inTrip[1].sha],
    ['Trip/plan.txt', inTrip[0].sha],
    ['empty.dat', empty.sha],
    ['notes.txt', notes.sha],
  ])
  assert.equal(await several.exited, 0)
  ok('four files from the app, one empty and two in folders, arrived in one ZIP with their folders')

  // A message.
  const message = 'سلام! The Wi-Fi password is 7f3a-91.'
  const texter = tool(['send', '--site', BASE, '--once', '--text', message])
  const textLink = (await texter.next((e) => e.event === 'link')).url
  const reader = await newPage(browser)
  await reader.goto(textLink)
  await headingContains(reader, 'Your text is here')
  assert.equal(await reader.$eval('.text-card p', (el) => el.textContent), message)
  assert.equal(await texter.exited, 0)
  ok('a message from the app arrived exactly as written')

  // A browser with the wrong key, against the app.
  const guarded = tool(['send', '--site', BASE, big.path])
  const guardedLink = (await guarded.next((e) => e.event === 'link')).url
  const wrongBrowser = await newPage(browser)
  await wrongBrowser.goto(guardedLink.replace(/#.*/, `#${'A'.repeat(22)}`))
  await headingContains(wrongBrowser, 'doesn’t match')
  guarded.kill()
  assert.equal(await guarded.exited, 0)
  ok('a browser with the wrong key is refused by the app’s link too')

  // The app to the app.
  const appToApp = tool(['send', '--site', BASE, '--once', big.path, trip, '--text', message])
  const appLink = (await appToApp.next((e) => e.event === 'link')).url
  const appInto = join(dir, 'from-app')
  const appReceiver = tool(['receive', appLink, '--yes', '--out', appInto])
  const appOffer = await appReceiver.next((e) => e.event === 'offer')
  assert.equal(appOffer.text, message)
  assert.equal(await appReceiver.exited, 0)
  assert.equal(await appToApp.exited, 0)
  assert.deepEqual(tree(appInto), [
    [join('Trip', 'Day 1', 'beach.raw'), inTrip[1].sha],
    [join('Trip', 'plan.txt'), inTrip[0].sha],
    ['sample.bin', big.sha],
  ])
  ok('the app sent files, folders and a message to another app')

  await nearbyChecks(browser, dir, big, inTrip[0], message)
  await pairedChecks(browser, dir, inTrip[0])
  if (process.env.FORCE_RELAY === '1') console.log('  --  two apps on one network skipped: they never use the relay')
  else await directChecks(dir, big, inTrip[0])
  if (process.env.FORCE_RELAY === '1') console.log('  --  Connect offline skipped: it never uses the relay')
  else await offlineChecks(browser, dir, big, inTrip[0])

  await relayChecks(big, inTrip[0])
  if (process.env.FORCE_RELAY === '1') console.log('  --  relay for apps skipped: the site’s own is checked as it is')
  else await p2pChecks(dir, big)

  // The app stopped sharing that link once it was delivered (--once): it's gone.
  const late = tool(['receive', appLink, '--yes', '--out', join(dir, 'late')])
  assert.equal((await late.next((e) => e.event === 'error')).error, 'gone')
  assert.notEqual(await late.exited, 0)
  ok('a link the app stopped sharing is gone')

  console.log('  all native app checks passed\n')
} finally {
  await browser.close()
  cleanup()
}

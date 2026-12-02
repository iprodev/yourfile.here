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
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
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
  // The server lists each and each found the other on the network: shown once.
  const seen = (who, name) => who.events.filter((e) => e.event === 'peers').map((e) => e.peers.filter((p) => p.name === name))
  for (const lists of [seen(shelf, 'Oak Desk'), seen(desk, 'Oak Shelf')]) {
    assert.ok(lists.some((l) => l.length === 1 && l[0].direct))
    assert.ok(lists.every((l) => l.length <= 1))
  }
  shelf.kill()
  ok(`two apps on one network found each other and sent over QUIC, both showing ${sent.code}, in ${seconds}s`)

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
  if (process.env.FORCE_RELAY === '1') console.log('  --  two apps on one network skipped: they never use the relay')
  else await directChecks(dir, big, inTrip[0])
  if (process.env.FORCE_RELAY === '1') console.log('  --  Connect offline skipped: it never uses the relay')
  else await offlineChecks(browser, dir, big, inTrip[0])

  await relayChecks(big, inTrip[0])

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

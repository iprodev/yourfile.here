// The relay for apps on a live site, from wherever this runs: two copies of
// the app's command-line tool on this machine send a file to each other in
// nearby mode through the site, once only through the relay for apps (one of
// them can't take a direct path) and once free to connect directly, which
// they then start through the relay too (they don't look for each other on
// the network). Before that it checks, the way an app does, that the relay
// answers over TCP with the certificate the site hands out, and that its UDP
// port for QUIC address discovery answers.
//
// Not a suite: it starts no server or relay of its own, needs no root, and
// changes nothing on this machine (no iptables, no sysctl).
//
//   cargo build --release --manifest-path app/Cargo.toml -p yourfile-cli
//   node web/e2e/live-p2p.mjs                      # https://yourfile.here
//   BASE_URL=https://other.example node web/e2e/live-p2p.mjs
//
// YOURFILE_CLI says where the tool is; LIVE_MB how big the file is (16).
// On GitHub: the "Live check" workflow (gh workflow run live.yml) runs it
// from outside the server's network. It exits 0 when everything worked.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { connect } from 'node:tls'

const BASE = (process.env.BASE_URL ?? 'https://yourfile.here').replace(/\/+$/, '')
const CLI = process.env.YOURFILE_CLI ?? resolve(import.meta.dirname, '../../app/target/release/yourfile-cli')
const MB = Number(process.env.LIVE_MB ?? 16)

const problems = []
const results = []
const ok = (text) => console.log(`  ok  ${text}`)
const bad = (text) => {
  problems.push(text)
  console.log(`  ✘   ${text}`)
}

if (!existsSync(CLI)) {
  console.log(`No command-line tool at ${CLI}. Build it: cargo build --release --manifest-path app/Cargo.toml -p yourfile-cli`)
  process.exit(2)
}

console.log(`relay for apps on ${BASE}`)
const relay = await preflight()
if (relay) {
  const work = mkdtempSync(join(tmpdir(), 'yourfile-live-'))
  try {
    const file = join(work, 'live.bin')
    const bytes = randomBytes(Math.round(MB * 1024 * 1024))
    writeFileSync(file, bytes)
    const sha = createHash('sha256').update(bytes).digest('hex')
    // Neither looks for the other on this network (mDNS): they meet through the site.
    await run('only through the relay for apps', work, file, sha, { desk: ['--relay-only'], shelf: ['--no-mdns'] })
    await run('free to connect directly', work, file, sha, { desk: ['--no-mdns'], shelf: ['--no-mdns'] })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

console.log()
for (const line of results) console.log(line)
if (problems.length) {
  console.log(`\n${problems.length} problem(s):`)
  for (const p of problems) console.log(`  - ${p}`)
  process.exit(1)
}
console.log('\nEverything worked.')

/** The site's relay for apps, reached the way an app reaches it: null when it can't be. */
async function preflight() {
  let config
  try {
    const response = await fetch(`${BASE}/api/config`, { signal: AbortSignal.timeout(10_000) })
    config = await response.json()
  } catch (e) {
    bad(`the site's configuration (${BASE}/api/config) didn't come: ${e.message}`)
    return null
  }
  const relay = config.p2pRelays?.[0]
  if (!relay?.url) {
    bad('the site hands out no relay for apps (P2P_RELAY_URLS is empty, or the relay is off)')
    return null
  }
  const url = new URL(relay.url)
  const port = Number(url.port || 443)
  ok(`the site hands out its relay for apps: ${relay.url}${relay.quicPort ? `, QUIC address discovery on UDP ${relay.quicPort}` : ''}${relay.cert ? ', with a certificate of its own' : ''}`)

  let addresses
  try {
    addresses = (await lookup(url.hostname, { all: true, family: 4 })).map((a) => a.address)
    ok(`${url.hostname} is ${addresses.join(', ')}`)
  } catch (e) {
    bad(`${url.hostname} doesn't resolve (${e.code ?? e.message})`)
    return null
  }

  const ca = relay.cert ? `-----BEGIN CERTIFICATE-----\n${relay.cert.match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n` : undefined
  let reached = false
  for (const address of addresses) {
    const answer = await ping(address, port, url.hostname, ca)
    if (answer === 200) {
      ok(`TCP ${port} at ${address}: the relay answers, with the certificate the site hands out`)
      reached = true
    } else {
      bad(`TCP ${port} at ${address}: ${answer}`)
    }
  }

  if (relay.quicPort) {
    for (const address of addresses) {
      if (await quicAnswers(address, relay.quicPort)) {
        ok(`UDP ${relay.quicPort} at ${address}: QUIC answers (apps learn their public address there)`)
      } else {
        bad(`UDP ${relay.quicPort} at ${address}: no answer to QUIC, so apps can't learn their public address there: blocked on the way (a firewall, here or the hosting company's), or nothing listens`)
      }
    }
  }
  return reached ? relay : null
}

/** GET /ping over TLS, trusting only `ca` when given: 200, or what went wrong, in words. */
function ping(address, port, name, ca) {
  return new Promise((done) => {
    let said = ''
    // A relay named by its address is checked against that address.
    const servername = isIP(name) ? undefined : name
    const socket = connect({ host: address, port, servername, ca, timeout: 8000 }, () => {
      socket.write(`GET /ping HTTP/1.1\r\nHost: ${name}:${port}\r\nConnection: close\r\n\r\n`)
    })
    socket.setEncoding('utf8')
    socket.on('data', (data) => (said += data))
    socket.on('end', () => {
      const status = Number(said.match(/^HTTP\/1\.1 (\d+)/)?.[1])
      done(status === 200 ? 200 : `the relay answered "${said.split('\r\n')[0]}" instead of 200`)
    })
    socket.on('timeout', () => {
      socket.destroy()
      done('no answer in 8 s: something drops TCP to it on the way (a firewall, here or the hosting company\'s)')
    })
    socket.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') done('refused: nothing listens there, or a firewall turns it away')
      else if (e.code === 'ETIMEDOUT' || e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') done(`unreachable (${e.code}): blocked on the way`)
      else if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|DEPTH_ZERO/.test(e.code ?? e.message))
        done(`its certificate isn't the one the site hands out, or isn't for ${name} (${e.code ?? e.message})`)
      else done(`${e.code ?? ''} ${e.message}`.trim())
    })
  })
}

/** Whether a QUIC server answers at address:port: a packet of a version none
 * speaks gets a version negotiation back (RFC 9000, 6.1). */
function quicAnswers(address, port) {
  return new Promise((done) => {
    const socket = createSocket('udp4')
    const dcid = randomBytes(8)
    const packet = Buffer.alloc(1200)
    packet[0] = 0xc0
    packet.writeUInt32BE(0x1a2a3a4a, 1)
    packet[5] = dcid.length
    dcid.copy(packet, 6)
    packet[14] = 8
    randomBytes(8).copy(packet, 15)
    let tries = 0
    const finish = (answer) => {
      clearInterval(again)
      socket.close()
      done(answer)
    }
    socket.on('message', (msg) => {
      if (msg.length >= 7 && msg[0] & 0x80 && msg.readUInt32BE(1) === 0) finish(true)
    })
    socket.on('error', () => finish(false))
    const send = () => (tries++ < 4 ? socket.send(packet, port, address) : finish(false))
    const again = setInterval(send, 1500)
    send()
  })
}

/** One transfer between two copies of the tool, both in nearby mode on the site. */
async function run(what, work, file, sha, args) {
  const tag = randomBytes(3).toString('hex')
  const shelfName = `Live shelf ${tag}`
  const into = join(work, `into-${tag}`)
  const shelf = tool([...args.shelf, 'nearby', '--site', BASE, '--name', shelfName, '--yes', '--out', into])
  let desk = null
  try {
    await shelf.next((e) => e.event === 'status' && e.status === 'online', 30_000)
    desk = tool([...args.desk, 'nearby', '--site', BASE, '--name', `Live desk ${tag}`, '--to', shelfName, file])
    const end = await desk.next((e) => e.event === 'transfer' && e.outgoing && ['done', 'failed', 'declined', 'stopped'].includes(e.phase), 180_000)
    const way = desk.events.find((e) => e.event === 'way')
    const notes = relayNotes(desk.events, shelf.events)
    if (end.phase !== 'done') {
      bad(`${what}: the transfer ${end.phase}${notes}`)
      results.push(`${what}: ${end.phase}`)
      return
    }
    await shelf.next((e) => e.event === 'transfer' && !e.outgoing && e.phase === 'done', 30_000)
    const got = readdirSync(into).map((name) => createHash('sha256').update(readFileSync(join(into, name))).digest('hex'))
    const intact = got.length === 1 && got[0] === sha
    const path = !way
      ? 'path unknown'
      : way.over !== 'quic'
        ? 'over WebRTC through the server (QUIC didn’t connect in time)'
        : way.relayed_ever && way.relayed_last
          ? 'over QUIC, through the relay for apps'
          : way.relayed_ever
            ? 'over QUIC, through the relay for apps at first, then directly'
            : 'over QUIC, directly'
    const rate = way?.seconds > 0 ? `${(way.bytes / way.seconds / 1e6).toFixed(1)} MB/s` : 'speed unknown'
    const line = `${what}: ${((way?.bytes ?? 0) / 1e6).toFixed(1)} MB ${path}, in ${way?.seconds ?? '?'} s (${rate}), ${intact ? 'arrived intact' : 'ARRIVED DAMAGED'}`
    results.push(line)
    if (!intact) bad(`${what}: the file that arrived isn't the one sent`)
    else if (what.startsWith('only') && !(way?.over === 'quic' && way.relayed_last)) bad(`${what}: it didn't go through the relay for apps (${path})${notes}`)
    else if (way?.over !== 'quic') bad(`${what}: ${path}${notes}`)
    else ok(line)
  } catch (e) {
    bad(`${what}: ${e.message.slice(0, 300)}${relayNotes(desk?.events ?? [], shelf.events)}`)
  } finally {
    desk?.kill()
    shelf.kill()
    await Promise.all([desk?.exited, shelf.exited])
  }
}

/** What the two apps said about the relay for apps, when they weren't simply connected to it. */
function relayNotes(desk, shelf) {
  const notes = new Map()
  for (const [who, events] of [['the sending app', desk], ['the receiving app', shelf]]) {
    const said = events.filter((e) => e.event === 'relay-for-apps')
    if (said.some((e) => e.online)) continue
    const denied = said.findLast((e) => e.denied)
    const failed = said.findLast((e) => e.error)
    const note = denied
      ? `the relay turned it away (${denied.denied}): it lets in only apps the site knows, asking the site with P2P_RELAY_AUTH_TOKEN, which must be the same for both`
      : failed
        ? `it couldn't reach the relay (${failed.error})`
        : 'it never reached the relay'
    notes.set(note, [...(notes.get(note) ?? []), who])
  }
  return [...notes].map(([note, who]) => `; ${who.join(' and ')}: ${note}`).join('')
}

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
      if (line.startsWith('{')) events.push(JSON.parse(line))
    }
    for (const wake of waiting) wake()
    waiting = []
  })
  child.stderr.on('data', (data) => (errors += data))
  const exited = new Promise((done) => child.on('exit', (code) => done(code)))
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 300_000)
  exited.then(() => clearTimeout(watchdog))
  return {
    events,
    exited,
    kill: () => child.exitCode === null && child.kill('SIGINT'),
    async next(test, timeout) {
      const until = Date.now() + timeout
      for (;;) {
        const found = events.find(test)
        if (found) return found
        if (Date.now() > until || child.exitCode !== null) {
          const last = events.filter((e) => e.event === 'transfer').at(-1)
          throw new Error(`waited in vain${last ? `; last: ${last.phase}` : ''}${errors ? `; ${errors.trim().split('\n').at(-1)}` : ''}`)
        }
        await Promise.race([new Promise((r) => waiting.push(r)), exited, new Promise((r) => setTimeout(r, 250))])
      }
    },
  }
}

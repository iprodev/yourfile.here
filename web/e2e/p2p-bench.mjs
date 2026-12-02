// How fast one app sends to another over the internet: over their own QUIC
// connection (app/core/src/direct.rs, iroh with BBR) against WebRTC through
// the relay with extra lanes, on the same simulated path. Not part of the e2e
// suites.
//
// The two apps are on networks of their own (Linux network namespaces, with
// no route between them), and everything between them goes through
// tools/netsim: a delay each way, random loss, and a line of a given speed
// with a router queue. Over QUIC the sender reaches the receiver at netsim's
// address; over WebRTC both use the relay, the sender through netsim, as a
// device behind a strict NAT would. One impaired hop either way.
//
// Needs root (for the namespaces), coturn (turnserver), Go, the server and
// the app's tool (make build && make app):
//
//   sudo node e2e/p2p-bench.mjs
//   BENCH_DELAY=40 BENCH_LOSS=0.01 BENCH_MBIT=50 BENCH_MB=50 BENCH_RUNS=3 sudo -E node e2e/p2p-bench.mjs
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeFile, scratchDir } from './helpers.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const CLI = process.env.YOURFILE_CLI ?? join(ROOT, 'app/target/release/yourfile-cli')
const SERVER = join(ROOT, 'bin/yourfile-here')
const DELAY = Number(process.env.BENCH_DELAY ?? 25)
const LOSS = Number(process.env.BENCH_LOSS ?? 0.005)
const MBIT = Number(process.env.BENCH_MBIT ?? 100)
const MB = Number(process.env.BENCH_MB ?? 60)
const RUNS = Number(process.env.BENCH_RUNS ?? 1)
for (const need of [CLI, SERVER]) if (!existsSync(need)) throw new Error(`${need} is missing (make build && make app)`)

// The host's side of each network, and the device's.
const DESK = { ns: 'yfbench-desk', host: '10.78.0.1', me: '10.78.0.2', link: 'yfbd' }
const SHELF = { ns: 'yfbench-shelf', host: '10.77.0.1', me: '10.77.0.2', link: 'yfbs' }
const P2P_PORT = 4433

// The two networks have no way out but to the host: no proxy either.
const direct = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)))
const sh = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'pipe' })
const children = []
const start = (cmd, args, opts = {}) => {
  const child = spawn(cmd, args, { stdio: 'ignore', ...opts })
  children.push(child)
  return child
}

function network({ ns, host, me, link }) {
  sh('ip', 'netns', 'add', ns)
  sh('ip', 'link', 'add', `${link}0`, 'type', 'veth', 'peer', 'name', `${link}1`)
  sh('ip', 'link', 'set', `${link}1`, 'netns', ns)
  sh('ip', 'addr', 'add', `${host}/24`, 'dev', `${link}0`)
  sh('ip', 'link', 'set', `${link}0`, 'up')
  sh('ip', '-n', ns, 'addr', 'add', `${me}/24`, 'dev', `${link}1`)
  sh('ip', '-n', ns, 'link', 'set', `${link}1`, 'up')
  sh('ip', '-n', ns, 'link', 'set', 'lo', 'up')
  // The host's addresses are reachable (local delivery); the other network isn't.
  sh('ip', '-n', ns, 'route', 'add', 'default', 'via', host)
}

function teardown() {
  for (const child of children) child.kill('SIGKILL')
  for (const { ns, link } of [DESK, SHELF]) {
    try {
      sh('ip', 'link', 'del', `${link}0`)
    } catch {}
    try {
      sh('ip', 'netns', 'del', ns)
    } catch {}
  }
}

/** The tool in a network; resolves each event `next` asks for as it comes. */
function tool(where, args) {
  const child = spawn('ip', ['netns', 'exec', where.ns, CLI, '--json', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...direct, RUST_LOG: process.env.BENCH_LOG ?? 'warn' },
  })
  children.push(child)
  const events = []
  const waiting = []
  let rest = ''
  let errors = ''
  child.stderr.on('data', (data) => (errors += data))
  child.on('exit', (code) => {
    for (const w of waiting) if (!w.done) (w.done = true), w.reject(new Error(`the tool left (${code}): ${JSON.stringify(events.slice(-3))} ${errors.slice(-400)}`))
  })
  child.stdout.on('data', (data) => {
    rest += data
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const event = { ...JSON.parse(rest.slice(0, at)), at: performance.now() }
      rest = rest.slice(at + 1)
      events.push(event)
      for (const w of waiting) if (!w.done && w.test(event)) (w.done = true), w.resolve(event)
    }
  })
  return {
    events,
    next: (test, ms = 300_000) =>
      new Promise((resolve, reject) => {
        const found = events.find(test)
        if (found) return resolve(found)
        waiting.push({ test, resolve, reject })
        setTimeout(() => reject(new Error(`no such event: ${JSON.stringify(events.slice(-3))}`)), ms)
      }),
    exited: new Promise((done) => child.on('exit', done)),
    kill: () => child.kill('SIGINT'),
  }
}

async function run(file, dir, quic, secret) {
  const site = (where) => `http://${where.host}:18098`
  const into = join(dir, `into-${quic ? 'quic' : 'webrtc'}`)
  const user = `${Math.floor(Date.now() / 1000) + 3600}:bench`
  const own = ['--relay', `turn:${SHELF.host}:3478`, '--relay-user', user, '--relay-password', createHmac('sha1', secret).update(user).digest('base64'), '--relay-use', 'always']
  const shelfArgs = quic ? ['--p2p-port', String(P2P_PORT)] : ['--no-direct', ...own]
  const shelf = tool(SHELF, [...(quic ? [] : ['--no-direct', ...own]), 'nearby', '--site', site(SHELF), '--name', 'Bench Shelf', '--room', 'new', '--yes', '--out', into, ...(quic ? shelfArgs : [])])
  const room = (await shelf.next((e) => e.event === 'room' && e.code)).code
  const deskArgs = quic ? ['--to-addr', `${DESK.host}:${P2P_PORT}`] : []
  const desk = tool(DESK, [...(quic ? [] : ['--no-direct', '--relay-only']), 'nearby', '--site', site(DESK), '--name', 'Bench Desk', '--room', room, '--to', 'Bench Shelf', ...deskArgs, file.path])
  const moving = await desk.next((e) => e.event === 'transfer' && e.phase === 'moving')
  const end = await desk.next((e) => e.event === 'transfer' && !['connecting', 'waiting', 'moving'].includes(e.phase))
  await desk.exited
  shelf.kill()
  await shelf.exited
  rmSync(into, { recursive: true, force: true })
  if (end.phase !== 'done') throw new Error(`${quic ? 'QUIC' : 'WebRTC'}: ${end.phase}`)
  if (end.direct !== quic) throw new Error(`${quic ? 'QUIC' : 'WebRTC'} went the other way`)
  const lanes = Math.max(...desk.events.filter((e) => e.event === 'transfer').map((e) => e.lanes ?? 0))
  return { speed: file.size / 1e6 / ((end.at - moving.at) / 1000), lanes }
}

const { dir, cleanup } = scratchDir()
process.on('exit', teardown)
try {
  teardown()
  network(DESK)
  network(SHELF)
  const secret = randomBytes(16).toString('hex')
  const netsim = join(dir, 'netsim')
  sh('go', 'build', '-o', netsim, join(ROOT, 'tools/netsim/main.go'))
  const turn = (port, min, max) =>
    start('turnserver', ['-c', join(ROOT, 'deploy/turnserver.conf'), `--listening-port=${port}`, `--listening-ip=${SHELF.host}`,
      `--relay-ip=${SHELF.host}`, `--allowed-peer-ip=${SHELF.host}`, '--realm=bench.local', `--static-auth-secret=${secret}`,
      `--min-port=${min}`, `--max-port=${max}`, '--user-quota=100', '--no-tcp', '--no-cli', `--pidfile=${join(dir, `turn${port}.pid`)}`])
  turn(3478, 49800, 49900)
  turn(3481, 49901, 49999)
  // Everything the desk sends goes through netsim: to the relays (as WebRTC
  // does), or straight to the shelf's QUIC port.
  start(netsim, ['-listen', [3479, 3480, P2P_PORT].map((p) => `${DESK.host}:${p}`).join(','),
    '-upstream', [`${SHELF.host}:3478`, `${SHELF.host}:3481`, `${SHELF.me}:${P2P_PORT}`].join(','),
    '-delay', `${DELAY}ms`, '-loss', String(LOSS), '-up', String(MBIT), '-down', String(MBIT), '-queue', '100ms'])
  start(SERVER, [], {
    env: { ...process.env, ADDR: '0.0.0.0:18098', ICE_SERVERS: '[]', TURN_SECRET: secret,
      TURN_URLS: `turn:${DESK.host}:3479?transport=udp`, TURN_LANE_URLS: `turn:${DESK.host}:3480?transport=udp` },
  })
  await new Promise((r) => setTimeout(r, 1500))
  mkdirSync(dir, { recursive: true })
  const file = makeFile(dir, 'bench.bin', MB * 1e6)
  console.log(`two apps on networks of their own: ${MB} MB, ${DELAY * 2} ms round trip, ${LOSS * 100}% loss, ${MBIT} Mbit/s each way`)
  const speeds = { quic: [], webrtc: [] }
  for (let i = 0; i < RUNS; i++) {
    speeds.quic.push((await run(file, dir, true, secret)).speed)
    const webrtc = await run(file, dir, false, secret)
    speeds.webrtc.push(webrtc.speed)
    console.log(`  run ${i + 1}: QUIC ${speeds.quic.at(-1).toFixed(1)} MB/s, WebRTC ${webrtc.speed.toFixed(1)} MB/s on ${webrtc.lanes + 1} connections`)
  }
  const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  const [q, w] = [middle(speeds.quic), middle(speeds.webrtc)]
  console.log(`  QUIC ${q.toFixed(1)} MB/s, WebRTC with lanes ${w.toFixed(1)} MB/s: ${(q / w).toFixed(1)}×`)
} finally {
  teardown()
  cleanup()
}

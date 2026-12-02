// How fast two apps send to each other nearby over QUIC (app/core/src/direct.rs)
// against WebRTC, on this machine: two of the app's command-line tools, one
// receiving, one sending a file to it, each kind in turn. The time is the
// sender's, from the first byte moving to Done, so finding each other and the
// short code don't count. Not part of the e2e suites.
//
// Needs the server running and the tool built (make build && make app):
//
//   BASE_URL=http://127.0.0.1:8080 node e2e/direct-bench.mjs
//   BENCH_MB=1000 BENCH_RUNS=5 ...   (prints the middle run of each kind)
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BASE, makeFile, scratchDir } from './helpers.mjs'

const CLI = process.env.YOURFILE_CLI ?? resolve(import.meta.dirname, '../../app/target/release/yourfile-cli')
const MB = Number(process.env.BENCH_MB ?? 500)
const RUNS = Number(process.env.BENCH_RUNS ?? 3)
if (!existsSync(CLI)) throw new Error(`no command-line tool at ${CLI} (make app)`)

/** Runs the tool with --json; resolves each event `wanted` asks for as it comes. */
function tool(args) {
  const child = spawn(CLI, ['--json', ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
  const waiting = []
  let rest = ''
  child.stdout.on('data', (data) => {
    rest += data
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const event = JSON.parse(rest.slice(0, at))
      rest = rest.slice(at + 1)
      for (const w of waiting) if (!w.done && w.test(event)) (w.done = true), w.resolve({ event, at: performance.now() })
    }
  })
  return {
    next: (test) => new Promise((resolve) => waiting.push({ test, resolve })),
    exited: new Promise((done) => child.on('exit', done)),
    kill: () => child.kill('SIGINT'),
  }
}

async function run(file, dir, direct, i) {
  const flags = direct ? [] : ['--no-direct']
  const into = join(dir, `into-${i}`)
  const name = `Bench ${direct ? 'Q' : 'W'}${i}`
  const shelf = tool([...flags, 'nearby', '--site', BASE, '--name', name, '--yes', '--out', into])
  await shelf.next((e) => e.event === 'status' && e.status === 'online')
  const desk = tool([...flags, 'nearby', '--site', BASE, '--name', `${name} desk`, '--to', name, file.path])
  const moving = await desk.next((e) => e.event === 'transfer' && e.phase === 'moving')
  const done = await desk.next((e) => e.event === 'transfer' && e.phase !== 'moving' && e.phase !== 'connecting')
  await desk.exited
  shelf.kill()
  await shelf.exited
  rmSync(into, { recursive: true, force: true })
  if (done.event.phase !== 'done') throw new Error(`${name}: ${done.event.phase}`)
  if (done.event.direct !== direct) throw new Error(`${name} went the other way`)
  return (file.size / 1e6) / ((done.at - moving.at) / 1000)
}

const { dir, cleanup } = scratchDir()
try {
  const file = makeFile(dir, 'bench.bin', MB * 1e6)
  const speeds = { quic: [], webrtc: [] }
  console.log(`two apps nearby, ${MB} MB, ${RUNS} run(s) each`)
  for (let i = 0; i < RUNS; i++) {
    speeds.quic.push(await run(file, dir, true, i))
    speeds.webrtc.push(await run(file, dir, false, i))
    console.log(`  run ${i + 1}: QUIC ${speeds.quic.at(-1).toFixed(0)} MB/s, WebRTC ${speeds.webrtc.at(-1).toFixed(0)} MB/s`)
  }
  const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  const [q, w] = [middle(speeds.quic), middle(speeds.webrtc)]
  console.log(`  QUIC ${q.toFixed(0)} MB/s, WebRTC ${w.toFixed(0)} MB/s: ${(q / w).toFixed(1)}×`)
} finally {
  cleanup()
}

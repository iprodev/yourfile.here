import './setup'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { type Wire, plainCodec, wireFor } from '../src/lib/transfer/channel'
import { Incoming } from '../src/lib/transfer/incoming'
import { Outgoing } from '../src/lib/transfer/outgoing'
import { Frame, PROTOCOL_VERSION, decodeAck, encodeAck, encodeJSON, frame, partFrame, speaks, spokenBy } from '../src/lib/transfer/protocol'
import type { Sink } from '../src/lib/transfer/sinks'

const buffer = (bytes: Uint8Array | ArrayBuffer): ArrayBuffer =>
  bytes instanceof ArrayBuffer ? bytes : bytes.slice().buffer

function memorySink() {
  const chunks: Uint8Array[] = []
  const sink: Sink = {
    mode: 'memory',
    startFile: async () => {},
    write: async (chunk) => void chunks.push(chunk.slice()),
    endFile: async () => {},
    finish: async () => {},
    abort: () => {},
    received: async () => ({ files: [], saved: false }),
  }
  return { sink, sha: () => createHash('sha256').update(Buffer.concat(chunks)).digest('hex') }
}

/** Runs async steps one after another, as the app's inboxes do. */
function serial() {
  let chain = Promise.resolve()
  return (step: () => Promise<void>) => {
    chain = chain.then(step).catch((err) => assert.fail(err))
  }
}

test('the Ack’s report is read by this version and ignored by older ones; an older receiver’s Ack has none', () => {
  const old = encodeAck(7, 7000)
  assert.equal(old.length, 12)
  assert.deepEqual(decodeAck(old), { chunks: 7, bytes: 7000 })

  const report = { arrived: 9000, channels: [[0, 3], [2, 4]] as [number, number][] }
  const ack = encodeAck(7, 7000, report)
  assert.deepEqual(decodeAck(ack), { chunks: 7, bytes: 7000, report })
  // How 0.6.0 to 0.6.2 read an Ack (decodeAck then): the first twelve bytes.
  const view = new DataView(ack.buffer, ack.byteOffset, ack.byteLength)
  assert.deepEqual({ chunks: view.getUint32(0), bytes: view.getFloat64(4) }, { chunks: 7, bytes: 7000 })
})

test('parts that arrive ahead of a missing one count as arrived, not written; the Ack reports them, per channel', async () => {
  const size = 1000
  const sent: Uint8Array[] = []
  const progress: [number, number][] = []
  let done = false
  const incoming = new Incoming({
    wire: { send: (d) => void sent.push(new Uint8Array(buffer(d))) },
    codec: plainCodec,
    onOffer: () => {},
    onProgress: (written, arrived) => void progress.push([written, arrived]),
    onDone: () => (done = true),
    onError: (kind) => assert.fail(kind),
  })
  const offer = { files: [{ name: 'a.bin', size: size * 6, type: '', lastModified: 0 }] }
  await incoming.receive(buffer(frame(Frame.Offer, encodeJSON(offer))))
  const { sink } = memorySink()
  await incoming.accept(sink)
  const part = (seq: number) => partFrame(seq, new Uint8Array(size).fill(seq))

  // Parts 1 to 4 on lane 2, while part 0 is still on its way.
  for (let seq = 1; seq <= 4; seq++) await incoming.receiveLane(part(seq), 2)
  assert.deepEqual(progress.at(-1), [0, 4000])
  const acks = sent.filter((f) => f[0] === Frame.Ack).map((f) => decodeAck(f.subarray(1)))
  assert.deepEqual(acks.at(-1), { chunks: 0, bytes: 0, report: { arrived: 4000, channels: [[2, 4]] } })

  // Part 1 again (a copy from another lane): nothing changes.
  await incoming.receiveLane(part(1), 3)
  assert.deepEqual(progress.at(-1), [0, 4000])

  await incoming.receive(buffer(part(0)))
  assert.deepEqual(progress.at(-1), [5000, 5000])
  await incoming.receive(buffer(part(5)))
  assert.ok(done)
})

/**
 * A channel with a speed and a delay, delivering in order, as an SCTP
 * stream does: what's queued counts as buffered until it's sent. While
 * stalled (losing packets, waiting to send them again) it sends nothing
 * and delivers nothing, and what it had sent is held until it recovers.
 */
class FakeChannel implements Wire {
  maxMessage = 256 * 1024
  open = true
  stalledUntil = 0
  private readonly queue: ArrayBuffer[] = []
  private queued = 0
  private readonly flight: { data: ArrayBuffer; at: number }[] = []
  // As wireFor sets it, until the sender sets its own.
  private low = 1024 * 1024
  private waiters: (() => void)[] = []
  private budget = 0
  private last = performance.now()
  private readonly timer: ReturnType<typeof setInterval>

  constructor(
    private readonly rate: number,
    private readonly delay: number,
    private readonly deliver: (data: ArrayBuffer) => void,
  ) {
    this.timer = setInterval(() => this.tick(), 2)
  }

  send(data: ArrayBuffer | Uint8Array): void {
    const copy = buffer(data)
    this.queue.push(copy)
    this.queued += copy.byteLength
  }
  bufferedAmount = () => this.queued
  drain = () => (this.queued <= this.low || !this.open ? Promise.resolve() : new Promise<void>((r) => this.waiters.push(r)))
  setLowWater = (bytes: number) => void (this.low = bytes)
  isOpen = () => this.open

  close(): void {
    this.open = false
    clearInterval(this.timer)
    this.waiters.splice(0).forEach((r) => r())
  }

  private tick(): void {
    const now = performance.now()
    const elapsed = now - this.last
    this.last = now
    if (now < this.stalledUntil) return
    this.budget = Math.min(this.budget + (this.rate * elapsed) / 1000, 256 * 1024)
    while (this.queue.length && this.budget >= this.queue[0].byteLength) {
      const data = this.queue.shift()!
      this.queued -= data.byteLength
      this.budget -= data.byteLength
      this.flight.push({ data, at: now + this.delay })
    }
    if (this.queued <= this.low) this.waiters.splice(0).forEach((r) => r())
    while (this.flight.length && this.flight[0].at <= now) this.deliver(this.flight.shift()!.data)
  }
}

const RATE = 1_000_000
const DELAY = 50

/**
 * One file through the main channel and `lanes` lanes, all at RATE bytes a
 * second and DELAY ms each way; the lanes join 400 ms after the receiver
 * accepts. `report: false` plays a receiver older than 0.6.3 (its Acks are
 * the first twelve bytes). `during` runs once the lanes have joined.
 */
async function transfer(opts: {
  bytes: number
  lanes: number
  report?: boolean
  during?: (lanes: FakeChannel[], outgoing: Outgoing) => void
}) {
  const file = new File([randomBytes(opts.bytes)], 'a.bin')
  const expected = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex')
  const { sink, sha } = memorySink()
  const toSender = serial()
  const toReceiver = serial()
  const written: [number, number][] = []
  const channels: FakeChannel[] = []
  let outgoing: Outgoing
  let finished: () => void
  const done = new Promise<void>((resolve) => (finished = resolve))
  const incoming = new Incoming({
    wire: {
      send: (d) => {
        let raw = new Uint8Array(buffer(d))
        if (opts.report === false && raw[0] === Frame.Ack) raw = raw.slice(0, 13)
        setTimeout(() => toSender(() => outgoing.receive(raw.buffer)), DELAY)
      },
    },
    codec: plainCodec,
    onOffer: () => void incoming.accept(sink),
    onProgress: (bytes) => void written.push([performance.now(), bytes]),
    onDone: () => finished(),
    onError: (kind) => assert.fail(kind),
  })
  const main = new FakeChannel(RATE, DELAY, (d) => toReceiver(() => incoming.receive(d)))
  channels.push(main)
  const lanes: FakeChannel[] = []
  const started = performance.now()
  outgoing = new Outgoing({
    wire: main,
    codec: plainCodec,
    files: [file],
    onProgress: () => {},
    onAccept: (parts) => {
      assert.ok(parts)
      // A while after, as the app opens them (LANE_DELAY_MS): the main channel goes alone first.
      setTimeout(() => {
        for (let id = 1; id <= opts.lanes; id++) {
          const lane = new FakeChannel(RATE, DELAY, (d) => toReceiver(() => incoming.receiveLane(new Uint8Array(d), id)))
          lanes.push(lane)
          channels.push(lane)
          outgoing.addLane(id, lane, plainCodec)
        }
        opts.during?.(lanes, outgoing)
      }, 400)
    },
  })
  await outgoing.start()
  await done
  const seconds = (performance.now() - started) / 1000
  for (const ch of channels) ch.close()
  outgoing.stop()
  // The longest time the written bytes didn't grow (the receiver also reports once a second without change).
  let gap = 0
  let since = started
  let last = 0
  for (const [at, bytes] of written) {
    if (bytes <= last) continue
    gap = Math.max(gap, at - since)
    since = at
    last = bytes
  }
  const result = { intact: sha() === expected, seconds, gap: gap / 1000, again: outgoing.sentAgain / opts.bytes }
  if (process.env.UNIT_VERBOSE) console.log(JSON.stringify(result))
  return result
}

test('a lane that stalls (for 10 s) holds nothing up for long: what the receiver waits for goes again on the others', async () => {
  const run = await transfer({
    bytes: 6_000_000,
    lanes: 2,
    during: ([lane]) => void setTimeout(() => (lane.stalledUntil = performance.now() + 10_000), 300),
  })
  assert.ok(run.intact, 'the file arrived damaged')
  // Waiting for the lane would take over ten seconds.
  assert.ok(run.seconds < 6, `took ${run.seconds.toFixed(1)} s`)
  // Sent again once nothing has been written for 1.5 s.
  assert.ok(run.gap < 2.5, `nothing was written for ${run.gap.toFixed(1)} s`)
  assert.ok(run.again < 0.15, `${(run.again * 100).toFixed(0)}% went twice`)
})

test('with nothing stalling, next to nothing goes twice', async () => {
  const run = await transfer({ bytes: 6_000_000, lanes: 2 })
  assert.ok(run.intact)
  assert.ok(run.again < 0.05, `${(run.again * 100).toFixed(0)}% went twice`)
})

test('with a receiver that doesn’t report (older than 0.6.3), a stalled lane is still got round, the old way', async () => {
  const run = await transfer({
    bytes: 3_000_000,
    lanes: 2,
    report: false,
    during: ([lane]) => void setTimeout(() => (lane.stalledUntil = performance.now() + 10_000), 300),
  })
  assert.ok(run.intact, 'the file arrived damaged')
  assert.ok(run.seconds < 9, `took ${run.seconds.toFixed(1)} s`)
})

test('a lane that goes away mid-transfer takes nothing with it', async () => {
  const run = await transfer({
    bytes: 4_000_000,
    lanes: 2,
    during: ([lane], outgoing) =>
      void setTimeout(() => {
        lane.close()
        outgoing.removeLane(1)
      }, 400),
  })
  assert.ok(run.intact)
})

/**
 * An RTCDataChannel's send buffer, as browsers keep it: bufferedamountlow
 * fires only when the amount falls from above the line to it or below.
 */
class BrowserBuffer extends EventTarget {
  readyState = 'open'
  bufferedAmountLowThreshold = 0
  private amount = 0
  get bufferedAmount(): number {
    return this.amount
  }
  set bufferedAmount(next: number) {
    const crossed = this.amount > this.bufferedAmountLowThreshold && next <= this.bufferedAmountLowThreshold
    this.amount = next
    if (crossed) this.dispatchEvent(new Event('bufferedamountlow'))
  }
}

test('a wait for the send buffer to drain ends when the line moves up past it, which fires no event', async () => {
  const dc = new BrowserBuffer()
  const wire = wireFor(dc as unknown as RTCDataChannel, {} as RTCPeerConnection, 100)
  dc.bufferedAmount = 500
  let drained = false
  const waiting = wire.drain().then(() => (drained = true))
  dc.bufferedAmount = 300
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(drained, false)
  // The sender measured a faster channel and lets it hold more.
  wire.setLowWater(400)
  await waiting
  assert.ok(drained)
  // And the event still ends the next wait.
  dc.bufferedAmount = 900
  const next = wire.drain()
  dc.bufferedAmount = 350
  await next
})

test('a client says its version and capabilities; one that says nothing speaks version 1, plainly', () => {
  assert.equal(speaks().v, PROTOCOL_VERSION)
  assert.deepEqual(spokenBy(speaks()), { v: PROTOCOL_VERSION, caps: speaks().caps ?? [] })
  // A client from before any of this, and one that says something odd.
  assert.deepEqual(spokenBy({}), { v: 1, caps: [] })
  assert.deepEqual(spokenBy(null), { v: 1, caps: [] })
  assert.deepEqual(spokenBy({ v: '2', caps: 'quic' }), { v: 1, caps: [] })
  // A newer one: its version and names are kept as said, unknown ones too.
  assert.deepEqual(spokenBy({ v: 2, caps: ['quic', 7, 'something-new'] }), { v: 2, caps: ['quic', 'something-new'] })
})

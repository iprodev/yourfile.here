import type { Bytes } from '../bytes'
import type { Codec, Wire } from './channel'
import {
  ACCEPT_PARTS,
  type AckReport,
  CHUNK_BYTES,
  Frame,
  type Offer,
  WINDOW_CHUNKS,
  decodeAck,
  encodeJSON,
  entryOf,
  frame,
  partFrame,
} from './protocol'

export type OutgoingPhase = 'offered' | 'sending' | 'delivered' | 'declined' | 'failed'

export interface OutgoingProgress {
  phase: OutgoingPhase
  /** Bytes the receiver has confirmed writing. */
  confirmed: number
  /**
   * Bytes that have reached the receiver, written or waiting for an earlier
   * part: what a speed is measured from. The same as confirmed with a
   * receiver older than 0.6.3, which doesn't say.
   */
  arrived: number
  total: number
}

interface Options {
  wire: Wire
  codec: Codec
  files: File[]
  text?: string
  /** On every change, and once a second while sending, so a speed worked out from it falls when nothing arrives. */
  onProgress(progress: OutgoingProgress): void
  /** The receiver accepted; `lanes`: it can take chunks over extra lanes too. */
  onAccept?(lanes: boolean): void
}

// How much each channel may hold unsent: about a second of what it sends
// (a third of one with lanes), within these bounds. A deep queue on a slow
// path holds parts the receiver will be waiting for, and whatever has to go
// again on another channel stays queued here too, to be sent twice.
const QUEUE_SECONDS = 1
const MIN_QUEUE = 256 * 1024
const MAX_QUEUE = 8 * 1024 * 1024
const LANE_QUEUE_SECONDS = 0.3
const LANE_MIN_QUEUE = 128 * 1024
const LANE_MAX_QUEUE = 512 * 1024
// How often the channels are looked at and their speed measured, and the
// progress repeated.
const WATCH_MS = 100
const RATE_MS = 500
const TICK_MS = 1000
// A part waiting in a channel's buffer goes again on another, idle one only
// if it would come this much sooner there: otherwise it's just sent twice.
const RESCUE_GAIN_S = 0.5
// What a channel's speed is taken to be when no channel's is measured yet.
const UNMEASURED_RATE = 64 * 1024
// If the receiver hasn't written any for this long, the first few it waits
// for (and isn't known to have) go again on another channel. Sooner, after
// a few round trips (measured with getStats), was tried on the lanes bench:
// SCTP gets most losses back by itself in that time, the copies mostly
// arrived after the originals, and they cost the lanes speed.
const STALL_MS = 1_500
const HEDGE_CHUNKS = 8

/** A part sent on a channel. */
interface Flight {
  seq: number
  /** The channel's byte count once it was handed over: it has left the send buffer when this many have. */
  end: number
  /** Sent again on another channel since. */
  moved: boolean
}

/** A channel chunks go out on: the main one (id 0) or a lane. */
interface Channel {
  id: number
  wire: Wire
  codec: Codec
  /** Parts sent on it that it hasn't delivered yet, in the order they went (channels are ordered). */
  flights: Flight[]
  /** Bytes handed to it. */
  sent: number
  /** The receiver's count of parts on this channel's number when it joined (a lane's number can come back). */
  base: number
  /** Parts it has delivered, from the receiver's reports. */
  delivered: number
  /** Bytes per second it sends, measured while it had a queue. */
  rate: number
  rateAt: number
  rateOut: number
  lowWater: number
}

export class OfferTooLargeError extends Error {}

/**
 * Sends one offer and, once accepted, streams its files with flow control:
 * on the main channel, and on any lanes added while it runs.
 *
 * With lanes, the receiver writes chunks in order, so one chunk held up on
 * a slow channel holds everything up. So each channel holds little unsent
 * (see QUEUE_SECONDS); chunks still waiting in a channel's buffer when a
 * lane joins, or when the receiver waits on them, go again on an idle one
 * if they'd get there sooner; and if the receiver writes nothing for
 * STALL_MS, the first few it waits for go again on another channel. The
 * receiver reports how many parts have come on each channel, and channels
 * deliver in order, so none of this sends a part that has already arrived.
 * The receiver takes whichever copy comes first. A lane that goes away
 * takes nothing with it: what it sent and wasn't confirmed goes again on
 * the others.
 */
export class Outgoing {
  private progress: OutgoingProgress
  private readonly chunkBytes: number
  /** How many chunks each file makes. */
  private readonly fileChunks: number[]
  private readonly totalChunks: number
  private readonly main: Channel
  private channels: Channel[]
  // Parts (numbered chunks) rather than Chunk frames: the receiver can take them.
  private parts = false
  /** The next chunk not sent yet. */
  private next = 0
  /** Chunks the receiver has written, in order. */
  private confirmedChunks = 0
  /** Parts after those that have arrived, as far as reports tell. */
  private readonly arrivedParts = new Set<number>()
  /** Parts sent more than once: one of those isn't taken out of a buffer again (only the hedge sends it again). */
  private readonly copied = new Set<number>()
  /** Each channel number's latest count of parts, from the receiver. */
  private readonly counts = new Map<number, number>()
  /** Chunks to send again, and the channel each is stuck on (not that one again, if there's another). */
  private resend: number[] = []
  private readonly stuckOn = new Map<number, Channel>()
  /** The channel each unconfirmed chunk last went out on (for a receiver that doesn't report). */
  private readonly sentOn = new Map<number, Channel>()
  /** When the receiver last confirmed more (performance.now()). */
  private progressAt = 0
  private watchTimer = 0
  private ticks = 0
  /** Bytes of chunks sent more than once. */
  private again = 0
  private endSent = false
  private waiting: (() => void)[] = []
  private stopped = false

  constructor(private readonly opts: Options) {
    const total = opts.files.reduce((sum, f) => sum + f.size, 0)
    this.progress = { phase: 'offered', confirmed: 0, arrived: 0, total }
    // Room for the frame type, a part's number and the seal.
    this.chunkBytes = Math.max(1024, Math.min(CHUNK_BYTES, opts.wire.maxMessage - 64))
    this.fileChunks = opts.files.map((f) => Math.ceil(f.size / this.chunkBytes))
    this.totalChunks = this.fileChunks.reduce((sum, n) => sum + n, 0)
    this.main = this.channel(0, opts.wire, opts.codec)
    this.channels = [this.main]
    // Below how much it may hold: waiting for it to drain must wait.
    this.setLowWater(this.main)
  }

  async start(): Promise<void> {
    const offer: Offer = { files: this.opts.files.map(entryOf) }
    if (this.opts.text !== undefined) offer.text = this.opts.text
    const body = frame(Frame.Offer, encodeJSON(offer))
    if (body.length > this.opts.wire.maxMessage - 64) throw new OfferTooLargeError('offer too large')
    this.opts.wire.send(await this.opts.codec.seal(body))
    this.emit({ phase: 'offered' })
  }

  /** Feed every frame from the receiver, in order. */
  async receive(raw: ArrayBuffer): Promise<void> {
    let plain: Bytes
    try {
      plain = await this.opts.codec.open(raw)
    } catch {
      return this.fail()
    }
    switch (plain[0]) {
      case Frame.Accept:
        if (this.progress.phase === 'offered') {
          this.parts = ((plain[1] ?? 0) & ACCEPT_PARTS) !== 0
          void this.pump()
          this.opts.onAccept?.(this.parts)
        }
        break
      case Frame.Decline:
        if (this.progress.phase === 'offered') this.emit({ phase: 'declined' })
        break
      case Frame.Ack: {
        const ack = decodeAck(plain.subarray(1))
        if (ack.chunks > this.confirmedChunks) {
          for (let seq = this.confirmedChunks; seq < ack.chunks; seq++) this.sentOn.delete(seq)
          this.confirmedChunks = ack.chunks
          this.progressAt = performance.now()
          for (const seq of this.stuckOn.keys()) if (seq < ack.chunks) this.stuckOn.delete(seq)
          for (const seq of this.arrivedParts) if (seq < ack.chunks) this.arrivedParts.delete(seq)
          for (const seq of this.copied) if (seq < ack.chunks) this.copied.delete(seq)
        }
        if (ack.report) this.learn(ack.report)
        else for (const ch of this.channels) ch.flights = ch.flights.filter((f) => f.seq >= this.confirmedChunks)
        const confirmed = Math.min(ack.bytes, this.progress.total)
        const arrived = Math.min(Math.max(ack.report?.arrived ?? 0, ack.bytes), this.progress.total)
        this.emit({ confirmed, arrived: Math.max(arrived, this.progress.arrived) })
        this.notify()
        break
      }
      case Frame.Done:
        this.stopWatching()
        this.emit({ phase: 'delivered', confirmed: this.progress.total, arrived: this.progress.total })
        this.notify()
        break
    }
  }

  /** A lane is open: chunks go out on it too. False if this transfer can't use lanes. */
  addLane(id: number, wire: Wire, codec: Codec): boolean {
    if (!this.parts || this.stopped || this.finished() || wire.maxMessage - 64 < this.chunkBytes) return false
    const lane = this.channel(id, wire, codec)
    lane.base = this.counts.get(id) ?? 0
    this.channels.push(lane)
    for (const ch of this.channels) this.setLowWater(ch)
    // The main channel may hold a lot by now, which would keep the receiver
    // waiting while the lanes run ahead.
    this.rescue(Infinity)
    this.progressAt = performance.now()
    this.notify()
    return true
  }

  /** A lane went away: what it sent and wasn't confirmed goes again on the others. */
  removeLane(id: number): void {
    const lane = this.channels.find((ch) => ch.id === id && ch !== this.main)
    if (!lane) return
    this.channels = this.channels.filter((ch) => ch !== lane)
    for (const [seq, on] of this.stuckOn) if (on === lane) this.stuckOn.delete(seq)
    this.requeue(lane.flights.map((f) => f.seq).filter((seq) => this.missing(seq)))
    for (const ch of this.channels) this.setLowWater(ch)
    this.notify()
  }

  get total(): number {
    return this.progress.total
  }

  /** Bytes the receiver has confirmed writing. */
  get confirmed(): number {
    return this.progress.confirmed
  }

  /** How many lanes are carrying chunks now. */
  get lanes(): number {
    return this.channels.length - 1
  }

  /** Bytes of chunks that went out more than once. */
  get sentAgain(): number {
    return this.again
  }

  stop(): void {
    this.stopped = true
    this.stopWatching()
    this.notify()
  }

  get phase(): OutgoingPhase {
    return this.progress.phase
  }

  private channel(id: number, wire: Wire, codec: Codec): Channel {
    const now = performance.now()
    return {
      id,
      wire,
      codec,
      flights: [],
      sent: 0,
      base: 0,
      delivered: 0,
      rate: 0,
      rateAt: now,
      rateOut: 0,
      lowWater: -1,
    }
  }

  private async pump(): Promise<void> {
    this.emit({ phase: 'sending' })
    this.watchTimer = window.setInterval(() => this.watch(), WATCH_MS)
    try {
      while (!this.stopped && !this.finished()) {
        if (this.nextToSend() === null) {
          // Everything has gone out once. Wait for the receiver to confirm it,
          // or for a lane to go away with some of it; meanwhile, nothing it
          // waits for stays stuck behind others in a channel's buffer.
          if (!this.endSent) {
            this.main.wire.send(await this.main.codec.seal(frame(Frame.End)))
            this.endSent = true
          }
          if (!this.rescue(this.confirmedChunks + WINDOW_CHUNKS / 4)) await this.changed()
          continue
        }
        if (this.resend.length === 0 && this.next - this.confirmedChunks >= WINDOW_CHUNKS) {
          // The receiver is waiting on the oldest chunks: if they're still
          // in a channel's buffer, send them again on another.
          if (!this.rescue(this.confirmedChunks + WINDOW_CHUNKS / 4)) await this.changed()
          continue
        }
        const seq = this.nextToSend()
        if (seq === null) continue
        const channel = await this.channelWithRoom(this.stuckOn.get(seq))
        if (!channel) continue
        // Looked at again: confirmations and lanes may have changed meanwhile.
        if (seq !== this.nextToSend()) continue
        const again = seq !== this.next
        if (again) this.resend.shift()
        else this.next++
        const { file, offset } = this.locate(seq)
        const piece = new Uint8Array(await file.slice(offset, offset + this.chunkBytes).arrayBuffer())
        if (again) {
          this.again += piece.length
          this.copied.add(seq)
        }
        const sealed = await channel.codec.seal(this.parts ? partFrame(seq, piece) : frame(Frame.Chunk, piece))
        channel.wire.send(sealed)
        channel.sent += sealed.byteLength
        if (this.parts) {
          channel.flights.push({ seq, end: channel.sent, moved: false })
          this.sentOn.set(seq, channel)
        }
      }
    } catch {
      this.fail()
    }
  }

  /** Whether chunk `seq` is still needed: not written, and not known to have arrived. */
  private missing(seq: number): boolean {
    return seq >= this.confirmedChunks && !this.arrivedParts.has(seq)
  }

  /** The chunk to send next: one to send again first, then the next new one; null when all have gone. */
  private nextToSend(): number | null {
    while (this.resend.length && !this.missing(this.resend[0])) this.resend.shift()
    if (this.resend.length) return this.resend[0]
    return this.next < this.totalChunks ? this.next : null
  }

  /** A report: each channel's count of parts tells which of its parts have arrived. */
  private learn(report: AckReport): void {
    for (const [id, count] of report.channels) this.counts.set(id, count)
    for (const ch of this.channels) {
      const count = (this.counts.get(ch.id) ?? 0) - ch.base
      while (ch.delivered < count && ch.flights.length) {
        const f = ch.flights.shift()!
        ch.delivered++
        if (f.seq >= this.confirmedChunks) this.arrivedParts.add(f.seq)
      }
    }
  }

  /** Every WATCH_MS while sending. */
  private watch(): void {
    if (this.finished() || this.stopped) return this.stopWatching()
    const now = performance.now()
    for (const ch of this.channels) {
      if (now - ch.rateAt >= RATE_MS) {
        const out = ch.sent - ch.wire.bufferedAmount()
        // Only while it had something queued: an idle channel's speed says nothing.
        if (ch.wire.bufferedAmount() > 0) {
          const rate = ((out - ch.rateOut) * 1000) / (now - ch.rateAt)
          ch.rate = ch.rate ? ch.rate * 0.6 + rate * 0.4 : rate
        }
        ch.rateAt = now
        ch.rateOut = out
        this.setLowWater(ch)
      }
    }
    if (this.channels.length > 1) this.hedge(now)
    // The speed falls when nothing arrives.
    if (++this.ticks % (TICK_MS / WATCH_MS) === 0) this.emit({})
  }

  /** How much a channel may hold unsent. */
  private highWater(ch: Channel): number {
    const [seconds, min, max] =
      this.channels.length > 1
        ? [LANE_QUEUE_SECONDS, LANE_MIN_QUEUE, LANE_MAX_QUEUE]
        : [QUEUE_SECONDS, MIN_QUEUE, MAX_QUEUE]
    return Math.min(max, Math.max(min, ch.rate * seconds))
  }

  private setLowWater(ch: Channel): void {
    const low = Math.round(this.highWater(ch) / 4)
    if (low === ch.lowWater) return
    ch.lowWater = low
    ch.wire.setLowWater(low)
  }

  /**
   * Chunks before `before` still waiting in a channel's send buffer go
   * again on another channel, once each, if one is idle and they'd get
   * there sooner on it: when a lane joins a channel with a queue, when the
   * receiver waits on the oldest, and at the end. Whether there were any.
   */
  private rescue(before: number): boolean {
    if (this.channels.length < 2) return false
    // A channel not measured yet is taken to be as fast as the others.
    const measured = this.channels.filter((ch) => ch.rate > 0)
    const typical = measured.length ? measured.reduce((sum, ch) => sum + ch.rate, 0) / measured.length : UNMEASURED_RATE
    const rateOf = (ch: Channel) => ch.rate || typical
    // How long the idle channels would take to send what they have.
    const wait = (ch: Channel) => ch.wire.bufferedAmount() / rateOf(ch)
    let soonest = Infinity
    for (const ch of this.channels) {
      if (!ch.wire.isOpen() || ch.wire.bufferedAmount() > this.highWater(ch) / 4) continue
      soonest = Math.min(soonest, wait(ch))
    }
    if (soonest === Infinity) return false
    const stuck: number[] = []
    for (const ch of this.channels) {
      const out = ch.sent - ch.wire.bufferedAmount()
      const rate = rateOf(ch)
      for (const f of ch.flights) {
        if (f.end <= out || f.moved || f.seq >= before || !this.missing(f.seq) || this.copied.has(f.seq)) continue
        // Still in the buffer, behind this many bytes.
        if ((f.end - out) / rate < soonest + RESCUE_GAIN_S) continue
        f.moved = true
        this.stuckOn.set(f.seq, ch)
        stuck.push(f.seq)
      }
    }
    this.requeue(stuck)
    return stuck.length > 0
  }

  /** The receiver hasn't written any for a while: the first chunks it waits for go again on another channel. */
  private hedge(now: number): void {
    if (now - this.progressAt < STALL_MS) return
    // And again after as long, if that didn't help either.
    this.progressAt = now
    const seqs: number[] = []
    for (let seq = this.confirmedChunks; seq < Math.min(this.next, this.confirmedChunks + HEDGE_CHUNKS); seq++) {
      const on = this.sentOn.get(seq)
      if (!on || !this.missing(seq)) continue
      this.stuckOn.set(seq, on)
      seqs.push(seq)
    }
    this.requeue(seqs)
    this.notify()
  }

  private requeue(seqs: number[]): void {
    if (!seqs.length) return
    this.resend = [...new Set([...this.resend, ...seqs])].sort((a, b) => a - b)
  }

  /** The channel with the least waiting to go out, once one has room; not `avoid`, if there's another. */
  private async channelWithRoom(avoid?: Channel): Promise<Channel | null> {
    for (;;) {
      if (this.stopped || this.finished()) return null
      // A lane that just closed is about to be removed; it takes nothing more.
      const open = this.channels.filter((ch) => ch.wire.isOpen())
      if (!open.includes(this.main)) {
        // The main channel closing ends the transfer (its owner sees to that).
        await this.changed()
        continue
      }
      const usable = open.length > 1 && avoid ? open.filter((ch) => ch !== avoid) : open
      let best: Channel | null = null
      for (const ch of usable) {
        const queued = ch.wire.bufferedAmount()
        if (queued < this.highWater(ch) && (!best || queued < best.wire.bufferedAmount())) best = ch
      }
      if (best) return best
      await Promise.race([...usable.map((ch) => ch.wire.drain()), this.changed()])
    }
  }

  /** Which file a chunk is in, and where. */
  private locate(seq: number): { file: File; offset: number } {
    let left = seq
    for (let i = 0; i < this.fileChunks.length; i++) {
      if (left < this.fileChunks[i]) return { file: this.opts.files[i], offset: left * this.chunkBytes }
      left -= this.fileChunks[i]
    }
    throw new Error('no such chunk')
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve))
  }

  private notify(): void {
    const waiting = this.waiting
    this.waiting = []
    for (const resolve of waiting) resolve()
  }

  private stopWatching(): void {
    window.clearInterval(this.watchTimer)
    this.watchTimer = 0
  }

  private finished(): boolean {
    return this.progress.phase === 'delivered' || this.progress.phase === 'failed' || this.progress.phase === 'declined'
  }

  private fail(): void {
    if (this.finished()) return
    this.stop()
    this.emit({ phase: 'failed' })
  }

  private emit(patch: Partial<OutgoingProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.opts.onProgress(this.progress)
  }
}

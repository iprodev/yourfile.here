import type { Bytes } from '../bytes'
import { type Codec, LOW_WATER, type Wire } from './channel'
import {
  ACCEPT_PARTS,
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
  total: number
}

interface Options {
  wire: Wire
  codec: Codec
  files: File[]
  text?: string
  onProgress(progress: OutgoingProgress): void
  /** The receiver accepted; `lanes`: it can take chunks over extra lanes too. */
  onAccept?(lanes: boolean): void
}

// How much each channel may hold unsent: with one channel, plenty; with
// lanes, a little each, so no channel holds on to chunks the receiver is
// waiting for while the others run ahead.
const HIGH_WATER = 8 * 1024 * 1024
const LANE_HIGH_WATER = 512 * 1024
const LANE_LOW_WATER = 128 * 1024
// A chunk on the wire: the chunk, its frame and the seal.
const FRAME_BYTES = 32
// With lanes, the receiver confirms every few chunks. If it hasn't confirmed
// any for this long, the chunks it waits for are held up somewhere (a lane
// that lost packets can sit out retransmission timeouts for seconds): the
// first few go again, on another channel.
const STALL_MS = 1_500
const HEDGE_CHUNKS = 8
const HEDGE_CHECK_MS = 250

/** A channel chunks go out on: the main one (id 0) or a lane. */
interface Channel {
  id: number
  wire: Wire
  codec: Codec
  /** Chunks sent on it that the receiver hasn't confirmed yet, in the order they went. */
  unconfirmed: number[]
}

export class OfferTooLargeError extends Error {}

/**
 * Sends one offer and, once accepted, streams its files with flow control:
 * on the main channel, and on any lanes added while it runs.
 *
 * With lanes, the receiver writes chunks in order, so one chunk held up on
 * a slow channel holds everything up: chunks still waiting in a channel's
 * send buffer when they're needed (when a lane joins, or when the receiver
 * is waiting on them) are sent again on another, and the receiver takes
 * whichever comes first. A lane that goes away takes nothing with it: what
 * it sent and wasn't confirmed goes again on the others.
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
  /** Chunks to send again, and the channel each is stuck on (not that one again, if there's another). */
  private resend: number[] = []
  private readonly stuckOn = new Map<number, Channel>()
  /** The channel each unconfirmed chunk last went out on. */
  private readonly sentOn = new Map<number, Channel>()
  /** When the receiver last confirmed more (performance.now()). */
  private progressAt = 0
  private hedgeTimer = 0
  private endSent = false
  private waiting: (() => void)[] = []
  private stopped = false

  constructor(private readonly opts: Options) {
    const total = opts.files.reduce((sum, f) => sum + f.size, 0)
    this.progress = { phase: 'offered', confirmed: 0, total }
    // Room for the frame type, a part's number and the seal.
    this.chunkBytes = Math.max(1024, Math.min(CHUNK_BYTES, opts.wire.maxMessage - 64))
    this.fileChunks = opts.files.map((f) => Math.ceil(f.size / this.chunkBytes))
    this.totalChunks = this.fileChunks.reduce((sum, n) => sum + n, 0)
    this.main = { id: 0, wire: opts.wire, codec: opts.codec, unconfirmed: [] }
    this.channels = [this.main]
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
        const { chunks, bytes } = decodeAck(plain.subarray(1))
        if (chunks > this.confirmedChunks) {
          for (let seq = this.confirmedChunks; seq < chunks; seq++) this.sentOn.delete(seq)
          this.confirmedChunks = chunks
          this.progressAt = performance.now()
          for (const ch of this.channels) ch.unconfirmed = ch.unconfirmed.filter((seq) => seq >= chunks)
          for (const seq of this.stuckOn.keys()) if (seq < chunks) this.stuckOn.delete(seq)
        }
        this.emit({ confirmed: Math.min(bytes, this.progress.total) })
        this.notify()
        break
      }
      case Frame.Done:
        window.clearInterval(this.hedgeTimer)
        this.emit({ phase: 'delivered', confirmed: this.progress.total })
        this.notify()
        break
    }
  }

  /** A lane is open: chunks go out on it too. False if this transfer can't use lanes. */
  addLane(id: number, wire: Wire, codec: Codec): boolean {
    if (!this.parts || this.stopped || this.finished() || wire.maxMessage - 64 < this.chunkBytes) return false
    if (this.channels.length === 1) this.main.wire.setLowWater(LANE_LOW_WATER)
    wire.setLowWater(LANE_LOW_WATER)
    this.channels.push({ id, wire, codec, unconfirmed: [] })
    // The main channel may hold a lot by now, which would keep the receiver
    // waiting while the lanes run ahead.
    this.rescue(Infinity)
    if (!this.hedgeTimer) {
      this.progressAt = performance.now()
      this.hedgeTimer = window.setInterval(() => this.hedge(), HEDGE_CHECK_MS)
    }
    this.notify()
    return true
  }

  /** A lane went away: what it sent and wasn't confirmed goes again on the others. */
  removeLane(id: number): void {
    const lane = this.channels.find((ch) => ch.id === id && ch !== this.main)
    if (!lane) return
    this.channels = this.channels.filter((ch) => ch !== lane)
    for (const [seq, on] of this.stuckOn) if (on === lane) this.stuckOn.delete(seq)
    this.requeue(lane.unconfirmed.filter((seq) => seq >= this.confirmedChunks))
    if (this.channels.length === 1) this.main.wire.setLowWater(LOW_WATER)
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

  stop(): void {
    this.stopped = true
    window.clearInterval(this.hedgeTimer)
    this.notify()
  }

  get phase(): OutgoingPhase {
    return this.progress.phase
  }

  private async pump(): Promise<void> {
    this.emit({ phase: 'sending' })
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
        if (seq === this.next) this.next++
        else this.resend.shift()
        const { file, offset } = this.locate(seq)
        const piece = new Uint8Array(await file.slice(offset, offset + this.chunkBytes).arrayBuffer())
        if (this.parts) {
          channel.wire.send(await channel.codec.seal(partFrame(seq, piece)))
          channel.unconfirmed.push(seq)
          this.sentOn.set(seq, channel)
        } else {
          channel.wire.send(await channel.codec.seal(frame(Frame.Chunk, piece)))
        }
      }
    } catch {
      this.fail()
    }
  }

  /** The chunk to send next: one to send again first, then the next new one; null when all have gone. */
  private nextToSend(): number | null {
    while (this.resend.length && this.resend[0] < this.confirmedChunks) this.resend.shift()
    if (this.resend.length) return this.resend[0]
    return this.next < this.totalChunks ? this.next : null
  }

  /**
   * Chunks before `before` still waiting in a channel's send buffer go
   * again on another channel, once each. Whether there were any.
   */
  private rescue(before: number): boolean {
    if (this.channels.length < 2) return false
    const stuck: number[] = []
    for (const ch of this.channels) {
      // The last chunks sent on a channel are the ones still in its buffer.
      const queued = Math.ceil(ch.wire.bufferedAmount() / (this.chunkBytes + FRAME_BYTES))
      if (queued === 0) continue
      const mine: number[] = []
      for (const seq of ch.unconfirmed.slice(-queued)) {
        if (seq >= before || seq < this.confirmedChunks || this.stuckOn.has(seq)) continue
        this.stuckOn.set(seq, ch)
        mine.push(seq)
      }
      if (mine.length) ch.unconfirmed = ch.unconfirmed.filter((seq) => !mine.includes(seq))
      stuck.push(...mine)
    }
    this.requeue(stuck)
    return stuck.length > 0
  }

  /** Nothing confirmed for a while: the first chunks the receiver waits for go again on another channel. */
  private hedge(): void {
    if (this.finished() || this.stopped) return window.clearInterval(this.hedgeTimer)
    const now = performance.now()
    if (this.channels.length < 2 || now - this.progressAt < STALL_MS) return
    // And again after as long, if that didn't help either.
    this.progressAt = now
    const seqs: number[] = []
    for (let seq = this.confirmedChunks; seq < Math.min(this.next, this.confirmedChunks + HEDGE_CHUNKS); seq++) {
      const on = this.sentOn.get(seq)
      if (!on) continue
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
      const high = this.channels.length > 1 ? LANE_HIGH_WATER : HIGH_WATER
      const usable = open.length > 1 && avoid ? open.filter((ch) => ch !== avoid) : open
      let best: Channel | null = null
      for (const ch of usable) {
        const queued = ch.wire.bufferedAmount()
        if (queued < high && (!best || queued < best.wire.bufferedAmount())) best = ch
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

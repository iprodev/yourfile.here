import type { Bytes } from '../bytes'
import type { Codec, Wire } from './channel'
import {
  ACCEPT_PARTS,
  ACK_EVERY,
  Frame,
  type Offer,
  WINDOW_CHUNKS,
  decodeOffer,
  decodePart,
  encodeAck,
  frame,
  totalSize,
} from './protocol'
import type { Sink } from './sinks'

export type IncomingError = 'bad-key' | 'failed'

interface Options {
  wire: Pick<Wire, 'send'>
  codec: Codec
  onOffer(offer: Offer): void
  /**
   * Bytes written so far, in order, and bytes arrived (written, or waiting
   * for a part before them): what the progress bar shows, and what the
   * speed is measured from. Also once a second while it runs, so a speed
   * worked out from it falls when nothing arrives.
   */
  onProgress(written: number, arrived: number): void
  onDone(): void
  onError(kind: IncomingError): void
}

// Parts that arrived ahead of one still missing, at most: the sender keeps
// no more than WINDOW_CHUNKS unconfirmed, so this only stops one that doesn't.
const MAX_AHEAD = WINDOW_CHUNKS * 2
// With parts, an Ack (with its report) after this many arrive, written or
// not: the sender learns what's missing while the writing waits for it.
const ACK_EVERY_PART = 4
const TICK_MS = 1000

/**
 * Receives one offer and writes its files, in order, into a sink. Chunks
 * come in order on the main channel, or as numbered parts, on the main
 * channel and on lanes, in any order: those wait until the ones before them
 * are written.
 */
export class Incoming {
  private offer: Offer | null = null
  private sink: Sink | null = null
  private index = -1
  private fileOpen = false
  private written = 0
  private received = 0
  /** Bytes of chunks and parts that have arrived, each counted once. */
  private arrived = 0
  /** Parts that have come, duplicates too, for acknowledging every few. */
  private arrivals = 0
  /** And on each channel (0 the main one, lanes by number), for the report. */
  private readonly perChannel = new Map<number, number>()
  private chunks = 0
  private ticker: ReturnType<typeof setInterval> | undefined
  private finished = false
  private readonly ahead = new Map<number, Bytes>()
  private parts = false

  constructor(private readonly opts: Options) {}

  get done(): boolean {
    return this.finished
  }

  /** Accepted and still running: parts may come over lanes. */
  get receiving(): boolean {
    return this.sink !== null && !this.finished
  }

  async accept(sink: Sink): Promise<void> {
    if (!this.offer || this.sink) throw new Error('nothing to accept')
    this.sink = sink
    this.ticker = setInterval(() => this.opts.onProgress(this.received, this.arrived), TICK_MS)
    await this.send(Frame.Accept, new Uint8Array([ACCEPT_PARTS]))
  }

  async decline(): Promise<void> {
    this.finished = true
    await this.send(Frame.Decline)
  }

  /** Feed every frame from the sender, in order. */
  async receive(raw: ArrayBuffer): Promise<void> {
    if (this.finished) return
    let plain: Bytes
    try {
      plain = await this.opts.codec.open(raw)
    } catch {
      // The offer is the first sealed frame: failing there means a wrong key.
      return this.fail(this.offer ? 'failed' : 'bad-key')
    }

    try {
      switch (plain[0]) {
        case Frame.Offer:
          if (this.offer) return
          this.offer = decodeOffer(plain.subarray(1))
          this.opts.onOffer(this.offer)
          if (this.offer.files.length === 0) {
            // A message: nothing to accept, it has already arrived.
            this.finished = true
            await this.send(Frame.Done)
            this.opts.onDone()
          }
          break
        case Frame.Chunk:
          await this.writeChunk(plain.subarray(1))
          break
        case Frame.Part:
          await this.takePart(plain.subarray(1), 0)
          break
        case Frame.End:
          // Chunks all came in order, before this. Parts may still be on
          // their way on lanes; the last of them finishes it (takePart).
          if (!this.parts || this.complete()) await this.finish()
          break
      }
    } catch {
      this.fail('failed')
    }
  }

  /** Feed a frame from lane `lane`, opened with that lane's codec: only parts come that way. */
  async receiveLane(plain: Bytes, lane: number): Promise<void> {
    if (this.finished) return
    try {
      if (plain[0] !== Frame.Part) throw new Error('not a part')
      await this.takePart(plain.subarray(1), lane)
    } catch {
      this.fail('failed')
    }
  }

  abort(): void {
    if (!this.finished) this.sink?.abort()
    this.finished = true
    clearInterval(this.ticker)
    this.ahead.clear()
  }

  private async takePart(payload: Bytes, channel: number): Promise<void> {
    if (!this.sink) throw new Error('part before accept')
    this.parts = true
    const { seq, data } = decodePart(payload)
    this.arrivals++
    this.perChannel.set(channel, (this.perChannel.get(channel) ?? 0) + 1)
    // Sent again (after its lane stalled or went away), but it had arrived after all.
    const fresh = seq >= this.chunks && !this.ahead.has(seq)
    if (fresh) {
      if (seq - this.chunks > MAX_AHEAD) throw new Error('too far ahead')
      this.ahead.set(seq, data)
      this.arrived += data.length
    }
    const before = this.chunks
    for (let next = this.ahead.get(this.chunks); next; next = this.ahead.get(this.chunks)) {
      this.ahead.delete(this.chunks)
      await this.writeChunk(next)
    }
    // Every byte is here: done, without waiting for End, which may still be
    // behind other parts in the main channel's buffer.
    if (this.complete()) return this.finish()
    if (fresh && this.chunks === before) this.opts.onProgress(this.received, this.arrived)
    if (this.arrivals % ACK_EVERY_PART === 0 || this.chunks - before >= ACK_EVERY_PART) await this.ack()
  }

  /** Acknowledges what's written, with a report of what has arrived beyond it. */
  private async ack(): Promise<void> {
    const report = { arrived: this.arrived, channels: [...this.perChannel] }
    await this.send(Frame.Ack, encodeAck(this.chunks, this.received, report))
  }

  private complete(): boolean {
    return !!this.offer && this.ahead.size === 0 && this.received === totalSize(this.offer.files)
  }

  private async writeChunk(data: Bytes): Promise<void> {
    const files = this.offer?.files
    if (!files || !this.sink) throw new Error('chunk before accept')
    if (!this.fileOpen) await this.openNext(files)
    const file = files[this.index]
    if (this.written + data.length > file.size) throw new Error('file overflow')
    await this.sink.write(data)
    this.written += data.length
    this.received += data.length
    // A chunk (not a part) is counted as it's written: they come in order.
    if (!this.parts) this.arrived += data.length
    this.chunks++
    if (this.written === file.size) {
      await this.sink.endFile()
      this.fileOpen = false
    }
    this.opts.onProgress(this.received, this.arrived)
    // Parts are acknowledged as they arrive (takePart).
    if (!this.parts && this.chunks % ACK_EVERY === 0) await this.ack()
  }

  /** Opens the next file that has data, creating any empty files on the way. */
  private async openNext(files: Offer['files']): Promise<void> {
    for (;;) {
      this.index++
      if (this.index >= files.length) throw new Error('more data than offered')
      await this.sink!.startFile(this.index, files[this.index])
      this.written = 0
      if (files[this.index].size > 0) {
        this.fileOpen = true
        return
      }
      await this.sink!.endFile()
    }
  }

  private async finish(): Promise<void> {
    if (this.finished) return
    const files = this.offer?.files
    if (!files || !this.sink || this.fileOpen || this.received !== totalSize(files)) throw new Error('incomplete')
    for (let i = this.index + 1; i < files.length; i++) {
      await this.sink.startFile(i, files[i])
      await this.sink.endFile()
    }
    await this.sink.finish()
    this.finished = true
    clearInterval(this.ticker)
    await this.send(Frame.Done)
    this.opts.onDone()
  }

  private async send(type: number, payload?: Uint8Array): Promise<void> {
    try {
      this.opts.wire.send(await this.opts.codec.seal(frame(type, payload)))
    } catch {
      // The channel is gone; the close handler reports it.
    }
  }

  private fail(kind: IncomingError): void {
    if (this.finished) return
    this.finished = true
    clearInterval(this.ticker)
    this.sink?.abort()
    this.opts.onError(kind)
  }
}

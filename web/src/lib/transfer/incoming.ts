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
  onProgress(bytes: number): void
  onDone(): void
  onError(kind: IncomingError): void
}

// Parts that arrived ahead of one still missing, at most: the sender keeps
// no more than WINDOW_CHUNKS unconfirmed, so this only stops one that doesn't.
const MAX_AHEAD = WINDOW_CHUNKS * 2
const ACK_EVERY_PART = 4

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
  private chunks = 0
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
          await this.takePart(plain.subarray(1))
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

  /** Feed a frame from a lane, opened with that lane's codec: only parts come that way. */
  async receiveLane(plain: Bytes): Promise<void> {
    if (this.finished) return
    try {
      if (plain[0] !== Frame.Part) throw new Error('not a part')
      await this.takePart(plain.subarray(1))
    } catch {
      this.fail('failed')
    }
  }

  abort(): void {
    if (!this.finished) this.sink?.abort()
    this.finished = true
    this.ahead.clear()
  }

  private async takePart(payload: Bytes): Promise<void> {
    if (!this.sink) throw new Error('part before accept')
    this.parts = true
    const { seq, data } = decodePart(payload)
    // Sent again after its lane went away, but it had arrived after all.
    if (seq < this.chunks || this.ahead.has(seq)) return
    if (seq - this.chunks > MAX_AHEAD) throw new Error('too far ahead')
    this.ahead.set(seq, data)
    for (let next = this.ahead.get(this.chunks); next; next = this.ahead.get(this.chunks)) {
      this.ahead.delete(this.chunks)
      await this.writeChunk(next)
    }
    // Every byte is here: done, without waiting for End, which may still be
    // behind other parts in the main channel's buffer.
    if (this.complete()) await this.finish()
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
    this.chunks++
    if (this.written === file.size) {
      await this.sink.endFile()
      this.fileOpen = false
    }
    this.opts.onProgress(this.received)
    // Parts may come over lanes: the sender then learns sooner what's still missing.
    if (this.chunks % (this.parts ? ACK_EVERY_PART : ACK_EVERY) === 0) {
      await this.send(Frame.Ack, encodeAck(this.chunks, this.received))
    }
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
    this.sink?.abort()
    this.opts.onError(kind)
  }
}

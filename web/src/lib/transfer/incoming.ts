import type { Bytes } from '../bytes'
import type { Codec, Wire } from './channel'
import { ACK_EVERY, Frame, type Offer, decodeOffer, encodeAck, frame, totalSize } from './protocol'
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

/** Receives one offer and writes its files, in order, into a sink. */
export class Incoming {
  private offer: Offer | null = null
  private sink: Sink | null = null
  private index = -1
  private fileOpen = false
  private written = 0
  private received = 0
  private chunks = 0
  private finished = false

  constructor(private readonly opts: Options) {}

  get done(): boolean {
    return this.finished
  }

  async accept(sink: Sink): Promise<void> {
    if (!this.offer || this.sink) throw new Error('nothing to accept')
    this.sink = sink
    await this.send(Frame.Accept)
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
        case Frame.End:
          await this.finish()
          break
      }
    } catch {
      this.fail('failed')
    }
  }

  abort(): void {
    if (!this.finished) this.sink?.abort()
    this.finished = true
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
    if (this.chunks % ACK_EVERY === 0) await this.send(Frame.Ack, encodeAck(this.chunks, this.received))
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

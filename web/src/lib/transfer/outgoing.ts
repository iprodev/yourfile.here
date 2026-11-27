import type { Bytes } from '../bytes'
import type { Codec, Wire } from './channel'
import { CHUNK_BYTES, Frame, type Offer, WINDOW_CHUNKS, decodeAck, encodeJSON, entryOf, frame } from './protocol'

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
}

const HIGH_WATER = 8 * 1024 * 1024

export class OfferTooLargeError extends Error {}

/** Sends one offer and, once accepted, streams its files with flow control. */
export class Outgoing {
  private progress: OutgoingProgress
  private readonly chunkBytes: number
  private chunksSent = 0
  private chunksAcked = 0
  private wake: (() => void) | null = null
  private stopped = false

  constructor(private readonly opts: Options) {
    const total = opts.files.reduce((sum, f) => sum + f.size, 0)
    this.progress = { phase: 'offered', confirmed: 0, total }
    this.chunkBytes = Math.max(1024, Math.min(CHUNK_BYTES, opts.wire.maxMessage - 64))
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
        if (this.progress.phase === 'offered') void this.pump()
        break
      case Frame.Decline:
        if (this.progress.phase === 'offered') this.emit({ phase: 'declined' })
        break
      case Frame.Ack: {
        const { chunks, bytes } = decodeAck(plain.subarray(1))
        this.chunksAcked = chunks
        this.emit({ confirmed: Math.min(bytes, this.progress.total) })
        this.wake?.()
        break
      }
      case Frame.Done:
        this.emit({ phase: 'delivered', confirmed: this.progress.total })
        break
    }
  }

  stop(): void {
    this.stopped = true
    this.wake?.()
  }

  get phase(): OutgoingPhase {
    return this.progress.phase
  }

  private async pump(): Promise<void> {
    this.emit({ phase: 'sending' })
    const { wire, codec, files } = this.opts
    try {
      for (const file of files) {
        for (let offset = 0; offset < file.size; offset += this.chunkBytes) {
          while (!this.stopped && this.chunksSent - this.chunksAcked >= WINDOW_CHUNKS) await this.waitForAck()
          if (wire.bufferedAmount() > HIGH_WATER) await wire.drain()
          if (this.stopped) return
          const piece = new Uint8Array(await file.slice(offset, offset + this.chunkBytes).arrayBuffer())
          wire.send(await codec.seal(frame(Frame.Chunk, piece)))
          this.chunksSent++
        }
      }
      wire.send(await codec.seal(frame(Frame.End)))
    } catch {
      this.fail()
    }
  }

  private waitForAck(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = () => {
        this.wake = null
        resolve()
      }
    })
  }

  private fail(): void {
    if (this.progress.phase === 'delivered' || this.progress.phase === 'failed') return
    this.stop()
    this.emit({ phase: 'failed' })
  }

  private emit(patch: Partial<OutgoingProgress>): void {
    this.progress = { ...this.progress, ...patch }
    this.opts.onProgress(this.progress)
  }
}

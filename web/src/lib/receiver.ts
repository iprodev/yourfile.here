import type { Bytes } from './bytes'
import { RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, deriveSessionKey } from './crypto'
import { ACK_EVERY, type FileMeta, Frame, decodeMeta, frame, uint32 } from './protocol'
import type { FileSink } from './save'
import { SerialQueue, type SignalData } from './signaling'

export type IncomingError = 'bad-key' | 'failed'

interface Options {
  linkKey: Bytes
  iceServers: RTCIceServer[]
  signal(data: SignalData): void
  onMeta(meta: FileMeta): void
  onProgress(bytes: number): void
  onDone(): void
  onError(kind: IncomingError): void
}

/** The receiving side of one transfer. The sender always makes the offer. */
export class IncomingTransfer {
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private readonly signals = new SerialQueue()
  private readonly inbox = new SerialQueue()
  private channel: SecureChannel | null = null
  private meta: FileMeta | null = null
  private sink: FileSink | null = null
  private received = 0
  private chunks = 0
  private finished = false

  constructor(private readonly opts: Options) {}

  handleSignal(data: SignalData): void {
    this.signals.push(async () => {
      if ('sdp' in data) {
        const pc = this.connection()
        await pc.setRemoteDescription(data.sdp)
        await pc.setLocalDescription(await pc.createAnswer())
        this.opts.signal({ sdp: pc.localDescription!.toJSON() })
      } else if (data.candidate && this.pc) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {})
      }
    })
  }

  /** Called from the Save click, once the user has picked where the file goes. */
  async accept(sink: FileSink): Promise<void> {
    if (!this.channel || !this.dc) throw new Error('not connected')
    this.sink = sink
    this.dc.send(await this.channel.seal(frame(Frame.Ready)))
  }

  close(): void {
    if (!this.finished) this.sink?.abort()
    this.dc?.close()
    this.pc?.close()
  }

  private connection(): RTCPeerConnection {
    if (this.pc) return this.pc
    const pc = new RTCPeerConnection({ iceServers: this.opts.iceServers })
    pc.onicecandidate = (e) => this.opts.signal({ candidate: e.candidate ? e.candidate.toJSON() : null })
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') this.fail('failed')
    }
    pc.ondatachannel = (e) => {
      this.dc = e.channel
      this.dc.binaryType = 'arraybuffer'
      this.dc.onmessage = (m) => this.inbox.push(() => this.receive(m.data))
      this.dc.onclose = () => {
        if (!this.finished) this.fail('failed')
      }
    }
    this.pc = pc
    return pc
  }

  private async receive(data: unknown): Promise<void> {
    if (this.finished || !(data instanceof ArrayBuffer)) return

    if (!this.channel) {
      const hello = new Uint8Array(data)
      if (hello[0] !== Frame.Hello || hello.length !== 1 + SALT_BYTES) return this.fail('failed')
      const key = await deriveSessionKey(this.opts.linkKey, hello.slice(1))
      this.channel = new SecureChannel(key, RECEIVER_TO_SENDER, SENDER_TO_RECEIVER)
      return
    }

    let plain: Bytes
    try {
      plain = await this.channel.open(data)
    } catch {
      // The first sealed frame is the metadata: failing there means a wrong key.
      return this.fail(this.meta ? 'failed' : 'bad-key')
    }

    switch (plain[0]) {
      case Frame.Meta:
        this.meta = decodeMeta(plain.subarray(1))
        this.opts.onMeta(this.meta)
        break
      case Frame.Chunk: {
        if (!this.sink) return this.fail('failed')
        await this.sink.write(plain.subarray(1))
        this.received += plain.length - 1
        this.chunks++
        this.opts.onProgress(this.received)
        if (this.chunks % ACK_EVERY === 0) await this.send(Frame.Ack, uint32(this.chunks))
        break
      }
      case Frame.End:
        if (!this.sink || !this.meta || this.received !== this.meta.size) return this.fail('failed')
        await this.sink.close()
        this.finished = true
        await this.send(Frame.Done)
        this.opts.onDone()
        setTimeout(() => this.close(), 1500)
        break
    }
  }

  private async send(type: number, payload?: Uint8Array): Promise<void> {
    if (this.dc?.readyState === 'open' && this.channel) this.dc.send(await this.channel.seal(frame(type, payload)))
  }

  private fail(kind: IncomingError): void {
    if (this.finished) return
    this.finished = true
    this.sink?.abort()
    this.opts.onError(kind)
    this.dc?.close()
    this.pc?.close()
  }
}

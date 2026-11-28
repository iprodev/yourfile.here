import type { Bytes } from '../bytes'
import { RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, deriveSessionKey } from '../crypto'
import { PeerLink } from '../rtc'
import { SerialQueue, type SignalData } from '../signaling'
import { sendOn } from '../transfer/channel'
import { Incoming, type IncomingError } from '../transfer/incoming'
import { Frame, type Offer } from '../transfer/protocol'
import type { Sink } from '../transfer/sinks'

interface Options {
  linkKey: Bytes
  iceServers: RTCIceServer[]
  signal(data: SignalData): void
  onOffer(offer: Offer): void
  onProgress(bytes: number): void
  onDone(): void
  onError(kind: IncomingError): void
  /** The connection dropped and is being brought back, or it's back. */
  onReconnecting?(reconnecting: boolean): void
}

/** The recipient's side of a share link. The sender always makes the offer. */
export class LinkReceiver {
  private readonly link: PeerLink
  private readonly inbox = new SerialQueue()
  private dc: RTCDataChannel | null = null
  private incoming: Incoming | null = null
  private failed = false
  private completed = false

  constructor(private readonly opts: Options) {
    this.link = new PeerLink(opts.iceServers, opts.signal, () => this.fail('failed'))
    this.link.onRecovering = (on) => opts.onReconnecting?.(on)
    this.link.pc.ondatachannel = (e) => {
      const dc = e.channel
      dc.binaryType = 'arraybuffer'
      dc.onmessage = (m) => this.inbox.push(() => this.receive(m.data))
      dc.onclose = () => this.fail('failed')
      this.dc = dc
    }
  }

  handleSignal(data: SignalData): void {
    this.link.handle(data)
  }

  accept(sink: Sink): Promise<void> {
    if (!this.incoming) throw new Error('not connected')
    return this.incoming.accept(sink)
  }

  close(): void {
    this.incoming?.abort()
    this.dc?.close()
    this.link.close()
  }

  private async receive(data: unknown): Promise<void> {
    if (!(data instanceof ArrayBuffer) || this.failed) return
    if (!this.incoming) {
      const hello = new Uint8Array(data)
      if (hello[0] !== Frame.Hello || hello.length !== 1 + SALT_BYTES) return this.fail('failed')
      const codec = new SecureChannel(
        await deriveSessionKey(this.opts.linkKey, hello.slice(1)),
        RECEIVER_TO_SENDER,
        SENDER_TO_RECEIVER,
      )
      this.incoming = new Incoming({
        wire: { send: (d) => this.dc?.readyState === 'open' && sendOn(this.dc, d) },
        codec,
        onOffer: this.opts.onOffer,
        onProgress: this.opts.onProgress,
        onDone: () => {
          this.completed = true
          this.opts.onDone()
          setTimeout(() => this.close(), 1500)
        },
        onError: (kind) => this.fail(kind),
      })
      return
    }
    await this.incoming.receive(data)
  }

  private fail(kind: IncomingError): void {
    if (this.failed || this.completed) return
    this.failed = true
    this.incoming?.abort()
    this.opts.onError(kind)
    this.dc?.close()
    this.link.close()
  }
}

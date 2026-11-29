import type { Bytes } from '../bytes'
import {
  RECEIVER_TO_SENDER,
  SALT_BYTES,
  SENDER_TO_RECEIVER,
  SecureChannel,
  deriveSessionKey,
  laneReceiverToSender,
  laneSenderToReceiver,
} from '../crypto'
import { PeerLink } from '../rtc'
import { SerialQueue, type SignalData } from '../signaling'
import { sendOn } from '../transfer/channel'
import { Incoming, type IncomingError } from '../transfer/incoming'
import { LaneAnswerer, type LaneSignal, isLaneSignal } from '../transfer/lanes'
import { Frame, type Offer } from '../transfer/protocol'
import type { Sink } from '../transfer/sinks'

interface Options {
  linkKey: Bytes
  iceServers: RTCIceServer[]
  signal(data: SignalData | LaneSignal): void
  onOffer(offer: Offer): void
  /** Bytes written in order, and bytes arrived (see Incoming). */
  onProgress(written: number, arrived: number): void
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
  private lanes: LaneAnswerer | null = null
  // Each lane's codec, made when its first message comes.
  private readonly laneCodecs = new Map<number, SecureChannel>()
  private key: CryptoKey | null = null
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

  handleSignal(data: SignalData | LaneSignal): void {
    if (isLaneSignal(data)) {
      if (this.lanes) this.lanes.handle(data)
      else if ('sdp' in data) this.opts.signal({ lane: data.lane, refuse: true })
    } else this.link.handle(data)
  }

  accept(sink: Sink): Promise<void> {
    if (!this.incoming) throw new Error('not connected')
    return this.incoming.accept(sink)
  }

  close(): void {
    this.incoming?.abort()
    this.lanes?.close()
    this.dc?.close()
    this.link.close()
  }

  private async receive(data: unknown): Promise<void> {
    if (!(data instanceof ArrayBuffer) || this.failed) return
    if (!this.incoming) {
      const hello = new Uint8Array(data)
      if (hello[0] !== Frame.Hello || hello.length !== 1 + SALT_BYTES) return this.fail('failed')
      const key = await deriveSessionKey(this.opts.linkKey, hello.slice(1))
      this.key = key
      const codec = new SecureChannel(key, RECEIVER_TO_SENDER, SENDER_TO_RECEIVER)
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
      this.lanes = new LaneAnswerer({
        main: this.link.pc,
        iceServers: this.opts.iceServers,
        signal: this.opts.signal,
        accepting: () => this.incoming?.receiving ?? false,
        onMessage: (id, raw) => this.inbox.push(() => this.receiveLane(id, raw)),
      })
      return
    }
    await this.incoming.receive(data)
  }

  private async receiveLane(id: number, raw: ArrayBuffer): Promise<void> {
    if (!this.incoming || !this.key || this.failed) return
    let codec = this.laneCodecs.get(id)
    if (!codec) {
      codec = new SecureChannel(this.key, laneReceiverToSender(id), laneSenderToReceiver(id))
      this.laneCodecs.set(id, codec)
    }
    let plain: Bytes
    try {
      plain = await codec.open(raw)
    } catch {
      return this.fail('failed')
    }
    await this.incoming.receiveLane(plain, id)
  }

  private fail(kind: IncomingError): void {
    if (this.failed || this.completed) return
    this.failed = true
    this.incoming?.abort()
    this.opts.onError(kind)
    this.lanes?.close()
    this.dc?.close()
    this.link.close()
  }
}

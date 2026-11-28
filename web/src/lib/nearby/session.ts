import type { Bytes } from '../bytes'
import { PeerLink, type Route, fingerprintOf, routeOf } from '../rtc'
import { SerialQueue, type SignalData } from '../signaling'
import { plainCodec, sendOn, wireFor } from '../transfer/channel'
import { Incoming, type IncomingError } from '../transfer/incoming'
import { OfferTooLargeError, Outgoing, type OutgoingProgress } from '../transfer/outgoing'
import { Frame, type Offer, frame } from '../transfer/protocol'
import type { Sink } from '../transfer/sinks'

export type NearbySignal = SignalData & { sid: string }

export type SessionError = IncomingError | 'tampered' | 'too-large'

interface Common {
  sid: string
  iceServers: RTCIceServer[]
  signal(data: NearbySignal): void
  /** How the data travels, once the two are connected. */
  onRoute?(route: Route): void
}

interface SenderOptions extends Common {
  role: 'sender'
  files: File[]
  text?: string
  onCode(code: string): void
  onProgress(progress: OutgoingProgress): void
  onError(kind: SessionError): void
}

interface ReceiverOptions extends Common {
  role: 'receiver'
  onRequest(code: string, offer: Offer): void
  onProgress(bytes: number): void
  onDone(): void
  onError(kind: SessionError): void
}

const NONCE_BYTES = 32
const VERIFY_TIMEOUT_MS = 30_000

/**
 * One nearby transfer between two devices.
 *
 * There is no key in a link here, so the DTLS channel carries the encryption
 * and both screens show a short code to compare. The code covers both DTLS
 * certificate fingerprints, so a server that swapped connection details would
 * produce different codes. Each side commits to a random nonce (sends its
 * hash) before seeing the other's, so a man in the middle can't grind
 * certificates or nonces until the codes collide: it gets one 1-in-a-million
 * guess per connection.
 */
export class NearbySession {
  private readonly link: PeerLink
  private readonly inbox = new SerialQueue()
  private readonly nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  private dc: RTCDataChannel | null = null
  private commitSent = false
  private theirCommit: Bytes | null = null
  private code: string | null = null
  private outgoing: Outgoing | null = null
  private incoming: Incoming | null = null
  private ended = false
  private readonly timer: number

  constructor(private readonly opts: SenderOptions | ReceiverOptions) {
    this.link = new PeerLink(opts.iceServers, (data) => opts.signal({ ...data, sid: opts.sid }), () => this.fail('failed'))
    if (opts.role === 'sender') {
      this.attach(this.link.pc.createDataChannel('nearby', { ordered: true }))
    } else {
      this.link.pc.ondatachannel = (e) => this.attach(e.channel)
    }
    this.timer = window.setTimeout(() => {
      if (!this.code) this.fail('failed')
    }, VERIFY_TIMEOUT_MS)
  }

  /** Sender only: make the WebRTC offer. */
  start(): Promise<void> {
    return this.link.offer()
  }

  handleSignal(data: SignalData): void {
    this.link.handle(data)
  }

  /** Receiver only. */
  accept(sink: Sink): Promise<void> {
    if (!this.incoming) throw new Error('nothing to accept')
    return this.incoming.accept(sink)
  }

  /** Receiver only. */
  async decline(): Promise<void> {
    await this.incoming?.decline()
    this.closeSoon(500)
  }

  close(): void {
    this.ended = true
    clearTimeout(this.timer)
    this.outgoing?.stop()
    this.incoming?.abort()
    this.dc?.close()
    this.link.close()
  }

  private attach(dc: RTCDataChannel): void {
    this.dc = dc
    dc.binaryType = 'arraybuffer'
    // Only the sender speaks first. Chrome can drop a message the receiver sends
    // the moment its channel appears, before the sender's end is open, so the
    // receiver sends its commitment in reply to the sender's (see receive()).
    if (this.opts.role === 'sender') {
      dc.onopen = () => this.inbox.push(() => this.sendCommit())
      if (dc.readyState === 'open') this.inbox.push(() => this.sendCommit())
    }
    dc.onmessage = (e) => this.inbox.push(() => this.receive(e.data))
    dc.onclose = () => {
      const finished =
        (this.outgoing && ['delivered', 'declined'].includes(this.outgoing.phase)) || this.incoming?.done
      if (!finished) this.fail('failed')
    }
  }

  private async sendCommit(): Promise<void> {
    if (this.commitSent || !this.dc) return
    this.commitSent = true
    sendOn(this.dc, frame(Frame.Commit, await sha256(this.nonce)))
  }

  private async receive(data: unknown): Promise<void> {
    if (!(data instanceof ArrayBuffer) || this.ended || !this.dc) return

    if (!this.code) {
      const bytes = new Uint8Array(data)
      if (bytes[0] === Frame.Commit && bytes.length === 1 + NONCE_BYTES && !this.theirCommit) {
        this.theirCommit = bytes.slice(1)
        await this.sendCommit()
        // Reveal only after holding the other side's commitment.
        sendOn(this.dc, frame(Frame.Reveal, this.nonce))
        return
      }
      if (bytes[0] === Frame.Reveal && bytes.length === 1 + NONCE_BYTES && this.theirCommit) {
        const theirNonce = bytes.slice(1)
        if (!equal(await sha256(theirNonce), this.theirCommit)) return this.fail('tampered')
        this.code = await this.shortCode(theirNonce)
        clearTimeout(this.timer)
        return this.verified(this.code)
      }
      return this.fail('failed')
    }

    if (this.outgoing) await this.outgoing.receive(data)
    else if (this.incoming) await this.incoming.receive(data)
  }

  private async shortCode(theirNonce: Bytes): Promise<string> {
    const local = fingerprintOf(this.link.pc.localDescription?.sdp)
    const remote = fingerprintOf(this.link.pc.remoteDescription?.sdp)
    const sender = this.opts.role === 'sender'
    const [fpOfferer, fpAnswerer] = sender ? [local, remote] : [remote, local]
    const [nOfferer, nAnswerer] = sender ? [this.nonce, theirNonce] : [theirNonce, this.nonce]
    const label = new TextEncoder().encode(`yourfile.here/sas/v1|${fpOfferer}|${fpAnswerer}|`)
    const input = new Uint8Array(label.length + 2 * NONCE_BYTES)
    input.set(label)
    input.set(nOfferer, label.length)
    input.set(nAnswerer, label.length + NONCE_BYTES)
    const digest = await sha256(input)
    const n = new DataView(digest.buffer).getUint32(0) % 1_000_000
    const digits = n.toString().padStart(6, '0')
    return `${digits.slice(0, 3)} ${digits.slice(3)}`
  }

  private async verified(code: string): Promise<void> {
    const dc = this.dc!
    const opts = this.opts
    void routeOf(this.link.pc).then((route) => route && opts.onRoute?.(route))
    if (opts.role === 'sender') {
      opts.onCode(code)
      this.outgoing = new Outgoing({
        wire: wireFor(dc, this.link.pc),
        codec: plainCodec,
        files: opts.files,
        text: opts.text,
        onProgress: (p) => {
          opts.onProgress(p)
          if (p.phase === 'delivered' || p.phase === 'declined') this.closeSoon(1500)
          if (p.phase === 'failed') this.close()
        },
      })
      try {
        await this.outgoing.start()
      } catch (err) {
        this.fail(err instanceof OfferTooLargeError ? 'too-large' : 'failed')
      }
    } else {
      this.incoming = new Incoming({
        wire: { send: (d) => dc.readyState === 'open' && sendOn(dc, d) },
        codec: plainCodec,
        onOffer: (offer) => opts.onRequest(code, offer),
        onProgress: opts.onProgress,
        onDone: () => {
          opts.onDone()
          this.closeSoon(1500)
        },
        onError: (kind) => this.fail(kind),
      })
    }
  }

  private closeSoon(ms: number): void {
    this.ended = true
    clearTimeout(this.timer)
    setTimeout(() => this.close(), ms)
  }

  private fail(kind: SessionError): void {
    if (this.ended) return
    this.opts.onError(kind)
    this.close()
  }
}

async function sha256(data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

import { relayAlways } from '../relay'
import type { Bytes } from '../bytes'
import {
  PeerLink,
  type Route,
  allowWouldHelp,
  fingerprintOf,
  hidesAddresses,
  revealAddresses,
  revealWorksHere,
  routeOf,
  withoutOwnAddresses,
} from '../rtc'
import { SerialQueue, type SignalData } from '../signaling'
import { afterOpening, plainCodec, sendOn, wireFor } from '../transfer/channel'
import { Incoming, type IncomingError } from '../transfer/incoming'
import {
  LANE_DELAY_MS,
  LaneAnswerer,
  LaneDialer,
  type LaneSignal,
  MAX_LANES,
  isLaneSignal,
  wantsLanes,
} from '../transfer/lanes'
import { OfferTooLargeError, Outgoing, type OutgoingProgress } from '../transfer/outgoing'
import { Frame, type Offer, frame } from '../transfer/protocol'
import type { Sink } from '../transfer/sinks'
import { proofOf } from './pairing'

/**
 * Setup messages for one transfer. Over a connection of its own: the usual
 * offer, answer and candidates. Over an existing connection (devices
 * connected offline): which channel to open, and that it's ready. And, from
 * either side, that it's over there ("gone"; see NearbySession.gone).
 */
export type SessionSignal = SignalData | LaneSignal | { open: number } | { ready: true } | { gone: true }
export type NearbySignal = SessionSignal & { sid: string }

/** "stopped": the other device stopped it (it said so, see gone). */
export type SessionError = IncomingError | 'tampered' | 'too-large' | 'stopped'

/**
 * This device hid its local addresses, so the other device found no way to
 * it across the network. "retry": try again now with them shown (retryDirect;
 * WebKit). "allow": allow the camera, and later connections show them
 * (allowWouldHelp; Chrome).
 */
export type DirectFix = 'retry' | 'allow'

interface Common {
  sid: string
  iceServers: RTCIceServer[]
  signal(data: NearbySignal): void
  /**
   * Run on this existing connection instead of making a new one: both sides
   * open the agreed channel on it. For devices connected offline, whose own
   * connection already found the best way between them.
   */
  over?: { pc: RTCPeerConnection; channel: number }
  /**
   * How the data travels and, when that isn't the local way between devices
   * on one network, what this device could do about it (see DirectFix).
   */
  onRoute?(route: Route, fix?: DirectFix): void
  /** The connection dropped and is being brought back, or it's back. */
  onReconnecting?(reconnecting: boolean): void
  /** The two devices are known to share a network (see routeOf). */
  near?: boolean
}

interface SenderOptions extends Common {
  role: 'sender'
  files: File[]
  text?: string
  /**
   * The pairing this device shares with the receiver, to prove it's that
   * paired device (a Proof frame), when the receiver takes one (pair2).
   */
  proof?: { key: string; secret: Bytes }
  onCode(code: string): void
  onProgress(progress: OutgoingProgress): void
  onError(kind: SessionError): void
}

interface ReceiverOptions extends Common {
  role: 'receiver'
  /**
   * `proven`: the sender proved it's a device this one paired with end to
   * end (a Proof frame, checked with the pairing's secret): only then may
   * it be taken without asking.
   */
  onRequest(code: string, offer: Offer, proven: boolean): void
  /** The secret of the pairing with this key, if this device has one end to end. */
  secretFor?(key: string): Bytes | null
  /** Bytes written in order, and bytes arrived (see Incoming). */
  onProgress(written: number, arrived: number): void
  onDone(): void
  onError(kind: SessionError): void
}

const NONCE_BYTES = 32
const VERIFY_TIMEOUT_MS = 30_000
// A channel that closes before the transfer finished: how long to wait for
// the other device to say it stopped it (through the server, see gone)
// before taking it for a broken connection.
const GONE_WAIT_MS = 2_000
// How often a transfer looks at which addresses its connection is using.
const ROUTE_MS = 5_000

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
  private readonly link: PeerLink | null
  private readonly pc: RTCPeerConnection
  private readonly inbox = new SerialQueue()
  private readonly nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  private dc: RTCDataChannel | null = null
  private commitSent = false
  private theyAreReady = false
  private theirCommit: Bytes | null = null
  private code: string | null = null
  // What the short code is made from, which a Proof covers too.
  private transcript: { fpOfferer: string; fpAnswerer: string; nOfferer: Bytes; nAnswerer: Bytes } | null = null
  // The receiver: the sender proved it's a paired device, before its Offer.
  private proven = false
  private offered = false
  private outgoing: Outgoing | null = null
  private incoming: Incoming | null = null
  // A transfer's extra lanes on a slow path (see lanes.ts): never over a shared connection.
  private dialer: LaneDialer | null = null
  private answerer: LaneAnswerer | null = null
  private ended = false
  // Through close(): what comes for it now is answered that it's over.
  private closed = false
  // The other device said it's over (see gone).
  private theyEnded = false
  // The receiver has it all (and said so with Done).
  private completed = false
  private readonly timer: number
  private routeTimer = 0
  private goneTimer = 0

  constructor(private readonly opts: SenderOptions | ReceiverOptions) {
    if (opts.over) {
      this.link = null
      this.pc = opts.over.pc
      // A channel both sides open with the same number: nothing to negotiate.
      const dc = this.pc.createDataChannel('nearby', { negotiated: true, id: opts.over.channel, ordered: true })
      this.attach(dc)
      // Once the receiver's end is open, the sender may begin.
      if (opts.role === 'receiver') {
        let told = false
        const ready = () => {
          if (told) return
          told = true
          opts.signal({ sid: opts.sid, ready: true })
        }
        dc.addEventListener('open', ready)
        if (dc.readyState === 'open') ready()
      }
    } else {
      this.link = new PeerLink(
        opts.iceServers,
        (data) => this.send(data),
        () => this.fail('failed'),
        opts.near === true,
      )
      this.link.onRecovering = (on) => opts.onReconnecting?.(on)
      this.pc = this.link.pc
      if (opts.role === 'sender') {
        this.attach(this.pc.createDataChannel('nearby', { ordered: true }))
      } else {
        this.pc.ondatachannel = (e) => this.attach(e.channel)
      }
    }
    this.timer = window.setTimeout(() => {
      if (!this.code) this.fail('failed')
    }, VERIFY_TIMEOUT_MS)
  }

  /** Sender only: make the WebRTC offer, or ask the other side to open the agreed channel. */
  async start(): Promise<void> {
    if (this.link) return this.link.offer()
    this.opts.signal({ sid: this.opts.sid, open: this.opts.over!.channel })
  }

  handleSignal(data: SessionSignal): void {
    if (this.closed) {
      // Over here, while the other device still tries: to bring back a
      // connection that went quiet, say. It's told, once more, to stop.
      if (!('gone' in data)) this.opts.signal({ sid: this.opts.sid, gone: true })
      return
    }
    if ('gone' in data) {
      this.gone()
    } else if (isLaneSignal(data)) {
      if (this.dialer) this.dialer.handle(data)
      else if (this.answerer) this.answerer.handle(data)
      else if ('sdp' in data) this.opts.signal({ sid: this.opts.sid, lane: data.lane, refuse: true })
    } else if ('ready' in data) {
      this.theyAreReady = true
      this.beginOnShared()
    } else if ('sdp' in data || 'candidate' in data) {
      this.link?.handle(data)
    }
  }

  /**
   * Tries again for a direct path, with this device's real local addresses:
   * the camera turns on while they're gathered. False if it isn't allowed.
   */
  async retryDirect(): Promise<boolean> {
    if (!this.link || this.ended) return false
    const stop = await revealAddresses()
    if (!stop) return false
    // A way across the network is found within a second or two, if there is
    // one: the notice shouldn't wait for the next look to go away.
    for (const ms of [1_500, 3_000]) window.setTimeout(() => void this.look(), ms)
    try {
      return await this.link.retry()
    } finally {
      stop()
    }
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

  /**
   * Ends it here. The other device is told (through the server, or the link
   * of devices connected offline) unless it knows already: the connection
   * may have gone quiet, so it wouldn't see the channel close, and would
   * wait, or try to bring it back, for minutes.
   */
  close(): void {
    if (!this.closed) {
      this.closed = true
      const settled =
        this.theyEnded || this.completed || this.outgoing?.phase === 'delivered' || this.outgoing?.phase === 'declined'
      if (!settled) this.opts.signal({ sid: this.opts.sid, gone: true })
    }
    this.ended = true
    clearTimeout(this.timer)
    clearTimeout(this.goneTimer)
    clearInterval(this.routeTimer)
    this.outgoing?.stop()
    this.incoming?.abort()
    this.dialer?.close()
    this.answerer?.close()
    this.dc?.close()
    // A shared connection stays; only this transfer's channel closes.
    this.link?.close()
  }

  private attach(dc: RTCDataChannel): void {
    this.dc = dc
    dc.binaryType = 'arraybuffer'
    // Only the sender speaks first. Chrome can drop a message the receiver sends
    // the moment its channel appears, before the sender's end is open, so the
    // receiver sends its commitment in reply to the sender's (see receive()).
    // Over a shared connection the sender also waits for the receiver's "ready".
    if (this.opts.role === 'sender') {
      // On a connection of its own this side made the channel: its first
      // message goes a moment after it opens (see afterOpening).
      const begin = () =>
        this.opts.over ? this.beginOnShared() : afterOpening(dc, () => this.inbox.push(() => this.sendCommit()))
      dc.onopen = begin
      if (dc.readyState === 'open') begin()
    }
    dc.onmessage = (e) => this.inbox.push(() => this.receive(e.data))
    dc.onclose = () => {
      const finished =
        (this.outgoing && ['delivered', 'declined'].includes(this.outgoing.phase)) || this.incoming?.done
      if (finished || this.ended) return
      // The other device stopped it, and says so through the server a moment
      // later (see gone); or the connection broke.
      window.clearTimeout(this.goneTimer)
      this.goneTimer = window.setTimeout(() => this.fail('failed'), GONE_WAIT_MS)
    }
  }

  /** The other device ended it: stopped or declined it, or gave up on it. */
  private gone(): void {
    this.theyEnded = true
    this.fail('stopped')
  }

  /** Sender on a shared connection: begin once both ends of the channel are open. */
  private beginOnShared(): void {
    if (this.opts.role === 'sender' && this.theyAreReady && this.dc?.readyState === 'open') {
      this.inbox.push(() => this.sendCommit())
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

    // A paired sender's proof comes before its Offer (see takeProof).
    if (this.incoming && data.byteLength > 0 && new Uint8Array(data)[0] === Frame.Proof) {
      return this.takeProof(new Uint8Array(data))
    }
    if (this.outgoing) await this.outgoing.receive(data)
    else if (this.incoming) await this.incoming.receive(data)
  }

  private async shortCode(theirNonce: Bytes): Promise<string> {
    const local = fingerprintOf(this.pc.localDescription?.sdp)
    const remote = fingerprintOf(this.pc.remoteDescription?.sdp)
    const sender = this.opts.role === 'sender'
    const [fpOfferer, fpAnswerer] = sender ? [local, remote] : [remote, local]
    const [nOfferer, nAnswerer] = sender ? [this.nonce, theirNonce] : [theirNonce, this.nonce]
    this.transcript = { fpOfferer, fpAnswerer, nOfferer, nAnswerer }
    return shortCode(fpOfferer, fpAnswerer, nOfferer, nAnswerer)
  }

  /**
   * Receiver: a Proof frame, before the Offer: `[32-byte pair key][32-byte
   * HMAC]`. It counts only if this device paired with that key end to end
   * and the HMAC is right for this connection.
   */
  private async takeProof(bytes: Uint8Array): Promise<void> {
    if (this.opts.role !== 'receiver' || this.offered || bytes.length !== 65 || !this.transcript) return
    const key = Array.from(bytes.slice(1, 33), (b) => b.toString(16).padStart(2, '0')).join('')
    const secret = this.opts.secretFor?.(key)
    if (!secret) return
    const { fpOfferer, fpAnswerer, nOfferer, nAnswerer } = this.transcript
    const want = await proofOf(secret, fpOfferer, fpAnswerer, nOfferer, nAnswerer)
    if (equal(want, bytes.slice(33))) this.proven = true
  }

  private async verified(code: string): Promise<void> {
    const dc = this.dc!
    const opts = this.opts
    // Now, and again a little later: the browser can move to a better pair of addresses.
    const look = () => void this.look()
    look()
    this.routeTimer = window.setInterval(look, ROUTE_MS)
    if (opts.role === 'sender') {
      opts.onCode(code)
      if (opts.proof && this.transcript) {
        const { fpOfferer, fpAnswerer, nOfferer, nAnswerer } = this.transcript
        const mac = await proofOf(opts.proof.secret, fpOfferer, fpAnswerer, nOfferer, nAnswerer)
        const key = Uint8Array.from(opts.proof.key.match(/../g) ?? [], (h) => parseInt(h, 16))
        if (key.length === 32 && !this.ended) sendOn(dc, frame(Frame.Proof, new Uint8Array([...key, ...mac])))
      }
      const outgoing = new Outgoing({
        wire: wireFor(dc, this.pc),
        codec: plainCodec,
        files: opts.files,
        text: opts.text,
        onProgress: (p) => {
          opts.onProgress(p)
          if (p.phase === 'delivered' || p.phase === 'declined') this.closeSoon(1500)
          if (p.phase === 'failed') this.close()
        },
        onAccept: (lanes) => {
          if (lanes && this.link) window.setTimeout(() => void this.openLanes(outgoing), LANE_DELAY_MS)
        },
      })
      this.outgoing = outgoing
      try {
        await this.outgoing.start()
      } catch (err) {
        this.fail(err instanceof OfferTooLargeError ? 'too-large' : 'failed')
      }
    } else {
      this.incoming = new Incoming({
        wire: { send: (d) => dc.readyState === 'open' && sendOn(dc, d) },
        codec: plainCodec,
        onOffer: (offer) => {
          this.offered = true
          opts.onRequest(code, offer, this.proven)
        },
        onProgress: opts.onProgress,
        onDone: () => {
          this.completed = true
          opts.onDone()
          this.closeSoon(1500)
        },
        onError: (kind) => this.fail(kind),
      })
      if (this.link) {
        const incoming = this.incoming
        this.answerer = new LaneAnswerer({
          main: this.pc,
          iceServers: opts.iceServers,
          signal: (data) => this.send(data),
          accepting: () => incoming.receiving && !this.ended,
          onMessage: (id, raw) => this.inbox.push(() => incoming.receiveLane(new Uint8Array(raw), id)),
        })
      }
    }
  }

  /** Sender, on a slow path: more lanes for the rest of the files. */
  private async openLanes(outgoing: Outgoing): Promise<void> {
    if (this.dialer || this.ended || outgoing.phase !== 'sending') return
    const left = outgoing.total - outgoing.confirmed
    if (!(await wantsLanes(this.pc, left, this.opts.near)) || this.ended || outgoing.phase !== 'sending') return
    const opts = this.opts
    this.dialer = new LaneDialer({
      main: this.pc,
      iceServers: opts.iceServers,
      signal: (data) => this.send(data),
      codecFor: () => plainCodec,
      onOpen: (lane) => outgoing.addLane(lane.id, lane.wire, lane.codec),
      onGone: (id) => outgoing.removeLane(id),
    })
    await this.dialer.open(MAX_LANES)
  }

  private async look(): Promise<void> {
    const route = await routeOf(this.pc, this.opts.near)
    if (this.ended || !route) return
    // Everything through this device's own relay is its choice (relay.ts), not a detour.
    if (route === 'relay' && relayAlways()) return
    let fix: DirectFix | undefined
    if (route !== 'local' && this.link !== null && hidesAddresses(this.pc.localDescription?.sdp)) {
      if (revealWorksHere()) {
        if (this.link.canRetry()) fix = 'retry'
      } else if (await allowWouldHelp()) fix = 'allow'
    }
    if (!this.ended) this.opts.onRoute?.(route, fix)
  }

  /**
   * Setup messages for this transfer's connections. This device's own
   * addresses go only to a device on the same network (see withoutOwnAddresses).
   */
  private send(data: SignalData | LaneSignal): void {
    const out = this.opts.near ? data : withoutOwnAddresses(data)
    if (out) this.opts.signal({ ...out, sid: this.opts.sid })
  }


  private closeSoon(ms: number): void {
    this.ended = true
    clearTimeout(this.timer)
    clearInterval(this.routeTimer)
    setTimeout(() => this.close(), ms)
  }

  private fail(kind: SessionError): void {
    if (this.ended) return
    this.opts.onError(kind)
    this.close()
  }
}

/**
 * The code both screens show (docs/PROTOCOL.md, "the short code"): from both
 * connections' certificate fingerprints and both nonces, offerer's first.
 */
export async function shortCode(fpOfferer: string, fpAnswerer: string, nOfferer: Bytes, nAnswerer: Bytes): Promise<string> {
  const label = new TextEncoder().encode(`yourfile.here/sas/v1|${fpOfferer}|${fpAnswerer}|`)
  const input = new Uint8Array(label.length + nOfferer.length + nAnswerer.length)
  input.set(label)
  input.set(nOfferer, label.length)
  input.set(nAnswerer, label.length + nOfferer.length)
  const digest = await sha256(input)
  const n = new DataView(digest.buffer).getUint32(0) % 1_000_000
  const digits = n.toString().padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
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

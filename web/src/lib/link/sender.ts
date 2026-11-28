import type { Bytes } from '../bytes'
import { RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, deriveSessionKey } from '../crypto'
import { PeerLink } from '../rtc'
import { SerialQueue, type SignalData } from '../signaling'
import { wireFor } from '../transfer/channel'
import { Outgoing } from '../transfer/outgoing'
import { Frame, frame } from '../transfer/protocol'

export type PeerPhase = 'connecting' | 'waiting' | 'sending' | 'delivered' | 'failed' | 'left'

export interface PeerState {
  id: string
  phase: PeerPhase
  confirmed: number
  total: number
  /** The connection dropped and is being brought back; the transfer waits. */
  reconnecting?: boolean
}

interface Options {
  id: string
  files: File[]
  /** A message instead of files (or with them). */
  text?: string
  linkKey: Bytes
  iceServers: RTCIceServer[]
  signal(data: SignalData): void
  onState(state: PeerState): void
}

const FINAL: PeerPhase[] = ['delivered', 'failed', 'left']

/** One recipient of a share link: its own connection and session key. */
export class LinkPeer {
  private readonly link: PeerLink
  private readonly dc: RTCDataChannel
  private readonly inbox = new SerialQueue()
  private outgoing: Outgoing | null = null
  private state: PeerState

  constructor(private readonly opts: Options) {
    const total = opts.files.reduce((sum, f) => sum + f.size, 0)
    this.state = { id: opts.id, phase: 'connecting', confirmed: 0, total }
    this.link = new PeerLink(opts.iceServers, opts.signal, () => this.finish('failed'))
    this.link.onRecovering = (reconnecting) => this.update({ reconnecting })
    this.dc = this.link.pc.createDataChannel('file', { ordered: true })
    this.dc.binaryType = 'arraybuffer'
    this.dc.onopen = () => this.inbox.push(() => this.handshake())
    this.dc.onmessage = (e) => this.inbox.push(() => this.outgoing?.receive(e.data))
    // Once connected, the data channel is the source of truth: a close here
    // means the recipient went away.
    this.dc.onclose = () => this.finish(this.state.phase === 'connecting' ? 'failed' : 'left')
  }

  start(): Promise<void> {
    return this.link.offer()
  }

  handleSignal(data: SignalData): void {
    this.link.handle(data)
  }

  /**
   * The recipient's signaling socket closed. If the data channel is open,
   * ignore it: a finished recipient leaves before its Done frame is processed.
   */
  peerLeft(): void {
    if (this.dc.readyState !== 'open') this.finish('left')
  }

  close(): void {
    this.outgoing?.stop()
    this.dc.close()
    this.link.close()
  }

  private async handshake(): Promise<void> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
    const codec = new SecureChannel(await deriveSessionKey(this.opts.linkKey, salt), SENDER_TO_RECEIVER, RECEIVER_TO_SENDER)
    this.dc.send(frame(Frame.Hello, salt))
    this.outgoing = new Outgoing({
      wire: wireFor(this.dc, this.link.pc),
      codec,
      files: this.opts.files,
      text: this.opts.text,
      onProgress: (p) => {
        if (p.phase === 'offered') this.update({ phase: 'waiting' })
        else if (p.phase === 'sending') this.update({ phase: 'sending', confirmed: p.confirmed })
        else if (p.phase === 'delivered') this.finish('delivered')
        else if (p.phase === 'failed') this.finish('failed')
        else if (p.phase === 'declined') this.finish('left')
      },
    })
    try {
      await this.outgoing.start()
    } catch {
      this.finish('failed')
    }
  }

  private finish(phase: PeerPhase): void {
    if (FINAL.includes(this.state.phase)) return
    this.update(phase === 'delivered' ? { phase, confirmed: this.state.total } : { phase })
    if (phase === 'delivered') setTimeout(() => this.close(), 1500)
    else this.close()
  }

  private update(patch: Partial<PeerState>): void {
    this.state = { ...this.state, ...patch }
    this.opts.onState(this.state)
  }
}

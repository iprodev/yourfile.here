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
import { afterOpening, wireFor } from '../transfer/channel'
import { LANE_DELAY_MS, LaneDialer, type LaneSignal, MAX_LANES, isLaneSignal, wantsLanes } from '../transfer/lanes'
import { Outgoing } from '../transfer/outgoing'
import { Frame, frame } from '../transfer/protocol'

export type PeerPhase = 'connecting' | 'waiting' | 'sending' | 'delivered' | 'failed' | 'left'

export interface PeerState {
  id: string
  phase: PeerPhase
  /** Bytes the recipient has written. */
  confirmed: number
  /** Bytes that have reached it, written or not yet (see OutgoingProgress): for its speed. */
  arrived: number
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
  signal(data: SignalData | LaneSignal): void
  onState(state: PeerState): void
}

const FINAL: PeerPhase[] = ['delivered', 'failed', 'left']

/** One recipient of a share link: its own connection and session key. */
export class LinkPeer {
  private readonly link: PeerLink
  private readonly dc: RTCDataChannel
  private readonly inbox = new SerialQueue()
  private outgoing: Outgoing | null = null
  private lanes: LaneDialer | null = null
  private state: PeerState

  constructor(private readonly opts: Options) {
    const total = opts.files.reduce((sum, f) => sum + f.size, 0)
    this.state = { id: opts.id, phase: 'connecting', confirmed: 0, arrived: 0, total }
    this.link = new PeerLink(opts.iceServers, opts.signal, () => this.finish('failed'))
    this.link.onRecovering = (reconnecting) => this.update({ reconnecting })
    this.dc = this.link.pc.createDataChannel('file', { ordered: true })
    this.dc.binaryType = 'arraybuffer'
    // This side made the channel: its Hello goes a moment after it opens (see afterOpening).
    this.dc.onopen = () => afterOpening(this.dc, () => this.inbox.push(() => this.handshake()))
    this.dc.onmessage = (e) => this.inbox.push(() => this.outgoing?.receive(e.data))
    // Once connected, the data channel is the source of truth: a close here
    // means the recipient went away.
    this.dc.onclose = () => this.finish(this.state.phase === 'connecting' ? 'failed' : 'left')
  }

  start(): Promise<void> {
    return this.link.offer()
  }

  handleSignal(data: SignalData | LaneSignal): void {
    if (isLaneSignal(data)) this.lanes?.handle(data)
    else this.link.handle(data)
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
    this.lanes?.close()
    this.dc.close()
    this.link.close()
  }

  private async handshake(): Promise<void> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
    const key = await deriveSessionKey(this.opts.linkKey, salt)
    const codec = new SecureChannel(key, SENDER_TO_RECEIVER, RECEIVER_TO_SENDER)
    this.dc.send(frame(Frame.Hello, salt))
    const outgoing = new Outgoing({
      wire: wireFor(this.dc, this.link.pc),
      codec,
      files: this.opts.files,
      text: this.opts.text,
      onProgress: (p) => {
        if (p.phase === 'offered') this.update({ phase: 'waiting' })
        else if (p.phase === 'sending') this.update({ phase: 'sending', confirmed: p.confirmed, arrived: p.arrived })
        else if (p.phase === 'delivered') this.finish('delivered')
        else if (p.phase === 'failed') this.finish('failed')
        else if (p.phase === 'declined') this.finish('left')
      },
      onAccept: (lanes) => {
        if (lanes) window.setTimeout(() => void this.openLanes(outgoing, key), LANE_DELAY_MS)
      },
    })
    this.outgoing = outgoing
    try {
      await this.outgoing.start()
    } catch {
      this.finish('failed')
    }
  }

  /** On a slow path, more lanes for the rest of the files; each sealed with its own nonces. */
  private async openLanes(outgoing: Outgoing, key: CryptoKey): Promise<void> {
    if (this.lanes || outgoing.phase !== 'sending') return
    if (!(await wantsLanes(this.link.pc, this.state.total - this.state.confirmed))) return
    if (outgoing.phase !== 'sending' || FINAL.includes(this.state.phase)) return
    this.lanes = new LaneDialer({
      main: this.link.pc,
      iceServers: this.opts.iceServers,
      signal: this.opts.signal,
      codecFor: (id) => new SecureChannel(key, laneSenderToReceiver(id), laneReceiverToSender(id)),
      onOpen: (lane) => outgoing.addLane(lane.id, lane.wire, lane.codec),
      onGone: (id) => outgoing.removeLane(id),
    })
    await this.lanes.open(MAX_LANES)
  }

  private finish(phase: PeerPhase): void {
    if (FINAL.includes(this.state.phase)) return
    this.update(phase === 'delivered' ? { phase, confirmed: this.state.total, arrived: this.state.total } : { phase })
    if (phase === 'delivered') setTimeout(() => this.close(), 1500)
    else this.close()
  }

  private update(patch: Partial<PeerState>): void {
    this.state = { ...this.state, ...patch }
    this.opts.onState(this.state)
  }
}

import type { Bytes } from './bytes'
import { RECEIVER_TO_SENDER, SALT_BYTES, SENDER_TO_RECEIVER, SecureChannel, deriveSessionKey } from './crypto'
import { CHUNK_BYTES, type FileMeta, Frame, WINDOW_CHUNKS, encodeJSON, frame, readUint32 } from './protocol'
import { SerialQueue, type SignalData } from './signaling'

export type PeerPhase = 'connecting' | 'waiting' | 'sending' | 'delivered' | 'failed' | 'left'

export interface PeerState {
  id: string
  phase: PeerPhase
  /** Bytes the recipient has confirmed writing. */
  confirmed: number
  total: number
}

interface Options {
  id: string
  file: File
  linkKey: Bytes
  iceServers: RTCIceServer[]
  signal(data: SignalData): void
  onState(state: PeerState): void
}

const HIGH_WATER = 8 * 1024 * 1024
const LOW_WATER = 1024 * 1024
const FINAL: PeerPhase[] = ['delivered', 'failed', 'left']

/** One recipient: its own peer connection, data channel and session key. */
export class OutgoingTransfer {
  private readonly pc: RTCPeerConnection
  private readonly dc: RTCDataChannel
  private readonly signals = new SerialQueue()
  private readonly inbox = new SerialQueue()
  private channel: SecureChannel | null = null
  private state: PeerState
  private chunkBytes = CHUNK_BYTES
  private chunksSent = 0
  private chunksAcked = 0
  private wake: (() => void) | null = null
  private stopped = false

  constructor(private readonly opts: Options) {
    this.state = { id: opts.id, phase: 'connecting', confirmed: 0, total: opts.file.size }

    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers })
    this.pc.onicecandidate = (e) => opts.signal({ candidate: e.candidate ? e.candidate.toJSON() : null })
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') this.finish('failed')
    }

    this.dc = this.pc.createDataChannel('file', { ordered: true })
    this.dc.binaryType = 'arraybuffer'
    this.dc.bufferedAmountLowThreshold = LOW_WATER
    this.dc.onopen = () => this.inbox.push(() => this.handshake())
    this.dc.onmessage = (e) => this.inbox.push(() => this.receive(e.data))
    // Once connected, the data channel is the source of truth: a close here
    // means the recipient went away (ICE failures surface above).
    this.dc.onclose = () => this.finish(this.state.phase === 'connecting' ? 'failed' : 'left')
  }

  async start(): Promise<void> {
    await this.pc.setLocalDescription(await this.pc.createOffer())
    this.opts.signal({ sdp: this.pc.localDescription!.toJSON() })
  }

  handleSignal(data: SignalData): void {
    this.signals.push(async () => {
      if ('sdp' in data) await this.pc.setRemoteDescription(data.sdp)
      else if (data.candidate) await this.pc.addIceCandidate(data.candidate).catch(() => {})
    })
  }

  /**
   * The recipient's signaling socket closed. If the data channel is already
   * open, ignore it: a finished recipient closes signaling before our side has
   * processed its final Done frame.
   */
  peerLeft(): void {
    if (this.dc.readyState !== 'open') this.finish('left')
  }

  close(): void {
    this.stopped = true
    this.wake?.()
    this.dc.close()
    this.pc.close()
  }

  private async handshake(): Promise<void> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES))
    this.channel = new SecureChannel(
      await deriveSessionKey(this.opts.linkKey, salt),
      SENDER_TO_RECEIVER,
      RECEIVER_TO_SENDER,
    )
    const { file } = this.opts
    const meta: FileMeta = { name: file.name, size: file.size, type: file.type, lastModified: file.lastModified }
    this.dc.send(frame(Frame.Hello, salt))
    this.dc.send(await this.channel.seal(frame(Frame.Meta, encodeJSON(meta))))

    const limit = this.pc.sctp?.maxMessageSize ?? 0
    if (limit > 0 && limit < CHUNK_BYTES + 64) this.chunkBytes = Math.max(1024, limit - 64)
    this.update({ phase: 'waiting' })
  }

  private async receive(data: unknown): Promise<void> {
    if (!this.channel || !(data instanceof ArrayBuffer)) return
    let plain: Bytes
    try {
      plain = await this.channel.open(data)
    } catch {
      // Whoever is on the other end doesn't have the key. Send them nothing.
      this.finish('failed')
      return
    }
    switch (plain[0]) {
      case Frame.Ready:
        if (this.state.phase === 'waiting') void this.pump()
        break
      case Frame.Ack:
        this.chunksAcked = readUint32(plain, 1)
        this.update({ confirmed: Math.min(this.chunksAcked * this.chunkBytes, this.state.total) })
        this.wake?.()
        break
      case Frame.Done:
        this.finish('delivered')
        break
    }
  }

  private async pump(): Promise<void> {
    this.update({ phase: 'sending' })
    const { file } = this.opts
    const channel = this.channel!
    try {
      for (let offset = 0; offset < file.size; offset += this.chunkBytes) {
        while (!this.stopped && this.chunksSent - this.chunksAcked >= WINDOW_CHUNKS) await this.waitForAck()
        if (this.dc.bufferedAmount > HIGH_WATER) await this.drain()
        if (this.stopped) return
        const piece = new Uint8Array(await file.slice(offset, offset + this.chunkBytes).arrayBuffer())
        this.dc.send(await channel.seal(frame(Frame.Chunk, piece)))
        this.chunksSent++
      }
      this.dc.send(await channel.seal(frame(Frame.End)))
    } catch {
      this.finish('failed')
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

  private drain(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.dc.removeEventListener('bufferedamountlow', done)
        this.dc.removeEventListener('close', done)
        resolve()
      }
      this.dc.addEventListener('bufferedamountlow', done)
      this.dc.addEventListener('close', done)
    })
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

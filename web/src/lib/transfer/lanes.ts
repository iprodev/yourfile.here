import { laneRelays, relayPolicy } from '../relay'
import { fingerprintOf, isOwnRelayEnd, pageCertificates, routeOf, routeOfPair, selectedPair, usesPageCertificate } from '../rtc'
import { SerialQueue, isRelayServer, loadLaneServers } from '../signaling'
import { type Codec, type Wire, afterOpening, wireFor } from './channel'

/**
 * Extra lanes for a transfer on a slow path.
 *
 * A data channel's speed falls with the round trip and with any loss, far
 * below what the line can do (see "Relay speed" in docs/ARCHITECTURE.md).
 * Each RTCPeerConnection has a congestion window of its own, so a transfer
 * that isn't on the local network opens up to MAX_LANES more, each with one
 * data channel, and sends numbered parts on all of them at once.
 *
 * Lanes use the page's certificate (see rtc.ts), and each side checks that a
 * lane's other end has the same fingerprint as the main connection's: a lane
 * comes from the device the main connection already trusts (in nearby mode,
 * the one whose code was compared), or it isn't used. A lane goes through
 * the relay only on a side whose main connection does, and then through a
 * relay of its own (loadLaneServers), so lanes never take the places main
 * connections need. Lanes are a bonus: one that doesn't open, or goes away,
 * is simply dropped, and what it carried goes again on the others.
 */

/** Setup messages for a lane, through the same signaling as the main connection. */
export type LaneSignal = { lane: number } & (
  | { sdp: RTCSessionDescriptionInit }
  | { candidate: RTCIceCandidateInit | null }
  // The other side won't take this lane.
  | { refuse: true }
)

export const isLaneSignal = (data: object): data is LaneSignal => 'lane' in data

export interface Lane {
  id: number
  wire: Wire
  codec: Codec
}

export const MAX_LANES = 7
// After a transfer starts: give the main connection time to settle on its
// path, and a small transfer time to be done without lanes.
export const LANE_DELAY_MS = 1_500
// Lanes take a few seconds to open: not worth it for less than this.
const LANE_MIN_BYTES = 4 * 1024 * 1024
// Each lane holds this much unsent at most, and is "low" below the second.
const LANE_LOW_WATER = 128 * 1024
// A lane that hasn't opened by then is dropped.
const OPEN_MS = 15_000
// A lane disconnected for this long is dropped.
const DROP_MS = 3_000

/** Whether a transfer is worth lanes: enough left to send, on anything but the local network. */
export async function wantsLanes(main: RTCPeerConnection, bytesLeft: number, near = false): Promise<boolean> {
  if (bytesLeft < LANE_MIN_BYTES || !usesPageCertificate(main)) return false
  const route = await routeOf(main, near)
  return route !== null && route !== 'local'
}

/**
 * The ICE servers for this side's lanes: the relay of their own if the main
 * connection goes through the relay (at either end: a lane may find the
 * other end's way blocked where the main connection didn't), otherwise none.
 * Through this device's own relay (relay.ts), at either end, only that: the
 * lanes go the way the main connection does, never through ours. Null if
 * they'd need one and there isn't one.
 */
async function laneServers(main: RTCPeerConnection, servers: RTCIceServer[]): Promise<RTCIceServer[] | null> {
  const direct = servers.filter((s) => !isRelayServer(s))
  let pair: ReturnType<typeof selectedPair> = null
  try {
    pair = selectedPair(await main.getStats())
  } catch {
    return null
  }
  if (!pair) return null
  if (routeOfPair(pair.local, pair.remote) !== 'relay') return direct
  if (isOwnRelayEnd(pair.local) || isOwnRelayEnd(pair.remote)) return [...direct, ...laneRelays([])]
  const lanes = await loadLaneServers()
  return lanes.length ? [...direct, ...lanes] : null
}

/** Whether a lane's other end is the device at the other end of the main connection. */
function sameDevice(sdp: string | undefined, main: RTCPeerConnection): boolean {
  try {
    return fingerprintOf(sdp) === fingerprintOf(main.remoteDescription?.sdp)
  } catch {
    return false
  }
}

interface LaneConnection {
  pc: RTCPeerConnection
  dc: RTCDataChannel | null
  open: boolean
  openTimer: number
  dropTimer: number
}

function watch(conn: LaneConnection, drop: () => void): void {
  conn.pc.onconnectionstatechange = () => {
    const state = conn.pc.connectionState
    if (state === 'failed' || state === 'closed') drop()
    else if (state === 'disconnected') {
      window.clearTimeout(conn.dropTimer)
      conn.dropTimer = window.setTimeout(() => conn.pc.connectionState !== 'connected' && drop(), DROP_MS)
    } else if (state === 'connected') window.clearTimeout(conn.dropTimer)
  }
}

function shut(conn: LaneConnection): void {
  window.clearTimeout(conn.openTimer)
  window.clearTimeout(conn.dropTimer)
  conn.pc.onconnectionstatechange = null
  conn.pc.onicecandidate = null
  if (conn.dc) {
    conn.dc.onopen = conn.dc.onclose = conn.dc.onmessage = null
    conn.dc.close()
  }
  conn.pc.close()
}

interface DialerOptions {
  main: RTCPeerConnection
  /** The transfer's ICE servers; only their STUN part is used. */
  iceServers: RTCIceServer[]
  signal(data: LaneSignal): void
  codecFor(id: number): Codec
  onOpen(lane: Lane): void
  onGone(id: number): void
}

/** The sender's lanes: it opens them and sends on them. */
export class LaneDialer {
  private readonly lanes = new Map<number, LaneConnection>()
  private readonly queue = new SerialQueue()
  private closed = false

  constructor(private readonly opts: DialerOptions) {}

  /** Opens up to count lanes; resolves with how many it set out to open. */
  async open(count: number): Promise<number> {
    const servers = await laneServers(this.opts.main, this.opts.iceServers)
    if (!servers || this.closed) return 0
    for (let id = 1; id <= Math.min(count, MAX_LANES); id++) if (!this.lanes.has(id)) this.dial(id, servers)
    return count
  }

  handle(data: LaneSignal): void {
    this.queue.push(async () => {
      const conn = this.lanes.get(data.lane)
      if (!conn) return
      if ('refuse' in data) return this.drop(data.lane)
      if ('sdp' in data) {
        if (data.sdp.type !== 'answer' || !sameDevice(data.sdp.sdp, this.opts.main)) return this.drop(data.lane)
        await conn.pc.setRemoteDescription(data.sdp).catch(() => this.drop(data.lane))
      } else if (data.candidate) {
        await conn.pc.addIceCandidate(data.candidate).catch(() => {})
      }
    })
  }

  close(): void {
    this.closed = true
    for (const conn of this.lanes.values()) shut(conn)
    this.lanes.clear()
  }

  private dial(id: number, servers: RTCIceServer[]): void {
    const pc = new RTCPeerConnection({ iceServers: servers, ...relayPolicy(), ...pageCertificates() })
    const dc = pc.createDataChannel('lane', { ordered: true })
    dc.binaryType = 'arraybuffer'
    const conn: LaneConnection = { pc, dc, open: false, openTimer: 0, dropTimer: 0 }
    this.lanes.set(id, conn)
    conn.openTimer = window.setTimeout(() => this.drop(id), OPEN_MS)
    watch(conn, () => this.drop(id))
    // Candidates wait for the offer, so they never arrive before it.
    let offered = false
    const early: (RTCIceCandidateInit | null)[] = []
    pc.onicecandidate = (e) => {
      const candidate = e.candidate ? e.candidate.toJSON() : null
      if (offered) this.opts.signal({ lane: id, candidate })
      else early.push(candidate)
    }
    dc.onopen = () => {
      window.clearTimeout(conn.openTimer)
      // Parts go on it a moment after it opens (see afterOpening).
      afterOpening(dc, () => {
        if (this.lanes.get(id) !== conn) return
        conn.open = true
        this.opts.onOpen({ id, wire: wireFor(dc, pc, LANE_LOW_WATER), codec: this.opts.codecFor(id) })
      })
    }
    dc.onclose = () => this.drop(id)
    void (async () => {
      try {
        await pc.setLocalDescription(await pc.createOffer())
        if (this.lanes.get(id) !== conn) return
        this.opts.signal({ lane: id, sdp: pc.localDescription!.toJSON() })
        offered = true
        for (const candidate of early) this.opts.signal({ lane: id, candidate })
      } catch {
        this.drop(id)
      }
    })()
  }

  private drop(id: number): void {
    const conn = this.lanes.get(id)
    if (!conn) return
    this.lanes.delete(id)
    shut(conn)
    if (conn.open && !this.closed) this.opts.onGone(id)
  }
}

interface AnswererOptions {
  main: RTCPeerConnection
  iceServers: RTCIceServer[]
  signal(data: LaneSignal): void
  /** Whether the transfer runs and takes parts now. */
  accepting(): boolean
  /** A message on a lane, in order for that lane. */
  onMessage(id: number, data: ArrayBuffer): void
}

/** The receiver's lanes: it answers the sender's and reads from them. */
export class LaneAnswerer {
  private readonly lanes = new Map<number, LaneConnection>()
  private readonly queue = new SerialQueue()
  private closed = false

  constructor(private readonly opts: AnswererOptions) {}

  handle(data: LaneSignal): void {
    this.queue.push(async () => {
      const id = data.lane
      if (this.closed || !Number.isInteger(id) || id < 1 || id > MAX_LANES) return
      if ('sdp' in data && data.sdp.type === 'offer') {
        if (this.lanes.has(id)) return
        const main = this.opts.main
        if (!this.opts.accepting() || !usesPageCertificate(main) || !sameDevice(data.sdp.sdp, main)) {
          return this.opts.signal({ lane: id, refuse: true })
        }
        const servers = await laneServers(main, this.opts.iceServers)
        if (!servers || this.closed) return this.opts.signal({ lane: id, refuse: true })
        const { conn, answered } = this.answer(id, servers)
        try {
          await conn.pc.setRemoteDescription(data.sdp)
          await conn.pc.setLocalDescription(await conn.pc.createAnswer())
          if (this.lanes.get(id) !== conn) return
          this.opts.signal({ lane: id, sdp: conn.pc.localDescription!.toJSON() })
          answered()
        } catch {
          this.drop(id)
        }
      } else if ('candidate' in data && data.candidate) {
        await this.lanes
          .get(id)
          ?.pc.addIceCandidate(data.candidate)
          .catch(() => {})
      }
    })
  }

  close(): void {
    this.closed = true
    for (const conn of this.lanes.values()) shut(conn)
    this.lanes.clear()
  }

  /** A connection for lane id; call answered() once the answer has gone, and its candidates follow. */
  private answer(id: number, servers: RTCIceServer[]): { conn: LaneConnection; answered: () => void } {
    const pc = new RTCPeerConnection({ iceServers: servers, ...relayPolicy(), ...pageCertificates() })
    const conn: LaneConnection = { pc, dc: null, open: false, openTimer: 0, dropTimer: 0 }
    this.lanes.set(id, conn)
    conn.openTimer = window.setTimeout(() => !conn.open && this.drop(id), OPEN_MS)
    watch(conn, () => this.drop(id))
    let sent = false
    const early: (RTCIceCandidateInit | null)[] = []
    pc.onicecandidate = (e) => {
      const candidate = e.candidate ? e.candidate.toJSON() : null
      if (sent) this.opts.signal({ lane: id, candidate })
      else early.push(candidate)
    }
    pc.ondatachannel = (e) => {
      const dc = e.channel
      dc.binaryType = 'arraybuffer'
      conn.dc = dc
      conn.open = true
      window.clearTimeout(conn.openTimer)
      dc.onmessage = (m) => {
        if (m.data instanceof ArrayBuffer) this.opts.onMessage(id, m.data)
      }
      dc.onclose = () => this.drop(id)
    }
    return {
      conn,
      answered: () => {
        sent = true
        for (const candidate of early) this.opts.signal({ lane: id, candidate })
      },
    }
  }

  private drop(id: number): void {
    const conn = this.lanes.get(id)
    if (!conn) return
    this.lanes.delete(id)
    shut(conn)
  }
}

import { SerialQueue, type SignalData, isRelayServer, loadRelayServers } from './signaling'

// A direct connection normally forms within a second or two. Past this, the
// side that made the offer brings in the relay.
const DIRECT_MS = 4_000
// Once the relay is in, how long a connection may take before it counts as failed.
const RELAY_MS = 20_000

/**
 * An RTCPeerConnection wired to a signaling callback, with ordered signal handling.
 *
 * It tries a direct connection first and only brings in the TURN relay when
 * that doesn't work: after DIRECT_MS without a connection, or when the
 * direct attempt fails, the offering side adds the relay and restarts ICE.
 * The answering side adds it when that second offer arrives. So the relay is
 * only used, and only holds a relay session, when a connection needs it.
 * Each side then fetches fresh TURN credentials for this connection alone
 * (falling back to the ones it was given).
 */
export class PeerLink {
  readonly pc: RTCPeerConnection
  private readonly signals = new SerialQueue()
  private readonly servers: RTCIceServer[]
  // The relay is in use, or there is none to add.
  private relayed: boolean
  private offerer = false
  private timer = 0
  private done = false

  constructor(
    iceServers: RTCIceServer[],
    private readonly send: (data: SignalData) => void,
    private readonly onFailed: () => void,
  ) {
    this.servers = iceServers
    const direct = iceServers.filter((s) => !isRelayServer(s))
    this.relayed = direct.length === iceServers.length
    this.pc = new RTCPeerConnection({ iceServers: direct })
    this.pc.onicecandidate = (e) => send({ candidate: e.candidate ? e.candidate.toJSON() : null })
    // Older browsers without connectionState only report the ICE state.
    this.pc.oniceconnectionstatechange = () => {
      if (this.connected()) this.stopTimer()
    }
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState
      if (state === 'connected') {
        this.stopTimer()
      } else if (state === 'failed') {
        if (this.relayed) this.fail()
        else if (this.offerer) this.addRelay()
        // The answering side waits for the other side's offer with the relay.
        else this.startTimer(RELAY_MS, () => this.fail())
      }
    }
  }

  async offer(): Promise<void> {
    this.offerer = true
    await this.pc.setLocalDescription(await this.pc.createOffer())
    this.send({ sdp: this.pc.localDescription!.toJSON() })
  }

  handle(data: SignalData): void {
    this.signals.push(async () => {
      if ('sdp' in data) {
        // A second offer is the other side bringing in the relay (an ICE
        // restart): answer with relay addresses too.
        if (data.sdp.type === 'offer' && this.pc.remoteDescription && !this.relayed) {
          this.startTimer(RELAY_MS, () => this.fail())
          await this.useRelay()
        }
        await this.pc.setRemoteDescription(data.sdp)
        if (data.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer())
          this.send({ sdp: this.pc.localDescription!.toJSON() })
        } else if (data.sdp.type === 'answer' && !this.relayed && !this.connected()) {
          this.startTimer(DIRECT_MS, () => this.addRelay())
        }
      } else if (data.candidate) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {})
      }
    })
  }

  close(): void {
    this.done = true
    this.stopTimer()
    this.pc.close()
  }

  /** Offering side: add the relay and restart ICE, unless it connected directly meanwhile. */
  private addRelay(): void {
    if (this.relayed || this.done) return
    this.stopTimer()
    this.signals.push(async () => {
      if (this.relayed || this.done || this.connected()) return
      this.startTimer(RELAY_MS, () => this.fail())
      await this.useRelay()
      await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart: true }))
      this.send({ sdp: this.pc.localDescription!.toJSON() })
    })
  }

  private async useRelay(): Promise<void> {
    this.relayed = true
    const fresh = await loadRelayServers()
    const relay = fresh.length ? fresh : this.servers.filter(isRelayServer)
    const direct = this.servers.filter((s) => !isRelayServer(s))
    // Certificates can't change; leaving them out keeps the ones in use.
    const { certificates: _kept, ...config } = this.pc.getConfiguration()
    try {
      this.pc.setConfiguration({ ...config, iceServers: [...direct, ...relay] })
    } catch {
      // A browser that can't add servers later carries on without the relay.
    }
  }

  private startTimer(ms: number, then: () => void): void {
    this.stopTimer()
    this.timer = window.setTimeout(() => {
      if (!this.connected()) then()
    }, ms)
  }

  private connected(): boolean {
    const state = this.pc.connectionState
    if (state) return state === 'connected'
    return this.pc.iceConnectionState === 'connected' || this.pc.iceConnectionState === 'completed'
  }

  private stopTimer(): void {
    window.clearTimeout(this.timer)
  }

  private fail(): void {
    if (this.done) return
    this.done = true
    this.stopTimer()
    this.onFailed()
  }
}

/** How a connection's data travels: within the local network, across the internet, or through the relay. */
export type Route = 'local' | 'internet' | 'relay'

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd]|fe80:)/i

/** The route of a connection's selected address pair, or null if there isn't one yet. */
export async function routeOf(pc: RTCPeerConnection): Promise<Route | null> {
  try {
    const stats = await pc.getStats()
    const byId = new Map<string, Record<string, unknown>>()
    stats.forEach((s: Record<string, unknown>) => byId.set(s.id as string, s))
    let pair: Record<string, unknown> | undefined
    byId.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId as string)
    })
    if (!pair) {
      byId.forEach((s) => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair ??= s
      })
    }
    if (!pair) return null
    const ends = [byId.get(pair.localCandidateId as string), byId.get(pair.remoteCandidateId as string)]
    if (ends.some((c) => c?.candidateType === 'relay')) return 'relay'
    if (ends.some((c) => c?.candidateType === 'srflx')) return 'internet'
    const addresses = ends.map((c) => (c?.address ?? c?.ip) as string | undefined)
    // Safari leaves addresses out: two host or peer-reflexive ends are as close as it says.
    if (addresses.some((a) => a && !a.endsWith('.local') && !PRIVATE.test(a))) return 'internet'
    return 'local'
  } catch {
    return null
  }
}

/** The DTLS certificate fingerprint from an SDP, e.g. "sha-256 AB:CD:…". */
export function fingerprintOf(sdp: string | undefined): string {
  const match = sdp?.match(/^a=fingerprint:(\S+) (\S+)/im)
  if (!match) throw new Error('no DTLS fingerprint in SDP')
  return `${match[1].toLowerCase()} ${match[2].toUpperCase()}`
}

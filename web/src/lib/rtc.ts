import { isSiteRelay, ownRelay, relayPolicy } from './relay'
import { SerialQueue, type SignalData, loadRelayServers, siteHasRelay } from './signaling'
import { CAN_RETRY, type Speaks, speaks, spokenBy } from './transfer/protocol'

// A direct connection normally forms within a second or two. Past this, the
// side that made the offer brings in the relay, unless a direct path is still
// forming: then it waits, in steps, up to DIRECT_MAX_MS. Bringing in the relay
// restarts ICE, which throws away the checks under way, and across a phone's
// hotspot those can take several seconds; restarted, the way over the
// internet can win instead. A pair through a device's own relay (relay.ts)
// still being tried waits as long as a relay connection may take (RELAY_MS):
// it comes before the site's (see keepWaiting).
const DIRECT_MS = 4_000
const DIRECT_STEP_MS = 2_000
const DIRECT_MAX_MS = 12_000
// How long to keep the camera on while a retry gathers its addresses.
const GATHER_MS = 8_000
// Once the relay is in, how long a connection may take before it counts as failed.
const RELAY_MS = 20_000
// Once connected, a connection that drops (disconnected for DROP_MS, or
// failed) is restarted from the side that made the offer, every RESTART_MS,
// through whichever connection to the server is current, until it's back or
// RECOVER_MS has passed. The data channel waits meanwhile, with what was
// being sent, so a phone that moved from Wi-Fi to mobile data, or lost its
// signal for a while, carries on where it was.
const DROP_MS = 3_000
const RESTART_MS = 5_000
const RECOVER_MS = 120_000
// "failed" counts once it has lasted this long. A restart the other side
// starts can pass through it: the app keeps its addresses across a restart,
// and a browser that is given the addresses it was already trying drops those
// pairs before it makes them again, left for a moment with nothing to try.
const FAILED_MS = 1_000

// One DTLS certificate for this page's connections, made when it loads. A
// transfer's extra lanes (lib/transfer/lanes.ts) use it too, so the other
// side can check that a lane comes from the same device as the connection
// it already trusts: same certificate, same fingerprint.
let certificate: RTCCertificate | null = null
if (typeof RTCPeerConnection !== 'undefined' && RTCPeerConnection.generateCertificate) {
  RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' } as EcKeyGenParams).then(
    (c) => (certificate = c),
    () => {},
  )
}

/** The page's certificate, for an RTCConfiguration; none if it isn't made (yet). */
export function pageCertificates(): { certificates?: RTCCertificate[] } {
  return certificate ? { certificates: [certificate] } : {}
}

/** Whether a connection uses the page's certificate. */
export function usesPageCertificate(pc: RTCPeerConnection): boolean {
  const ours = certificate?.getFingerprints?.().find((f) => f.algorithm?.toLowerCase() === 'sha-256')
  if (!ours?.value) return false
  try {
    return fingerprintOf(pc.localDescription?.sdp) === `sha-256 ${ours.value.toUpperCase()}`
  } catch {
    return false
  }
}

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
  // When both descriptions were set (performance.now()), to know how long a
  // direct path has had.
  private answeredAt = 0
  // Connected at least once; and since when it's been lost, while it is.
  private wasConnected = false
  private lostAt = 0
  private dropTimer = 0
  private failedTimer = 0
  private restartTimer = 0
  private giveUpTimer = 0
  /** Told when the connection drops after it had connected, and when it's back. */
  onRecovering: ((recovering: boolean) => void) | null = null
  /** What the other device said it speaks, with its last description. */
  remote: Required<Speaks> = spokenBy(null)

  constructor(
    iceServers: RTCIceServer[],
    private readonly send: (data: SignalData) => void,
    private readonly onFailed: () => void,
    /** The two devices share a network: give a direct path the longest wait before the relay. */
    private readonly patient = false,
  ) {
    this.servers = iceServers
    // This device's own relay, if it has one, is offered from the start (see relay.ts).
    const direct = iceServers.filter((s) => !isSiteRelay(s))
    // No relay to bring in later: unless the site has one it hasn't given
    // credentials for yet (asked before a session was open).
    this.relayed = direct.length === iceServers.length && !siteHasRelay()
    // With "always" (relay.ts), relay addresses only: everything goes through this device's own relay.
    this.pc = new RTCPeerConnection({ iceServers: direct, ...relayPolicy(), ...pageCertificates() })
    this.pc.onicecandidate = (e) => send({ candidate: e.candidate ? e.candidate.toJSON() : null })
    // Older browsers without connectionState only report the ICE state.
    this.pc.oniceconnectionstatechange = () => {
      if (this.connected()) this.stopTimer()
    }
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState
      if (state === 'connected') {
        this.stopTimer()
        this.wasConnected = true
        this.recovered()
      } else if (this.wasConnected && (state === 'disconnected' || state === 'connecting')) {
        // Often just a moment's silence, or a restart finding its way: lost only if it lasts.
        window.clearTimeout(this.dropTimer)
        this.dropTimer = window.setTimeout(() => {
          if (!this.connected()) this.lost()
        }, DROP_MS)
      } else if (state === 'failed') {
        window.clearTimeout(this.failedTimer)
        this.failedTimer = window.setTimeout(() => {
          if (!this.done && this.pc.connectionState === 'failed') this.failed()
        }, FAILED_MS)
      }
    }
  }

  /** The connection failed, and stayed failed (see FAILED_MS). */
  private failed(): void {
    if (this.wasConnected) this.lost()
    else if (this.relayed) this.fail()
    else if (this.offerer) this.addRelay()
    // The answering side waits for the other side's offer with the relay.
    else this.startTimer(RELAY_MS, () => this.fail())
  }

  async offer(): Promise<void> {
    this.offerer = true
    await this.pc.setLocalDescription(await this.pc.createOffer())
    this.send({ sdp: this.pc.localDescription!.toJSON(), ...speaks() })
  }

  handle(data: SignalData): void {
    this.signals.push(async () => {
      if ('sdp' in data) {
        this.remote = spokenBy(data)
        // A second offer is the other side bringing in the relay (an ICE
        // restart): answer with relay addresses too.
        if (data.sdp.type === 'offer' && this.pc.remoteDescription && !this.relayed && !data.retry) {
          // Before it ever connected: the relay is its last chance. After, a
          // restart to come back has its own time (see lost).
          if (!this.wasConnected) this.startTimer(RELAY_MS, () => this.fail())
          await this.useRelay()
        }
        await this.pc.setRemoteDescription(data.sdp)
        if (data.sdp.type === 'offer') {
          await this.pc.setLocalDescription(await this.pc.createAnswer())
          this.send({ sdp: this.pc.localDescription!.toJSON(), ...speaks() })
          this.answeredAt ||= performance.now()
        } else if (data.sdp.type === 'answer') {
          this.answeredAt ||= performance.now()
          if (!this.relayed && !this.wasConnected && !this.connected()) {
            this.startTimer(DIRECT_MS, () => void this.maybeAddRelay())
          }
        }
      } else if (data.candidate) {
        await this.pc.addIceCandidate(data.candidate).catch(() => {})
      }
    })
  }

  close(): void {
    this.done = true
    this.stopTimer()
    window.clearTimeout(this.failedTimer)
    this.clearRecovery()
    this.pc.close()
  }

  /** The connection dropped after it had connected: try to bring it back. */
  private lost(): void {
    if (this.done || this.lostAt) return
    this.lostAt = performance.now()
    this.onRecovering?.(true)
    this.giveUpTimer = window.setTimeout(() => {
      if (!this.connected()) this.fail()
    }, RECOVER_MS)
    // The side that made the offer restarts ICE; the other answers.
    if (this.offerer) this.restart()
  }

  private restart(): void {
    window.clearTimeout(this.restartTimer)
    if (this.done || !this.lostAt || this.connected()) return
    this.signals.push(async () => {
      if (this.done || !this.lostAt || this.connected()) return
      // The network it's on now may need the relay.
      if (!this.relayed) await this.useRelay()
      // An offer the other side never answered (the server was out of reach
      // too) is simply replaced.
      await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart: true }))
      this.send({ sdp: this.pc.localDescription!.toJSON(), ...speaks() })
    })
    this.restartTimer = window.setTimeout(() => this.restart(), RESTART_MS)
  }

  private recovered(): void {
    if (!this.lostAt) return
    this.clearRecovery()
    this.onRecovering?.(false)
  }

  private clearRecovery(): void {
    this.lostAt = 0
    window.clearTimeout(this.dropTimer)
    window.clearTimeout(this.restartTimer)
    window.clearTimeout(this.giveUpTimer)
  }

  /**
   * Whether this side may start ICE again (see retry). The side that made
   * the first offer always may. The other may only if the first says it
   * answers that (`retry`, CAPABILITIES): the app before 0.11 answered such
   * an offer with the wrong side of DTLS, which a browser refuses, and the
   * connection didn't survive it.
   */
  canRetry(): boolean {
    return this.offerer || this.remote.caps.includes(CAN_RETRY)
  }

  /**
   * Starts ICE again from this side, to try for a better path: after the
   * camera has let the browser show this device's real local addresses (see
   * revealAddresses). Resolves once the new addresses are gathered, or after
   * a few seconds. Between two browsers the connection keeps its current
   * path meanwhile; with the app it's without one for a moment (see FAILED_MS).
   */
  async retry(): Promise<boolean> {
    if (!this.canRetry()) return false
    const sent = await new Promise<boolean>((resolve) =>
      this.signals.push(async () => {
        if (this.done || this.pc.signalingState !== 'stable') return resolve(false)
        await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart: true }))
        this.send({ sdp: this.pc.localDescription!.toJSON(), retry: true, ...speaks() })
        resolve(true)
      }),
    )
    if (!sent) return false
    for (let waited = 0; waited < GATHER_MS && this.pc.iceGatheringState !== 'complete'; waited += 250) {
      await new Promise((r) => setTimeout(r, 250))
    }
    return true
  }

  /** Waits longer for a path that is still forming; otherwise brings in the site's relay. */
  private async maybeAddRelay(): Promise<void> {
    if (this.relayed || this.done || this.connected()) return
    const waited = performance.now() - this.answeredAt
    if (keepWaiting(waited, this.patient, await this.checks())) {
      this.startTimer(DIRECT_STEP_MS, () => void this.maybeAddRelay())
      return
    }
    this.addRelay()
  }

  private async checks(): Promise<PairsUnderWay> {
    try {
      return pairsUnderWay((await this.pc.getStats()).values())
    } catch {
      // No statistics: don't wait on them.
      return { trying: false, forming: false, relayTrying: false }
    }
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
      this.send({ sdp: this.pc.localDescription!.toJSON(), ...speaks() })
    })
  }

  private async useRelay(): Promise<void> {
    this.relayed = true
    const fresh = await loadRelayServers()
    const relay = fresh.length ? fresh : this.servers.filter(isSiteRelay)
    const direct = this.servers.filter((s) => !isSiteRelay(s))
    // Certificates can't change. Browsers differ on how to say "the same
    // ones": given back as they are (Chrome, which refuses a configuration
    // without the certificate the connection was made with), or left out.
    const config = this.pc.getConfiguration()
    const { certificates: _kept, ...without } = config
    for (const next of [config, without]) {
      try {
        this.pc.setConfiguration({ ...next, iceServers: [...direct, ...relay] })
        return
      } catch {
        // Try the other way; a browser that can't add servers later carries on without the relay.
      }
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
    window.clearTimeout(this.failedTimer)
    this.clearRecovery()
    this.onFailed()
  }
}

/** How a connection's data travels: within the local network, across the internet, or through the relay. */
export type Route = 'local' | 'internet' | 'relay'

/** The hosts of this device's own relay (relay.ts), to tell its relay addresses. */
function ownRelayHosts(): string[] {
  return (ownRelay()?.urls ?? []).map(hostOf)
}

/** The host of a turn: or turns: address, lower case, without brackets. */
function hostOf(url: string): string {
  const rest = url.replace(/^(turns?|stuns?):/i, '').split('?')[0]
  return (rest.startsWith('[') ? rest.slice(1, rest.indexOf(']')) : rest.split(':')[0]).toLowerCase()
}

/**
 * Whether an end of an address pair is a relay address on this device's own
 * relay: given by it (the url a browser reports for a candidate it gathered),
 * or at its address (one the other device gathered, from the same relay: a
 * setup link gives both devices the same one).
 */
export function isOwnRelayEnd(end: PairEnd, ownHosts: string[] = ownRelayHosts()): boolean {
  if (end.candidateType !== 'relay' || ownHosts.length === 0) return false
  const address = (end.address ?? end.ip ?? '').toLowerCase()
  return ownHosts.includes(address) || (!!end.url && ownHosts.includes(hostOf(end.url)))
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd]|fe80:)/i

// Addresses that can only be a device's own, never a router's public face:
// private ones, the mobile carriers' shared range (100.64.0.0/10) and the one
// a phone gives itself to reach IPv4 over an IPv6-only network (192.0.0.0/29).
const NOT_PUBLIC = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|192\.0\.0\.[0-7]$|f[cd]|fe80:)/i

/**
 * The route of a connection's selected address pair, or null if there isn't
 * one yet. "near" says the two devices are known to share a network, which
 * settles the one case the addresses can't (see routeOfPair).
 */
export async function routeOf(pc: RTCPeerConnection, near = false): Promise<Route | null> {
  try {
    const pair = selectedPair(await pc.getStats())
    return pair ? routeOfPair(pair.local, pair.remote, near) : null
  } catch {
    return null
  }
}

/** One end of an address pair, as the browser's statistics describe it. */
export interface PairEnd {
  candidateType?: string
  address?: string
  ip?: string
  port?: number
  networkType?: string
  /** For a candidate this device gathered: the STUN or TURN server it came from. */
  url?: string
}

/** The address pair a connection is using, from its statistics. */
export function selectedPair(stats: RTCStatsReport): { id: string; local: PairEnd; remote: PairEnd } | null {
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
  return {
    id: pair.id as string,
    local: (byId.get(pair.localCandidateId as string) ?? {}) as PairEnd,
    remote: (byId.get(pair.remoteCandidateId as string) ?? {}) as PairEnd,
  }
}

/**
 * How data travels between two addresses. A relayed end means the relay
 * (unless it's this device's own, on the network two devices share), a
 * public address the browser learned from a STUN server means the internet.
 * Otherwise both ends are the devices' own addresses (or one the checks
 * came from: a router's public address when they go out and back in).
 *
 * Between devices known to share a network, a pair of their own addresses is
 * local, whatever the addresses look like: on a phone's hotspot the phone's
 * end is often its mobile address (100.64.x.x, or a mobile IPv6 address), and
 * what a device on the hotspot sends to it never leaves the phone. Once the
 * camera is allowed, Chrome shows that address instead of a .local name.
 *
 * Otherwise it's local when they're private or on the same network (as two
 * public IPv6 addresses of one Wi-Fi are). Browsers often hide one or both
 * (Safari leaves them out, others give a .local name): hidden ends count as
 * local, except that one hidden end with a public address at the other could
 * be either, and then it's local only between devices known to share a network.
 */
export function routeOfPair(local: PairEnd, remote: PairEnd, near = false, ownHosts: string[] = ownRelayHosts()): Route {
  const ends = [local, remote]
  const own = (c: PairEnd) => {
    const address = c.address ?? c.ip
    return c.candidateType !== 'prflx' || !address || address.endsWith('.local') || NOT_PUBLIC.test(address)
  }
  if (ends.some((c) => c.candidateType === 'relay')) {
    // This device's own relay on the devices' network (relay.ts; a private
    // address, as one set up on a LAN has): the data stays there.
    const inside = (c: PairEnd) => {
      const address = c.address ?? c.ip ?? ''
      return c.candidateType !== 'relay' || (NOT_PUBLIC.test(address) && ownHosts.includes(address.toLowerCase()))
    }
    return near && ends.every(inside) && ends.every((c) => c.candidateType !== 'srflx' && own(c)) ? 'local' : 'relay'
  }
  if (ends.some((c) => c.candidateType === 'srflx')) return 'internet'
  if (near && ends.every(own)) return 'local'
  const shown = ends.map((c) => c.address ?? c.ip).filter((x): x is string => !!x && !x.endsWith('.local'))
  if (shown.every((x) => PRIVATE.test(x))) return 'local'
  if (shown.length < 2) return near ? 'local' : 'internet'
  return sameNetwork(shown[0], shown[1]) ? 'local' : 'internet'
}

export interface PairsUnderWay {
  /** Some address pair is still being tried. */
  trying: boolean
  /** Checks are getting through on one. */
  forming: boolean
  /** One still being tried goes through a relay. */
  relayTrying: boolean
}

/**
 * What a connection's checks are doing, from its statistics. Before the
 * site's relays come in, a relay address can only be a device's own
 * (relay.ts): this one's, or the other's.
 */
export function pairsUnderWay(stats: Iterable<Record<string, unknown>>): PairsUnderWay {
  const all = [...stats]
  const kinds = new Map<unknown, unknown>()
  for (const s of all) {
    if (s.type === 'local-candidate' || s.type === 'remote-candidate') kinds.set(s.id, s.candidateType)
  }
  const under = { trying: false, forming: false, relayTrying: false }
  for (const s of all) {
    if (s.type !== 'candidate-pair' || s.state === 'failed') continue
    under.trying = true
    if (Number(s.requestsReceived ?? 0) > 0 || Number(s.responsesReceived ?? 0) > 0) under.forming = true
    if (kinds.get(s.localCandidateId) === 'relay' || kinds.get(s.remoteCandidateId) === 'relay') under.relayTrying = true
  }
  return under
}

/**
 * Whether to wait longer before bringing in the site's relays, `waited` ms
 * after the answer. A device's own relay comes before them ("alongside
 * ours"): while a pair through it is still being tried, it gets the time any
 * relay gets (RELAY_MS). A direct path still forming gets up to
 * DIRECT_MAX_MS; between devices on one network (patient), any pair still
 * being tried does.
 */
export function keepWaiting(waited: number, patient: boolean, pairs: PairsUnderWay): boolean {
  if (pairs.relayTrying && waited < RELAY_MS - 100) return true
  return waited < DIRECT_MAX_MS - 100 && (pairs.forming || (patient && pairs.trying))
}

/** Whether two addresses share a network: the first 24 bits of IPv4, the first 64 of IPv6. */
function sameNetwork(a: string, b: string): boolean {
  if (a.includes(':') !== b.includes(':')) return false
  if (!a.includes(':')) return a.split('.').slice(0, 3).join('.') === b.split('.').slice(0, 3).join('.')
  const prefix = (x: string) => {
    const [head, tail = ''] = x.toLowerCase().split('%')[0].split('::')
    const groups = head.split(':').filter(Boolean)
    if (x.includes('::')) {
      const rest = tail.split(':').filter(Boolean)
      while (groups.length + rest.length < 8) groups.push('0')
      groups.push(...rest)
    }
    return groups
      .slice(0, 4)
      .map((g) => parseInt(g, 16))
      .join(':')
  }
  return prefix(a) === prefix(b)
}

const SHOWN_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|192\.0\.0\.)/

/** A local address as it is; a public one with its middle hidden, since screenshots of reports get shared. */
export function maskAddress(address: string): string {
  if (address.endsWith('.local')) return 'a name (mDNS)'
  if (address.includes(':')) {
    const parts = address.split(':')
    return /^f[cd]|^fe80/i.test(address) ? `IPv6 ${address}` : `IPv6 ${parts[0]}:…:${parts[parts.length - 1]}`
  }
  if (SHOWN_V4.test(address)) return address
  const parts = address.split('.')
  return parts.length === 4 ? `${parts[0]}.x.x.${parts[3]}` : address
}

/** One end of an address pair. Safari leaves the address out of its stats; then the kind and port say what it was. */
function describeEnd(c?: PairEnd): string {
  const address = c?.address ?? c?.ip
  const type = String(c?.candidateType ?? '?')
  const kind = type === 'prflx' ? ' (seen)' : type === 'srflx' ? ' (public)' : type === 'relay' ? ' (relay)' : ''
  const net = c?.networkType && c.networkType !== 'unknown' ? ` (${c.networkType})` : ''
  if (!address) return `${type}${c?.port ? ` port ${c.port}` : ''}${net}`
  return `${maskAddress(address)}${kind}${net}`
}

/**
 * What a connection's statistics say, for a report: each address pair tried,
 * e.g. "192.168.1.20 → 192.168.1.31: failed, 9 sent, 0 answered, 0 came in",
 * the pair in use first, and the route that pair makes.
 */
export function pairLines(stats: RTCStatsReport, near = false): { lines: string[]; route: Route | null } {
  const byId = new Map<string, Record<string, unknown>>()
  stats.forEach((s: Record<string, unknown>) => byId.set(s.id as string, s))
  const chosen = selectedPair(stats)
  const lines: string[] = []
  byId.forEach((s) => {
    if (s.type !== 'candidate-pair') return
    const sent = Number(s.requestsSent ?? 0)
    const came = Number(s.requestsReceived ?? 0)
    if (!sent && !came) return
    const local = byId.get(s.localCandidateId as string) as PairEnd | undefined
    const remote = byId.get(s.remoteCandidateId as string) as PairEnd | undefined
    const [a, b] = [local, remote].map((c) => c?.address ?? c?.ip)
    const together = a && b && !a.endsWith('.local') && !b.endsWith('.local') && sameNetwork(a, b) ? ' (same network)' : ''
    const line = `${describeEnd(local)} → ${describeEnd(remote)}${together}: ${s.state ?? '?'}, ${sent} sent, ${Number(s.responsesReceived ?? 0)} answered, ${came} came in`
    if (s.id === chosen?.id) lines.unshift(`${line} (in use)`)
    else lines.push(line)
  })
  return {
    lines,
    route: chosen ? routeOfPair(chosen.local, chosen.remote, near) : null,
  }
}

/**
 * Browsers show WebRTC a device's real local addresses only while the page
 * may use the camera; otherwise they hide them behind .local names, which
 * another iPhone often can't look up (two iPhones on one's hotspot then only
 * find a way out over the mobile network and back). Turns the camera on and
 * returns what turns it off again; null if it isn't there or isn't allowed.
 */
export async function revealAddresses(): Promise<(() => void) | null> {
  try {
    const stream = await navigator.mediaDevices?.getUserMedia({ video: true, audio: false })
    return stream ? () => stream.getTracks().forEach((t) => t.stop()) : null
  } catch {
    return null
  }
}

/**
 * Asks for the camera and turns it off again at once. Chrome keeps the
 * permission, and from then on this device's new connections show its local
 * addresses (see allowWouldHelp). False if it isn't allowed.
 */
export async function allowLocalAddresses(): Promise<boolean> {
  const stop = await revealAddresses()
  stop?.()
  return stop !== null
}

/**
 * Whether revealAddresses helps a connection that already exists: WebKit
 * (Safari, and every browser on iPhone and iPad) stops hiding addresses on a
 * page's existing connections once it may use the camera. Chrome decides when
 * a connection is made, so there an ICE restart still gathers .local names.
 */
export function revealWorksHere(): boolean {
  const ua = navigator.userAgent
  const iOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  return iOS || (/AppleWebKit/.test(ua) && /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|OPR\//.test(ua))
}

/**
 * Whether allowing the camera would show this device's local addresses on
 * its next connections. Chrome, and the browsers built on it, decide that
 * when a connection is made, from whether the page may use the camera (or
 * microphone), and keep the permission: one "Allow" helps every later
 * connection, though not the one already made. So: in those browsers, with a
 * camera, and while the camera is neither allowed (then they show already)
 * nor refused (then the browser won't ask).
 */
export async function allowWouldHelp(): Promise<boolean> {
  if (revealWorksHere() || !/Chrome\/|Chromium\//.test(navigator.userAgent)) return false
  try {
    if (!navigator.mediaDevices?.getUserMedia) return false
    const devices = await navigator.mediaDevices.enumerateDevices()
    if (!devices.some((d) => d.kind === 'videoinput')) return false
    const [camera, microphone] = await Promise.all(
      (['camera', 'microphone'] as PermissionName[]).map((name) => navigator.permissions.query({ name })),
    )
    return camera.state === 'prompt' && microphone.state !== 'granted'
  } catch {
    return false
  }
}

// A host candidate with a real address (not a .local name), in a candidate
// string or an SDP line.
const SHOWN_HOST = /^(a=)?candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ host/i

/**
 * A candidate line without this device's own address: null for a host
 * candidate that shows it, and a server-reflexive one with the local address
 * it came from blanked, as browsers do when they hide addresses.
 */
function scrubbed(line: string): string | null {
  const host = SHOWN_HOST.exec(line)
  if (host && !host[2].endsWith('.local')) return null
  const srflx = /^(a=)?candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ srflx/i.exec(line)
  if (!srflx) return line
  return line.replace(/ raddr \S+ rport \d+/, srflx[2].includes(':') ? ' raddr :: rport 0' : ' raddr 0.0.0.0 rport 0')
}

/**
 * The signal without this device's own addresses, for a device that isn't on
 * the same network: it couldn't use them, and it has no business knowing
 * them. A browser shows them only once the page may use the camera (see
 * allowWouldHelp); otherwise they're .local names, which stay. Null when
 * nothing is left to send.
 */
export function withoutOwnAddresses<T extends object>(data: T): T | null {
  if ('candidate' in data) {
    const candidate = data.candidate as RTCIceCandidateInit | null
    if (!candidate?.candidate) return data
    const line = scrubbed(candidate.candidate)
    return line === null ? null : { ...data, candidate: { ...candidate, candidate: line } }
  }
  if ('sdp' in data) {
    const sdp = data.sdp as RTCSessionDescriptionInit
    if (!sdp?.sdp) return data
    const kept = sdp.sdp
      .split('\r\n')
      .map((line) => (line.startsWith('a=candidate:') ? scrubbed(line) : line))
      .filter((line): line is string => line !== null)
      .join('\r\n')
    return { ...data, sdp: { type: sdp.type, sdp: kept } }
  }
  return data
}

/** Whether a session description hides this device's local addresses behind .local names, showing none of them. */
export function hidesAddresses(sdp: string | undefined): boolean {
  const hosts = [...(sdp ?? '').matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) \d+ typ host/gim)].map((m) => m[1])
  return hosts.length > 0 && hosts.every((address) => address.endsWith('.local'))
}

/** The DTLS certificate fingerprint from an SDP, e.g. "sha-256 AB:CD:…". */
export function fingerprintOf(sdp: string | undefined): string {
  const match = sdp?.match(/^a=fingerprint:(\S+) (\S+)/im)
  if (!match) throw new Error('no DTLS fingerprint in SDP')
  return `${match[1].toLowerCase()} ${match[2].toUpperCase()}`
}

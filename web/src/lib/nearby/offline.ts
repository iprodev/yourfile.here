import { type PairEnd, type Route, routeOfPair, selectedPair } from '../rtc'
import type { DeviceKind } from './identity'
import type { NearbySignal } from './session'

/**
 * Connect offline: two devices on the same Wi-Fi or hotspot connect without
 * the server by showing each other a QR code.
 *
 * The inviting device shows an offer (its ICE credentials, DTLS certificate
 * fingerprint and local addresses); the other scans it and shows its answer;
 * the inviter scans that. The result is a direct WebRTC connection with a
 * small control channel, which then does the server's job for this pair:
 * names, and the setup messages for each transfer. Transfers run exactly as
 * with the server (same verification code, same encryption).
 *
 * Only what a connection needs goes into a code, so it stays small enough to
 * scan easily (about 200 characters); the full session description is
 * rebuilt from it on the other side.
 */

const PREFIX = 'YF1'
const GATHER_MS = 3_000
const MAX_CANDIDATES = 5
// Until the other side's hello arrives, ours is repeated this often: a message
// sent the moment a channel opens can be lost.
const GREET_MS = 700
const GREET_TRIES = 30
const KINDS: DeviceKind[] = ['desktop', 'mobile', 'tablet']
// How often an open link looks at which addresses it's using: the browser can
// move to a better pair after connecting.
const ROUTE_MS = 4_000

export type OfflineCodeProblem = 'not-ours' | 'is-invite' | 'is-answer'

export class OfflineCodeError extends Error {
  constructor(readonly problem: OfflineCodeProblem) {
    super(problem)
  }
}

export interface OfflineHello {
  name: string
  device: DeviceKind
}

type Control =
  // "channels": this version can take transfers on channels of this
  // connection (older ones make a new connection for each).
  | { t: 'hello'; name: string; device: DeviceKind; ask?: boolean; channels?: boolean }
  | { t: 'signal'; data: NearbySignal }
  | { t: 'bye' }

/**
 * Where the two devices look for each other: their local addresses, plus,
 * when the device thinks it's online, Cloudflare's STUN server for its public
 * address, which can help when the network keeps devices apart. Transfers
 * between devices connected offline use the same.
 */
export function offlineIceServers(): RTCIceServer[] {
  return typeof navigator !== 'undefined' && navigator.onLine ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : []
}

/** What happened, for the "technical details" of a failed attempt. */
export interface OfflineDiagnostics {
  sent: string[]
  received: string[]
  states: string[]
  /** Each address pair tried: from where to where, and how the checks went. */
  pairs: string[]
  /** The pair in use once connected. */
  using?: string
}

interface Handlers {
  open(): void
  hello(hello: OfflineHello): void
  signal(data: NearbySignal): void
  /** How the link's data travels, once known and whenever it changes. */
  route(route: Route): void
  closed(): void
}

export class OfflineLink {
  readonly id = `offline-${hex(crypto.getRandomValues(new Uint8Array(6)))}`
  readonly pc = new RTCPeerConnection({ iceServers: offlineIceServers() })
  private control: RTCDataChannel | null = null
  private listeners: Partial<Handlers>[] = []
  private ended = false
  private opened = false
  private me: OfflineHello | null = null
  private heard = false
  private greeter = 0
  private readonly diagnostics: OfflineDiagnostics = { sent: [], received: [], states: [], pairs: [] }
  private watching = 0
  private routeNow: Route | null = null
  // Channel numbers for transfers on this connection: even on the inviting
  // side, odd on the other, so the two never pick the same one.
  private channel: number
  private theyTakeChannels = false

  private constructor(role: 'invite' | 'join') {
    this.channel = role === 'invite' ? 62 : 63
    const note = (state: string) => {
      const states = this.diagnostics.states
      if (states[states.length - 1] !== state) states.push(state)
    }
    this.pc.oniceconnectionstatechange = () => {
      note(`ice ${this.pc.iceConnectionState}`)
      // While the two try each other's addresses, keep a picture of how it goes.
      if (this.pc.iceConnectionState === 'checking' && !this.watching) {
        this.watching = window.setInterval(() => void this.snapshot(), 1500)
      }
    }
    this.pc.onconnectionstatechange = () => {
      note(this.pc.connectionState)
      if (this.pc.connectionState === 'connected') {
        // From here on, less often: which pair is in use, and so the route.
        window.clearInterval(this.watching)
        this.watching = window.setInterval(() => void this.snapshot(), ROUTE_MS)
        void this.snapshot()
      }
      if (this.pc.connectionState === 'failed') void this.snapshot().finally(() => this.end())
      else if (this.pc.connectionState === 'closed') this.end()
    }
    if (role === 'invite') this.attach(this.pc.createDataChannel('yourfile-offline', { ordered: true }))
    else this.pc.ondatachannel = (e) => this.attach(e.channel)
  }

  /** The device that goes first: makes the code to show. */
  static async invite(): Promise<{ link: OfflineLink; code: string }> {
    const link = new OfflineLink('invite')
    try {
      await link.pc.setLocalDescription(await link.pc.createOffer())
      await gathered(link.pc)
      const code = pack('o', link.pc.localDescription?.sdp ?? '')
      link.diagnostics.sent = describe(code, link.pc.localDescription?.sdp)
      return { link, code }
    } catch (err) {
      link.close()
      throw err
    }
  }

  /** The device that scanned an invitation: makes the code to show back. */
  static async join(invitation: string): Promise<{ link: OfflineLink; code: string }> {
    const sdp = unpack(invitation, 'o')
    const link = new OfflineLink('join')
    try {
      link.diagnostics.received = describe(invitation)
      await link.pc.setRemoteDescription({ type: 'offer', sdp })
      await link.pc.setLocalDescription(await link.pc.createAnswer())
      await gathered(link.pc)
      const code = pack('a', link.pc.localDescription?.sdp ?? '')
      link.diagnostics.sent = describe(code, link.pc.localDescription?.sdp)
      return { link, code }
    } catch (err) {
      link.close()
      throw err
    }
  }

  /** The inviter, after scanning the answer. */
  async accept(answer: string): Promise<void> {
    const sdp = unpack(answer, 'a')
    this.diagnostics.received = describe(answer)
    await this.pc.setRemoteDescription({ type: 'answer', sdp })
  }

  /** The addresses each code carried and the states the connection went through. */
  report(): OfflineDiagnostics {
    const d = this.diagnostics
    return { sent: [...d.sent], received: [...d.received], states: [...d.states], pairs: [...d.pairs], using: d.using }
  }

  /** How the link's data travels (local, or out over the internet and back), once it's connected. */
  get route(): Route | null {
    return this.routeNow
  }

  /**
   * Each address pair the browser tried, e.g. "192.168.1.20 → 192.168.1.31:
   * failed, 9 sent, 0 answered, 0 came in", and, once connected, the pair in
   * use and the route that makes.
   */
  private async snapshot(): Promise<void> {
    if (this.ended) return
    try {
      const stats = await this.pc.getStats()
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
        const line = `${where(local)} → ${where(remote)}: ${s.state ?? '?'}, ${sent} sent, ${Number(s.responsesReceived ?? 0)} answered, ${came} came in`
        // The pair in use goes first.
        if (s.id === chosen?.id) lines.unshift(`${line} (in use)`)
        else lines.push(line)
      })
      if (lines.length) this.diagnostics.pairs = lines.slice(0, 8)
      if (chosen && this.pc.connectionState === 'connected') {
        this.diagnostics.using = `${where(chosen.local)} → ${where(chosen.remote)}`
        // Two devices that scanned each other's code share a network.
        const route = routeOfPair(chosen.local, chosen.remote, true)
        if (route !== this.routeNow) {
          this.routeNow = route
          this.emit('route', route)
        }
      }
    } catch {
      // Stats aren't essential.
    }
  }

  /** Adds listeners; returns a function that removes them. */
  on(handlers: Partial<Handlers>): () => void {
    this.listeners.push(handlers)
    if (this.routeNow && !this.ended) handlers.route?.(this.routeNow)
    if (this.opened && !this.ended) handlers.open?.()
    else if (this.ended) handlers.closed?.()
    return () => {
      this.listeners = this.listeners.filter((h) => h !== handlers)
    }
  }

  /** Whether the other side takes transfers on channels of this connection. */
  get takesChannels(): boolean {
    return this.theyTakeChannels
  }

  /** A channel number for the next transfer on this connection. */
  nextChannel(): number {
    this.channel += 2
    // Browsers allow about a thousand; numbers of finished transfers come free again.
    if (this.channel > 1000) this.channel -= 936
    return this.channel
  }

  get isOpen(): boolean {
    return this.control?.readyState === 'open'
  }

  /**
   * Who this device is, for the other side: sent once the link opens (and
   * repeated until the other side's hello arrives), and again whenever it
   * changes.
   */
  introduce(hello: OfflineHello): void {
    this.me = hello
    if (this.opened) this.greet(!this.heard)
  }

  sendSignal(data: NearbySignal): void {
    this.send({ t: 'signal', data })
  }

  close(): void {
    this.send({ t: 'bye' })
    this.end()
  }

  private send(message: Control): void {
    if (this.control?.readyState === 'open') this.control.send(JSON.stringify(message))
  }

  private greet(ask: boolean): void {
    if (this.me) this.send({ t: 'hello', name: this.me.name, device: this.me.device, ask, channels: true })
  }

  private onOpen(): void {
    if (this.opened || this.ended) return
    this.opened = true
    this.diagnostics.states.push('channel open')
    this.emit('open')
    // Both sides say hello and ask for one back, again and again until it comes.
    let tries = 0
    const tick = () => {
      if (this.heard || this.ended || tries++ >= GREET_TRIES) return
      this.greet(true)
      this.greeter = window.setTimeout(tick, GREET_MS)
    }
    tick()
  }

  private attach(dc: RTCDataChannel): void {
    this.control = dc
    dc.onopen = () => this.onOpen()
    // A channel the other side opened can arrive already open, without an
    // open event in some browsers.
    if (dc.readyState === 'open') queueMicrotask(() => this.onOpen())
    dc.onclose = () => this.end()
    dc.onmessage = (e) => {
      let message: Control
      try {
        message = JSON.parse(typeof e.data === 'string' ? e.data : '')
      } catch {
        return
      }
      if (message.t === 'hello' && typeof message.name === 'string') {
        const name = message.name.trim().slice(0, 40) || 'A nearby device'
        const device = KINDS.includes(message.device) ? message.device : 'desktop'
        if (!this.heard) this.diagnostics.states.push('hello received')
        this.heard = true
        this.theyTakeChannels = message.channels === true
        window.clearTimeout(this.greeter)
        if (message.ask) this.greet(false)
        this.emit('hello', { name, device })
      } else if (message.t === 'signal' && message.data && typeof message.data.sid === 'string') {
        this.emit('signal', message.data)
      } else if (message.t === 'bye') {
        this.end()
      }
    }
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    window.clearTimeout(this.greeter)
    window.clearInterval(this.watching)
    this.control?.close()
    this.pc.close()
    this.emit('closed')
  }

  private emit<K extends keyof Handlers>(name: K, ...args: Parameters<Handlers[K]>): void {
    for (const h of [...this.listeners]) (h[name] as ((...a: Parameters<Handlers[K]>) => void) | undefined)?.(...args)
  }
}

/** What a scanned code is, if it is one of ours. */
export function codeKind(code: string): 'invite' | 'answer' | null {
  const [prefix, kind] = code.trim().split('|')
  if (prefix !== PREFIX) return null
  return kind === 'o' ? 'invite' : kind === 'a' ? 'answer' : null
}

// Code <-> session description ------------------------------------------------

const SETUP = { actpass: 'p', active: 'a', passive: 's' } as const
const SETUP_BACK: Record<string, string> = { p: 'actpass', a: 'active', s: 'passive' }

function pack(kind: 'o' | 'a', sdp: string): string {
  const ufrag = line(sdp, /^a=ice-ufrag:(\S+)/m)
  const pwd = line(sdp, /^a=ice-pwd:(\S+)/m)
  const fingerprint = line(sdp, /^a=fingerprint:sha-256 (\S+)/im)
  const setup = SETUP[line(sdp, /^a=setup:(\w+)/m) as keyof typeof SETUP]
  const mid = line(sdp, /^a=mid:(\S+)/m)
  const candidates = pickCandidates(sdp)
  if (!setup || candidates.length === 0) throw new Error('nothing to connect to')
  const fp = new Uint8Array(fingerprint.split(':').map((h) => parseInt(h, 16)))
  return [PREFIX, kind, ufrag, pwd, base64url(fp), setup, mid, candidates.join(',')].join('|')
}

/**
 * The addresses worth putting in a code, best first: Wi-Fi and wired before
 * mobile data (the browser's network-cost), local before public, and IPv4
 * before IPv6, which home networks route less reliably. A phone can list
 * mobile-data and IPv6 addresses first, and a code only has room for a few.
 */
function pickCandidates(sdp: string): string[] {
  const found: { entry: string; cost: number; rank: number; order: number }[] = []
  for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)(.*)$/gim)) {
    const [, address, port, type, rest] = m
    const entry = `${address} ${port}`
    if (found.some((f) => f.entry === entry) || /^fe80:/i.test(address)) continue
    const cost = Number(/network-cost (\d+)/.exec(rest)?.[1] ?? 50)
    const ipv6 = address.includes(':')
    const rank = (type.toLowerCase() === 'srflx' ? 4 : 0) + (ipv6 ? 2 : 0) + (address.endsWith('.local') ? 1 : 0)
    found.push({ entry, cost, rank, order: found.length })
  }
  found.sort((a, b) => a.cost - b.cost || a.rank - b.rank || a.order - b.order)
  return found.slice(0, MAX_CANDIDATES).map((f) => f.entry)
}

/**
 * The addresses in a code, local ones in full and public ones partly hidden.
 * For this device's own code the session description says more about each:
 * whether it's the public address a STUN server reported, and whether it's on
 * mobile data.
 */
function describe(code: string, sdp?: string): string[] {
  const notes = new Map<string, string>()
  for (const m of (sdp ?? '').matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ (host|srflx)(.*)$/gim)) {
    const [, address, port, type, rest] = m
    const cost = Number(/network-cost (\d+)/.exec(rest)?.[1] ?? 0)
    // Browsers give mobile data a cost of 250 (5G) to 980 (2G); Wi-Fi and cables are 0 to 50.
    notes.set(`${address} ${port}`, `${type.toLowerCase() === 'srflx' ? ' (public)' : ''}${cost >= 200 ? ' (mobile data)' : ''}`)
  }
  return (code.trim().split('|')[7] ?? '')
    .split(',')
    .filter(Boolean)
    .map((candidate) => `${mask(candidate.split(' ')[0])}${notes.get(candidate) ?? ''}`)
}

/** One end of an address pair. Safari leaves the address out of its stats; then the kind and port say what it was. */
function where(c?: PairEnd): string {
  const address = c?.address ?? c?.ip
  const type = String(c?.candidateType ?? '?')
  const kind = type === 'prflx' ? ' (seen)' : type === 'srflx' ? ' (public)' : ''
  const net = c?.networkType && c.networkType !== 'unknown' ? ` (${c.networkType})` : ''
  if (!address) return `${type}${c?.port ? ` port ${c.port}` : ''}${net}`
  return `${mask(address)}${kind}${net}`
}

const LOCAL_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/

/** A local address as it is; a public one with its middle hidden, since screenshots of this get shared. */
function mask(address: string): string {
  if (address.endsWith('.local')) return 'a name (mDNS)'
  if (address.includes(':')) {
    const parts = address.split(':')
    return /^f[cd]|^fe80/i.test(address) ? `IPv6 ${address}` : `IPv6 ${parts[0]}:…:${parts[parts.length - 1]}`
  }
  if (LOCAL_V4.test(address)) return address
  const parts = address.split('.')
  return parts.length === 4 ? `${parts[0]}.x.x.${parts[3]}` : address
}

/** Rebuilds a session description from a code. Everything is checked: a code is something anyone can show. */
function unpack(code: string, expect: 'o' | 'a'): string {
  const parts = code.trim().split('|')
  if (parts.length !== 8 || parts[0] !== PREFIX) throw new OfflineCodeError('not-ours')
  const [, kind, ufrag, pwd, fp64, setupChar, mid, candidateList] = parts
  if (kind !== expect) {
    if (kind === 'o') throw new OfflineCodeError('is-invite')
    if (kind === 'a') throw new OfflineCodeError('is-answer')
    throw new OfflineCodeError('not-ours')
  }
  const fp = fromBase64url(fp64)
  const setup = SETUP_BACK[setupChar]
  const ice = /^[A-Za-z0-9+/]{4,256}$/
  const candidates = candidateList.split(',').map((c) => c.split(' '))
  const valid =
    ice.test(ufrag) &&
    ice.test(pwd) &&
    fp?.length === 32 &&
    setup !== undefined &&
    /^[A-Za-z0-9_-]{1,16}$/.test(mid) &&
    candidates.length > 0 &&
    candidates.length <= MAX_CANDIDATES &&
    candidates.every(
      ([address, port, extra]) =>
        extra === undefined && /^[A-Za-z0-9.:-]{2,64}$/.test(address ?? '') && /^\d{1,5}$/.test(port ?? '') && +port > 0 && +port < 65536,
    )
  if (!valid || !fp) throw new OfflineCodeError('not-ours')

  const fingerprint = Array.from(fp, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
  return [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mid}`,
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fingerprint}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    ...candidates.map(([address, port], i) => `a=candidate:${i + 1} 1 udp ${2122260223 - i} ${address} ${port} typ host generation 0`),
    'a=end-of-candidates',
    '',
  ].join('\r\n')
}

function line(sdp: string, re: RegExp): string {
  const m = sdp.match(re)
  if (!m) throw new Error(`missing ${re.source}`)
  return m[1]
}

/** Resolves once every local address is in the description (or after a few seconds). */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, GATHER_MS)
    function done() {
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', check)
      resolve()
    }
    function check() {
      if (pc.iceGatheringState === 'complete') done()
    }
    pc.addEventListener('icegatheringstatechange', check)
  })
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null
  try {
    const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '=')
    return Uint8Array.from(raw, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

import { isRelayServer, laneRelays, siteRelays, withOwnRelay } from './relay'
import type { LaneSignal } from './transfer/lanes'

export type SignalData =
  // "retry": an ICE restart to try again for a direct path, not to bring in the relay.
  // "v" and "caps": the protocol version and the capabilities of the client
  // that made the description (docs/PROTOCOL.md, "Versions").
  | { sdp: RTCSessionDescriptionInit; retry?: boolean; v?: number; caps?: string[] }
  | { candidate: RTCIceCandidateInit | null }

export type ServerMessage =
  | { type: 'room'; code: string; token?: string; peers?: string[] }
  // token: what the receiver takes its place back with if its connection drops.
  | { type: 'joined'; peer: string; token?: string }
  | { type: 'peer-joined'; peer: string }
  | { type: 'peer-left'; peer: string }
  | { type: 'signal'; from?: string; data: SignalData | LaneSignal }
  | { type: 'sender-left' }
  | { type: 'sender-away' }
  | { type: 'sender-back' }
  | { type: 'gone' }
  | { type: 'wait' }
  | { type: 'full' }
  | { type: 'limited' }
  | { type: 'error'; reason?: string }

interface Handlers {
  onMessage(message: ServerMessage): void
  /** `unexpected` is false when we closed the socket ourselves. */
  onClose(unexpected: boolean): void
}

// The app pings the server this often, and counts the socket as dead after
// this long without hearing anything (a phone that changed networks can keep
// a dead socket "open" for minutes). After a network change, or when the page
// comes back into view, it checks sooner.
export const HEARTBEAT_MS = 20_000
export const SILENCE_MS = 45_000
const CHECK_MS = 8_000

/**
 * Keeps a socket honest: pings it, and drops it when it's been silent too
 * long, or doesn't answer soon after the network changed or the page came
 * back into view. `drop` is told the socket is dead.
 */
export function watchSocket(ws: WebSocket, drop: () => void): { heard(): void; stop(): void } {
  let heard = Date.now()
  let check = 0
  const ping = () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }))
  }
  const beat = window.setInterval(() => {
    if (Date.now() - heard > SILENCE_MS) drop()
    else ping()
  }, HEARTBEAT_MS)
  const soon = () => {
    if (ws.readyState !== WebSocket.OPEN) return
    const asked = Date.now()
    ping()
    window.clearTimeout(check)
    check = window.setTimeout(() => {
      if (heard < asked) drop()
    }, CHECK_MS)
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible') soon()
  }
  const connection = (navigator as { connection?: EventTarget }).connection
  window.addEventListener('online', soon)
  document.addEventListener('visibilitychange', onVisible)
  connection?.addEventListener?.('change', soon)
  return {
    heard: () => {
      heard = Date.now()
    },
    stop: () => {
      window.clearInterval(beat)
      window.clearTimeout(check)
      window.removeEventListener('online', soon)
      document.removeEventListener('visibilitychange', onVisible)
      connection?.removeEventListener?.('change', soon)
    },
  }
}

/** Thin wrapper around one signaling WebSocket. */
export class Signaling {
  private readonly ws: WebSocket
  private closedByUs = false
  private ended = false
  private readonly watch: { heard(): void; stop(): void }
  // This link's session, as the relay's credentials are asked for with.
  private session: (() => void) | null = null

  constructor(
    private readonly params: Record<string, string>,
    private readonly handlers: Handlers,
  ) {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    this.ws = new WebSocket(`${scheme}//${location.host}/ws?${new URLSearchParams(params)}`)
    this.watch = watchSocket(this.ws, () => this.drop())
    this.ws.onmessage = (event) => {
      this.watch.heard()
      let message: ServerMessage | { type: 'pong' }
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.type === 'room' && message.token) this.named(`sender ${message.code} ${message.token}`)
      if (message.type === 'joined' && message.token && this.params.code) {
        this.named(`receiver ${this.params.code} ${message.peer} ${message.token}`)
      }
      if (message.type !== 'pong') handlers.onMessage(message)
    }
    this.ws.onclose = () => this.end(!this.closedByUs)
  }

  private named(session: string): void {
    this.session?.()
    this.session = openSession(session)
  }

  send(message: object): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  /** Closes the socket. With `stop`, tells the server first that this is the end (Stop sharing). */
  close(stop = false): void {
    this.closedByUs = true
    if (stop) this.send({ type: 'stop' })
    this.ws.close()
    this.end(false)
  }

  /** The socket is dead even if the browser hasn't noticed: give up on it now. */
  private drop(): void {
    this.ws.onclose = null
    this.ws.onmessage = null
    try {
      this.ws.close()
    } catch {
      // Already closing.
    }
    this.end(true)
  }

  private end(unexpected: boolean): void {
    if (this.ended) return
    this.ended = true
    this.watch.stop()
    this.session?.()
    this.session = null
    this.handlers.onClose(unexpected)
  }
}

// Only Cloudflare's STUN server, the one the privacy page names.
const FALLBACK_ICE: RTCIceServer[] = [{ urls: ['stun:stun.cloudflare.com:3478'] }]

/**
 * The sessions this page has open with the server: a link it shares or
 * receives, nearby mode. The relay's credentials go only to a device in one
 * (docs/PROTOCOL.md, "Relays"), so every request for them names them as the
 * server gave them: "nearby <id> <token>", "sender <code> <token>",
 * "receiver <code> <peer> <token>".
 */
const sessions = new Map<string, number>()

/** Names a session the server opened, until the function it gives back is called. */
export function openSession(session: string): () => void {
  sessions.set(session, (sessions.get(session) ?? 0) + 1)
  let open = true
  return () => {
    if (!open) return
    open = false
    const left = (sessions.get(session) ?? 1) - 1
    if (left > 0) sessions.set(session, left)
    else sessions.delete(session)
  }
}

/** The newest sessions first, as many as the server looks at. */
function namedSessions(): string {
  return [...sessions.keys()].slice(-4).reverse().join(', ')
}

interface SiteConfig {
  iceServers?: unknown
  laneServers?: unknown
  /** The site has a relay, though this answer may have no credentials for it. */
  relay?: boolean
}

// Whether the site has a relay, from its last answer: a connection whose
// first list came without one (asked before a session was open) then waits
// for it, rather than giving up as if there were none.
let siteRelay = false
export const siteHasRelay = () => siteRelay

function askConfig(named = namedSessions()): Promise<SiteConfig | null> {
  return fetch('/api/config', { cache: 'no-store', headers: named ? { 'X-Yourfile-Session': named } : undefined })
    .then((res) => (res.ok ? (res.json() as Promise<SiteConfig>) : null))
    .then((config) => {
      if (config) {
        const servers = Array.isArray(config.iceServers) ? (config.iceServers as RTCIceServer[]) : []
        siteRelay = config.relay === true || servers.some(isRelayServer)
      }
      return config
    })
}

// TURN credentials expire, so a sender whose tab stays open for hours fetches
// a fresh set for each new recipient instead of reusing the first one. A list
// asked for before a session was open (without the relay) is asked for again
// once there is one.
const ICE_CACHE_MS = 5 * 60_000
// A list without the relay from a site that has one (the site turned this
// network down for now, say, or the request failed) is asked for again after
// this, rather than leaving connections that need the relay without it for
// the whole five minutes.
export const ICE_RETRY_MS = 15_000
interface IceCache {
  at: number
  named: string
  keep: number
  servers: Promise<RTCIceServer[]>
}
let iceCache: IceCache | null = null

/** ICE servers come from the server so TURN can be configured without a rebuild. */
export function loadIceServers(): Promise<RTCIceServer[]> {
  const named = namedSessions()
  if (!iceCache || Date.now() - iceCache.at > iceCache.keep || (!iceCache.named && named)) {
    const entry: IceCache = { at: Date.now(), named, keep: ICE_CACHE_MS, servers: Promise.resolve(FALLBACK_ICE) }
    const briefly = () => {
      entry.keep = ICE_RETRY_MS
      return FALLBACK_ICE
    }
    entry.servers = askConfig(named)
      .then((config) => {
        if (!Array.isArray(config?.iceServers)) return briefly()
        const servers = config.iceServers as RTCIceServer[]
        if (config.relay === true && !servers.some(isRelayServer)) entry.keep = ICE_RETRY_MS
        return servers
      })
      .catch(briefly)
    iceCache = entry
  }
  // This device's own relay, as it is now (see relay.ts).
  return iceCache.servers.then((servers) => withOwnRelay(servers))
}

export { isRelayServer }

/**
 * Fresh TURN credentials for one connection that needs the relay, so they
 * can't have run out on a page left open for hours. (The relay counts
 * sessions per network, however many credentials it asks for.) Empty if
 * there are none to be had.
 */
export function loadRelayServers(): Promise<RTCIceServer[]> {
  return askConfig()
    .then((config) => (Array.isArray(config?.iceServers) ? (config.iceServers as RTCIceServer[]).filter(isRelayServer) : []))
    .catch(() => [])
    .then((servers) => siteRelays(servers))
}

/**
 * TURN servers for a transfer's extra lanes (lib/transfer/lanes.ts): a relay
 * of their own, so they never take the places the main connections need.
 * Empty if the server has none.
 */
export function loadLaneServers(): Promise<RTCIceServer[]> {
  return askConfig()
    .then((config) => (Array.isArray(config?.laneServers) ? (config.laneServers as RTCIceServer[]) : []))
    .catch(() => [])
    .then((servers) => laneRelays(servers))
}

/** Runs async work strictly in arrival order. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  push(task: () => Promise<void> | void): void {
    this.tail = this.tail.then(task).catch((err) => console.error(err))
  }
}

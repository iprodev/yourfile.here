export type SignalData =
  | { sdp: RTCSessionDescriptionInit }
  | { candidate: RTCIceCandidateInit | null }

export type ServerMessage =
  | { type: 'room'; code: string }
  | { type: 'joined'; peer: string }
  | { type: 'peer-joined'; peer: string }
  | { type: 'peer-left'; peer: string }
  | { type: 'signal'; from?: string; data: SignalData }
  | { type: 'sender-left' }
  | { type: 'gone' }
  | { type: 'full' }
  | { type: 'error'; reason?: string }

interface Handlers {
  onMessage(message: ServerMessage): void
  /** `unexpected` is false when we closed the socket ourselves. */
  onClose(unexpected: boolean): void
}

/** Thin wrapper around the signaling WebSocket. */
export class Signaling {
  private readonly ws: WebSocket
  private closedByUs = false

  constructor(params: Record<string, string>, handlers: Handlers) {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    this.ws = new WebSocket(`${scheme}//${location.host}/ws?${new URLSearchParams(params)}`)
    this.ws.onmessage = (event) => {
      let message: ServerMessage
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      handlers.onMessage(message)
    }
    this.ws.onclose = () => handlers.onClose(!this.closedByUs)
  }

  send(message: object): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  close(): void {
    this.closedByUs = true
    this.ws.close()
  }
}

// Only Cloudflare's STUN server, the one the privacy page names.
const FALLBACK_ICE: RTCIceServer[] = [{ urls: ['stun:stun.cloudflare.com:3478'] }]

// TURN credentials expire, so a sender whose tab stays open for hours fetches
// a fresh set for each new recipient instead of reusing the first one.
const ICE_CACHE_MS = 5 * 60_000
let iceCache: { at: number; servers: Promise<RTCIceServer[]> } | null = null

/** ICE servers come from the server so TURN can be configured without a rebuild. */
export function loadIceServers(): Promise<RTCIceServer[]> {
  if (!iceCache || Date.now() - iceCache.at > ICE_CACHE_MS) {
    iceCache = {
      at: Date.now(),
      servers: fetch('/api/config', { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((config) => (Array.isArray(config?.iceServers) ? config.iceServers : FALLBACK_ICE))
        .catch(() => FALLBACK_ICE),
    }
  }
  return iceCache.servers
}

export const isRelayServer = (server: RTCIceServer) =>
  (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => /^turns?:/i.test(url))

/**
 * Fresh TURN credentials for one connection that needs the relay. Each
 * connection gets its own, so the relay's per-credential limit (user-quota)
 * counts per connection, not per page. Empty if there are none to be had.
 */
export function loadRelayServers(): Promise<RTCIceServer[]> {
  return fetch('/api/config', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((config) => (Array.isArray(config?.iceServers) ? (config.iceServers as RTCIceServer[]).filter(isRelayServer) : []))
    .catch(() => [])
}

/** Runs async work strictly in arrival order. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  push(task: () => Promise<void> | void): void {
    this.tail = this.tail.then(task).catch((err) => console.error(err))
  }
}

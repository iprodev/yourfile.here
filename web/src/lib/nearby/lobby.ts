import type { DeviceKind, Platform } from './identity'

export interface NearbyPeer {
  id: string
  name: string
  device: DeviceKind
  platform?: Platform
  via: ('network' | 'paired' | 'room' | 'offline')[]
  room?: string
  /** For a device connected offline: how that connection's data travels. */
  route?: 'local' | 'internet' | 'relay'
}

export type LobbyStatus = 'connecting' | 'online' | 'offline'

export type LobbyEvent =
  | { type: 'welcome'; peer: string }
  | { type: 'peers'; peers: NearbyPeer[] }
  | { type: 'pair-code'; code: string; expiresIn: number }
  | { type: 'paired'; key: string; name: string }
  | { type: 'pair-error'; reason: string }
  | { type: 'room'; code: string }
  | { type: 'room-error'; reason: string }
  | { type: 'signal'; from: string; data: unknown }
  | { type: 'error'; reason: string }

interface Hello {
  name: string
  device: DeviceKind
  platform?: Platform
  pairKeys: string[]
}

interface Handlers {
  hello(): Hello
  onEvent(event: LobbyEvent): void
  onStatus(status: LobbyStatus): void
}

// A network that has Wi-Fi but no way out can leave a socket hanging for
// minutes; give up sooner, so the page can say it's offline.
const OPEN_TIMEOUT_MS = 8_000

/** The nearby-mode socket. Reconnects with backoff while the page is open. */
export class LobbyClient {
  private ws: WebSocket | null = null
  private retry = 0
  private timer = 0
  private closed = false
  private readonly onOnline = () => {
    // The network is back: try now instead of waiting out the backoff.
    if (this.ws?.readyState === WebSocket.OPEN || this.closed) return
    clearTimeout(this.timer)
    this.retry = 0
    this.connect()
  }

  constructor(private readonly handlers: Handlers) {
    window.addEventListener('online', this.onOnline)
    this.connect()
  }

  send(message: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    window.removeEventListener('online', this.onOnline)
    this.ws?.close()
  }

  private connect(): void {
    this.handlers.onStatus('connecting')
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const old = this.ws
    if (old) {
      old.onclose = null
      old.close()
    }
    const ws = new WebSocket(`${scheme}//${location.host}/ws/nearby`)
    this.ws = ws
    const giveUp = window.setTimeout(() => ws.close(), OPEN_TIMEOUT_MS)
    ws.onopen = () => {
      clearTimeout(giveUp)
      this.retry = 0
      ws.send(JSON.stringify({ type: 'hello', ...this.handlers.hello() }))
      this.handlers.onStatus('online')
    }
    ws.onmessage = (e) => {
      try {
        this.handlers.onEvent(JSON.parse(e.data))
      } catch {
        // Ignore anything that isn't JSON.
      }
    }
    ws.onclose = () => {
      clearTimeout(giveUp)
      if (this.ws !== ws || this.closed) return
      this.handlers.onStatus('offline')
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++)
      this.timer = window.setTimeout(() => this.connect(), delay)
    }
  }
}

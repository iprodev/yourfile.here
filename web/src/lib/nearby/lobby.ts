import type { DeviceKind } from './identity'

export interface NearbyPeer {
  id: string
  name: string
  device: DeviceKind
  via: ('network' | 'paired' | 'room')[]
  room?: string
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
  pairKeys: string[]
}

interface Handlers {
  hello(): Hello
  onEvent(event: LobbyEvent): void
  onStatus(status: LobbyStatus): void
}

/** The nearby-mode socket. Reconnects with backoff while the page is open. */
export class LobbyClient {
  private ws: WebSocket | null = null
  private retry = 0
  private timer = 0
  private closed = false

  constructor(private readonly handlers: Handlers) {
    this.connect()
  }

  send(message: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  close(): void {
    this.closed = true
    clearTimeout(this.timer)
    this.ws?.close()
  }

  private connect(): void {
    this.handlers.onStatus('connecting')
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${scheme}//${location.host}/ws/nearby`)
    this.ws = ws
    ws.onopen = () => {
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
      if (this.ws !== ws || this.closed) return
      this.handlers.onStatus('offline')
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++)
      this.timer = window.setTimeout(() => this.connect(), delay)
    }
  }
}

import { openSession, watchSocket } from '../signaling'
import { speaks } from '../transfer/protocol'
import type { DeviceKind, Platform } from './identity'

export interface NearbyPeer {
  id: string
  name: string
  device: DeviceKind
  platform?: Platform
  /** Random per page load: the same tag seen twice is the same device. */
  tag?: string
  via: ('network' | 'paired' | 'room' | 'offline')[]
  room?: string
  /** For a device connected offline: how that connection's data travels. */
  route?: 'local' | 'internet' | 'relay'
  /** What its hello said it speaks (docs/PROTOCOL.md, "Versions"), when it said. */
  v?: number
  caps?: string[]
  /** The pair keys this device and that one share, when they're paired. */
  pairs?: string[]
}

export type LobbyStatus = 'connecting' | 'online' | 'offline'

export type LobbyEvent =
  // "token": what this page keeps its id with when its socket reconnects.
  | { type: 'welcome'; peer: string; token?: string }
  | { type: 'peers'; peers: NearbyPeer[] }
  | { type: 'pair-code'; code: string; expiresIn: number }
  | { type: 'paired'; key: string; name: string }
  | { type: 'pair-error'; reason: string }
  // Matched with the device that typed (or showed) the code, to pair end to end.
  | { type: 'pair-match'; peer: string; name: string; role: 'owner' | 'joiner' }
  | { type: 'pair-signal'; from: string; data: unknown }
  | { type: 'pair-ended'; peer: string }
  | { type: 'room'; code: string }
  | { type: 'room-error'; reason: string }
  | { type: 'signal'; from: string; data: unknown }
  | { type: 'error'; reason: string }

interface Hello {
  name: string
  device: DeviceKind
  platform?: Platform
  tag: string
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
  private watch: { heard(): void; stop(): void } | null = null
  private retry = 0
  private timer = 0
  private closed = false
  // The id the server gave this page, and the token to keep it with: after a
  // dropped socket, transfers in progress go on, since other devices
  // address this one by that id.
  private me: { id: string; token: string } | null = null
  // Nearby mode's session, as the relay's credentials are asked for with.
  private session: (() => void) | null = null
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
    this.session?.()
    this.session = null
    clearTimeout(this.timer)
    window.removeEventListener('online', this.onOnline)
    this.watch?.stop()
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
    this.watch?.stop()
    const ws = new WebSocket(`${scheme}//${location.host}/ws/nearby`)
    this.ws = ws
    const giveUp = window.setTimeout(() => ws.close(), OPEN_TIMEOUT_MS)
    // A socket that went silent (the phone changed networks, or slept) is
    // dropped and made again, rather than showing "online" while it isn't.
    const lost = () => {
      if (this.ws !== ws || this.closed) return
      ws.onclose = null
      ws.close()
      this.watch?.stop()
      this.handlers.onStatus('offline')
      this.timer = window.setTimeout(() => this.connect(), 500)
    }
    this.watch = watchSocket(ws, lost)
    ws.onopen = () => {
      clearTimeout(giveUp)
      this.retry = 0
      const keep = this.me ? { id: this.me.id, token: this.me.token } : {}
      ws.send(JSON.stringify({ type: 'hello', ...this.handlers.hello(), ...speaks(), ...keep }))
      this.handlers.onStatus('online')
    }
    ws.onmessage = (e) => {
      this.watch?.heard()
      try {
        const event = JSON.parse(e.data)
        if (event?.type === 'welcome' && typeof event.token === 'string') {
          this.me = { id: event.peer, token: event.token }
          this.session?.()
          this.session = openSession(`nearby ${event.peer} ${event.token}`)
        }
        if (event?.type !== 'pong') this.handlers.onEvent(event)
      } catch {
        // Ignore anything that isn't JSON.
      }
    }
    ws.onclose = () => {
      clearTimeout(giveUp)
      if (this.ws !== ws || this.closed) return
      this.watch?.stop()
      this.handlers.onStatus('offline')
      // Jitter, so that after a server restart everyone doesn't come back at once.
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++) * (0.75 + Math.random() / 2)
      this.timer = window.setTimeout(() => this.connect(), delay)
    }
  }
}

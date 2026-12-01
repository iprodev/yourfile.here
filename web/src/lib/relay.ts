import { useSyncExternalStore } from 'react'

/**
 * This device's own relay (a TURN server), set in This device → Advanced,
 * used one of three ways:
 *
 * - alongside: for connections that can't go directly, next to the site's
 *   relays (one on the devices' own network keeps the data there; one near
 *   them is faster than the site's).
 * - instead: the same, without the site's relays.
 * - always: everything this device sends and receives goes through it, even
 *   when a direct connection would work (ICE transport policy "relay"), so
 *   the other device never learns this one's address. Never the site's.
 *
 * Kept on this device only. Only one side needs it: the other device reaches
 * the relay's address directly.
 *
 * The site's relays come in only when a connection needs them (see PeerLink
 * in rtc.ts), since browsers hold a relay session for every connection
 * offered one. This device's own relay is offered from the start: it's the
 * person's own server, and a connection through it needn't wait.
 */
export type RelayUse = 'alongside' | 'instead' | 'always'

export const RELAY_USES: RelayUse[] = ['alongside', 'instead', 'always']

export interface OwnRelay {
  urls: string[]
  username: string
  credential: string
  use: RelayUse
}

const KEY = 'yourfile.relay'
const MAX_URLS = 4

// turn: or turns:, a host name or address (IPv6 in brackets), a port, and
// the transport, as RTCIceServer takes them.
const TURN_URL = /^turns?:(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:(\d{1,5}))?(\?transport=(udp|tcp))?$/i

export const isRelayServer = (server: RTCIceServer) =>
  (Array.isArray(server.urls) ? server.urls : [server.urls]).some((url) => /^turns?:/i.test(url))

/**
 * The addresses typed in: one or more, separated by spaces, commas or lines.
 * "turn:" is added to one without a scheme (192.168.1.10:3478). Null if any
 * isn't a relay address.
 */
export function parseRelayUrls(text: string): string[] | null {
  const urls = text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((url) => (/^turns?:/i.test(url) ? url : `turn:${url}`))
  if (urls.length === 0 || urls.length > MAX_URLS) return null
  for (const url of urls) {
    const match = TURN_URL.exec(url)
    if (!match || (match[4] !== undefined && (Number(match[4]) < 1 || Number(match[4]) > 65535))) return null
  }
  return urls
}

/** A whole setting checked, as one read from storage or a setup link. */
function valid(value: unknown): OwnRelay | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (!Array.isArray(v.urls) || !v.urls.every((u) => typeof u === 'string')) return null
  const urls = parseRelayUrls(v.urls.join(' '))
  if (!urls || typeof v.username !== 'string' || typeof v.credential !== 'string') return null
  if (!v.username || !v.credential || v.username.length > 256 || v.credential.length > 256) return null
  const use = RELAY_USES.includes(v.use as RelayUse) ? (v.use as RelayUse) : 'alongside'
  return { urls, username: v.username, credential: v.credential, use }
}

const listeners = new Set<() => void>()
let cached: { raw: string | null; relay: OwnRelay | null } | null = null

/** This device's own relay, or null. */
export function ownRelay(): OwnRelay | null {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(KEY)
  } catch {
    return null
  }
  if (cached?.raw !== raw) {
    let relay: OwnRelay | null = null
    try {
      relay = raw ? valid(JSON.parse(raw)) : null
    } catch {
      relay = null
    }
    cached = { raw, relay }
  }
  return cached.relay
}

/** Saves this device's own relay, or forgets it (null). */
export function saveOwnRelay(relay: OwnRelay | null): void {
  try {
    if (relay) localStorage.setItem(KEY, JSON.stringify(relay))
    else localStorage.removeItem(KEY)
  } catch {
    // Storage refused (private browsing): nothing kept.
  }
  listeners.forEach((listener) => listener())
}

/**
 * This device's own relay, kept up to date, also when another window or tab
 * of the app saves one (the installed app and the browser share it on
 * Android and computers).
 */
export function useOwnRelay(): OwnRelay | null {
  return useSyncExternalStore(
    (listener) => {
      const onStorage = (event: StorageEvent) => {
        if (event.key === KEY || event.key === null) listener()
      }
      listeners.add(listener)
      window.addEventListener('storage', onStorage)
      return () => {
        listeners.delete(listener)
        window.removeEventListener('storage', onStorage)
      }
    },
    ownRelay,
    () => null,
  )
}

// The ICE server objects made for this device's own relay, to tell them from the site's.
const mine = new WeakSet<RTCIceServer>()

/** One of the site's relays: what a connection is offered only once it needs it. */
export const isSiteRelay = (server: RTCIceServer) => isRelayServer(server) && !mine.has(server)

function serverOf(relay: OwnRelay): RTCIceServer {
  const server: RTCIceServer = { urls: relay.urls, username: relay.username, credential: relay.credential }
  mine.add(server)
  return server
}

/** A connection's ICE servers with this device's own relay: from the start, and without the site's unless alongside them. */
export function withOwnRelay(servers: RTCIceServer[], relay: OwnRelay | null = ownRelay()): RTCIceServer[] {
  if (!relay) return servers
  // First: a relay listed earlier is preferred when more than one works.
  return [serverOf(relay), ...(relay.use === 'alongside' ? servers : servers.filter((s) => !isRelayServer(s)))]
}

/** The site's relays for a connection that needs one, unless this device uses only its own. */
export function siteRelays(servers: RTCIceServer[], relay: OwnRelay | null = ownRelay()): RTCIceServer[] {
  return relay && relay.use !== 'alongside' ? [] : servers
}

/** A transfer's extra lanes' relays: this device's own, and the site's lane relay when alongside it. */
export function laneRelays(servers: RTCIceServer[], relay: OwnRelay | null = ownRelay()): RTCIceServer[] {
  if (!relay) return servers
  return [serverOf(relay), ...(relay.use === 'alongside' ? servers : [])]
}

/** Whether everything goes through this device's own relay, never directly. */
export function relayAlways(relay: OwnRelay | null = ownRelay()): boolean {
  return relay?.use === 'always'
}

/** What a new connection's configuration needs for that: relay addresses only. */
export function relayPolicy(relay: OwnRelay | null = ownRelay()): { iceTransportPolicy?: RTCIceTransportPolicy } {
  return relayAlways(relay) ? { iceTransportPolicy: 'relay' } : {}
}

const SETUP = 'relay='

function toBase64url(text: string): string {
  let binary = ''
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64url(text: string): string {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
}

/**
 * A link that sets this relay up on another device, once its owner says so.
 * It's all after the #, so it never reaches the server; it does include the
 * password.
 */
export function setupLink(relay: OwnRelay, origin: string = location.origin): string {
  const data = JSON.stringify({ u: relay.urls, n: relay.username, p: relay.credential, m: relay.use })
  return `${origin}/#device/${SETUP}${toBase64url(data)}`
}

/**
 * The relay in a whole setup link, scanned or pasted, or null. Any copy of
 * the app's link will do: what it carries is the same, and it's still asked
 * before it's used.
 */
export function relayFromText(text: string): OwnRelay | null {
  try {
    const url = new URL(text.trim())
    return /^https?:$/.test(url.protocol) ? relayFromLink(url.hash) : null
  } catch {
    return null
  }
}

/** The relay a setup link's address (#device/relay=…) carries, or null. */
export function relayFromLink(hash: string): OwnRelay | null {
  const at = hash.indexOf(SETUP)
  if (at < 0 || !/^#?device\//.test(hash)) return null
  try {
    const data = JSON.parse(fromBase64url(hash.slice(at + SETUP.length)))
    return valid({ urls: data?.u, username: data?.n, credential: data?.p, use: data?.m })
  } catch {
    return null
  }
}

export type RelayCheck = 'works' | 'refused' | 'unreachable'

/**
 * Asks the relay for a session, as a connection would: 'works' once it gives
 * one, 'refused' if it turned down the username or password, 'unreachable'
 * if it didn't answer in time.
 */
export async function checkRelay(relay: OwnRelay, ms = 8000): Promise<RelayCheck> {
  let pc: RTCPeerConnection
  try {
    pc = new RTCPeerConnection({ iceServers: [serverOf(relay)], iceTransportPolicy: 'relay' })
  } catch {
    return 'unreachable'
  }
  try {
    return await new Promise<RelayCheck>((resolve) => {
      let refused = false
      const timer = window.setTimeout(() => resolve(refused ? 'refused' : 'unreachable'), ms)
      const done = (result: RelayCheck) => {
        window.clearTimeout(timer)
        resolve(result)
      }
      pc.onicecandidate = (event) => {
        if (event.candidate && / typ relay/.test(event.candidate.candidate)) done('works')
        else if (!event.candidate) done(refused ? 'refused' : 'unreachable')
      }
      pc.onicecandidateerror = (event) => {
        if ((event as RTCPeerConnectionIceErrorEvent).errorCode === 401) refused = true
      }
      pc.createDataChannel('check')
      void pc
        .createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .catch(() => done('unreachable'))
    })
  } finally {
    pc.close()
  }
}

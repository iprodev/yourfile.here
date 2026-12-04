import { useEffect, useState } from 'react'
import { speedometer } from '../lib/bytes'
import { t } from '../lib/i18n'
import { encodeLinkKey, newLinkKey } from '../lib/crypto'
import { offered, record } from '../lib/history'
import { LinkPeer, type PeerState } from '../lib/link/sender'
import { chime } from '../lib/chime'
import { type ServerMessage, Signaling, loadIceServers } from '../lib/signaling'
import { entryOf } from '../lib/transfer/protocol'

export interface ShareState {
  /** Full share URL, including the key fragment. Null until the server assigns a code. */
  url: string | null
  peers: SendingTo[]
  error: string | null
  /** The connection to the server dropped; the link waits while it comes back. */
  reconnecting: boolean
}

// While the connection to the server is down, try again this often (doubling
// up to the most), and give up after this long. The server keeps a link for
// two minutes after its sender's connection drops, and for good after it
// restarts, so it says itself when the link is gone.
const RETRY_FIRST_MS = 1_000
const RETRY_MOST_MS = 10_000
const GIVE_UP_MS = 10 * 60_000

const FINAL: PeerState['phase'][] = ['delivered', 'failed', 'left']

/** One recipient, and how fast it's going (bytes per second, lately). */
export type SendingTo = PeerState & { rate?: number }

/** What a link sends: files, or a message. */
export interface Shared {
  files: File[]
  text?: string
}

/** Opens a link for what's shared and serves it to everyone who opens it, until unmounted. */
export function useShare(shared: Shared | null): ShareState {
  const [url, setUrl] = useState<string | null>(null)
  const [peers, setPeers] = useState<Record<string, SendingTo>>({})
  const [error, setError] = useState<string | null>(null)
  const [reconnecting, setReconnecting] = useState(false)

  useEffect(() => {
    if (!shared || (shared.files.length === 0 && shared.text === undefined)) return
    const { files, text } = shared
    let disposed = false
    const transfers = new Map<string, LinkPeer>()
    const waiting = new Set<string>()
    const linkKey = newLinkKey()
    // What it takes to get the link back after the connection drops.
    let code: string | null = null
    let token: string | null = null
    let sig: Signaling | null = null
    let ended = false
    let retries = 0
    let retryTimer = 0
    let downSince = 0

    setUrl(null)
    setPeers({})
    setError(null)
    setReconnecting(false)
    void loadIceServers() // warm the cache before the first recipient arrives

    const fail = (message: string) => {
      ended = true
      window.clearTimeout(retryTimer)
      setUrl(null)
      setReconnecting(false)
      setError(message)
    }

    const startPeer = (peer: string) => {
      if (transfers.has(peer) || waiting.has(peer)) return
      waiting.add(peer)
      void loadIceServers().then((iceServers) => {
        if (disposed || !waiting.delete(peer)) return // they left while we fetched the config
        const speed = speedometer()
        const transfer = new LinkPeer({
          id: peer,
          files,
          text,
          linkKey,
          iceServers,
          // Through whichever connection to the server is current.
          signal: (data) => sig?.send({ type: 'signal', to: peer, data }),
          onState: (state) => {
            if (disposed) return
            const rate = state.phase === 'sending' ? speed(state.arrived) : undefined
            setPeers((prev) => ({ ...prev, [state.id]: { ...state, rate } }))
            // Once for each device that got all of it.
            if (state.phase === 'delivered' && transfers.has(state.id)) {
              chime('done')
              record({ sent: true, ...offered({ files: files.map(entryOf), text }) })
            }
            if (FINAL.includes(state.phase)) transfers.delete(state.id)
          },
        })
        transfers.set(peer, transfer)
        void transfer.start()
      })
    }

    const onMessage = (message: ServerMessage) => {
      switch (message.type) {
        case 'room':
          code = message.code
          token = message.token ?? null
          retries = 0
          downSince = 0
          setUrl(`${location.origin}/${message.code}#${encodeLinkKey(linkKey)}`)
          setReconnecting(false)
          setError(null)
          // Taken back after a drop: whoever opened the link meanwhile is waiting.
          for (const peer of message.peers ?? []) startPeer(peer)
          break
        case 'gone':
          fail(t('The connection to the server was down too long, so the link stopped working. Choose the files again for a new link.'))
          break
        case 'error':
          if (code) {
            // Couldn't take the link back yet (the server is busy): try again.
            reconnect()
          } else {
            fail(serverError(message.reason))
          }
          break
        case 'peer-joined':
          startPeer(message.peer)
          break
        case 'signal':
          if (message.from) transfers.get(message.from)?.handleSignal(message.data)
          break
        case 'peer-left':
          waiting.delete(message.peer)
          // A transfer that's still running stays in the list, so Stop
          // sharing still ends it; it leaves the list when it ends.
          transfers.get(message.peer)?.peerLeft()
          break
      }
    }

    const connect = () => {
      window.clearTimeout(retryTimer)
      // One connection at a time: a try still under way gives way to this one.
      sig?.close()
      sig = new Signaling(code && token ? { role: 'sender', code, token } : { role: 'sender' }, {
        onMessage,
        onClose(unexpected) {
          if (unexpected && !disposed) reconnect()
        },
      })
    }

    // The connection to the server dropped. Transfers already running carry
    // on without it; the link itself waits for the connection to come back.
    function reconnect() {
      if (disposed || ended) return
      if (!code || !token) {
        fail(t('Lost the connection to the server, so the link stopped working.'))
        return
      }
      downSince ||= Date.now()
      if (Date.now() - downSince > GIVE_UP_MS) {
        fail(t('The connection to the server was down too long, so the link stopped working. Choose the files again for a new link.'))
        return
      }
      setReconnecting(true)
      window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(connect, Math.min(RETRY_MOST_MS, RETRY_FIRST_MS * 2 ** retries++))
    }

    // Back online, or back on screen: don't wait out the retry delay.
    const now = () => {
      if (!disposed && !ended && downSince && document.visibilityState === 'visible') {
        retries = 0
        connect()
      }
    }
    window.addEventListener('online', now)
    document.addEventListener('visibilitychange', now)

    // The page is going away (closed, reloaded, left): the link ends now.
    // The socket's own goodbye, its close frame, doesn't always reach the
    // server (behind Cloudflare it didn't), and without it the link would
    // wait for this page to come back, which it can't: the files and the
    // token are only here. So it says so on the socket, and in a beacon,
    // which still goes once the page is gone. A page kept for going back to
    // (persisted) keeps its link, and so does one that's only in the
    // background: that fires visibilitychange, not this.
    const goodbye = (event: PageTransitionEvent) => {
      if (event.persisted || ended || !code || !token) return
      sig?.send({ type: 'stop' })
      navigator.sendBeacon?.('/api/link/end', new URLSearchParams({ code, token }))
    }
    window.addEventListener('pagehide', goodbye)

    connect()

    return () => {
      disposed = true
      window.clearTimeout(retryTimer)
      window.removeEventListener('online', now)
      document.removeEventListener('visibilitychange', now)
      window.removeEventListener('pagehide', goodbye)
      sig?.close(true)
      transfers.forEach((t) => t.close())
    }
  }, [shared])

  useEffect(() => {
    if (!url) return
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [url])

  return { url, peers: Object.values(peers), error, reconnecting }
}

/** What the server said when it couldn't make a link, in words. */
function serverError(reason?: string): string {
  if (reason?.startsWith('server is at capacity')) return t('The server is busy right now. Try again shortly.')
  if (reason?.startsWith('too many open links')) return t('Too many links are open from your network. Stop sharing one, then try again.')
  return t('The server could not create a link.')
}

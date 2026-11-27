import { useEffect, useState } from 'react'
import { encodeLinkKey, newLinkKey } from '../lib/crypto'
import { LinkPeer, type PeerState } from '../lib/link/sender'
import { Signaling, loadIceServers } from '../lib/signaling'

export interface ShareState {
  /** Full share URL, including the key fragment. Null until the server assigns a code. */
  url: string | null
  peers: PeerState[]
  error: string | null
}

/** Opens a link for `files` and serves them to everyone who opens it, until unmounted. */
export function useShare(files: File[] | null): ShareState {
  const [url, setUrl] = useState<string | null>(null)
  const [peers, setPeers] = useState<Record<string, PeerState>>({})
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!files || files.length === 0) return
    let disposed = false
    const transfers = new Map<string, LinkPeer>()
    const linkKey = newLinkKey()

    setUrl(null)
    setPeers({})
    setError(null)

    const waiting = new Set<string>()
    void loadIceServers() // warm the cache before the first recipient arrives

    const sig = new Signaling(
      { role: 'sender' },
      {
        onMessage(message) {
          switch (message.type) {
            case 'room':
              setUrl(`${location.origin}/${message.code}#${encodeLinkKey(linkKey)}`)
              break
            case 'error':
              setError(message.reason ? capitalize(message.reason) + '.' : 'The server could not create a link.')
              break
            case 'peer-joined': {
              const peer = message.peer
              waiting.add(peer)
              void loadIceServers().then((iceServers) => {
                if (disposed || !waiting.delete(peer)) return // they left while we fetched the config
                const transfer = new LinkPeer({
                  id: peer,
                  files,
                  linkKey,
                  iceServers,
                  signal: (data) => sig.send({ type: 'signal', to: peer, data }),
                  onState: (state) => {
                    if (!disposed) setPeers((prev) => ({ ...prev, [state.id]: state }))
                  },
                })
                transfers.set(peer, transfer)
                void transfer.start()
              })
              break
            }
            case 'signal':
              if (message.from) transfers.get(message.from)?.handleSignal(message.data)
              break
            case 'peer-left':
              waiting.delete(message.peer)
              transfers.get(message.peer)?.peerLeft()
              transfers.delete(message.peer)
              break
          }
        },
        onClose(unexpected) {
          if (unexpected && !disposed) {
            setUrl(null)
            setError('Lost the connection to the server, so the link stopped working.')
          }
        },
      },
    )

    return () => {
      disposed = true
      sig.close()
      transfers.forEach((t) => t.close())
    }
  }, [files])

  useEffect(() => {
    if (!url) return
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [url])

  return { url, peers: Object.values(peers), error }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

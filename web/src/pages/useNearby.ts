import { useCallback, useEffect, useRef, useState } from 'react'
import { type Pairing, deviceKind, loadName, loadPairings, saveName, savePairings } from '../lib/nearby/identity'
import { LobbyClient, type LobbyStatus, type NearbyPeer } from '../lib/nearby/lobby'
import { type NearbySignal, NearbySession, type SessionError } from '../lib/nearby/session'
import { type SignalData, loadIceServers } from '../lib/signaling'
import type { OutgoingPhase } from '../lib/transfer/outgoing'
import { type Offer, totalSize } from '../lib/transfer/protocol'
import { type Sink, chooseSink } from '../lib/transfer/sinks'

export interface OutgoingView {
  sid: string
  phase: 'connecting' | OutgoingPhase
  confirmed: number
  total: number
  code?: string
  isText: boolean
  error?: SessionError
}

export interface IncomingView {
  sid: string
  from: string
  code: string
  offer: Offer
  phase: 'asking' | 'saving' | 'done' | 'failed' | 'message'
  received: number
  mode?: Sink['mode']
  error?: SessionError
}

export interface PairCode {
  code: string
  expiresAt: number
}

const MAX_WAITING_REQUESTS = 3

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Nearby mode: presence, pairing, rooms, and transfers to and from nearby devices. */
export function useNearby() {
  const [status, setStatus] = useState<LobbyStatus>('connecting')
  const [myName, setMyName] = useState(loadName)
  const [peers, setPeers] = useState<NearbyPeer[]>([])
  const [outgoing, setOutgoing] = useState<Record<string, OutgoingView>>({})
  const [requests, setRequests] = useState<IncomingView[]>([])
  const [pairings, setPairings] = useState<Pairing[]>(loadPairings)
  const [pairCode, setPairCode] = useState<PairCode | null>(null)
  const [pairError, setPairError] = useState<string | null>(null)
  const [pairedWith, setPairedWith] = useState<string | null>(null)
  const [room, setRoom] = useState('')
  const [roomError, setRoomError] = useState<string | null>(null)

  const lobby = useRef<LobbyClient | null>(null)
  const sessions = useRef(new Map<string, { session: NearbySession | null; pending: SignalData[] }>())
  const nameRef = useRef(myName)
  const pairingsRef = useRef(pairings)
  const peersRef = useRef(peers)
  nameRef.current = myName
  pairingsRef.current = pairings
  peersRef.current = peers

  const patchOutgoing = useCallback((peerId: string, sid: string, patch: Partial<OutgoingView>) => {
    setOutgoing((prev) => (prev[peerId]?.sid === sid ? { ...prev, [peerId]: { ...prev[peerId], ...patch } } : prev))
  }, [])

  const patchRequest = useCallback((sid: string, patch: Partial<IncomingView>) => {
    setRequests((prev) => prev.map((r) => (r.sid === sid ? { ...r, ...patch } : r)))
  }, [])

  const forget = useCallback((sid: string, delay = 0) => {
    setTimeout(() => sessions.current.delete(sid), delay)
  }, [])

  useEffect(() => {
    const client = new LobbyClient({
      hello: () => ({ name: nameRef.current, device: deviceKind(), pairKeys: pairingsRef.current.map((p) => p.key) }),
      onStatus: (s) => {
        setStatus(s)
        if (s !== 'online') {
          setPeers([])
          setRoom('')
        }
      },
      onEvent: (event) => {
        switch (event.type) {
          case 'peers':
            setPeers(event.peers)
            break
          case 'pair-code':
            setPairCode({ code: event.code, expiresAt: Date.now() + event.expiresIn * 1000 })
            setPairError(null)
            setPairedWith(null)
            break
          case 'paired': {
            const next = [
              ...pairingsRef.current.filter((p) => p.key !== event.key),
              { key: event.key, name: event.name, pairedAt: Date.now() },
            ]
            savePairings(next)
            setPairings(next)
            setPairCode(null)
            setPairError(null)
            setPairedWith(event.name)
            break
          }
          case 'pair-error':
            setPairError(event.reason)
            break
          case 'room':
            setRoom(event.code)
            setRoomError(null)
            break
          case 'room-error':
            setRoomError(event.reason)
            break
          case 'signal':
            onSignal(event.from, event.data)
            break
        }
      },
    })
    lobby.current = client

    function onSignal(from: string, data: unknown) {
      const msg = data as Partial<NearbySignal> | null
      if (!msg || typeof msg.sid !== 'string') return
      const { sid, ...signal } = msg as NearbySignal
      const known = sessions.current.get(sid)
      if (known) {
        if (known.session) known.session.handleSignal(signal)
        else known.pending.push(signal)
        return
      }
      if (!('sdp' in signal) || signal.sdp?.type !== 'offer') return
      if (sessions.current.size >= MAX_WAITING_REQUESTS * 2) return

      const entry = { session: null as NearbySession | null, pending: [signal] as SignalData[] }
      sessions.current.set(sid, entry)
      void loadIceServers().then((iceServers) => {
        const fromName = peersRef.current.find((p) => p.id === from)?.name ?? 'A nearby device'
        const session = new NearbySession({
          role: 'receiver',
          sid,
          iceServers,
          signal: (d) => client.send({ type: 'signal', to: from, data: d }),
          onRequest: (code, offer) => {
            setRequests((prev) =>
              prev.filter((r) => r.phase === 'asking' || r.phase === 'saving' || r.phase === 'message').length >=
              MAX_WAITING_REQUESTS
                ? prev
                : [
                    ...prev,
                    { sid, from: fromName, code, offer, phase: offer.files.length ? 'asking' : 'message', received: 0 },
                  ],
            )
          },
          onProgress: (bytes) => patchRequest(sid, { received: bytes }),
          onDone: () => {
            setRequests((prev) => prev.map((r) => (r.sid === sid && r.phase !== 'message' ? { ...r, phase: 'done' } : r)))
            forget(sid, 2000)
          },
          onError: (kind) => {
            setRequests((prev) =>
              prev.flatMap((r) =>
                r.sid !== sid ? [r] : r.phase === 'asking' ? [] : [{ ...r, phase: 'failed' as const, error: kind }],
              ),
            )
            forget(sid)
          },
        })
        entry.session = session
        entry.pending.splice(0).forEach((s) => session.handleSignal(s))
      })
    }

    return () => {
      client.close()
      sessions.current.forEach((s) => s.session?.close())
      sessions.current.clear()
    }
  }, [forget, patchRequest])

  const sendTo = useCallback(
    async (peerId: string, files: File[], text?: string) => {
      const client = lobby.current
      if (!client || (files.length === 0 && text === undefined)) return
      const sid = randomId()
      setOutgoing((prev) => ({
        ...prev,
        [peerId]: { sid, phase: 'connecting', confirmed: 0, total: totalSize(files), isText: files.length === 0 },
      }))
      const entry = { session: null as NearbySession | null, pending: [] as SignalData[] }
      sessions.current.set(sid, entry)
      const finish = (patch: Partial<OutgoingView>) => {
        patchOutgoing(peerId, sid, patch)
        forget(sid, 2000)
        setTimeout(() => setOutgoing((prev) => (prev[peerId]?.sid === sid ? omit(prev, peerId) : prev)), 6000)
      }
      const session = new NearbySession({
        role: 'sender',
        sid,
        files,
        text,
        iceServers: await loadIceServers(),
        signal: (d) => client.send({ type: 'signal', to: peerId, data: d }),
        onCode: (code) => patchOutgoing(peerId, sid, { code }),
        onProgress: (p) => {
          if (p.phase === 'delivered' || p.phase === 'declined' || p.phase === 'failed') finish({ ...p })
          else patchOutgoing(peerId, sid, { ...p })
        },
        onError: (kind) => finish({ phase: 'failed', error: kind }),
      })
      entry.session = session
      entry.pending.splice(0).forEach((s) => session.handleSignal(s))
      await session.start().catch(() => finish({ phase: 'failed' }))
    },
    [forget, patchOutgoing],
  )

  const current = requests[0] ?? null

  return {
    status,
    myName,
    peers,
    outgoing,
    incoming: current,
    pairings,
    pairCode,
    pairError,
    pairedWith,
    room,
    roomError,

    rename(name: string) {
      const saved = saveName(name)
      setMyName(saved)
      lobby.current?.send({ type: 'rename', name: saved })
    },
    sendFiles: (peerId: string, files: File[]) => sendTo(peerId, files),
    sendText: (peerId: string, text: string) => sendTo(peerId, [], text),

    /** Call straight from the click: choosing a folder or file needs the gesture. */
    async accept() {
      if (!current || current.phase !== 'asking') return
      const session = sessions.current.get(current.sid)?.session
      if (!session) return
      const sink = await chooseSink(current.offer.files)
      if (!sink) return
      patchRequest(current.sid, { phase: 'saving', mode: sink.mode })
      await session.accept(sink).catch(() => patchRequest(current.sid, { phase: 'failed' }))
    },
    decline() {
      if (!current) return
      void sessions.current.get(current.sid)?.session?.decline()
      forget(current.sid, 1000)
      setRequests((prev) => prev.filter((r) => r.sid !== current.sid))
    },
    dismiss() {
      if (!current) return
      if (current.phase === 'saving') sessions.current.get(current.sid)?.session?.close()
      setRequests((prev) => prev.filter((r) => r.sid !== current.sid))
    },

    startPairing() {
      setPairError(null)
      setPairedWith(null)
      lobby.current?.send({ type: 'pair-start' })
    },
    cancelPairing() {
      setPairCode(null)
      lobby.current?.send({ type: 'pair-cancel' })
    },
    joinPairing(code: string) {
      setPairError(null)
      setPairedWith(null)
      lobby.current?.send({ type: 'pair-join', code })
    },
    unpair(key: string) {
      const next = pairingsRef.current.filter((p) => p.key !== key)
      savePairings(next)
      setPairings(next)
      lobby.current?.send({ type: 'pair-keys', pairKeys: next.map((p) => p.key) })
    },

    createRoom() {
      setRoomError(null)
      lobby.current?.send({ type: 'room-create' })
    },
    joinRoom(code: string) {
      setRoomError(null)
      lobby.current?.send({ type: 'room-join', code })
    },
    leaveRoom() {
      lobby.current?.send({ type: 'room-leave' })
    },
  }
}

export type Nearby = ReturnType<typeof useNearby>

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record
  return rest
}

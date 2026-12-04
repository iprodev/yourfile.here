import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type Pairing,
  SESSION_TAG,
  deviceKind,
  devicePlatform,
  loadAcceptPaired,
  loadName,
  loadPairings,
  saveAcceptPaired,
  saveName,
  savePairings,
} from '../lib/nearby/identity'
import { type Bytes, asciiDigits, speedometer } from '../lib/bytes'
import { chime } from '../lib/chime'
import { offered, record } from '../lib/history'
import { LobbyClient, type LobbyStatus, type NearbyPeer } from '../lib/nearby/lobby'
import { type OfflineLink, offlineIceServers } from '../lib/nearby/offline'
import { PairingSession, secretBytes } from '../lib/nearby/pairing'
import { type DirectFix, type NearbySignal, NearbySession, type SessionError, type SessionSignal } from '../lib/nearby/session'
import { type Route, allowLocalAddresses } from '../lib/rtc'
import { loadIceServers } from '../lib/signaling'
import type { OutgoingPhase } from '../lib/transfer/outgoing'
import { CAN_PAIR, type Offer, entryOf, totalSize } from '../lib/transfer/protocol'
import { type Received, type Sink, chooseSink, memorySink } from '../lib/transfer/sinks'
import { msg, t } from '../lib/i18n'

export interface OutgoingView {
  sid: string
  phase: 'connecting' | OutgoingPhase
  /** Bytes the receiver has written. */
  confirmed: number
  /** Bytes that have reached it, written or not yet: what the speed and time left go by. */
  arrived?: number
  total: number
  code?: string
  isText: boolean
  error?: SessionError
  route?: Route
  /** This device hid its local addresses: what it could do about it (see DirectFix). */
  fix?: DirectFix
  /** The connection dropped and is being brought back; the transfer waits. */
  reconnecting?: boolean
  /** Bytes per second, lately. */
  rate?: number
}

export interface IncomingView {
  sid: string
  from: string
  code: string
  offer: Offer
  phase: 'asking' | 'saving' | 'done' | 'failed' | 'message'
  /** Bytes written, in order. */
  received: number
  /** Bytes arrived, written or waiting for an earlier part: what the speed and time left go by. */
  arrived?: number
  mode?: Sink['mode']
  error?: SessionError
  route?: Route
  /** The sender shares a network with this device, so the route should be local. */
  near?: boolean
  /** From a paired device: taken without asking. */
  auto?: boolean
  fix?: DirectFix
  reconnecting?: boolean
  /** Once done: the files, to preview, download or share. */
  result?: Received
  rate?: number
}

export interface PairCode {
  code: string
  expiresAt: number
}

/**
 * Pairing with the device that entered this one's code (or whose code this
 * one entered): both screens show a code made from what the two exchanged,
 * and the person confirms on both that they match (lib/nearby/pairing.ts).
 */
export interface PairCheck {
  /** The other device, as it names itself. */
  name: string
  /** The code to compare, once the two have it. */
  code?: string
  /** Confirmed on this device: waiting for the other. */
  confirmed?: boolean
}

const PAIR_CANCELLED = msg('Pairing was cancelled on the other device.')
const PAIR_FAILED = msg('Pairing didn’t finish. Try again.')

const MAX_WAITING_REQUESTS = 3

/** How many transfers that ended here are remembered (see forget). */
const MAX_ENDED = 64

/**
 * Up to this much from a paired device is taken without asking. It's held in
 * memory until it's saved (a place on disk can only be chosen with a click),
 * as the warning in the request says for more than this.
 */
const AUTO_ACCEPT_BYTES = 2 * 1024 ** 3

/**
 * Whether two entries are the same device: by the tag each app makes up when
 * it opens, or, for apps too old to send one, by name and kind.
 */
function sameDevice(a: NearbyPeer, b: NearbyPeer): boolean {
  return a.tag && b.tag ? a.tag === b.tag : a.name === b.name && a.device === b.device
}

/** Whether a device shares a network with this one, as far as anyone can tell: found on it, or connected offline. */
export function isNear(peer?: NearbyPeer): boolean {
  return !!peer && (peer.via.includes('network') || peer.via.includes('offline'))
}

/** Bytes per second over the last few seconds of a transfer. */

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Nearby mode: presence, pairing, rooms, and transfers to and from nearby
 * devices. Devices come from the server (same network, paired, rooms) and
 * from offline links (two devices that scanned each other's code).
 */
export function useNearby() {
  const [status, setStatus] = useState<LobbyStatus>('connecting')
  const [myName, setMyName] = useState(loadName)
  const [lobbyPeers, setLobbyPeers] = useState<NearbyPeer[]>([])
  const [offlinePeers, setOfflinePeers] = useState<NearbyPeer[]>([])
  const [outgoing, setOutgoing] = useState<Record<string, OutgoingView>>({})
  const [requests, setRequests] = useState<IncomingView[]>([])
  const [pairings, setPairings] = useState<Pairing[]>(loadPairings)
  const [pairCode, setPairCode] = useState<PairCode | null>(null)
  const [pairError, setPairError] = useState<string | null>(null)
  const [pairedWith, setPairedWith] = useState<string | null>(null)
  const [pairCheck, setPairCheck] = useState<PairCheck | null>(null)
  const [room, setRoom] = useState('')
  const [roomError, setRoomError] = useState<string | null>(null)
  const [acceptPaired, setAcceptPaired] = useState(loadAcceptPaired)

  const lobby = useRef<LobbyClient | null>(null)
  // Pairing under way with another device (see PairCheck), by its id.
  const pairing = useRef<{ peer: string; session: PairingSession } | null>(null)
  const links = useRef(new Map<string, OfflineLink>())
  // Where each accepted transfer is going, to read back once it's done.
  const sinks = useRef(new Map<string, Sink>())
  // Under way, or about to be (session is null while the connection's details load).
  const sessions = useRef(
    new Map<string, { session: NearbySession | null; pending: SessionSignal[]; cancelled?: boolean }>(),
  )
  // Transfers that ended here: a signal for one is answered that it's over,
  // and never starts another (see forget).
  const ended = useRef(new Set<string>())
  // The last details the server gave for each device, so a device we're
  // sending to stays on screen if the connection to the server drops.
  const lastSeen = useRef(new Map<string, NearbyPeer>())
  const nameRef = useRef(myName)
  const pairingsRef = useRef(pairings)
  const outgoingRef = useRef(outgoing)
  const acceptPairedRef = useRef(acceptPaired)
  acceptPairedRef.current = acceptPaired
  nameRef.current = myName
  pairingsRef.current = pairings
  outgoingRef.current = outgoing

  const peers = useMemo(() => {
    const list = [...lobbyPeers]
    // Still sending to a device the server no longer lists (it went offline,
    // or this device did): keep it, in place of the entry it may have come
    // back as, until the transfer ends.
    for (const id of Object.keys(outgoing)) {
      const seen = lastSeen.current.get(id)
      if (!seen || list.some((p) => p.id === id)) continue
      const twin = list.findIndex((p) => sameDevice(p, seen))
      if (twin >= 0) list.splice(twin, 1, seen)
      else list.push(seen)
    }
    // A device connected offline is reached directly, so it replaces its
    // entry from the server rather than showing twice.
    const direct = list.filter((p) => !offlinePeers.some((o) => sameDevice(o, p)))
    return [...direct, ...offlinePeers]
  }, [lobbyPeers, offlinePeers, outgoing])

  const peersRef = useRef(peers)
  peersRef.current = peers

  const patchOutgoing = useCallback((peerId: string, sid: string, patch: Partial<OutgoingView>) => {
    setOutgoing((prev) => (prev[peerId]?.sid === sid ? { ...prev, [peerId]: { ...prev[peerId], ...patch } } : prev))
  }, [])

  const patchRequest = useCallback((sid: string, patch: Partial<IncomingView>) => {
    setRequests((prev) => prev.map((r) => (r.sid === sid ? { ...r, ...patch } : r)))
  }, [])

  /**
   * A transfer that ended here. The other device may still send for it (a
   * connection that went quiet there is brought back with a new offer, which
   * would look like a new transfer): it's told it's over instead.
   */
  const forget = useCallback((sid: string, delay = 0) => {
    setTimeout(() => {
      sessions.current.delete(sid)
      ended.current.add(sid)
      if (ended.current.size > MAX_ENDED) ended.current.delete(ended.current.values().next().value!)
    }, delay)
  }, [])

  /** A transfer's setup messages go over the offline link to that device, otherwise through the server. */
  const route = useCallback((to: string, data: NearbySignal) => {
    const link = links.current.get(to)
    if (link) link.sendSignal(data)
    else lobby.current?.send({ type: 'signal', to, data })
  }, [])

  // Devices connected offline find each other the way their link did.
  const iceFor = useCallback(
    (peerId: string): Promise<RTCIceServer[]> =>
      links.current.has(peerId) ? Promise.resolve(offlineIceServers()) : loadIceServers(),
    [],
  )

  const onSignal = useCallback(
    (from: string, data: unknown) => {
      const msg = data as Partial<NearbySignal> | null
      if (!msg || typeof msg.sid !== 'string') return
      const { sid, ...signal } = msg as NearbySignal
      const known = sessions.current.get(sid)
      if (known) {
        if (known.session) known.session.handleSignal(signal)
        else known.pending.push(signal)
        return
      }
      if (ended.current.has(sid)) {
        if (!('gone' in signal)) route(from, { sid, gone: true })
        return
      }
      // A lane belongs to a transfer already under way, never starts one;
      // nor does word that one is over.
      if ('lane' in signal || 'gone' in signal) return
      // A new transfer: an offer for a connection of its own, or, from a
      // device connected offline, the channel to open on the existing one.
      const link = links.current.get(from)
      const channel = 'open' in signal && link && Number.isInteger(signal.open) ? signal.open : null
      if (channel === null && !('sdp' in signal && signal.sdp?.type === 'offer')) return
      if (sessions.current.size >= MAX_WAITING_REQUESTS * 2) return

      const entry = { session: null as NearbySession | null, pending: channel === null ? [signal] : [] }
      sessions.current.set(sid, entry)
      void iceFor(from).then((iceServers) => {
        const sender = peersRef.current.find((p) => p.id === from)
        const fromName = sender?.name ?? t('A nearby device')
        const near = isNear(sender)
        const speed = speedometer()
        // The route is known before the request is on screen.
        let known: { route?: Route; fix?: DirectFix } = {}
        // What's offered, for the history once it has all arrived.
        let asked: Offer | null = null
        const session = new NearbySession({
          role: 'receiver',
          sid,
          iceServers,
          over: channel !== null && link ? { pc: link.pc, channel } : undefined,
          near,
          signal: (d) => route(from, d),
          onRoute: (r, fix) => {
            known = { route: r, fix }
            patchRequest(sid, known)
          },
          onReconnecting: (reconnecting) => patchRequest(sid, { reconnecting }),
          secretFor: (key) => secretBytes(pairingsRef.current.find((p) => p.key === key)?.secret),
          onRequest: (code, offer, proven) => {
            asked = offer
            // From a device this one paired with: it proved it, with the
            // secret only the two of them know (the server's word that it's
            // paired isn't enough). Saved without asking.
            const auto =
              acceptPairedRef.current &&
              !link &&
              proven &&
              offer.files.length > 0 &&
              totalSize(offer.files) <= AUTO_ACCEPT_BYTES
            const view: IncomingView = {
              sid,
              from: fromName,
              code,
              offer,
              phase: offer.files.length ? (auto ? 'saving' : 'asking') : 'message',
              received: 0,
              ...known,
              near,
              ...(auto ? { auto, mode: 'memory' as const } : {}),
            }
            setRequests((prev) =>
              !auto &&
              prev.filter((r) => r.phase === 'asking' || r.phase === 'saving' || r.phase === 'message').length >=
                MAX_WAITING_REQUESTS
                ? prev
                : [...prev, view],
            )
            if (auto) {
              const sink = memorySink(offer.files)
              sinks.current.set(sid, sink)
              void session.accept(sink).catch(() => patchRequest(sid, { phase: 'failed' }))
            } else {
              // Taken without asking, it sounds once it's here.
              chime('offer')
            }
          },
          onProgress: (written, arrived) => patchRequest(sid, { received: written, arrived, rate: speed(arrived) }),
          onDone: () => {
            forget(sid, 2000)
            // A message sounded when it came.
            if (asked?.files.length) chime('done')
            if (asked) record({ sent: false, peer: fromName, ...offered(asked) })
            asked = null
            const sink = sinks.current.get(sid)
            sinks.current.delete(sid)
            // A message has nothing to read back; files are ready to show.
            void (sink?.received() ?? Promise.resolve(undefined)).then((result) =>
              setRequests((prev) =>
                prev.map((r) => (r.sid === sid && r.phase !== 'message' ? { ...r, phase: 'done', result } : r)),
              ),
            )
          },
          onError: (kind) => {
            sinks.current.delete(sid)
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
    },
    [forget, iceFor, patchRequest, route],
  )

  /** Ends the pairing under way here, if any, telling the other device. */
  const stopPairing = useCallback(() => {
    const current = pairing.current
    if (!current) return
    pairing.current = null
    current.session.cancel()
    lobby.current?.send({ type: 'pair-done' })
    setPairCheck(null)
  }, [])

  /** The server matched this device with the one that entered its code (or showed the code it entered). */
  const pairWith = useCallback(
    (peer: string, name: string, role: 'owner' | 'joiner') => {
      // One still under way is over: the server let it go when it matched
      // this device anew, so nothing more is said about it.
      const before = pairing.current
      pairing.current = null
      before?.session.end('failed')
      const mine = () => pairing.current?.session === session
      const done = () => {
        pairing.current = null
        lobby.current?.send({ type: 'pair-done' })
        setPairCheck(null)
      }
      const session: PairingSession = new PairingSession(role, {
        send: (data) => lobby.current?.send({ type: 'pair-signal', to: peer, data }),
        onCode: (code) => mine() && setPairCheck({ name, code }),
        onPaired: ({ key, secret }) => {
          if (!mine()) return
          done()
          const next = [
            // One paired the old way with a device of that name: this takes its place.
            ...pairingsRef.current.filter((p) => p.key !== key && (p.secret || p.name !== name)),
            { key, name, pairedAt: Date.now(), secret },
          ]
          savePairings(next)
          setPairings(next)
          // The server learns the pairing's id only now, to show the two to each other.
          lobby.current?.send({ type: 'pair-keys', pairKeys: next.map((p) => p.key) })
          setPairedWith(name)
        },
        onEnd: (why) => {
          if (!mine()) return
          done()
          setPairError(why === 'cancelled' ? PAIR_CANCELLED : PAIR_FAILED)
        },
      })
      pairing.current = { peer, session }
      setPairCode(null)
      setPairError(null)
      setPairedWith(null)
      setPairCheck({ name })
    },
    [],
  )

  useEffect(() => {
    const client = new LobbyClient({
      hello: () => ({
        name: nameRef.current,
        device: deviceKind(),
        platform: devicePlatform(),
        tag: SESSION_TAG,
        pairKeys: pairingsRef.current.map((p) => p.key),
      }),
      onStatus: (s) => {
        // Retrying after a failure is still offline as far as anyone can tell.
        setStatus((prev) => (s === 'connecting' && prev === 'offline' ? prev : s))
        if (s !== 'online') {
          setLobbyPeers([])
          setRoom('')
          // The server forgot this device, and with it the pairing under way.
          setPairCode(null)
          pairing.current?.session.end('failed')
        }
      },
      onEvent: (event) => {
        switch (event.type) {
          case 'peers': {
            const seen = new Map(event.peers.map((p) => [p.id, p]))
            for (const id of Object.keys(outgoingRef.current)) {
              const kept = lastSeen.current.get(id)
              if (kept && !seen.has(id)) seen.set(id, kept)
            }
            lastSeen.current = seen
            setLobbyPeers(event.peers)
            break
          }
          case 'pair-code':
            setPairCode({ code: event.code, expiresAt: Date.now() + event.expiresIn * 1000 })
            setPairError(null)
            setPairedWith(null)
            break
          case 'paired': {
            // With a device too old to pair end to end: the server made up the
            // key, so files from it ask first (see Pairing.secret).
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
          case 'pair-match':
            pairWith(event.peer, event.name, event.role)
            break
          case 'pair-signal':
            if (pairing.current?.peer === event.from) pairing.current.session.handle(event.data)
            break
          case 'pair-ended':
            // It left before the two finished.
            if (pairing.current?.peer === event.peer) pairing.current.session.end('failed')
            break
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

    const offline = links.current
    return () => {
      pairing.current?.session.cancel()
      pairing.current = null
      client.close()
      offline.forEach((link) => link.close())
      offline.clear()
      sessions.current.forEach((s) => s.session?.close())
      sessions.current.clear()
    }
  }, [onSignal, pairWith])

  const sendTo = useCallback(
    async (peerId: string, files: File[], text?: string) => {
      if (files.length === 0 && text === undefined) return
      const sid = randomId()
      setOutgoing((prev) => ({
        ...prev,
        [peerId]: { sid, phase: 'connecting', confirmed: 0, total: totalSize(files), isText: files.length === 0 },
      }))
      const entry = { session: null as NearbySession | null, pending: [] as SessionSignal[], cancelled: false }
      sessions.current.set(sid, entry)
      // A device connected offline: a new channel on that connection, if its
      // version takes them.
      const link = links.current.get(peerId)
      const shared = link?.takesChannels ? link : undefined
      const finish = (patch: Partial<OutgoingView>) => {
        patchOutgoing(peerId, sid, patch)
        forget(sid, 2000)
        setTimeout(() => setOutgoing((prev) => (prev[peerId]?.sid === sid ? omit(prev, peerId) : prev)), 6000)
      }
      const speed = speedometer()
      const iceServers = await iceFor(peerId)
      // Cancelled meanwhile: the other device hasn't heard of it.
      if (entry.cancelled) return
      const session = new NearbySession({
        role: 'sender',
        sid,
        files,
        text,
        // Paired with it, end to end: proves it, so its files arrive without asking.
        proof: shared || link ? undefined : proofFor(peersRef.current.find((p) => p.id === peerId), pairingsRef.current),
        iceServers,
        over: shared ? { pc: shared.pc, channel: shared.nextChannel() } : undefined,
        near: isNear(peersRef.current.find((p) => p.id === peerId)),
        signal: (d) => route(peerId, d),
        onCode: (code) => patchOutgoing(peerId, sid, { code }),
        onRoute: (r, fix) => patchOutgoing(peerId, sid, { route: r, fix }),
        onReconnecting: (reconnecting) => patchOutgoing(peerId, sid, { reconnecting }),
        onProgress: (p) => {
          if (p.phase === 'delivered') {
            chime('done')
            const to = peersRef.current.find((peer) => peer.id === peerId) ?? lastSeen.current.get(peerId)
            record({ sent: true, peer: to?.name, ...offered({ files: files.map(entryOf), text }) })
          }
          if (p.phase === 'delivered' || p.phase === 'declined' || p.phase === 'failed') finish({ ...p })
          else patchOutgoing(peerId, sid, { ...p, rate: p.phase === 'sending' ? speed(p.arrived) : undefined })
        },
        onError: (kind) => finish({ phase: 'failed', error: kind }),
      })
      entry.session = session
      entry.pending.splice(0).forEach((s) => session.handleSignal(s))
      await session.start().catch(() => finish({ phase: 'failed' }))
    },
    [forget, iceFor, patchOutgoing, route],
  )

  /**
   * Takes over a link from Connect offline as soon as it exists: once it opens,
   * the two devices swap names and the other one shows up with the rest.
   */
  const adoptOffline = useCallback(
    (link: OfflineLink) => {
      links.current.set(link.id, link)
      link.introduce({ name: nameRef.current, device: deviceKind(), platform: devicePlatform(), tag: SESSION_TAG })
      link.on({
        hello: ({ name, device, platform, tag }) =>
          setOfflinePeers((prev) => {
            const peer: NearbyPeer = { id: link.id, name, device, platform, tag, via: ['offline'], route: link.route ?? undefined }
            return prev.some((p) => p.id === link.id)
              ? prev.map((p) => (p.id === link.id ? peer : p))
              : [...prev, peer]
          }),
        route: (r) => setOfflinePeers((prev) => prev.map((p) => (p.id === link.id ? { ...p, route: r } : p))),
        signal: (data) => onSignal(link.id, data),
        closed: () => {
          links.current.delete(link.id)
          setOfflinePeers((prev) => prev.filter((p) => p.id !== link.id))
        },
      })
    },
    [onSignal],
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
    pairCheck,
    pairError,
    pairedWith,
    room,
    roomError,
    acceptPaired,

    setAcceptPaired(on: boolean) {
      saveAcceptPaired(on)
      setAcceptPaired(on)
    },

    rename(name: string) {
      const saved = saveName(name)
      setMyName(saved)
      lobby.current?.send({ type: 'rename', name: saved })
      links.current.forEach((link) =>
        link.introduce({ name: saved, device: deviceKind(), platform: devicePlatform(), tag: SESSION_TAG }),
      )
    },
    sendFiles: (peerId: string, files: File[]) => sendTo(peerId, files),
    /** A transfer that isn't going directly: try again with this device's real local addresses. */
    retryDirect: (sid: string) => sessions.current.get(sid)?.session?.retryDirect() ?? Promise.resolve(false),
    /** Allows the camera, so this device's later connections show its local addresses (see allowWouldHelp). */
    allowDirect: allowLocalAddresses,
    sendText: (peerId: string, text: string) => sendTo(peerId, [], text),
    /** Stops what's being sent to a device. The device is told, and this one can send it something else straight away. */
    cancelSend(peerId: string) {
      const view = outgoingRef.current[peerId]
      if (!view || !['connecting', 'offered', 'sending'].includes(view.phase)) return
      const entry = sessions.current.get(view.sid)
      if (entry) {
        entry.cancelled = true
        entry.session?.close()
      }
      forget(view.sid)
      setOutgoing((prev) => (prev[peerId]?.sid === view.sid ? omit(prev, peerId) : prev))
    },

    /** Call straight from the click: choosing a folder or file needs the gesture. */
    async accept() {
      if (!current || current.phase !== 'asking') return
      const session = sessions.current.get(current.sid)?.session
      if (!session) return
      const sink = await chooseSink(current.offer.files)
      if (!sink) return
      sinks.current.set(current.sid, sink)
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
      forget(current.sid)
      sinks.current.delete(current.sid)
      setRequests((prev) => prev.filter((r) => r.sid !== current.sid))
    },

    startPairing() {
      stopPairing()
      setPairError(null)
      setPairedWith(null)
      lobby.current?.send({ type: 'pair-start' })
    },
    /** Stops pairing: the code this device shows, or comparing codes with another device (which is told). */
    cancelPairing() {
      setPairCode(null)
      stopPairing()
      lobby.current?.send({ type: 'pair-cancel' })
    },
    joinPairing(code: string) {
      stopPairing()
      setPairError(null)
      setPairedWith(null)
      lobby.current?.send({ type: 'pair-join', code: asciiDigits(code) })
    },
    /** The code on the other device is the same as on this one. */
    confirmPairing() {
      if (!pairing.current || !pairCheck?.code) return
      pairing.current.session.confirm()
      setPairCheck((prev) => prev && { ...prev, confirmed: true })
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

    adoptOffline,
    disconnectOffline(peerId: string) {
      links.current.get(peerId)?.close()
    },
  }
}

export type Nearby = ReturnType<typeof useNearby>

/**
 * What a sender proves it's paired with a device with (NearbySession's
 * proof): a pairing made end to end that the server says the two share, if
 * the device takes a proof at all (it says CAN_PAIR).
 */
function proofFor(peer: NearbyPeer | undefined, pairings: Pairing[]): { key: string; secret: Bytes } | undefined {
  if (!peer?.caps?.includes(CAN_PAIR)) return undefined
  for (const key of peer.pairs ?? []) {
    const secret = secretBytes(pairings.find((p) => p.key === key)?.secret)
    if (secret) return { key, secret }
  }
  return undefined
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record
  return rest
}

/** What the server says when pairing or a room doesn't work: shown with t(), so listed here for translation. */
export const SERVER_REASONS = [
  msg('Could not create a code. Try again.'),
  msg('Too many wrong codes. Wait a few minutes and try again.'),
  msg('That code is wrong or has expired.'),
  msg('Could not create a room. Try again.'),
  msg('No room with that code is open.'),
  msg('That room is full.'),
]

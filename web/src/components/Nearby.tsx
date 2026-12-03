import { type CSSProperties, useEffect, useState } from 'react'
import { formatBytes, isolate, speedAndRoute } from '../lib/bytes'
import { type DeviceKind, deviceType } from '../lib/nearby/identity'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { droppedFiles } from '../lib/transfer/paths'
import { pickDocuments } from '../lib/transfer/pick'
import { isNear, type OutgoingView } from '../pages/useNearby'
import type { DirectFix } from '../lib/nearby/session'
import { Icon } from './Icon'
import { Pip } from './Pip'
import { comma, num, t } from '../lib/i18n'

interface StripProps {
  peers: NearbyPeer[]
  outgoing: Record<string, OutgoingView>
  onFiles(peerId: string, files: File[]): void
  onMessage(peer: NearbyPeer): void
  /** Stop what's being sent to this device. */
  onCancel(peerId: string): void
  /** Try again for a direct path, for the transfer with this id. */
  onRetry?(sid: string): Promise<boolean>
  /** Allow the camera, so later connections can go directly. */
  onAllow?(): Promise<boolean>
}

export function NearbyStrip({ peers, outgoing, onFiles, onMessage, onCancel, onRetry, onAllow }: StripProps) {
  // A transfer to a device on the same network that isn't going straight there.
  const detour = peers.find((p) => {
    const status = outgoing[p.id]
    return isNear(p) && status?.phase === 'sending' && status.route !== undefined && status.route !== 'local'
  })
  return (
    <section className="nearby" aria-labelledby="nearby-title">
      <h2 id="nearby-title" className="visually-hidden">
        {t('Devices you can send to')}
      </h2>
      <ul className="devices">
        {peers.map((peer) => (
          <DeviceTile
            key={peer.id}
            peer={peer}
            status={outgoing[peer.id]}
            onFiles={(files) => onFiles(peer.id, files)}
            onMessage={() => onMessage(peer)}
            onCancel={() => onCancel(peer.id)}
          />
        ))}
      </ul>
      {detour && (
        <Detour
          key={outgoing[detour.id].sid}
          name={detour.name}
          route={outgoing[detour.id].route}
          fix={outgoing[detour.id].fix}
          onRetry={onRetry && (() => onRetry(outgoing[detour.id].sid))}
          onAllow={onAllow}
        />
      )}
    </section>
  )
}

/**
 * A transfer between two devices on one network that isn't going straight
 * across it: their browsers found no way there, so it goes out and back.
 * When this device hid its local addresses, it offers what could help:
 * trying again with them now (fix "retry"), or allowing the camera so the
 * next connections show them (fix "allow"; see DirectFix).
 */
export function Detour({
  name,
  route,
  fix,
  onRetry,
  onAllow,
}: {
  name: string
  route?: 'local' | 'internet' | 'relay'
  fix?: DirectFix
  onRetry?: () => Promise<boolean>
  onAllow?: () => Promise<boolean>
}) {
  const [retry, setRetry] = useState<'idle' | 'asking' | 'trying' | 'refused'>('idle')
  // Once allowed, the offer goes (nothing is hidden any more), and this says so.
  const [allow, setAllow] = useState<'idle' | 'asking' | 'allowed' | 'refused'>('idle')
  // A retry that didn't find a direct way can be tried once more.
  useEffect(() => {
    if (retry !== 'trying') return
    const timer = window.setTimeout(() => setRetry('idle'), 15_000)
    return () => window.clearTimeout(timer)
  }, [retry])
  return (
    <div className="notice detour" role="status">
      <p>
        <strong>{t('Not going directly.')}</strong>{' '}
        {route === 'relay'
          ? t(
              '{name} is on your network, but the two browsers only found a way through the relay: slower, and on a phone’s hotspot it uses mobile data.',
              { name: isolate(name) },
            )
          : t(
              '{name} is on your network, but the two browsers only found a way over the internet: slower, and on a phone’s hotspot it uses mobile data.',
              { name: isolate(name) },
            )}
      </p>
      {((fix === 'allow' && onAllow) || allow !== 'idle') && (
        <div className="detour__retry">
          {allow !== 'allowed' && (
            <button
              className="button"
              disabled={allow === 'asking'}
              onClick={async () => {
                setAllow('asking')
                setAllow((await onAllow?.()) ? 'allowed' : 'refused')
              }}
            >
              {allow === 'asking' ? t('Asking for the camera…') : t('Allow the camera')}
            </button>
          )}
          <p className="detour__hint">
            {allow === 'allowed'
              ? t('Allowed. From the next transfer on, it can go straight across your network.')
              : allow === 'refused'
                ? t('Without the camera, this device can’t show its address on your network.')
                : t(
                    'Allow it once, on both devices, and the next transfer can go straight across your network. The camera turns on for a moment; nothing is recorded.',
                  )}
          </p>
        </div>
      )}
      {fix === 'retry' && onRetry && (
        <div className="detour__retry">
          <button
            className="button"
            disabled={retry === 'asking' || retry === 'trying'}
            onClick={async () => {
              setRetry('asking')
              setRetry((await onRetry()) ? 'trying' : 'refused')
            }}
          >
            {retry === 'asking' ? t('Asking for the camera…') : retry === 'trying' ? t('Trying…') : t('Try a direct connection')}
          </button>
          <p className="detour__hint">
            {retry === 'refused'
              ? t('Without the camera, this device can’t show its address on your network.')
              : retry === 'trying'
                ? t('If they reach each other across your network, this notice goes away.')
                : t(
                    'Your browser shows this device’s address on your network only while the page may use the camera, so it turns on for a moment; nothing is recorded. On a phone’s hotspot, tap it on the device that joined the hotspot.',
                  )}
          </p>
        </div>
      )}
    </div>
  )
}

interface TileProps {
  peer: NearbyPeer
  status?: OutgoingView
  onFiles(files: File[]): void
  onMessage(): void
  onCancel(): void
}

function DeviceTile({ peer, status, onFiles, onMessage, onCancel }: TileProps) {
  const [over, setOver] = useState(false)
  const busy = status !== undefined && ['connecting', 'offered', 'sending'].includes(status.phase)
  const state = over ? 'over' : (status?.phase ?? 'idle')

  return (
    <li
      className={`device device--${state}`}
      onDragEnter={(e) => {
        e.preventDefault()
        if (!busy) setOver(true)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        void droppedFiles(e.dataTransfer).then((files) => {
          if (!busy && files.length) onFiles(files)
        })
      }}
    >
      <label className="device__pick" aria-disabled={busy}>
        <input
          id={pickId(peer.id)}
          className="visually-hidden"
          type="file"
          multiple
          disabled={busy}
          aria-label={t('Send files to {name}', { name: peer.name })}
          onClick={(e) =>
            pickDocuments(e, (files) => {
              if (!busy) onFiles(files)
            })
          }
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length) onFiles(files)
          }}
        />
        <span className={`device__avatar device__avatar--${hue(peer.id)}`}>
          <DeviceGlyph kind={peer.device} />
        </span>
        <span className="device__name" dir="auto">
          {peer.name}
        </span>
        <span className="device__type">{deviceType(peer.device, peer.platform)}</span>
        <span className="device__status">
          {describe(peer, status)}
          {status?.phase === 'offered' && status.code && (
            <>
              {' '}
              <span className="device__code">{status.code}</span>
            </>
          )}
        </span>
      </label>
      {/* While something is on its way there, the same button stops it (and keeps the focus). */}
      <button
        className="device__message"
        onClick={busy ? onCancel : onMessage}
        aria-label={
          busy ? t('Cancel sending to {name}', { name: peer.name }) : t('Send a message to {name}', { name: peer.name })
        }
      >
        <Icon name={busy ? 'stop' : 'message'} />
        <span>{busy ? t('Cancel') : t('Message')}</span>
      </button>
      {status?.phase === 'sending' && (
        <progress className="meter" max={status.total || 1} value={status.confirmed} aria-label={t('Progress to {name}', { name: peer.name })} />
      )}
    </li>
  )
}

const pickId = (peerId: string) => `pick-${peerId}`

// Where devices sit around you on the radar, as % of its width and height.
const SLOTS: [number, number][] = [
  [23, 27],
  [77, 31],
  [72, 76],
  [27, 74],
  [50, 13],
  [90, 55],
]

interface RadarProps {
  peers: NearbyPeer[]
  outgoing: Record<string, OutgoingView>
  onFiles(peerId: string, files: File[]): void
}

/**
 * You in the middle, the devices around you. A picture of the list below it:
 * tapping a device opens the same file picker as its row (screen readers and
 * keyboards use the list), and files can be dropped on it.
 */
export function Radar({ peers, outgoing, onFiles }: RadarProps) {
  const shown = peers.slice(0, SLOTS.length)
  return (
    <div className="radar" aria-hidden="true">
      <span className="radar__wave radar__wave--1" />
      <span className="radar__wave radar__wave--2" />
      <span className="radar__wave radar__wave--3" />
      <span className="radar__wave radar__wave--4" />
      <span className="radar__wave radar__wave--5" />
      <span className="radar__me">
        <Pip mood={peers.length ? 'happy' : 'look'} size={40} />
      </span>
      <span className="radar__me-label">{t('You')}</span>
      {shown.map((peer, i) => (
        <RadarPeer key={peer.id} peer={peer} status={outgoing[peer.id]} slot={SLOTS[i]} onFiles={(files) => onFiles(peer.id, files)} />
      ))}
      {peers.length > shown.length && <span className="radar__more">+{num(peers.length - shown.length)}</span>}
    </div>
  )
}

function RadarPeer({
  peer,
  status,
  slot,
  onFiles,
}: {
  peer: NearbyPeer
  status?: OutgoingView
  slot: [number, number]
  onFiles(files: File[]): void
}) {
  const [over, setOver] = useState(false)
  const busy = status !== undefined && ['connecting', 'offered', 'sending'].includes(status.phase)
  const state = over ? 'over' : (status?.phase ?? 'idle')
  const progress = status?.phase === 'sending' && status.total ? Math.floor((status.confirmed / status.total) * 100) : 0
  const style = { '--x': `${slot[0]}%`, '--y': `${slot[1]}%`, '--p': progress } as CSSProperties
  return (
    <span
      className={`radar__peer radar__peer--${state}`}
      style={style}
      onClick={() => {
        if (!busy) document.getElementById(pickId(peer.id))?.click()
      }}
      onDragEnter={(e) => {
        e.preventDefault()
        if (!busy) setOver(true)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        void droppedFiles(e.dataTransfer).then((files) => {
          if (!busy && files.length) onFiles(files)
        })
      }}
    >
      <span className={`radar__avatar device__avatar--${hue(peer.id)}`}>
        <DeviceGlyph kind={peer.device} />
        {status?.phase === 'delivered' && (
          <span className="radar__badge radar__badge--done">
            <Icon name="check" />
          </span>
        )}
      </span>
      <span className="radar__name" dir="auto">
        {peer.name}
      </span>
      <span className="radar__type">{deviceType(peer.device, peer.platform)}</span>
    </span>
  )
}

/** A stable colour (1-4) per device, so a device keeps its colour while you use it. */
function hue(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return (h % 4) + 1
}

function describe(peer: NearbyPeer, status?: OutgoingView): string {
  if (status) {
    // The connection dropped mid-transfer and is being brought back.
    if (status.reconnecting && (status.phase === 'offered' || status.phase === 'sending')) return t('Reconnecting…')
    switch (status.phase) {
      case 'connecting':
        return t('Connecting…')
      case 'offered':
        return status.isText ? t('Sending, code') : t('Waiting for them to accept, code')
      case 'sending': {
        const pct = status.total ? Math.floor((status.confirmed / status.total) * 100) : 100
        return (
          t('Sending {percent}%, {done} of {total}', {
            percent: pct,
            done: formatBytes(status.confirmed),
            total: formatBytes(status.total),
          }) + speedAndRoute(status.rate, status.route, status.total - (status.arrived ?? status.confirmed))
        )
      }
      case 'delivered':
        return status.isText ? t('Message delivered') : t('Sent')
      case 'declined':
        return t('They declined')
      case 'failed':
        if (status.error === 'too-large') return t('Too many files at once. Zip them first.')
        // Connected and verified, then it ended: they cancelled, or the connection broke.
        return status.code ? t('Stopped before it finished.') : t('Couldn’t connect. Try again.')
    }
  }
  const via = peer.via.map((v) =>
    v === 'network'
      ? t('On this network')
      : v === 'paired'
        ? t('Paired')
        : v === 'offline'
          ? // Scanned codes connect two devices any way they can; say so when it isn't the local way.
            peer.route === 'internet'
            ? t('Connected over the internet')
            : t('Connected offline')
          : t('Room {room}', { room: peer.room ?? '' }),
  )
  return via.join(comma())
}

export function DeviceGlyph({ kind }: { kind: DeviceKind }) {
  return (
    <svg className="device__glyph" viewBox="0 0 48 48" aria-hidden="true">
      {kind === 'mobile' && (
        <>
          <rect x="15" y="6" width="18" height="36" rx="3.5" />
          <path d="M21 37h6" />
        </>
      )}
      {kind === 'tablet' && (
        <>
          <rect x="9" y="7" width="30" height="34" rx="3.5" />
          <path d="M21 36h6" />
        </>
      )}
      {kind === 'desktop' && (
        <>
          <rect x="7" y="10" width="34" height="22" rx="2.5" />
          <path d="M3 38h42M18 32l-2 6M30 32l2 6" />
        </>
      )}
    </svg>
  )
}

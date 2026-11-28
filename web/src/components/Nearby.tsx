import { type DragEvent, useState } from 'react'
import { formatBytes } from '../lib/bytes'
import type { DeviceKind } from '../lib/nearby/identity'
import type { NearbyPeer } from '../lib/nearby/lobby'
import type { OutgoingView } from '../pages/useNearby'

/** Files from a drop, leaving out folders (which arrive as empty, unreadable entries). */
export function droppedFiles(e: DragEvent): File[] {
  const items = Array.from(e.dataTransfer.items ?? [])
  if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
    return items
      .filter((item) => item.kind === 'file' && !item.webkitGetAsEntry()?.isDirectory)
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null)
  }
  return Array.from(e.dataTransfer.files)
}

interface StripProps {
  peers: NearbyPeer[]
  outgoing: Record<string, OutgoingView>
  onFiles(peerId: string, files: File[]): void
  onMessage(peer: NearbyPeer): void
}

export function NearbyStrip({ peers, outgoing, onFiles, onMessage }: StripProps) {
  return (
    <section className="nearby" aria-labelledby="nearby-title">
      <h2 id="nearby-title" className="visually-hidden">
        Devices you can send to
      </h2>
      <ul className="devices">
        {peers.map((peer) => (
          <DeviceTile
            key={peer.id}
            peer={peer}
            status={outgoing[peer.id]}
            onFiles={(files) => onFiles(peer.id, files)}
            onMessage={() => onMessage(peer)}
          />
        ))}
      </ul>
    </section>
  )
}

interface TileProps {
  peer: NearbyPeer
  status?: OutgoingView
  onFiles(files: File[]): void
  onMessage(): void
}

function DeviceTile({ peer, status, onFiles, onMessage }: TileProps) {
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
        const files = droppedFiles(e)
        if (!busy && files.length) onFiles(files)
      }}
    >
      <label className="device__pick" aria-disabled={busy}>
        <input
          className="visually-hidden"
          type="file"
          multiple
          disabled={busy}
          aria-label={`Send files to ${peer.name}`}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length) onFiles(files)
          }}
        />
        <span className={`device__avatar device__avatar--${hue(peer.id)}`}>
          <DeviceGlyph kind={peer.device} />
        </span>
        <span className="device__name">{peer.name}</span>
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
      {status?.phase === 'sending' && (
        <progress className="meter" max={status.total || 1} value={status.confirmed} aria-label={`Progress to ${peer.name}`} />
      )}
      <button className="device__message" onClick={onMessage} disabled={busy}>
        Send a message
      </button>
    </li>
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
    switch (status.phase) {
      case 'connecting':
        return 'Connecting…'
      case 'offered':
        return status.isText ? 'Sending, code' : 'Waiting for them to accept, code'
      case 'sending': {
        const pct = status.total ? Math.floor((status.confirmed / status.total) * 100) : 100
        return `Sending ${pct}%, ${formatBytes(status.confirmed)} of ${formatBytes(status.total)}`
      }
      case 'delivered':
        return status.isText ? 'Message delivered' : 'Sent'
      case 'declined':
        return 'They declined'
      case 'failed':
        return status.error === 'too-large'
          ? 'Too many files at once. Zip them first.'
          : 'Couldn’t connect. Try again.'
    }
  }
  const via = peer.via.map((v) => (v === 'network' ? 'On this network' : v === 'paired' ? 'Paired' : `Room ${peer.room}`))
  return via.join(', ')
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

import { useState } from 'react'
import { formatBytes } from '../lib/bytes'
import type { PeerState } from '../lib/link/sender'
import type { ShareState } from './useShare'

interface Props {
  share: ShareState
  onStop(): void
}

export function SharePanel({ share, onStop }: Props) {
  const { url, peers, error } = share
  const [copied, setCopied] = useState(false)

  if (error) {
    return (
      <section className="panel card">
        <p className="notice notice--alert">{error}</p>
        <button className="button" onClick={onStop}>
          Choose a file again
        </button>
      </section>
    )
  }

  if (!url) {
    return (
      <section className="panel card">
        <p className="notice">Creating your link…</p>
      </section>
    )
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      document.querySelector<HTMLInputElement>('.link-field')?.select()
    }
  }

  return (
    <section className="panel card">
      <h2 className="panel__title">
        <span className="hero__thin">Your link is</span> <span className="hero__bold">live</span>
      </h2>
      <div className="link-row">
        <input
          className="link-field"
          readOnly
          value={url}
          aria-label="Share link"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button className="button" onClick={copy}>
          {copied ? 'Copied' : 'Copy link'}
        </button>
        {typeof navigator.share === 'function' && (
          <button className="button button--quiet" onClick={() => navigator.share({ url }).catch(() => {})}>
            Share
          </button>
        )}
      </div>
      <p className="notice notice--icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
        Anyone with this link can download the files while yourfile.here stays open on this device.
      </p>

      <h3 className="panel__heading">Recipients</h3>
      {peers.length === 0 ? (
        <p className="muted">No one has opened the link yet.</p>
      ) : (
        <ul className="recipients">
          {peers.map((peer) => (
            <Recipient key={peer.id} peer={peer} />
          ))}
        </ul>
      )}

      <button className="button button--quiet" onClick={onStop}>
        Stop sharing
      </button>
    </section>
  )
}

const LABELS: Record<PeerState['phase'], string> = {
  connecting: 'Connecting…',
  waiting: 'Connected, waiting for them to save',
  sending: 'Sending',
  delivered: 'Delivered',
  failed: 'Connection failed',
  left: 'Left before it finished',
}

function Recipient({ peer }: { peer: PeerState }) {
  const number = peer.id.replace(/\D/g, '')
  const percent = peer.total > 0 ? Math.floor((peer.confirmed / peer.total) * 100) : 100
  return (
    <li className={`recipient recipient--${peer.phase}`}>
      <span className="recipient__avatar" aria-hidden="true">
        {number}
      </span>
      <span className="recipient__name">Recipient {number}</span>
      <span className="recipient__status">
        {LABELS[peer.phase]}
        {peer.phase === 'sending' && ` ${percent}%, ${formatBytes(peer.confirmed)} of ${formatBytes(peer.total)}`}
      </span>
      {peer.phase === 'sending' && (
        <progress className="meter" max={peer.total || 1} value={peer.confirmed} aria-label={`Recipient ${number} progress`} />
      )}
    </li>
  )
}

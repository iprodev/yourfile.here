import { useState } from 'react'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import { QrCode } from '../components/QrCode'
import { formatBytes, speedAndRoute } from '../lib/bytes'
import type { PeerState } from '../lib/link/sender'
import { isolate } from '../lib/bytes'
import { type FileEntry, totalSize } from '../lib/transfer/protocol'
import type { SendingTo, ShareState } from './useShare'

interface Props {
  share: ShareState
  files: FileEntry[]
  /** A message, sent instead of files. */
  text?: string
  onStop(): void
}

const LISTED = 6

/** A live link: the card that is the link, what you can do with it, and who has opened it. */
export function SharePanel({ share, files, text, onStop }: Props) {
  const { url, peers, error, reconnecting } = share
  const [copied, setCopied] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const [amount, unit] = formatBytes(totalSize(files)).split(' ')
  const single = files.length === 1

  if (error) {
    return (
      <section className="block">
        <p className="notice notice--alert">{error}</p>
        <button className="button" onClick={onStop}>
          Choose a file again
        </button>
      </section>
    )
  }

  const copy = async () => {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      document.querySelector<HTMLInputElement>('.link-field')?.select()
    }
  }

  return (
    <>
      <section className="link-card" aria-labelledby="link-title">
        <div className="link-card__top">
          <h1 className="link-card__state" id="link-title">
            {url && !reconnecting && <span className="live__dot" aria-hidden="true" />}
            {reconnecting ? 'Reconnecting…' : url ? 'Your link is live' : 'Creating your link…'}
          </h1>
          <span>{files.length === 0 ? 'Text' : single ? '1 file' : `${files.length} files`}</span>
        </div>
        {files.length === 0 ? (
          <p className="link-card__text" dir="auto">
            {text}
          </p>
        ) : (
          <>
            <p className="link-card__size">
              {amount}
              <span> {unit}</span>
            </p>
            <p className="link-card__name" dir="auto">
              {single ? files[0].name : `${isolate(files[0].name)} and ${files.length - 1} more`}
            </p>
          </>
        )}
      </section>

      {reconnecting && (
        <p className="notice notice--alert" role="status">
          The connection to the server dropped. The link stays the same: anyone who opens it now waits until this
          device is back online, and transfers already running carry on.
        </p>
      )}

      {url && (
        <input
          className="link-field"
          readOnly
          value={url}
          aria-label="Share link"
          onFocus={(e) => e.currentTarget.select()}
        />
      )}

      <div className="tiles">
        <button className="tile tile--peach" onClick={copy} disabled={!url}>
          <span className="tile__icon">
            <Icon name={copied ? 'check' : 'copy'} />
          </span>
          <span className="tile__label">{copied ? 'Copied' : 'Copy link'}</span>
        </button>
        {typeof navigator.share === 'function' && (
          <button className="tile tile--mint" onClick={() => url && navigator.share({ url }).catch(() => {})} disabled={!url}>
            <span className="tile__icon">
              <Icon name="share" />
            </span>
            <span className="tile__label">Share</span>
          </button>
        )}
        <button className="tile tile--lime" onClick={() => setShowQr(true)} disabled={!url}>
          <span className="tile__icon">
            <Icon name="qr" />
          </span>
          <span className="tile__label">QR code</span>
        </button>
        <button className="tile tile--grey" onClick={onStop}>
          <span className="tile__icon">
            <Icon name="stop" />
          </span>
          <span className="tile__label">Stop sharing</span>
        </button>
      </div>

      <p className="notice notice--box">
        <Icon name="clock" />
        {files.length === 0
          ? 'Anyone with this link can read the text while yourfile.here stays open on this device.'
          : 'Anyone with this link can download the files while yourfile.here stays open on this device.'}
      </p>

      <section className="block" aria-labelledby="recipients-title">
        <div className="block__head">
          <h2 className="block__title" id="recipients-title">
            Recipients
          </h2>
          {peers.length > 0 && <span className="block__aside">{peers.length === 1 ? '1 opened the link' : `${peers.length} opened the link`}</span>}
        </div>
        {peers.length === 0 ? (
          <p className="muted">No one has opened the link yet.</p>
        ) : (
          <ul className="rows recipients">
            {peers.map((peer) => (
              <Recipient key={peer.id} peer={peer} />
            ))}
          </ul>
        )}
      </section>

      {files.length > 1 && (
        <section className="block" aria-labelledby="files-title">
          <h2 className="block__title" id="files-title">
            Files
          </h2>
          <ul className="rows">
            {files.slice(0, LISTED).map((f, i) => (
              <li key={i} className="row">
                <span className="row__icon row__icon--soft">
                  <Icon name="file" />
                </span>
                <span className="row__text">
                  <span className="row__title" dir="auto">
                    {f.name}
                  </span>
                </span>
                <span className="row__value">{formatBytes(f.size)}</span>
              </li>
            ))}
            {files.length > LISTED && <li className="muted">and {files.length - LISTED} more</li>}
          </ul>
        </section>
      )}

      <Modal open={showQr && url !== null} title={files.length === 0 ? 'Scan to get the text' : 'Scan to get the files'} onClose={() => setShowQr(false)} className="link-qr">
        {url && <QrCode text={url} label="QR code of the link" />}
        <p className="muted offline__center">
          {files.length === 0
            ? 'Point the other phone’s camera at this code. It opens the link, key included, so show it only to people who should read the text.'
            : 'Point the other phone’s camera at this code. It opens the link, key included, so show it only to people who should get the files.'}
        </p>
        <div className="modal__actions">
          <button className="button" onClick={() => setShowQr(false)}>
            Done
          </button>
        </div>
      </Modal>
    </>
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

function Recipient({ peer }: { peer: SendingTo }) {
  const number = peer.id.replace(/\D/g, '')
  const percent = peer.total > 0 ? Math.floor((peer.confirmed / peer.total) * 100) : 100
  const icon = peer.phase === 'delivered' ? 'check' : 'download'
  return (
    <li className={`row recipient recipient--${peer.phase}`}>
      <span className="row__icon" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="row__text">
        <span className="row__title recipient__name">Recipient {number}</span>
        <span className="row__sub recipient__status">
          {peer.reconnecting && (peer.phase === 'sending' || peer.phase === 'waiting')
            ? 'Reconnecting…'
            : LABELS[peer.phase]}
          {peer.phase === 'sending' &&
            !peer.reconnecting &&
            ` ${percent}%, ${formatBytes(peer.confirmed)} of ${formatBytes(peer.total)}${speedAndRoute(peer.rate, undefined, peer.total - peer.confirmed)}`}
        </span>
        {peer.phase === 'sending' && (
          <progress className="meter" max={peer.total || 1} value={peer.confirmed} aria-label={`Recipient ${number} progress`} />
        )}
      </span>
    </li>
  )
}

import { useState } from 'react'
import { Icon } from '../components/Icon'
import { Modal } from '../components/Modal'
import { QrCode } from '../components/QrCode'
import { formatBytes, sizeParts, speedAndRoute } from '../lib/bytes'
import { msg, t } from '../lib/i18n'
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
  const [amount, unit] = sizeParts(totalSize(files))
  const single = files.length === 1

  if (error) {
    return (
      <section className="block">
        <p className="notice notice--alert">{error}</p>
        <button className="button" onClick={onStop}>
          {t('Choose a file again')}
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
            {reconnecting ? t('Reconnecting…') : url ? t('Your link is live') : t('Creating your link…')}
          </h1>
          <span>{files.length === 0 ? t('Text') : single ? t('1 file') : t('{n} files', { n: files.length })}</span>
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
              {single ? files[0].name : t('{name} and {n} more', { name: isolate(files[0].name), n: files.length - 1 })}
            </p>
          </>
        )}
      </section>

      {reconnecting && (
        <p className="notice notice--alert" role="status">
          {t(
            'The connection to the server dropped. The link stays the same: anyone who opens it now waits until this device is back online, and transfers already running carry on.',
          )}
        </p>
      )}

      {url && (
        <input
          className="link-field"
          readOnly
          value={url}
          aria-label={t('Share link')}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}

      <div className="tiles">
        <button className="tile tile--peach" onClick={copy} disabled={!url}>
          <span className="tile__icon">
            <Icon name={copied ? 'check' : 'copy'} />
          </span>
          <span className="tile__label">{copied ? t('Copied') : t('Copy link')}</span>
        </button>
        {typeof navigator.share === 'function' && (
          <button className="tile tile--mint" onClick={() => url && navigator.share({ url }).catch(() => {})} disabled={!url}>
            <span className="tile__icon">
              <Icon name="share" />
            </span>
            <span className="tile__label">{t('Share')}</span>
          </button>
        )}
        <button className="tile tile--lime" onClick={() => setShowQr(true)} disabled={!url}>
          <span className="tile__icon">
            <Icon name="qr" />
          </span>
          <span className="tile__label">{t('QR code')}</span>
        </button>
        <button className="tile tile--grey" onClick={onStop}>
          <span className="tile__icon">
            <Icon name="stop" />
          </span>
          <span className="tile__label">{t('Stop sharing')}</span>
        </button>
      </div>

      <p className="notice notice--box">
        <Icon name="clock" />
        {files.length === 0
          ? t('Anyone with this link can read the text while yourfile.here stays open on this device.')
          : t('Anyone with this link can download the files while yourfile.here stays open on this device.')}
      </p>

      <section className="block" aria-labelledby="recipients-title">
        <div className="block__head">
          <h2 className="block__title" id="recipients-title">
            {t('Recipients')}
          </h2>
          {peers.length > 0 && (
            <span className="block__aside">
              {peers.length === 1 ? t('1 opened the link') : t('{n} opened the link', { n: peers.length })}
            </span>
          )}
        </div>
        {peers.length === 0 ? (
          <p className="muted">{t('No one has opened the link yet.')}</p>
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
            {t('Files')}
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
            {files.length > LISTED && <li className="muted">{t('and {n} more', { n: files.length - LISTED })}</li>}
          </ul>
        </section>
      )}

      <Modal open={showQr && url !== null} title={files.length === 0 ? t('Scan to get the text') : t('Scan to get the files')} onClose={() => setShowQr(false)} className="link-qr">
        {url && <QrCode text={url} label={t('QR code of the link')} />}
        <p className="muted offline__center">
          {files.length === 0
            ? t(
                'Point the other phone’s camera at this code. It opens the link, key included, so show it only to people who should read the text.',
              )
            : t(
                'Point the other phone’s camera at this code. It opens the link, key included, so show it only to people who should get the files.',
              )}
        </p>
        <div className="modal__actions">
          <button className="button" onClick={() => setShowQr(false)}>
            {t('Done')}
          </button>
        </div>
      </Modal>
    </>
  )
}

const LABELS: Record<PeerState['phase'], string> = {
  connecting: msg('Connecting…'),
  waiting: msg('Connected, waiting for them to save'),
  sending: msg('Sending'),
  delivered: msg('Delivered'),
  failed: msg('Connection failed'),
  left: msg('Left before it finished'),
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
        <span className="row__title recipient__name">{t('Recipient {number}', { number: Number(number) })}</span>
        <span className="row__sub recipient__status">
          {peer.reconnecting && (peer.phase === 'sending' || peer.phase === 'waiting')
            ? t('Reconnecting…')
            : t(LABELS[peer.phase])}
          {peer.phase === 'sending' &&
            !peer.reconnecting &&
            ` ${t('{percent}%, {done} of {total}', { percent, done: formatBytes(peer.confirmed), total: formatBytes(peer.total) })}${speedAndRoute(peer.rate, undefined, peer.total - peer.confirmed)}`}
        </span>
        {peer.phase === 'sending' && (
          <progress className="meter" max={peer.total || 1} value={peer.confirmed} aria-label={t('Recipient {number} progress', { number: Number(number) })} />
        )}
      </span>
    </li>
  )
}

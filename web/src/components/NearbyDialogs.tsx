import { useEffect, useState } from 'react'
import { formatBytes, isolate, speedAndRoute } from '../lib/bytes'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { MAX_TEXT_CHARS, totalSize } from '../lib/transfer/protocol'
import { canStreamToDisk } from '../lib/transfer/sinks'
import type { IncomingView, Nearby } from '../pages/useNearby'
import { Modal } from './Modal'
import { Detour } from './Nearby'
import { Pip } from './Pip'
import { ReceivedSheet } from './Received'
import { t } from '../lib/i18n'

const LISTED = 5
const MEMORY_WARNING_BYTES = 2 * 1024 ** 3

function CodeLine({ code, other }: { code: string; other: string }) {
  return (
    <div className="code-line">
      <p className="code-line__label">{t('Does {name}’s screen show the same code?', { name: isolate(other) })}</p>
      <p className="code" aria-label={t('Code {code}', { code })}>
        {code}
      </p>
      <p className="code-line__label">{t('If the codes differ, decline.')}</p>
    </div>
  )
}

export function IncomingDialog({ request, nearby }: { request: IncomingView | null; nearby: Nearby }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [request?.sid])
  if (!request) return <Modal open={false} title="" onClose={() => {}} children={null} />

  const { offer, phase, from } = request
  const files = offer.files
  const total = totalSize(files)

  if (phase === 'message') {
    return (
      <Modal
        open
        title={t('Message from {name}', { name: isolate(from) })}
        onClose={nearby.dismiss}
        className="incoming"
        icon={<Pip mood="happy" size={58} />}
      >
        <pre className="message" dir="auto">
          {offer.text}
        </pre>
        <CodeLine code={request.code} other={from} />
        <div className="modal__actions">
          <button className="button button--quiet" onClick={nearby.dismiss}>
            {t('Close')}
          </button>
          <button
            className="button"
            onClick={async () => {
              await navigator.clipboard.writeText(offer.text ?? '').catch(() => {})
              setCopied(true)
            }}
          >
            {copied ? t('Copied') : t('Copy text')}
          </button>
        </div>
      </Modal>
    )
  }

  // Done: a sheet of its own, with the files to look at and keep.
  if (phase === 'done' && request.result) {
    const count = request.result.files.length || files.length
    return (
      <ReceivedSheet
        open
        title={request.result.saved ? t('Saved.') : count === 1 ? t('Your file is here.') : t('Your {n} files are here.', { n: count })}
        from={from}
        result={request.result}
        onClose={nearby.dismiss}
      />
    )
  }

  const title =
    phase === 'done'
      ? t('Saved.')
      : phase === 'failed'
        ? t('The transfer stopped.')
        : request.auto
          ? t('Receiving from {name}', { name: isolate(from) })
          : files.length === 1
          ? t('{name} wants to send you a file', { name: isolate(from) })
          : t('{name} wants to send you {n} files', { name: isolate(from), n: files.length })

  return (
    <Modal
      open
      title={title}
      onClose={phase === 'asking' ? nearby.decline : nearby.dismiss}
      // With a keyboard: Enter takes it (a key press lets it ask where to save,
      // as a click does), Escape declines.
      onEnter={phase === 'asking' ? () => void nearby.accept() : undefined}
      dismissible={phase !== 'saving'}
      className="incoming"
      icon={<Pip mood={phase === 'failed' ? 'sad' : phase === 'done' ? 'happy' : 'wave'} size={58} />}
    >
      <ul className="file-list">
        {files.slice(0, LISTED).map((f, i) => (
          <li key={i}>
            <span className="file-list__name" dir="auto">
              {f.name}
            </span>
            <span className="file-list__size">{formatBytes(f.size)}</span>
          </li>
        ))}
        {files.length > LISTED && <li className="muted">{t('and {n} more', { n: files.length - LISTED })}</li>}
      </ul>
      {files.length > 1 && <p className="muted">{t('{size} in total', { size: formatBytes(total) })}</p>}

      {phase === 'asking' && (
        <>
          <CodeLine code={request.code} other={from} />
          {!canStreamToDisk(files) && total > MEMORY_WARNING_BYTES && (
            <p className="notice">
              {t(
                'This browser keeps everything in memory until it’s saved. For this much data, Chrome or Edge save straight to disk.',
              )}
            </p>
          )}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={nearby.decline}>
              {t('Decline')}
            </button>
            <button className="button" onClick={() => void nearby.accept()}>
              {!canStreamToDisk(files)
                ? t('Accept')
                : files.length === 1
                  ? t('Save file')
                  : t('Save {n} files', { n: files.length })}
            </button>
          </div>
        </>
      )}

      {phase === 'saving' && (
        <>
          <progress className="meter" max={total || 1} value={request.received} aria-label={t('Download progress')} />
          <p className="notice">
            {t('{percent}%, {done} of {total}', {
              percent: total ? Math.floor((request.received / total) * 100) : 100,
              done: formatBytes(request.received),
              total: formatBytes(total),
            })}
            {speedAndRoute(request.rate, request.route, total - (request.arrived ?? request.received))}
          </p>
          {request.reconnecting && (
            <p className="notice" role="status">
              {t('The connection dropped. Reconnecting… It carries on where it stopped.')}
            </p>
          )}
          {request.near && request.route && request.route !== 'local' && (
            <Detour
              name={request.from}
              route={request.route}
              fix={request.fix}
              onRetry={() => nearby.retryDirect(request.sid)}
              onAllow={nearby.allowDirect}
            />
          )}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={nearby.dismiss}>
              {t('Cancel')}
            </button>
          </div>
        </>
      )}

      {phase === 'done' && (
        <>
          <p className="notice">
            {request.mode === 'memory' && files.length > 1
              ? t('Your browser saved them as one ZIP file.')
              : t('Straight from their device to yours, nothing kept anywhere else.')}
          </p>
          <div className="modal__actions">
            <button className="button" onClick={nearby.dismiss}>
              {t('Close')}
            </button>
          </div>
        </>
      )}

      {phase === 'failed' && (
        <>
          <p className="notice notice--alert">
            {request.error === 'tampered'
              ? t('The connection didn’t verify, so nothing was saved.')
              : request.error === 'stopped'
                ? t('{name} stopped sending before the files finished.', { name: isolate(from) })
                : t('The connection to {name} dropped before the files finished.', { name: isolate(from) })}
          </p>
          <div className="modal__actions">
            <button className="button" onClick={nearby.dismiss}>
              {t('Close')}
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

export function MessageComposer({
  peer,
  initialText = '',
  onSend,
  onClose,
}: {
  peer: NearbyPeer | null
  initialText?: string
  onSend(text: string): void
  onClose(): void
}) {
  const [text, setText] = useState(initialText)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setText(initialText), [peer?.id])
  return (
    <Modal open={peer !== null} title={t('Message to {name}', { name: isolate(peer?.name ?? '') })} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) onSend(text)
        }}
      >
        <textarea
          dir="auto"
          className="field field--area"
          value={text}
          maxLength={MAX_TEXT_CHARS}
          rows={6}
          autoFocus
          aria-label={t('Message')}
          placeholder={t('Type or paste text, a link, a code…')}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="modal__actions">
          <button type="button" className="button button--quiet" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="button" disabled={!text.trim()}>
            {t('Send')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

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

const LISTED = 5
const MEMORY_WARNING_BYTES = 2 * 1024 ** 3

function CodeLine({ code, other }: { code: string; other: string }) {
  return (
    <div className="code-line">
      <p className="code-line__label">Does {other}’s screen show the same code?</p>
      <p className="code" aria-label={`Code ${code}`}>
        {code}
      </p>
      <p className="code-line__label">If the codes differ, decline.</p>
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
        title={`Message from ${isolate(from)}`}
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
            Close
          </button>
          <button
            className="button"
            onClick={async () => {
              await navigator.clipboard.writeText(offer.text ?? '').catch(() => {})
              setCopied(true)
            }}
          >
            {copied ? 'Copied' : 'Copy text'}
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
        title={request.result.saved ? 'Saved.' : count === 1 ? 'Your file is here.' : `Your ${count} files are here.`}
        from={from}
        result={request.result}
        onClose={nearby.dismiss}
      />
    )
  }

  const title =
    phase === 'done'
      ? 'Saved.'
      : phase === 'failed'
        ? 'The transfer stopped.'
        : `${isolate(from)} wants to send you ${files.length === 1 ? 'a file' : `${files.length} files`}`

  return (
    <Modal
      open
      title={title}
      onClose={phase === 'asking' ? nearby.decline : nearby.dismiss}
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
        {files.length > LISTED && <li className="muted">and {files.length - LISTED} more</li>}
      </ul>
      {files.length > 1 && <p className="muted">{formatBytes(total)} in total</p>}

      {phase === 'asking' && (
        <>
          <CodeLine code={request.code} other={from} />
          {!canStreamToDisk(files) && total > MEMORY_WARNING_BYTES && (
            <p className="notice">
              This browser keeps everything in memory until it’s saved. For this much data, Chrome or Edge save
              straight to disk.
            </p>
          )}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={nearby.decline}>
              Decline
            </button>
            <button className="button" onClick={() => void nearby.accept()}>
              {!canStreamToDisk(files) ? 'Accept' : files.length === 1 ? 'Save file' : `Save ${files.length} files`}
            </button>
          </div>
        </>
      )}

      {phase === 'saving' && (
        <>
          <progress className="meter" max={total || 1} value={request.received} aria-label="Download progress" />
          <p className="notice">
            {total ? Math.floor((request.received / total) * 100) : 100}%, {formatBytes(request.received)} of{' '}
            {formatBytes(total)}
            {speedAndRoute(request.rate, request.route, total - request.received)}
          </p>
          {request.reconnecting && (
            <p className="notice" role="status">
              The connection dropped. Reconnecting… It carries on where it stopped.
            </p>
          )}
          {request.near && request.route && request.route !== 'local' && (
            <Detour
              name={request.from}
              route={request.route}
              onRetry={request.canRetry ? () => nearby.retryDirect(request.sid) : undefined}
            />
          )}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={nearby.dismiss}>
              Cancel
            </button>
          </div>
        </>
      )}

      {phase === 'done' && (
        <>
          <p className="notice">
            {request.mode === 'memory' && files.length > 1
              ? 'Your browser saved them as one ZIP file.'
              : 'Straight from their device to yours, nothing kept anywhere else.'}
          </p>
          <div className="modal__actions">
            <button className="button" onClick={nearby.dismiss}>
              Close
            </button>
          </div>
        </>
      )}

      {phase === 'failed' && (
        <>
          <p className="notice notice--alert">
            {request.error === 'tampered'
              ? 'The connection didn’t verify, so nothing was saved.'
              : `The connection to ${isolate(from)} dropped before the files finished.`}
          </p>
          <div className="modal__actions">
            <button className="button" onClick={nearby.dismiss}>
              Close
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
    <Modal open={peer !== null} title={`Message to ${isolate(peer?.name ?? '')}`} onClose={onClose}>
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
          aria-label="Message"
          placeholder="Type or paste text, a link, a code…"
          onChange={(e) => setText(e.target.value)}
        />
        <div className="modal__actions">
          <button type="button" className="button button--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button" disabled={!text.trim()}>
            Send
          </button>
        </div>
      </form>
    </Modal>
  )
}

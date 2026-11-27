import { useEffect, useState } from 'react'
import { formatBytes } from '../lib/bytes'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { MAX_TEXT_CHARS, totalSize } from '../lib/transfer/protocol'
import { canStreamToDisk } from '../lib/transfer/sinks'
import type { IncomingView, Nearby } from '../pages/useNearby'
import { Modal } from './Modal'

const LISTED = 5
const MEMORY_WARNING_BYTES = 2 * 1024 ** 3

function CodeLine({ code, other }: { code: string; other: string }) {
  return (
    <p className="code-line">
      <span className="code" aria-label={`Code ${code}`}>
        {code}
      </span>
      <span>This should match the code on {other}’s screen. If it doesn’t, decline.</span>
    </p>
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
      <Modal open title={`Message from ${from}`} onClose={nearby.dismiss} className="incoming">
        <pre className="message">{offer.text}</pre>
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

  const title =
    phase === 'done'
      ? 'Saved.'
      : phase === 'failed'
        ? 'The transfer stopped.'
        : `${from} wants to send you ${files.length === 1 ? 'a file' : `${files.length} files`}`

  return (
    <Modal open title={title} onClose={phase === 'asking' ? nearby.decline : nearby.dismiss} className="incoming">
      <ul className="file-list">
        {files.slice(0, LISTED).map((f, i) => (
          <li key={i}>
            <span className="file-list__name">{f.name}</span>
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
              {files.length === 1 ? 'Save file' : `Save ${files.length} files`}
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
          </p>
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
              : `The connection to ${from} dropped before the files finished.`}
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
  onSend,
  onClose,
}: {
  peer: NearbyPeer | null
  onSend(text: string): void
  onClose(): void
}) {
  const [text, setText] = useState('')
  useEffect(() => setText(''), [peer?.id])
  return (
    <Modal open={peer !== null} title={`Message to ${peer?.name ?? ''}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) onSend(text)
        }}
      >
        <textarea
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

function useCountdown(until: number | null): string {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!until) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [until])
  if (!until) return ''
  const left = Math.max(0, Math.round((until - now) / 1000))
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
}

export function DeviceDialog({ open, onClose, nearby }: { open: boolean; onClose(): void; nearby: Nearby }) {
  const [name, setName] = useState(nearby.myName)
  const [pairInput, setPairInput] = useState('')
  const [roomInput, setRoomInput] = useState('')
  const countdown = useCountdown(nearby.pairCode?.expiresAt ?? null)

  useEffect(() => {
    if (open) {
      setName(nearby.myName)
      setPairInput('')
      setRoomInput('')
    }
  }, [open, nearby.myName])

  const close = () => {
    if (nearby.pairCode) nearby.cancelPairing()
    onClose()
  }

  return (
    <Modal open={open} title="This device" onClose={close} className="device-dialog">
      <section className="panel-section">
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault()
            nearby.rename(name)
          }}
        >
          <label className="stack stack--tight">
            <span className="label">Name others see</span>
            <input className="field" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="button button--quiet" type="submit" disabled={name.trim() === nearby.myName}>
            Save
          </button>
        </form>
      </section>

      <section className="panel-section">
        <h3 className="panel-section__title">Pair a device</h3>
        <p className="muted">Paired devices see each other on any network, not just this one.</p>
        {nearby.pairCode ? (
          <div className="stack">
            <p className="big-code" aria-label={`Pairing code ${nearby.pairCode.code}`}>
              {nearby.pairCode.code.slice(0, 3)} {nearby.pairCode.code.slice(3)}
            </p>
            <p className="notice">Enter this code on your other device. It expires in {countdown}.</p>
            <button className="button button--quiet" onClick={nearby.cancelPairing}>
              Cancel
            </button>
          </div>
        ) : (
          <div className="stack">
            <button className="button button--quiet" onClick={nearby.startPairing}>
              Show a pairing code
            </button>
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                nearby.joinPairing(pairInput)
                setPairInput('')
              }}
            >
              <label className="stack stack--tight">
                <span className="label">Or enter the code from your other device</span>
                <input
                  className="field field--code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  value={pairInput}
                  onChange={(e) => setPairInput(e.target.value.replace(/[^\d ]/g, ''))}
                />
              </label>
              <button className="button" type="submit" disabled={pairInput.replace(/\D/g, '').length !== 6}>
                Pair
              </button>
            </form>
          </div>
        )}
        {nearby.pairedWith && <p className="notice notice--live">Paired with {nearby.pairedWith}.</p>}
        {nearby.pairError && <p className="notice notice--alert">{nearby.pairError}</p>}
        {nearby.pairings.length > 0 && (
          <ul className="pairings">
            {nearby.pairings.map((p) => (
              <li key={p.key}>
                <span>{p.name}</span>
                <button className="link-button" onClick={() => nearby.unpair(p.key)}>
                  Unpair
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel-section">
        <h3 className="panel-section__title">Temporary room</h3>
        {nearby.room ? (
          <div className="stack">
            <p className="big-code">{nearby.room}</p>
            <p className="notice">
              Anyone who enters this code sees this device until you leave the room or close the tab.
            </p>
            <button className="button button--quiet" onClick={nearby.leaveRoom}>
              Leave room
            </button>
          </div>
        ) : (
          <div className="stack">
            <p className="muted">Everyone in a room sees each other, wherever they are.</p>
            <button className="button button--quiet" onClick={nearby.createRoom}>
              Create a room
            </button>
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                nearby.joinRoom(roomInput)
                setRoomInput('')
              }}
            >
              <label className="stack stack--tight">
                <span className="label">Or join one with its code</span>
                <input
                  className="field field--code"
                  maxLength={5}
                  autoCapitalize="characters"
                  value={roomInput}
                  onChange={(e) => setRoomInput(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
                />
              </label>
              <button className="button" type="submit" disabled={roomInput.length !== 5}>
                Join
              </button>
            </form>
          </div>
        )}
        {nearby.roomError && <p className="notice notice--alert">{nearby.roomError}</p>}
      </section>

      <div className="modal__actions">
        <button className="button" onClick={close}>
          Done
        </button>
      </div>
    </Modal>
  )
}

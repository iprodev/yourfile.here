import { useEffect, useRef, useState } from 'react'
import { isolate } from '../lib/bytes'
import { OfflineCodeError, type OfflineDiagnostics, OfflineLink, codeKind } from '../lib/nearby/offline'
import type { Nearby } from '../pages/useNearby'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { Pip } from './Pip'
import { QrCode } from './QrCode'
import { PhotoCode, Scanner, openCamera } from './Scanner'
import { t } from '../lib/i18n'

type Step =
  | { name: 'start' }
  | { name: 'invite'; code: string } // first device: show the invitation
  | { name: 'scan-answer'; code: string } // first device: scan the reply
  | { name: 'scan-invite' } // second device: scan the invitation
  | { name: 'answer'; code: string } // second device: show the reply, wait
  | { name: 'connecting' }
  | { name: 'connected'; peer: string }
  | { name: 'failed'; report?: OfflineDiagnostics }

const CONNECT_TIMEOUT_MS = 20_000

/**
 * Connect offline: two devices on the same Wi-Fi or hotspot connect without
 * the server. One shows a code, the other scans it and shows its reply, the
 * first scans that. See lib/nearby/offline.ts.
 */
export function OfflineConnect({ open, onClose, nearby }: { open: boolean; onClose(): void; nearby: Nearby }) {
  const [step, setStep] = useState<Step>({ name: 'start' })
  const [hint, setHint] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const link = useRef<OfflineLink | null>(null)
  const { adoptOffline, peers } = nearby

  // Start over each time it opens.
  useEffect(() => {
    if (open) {
      setStep({ name: 'start' })
      setHint(null)
    }
  }, [open])

  // Connected once the other device has said who it is.
  const linked = link.current ? peers.find((p) => p.id === link.current?.id) : undefined
  useEffect(() => {
    if (linked && (step.name === 'answer' || step.name === 'connecting')) setStep({ name: 'connected', peer: linked.name })
  }, [linked, step.name])

  // The first device has both codes now: it either connects soon or not at all.
  useEffect(() => {
    if (step.name !== 'connecting') return
    const timer = window.setTimeout(() => setStep({ name: 'failed', report: link.current?.report() }), CONNECT_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [step.name])

  /** Drops an unfinished connection; a finished one stays, as a device in the list. */
  function abandon() {
    const current = link.current
    link.current = null
    if (current && !peers.some((p) => p.id === current.id)) current.close()
  }

  function track(next: OfflineLink) {
    abandon()
    link.current = next
    adoptOffline(next)
    next.on({
      closed: () => {
        if (link.current === next) setStep((s) => (s.name === 'connected' ? s : { name: 'failed', report: next.report() }))
      },
    })
  }

  async function showCode() {
    setWorking(true)
    setHint(null)
    // With the camera allowed, phones put their real local addresses in the
    // code instead of mDNS names, which some Wi-Fi networks don't pass on.
    // It's needed anyway to scan the reply; if it's refused, carry on.
    const camera = await openCamera()
    try {
      const { link: next, code } = await OfflineLink.invite()
      track(next)
      setStep({ name: 'invite', code })
    } catch {
      setStep({ name: 'failed' })
    } finally {
      camera?.getTracks().forEach((t) => t.stop())
      setWorking(false)
    }
  }

  // A scanned or pasted code. Returns true if it was used.
  async function takeCode(text: string): Promise<boolean> {
    const kind = codeKind(text)
    if (step.name === 'scan-invite') {
      if (kind !== 'invite') {
        setHint(
          kind === 'answer'
            ? t('That code is a reply meant for another device. Scan the code from the device that chose Show my code.')
            : t('That isn’t a yourfile.here code.'),
        )
        return false
      }
      setWorking(true)
      try {
        const { link: next, code } = await OfflineLink.join(text)
        track(next)
        setHint(null)
        setStep({ name: 'answer', code })
        return true
      } catch (err) {
        if (err instanceof OfflineCodeError) setHint(t('That code can’t be used. Ask for a new one.'))
        else setStep({ name: 'failed' })
        return false
      } finally {
        setWorking(false)
      }
    }
    if (step.name === 'scan-answer') {
      if (kind !== 'answer') {
        setHint(
          kind === 'invite'
            ? t('Both devices are showing their own code. On the other one, go back and choose Scan a code.')
            : t('That isn’t a yourfile.here code.'),
        )
        return false
      }
      const current = link.current
      if (!current) return false
      try {
        await current.accept(text)
        setHint(null)
        setStep({ name: 'connecting' })
        return true
      } catch (err) {
        setHint(
          err instanceof OfflineCodeError
            ? t('That code can’t be used. Start again on both devices.')
            : t('That reply is for a different code. Start again on both devices.'),
        )
        return false
      }
    }
    return false
  }

  function close() {
    abandon()
    onClose()
  }

  const title =
    step.name === 'start'
      ? t('Connect offline')
      : step.name === 'invite'
        ? t('Show this to the other device')
        : step.name === 'answer'
          ? t('Now let them scan this')
          : step.name === 'scan-invite' || step.name === 'scan-answer'
            ? t('Scan their code')
            : step.name === 'connecting'
              ? t('Connecting…')
              : step.name === 'connected'
                ? t('Connected to {name}', { name: isolate(step.peer) })
                : t('Couldn’t connect')

  return (
    <Modal
      open={open}
      title={title}
      onClose={close}
      className="offline"
      icon={
        step.name === 'start' || step.name === 'connected' || step.name === 'failed' ? (
          <Pip mood={step.name === 'failed' ? 'sad' : step.name === 'connected' ? 'happy' : 'wave'} size={58} />
        ) : undefined
      }
    >
      {step.name === 'start' && (
        <>
          <p className="muted">
            {t(
              'For two devices on the same Wi-Fi or hotspot, even with no internet. One shows a code and the other scans it, then the other way round.',
            )}
          </p>
          <div className="choices">
            <button className="choice" onClick={() => void showCode()} disabled={working}>
              <span className="row__icon">
                <Icon name="qr" />
              </span>
              <span className="row__text">
                <span className="row__title">{working ? t('Making a code…') : t('Show my code')}</span>
                <span className="row__sub">{t('Start here on one device')}</span>
              </span>
            </button>
            <button
              className="choice"
              onClick={() => {
                setHint(null)
                setStep({ name: 'scan-invite' })
              }}
              disabled={working}
            >
              <span className="row__icon">
                <Icon name="scan" />
              </span>
              <span className="row__text">
                <span className="row__title">{t('Scan a code')}</span>
                <span className="row__sub">{t('On the other device')}</span>
              </span>
            </button>
          </div>
          <p className="muted offline__small">{t('Each device scans the other once, so both need a camera.')}</p>
        </>
      )}

      {(step.name === 'invite' || step.name === 'answer') && (
        <>
          <QrCode text={step.code} label={step.name === 'invite' ? t('Your code') : t('Your reply code')} />
          <p className="muted offline__center">
            {step.name === 'invite'
              ? t('On the other device, open Around you, choose Connect offline, then Scan a code.')
              : t('Waiting for the other device to scan this…')}
          </p>
          <CopyCode code={step.code} />
          <div className="modal__actions">
            {step.name === 'invite' ? (
              <>
                <button className="button button--quiet" onClick={close}>
                  {t('Cancel')}
                </button>
                <button
                  className="button"
                  onClick={() => {
                    setHint(null)
                    setStep({ name: 'scan-answer', code: step.code })
                  }}
                >
                  {t('Scan their code')}
                </button>
              </>
            ) : (
              <button className="button button--quiet" onClick={close}>
                {t('Cancel')}
              </button>
            )}
          </div>
        </>
      )}

      {(step.name === 'scan-invite' || step.name === 'scan-answer') && (
        <>
          {open && <Scanner onCode={takeCode} paused={working} />}
          <p className="muted offline__center">
            {step.name === 'scan-invite'
              ? t('Point the camera at the code on the other device.')
              : t('Point the camera at the code the other device shows now.')}
          </p>
          {hint && (
            <p className="notice notice--alert offline__center" role="alert">
              {hint}
            </p>
          )}
          <div className="offline__alts">
            <PhotoCode
              onCode={takeCode}
              disabled={working}
              onMissing={() =>
                setHint(t('No QR code found in that picture. Try again with the whole code in view and in focus.'))
              }
            />
          </div>
          <PasteCode onCode={takeCode} disabled={working} />
          <div className="modal__actions">
            <button
              className="button button--quiet"
              onClick={() => {
                setHint(null)
                if (step.name === 'scan-answer') setStep({ name: 'invite', code: step.code })
                else setStep({ name: 'start' })
              }}
            >
              {t('Back')}
            </button>
          </div>
        </>
      )}

      {step.name === 'connecting' && (
        <p className="muted offline__center offline__wait">{t('Linking the two devices over your network…')}</p>
      )}

      {step.name === 'connected' && (
        <>
          {linked?.route === 'internet' ? (
            <>
              <p className="notice notice--alert">
                {t(
                  'Connected, but not directly. The two devices couldn’t reach each other on the network they share, so everything goes out over the internet and back: slower, and on a phone’s hotspot it uses mobile data.',
                )}
              </p>
            </>
          ) : (
            <p className="muted">
              {linked?.route === 'local'
                ? t(
                    '{name} is in your list of devices now. Send files the usual way: they go straight across your network. The connection lasts while the app is open on both devices.',
                    { name: isolate(step.peer) },
                  )
                : t(
                    '{name} is in your list of devices now. Send files the usual way. The connection lasts while the app is open on both devices.',
                    { name: isolate(step.peer) },
                  )}
            </p>
          )}
          <div className="modal__actions">
            <button className="button" onClick={onClose}>
              {t('Done')}
            </button>
          </div>
        </>
      )}

      {step.name === 'failed' && (
        <>
          <p className="muted">
            {t(
              'Check that both devices are on the same Wi-Fi or hotspot, then start again on both. Some networks keep devices apart, as guest Wi-Fi often does; a phone’s hotspot works instead.',
            )}
          </p>
          {step.report && <Apart report={step.report} />}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={close}>
              {t('Close')}
            </button>
            <button
              className="button"
              onClick={() => {
                abandon()
                setHint(null)
                setStep({ name: 'start' })
              }}
            >
              {t('Start again')}
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

/** The /24 networks of the private IPv4 addresses in a code, e.g. "192.168.1". */
function localNetworks(addresses: string[]): string[] {
  return addresses
    .filter((a) => /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(a))
    .map((a) => a.split('.').slice(0, 3).join('.'))
}

/**
 * When the two codes' local addresses are on different networks (say
 * 192.168.1.x and 192.168.2.x: a second router, a mesh point or a guest
 * network), that's almost certainly why: say so plainly.
 */
function Apart({ report }: { report: OfflineDiagnostics }) {
  const ours = localNetworks(report.sent)
  const theirs = localNetworks(report.received)
  if (!ours.length || !theirs.length || ours.some((n) => theirs.includes(n))) return null
  return (
    <p className="notice notice--alert">
      {t(
        'The two devices are on different local networks ({ours}.x here, {theirs}.x on the other), so they can’t reach each other directly. This often happens with a second router, a mesh point or a guest network. Connect both to the same Wi-Fi name, or one to the other’s hotspot.',
        { ours: ours[0], theirs: theirs[0] },
      )}
    </p>
  )
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [code])
  return (
    <p className="offline__center offline__small">
      <button
        className="link-button"
        onClick={async () => {
          await navigator.clipboard?.writeText(code).catch(() => {})
          setCopied(true)
        }}
      >
        {copied ? t('Code copied') : t('Copy the code as text')}
      </button>
    </p>
  )
}

function PasteCode({ onCode, disabled }: { onCode(text: string): Promise<boolean>; disabled: boolean }) {
  const [text, setText] = useState('')
  return (
    <details className="offline__paste">
      <summary>{t('Can’t scan? Paste the code')}</summary>
      <form
        className="stack stack--tight"
        onSubmit={async (e) => {
          e.preventDefault()
          if (await onCode(text.trim())) setText('')
        }}
      >
        <label className="visually-hidden" htmlFor="offline-code">
          {t('Code from the other device')}
        </label>
        <textarea
          id="offline-code"
          className="field field--area offline__field"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="YF1|…"
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
        />
        <button className="button button--quiet" type="submit" disabled={disabled || !text.trim()}>
          {t('Use this code')}
        </button>
      </form>
    </details>
  )
}

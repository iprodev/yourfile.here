import { useEffect, useState } from 'react'
import { codeKind } from '../lib/nearby/offline'
import { Modal } from './Modal'
import { PhotoCode, Scanner } from './Scanner'
import { t } from '../lib/i18n'
import { relayFromText } from '../lib/relay'

/** A download link on this site in a scanned code, or null. */
export function linkIn(text: string): string | null {
  try {
    const url = new URL(text.trim())
    return url.origin === location.origin && /^\/[a-z2-9]{3,12}$/.test(url.pathname) ? url.href : null
  } catch {
    return null
  }
}

/** Scans the QR code of a download link and opens it here (or a relay's setup code). */
export function ScanLink({ open, onClose }: { open: boolean; onClose(): void }) {
  const [hint, setHint] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)

  useEffect(() => {
    if (open) {
      setHint(null)
      setOpening(false)
    }
  }, [open])

  async function take(text: string): Promise<boolean> {
    const link = linkIn(text)
    if (link) {
      setOpening(true)
      location.assign(link)
      return true
    }
    // A relay's setup code: offered in This device → Advanced, right here.
    if (relayFromText(text)) {
      location.hash = new URL(text.trim()).hash
      onClose()
      return true
    }
    setHint(
      codeKind(text)
        ? t('That’s a Connect offline code. To use it, open Nearby, choose Connect offline, then Scan a code.')
        : t('That QR code isn’t a yourfile.here download link.'),
    )
    return false
  }

  return (
    <Modal open={open} title={t('Scan a download link')} onClose={onClose} className="offline scan-link">
      {opening ? (
        <p className="muted offline__center offline__wait">{t('Opening the link…')}</p>
      ) : (
        <>
          {open && <Scanner onCode={take} paused={false} />}
          <p className="muted offline__center">{t('Point the camera at the QR code of a yourfile.here link.')}</p>
          {hint && (
            <p className="notice notice--alert offline__center" role="alert">
              {hint}
            </p>
          )}
          <div className="offline__alts">
            <PhotoCode
              onCode={take}
              disabled={false}
              onMissing={() =>
                setHint(t('No QR code found in that picture. Try again with the whole code in view and in focus.'))
              }
            />
          </div>
        </>
      )}
      <div className="modal__actions">
        <button className="button button--quiet" onClick={onClose}>
          {t('Cancel')}
        </button>
      </div>
    </Modal>
  )
}

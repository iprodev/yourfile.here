import { Modal } from './Modal'
import { t, useLang } from '../lib/i18n'

/**
 * "Don't see a device?": what keeps two devices from seeing each other, in
 * plain words, each with what to do about it. A browser finds the others
 * only through the server, by the internet connection they share.
 */
export function NearbyHelp({
  open,
  onClose,
  onPair,
  onOffline,
}: {
  open: boolean
  onClose(): void
  /** Pairing and rooms, on This device. */
  onPair(): void
  onOffline(): void
}) {
  const lang = useLang()
  return (
    <Modal open={open} variant="page" title={t('Don’t see a device?')} onClose={onClose} className="nearby-help">
      <article className="prose">
        <h3>{t('Is yourfile.here open on it?')}</h3>
        <p>{t('A device shows up while yourfile.here is open on it, in the app or in a browser.')}</p>

        <h3>{t('On the same network?')}</h3>
        <p>
          {t(
            'In a browser, devices show up together when they reach the internet the same way, as on one Wi-Fi. Mobile data, a VPN or iCloud Private Relay on one of them keeps them apart.',
          )}
        </p>

        <h3>{t('On different networks?')}</h3>
        <p>
          {t(
            'Pair the two once with a six-digit code and they see each other on any network, or have both join one temporary room.',
          )}
        </p>
        <p>
          <button className="button button--quiet" onClick={onPair}>
            {t('Pair a device')}
          </button>
        </p>

        <h3>{t('No internet?')}</h3>
        <p>{t('Connect offline links two devices on one Wi-Fi or a phone’s hotspot with a QR code.')}</p>
        <p>
          <button className="button button--quiet" onClick={onOffline}>
            {t('Connect offline')}
          </button>
        </p>

        <h3>{t('Still nothing? Send a link')}</h3>
        <p>{t('A link works anywhere: make one on Send by link and open it on the other device.')}</p>

        <p>
          {/* Beside the app, so nothing under way here stops. */}
          <a href={`/help/${lang}/troubleshooting/`} target="_blank" rel="noopener">
            {t('More help, step by step')}
          </a>
        </p>
      </article>
    </Modal>
  )
}

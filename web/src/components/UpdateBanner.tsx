import { t } from '../lib/i18n'
import { applyUpdate, useUpdate } from '../lib/update'

/**
 * Shown when a new version is ready but the app is in the middle of something
 * (a live link, a transfer). It loads by itself later; this lets people restart now.
 */
export function UpdateBanner() {
  const { status, latest, waiting } = useUpdate()
  if (status !== 'ready' || !waiting) return null
  return (
    <div className="update-banner" role="status">
      <p className="update-banner__text">
        <strong>{t('Version {version} is ready.', { version: latest ?? '' })}</strong>{' '}
        {t('It loads by itself once nothing is being sent.')}
      </p>
      <button className="update-banner__button" onClick={applyUpdate}>
        {t('Restart now')}
      </button>
    </div>
  )
}

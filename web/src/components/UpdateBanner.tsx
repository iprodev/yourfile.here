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
        <strong>Version {latest} is ready.</strong> It loads by itself once nothing is being sent.
      </p>
      <button className="update-banner__button" onClick={applyUpdate}>
        Restart now
      </button>
    </div>
  )
}

import { useEffect } from 'react'
import { AppShell } from './components/AppShell'
import { t, useLang } from './lib/i18n'
import { setNewsLocale } from './lib/notify'
import { Home } from './pages/Home'
import { Receive } from './pages/Receive'

const SHARE_PATH = /^\/([a-z0-9]{3,12})\/?$/i

export function App() {
  // Everything below renders again in a newly chosen language, and the
  // announcements come in it.
  const lang = useLang()
  useEffect(() => setNewsLocale(lang), [lang])
  if (!window.isSecureContext) return <NotSecure />
  const match = location.pathname.match(SHARE_PATH)
  return match ? <Receive code={match[1].toLowerCase()} /> : <Home />
}

/** Encryption and the service worker only exist on HTTPS pages (or localhost). */
function NotSecure() {
  const secure = `https://${location.host}${location.pathname}${location.search}${location.hash}`
  return (
    <AppShell>
      <section className="panel-section">
        <h1 className="panel-section__title">{t('Open this page over HTTPS')}</h1>
        <p className="muted">{t('Browsers only allow encryption and direct connections on secure pages.')}</p>
        <p>
          <a className="button button--primary" href={secure}>
            {t('Open the secure page')}
          </a>
        </p>
      </section>
    </AppShell>
  )
}

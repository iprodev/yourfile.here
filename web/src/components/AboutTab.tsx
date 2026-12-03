import { msg, t, useLang } from '../lib/i18n'
import { applyUpdate, checkForUpdate, type UpdateState, useUpdate } from '../lib/update'
import { ABOUT_PAGES, type AboutPage } from './AboutPages'
import { Pip } from './Pip'

const ROWS: { page: AboutPage; hint: string }[] = [
  { page: 'what', hint: msg('How it works, in a minute') },
  { page: 'privacy', hint: msg('What we can and can’t see') },
  { page: 'terms', hint: msg('The rules for using it') },
]

/** The About tab: what the app is, its pages and its version. Each page opens in a sheet. */
export function AboutTab() {
  const update = useUpdate()
  const lang = useLang()
  return (
    <div className="tab about">
      <header className="about__head">
        <span className="pip-float">
          <Pip mood="happy" size={88} />
        </span>
        <h1 className="tab__title">
          <span className="hero__thin">yourfile</span>
          <span className="hero__bold">.here</span>
        </h1>
        <p className="muted">{t('Files straight from one device to another, encrypted, with nothing stored on a server.')}</p>
      </header>

      <nav className="menu card" aria-label={t('About')}>
        {ROWS.map(({ page, hint }, i) => [
          <Row key={page} href={`#about/${page}`} icon={page} label={t(ABOUT_PAGES[page])} hint={t(hint)} />,
          // After what yourfile.here is, how to use it: the help pages, a site
          // of their own, opened beside the app so nothing under way stops.
          i === 0 && (
            <Row
              key="help"
              href={`/help/${lang}/`}
              away
              icon="help"
              label={t('Help')}
              hint={t('Step by step, with pictures')}
            />
          ),
        ])}
      </nav>

      <section className="panel-section version" aria-live="polite">
        <h2 className="panel-section__title">{t('Version {version}', { version: __APP_VERSION__ })}</h2>
        <p className="muted">{describe(update)}</p>
        {update.status === 'ready' ? (
          <button className="button button--primary" onClick={applyUpdate}>
            {t('Restart to update')}
          </button>
        ) : (
          <button
            className="button button--quiet"
            disabled={update.status === 'checking' || update.status === 'downloading'}
            onClick={() => void checkForUpdate()}
          >
            {t('Check for updates')}
          </button>
        )}
      </section>

      <p className="colophon">
        © {new Date().getFullYear()} yourfile.here
      </p>
    </div>
  )
}

function describe({ status, latest, waiting }: UpdateState): string {
  switch (status) {
    case 'unknown':
    case 'checking':
      return t('Checking for a newer version…')
    case 'current':
      return t('This is the newest version. It updates itself when a new one comes out.')
    case 'downloading':
      return t('Getting version {version}…', { version: latest ?? '' })
    case 'ready':
      return waiting
        ? t('Version {version} is ready. It loads by itself once nothing is being sent.', { version: latest ?? '' })
        : t('Version {version} is ready.', { version: latest ?? '' })
    case 'offline':
      return t('Couldn’t check for a newer version. Are you online?')
  }
}

function Row({
  href,
  away = false,
  icon,
  label,
  hint,
}: {
  href: string
  away?: boolean
  icon: AboutPage | 'help'
  label: string
  hint: string
}) {
  return (
    <a className="menu__item" href={href} {...(away ? { target: '_blank', rel: 'noopener' } : {})}>
      <span className={`menu__icon menu__icon--${icon}`} aria-hidden="true">
        <PageIcon page={icon} />
      </span>
      <span className="menu__text">
        <span className="menu__label">{label}</span>
        <span className="menu__hint">{hint}</span>
      </span>
      <svg className="menu__chevron" viewBox="0 0 24 24" aria-hidden="true">
        <path d="m9.5 6 6 6-6 6" />
      </svg>
    </a>
  )
}

function PageIcon({ page }: { page: AboutPage | 'help' }) {
  return (
    <svg viewBox="0 0 24 24">
      {page === 'help' && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.6M12 16.6v.2" />
        </>
      )}
      {page === 'what' && (
        <>
          <path d="M7.5 3.5h6.5l4.5 4.5v10.5a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2Z" />
          <path d="M10 11.4v.4M14 11.4v.4M9.9 14.7q2.1 1.8 4.2 0" />
        </>
      )}
      {page === 'privacy' && (
        <>
          <path d="M12 3.5 5 6.2v5.3c0 4.3 2.9 7.6 7 9 4.1-1.4 7-4.7 7-9V6.2Z" />
          <path d="m9 12 2.2 2.2L15.2 10" />
        </>
      )}
      {page === 'terms' && (
        <>
          <path d="M7 3.5h7l4 4v11.5a1.5 1.5 0 0 1-1.5 1.5h-9.5A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5Z" />
          <path d="M14 3.5V8h4M8.5 12.5h7M8.5 16h5" />
        </>
      )}
    </svg>
  )
}

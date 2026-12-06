import type { ReactNode } from 'react'
import { msg, num, t } from '../lib/i18n'
import { Icon, type IconName } from './Icon'
import { NewsBanners, NewsPopups } from './News'
import { PipMark } from './Pip'
import { UpdateBanner } from './UpdateBanner'

export type Tab = 'home' | 'nearby' | 'device' | 'about'

interface Props {
  live?: boolean
  /** Controls on the right of the app bar. */
  actions?: ReactNode
  /** Tab navigation; omitted on standalone screens such as a share link. */
  nav?: ReactNode
  children: ReactNode
}

/** App layout: bar on top, content in the middle, tabs at the bottom (phones) or on the side (desktop). */
export function AppShell({ live = false, actions, nav, children }: Props) {
  return (
    <div className={`app ${nav ? 'app--tabs' : 'app--bare'}`}>
      <header className="appbar">
        <a className="wordmark" href="/">
          <span className="wordmark__tile">
            <PipMark className="wordmark__mark" />
          </span>
          <span className="wordmark__text">yourfile.here</span>
        </a>
        <div className="appbar__actions">
          {live && (
            <p className="live" role="status">
              <span className="live__dot" aria-hidden="true" />
              <span className="live__label">{t('Link live')}</span>
            </p>
          )}
          {actions}
        </div>
      </header>
      {nav}
      <main className="app-main">
        <div className="app-main__inner">
          <NewsBanners />
          {children}
        </div>
      </main>
      <NewsBanners place="bottom" />
      <NewsPopups />
      <UpdateBanner />
    </div>
  )
}

interface NavProps {
  tab: Tab
  nearbyCount: number
  onChange(tab: Tab): void
}

const ITEMS: { id: Tab; label: string; icon: IconName }[] = [
  { id: 'home', label: msg('Home'), icon: 'home' },
  { id: 'nearby', label: msg('Nearby'), icon: 'nearby' },
  { id: 'device', label: msg('This device'), icon: 'device' },
  { id: 'about', label: msg('About'), icon: 'about' },
]

export function TabBar({ tab, nearbyCount, onChange }: NavProps) {
  return (
    <nav className="app-nav" aria-label={t('Sections')}>
      {ITEMS.map((item) => (
        <a
          key={item.id}
          href={`#${item.id}`}
          className="app-nav__item"
          aria-current={tab === item.id ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault()
            onChange(item.id)
          }}
        >
          <span className="app-nav__pill">
            <Icon name={item.icon} className="app-nav__icon" />
          </span>
          <span className="app-nav__label">{t(item.label)}</span>
          {item.id === 'nearby' && nearbyCount > 0 && (
            <span className="badge" aria-label={t('{n} nearby', { n: nearbyCount })}>
              {num(nearbyCount)}
            </span>
          )}
        </a>
      ))}
    </nav>
  )
}

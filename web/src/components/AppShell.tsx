import type { ReactNode } from 'react'
import { Aura } from './Aura'
import { PipMark } from './Pip'
import { UpdateBanner } from './UpdateBanner'

export type Tab = 'send' | 'nearby' | 'device' | 'about'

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
      <Aura />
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
              <span className="live__label">Link live</span>
            </p>
          )}
          {actions}
        </div>
      </header>
      {nav}
      <main className="app-main">
        <div className="app-main__inner">{children}</div>
      </main>
      <UpdateBanner />
    </div>
  )
}

interface NavProps {
  tab: Tab
  nearbyCount: number
  onChange(tab: Tab): void
}

const ITEMS: { id: Tab; label: string }[] = [
  { id: 'send', label: 'Send' },
  { id: 'nearby', label: 'Nearby' },
  { id: 'device', label: 'This device' },
  { id: 'about', label: 'About' },
]

export function TabBar({ tab, nearbyCount, onChange }: NavProps) {
  return (
    <nav className="app-nav" aria-label="Sections">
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
          <TabIcon id={item.id} />
          <span className="app-nav__label">{item.label}</span>
          {item.id === 'nearby' && nearbyCount > 0 && (
            <span className="badge" aria-label={`${nearbyCount} nearby`}>
              {nearbyCount}
            </span>
          )}
        </a>
      ))}
    </nav>
  )
}

function TabIcon({ id }: { id: Tab }) {
  return (
    <svg className="app-nav__icon" viewBox="0 0 24 24" aria-hidden="true">
      {id === 'send' && (
        <>
          <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" />
          <path d="M4 14v4.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V14" />
        </>
      )}
      {id === 'nearby' && (
        <>
          <circle cx="12" cy="13" r="1.6" />
          <path d="M8.6 9.6a4.8 4.8 0 0 1 6.8 0M5.8 6.8a8.8 8.8 0 0 1 12.4 0" />
          <path d="M12 14.6V20" />
        </>
      )}
      {id === 'device' && (
        <>
          <rect x="7" y="3" width="10" height="18" rx="2.2" />
          <path d="M10.5 17.5h3" />
        </>
      )}
      {id === 'about' && (
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 11v5.5" />
          <path d="M12 7.6v.2" />
        </>
      )}
    </svg>
  )
}

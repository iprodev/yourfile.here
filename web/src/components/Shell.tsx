import type { ReactNode } from 'react'

interface Props {
  live?: boolean
  /** Extra controls on the right of the masthead. */
  tools?: ReactNode
  children: ReactNode
}

export function Shell({ live = false, tools, children }: Props) {
  return (
    <div className="shell">
      <header className="masthead">
        <a className="wordmark" href="/">
          yourfile.here
        </a>
        <div className="masthead__tools">
          {live && (
            <p className="live" role="status">
              <span className="live__dot" aria-hidden="true" />
              Link live
            </p>
          )}
          {tools}
        </div>
      </header>
      <main className="page">{children}</main>
      <footer className="colophon">
        <p>Files travel directly between browsers and are never stored on a server.</p>
        <p>© {new Date().getFullYear()} Hemin Chawroka Yekshava</p>
      </footer>
    </div>
  )
}

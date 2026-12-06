// The site's announcements (lib/notify.ts), in the app's own design: banners
// over the page, a toast that comes and goes, a dialog, and the list under the
// bell in the app bar.
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { clock, day, num, t } from '../lib/i18n'
import { type Notice, readAllNews, safeHref, trackNews, useNews } from '../lib/notify'
import { Icon } from './Icon'
import { Modal } from './Modal'

/** How long a toast stays when the announcement doesn't say. */
const TOAST_SECONDS = 8

/** Opens an announcement's link: one on this site in place, any other in a new tab. */
function openLink(href: string, id: string): void {
  trackNews(id, 'click')
  if (/^[/#?]/.test(href)) {
    location.assign(href)
    return
  }
  window.open(href, '_blank', 'noopener,noreferrer')
}

const KEPT = new Set(['P', 'BR', 'STRONG', 'EM', 'DEL', 'CODE', 'A', 'UL', 'OL', 'LI'])

/**
 * The body as React elements. The service builds it from escaped text with
 * these few tags; it's read without running or loading anything (a template's
 * content is inert), and only these tags and safe links are kept.
 */
function bodyOf(html: string, id: string): ReactNode[] {
  const template = document.createElement('template')
  template.innerHTML = html
  let key = 0
  const walk = (parent: Node): ReactNode[] => {
    const out: ReactNode[] = []
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) {
        out.push(node.nodeValue)
        continue
      }
      if (!(node instanceof Element)) continue
      const children = walk(node)
      if (!KEPT.has(node.tagName)) {
        out.push(...children)
        continue
      }
      const tag = node.tagName.toLowerCase()
      if (tag === 'br') {
        out.push(<br key={key++} />)
      } else if (tag === 'a') {
        const href = safeHref(node.getAttribute('href') ?? '')
        out.push(
          href ? (
            <a
              key={key++}
              href={href}
              target={/^[/#?]/.test(href) ? undefined : '_blank'}
              rel="noopener noreferrer nofollow"
              onClick={() => trackNews(id, 'click')}
            >
              {children}
            </a>
          ) : (
            <span key={key++}>{children}</span>
          ),
        )
      } else {
        const Tag = tag as 'p' | 'strong' | 'em' | 'del' | 'code' | 'ul' | 'ol' | 'li'
        out.push(<Tag key={key++}>{children}</Tag>)
      }
    }
    return out
  }
  return walk(template.content)
}

function NewsBody({ item }: { item: Notice }) {
  const body = useMemo(() => (item.html ? bodyOf(item.html, item.id) : item.text ? [<p key="text">{item.text}</p>] : []), [item.html, item.text, item.id])
  return body.length ? <div className="news-body">{body}</div> : null
}

function NewsImage({ item }: { item: Notice }) {
  const [failed, setFailed] = useState(false)
  if (!item.imageUrl || failed) return null
  return (
    <img
      className="news-image"
      src={item.imageUrl}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  )
}

/** Its buttons: those it names, or Open for its link. */
function NewsActions({ item, after }: { item: Notice; after?(): void }) {
  const actions = item.actions.filter((a) => a.url)
  if (!actions.length && !item.url) return null
  const list = actions.length ? actions : [{ id: 'open', label: t('Open'), url: item.url }]
  return (
    <div className="news-actions">
      {list.map((action, i) => (
        <button
          key={action.id || i}
          className={`news-action${i === 0 ? ' news-action--first' : ''}`}
          onClick={() => {
            openLink(action.url, item.id)
            after?.()
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  )
}

/** Its own words, in its own direction and language. */
function NewsText({ item, title = true }: { item: Notice; title?: boolean }) {
  return (
    <div className="news-text" dir={item.dir || undefined} lang={item.locale || undefined}>
      {title && <p className="news-text__title">{item.title}</p>}
      <NewsBody item={item} />
    </div>
  )
}

function Close({ onClose }: { onClose(): void }) {
  return (
    <button className="news-close" onClick={onClose} aria-label={t('Close')} title={t('Close')}>
      <Icon name="close" />
    </button>
  )
}

/** When it came: the time today, the date before. */
function when(at: number): string {
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : day(at)
}

/** The bell in the app bar, while there's something to list; it opens the list. */
export function NewsBell() {
  const { on, items } = useNews()
  const [open, setOpen] = useState(false)
  const listed = items.filter((i) => i.inbox && !i.state.dismissed)
  const unread = listed.filter((i) => !i.state.read).length
  // Opened: everything in it has been seen.
  useEffect(() => {
    if (open && unread) readAllNews()
  }, [open, unread])
  if (!on || (!listed.length && !open)) return null
  const label = unread ? t('Announcements: {n} new', { n: unread }) : t('Announcements')
  return (
    <>
      <button className="chip chip--icon news-bell" onClick={() => setOpen(true)} aria-label={label} title={label}>
        <Icon name="bell" />
        {unread > 0 && (
          <span className="news-bell__count" aria-hidden="true">
            {num(unread)}
          </span>
        )}
      </button>
      <Modal open={open} title={t('Announcements')} variant="page" onClose={() => setOpen(false)}>
        {listed.length ? (
          <ul className="news-list">
            {listed.map((item) => (
              <li key={item.id} className={`news-item news-item--${item.level}`}>
                <div className="news-item__head">
                  <p className="news-item__title" dir={item.dir || undefined} lang={item.locale || undefined}>
                    {item.title}
                  </p>
                  <span className="news-item__when">{when(item.createdAt)}</span>
                  {item.dismissible && <Close onClose={() => trackNews(item.id, 'dismiss')} />}
                </div>
                <NewsText item={item} title={false} />
                <NewsImage item={item} />
                <NewsActions item={item} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">{t('Nothing new.')}</p>
        )}
      </Modal>
    </>
  )
}

/** Banners across the top of the page, until closed (when they may be). */
export function NewsBanners() {
  const { items } = useNews()
  const banners = items.filter((i) => i.display === 'banner' && !i.state.dismissed)
  if (!banners.length) return null
  return (
    <div className="news-banners">
      {banners.map((item) => (
        <section key={item.id} className={`news-banner news-banner--${item.level}`} aria-label={item.title}>
          <div className="news-banner__main">
            <NewsText item={item} />
            <NewsImage item={item} />
            <NewsActions item={item} />
          </div>
          {item.dismissible && <Close onClose={() => trackNews(item.id, 'dismiss')} />}
        </section>
      ))}
    </div>
  )
}

/** A toast for each new one, one at a time, and the dialog for one that asks for it. */
export function NewsPopups() {
  const { items } = useNews()
  const [toast, setToast] = useState<Notice | null>(null)
  const next = items.find((i) => i.display === 'toast' && !i.state.seen && !i.state.dismissed)

  // A new one shows once: it's seen as soon as it's up.
  useEffect(() => {
    if (toast || !next) return
    setToast(next)
    trackNews(next.id, 'seen')
  }, [toast, next])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), (toast.duration || TOAST_SECONDS) * 1000)
    return () => clearTimeout(timer)
  }, [toast])

  // A dialog stays until it's closed, or, when it can't be, until it ends.
  const modal = items.find((i) => i.display === 'modal' && !i.state.dismissed && !(i.dismissible && i.state.clicked))
  useEffect(() => {
    if (modal && !modal.state.seen) trackNews(modal.id, 'seen')
  }, [modal])

  return (
    <>
      {toast && (
        <div className={`news-toast news-toast--${toast.level}${toast.top ? ' news-toast--top' : ''}`} role="status">
          <div className="news-toast__main">
            <NewsText item={toast} />
            <NewsActions item={toast} after={() => setToast(null)} />
          </div>
          <Close
            onClose={() => {
              trackNews(toast.id, 'dismiss')
              setToast(null)
            }}
          />
        </div>
      )}
      {modal && (
        <Modal
          open
          title={modal.title}
          dismissible={modal.dismissible}
          onClose={() => {
            if (modal.dismissible) trackNews(modal.id, 'dismiss')
          }}
        >
          <NewsText item={modal} title={false} />
          <NewsImage item={modal} />
          <NewsActions item={modal} />
        </Modal>
      )}
    </>
  )
}

// The site's announcements (lib/notify.ts), in the app's own design: banners
// over the page, a toast that comes and goes, and a dialog, each where, as
// large, as late and for as long as it says (its appearance, set in the
// service). One meant only for a list shows as a banner: there's no list.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { type Notice, answerPushOffer, safeHref, trackNews, useNews } from '../lib/notify'
import { Icon } from './Icon'
import { Modal } from './Modal'

/** How long a toast stays when the announcement doesn't say. */
const TOAST_SECONDS = 6

/** How long after the page opens notifications are offered, the first time. */
const OFFER_AFTER_MS = 3000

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

// What this page has done with them: when each one with a delay first came
// (it shows that long after), and since when each banner or dialog with a
// duration has been up (it goes when the time is over, and, being shown once,
// doesn't come back on the next visit).
const cameAt = new Map<string, number>()
const upSince = new Map<string, number>()

/** Whether its delay is over; until then, when it will be. */
function readyAt(item: Notice, now: number): number {
  if (!item.appearance.delay) return 0
  if (!cameAt.has(item.id)) cameAt.set(item.id, now)
  return (cameAt.get(item.id) ?? now) + item.appearance.delay * 1000
}

/** A banner or dialog with a duration: when it goes (0 when it has none, or isn't up yet). */
function goesAt(item: Notice): number {
  const seconds = item.appearance.duration
  const since = upSince.get(item.id)
  return seconds && since !== undefined ? since + seconds * 1000 : 0
}

/** Whether a banner or dialog may be up now: its delay over, and, with a duration, not yet shown or still in its time. */
function showable(item: Notice, now: number): boolean {
  if (readyAt(item, now) > now) return false
  if (!item.appearance.duration) return true
  if (!upSince.has(item.id)) return !item.state.seen
  return goesAt(item) > now
}

/** Renders again when the next of these times comes (a delay over, a time up). */
function useAt(times: number[]): number {
  const [, setTick] = useState(0)
  const now = Date.now()
  const next = Math.min(...times.filter((at) => at > now))
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, next - Date.now()) + 20)
    return () => clearTimeout(timer)
  }, [next])
  return now
}

function sizeClass(base: string, item: Notice): string {
  return item.appearance.size === 'medium' ? '' : ` ${base}--${item.appearance.size}`
}

/**
 * Banners, at the top of the page or fixed at the bottom of the screen, until
 * closed (when they may be) or their time is over. One meant for a list
 * (inbox) is one of them too, at the top, and can always be closed.
 */
export function NewsBanners({ place = 'top' }: { place?: 'top' | 'bottom' }) {
  const { items } = useNews()
  const now = Date.now()
  const mine = items.filter(
    (i) =>
      (i.display === 'banner' || i.display === 'inbox') &&
      !i.state.dismissed &&
      (i.appearance.position === 'bottom') === (place === 'bottom'),
  )
  const banners = mine.filter((i) => showable(i, now))
  for (const item of banners) if (item.appearance.duration && !upSince.has(item.id)) upSince.set(item.id, now)
  useAt([...mine.map((i) => readyAt(i, now)), ...banners.map(goesAt)])
  // Shown: seen.
  const unseen = banners.filter((i) => !i.state.seen).map((i) => i.id).join(' ')
  useEffect(() => {
    for (const id of unseen.split(' ')) if (id) trackNews(id, 'seen')
  }, [unseen])
  // Those at the bottom: toasts come above them (--news-below in styles.css).
  const below = useRef<HTMLDivElement>(null)
  const shown = banners.length > 0
  useEffect(() => {
    const box = below.current
    if (place !== 'bottom' || !shown || !box || typeof ResizeObserver !== 'function') return
    const root = document.documentElement.style
    const watch = new ResizeObserver(() => root.setProperty('--news-below', `${box.offsetHeight + 10}px`))
    watch.observe(box)
    return () => {
      watch.disconnect()
      root.removeProperty('--news-below')
    }
  }, [place, shown])
  if (!shown) return null
  return (
    <div ref={below} className={place === 'bottom' ? 'news-banners news-banners--bottom' : 'news-banners'}>
      {banners.map((item) => (
        <section
          key={item.id}
          className={`news-banner news-banner--${item.level}${sizeClass('news-banner', item)}`}
          aria-label={item.title}
        >
          <div className="news-banner__main">
            <NewsText item={item} />
            <NewsImage item={item} />
            <NewsActions item={item} />
          </div>
          {(item.dismissible || item.display === 'inbox') && <Close onClose={() => trackNews(item.id, 'dismiss')} />}
        </section>
      ))}
    </div>
  )
}

/**
 * A toast for each new one, one at a time, where it says; the dialog for one
 * that asks for it; and, the first time the site is opened, the offer of
 * notifications.
 */
export function NewsPopups() {
  const { items, offering } = useNews()
  const [toast, setToast] = useState<Notice | null>(null)
  const now = Date.now()
  const toasts = items.filter((i) => i.display === 'toast' && !i.state.seen && !i.state.dismissed)
  const next = toasts.find((i) => readyAt(i, now) <= now)
  const dialogs = items.filter((i) => i.display === 'modal' && !i.state.dismissed && !(i.dismissible && i.state.clicked))
  // A dialog stays until it's closed, or, when it can't be, until it ends or its time is over.
  const modal = dialogs.find((i) => showable(i, now))
  if (modal?.appearance.duration && !upSince.has(modal.id)) upSince.set(modal.id, now)
  useAt([...toasts.map((i) => readyAt(i, now)), ...dialogs.map((i) => readyAt(i, now)), ...(modal ? [goesAt(modal)] : [])])

  // A new one shows once: it's seen as soon as it's up.
  useEffect(() => {
    if (toast || !next) return
    setToast(next)
    trackNews(next.id, 'seen')
  }, [toast, next])

  useEffect(() => {
    if (!toast) return
    const seconds = toast.appearance.duration ?? TOAST_SECONDS
    if (!seconds) return
    const timer = setTimeout(() => setToast(null), seconds * 1000)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (modal && !modal.state.seen) trackNews(modal.id, 'seen')
  }, [modal])

  // The offer, a few seconds after the page opens, while no toast is up.
  const [offerNow, setOfferNow] = useState(false)
  useEffect(() => {
    if (!offering) return
    const timer = setTimeout(() => setOfferNow(true), OFFER_AFTER_MS)
    return () => clearTimeout(timer)
  }, [offering])

  return (
    <>
      {toast && (
        <div className={`news-toast news-toast--${toast.level}${toastPlace(toast)}${sizeClass('news-toast', toast)}`} role="status">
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
      {!toast && offering && offerNow && (
        <div className="news-toast news-toast--success news-offer" role="dialog" aria-label={t('Get announcements as notifications?')}>
          <div className="news-toast__main">
            <div className="news-text">
              <p className="news-text__title">{t('Get announcements as notifications?')}</p>
              <div className="news-body">
                <p>{t('News about the service, such as a new version, even with the page closed.')}</p>
              </div>
            </div>
            <div className="news-actions">
              <button className="news-action news-action--first" onClick={() => void answerPushOffer(true)}>
                {t('Turn on')}
              </button>
              <button className="news-action" onClick={() => void answerPushOffer(false)}>
                {t('Not now')}
              </button>
            </div>
          </div>
        </div>
      )}
      {modal && (
        <Modal
          open
          title={modal.title}
          dismissible={modal.dismissible}
          className={`news-modal${modal.appearance.position && modal.appearance.position !== 'center' ? ` news-modal--${modal.appearance.position}` : ''}${sizeClass('news-modal', modal)}`}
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

/** A toast's place: at the top or the bottom, and on a wide screen, at the start, in the middle or at the end. */
function toastPlace(item: Notice): string {
  const [edge = 'bottom', side = 'end'] = (item.appearance.position || 'bottom-end').split('-')
  return `${edge === 'top' ? ' news-toast--top' : ''}${side === 'end' ? '' : ` news-toast--${side}`}`
}

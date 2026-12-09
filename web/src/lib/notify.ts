// Announcements and statistics, from the NotifyCenter the site names
// (GET /api/notify: its address and the site's public key there; the server's
// notify.go). Nothing happens without one.
//
// Announcements: the inbox of this browser, as a made-up device ID that says
// nothing about the person (anon-…, kept in this browser), with live updates
// while the page is open. They show in the app's own design (components/News.tsx).
//
// Notifications: this browser subscribes with its maker's push service, and
// the site's service sends announcements through it, so they show while the
// page is closed too (sw.js shows them). The first time the site is opened it
// offers them (offerPush), once; This device turns them on and off after that.
//
// Targeting: the inbox and the push subscription say the kind of system the
// browser runs on (ios, android, windows, macos, linux, chromeos) and whether
// the site is installed as an app (installed), as tags an announcement can
// be meant for.
//
// Statistics: which part of the app is opened, as a path made here from the
// tab's name ('/nearby', '/receive'), never the page's address, which can
// hold a link's code or key, and the site a visitor came from (only its
// address). No device ID goes with them: the service counts visitors by a
// hash of the day's address and browser, which it can't trace from one day to
// the next. A few events too (trackEvent): the site installed as an app, a
// language or a look chosen, each named for the action with its details in
// props, which the service breaks down by value. They go with the device's made-up ID, which the
// service uses only to credit them to an announcement opened shortly before
// (a conversion) and doesn't keep. None of it when the browser asks sites not
// to track it.
import { useSyncExternalStore } from 'react'
import { currentLang } from './i18n'

export type NoticeDisplay = 'inbox' | 'toast' | 'banner' | 'modal'
export type NoticeLevel = 'info' | 'success' | 'warning' | 'error'
type NoticeEvent = 'seen' | 'read' | 'click' | 'dismiss'

export interface NoticeAction {
  id: string
  label: string
  url: string
}

export interface Notice {
  id: string
  display: NoticeDisplay
  level: NoticeLevel
  title: string
  /** Built by the service from escaped text, with p, br, strong, em, del, code, a, ul, ol and li only. */
  html: string
  text: string
  locale: string
  dir: 'rtl' | 'ltr' | ''
  imageUrl: string
  url: string
  actions: NoticeAction[]
  priority: number
  dismissible: boolean
  /** Whether it's listed under Announcements too. */
  inbox: boolean
  appearance: NoticeAppearance
  createdAt: number
  state: { seen: boolean; read: boolean; clicked: boolean; dismissed: boolean }
}

/** How a toast, banner or dialog shows, as the service says (empty for one meant for a list). */
export interface NoticeAppearance {
  /** Toasts: top-start, top-center, top-end, bottom-start, bottom-center or bottom-end; banners: top or bottom; dialogs: center, top or bottom. '' for the app's own. */
  position: string
  size: 'small' | 'medium' | 'large'
  /** Seconds it stays (0: until closed; null: a toast's own time, others until closed). A banner or dialog with one is shown once. */
  duration: number | null
  /** Seconds before it shows. */
  delay: number
}

interface Service {
  server: string
  key: string
}

interface Snapshot {
  /** Whether the site has announcements at all. */
  on: boolean
  items: Notice[]
  /** Whether to offer notifications now (the first open). */
  offering: boolean
}

const USER_KEY = 'yourfile.notify.user'
/** What the service was last told with this browser's push subscription. */
const PUSH_KEY = 'yourfile.push'
/** That this browser was offered notifications (offerPush). */
const PUSH_ASKED_KEY = 'yourfile.push.asked'
/** That the site's install as an app was counted. */
const INSTALLED_KEY = 'yourfile.installed'

let service: Service | null = null
let asked = false
/** Whether the site turned out to have no service. */
let absent = false
let user = ''
let locale = ''
let tags: string[] = []
let items: Notice[] = []
let offering = false
let snapshot: Snapshot = { on: false, items, offering }
const listeners = new Set<() => void>()

let etag = ''
let pollAfter = 60
let timer: ReturnType<typeof setTimeout> | undefined
let fetching: Promise<void> | null = null
let again = false
let stream: EventSource | null = null

let events: { id: string; type: NoticeEvent }[] = []
let eventTimer: ReturnType<typeof setTimeout> | undefined

/** Whether the site counts visits now, as its service says: null before it has. */
let statsOn: boolean | null = null
let pages: { type: 'pageview'; path: string; referrer?: string }[] = []
let pageTimer: ReturnType<typeof setTimeout> | undefined
let lastPath = ''
let happenings: { type: 'event'; name: string; props?: Record<string, string> }[] = []

function emit(): void {
  snapshot = { on: service !== null, items, offering }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The announcements, for the app's own screens. */
export function useNews(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot)
}

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function store(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Private mode: for this visit only.
  }
}

/** This browser's made-up ID for its inbox. */
function deviceId(): string {
  const kept = stored(USER_KEY)
  if (kept && /^anon-[0-9a-f]{24}$/.test(kept)) return kept
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  const made = `anon-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
  store(USER_KEY, made)
  return made
}

/** Asks the site for its service, then keeps the inbox up to date while the page is open. */
export async function startNews(): Promise<void> {
  if (asked) return
  asked = true
  try {
    const res = await fetch('/api/notify', { credentials: 'omit' })
    if (res.status !== 200) throw new Error('none')
    const body = (await res.json()) as { server?: unknown; key?: unknown }
    if (typeof body.server !== 'string' || !/^https?:\/\/[^/]+$/.test(body.server.replace(/\/+$/, ''))) throw new Error('none')
    if (typeof body.key !== 'string' || !body.key.startsWith('pk_')) throw new Error('none')
    service = { server: body.server.replace(/\/+$/, ''), key: body.key }
  } catch {
    absent = true
    pages = []
    happenings = []
    return
  }
  user = deviceId()
  locale = currentLang()
  tags = webTags(navigator.userAgent, navigator.maxTouchPoints, installed())
  emit()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshNews()
  })
  addEventListener('online', () => {
    void refreshNews()
    connect()
  })
  addEventListener('pagehide', () => {
    flushEvents(true)
    sendPages(true)
  })
  // Installed as an app: counted once, here or when it opens as one.
  addEventListener('appinstalled', countInstall)
  if (installed()) countInstall()
  void refreshNews()
  connect()
  void syncPush()
  void offerPush()
}

/** Whether the site runs as an installed app (from the Home Screen, say). */
function installed(): boolean {
  return matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
}

function countInstall(): void {
  if (stored(INSTALLED_KEY)) return
  store(INSTALLED_KEY, '1')
  trackEvent('install', { kind: 'pwa', system: webTags(navigator.userAgent, navigator.maxTouchPoints, false)[0] ?? '' })
}

/**
 * The tags announcements can be meant for: the kind of system the browser
 * runs on, and whether the site is installed as an app. (An iPad asks for
 * pages as a Mac does; its touch screen tells it apart.)
 */
export function webTags(agent: string, touchPoints: number, asApp: boolean): string[] {
  const system = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1)
    ? 'ios'
    : /Android/.test(agent)
      ? 'android'
      : /CrOS/.test(agent)
        ? 'chromeos'
        : /Windows/.test(agent)
          ? 'windows'
          : /Macintosh|Mac OS X/.test(agent)
            ? 'macos'
            : /Linux|X11/.test(agent)
              ? 'linux'
              : ''
  return [system, asApp ? 'installed' : ''].filter(Boolean)
}

/** Announcements in another language, when the person picks one. */
export function setNewsLocale(next: string): void {
  if (!service || next === locale) return
  locale = next
  etag = ''
  void refreshNews()
  void syncPush()
}

function refreshNews(): Promise<void> {
  if (!service) return Promise.resolve()
  if (fetching) {
    again = true
    return fetching
  }
  const query = new URLSearchParams({ user, platform: 'web', locale, version: __APP_VERSION__, tags: tags.join(',') })
  const headers: Record<string, string> = { 'X-App-Key': service.key }
  if (etag) headers['If-None-Match'] = etag
  fetching = fetch(`${service.server}/v1/inbox?${query}`, {
    headers,
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
    .then(async (res) => {
      if (res.status === 304) return
      if (!res.ok) throw new Error(`inbox: ${res.status}`)
      etag = res.headers.get('ETag') ?? ''
      apply(await res.json())
    })
    .catch(() => {
      // Offline, or the service is down: the next try is scheduled below.
    })
    .finally(() => {
      fetching = null
      if (again) {
        again = false
        void refreshNews()
        return
      }
      schedule()
    })
  return fetching
}

function apply(data: { items?: unknown; pollAfter?: unknown; analytics?: unknown }): void {
  const list = Array.isArray(data.items) ? data.items : []
  items = list.map(notice).filter((n): n is Notice => n !== null)
  pollAfter = Math.max(5, typeof data.pollAfter === 'number' ? data.pollAfter : 60)
  statsOn = data.analytics === true
  emit()
  if (statsOn) {
    sendPages()
    sendHappenings()
  } else {
    pages = []
    happenings = []
  }
}

/** One item as the service sent it, checked: null when it isn't one. */
export function notice(raw: unknown): Notice | null {
  if (!raw || typeof raw !== 'object') return null
  const it = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  if (!str(it.id) || !str(it.title)) return null
  const display = (['inbox', 'toast', 'banner', 'modal'] as const).find((d) => d === it.display) ?? 'inbox'
  const level = (['info', 'success', 'warning', 'error'] as const).find((l) => l === it.level) ?? 'info'
  const state = (it.state && typeof it.state === 'object' ? it.state : {}) as Record<string, unknown>
  const appearance = (it.appearance && typeof it.appearance === 'object' ? it.appearance : {}) as Record<string, unknown>
  const created = Date.parse(str(it.createdAt))
  return {
    id: str(it.id),
    display,
    level,
    title: str(it.title),
    html: str(it.html),
    text: str(it.text),
    locale: str(it.locale),
    dir: it.dir === 'rtl' || it.dir === 'ltr' ? it.dir : '',
    imageUrl: /^https:\/\//.test(str(it.imageUrl)) ? str(it.imageUrl) : '',
    url: safeHref(str(it.url)) ?? '',
    actions: (Array.isArray(it.actions) ? it.actions : [])
      .map((a: Record<string, unknown>) => ({ id: str(a?.id), label: str(a?.label), url: safeHref(str(a?.url)) ?? '' }))
      .filter((a) => a.label)
      .slice(0, 3),
    priority: typeof it.priority === 'number' ? it.priority : 0,
    dismissible: it.dismissible !== false,
    inbox: it.inbox === true || display === 'inbox',
    appearance: display === 'inbox' ? NO_APPEARANCE : appearanceOf(display, appearance),
    createdAt: Number.isFinite(created) ? created : Date.now(),
    state: {
      seen: state.seen === true,
      read: state.read === true,
      clicked: state.clicked === true,
      dismissed: state.dismissed === true,
    },
  }
}

const NO_APPEARANCE: NoticeAppearance = { position: '', size: 'medium', duration: null, delay: 0 }

const POSITIONS: Record<Exclude<NoticeDisplay, 'inbox'>, string[]> = {
  toast: ['top-start', 'top-center', 'top-end', 'bottom-start', 'bottom-center', 'bottom-end'],
  banner: ['top', 'bottom'],
  modal: ['center', 'top', 'bottom'],
}

function appearanceOf(display: Exclude<NoticeDisplay, 'inbox'>, raw: Record<string, unknown>): NoticeAppearance {
  // Up to an hour, as the service allows.
  const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, 3600) : null)
  return {
    position: POSITIONS[display].find((p) => p === raw.position) ?? '',
    size: raw.size === 'small' || raw.size === 'large' ? raw.size : 'medium',
    duration: seconds(raw.duration),
    delay: seconds(raw.delay) ?? 0,
  }
}

/**
 * A link an announcement may open: on this site (/…, #…, ?…) or a web
 * address; never javascript:, data: and the like, or //host and /\host,
 * which lead elsewhere.
 */
export function safeHref(raw: string): string | null {
  const u = raw.trim()
  if (!u) return null
  if (/^[/#?]/.test(u)) return /^\/\/|\\/.test(u) ? null : u
  return /^https?:\/\//i.test(u) ? u : null
}

function schedule(): void {
  clearTimeout(timer)
  // With a live stream, a slow safety poll is enough.
  const seconds = stream?.readyState === EventSource.OPEN ? Math.max(300, pollAfter) : pollAfter
  timer = setTimeout(() => {
    if (document.visibilityState === 'hidden') schedule()
    else void refreshNews()
  }, seconds * 1000)
}

function connect(): void {
  if (!service || typeof EventSource !== 'function') return
  if (stream && stream.readyState !== EventSource.CLOSED) return
  const query = new URLSearchParams({ key: service.key, user })
  const es = new EventSource(`${service.server}/v1/stream?${query}`)
  stream = es
  es.addEventListener('ready', schedule)
  es.addEventListener('changed', () => void refreshNews())
  es.addEventListener('state', () => void refreshNews())
  es.onerror = () => {
    if (es.readyState !== EventSource.CLOSED) return
    // Given up on by the browser: try again in a while, polling meanwhile.
    stream = null
    schedule()
    setTimeout(connect, 60_000)
  }
}

/** Something the person did with an announcement, as the service counts it. */
export function trackNews(id: string, type: NoticeEvent): void {
  const it = items.find((i) => i.id === id)
  if (it) {
    const before = JSON.stringify(it.state)
    const s = { ...it.state }
    if (type === 'seen') s.seen = true
    if (type === 'read') s.seen = s.read = true
    if (type === 'click') s.seen = s.read = s.clicked = true
    if (type === 'dismiss') s.seen = s.dismissed = true
    if (JSON.stringify(s) === before) return
    items = items.map((i) => (i === it ? { ...i, state: s } : i))
    emit()
  }
  events.push({ id, type })
  clearTimeout(eventTimer)
  eventTimer = setTimeout(() => flushEvents(), 600)
}

function flushEvents(closing = false): void {
  clearTimeout(eventTimer)
  if (!service || !events.length) return
  const batch = events.splice(0, 100)
  void fetch(`${service.server}/v1/inbox/events?key=${encodeURIComponent(service.key)}`, {
    method: 'POST',
    keepalive: closing,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    // Plain text: a simple request, without a CORS preflight.
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ user, events: batch }),
  }).catch(() => {})
  if (events.length) flushEvents(closing)
}

/** Whether the browser asks sites not to track it (Do Not Track, Global Privacy Control). */
export function doNotTrack(): boolean {
  const n = navigator as Navigator & { globalPrivacyControl?: boolean }
  return n.doNotTrack === '1' || n.globalPrivacyControl === true
}

function counting(): boolean {
  return !doNotTrack() && !absent && statsOn !== false
}

/**
 * The part of the app on screen, for the statistics: a path the caller makes
 * from the tab's name, never the page's address.
 */
export function trackPage(path: string): void {
  if (path === lastPath) return
  const first = lastPath === ''
  lastPath = path
  if (!counting()) return
  const view: (typeof pages)[number] = { type: 'pageview', path }
  if (first) {
    const from = elsewhere(document.referrer)
    if (from) view.referrer = from
  }
  if (pages.length >= 50) pages.shift()
  pages.push(view)
  if (statsOn) {
    clearTimeout(pageTimer)
    pageTimer = setTimeout(() => sendPages(), 1500)
  }
}

/** The site a visitor came from, its address alone; '' for this one or none. */
export function elsewhere(referrer: string): string {
  try {
    const u = new URL(referrer)
    return /^https?:$/.test(u.protocol) && u.origin !== location.origin ? `${u.origin}/` : ''
  } catch {
    return ''
  }
}

function sendPages(closing = false): void {
  clearTimeout(pageTimer)
  sendHappenings(closing)
  if (!service || !statsOn || !pages.length) return
  if (!counting()) {
    pages = []
    return
  }
  const batch = pages.splice(0, 50)
  void fetch(`${service.server}/v1/collect?key=${encodeURIComponent(service.key)}`, {
    method: 'POST',
    keepalive: closing,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ events: batch }),
  }).catch(() => {})
}

/**
 * Something the person did, for the statistics, named for the action, with
 * the details in props, which the service breaks down by value: the site
 * installed as an app ('install', { kind: 'pwa', system: 'android' }), a
 * language or a look chosen ('language', { language: 'fa' }; 'appearance',
 * { appearance: 'dark' }). Nothing about what's sent or received is ever one.
 */
export function trackEvent(name: string, props?: Record<string, string>): void {
  if (!counting()) return
  if (happenings.length >= 50) happenings.shift()
  happenings.push(props ? { type: 'event', name, props } : { type: 'event', name })
  if (statsOn) {
    clearTimeout(pageTimer)
    pageTimer = setTimeout(() => sendPages(), 1500)
  }
}

/**
 * The events, with this browser's made-up ID: the service looks with it for
 * an announcement it opened shortly before, to credit them to (a conversion),
 * and doesn't keep it.
 */
function sendHappenings(closing = false): void {
  if (!service || !statsOn || !happenings.length) return
  if (!counting()) {
    happenings = []
    return
  }
  const batch = happenings.splice(0, 50)
  void fetch(`${service.server}/v1/collect?key=${encodeURIComponent(service.key)}`, {
    method: 'POST',
    keepalive: closing,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ user, events: batch }),
  }).catch(() => {})
}

// ---- Notifications (web push) ----

/** Whether this browser can get notifications from a closed page at all. */
export function pushSupported(): boolean {
  return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

let pushOffer: Promise<string | null> | null = null

/** The service's key for web push, when it sends them: null when it doesn't. */
export function webPushKey(): Promise<string | null> {
  if (!service) return Promise.resolve(null)
  const { server, key } = service
  pushOffer ??= fetch(`${server}/v1/push/config?key=${encodeURIComponent(key)}`, {
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((body: { webPush?: { enabled?: unknown; publicKey?: unknown } } | null) =>
      body?.webPush?.enabled === true && typeof body.webPush.publicKey === 'string' ? body.webPush.publicKey : null,
    )
    .catch(() => {
      pushOffer = null
      return null
    })
  return pushOffer
}

/** The app's service worker, once it's running; null without one. */
async function worker(): Promise<ServiceWorkerRegistration | null> {
  const reg = await navigator.serviceWorker.getRegistration('/')
  if (!reg) return null
  if (reg.active) return reg
  return Promise.race([navigator.serviceWorker.ready, new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))])
}

async function subscription(): Promise<PushSubscription | null> {
  try {
    return (await (await worker())?.pushManager.getSubscription()) ?? null
  } catch {
    return null
  }
}

export type PushState = 'on' | 'off' | 'denied'

export async function pushState(): Promise<PushState> {
  if (!pushSupported()) return 'off'
  if (Notification.permission === 'denied') return 'denied'
  return Notification.permission === 'granted' && (await subscription()) ? 'on' : 'off'
}

/** A key as the service gives it (base64url), as bytes. */
export function keyBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

/** Who and what the service was last told: told again when any of it changes, and once a day. */
/**
 * What the service needs of a subscription: where to send and the keys to
 * encrypt with. Chrome and Firefox add an expirationTime, which versions of
 * the service before 1.7 refuse ("unknown field"), so it's left out.
 */
function subscriptionOf(sub: PushSubscription): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const json = sub.toJSON()
  return { endpoint: sub.endpoint, keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' } }
}

function pushSignature(): string {
  return [user, locale, __APP_VERSION__, tags.join(','), new Date().toISOString().slice(0, 10)].join('|')
}

async function tellService(sub: PushSubscription): Promise<void> {
  if (!service) throw new Error('no service')
  // Everyone behind one address shares the service's limit on these (a class
  // on one Wi-Fi, a mobile network): told to wait (429), it tries again after
  // Retry-After, and a little more to spread them out, up to three times.
  for (let tries = 0; ; tries++) {
    const res = await fetch(`${service.server}/v1/push/subscriptions?key=${encodeURIComponent(service.key)}`, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ user, type: 'webpush', subscription: subscriptionOf(sub), platform: 'web', locale, version: __APP_VERSION__, tags }),
    })
    if (res.ok) break
    if (res.status !== 429 || tries >= 3) throw new Error(`subscriptions: ${res.status}`)
    await new Promise((resolve) => setTimeout(resolve, retryAfter(res.headers.get('Retry-After'))))
  }
  store(PUSH_KEY, pushSignature())
}

/** How long to wait when the service says so: its Retry-After (1 to 60 seconds; 5 without one), and up to 3 seconds more. */
export function retryAfter(header: string | null, jitter = Math.random()): number {
  const seconds = Number(header)
  return Math.min(60, Math.max(1, Number.isFinite(seconds) && seconds > 0 ? seconds : 5)) * 1000 + jitter * 3000
}

/**
 * Turns notifications on, from a tap or click (browsers ask for permission
 * only then): asks, subscribes this browser, and tells the service.
 */
export async function turnPushOn(): Promise<PushState | 'failed'> {
  if (!pushSupported() || !service) return 'failed'
  const permission = await Notification.requestPermission()
  if (permission === 'denied') return 'denied'
  if (permission !== 'granted') return 'off'
  try {
    const [publicKey, reg] = await Promise.all([webPushKey(), worker()])
    if (!publicKey || !reg) return 'failed'
    const key = keyBytes(publicKey)
    let sub = await reg.pushManager.getSubscription()
    const had = sub?.options.applicationServerKey
    if (sub && had && !sameBytes(new Uint8Array(had), key)) {
      // Made for another key: of no use to this service.
      await sub.unsubscribe()
      sub = null
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    await tellService(sub)
    return 'on'
  } catch {
    return 'failed'
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** Turns notifications off: the service forgets this browser, and the browser its subscription. */
export async function turnPushOff(): Promise<void> {
  store(PUSH_KEY, null)
  const sub = await subscription()
  if (!sub) return
  if (service) {
    await fetch(`${service.server}/v1/push/unsubscribe?key=${encodeURIComponent(service.key)}`, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ type: 'webpush', endpoint: sub.endpoint }),
    }).catch(() => {
      // The service drops it the next time it can't deliver.
    })
  }
  await sub.unsubscribe().catch(() => {})
}

/** A subscription the browser renewed by itself, or a new language: the service hears it again. */
async function syncPush(): Promise<void> {
  if (!service || !pushSupported() || Notification.permission !== 'granted') return
  if (stored(PUSH_KEY) === null || stored(PUSH_KEY) === pushSignature()) return
  const sub = await subscription()
  if (sub) await tellService(sub).catch(() => {})
}

/**
 * The first time the site is opened, it offers notifications (News.tsx shows
 * the offer): where the browser can have them, the service sends them, and
 * the browser hasn't been asked before. Browsers ask for leave only after a
 * tap or click, so the offer's button is what asks. Once per browser: after
 * that, This device turns them on and off.
 */
async function offerPush(): Promise<void> {
  if (!pushSupported() || stored(PUSH_ASKED_KEY) || Notification.permission !== 'default') return
  if ((await webPushKey()) === null || stored(PUSH_ASKED_KEY)) return
  offering = true
  emit()
}

/** The offer answered: notifications turned on (the browser asks), or not now. Never offered again. */
export async function answerPushOffer(on: boolean): Promise<PushState | 'failed'> {
  store(PUSH_ASKED_KEY, '1')
  offering = false
  emit()
  return on ? turnPushOn() : 'off'
}

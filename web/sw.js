// Service worker: lets the app install, open without a network, receive
// files from the system share menu, and show the site's announcements as
// notifications once they're turned on. It never touches signaling (/ws), the
// API, health checks or version.json, so those always reach the live server.
//
// This file is a template: the build (vite.config.ts) fills in the version,
// a build id and the list of files to keep, and writes the result as /sw.js.
// Every build with different files gets a different sw.js, which is how
// browsers notice a new version.

const VERSION = __VERSION__
const BUILD = __BUILD__
const PRECACHE = __PRECACHE__

const SHELL = `yourfile-shell-${BUILD}`
const SHARE = 'yourfile-share'

// Download the whole new version before it can take over. It doesn't take
// over by itself: the open page decides when (src/lib/update.ts), so a
// transfer in progress is never cut off by an update.
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(PRECACHE)))
})

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type
  if (type === 'activate') self.skipWaiting()
  if (type === 'version' && event.ports[0]) event.ports[0].postMessage({ version: VERSION, build: BUILD })
})

// Drop the files of older versions.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key !== SHELL && key !== SHARE) await caches.delete(key)
      }
      await self.clients.claim()
    })(),
  )
})

// Wi-Fi with no way out can leave a request hanging for a long time; after
// this long, open the saved copy (Connect offline works without the server).
const PAGE_WAIT_MS = 3500

async function page(request) {
  const network = fetch(request)
  // The page varies with Accept-Language (the link preview's language, see
  // server/preview.go); any saved copy opens the same app.
  const saved = await caches.match('/', { cacheName: SHELL, ignoreVary: true })
  if (!saved) return network
  // A server error is no page to show either (the server down, or
  // Cloudflare's 52x pages when it can't reach it): use the saved copy, so
  // Connect offline still opens.
  const usable = network.then((response) => {
    if (response.status >= 500) throw new Error(`HTTP ${response.status}`)
    return response
  })
  usable.catch(() => {}) // a late failure after the saved copy was used
  let timer
  const slow = new Promise((resolve) => {
    timer = setTimeout(() => resolve(saved), PAGE_WAIT_MS)
  })
  try {
    return await Promise.race([usable, slow])
  } catch {
    return saved
  } finally {
    clearTimeout(timer)
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(receiveShare(request))
    return
  }
  if (request.method !== 'GET') return
  if (url.pathname.startsWith('/ws') || url.pathname.startsWith('/api/')) return
  if (url.pathname === '/healthz' || url.pathname === '/version.json') return
  // The help pages are pages of their own, not the app: never its saved copy.
  if (url.pathname === '/help' || url.pathname.startsWith('/help/')) return

  // Pages: the network first, so an online visit always gets the newest
  // version; the saved copy of this version when offline.
  if (request.mode === 'navigate') {
    event.respondWith(page(request))
    return
  }

  // Built assets have content hashes in their names, so a saved copy is
  // always correct.
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone()
              caches.open(SHELL).then((cache) => cache.put(request, copy))
            }
            return response
          }),
      ),
    )
  }
})

// Files and text from another app's share menu: park them in Cache Storage
// and open the app, which picks them up.
async function receiveShare(request) {
  const form = await request.formData()
  const files = form.getAll('files').filter((f) => typeof f === 'object' && f && 'name' in f)
  const text = ['title', 'text', 'url']
    .map((k) => form.get(k))
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n')

  await caches.delete(SHARE)
  const cache = await caches.open(SHARE)
  const index = []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const key = `/__share/${i}`
    index.push({ key, name: f.name, type: f.type, lastModified: f.lastModified })
    await cache.put(key, new Response(f, { headers: { 'content-type': f.type || 'application/octet-stream' } }))
  }
  await cache.put('/__share/index.json', new Response(JSON.stringify({ files: index, text })))
  return Response.redirect('/?shared=1', 303)
}

// Announcements as notifications, once the person turned them on (This
// device; src/lib/notify.ts): the site's NotifyCenter sends them through this
// browser's push service, and they show here, the page open or not. Anything
// else pushed is left alone.
self.addEventListener('push', (event) => {
  let data = null
  try {
    data = event.data ? event.data.json() : null
  } catch {
    data = null
  }
  if (!data || data.nc !== 1) return
  const options = {
    body: typeof data.body === 'string' ? data.body : '',
    dir: data.dir === 'rtl' || data.dir === 'ltr' ? data.dir : 'auto',
    lang: typeof data.lang === 'string' ? data.lang : '',
    tag: `nc-${data.id}`,
    data,
    icon: '/icons/icon-192.png',
    requireInteraction: data.display === 'modal' || data.level === 'error',
    timestamp: Date.now(),
  }
  if (typeof data.image === 'string' && data.image.startsWith('https://')) options.image = data.image
  if (Array.isArray(data.actions) && data.actions.length) {
    options.actions = data.actions.slice(0, 2).map((a, i) => ({ action: `nc-${i}`, title: String(a?.label ?? '') }))
  }
  event.waitUntil(self.registration.showNotification(String(data.title || 'yourfile.here'), options))
})

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data
  if (!data || data.nc !== 1) return
  event.notification.close()
  let url = data.url
  const pressed = /^nc-(\d+)$/.exec(event.action || '')
  if (pressed && data.actions?.[Number(pressed[1])]?.url) url = data.actions[Number(pressed[1])].url
  event.waitUntil(Promise.all([reportOpened(data), focusOrOpen(webAddress(url) ?? self.registration.scope)]))
})

/** A link it may open: a web address, or a page of this site; never javascript: and the like. */
function webAddress(url) {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const u = new URL(url, self.location.origin)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

/** The page it leads to: brought to the front if it's open, opened if not. */
async function focusOrOpen(url) {
  const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const same = open.find((c) => c.url === url && 'focus' in c)
  if (same) return same.focus()
  return self.clients.openWindow ? self.clients.openWindow(url) : null
}

/** Tells the service it was opened (for the announcement's own count), with what it came with. */
async function reportOpened(data) {
  let service = null
  try {
    const res = await fetch('/api/notify', { cache: 'no-store' })
    service = res.status === 200 ? await res.json() : null
  } catch {
    service = null
  }
  if (!service || typeof service.server !== 'string' || typeof service.key !== 'string') return
  const post = (path, body) =>
    fetch(`${service.server}${path}`, {
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(body),
    }).catch(() => {})
  const track = data.track
  await Promise.all([
    track && track.key === service.key && track.user && data.id
      ? post(`/v1/inbox/events?key=${encodeURIComponent(service.key)}`, {
          user: track.user,
          userHash: track.hash || undefined,
          events: [{ id: data.id, type: 'click' }],
        })
      : null,
    data.delivery ? post('/v1/push/opened', { delivery: data.delivery }) : null,
  ])
}

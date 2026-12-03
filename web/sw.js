// Service worker: lets the app install, open without a network, and receive
// files from the system share menu. It never touches signaling (/ws), the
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

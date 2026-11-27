// Service worker: lets the app install, open without a network, and receive
// files from the system share menu. It never touches signaling (/ws), the
// API or health checks, so transfers always talk to the live server.

const SHELL = 'yourfile-shell-v1'
const SHARE = 'yourfile-share'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => cache.addAll(['/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png']))
      .then(() => self.skipWaiting()),
  )
})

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

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(receiveShare(request))
    return
  }
  if (request.method !== 'GET') return
  if (url.pathname.startsWith('/ws') || url.pathname.startsWith('/api/') || url.pathname === '/healthz') return

  // Pages: always try the network first so updates arrive; fall back to the
  // cached app shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && url.pathname === '/') {
            const copy = response.clone()
            caches.open(SHELL).then((cache) => cache.put('/', copy))
          }
          return response
        })
        .catch(() => caches.match('/')),
    )
    return
  }

  // Built assets have content hashes in their names, so a cached copy is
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

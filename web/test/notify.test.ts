// What the app takes from the site's notification service (src/lib/notify.ts):
// an announcement is checked before it's shown, its links lead only to web
// addresses or this site, its display settings are kept to what each kind
// can have, the statistics say where a visitor came from by the site's
// address alone, and the tags name the kind of system and an installed app.
import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { elsewhere, keyBytes, notice, retryAfter, safeHref, webTags } from '../src/lib/notify'

;(globalThis as { location?: unknown }).location = new URL('https://yourfile.here/#nearby')

test('an announcement is read as the service sends it', () => {
  const it = notice({
    id: '01M93',
    display: 'banner',
    level: 'warning',
    title: 'Tonight',
    html: '<p>Down at <strong>22:00</strong></p>',
    text: 'Down at 22:00',
    locale: 'fa',
    dir: 'rtl',
    imageUrl: 'https://notify.example.com/i.png',
    url: 'https://example.com/status',
    actions: [
      { id: 'a', label: 'Status', url: 'https://example.com/status' },
      { id: 'b', label: 'Bad', url: 'javascript:alert(1)' },
      { id: 'c', label: '' },
    ],
    dismissible: false,
    inbox: false,
    appearance: { position: 'bottom', size: 'large', duration: 5, delay: 7200 },
    createdAt: '2026-12-05T15:00:34.164Z',
    state: { seen: true, read: false, clicked: false, dismissed: false },
  })
  assert.ok(it)
  assert.equal(it.display, 'banner')
  assert.equal(it.level, 'warning')
  assert.equal(it.dir, 'rtl')
  assert.equal(it.dismissible, false)
  assert.deepEqual(it.appearance, { position: 'bottom', size: 'large', duration: 5, delay: 3600 })
  assert.equal(it.createdAt, Date.parse('2026-12-05T15:00:34.164Z'))
  assert.deepEqual(it.state, { seen: true, read: false, clicked: false, dismissed: false })
  // The bad link is no link; one without words isn't a button.
  assert.deepEqual(
    it.actions.map((a) => [a.label, a.url]),
    [
      ['Status', 'https://example.com/status'],
      ['Bad', ''],
    ],
  )
})

test('what isn’t one is dropped, and unknown kinds become safe ones', () => {
  assert.equal(notice(null), null)
  assert.equal(notice({ id: 'x' }), null)
  assert.equal(notice({ title: 'no id' }), null)
  const it = notice({ id: 'x', title: 'T', display: 'popup', level: 'loud', imageUrl: 'http://plain.example/i.png', url: '//evil.example' })
  assert.ok(it)
  assert.equal(it.display, 'inbox')
  assert.equal(it.inbox, true)
  assert.equal(it.level, 'info')
  assert.equal(it.imageUrl, '', 'pictures over HTTPS only')
  assert.equal(it.url, '')
  assert.equal(it.dismissible, true)
})

test('links lead to web addresses or this site only', () => {
  for (const good of ['https://example.com/a', 'http://example.com', '/#device', '#about/privacy', '?lang=fa']) {
    assert.equal(safeHref(good), good)
  }
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', '/\\evil.example', 'file:///etc', 'mailto:a@b', '']) {
    assert.equal(safeHref(bad), null, bad)
  }
})

test('where a visitor came from: the other site’s address alone', () => {
  assert.equal(elsewhere('https://news.example.com/story?id=7#top'), 'https://news.example.com/')
  assert.equal(elsewhere('https://yourfile.here/abcde'), '', 'this site')
  assert.equal(elsewhere(''), '')
  assert.equal(elsewhere('android-app://com.example'), '')
})

test('the service’s push key, from base64url to bytes', () => {
  const bytes = Uint8Array.from({ length: 65 }, (_, i) => (i * 37 + 4) % 256)
  const text = Buffer.from(bytes).toString('base64url')
  assert.ok(!text.includes('=') && !text.includes('+') && !text.includes('/'))
  assert.deepEqual(Array.from(keyBytes(text)), Array.from(bytes))
})

test('display settings: only what each kind can have, and none for one meant for a list', () => {
  const toast = notice({ id: 't', title: 'T', display: 'toast', appearance: { position: 'top-start', size: 'huge', duration: 0 } })
  assert.deepEqual(toast?.appearance, { position: 'top-start', size: 'medium', duration: 0, delay: 0 })
  const banner = notice({ id: 'b', title: 'B', display: 'banner', appearance: { position: 'top-start', size: 'small' } })
  assert.deepEqual(banner?.appearance, { position: '', size: 'small', duration: null, delay: 0 })
  const modal = notice({ id: 'm', title: 'M', display: 'modal', appearance: { position: 'top', duration: -1, delay: 'soon' } })
  assert.deepEqual(modal?.appearance, { position: 'top', size: 'medium', duration: null, delay: 0 })
  const listed = notice({ id: 'i', title: 'I', display: 'inbox', appearance: { position: 'bottom', delay: 5 } })
  assert.deepEqual(listed?.appearance, { position: '', size: 'medium', duration: null, delay: 0 })
})

test('tags: the kind of system, and an installed app', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
  const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
  assert.deepEqual(webTags(iphone, 5, true), ['ios', 'installed'])
  assert.deepEqual(webTags(ipad, 5, false), ['ios'], 'an iPad asks as a Mac does')
  assert.deepEqual(webTags(ipad, 0, false), ['macos'])
  assert.deepEqual(webTags('Mozilla/5.0 (Linux; Android 14; 23078PND5G) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', 5, false), ['android'])
  assert.deepEqual(webTags('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 0, true), ['chromeos', 'installed'])
  assert.deepEqual(webTags('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 0, false), ['windows'])
  assert.deepEqual(webTags('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 0, false), ['linux'])
  assert.deepEqual(webTags('', 0, false), [])
})

test('told to wait: its Retry-After, kept between 1 and 60 seconds, and up to 3 seconds more', () => {
  assert.equal(retryAfter('2', 0), 2000)
  assert.equal(retryAfter('2', 1), 5000)
  assert.equal(retryAfter(null, 0), 5000)
  assert.equal(retryAfter('soon', 0), 5000)
  assert.equal(retryAfter('0', 0), 5000)
  assert.equal(retryAfter('600', 0), 60000)
})

// What the app takes from the site's notification service (src/lib/notify.ts):
// an announcement is checked before it's shown, its links lead only to web
// addresses or this site, and the statistics say where a visitor came from by
// the site's address alone.
import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { elsewhere, keyBytes, notice, safeHref } from '../src/lib/notify'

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
    appearance: { position: 'top-end', duration: 5 },
    createdAt: '2026-12-05T15:00:34.164Z',
    state: { seen: true, read: false, clicked: false, dismissed: false },
  })
  assert.ok(it)
  assert.equal(it.display, 'banner')
  assert.equal(it.level, 'warning')
  assert.equal(it.dir, 'rtl')
  assert.equal(it.dismissible, false)
  assert.equal(it.top, true)
  assert.equal(it.duration, 5)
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

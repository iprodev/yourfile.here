import './setup'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { LANGS, PAGES, render } from '../help/render'
import type { Site } from '../help/site'
import type { Catalog, Lang } from '../src/lib/i18n'
import { webpSize } from '../scripts/webp.mjs'
import faHelp from '../help/i18n/fa.json'
import faApp from '../src/i18n/fa.json'

/** Where a page is made: any screenshot it asks for is there. */
const at = (lang: Lang): Site => ({
  lang,
  appStyles: ['/assets/index-app.css'],
  style: '/help/assets/help-x.css',
  script: '/help/assets/theme-x.js',
  shots: new Proxy({} as Site['shots'], {
    get: (_, name) => ({ src: `/help/assets/${lang}-${String(name)}.webp`, width: 780, height: 1688 }),
  }),
  preview: { src: '/og.jpg?v=1', width: 1200, height: 630 },
  origin: '__ORIGIN__',
})

const pages = [undefined, ...PAGES.map((p) => p.id)]

test('every help page is a whole page in its language, its pictures with words and sizes', () => {
  for (const id of pages) {
    const html = render(at('en'), {}, id)
    assert.match(html, /^<!doctype html>\n<html lang="en" dir="ltr" class="help-root">/)
    assert.equal(html.match(/<h1[ >]/g)?.length, 1, `${id}: one heading`)
    assert.match(html, new RegExp(`<link rel="canonical" href="__ORIGIN__/help/en/${id ? `${id}/` : ''}"`))
    // Attributes' names in HTML are the same in any case (React writes hrefLang).
    for (const lang of LANGS) assert.match(html, new RegExp(`hreflang="${lang}"`, 'i'), `${id}: no link to ${lang}`)
    for (const [img] of html.matchAll(/<img [^>]*>/g)) {
      assert.match(img, / alt="[^"]+"/, `${id}: a picture without words: ${img}`)
      assert.match(img, / width="780" height="1688"/)
    }
    // What the server's Content-Security-Policy lets in: no inline styles or scripts.
    assert.ok(!/ style="/.test(html), `${id}: an inline style`)
    assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]), ['<script src="/help/assets/theme-x.js">'])
  }
})

test('their links go to pages that are there', () => {
  const there = new Set(LANGS.flatMap((lang) => pages.map((id) => `/help/${lang}/${id ? `${id}/` : ''}`)))
  for (const id of pages) {
    const html = render(at('en'), {}, id)
    for (const [, href] of html.matchAll(/ href="(\/help\/[^"]*)"/g)) {
      if (href.startsWith('/help/assets/')) continue
      assert.ok(there.has(href), `${id}: a link to ${href}, which isn't a page`)
    }
  }
})

test('in Persian, right to left, with the app’s own names for its buttons', () => {
  const catalog = { ...faApp, ...faHelp } as Catalog
  const html = render(at('fa'), catalog, 'send-by-link')
  assert.match(html, /<html lang="fa" dir="rtl"/)
  assert.ok(html.includes('ارسال فایل با لینک'), 'the title in Persian')
  // "Choose files", as the app's Persian says it.
  assert.ok(html.includes('<b class="ui ui--short">انتخاب فایل‌ها</b>'))
  assert.ok(html.includes('/help/assets/fa-link-home.webp'))
})

test('a screenshot’s size, from its header', () => {
  const shot = readFileSync(join(process.cwd(), 'help/shots/en/link-home.webp'))
  assert.deepEqual(webpSize(shot), { width: 780, height: 1688 })
  assert.throws(() => webpSize(Buffer.from('not a picture at all')))
})

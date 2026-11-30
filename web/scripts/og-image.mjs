// Draws public/og.jpg, the picture in link previews (Open Graph), with
// Chrome: Pip on the way across the app's gradient, and the wordmark. No
// words in it besides the name, so one picture serves every language; the
// title and description beside it are translated (src/lib/preview.ts).
// Platforms that show a square cut it from the middle, so everything that
// matters stays in the middle 630 px.
//
//   node scripts/og-image.mjs        (CHROME_PATH if Chrome isn't at /usr/bin/google-chrome)
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const WEB = fileURLToPath(new URL('..', import.meta.url))
const WIDTH = 1200
const HEIGHT = 630
// The app's own typeface, inline: a page opened this way can't load files.
const font = readFileSync(`${WEB}node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2`).toString('base64')

// Pip, as in src/components/Pip.tsx (the waving mood).
const BODY = 'M20 6H55L76 27V84Q76 91 69 91H20Q13 91 13 84V13Q13 6 20 6Z'
const FOLD = 'M55 6V20Q55 27 62 27H76'
const INK = '#101511'

const pip = `
<svg class="pip" viewBox="-4 -4 98 104" aria-hidden="true">
  <g fill="none" stroke="${INK}" stroke-linecap="round" stroke-width="4.5">
    <path d="M77 52L86 40"/>
    <path d="M13 57L6 65"/>
  </g>
  <path d="${BODY}" fill="#FFFFFF" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
  <path d="${FOLD}" fill="#C9F06A" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
  <ellipse cx="34" cy="47" rx="4.2" ry="5.6" fill="${INK}"/>
  <ellipse cx="55" cy="47" rx="4.2" ry="5.6" fill="${INK}"/>
  <circle cx="26" cy="59" r="4.5" fill="#FFB4C2"/>
  <circle cx="63" cy="59" r="4.5" fill="#FFB4C2"/>
  <path d="M37 59Q44.5 67 52 59" fill="none" stroke="${INK}" stroke-width="3.5" stroke-linecap="round"/>
</svg>`

// Where Pip has just been: three strokes trailing behind, shortest last.
const trail = `
<svg class="trail" viewBox="0 0 200 120" aria-hidden="true">
  <g stroke="${INK}" stroke-linecap="round" stroke-width="9" opacity="0.9">
    <path d="M70 26H190"/>
    <path d="M30 60H190"/>
    <path d="M100 94H190"/>
  </g>
</svg>`

const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
@font-face { font-family: Manrope; src: url(data:font/woff2;base64,${font}) format('woff2-variations'); font-weight: 200 800; }
* { margin: 0; box-sizing: border-box; }
html, body { width: ${WIDTH}px; height: ${HEIGHT}px; }
body {
  position: relative;
  overflow: hidden;
  background: linear-gradient(125deg, #e9f542 0%, #b8f056 46%, #43e29c 100%);
  font-family: Manrope, sans-serif;
  color: ${INK};
}
.pip { position: absolute; width: 268px; left: 486px; top: 88px; transform: rotate(-9deg); }
.trail { position: absolute; width: 200px; left: 300px; top: 194px; transform: rotate(-9deg); }
.name {
  position: absolute; left: 0; right: 0; top: 418px;
  text-align: center; font-size: 84px; font-weight: 800; letter-spacing: -0.03em; line-height: 1;
}
</style></head><body>
${trail}
${pip}
<div class="name">yourfile.here</div>
</body></html>`

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox'],
})
try {
  const page = await browser.newPage()
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 })
  await page.setContent(html, { waitUntil: 'load' })
  await page.evaluate(() => document.fonts.ready)
  if (!(await page.evaluate(() => document.fonts.check('800 84px Manrope')))) throw new Error('Manrope did not load')
  // JPEG: the gradient makes a PNG three times the size, and WhatsApp skips
  // pictures much over 300 KB.
  const picture = await page.screenshot({ type: 'jpeg', quality: 90, clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } })
  const out = `${WEB}public/og.jpg`
  writeFileSync(out, picture)
  console.log(`${out}: ${WIDTH}×${HEIGHT}, ${Math.round(picture.length / 1024)} KB`)
} finally {
  await browser.close()
}

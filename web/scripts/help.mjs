// The help pages (help/), made after the app (npm run build does both):
// every topic in every language, as HTML the server sends as it is, in
// ../server/public/help/<lang>/[<page>/]index.html. Their stylesheet, script
// and screenshots go in help/assets/, named by a hash of what's in them, so
// they can be kept for good; the pages link the app's own stylesheet too.
//
//   node scripts/help.mjs
//
// The texts are translated like the app's (help/i18n/<lang>.json, see
// scripts/i18n.mjs); the screenshots are in help/shots/<lang>/
// (scripts/help-shots.mjs makes them), English's where a language has none.
// The pages say the site's address as __ORIGIN__, which the server fills in.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'
import { webpSize } from './webp.mjs'

const WEB = fileURLToPath(new URL('..', import.meta.url))
const HELP = join(WEB, 'help')
const OUT = join(WEB, '../server/public')
const ORIGIN = '__ORIGIN__'

const hash = (data) => createHash('sha256').update(data).digest('hex').slice(0, 10)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

async function main() {
  if (!existsSync(join(OUT, 'index.html'))) throw new Error('help: build the app first (npm run build)')

  // The pages' maker, bundled for Node, as scripts/unit.mjs does the tests.
  const made = mkdtempSync(join(tmpdir(), 'yourfile-help-'))
  let maker
  try {
    await build({
      configFile: false,
      logLevel: 'warn',
      build: {
        ssr: true,
        outDir: made,
        emptyOutDir: true,
        minify: false,
        rollupOptions: { input: { render: join(HELP, 'render.tsx') }, output: { format: 'es', entryFileNames: '[name].mjs' } },
      },
      ssr: { noExternal: true },
    })
    maker = await import(pathToFileURL(join(made, 'render.mjs')).href)
  } finally {
    rmSync(made, { recursive: true, force: true })
  }
  const { render, PAGES, LANGS } = maker

  const out = join(OUT, 'help')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(join(out, 'assets'), { recursive: true })
  const put = (name, data) => {
    const ext = extname(name)
    const file = `${basename(name, ext)}-${hash(data)}${ext}`
    writeFileSync(join(out, 'assets', file), data)
    return `/help/assets/${file}`
  }

  const index = readFileSync(join(OUT, 'index.html'), 'utf8')
  const appStyles = [...index.matchAll(/<link rel="stylesheet"[^>]*?href="([^"]+)"/g)].map((m) => m[1])
  if (!appStyles.length) throw new Error("help: the app's index.html links no stylesheet")
  const preview = readJson(join(OUT, 'og.json')).image
  const style = put('help.css', readFileSync(join(HELP, 'help.css')))
  const script = put('theme.js', readFileSync(join(HELP, 'theme.js')))

  // Screenshots: each language's own, else English's.
  const shotsOf = (lang) => {
    const dir = join(HELP, 'shots', lang)
    if (!existsSync(dir)) return {}
    return Object.fromEntries(
      readdirSync(dir)
        .filter((name) => name.endsWith('.webp'))
        .map((name) => {
          const data = readFileSync(join(dir, name))
          return [basename(name, '.webp'), { src: put(`${lang}-${name}`, data), ...webpSize(data) }]
        }),
    )
  }
  const english = shotsOf('en')

  const catalogOf = (lang) => {
    if (lang === 'en') return {}
    const app = readJson(join(WEB, 'src/i18n', `${lang}.json`))
    const own = join(HELP, 'i18n', `${lang}.json`)
    return { ...app, ...(existsSync(own) ? readJson(own) : {}) }
  }

  let pages = 0
  const borrowed = new Set()
  for (const lang of LANGS) {
    const own = lang === 'en' ? english : shotsOf(lang)
    for (const name of Object.keys(english)) if (!own[name]) borrowed.add(`${lang}/${name}`)
    const site = { lang, appStyles, style, script, shots: { ...english, ...own }, preview: { src: preview.path, width: preview.width, height: preview.height }, origin: ORIGIN }
    const catalog = catalogOf(lang)
    const write = (id) => {
      const dir = id ? join(out, lang, id) : join(out, lang)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'index.html'), render(site, catalog, id))
      pages++
    }
    write(undefined)
    for (const page of PAGES) write(page.id)
  }

  // For search engines: every page, with its other languages.
  const urls = [undefined, ...PAGES.map((p) => p.id)].flatMap((id) =>
    LANGS.map((lang) => {
      const path = (code) => `${ORIGIN}/help/${code}/${id ? `${id}/` : ''}`
      const alternates = LANGS.map((code) => `    <xhtml:link rel="alternate" hreflang="${code}" href="${path(code)}"/>`).join('\n')
      return `  <url>\n    <loc>${path(lang)}</loc>\n${alternates}\n  </url>`
    }),
  )
  writeFileSync(
    join(out, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`,
  )

  console.log(`help: ${pages} pages in ${LANGS.length} languages`)
  if (borrowed.size) console.log(`help: English screenshots where a language has none yet: ${[...borrowed].join(', ')}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message ?? e)
    process.exit(1)
  })
}

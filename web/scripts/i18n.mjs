// Checks the translations in src/i18n/*.json against the English texts in
// the code: every t('…'), tx('…') and msg('…') with a plain string, here and
// in the app's interface (app/ui/lib, Dart). The app carries its own texts'
// translations (app/ui/assets/i18n/), which are made from these catalogs and
// checked against them: they're translated here, once, for both.
//
// The help pages (help/) have catalogs of their own (help/i18n/*.json), for
// the texts only they say, so the app doesn't carry them; a button's name
// they mention comes from the app's catalog, as the app says it.
//
//   node scripts/i18n.mjs                   check every catalog (fails on a gap)
//   node scripts/i18n.mjs missing fa        print fa's missing texts, to translate
//   node scripts/i18n.mjs help-missing fa   the same for the help pages
//   node scripts/i18n.mjs texts             print every text with its id
//   node scripts/i18n.mjs app               write the app's catalogs from these
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB = fileURLToPath(new URL('..', import.meta.url))
const SRC = join(WEB, 'src')
// The app's interface: its own code, not what the bridge generates.
const APP = join(WEB, '../app/ui/lib')
const CATALOGS = join(SRC, 'i18n')
const APP_CATALOGS = join(WEB, '../app/ui/assets/i18n')
const HELP = join(WEB, 'help')
const HELP_CATALOGS = join(HELP, 'i18n')
const FORMS = new Set(['zero', 'one', 'two', 'few', 'many', 'other'])

/** Same as idOf in src/lib/i18n.ts. */
function idOf(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function files(dir, kind = /\.tsx?$/, skip = 'i18n') {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === skip ? [] : files(path, kind, skip)
    return kind.test(name) ? [path] : []
  })
}

function unescape(body) {
  return body.replace(/\\(u\{[0-9a-f]+\}|u[0-9a-f]{4}|x[0-9a-f]{2}|.)/gi, (_, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16))
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16))
    return { n: '\n', t: '\t' }[e] ?? e
  })
}

/** Every text the code shows, by id; `help` marks the ones only the help pages say. */
function texts() {
  const found = new Map()
  const call = /\b(?:t|tx|msg)\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\$])*)`)/g
  const app = new Set(files(APP, /\.dart$/, 'rust'))
  const help = new Set(files(HELP))
  const site = new Set()
  for (const path of [...files(SRC), ...app, ...help]) {
    const source = readFileSync(path, 'utf8')
    for (const m of source.matchAll(call)) {
      const text = unescape(m[1] ?? m[2] ?? m[3])
      const id = idOf(text)
      const seen = found.get(id)
      if (seen && seen.text !== text) throw new Error(`two texts share the id ${id}: "${seen.text}" and "${text}"`)
      if (seen) seen.where.add(relative(WEB, path))
      else found.set(id, { text, where: new Set([relative(WEB, path)]) })
      if (app.has(path)) found.get(id).app = true
      if (!help.has(path)) site.add(id)
    }
  }
  for (const [id, text] of found) if (!site.has(id)) text.help = true
  return found
}

/** The app's catalog for a language: its own texts, out of the whole catalog. */
function appCatalog(catalog) {
  const own = Object.fromEntries(Object.entries(catalog).filter(([id]) => all.get(id)?.app))
  return JSON.stringify(own, null, 1) + '\n'
}

const placeholders = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',')
const withoutN = (s) => placeholders(s).split(',').filter((p) => p && p !== 'n').join(',')

const every = texts()
// The app's catalogs have what the app and the site say; the help pages' the rest.
const all = new Map([...every].filter(([, text]) => !text.help))
const help = new Map([...every].filter(([, text]) => text.help))
const [mode, lang] = process.argv.slice(2)

if (mode === 'texts') {
  for (const [id, { text }] of every) console.log(`${id}\t${JSON.stringify(text)}`)
  process.exit(0)
}

const langs = readdirSync(CATALOGS)
  .filter((n) => n.endsWith('.json'))
  .map((n) => n.slice(0, -5))
  .sort()

if (mode === 'missing' || mode === 'help-missing') {
  const [dir, texts] = mode === 'missing' ? [CATALOGS, all] : [HELP_CATALOGS, help]
  const path = join(dir, `${lang}.json`)
  const catalog = langs.includes(lang) && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const missing = Object.fromEntries([...texts].filter(([id]) => !(id in catalog)).map(([id, { text }]) => [id, text]))
  console.log(JSON.stringify(missing, null, 1))
  process.exit(0)
}

if (mode === 'app') {
  mkdirSync(APP_CATALOGS, { recursive: true })
  for (const name of readdirSync(APP_CATALOGS)) if (!langs.includes(name.replace(/\.json$/, ''))) rmSync(join(APP_CATALOGS, name))
  for (const code of langs) {
    const catalog = JSON.parse(readFileSync(join(CATALOGS, `${code}.json`), 'utf8'))
    writeFileSync(join(APP_CATALOGS, `${code}.json`), appCatalog(catalog))
  }
  console.log(`the app's catalogs: ${[...all.values()].filter((t) => t.app).length} texts in ${langs.length} languages`)
  process.exit(0)
}

let problems = 0
const problem = (message) => {
  problems++
  console.log(`  ${message}`)
}
/** A catalog against the texts it should have: every one, translated, with the same placeholders, and nothing else. */
function check(catalog, texts, where) {
  for (const [id, { text }] of texts) {
    if (!(id in catalog)) {
      problem(`${where}missing ${id} ${JSON.stringify(text)}`)
      continue
    }
    const value = catalog[id]
    const forms = typeof value === 'string' ? { other: value } : value
    for (const [form, translated] of Object.entries(forms)) {
      if (!FORMS.has(form) || typeof translated !== 'string') problem(`${id}: bad plural form "${form}"`)
      else if (
        // A form for one or two may leave the number out ("a file", "two files").
        form === 'other' || !['one', 'two', 'zero'].includes(form)
          ? placeholders(translated) !== placeholders(text)
          : withoutN(translated) !== withoutN(text)
      )
        problem(`${where}${id}: placeholders {${placeholders(translated)}} instead of {${placeholders(text)}} in ${JSON.stringify(translated)}`)
    }
  }
  for (const id of Object.keys(catalog)) if (!texts.has(id)) problem(`${where}unused ${id} ${JSON.stringify(catalog[id])}`)
}

for (const code of langs) {
  const catalog = JSON.parse(readFileSync(join(CATALOGS, `${code}.json`), 'utf8'))
  console.log(`${code}: ${Object.keys(catalog).length} of ${all.size}`)
  check(catalog, all, '')
  const helpPath = join(HELP_CATALOGS, `${code}.json`)
  const helpCatalog = existsSync(helpPath) ? JSON.parse(readFileSync(helpPath, 'utf8')) : {}
  console.log(`${code} (help pages): ${Object.keys(helpCatalog).length} of ${help.size}`)
  check(helpCatalog, help, 'help: ')
  if (existsSync(APP)) {
    const path = join(APP_CATALOGS, `${code}.json`)
    if (!existsSync(path) || readFileSync(path, 'utf8') !== appCatalog(catalog))
      problem(`the app's ${code}.json is behind this one: "node scripts/i18n.mjs app" writes it`)
  }
}
if (existsSync(APP_CATALOGS))
  for (const name of readdirSync(APP_CATALOGS))
    if (!langs.includes(name.replace(/\.json$/, ''))) problem(`the app has a catalog this folder doesn't: ${name}`)
if (problems) {
  console.log(`${problems} problem(s). "node scripts/i18n.mjs missing <lang>" lists what to translate.`)
  process.exit(1)
}
console.log(`${all.size} texts and ${help.size} for the help pages, translated into ${langs.length} languages`)

// Checks the translations in src/i18n/*.json against the English texts in
// the code: every t('…'), tx('…') and msg('…') with a plain string.
//
//   node scripts/i18n.mjs              check every catalog (fails on a gap)
//   node scripts/i18n.mjs missing fa   print fa's missing texts, to translate
//   node scripts/i18n.mjs texts        print every text with its id
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const WEB = fileURLToPath(new URL('..', import.meta.url))
const SRC = join(WEB, 'src')
const CATALOGS = join(SRC, 'i18n')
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

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'i18n' ? [] : files(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

function unescape(body) {
  return body.replace(/\\(u\{[0-9a-f]+\}|u[0-9a-f]{4}|x[0-9a-f]{2}|.)/gi, (_, e) => {
    if (e[0] === 'u' && e.length > 1) return String.fromCodePoint(parseInt(e.replace(/[u{}]/g, ''), 16))
    if (e[0] === 'x' && e.length === 3) return String.fromCharCode(parseInt(e.slice(1), 16))
    return { n: '\n', t: '\t' }[e] ?? e
  })
}

/** Every text the code shows, by id. */
function texts() {
  const found = new Map()
  const call = /\b(?:t|tx|msg)\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\$])*)`)/g
  for (const path of files(SRC)) {
    const source = readFileSync(path, 'utf8')
    for (const m of source.matchAll(call)) {
      const text = unescape(m[1] ?? m[2] ?? m[3])
      const id = idOf(text)
      const seen = found.get(id)
      if (seen && seen.text !== text) throw new Error(`two texts share the id ${id}: "${seen.text}" and "${text}"`)
      if (seen) seen.where.add(relative(WEB, path))
      else found.set(id, { text, where: new Set([relative(WEB, path)]) })
    }
  }
  return found
}

const placeholders = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',')
const withoutN = (s) => placeholders(s).split(',').filter((p) => p && p !== 'n').join(',')

const all = texts()
const [mode, lang] = process.argv.slice(2)

if (mode === 'texts') {
  for (const [id, { text }] of all) console.log(`${id}\t${JSON.stringify(text)}`)
  process.exit(0)
}

const langs = readdirSync(CATALOGS)
  .filter((n) => n.endsWith('.json'))
  .map((n) => n.slice(0, -5))
  .sort()

if (mode === 'missing') {
  const catalog = langs.includes(lang) ? JSON.parse(readFileSync(join(CATALOGS, `${lang}.json`), 'utf8')) : {}
  const missing = Object.fromEntries([...all].filter(([id]) => !(id in catalog)).map(([id, { text }]) => [id, text]))
  console.log(JSON.stringify(missing, null, 1))
  process.exit(0)
}

let problems = 0
const problem = (message) => {
  problems++
  console.log(`  ${message}`)
}
for (const code of langs) {
  const catalog = JSON.parse(readFileSync(join(CATALOGS, `${code}.json`), 'utf8'))
  console.log(`${code}: ${Object.keys(catalog).length} of ${all.size}`)
  for (const [id, { text }] of all) {
    if (!(id in catalog)) {
      problem(`missing ${id} ${JSON.stringify(text)}`)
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
        problem(`${id}: placeholders {${placeholders(translated)}} instead of {${placeholders(text)}} in ${JSON.stringify(translated)}`)
    }
  }
  for (const id of Object.keys(catalog)) if (!all.has(id)) problem(`unused ${id} ${JSON.stringify(catalog[id])}`)
}
if (problems) {
  console.log(`${problems} problem(s). "node scripts/i18n.mjs missing <lang>" lists what to translate.`)
  process.exit(1)
}
console.log(`${all.size} texts, translated into ${langs.length} languages`)

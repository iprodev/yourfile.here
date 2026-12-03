import { Fragment, createElement, type ReactNode, useSyncExternalStore } from 'react'

/**
 * The app's languages. English is written in the code itself; every other
 * language is a catalog in src/i18n/<code>.json, loaded when it's chosen.
 * A catalog maps each English text's id (see idOf) to its translation, or,
 * for a text with a count in it, to one translation per plural form
 * (Intl.PluralRules: zero, one, two, few, many, other).
 * `npm run i18n` checks every catalog against the texts in the code.
 */
export const LANGUAGES = {
  en: { name: 'English', dir: 'ltr' },
  fa: { name: 'فارسی', dir: 'rtl' },
  ckb: { name: 'کوردیی ناوەندی', dir: 'rtl' },
  kmr: { name: 'Kurmancî', dir: 'ltr' },
  ar: { name: 'العربية', dir: 'rtl' },
  tr: { name: 'Türkçe', dir: 'ltr' },
  fr: { name: 'Français', dir: 'ltr' },
  es: { name: 'Español', dir: 'ltr' },
  pt: { name: 'Português', dir: 'ltr' },
  de: { name: 'Deutsch', dir: 'ltr' },
  sv: { name: 'Svenska', dir: 'ltr' },
} as const

export type Lang = keyof typeof LANGUAGES
type Plural = Partial<Record<Intl.LDMLPluralRule, string>>
export type Catalog = Record<string, string | Plural>

const KEY = 'yourfile.lang'
const loaders = import.meta.glob<Catalog>('../i18n/*.json', { import: 'default' })

let lang: Lang = 'en'
let catalog: Catalog = {}
let numbers = new Intl.NumberFormat('en')
let tenths = new Intl.NumberFormat('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
let plurals = new Intl.PluralRules('en')
let days = new Intl.DateTimeFormat('en', { dateStyle: 'medium' })
let clocks = new Intl.DateTimeFormat('en', { timeStyle: 'short' })
let version = 0
const listeners = new Set<() => void>()

/** The language a browser asks for, of the ones the app has; English if none. */
export function detectLang(wanted: readonly string[] = navigator.languages ?? [navigator.language]): Lang {
  for (const raw of wanted) {
    const tag = raw.toLowerCase()
    const base = tag.split('-')[0]
    // Kurdish: Sorani (Arabic script, Iraq and Iran) or Kurmanji (Latin script).
    if (base === 'ckb' || (base === 'ku' && /-(arab|iq|ir)\b/.test(tag))) return 'ckb'
    if (base === 'kmr' || base === 'ku') return 'kmr'
    if (base === 'prs') return 'fa'
    if (base in LANGUAGES) return base as Lang
  }
  return 'en'
}

/** The language the person picked in This device, or null to follow the browser. */
export function chosenLang(): Lang | null {
  try {
    const value = localStorage.getItem(KEY)
    return value && value in LANGUAGES ? (value as Lang) : null
  } catch {
    return null
  }
}

/** The language a link asks for, like /?lang=fa (the link previews' language links), or null. */
export function linkLang(search: string = location.search): Lang | null {
  const value = new URLSearchParams(search).get('lang')
  return value && Object.hasOwn(LANGUAGES, value) ? (value as Lang) : null
}

export function currentLang(): Lang {
  return lang
}

/** Loads a language and switches the page to it (call before the first render too). */
export async function setLang(next: Lang): Promise<void> {
  const loaded = next === 'en' ? {} : await loaders[`../i18n/${next}.json`]?.().catch(() => null)
  if (next !== 'en' && !loaded) return
  setCatalog(next, loaded ?? {})
  const root = document.documentElement
  root.lang = next
  root.dir = LANGUAGES[next].dir
  version++
  listeners.forEach((l) => l())
}

/**
 * Switches to a language whose catalog is at hand, without a page to change:
 * the help pages are made this way, ahead of time (help/render.tsx).
 */
export function setCatalog(next: Lang, loaded: Catalog): void {
  lang = next
  catalog = loaded
  // Intl knows Kurmanji as "ku".
  const intl = next === 'kmr' ? 'ku' : next
  numbers = safe(() => new Intl.NumberFormat(intl, { maximumFractionDigits: 1 }), new Intl.NumberFormat('en'))
  tenths = safe(
    () => new Intl.NumberFormat(intl, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    new Intl.NumberFormat('en', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  )
  plurals = safe(() => new Intl.PluralRules(intl), new Intl.PluralRules('en'))
  days = safe(() => new Intl.DateTimeFormat(intl, { dateStyle: 'medium' }), new Intl.DateTimeFormat('en', { dateStyle: 'medium' }))
  clocks = safe(() => new Intl.DateTimeFormat(intl, { timeStyle: 'short' }), new Intl.DateTimeFormat('en', { timeStyle: 'short' }))
}

/** Remembers the person's pick (null: follow the browser) and switches to it. */
export function chooseLang(next: Lang | null): Promise<void> {
  try {
    if (next) localStorage.setItem(KEY, next)
    else localStorage.removeItem(KEY)
  } catch {
    // Private mode: it lasts until the page closes.
  }
  return setLang(next ?? detectLang())
}

/** Re-renders the component (the app's root) when the language changes. */
export function useLang(): Lang {
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => version,
  )
  return lang
}

/** A number written the language's way (Persian digits in Persian, say); `tenth` keeps one decimal. */
export function num(n: number, tenth = false): string {
  return (tenth ? tenths : numbers).format(n)
}

/** A day written the language's way (in Persian, by the calendar Persian goes by). */
export function day(at: number): string {
  return days.format(at)
}

/** A time of day written the language's way. */
export function clock(at: number): string {
  return clocks.format(at)
}

/** The language's comma between two parts of a phrase (", " or "، "). */
export function comma(): string {
  return t('{a}, {b}', { a: '', b: '' })
}

type Params = Record<string, string | number>

/**
 * The text in the current language. `{name}` in it is replaced by params.name;
 * numbers are written the language's way, and `n` picks the plural form.
 */
export function t(text: string, params?: Params): string {
  const found = catalog[idOf(text)]
  let out = typeof found === 'string' ? found : found ? pickPlural(found, params?.n) : text
  if (params) {
    out = out.replace(/\{(\w+)\}/g, (whole, key: string) =>
      key in params ? (typeof params[key] === 'number' ? num(params[key] as number) : String(params[key])) : whole,
    )
  }
  return out
}

/** t() for markup: `{name}` can be an element (a link inside a sentence, say). */
export function tx(text: string, parts: Record<string, ReactNode>): ReactNode {
  const out = t(text)
  const pieces = out.split(/\{(\w+)\}/g)
  return createElement(
    Fragment,
    null,
    ...pieces.map((piece, i) => (i % 2 === 1 ? createElement(Fragment, { key: i }, piece in parts ? parts[piece] : `{${piece}}`) : piece)),
  )
}

function pickPlural(forms: Plural, n: string | number | undefined): string {
  const count = typeof n === 'number' ? n : Number(n)
  const rule = Number.isFinite(count) ? plurals.select(count) : 'other'
  return forms[rule] ?? forms.other ?? Object.values(forms)[0] ?? ''
}

/** A text's id in the catalogs: FNV-1a of the English text, in base 36. */
export function idOf(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function safe<T>(make: () => T, fallback: T): T {
  try {
    return make()
  } catch {
    return fallback
  }
}

/** Marks a text for translation where it's defined (a list of labels, say); t() it where it's shown. */
export const msg = (text: string): string => text

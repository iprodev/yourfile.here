import type { Lang } from '../src/lib/i18n'

/** A screenshot as the help pages show it: its address and its size, in pixels. */
export interface Shot {
  src: string
  width: number
  height: number
}

/**
 * What the page being made knows about the site it's in: its language, and
 * where its stylesheets, script and screenshots are (their names carry a
 * hash of what's in them, see scripts/help.mjs). Set before each page is made.
 */
export interface Site {
  lang: Lang
  /** The app's own stylesheets, as its index.html links them. */
  appStyles: string[]
  style: string
  script: string
  /** Screenshots by name, in this language (or English, where it has none yet). */
  shots: Record<string, Shot>
  /** The picture link previews show (og.jpg, with its hash). */
  preview: { src: string; width: number; height: number }
  /** The site's address, for links that go elsewhere (canonical, previews): https://yourfile.here. */
  origin: string
}

export const site: Site = {
  lang: 'en',
  appStyles: [],
  style: '',
  script: '',
  shots: {},
  preview: { src: '', width: 0, height: 0 },
  origin: 'https://yourfile.here',
}

/** Where a help page is: /help/<lang>/ for the topics, /help/<lang>/<page>/ for one. */
export function helpPath(lang: Lang, page?: string): string {
  return page ? `/help/${lang}/${page}/` : `/help/${lang}/`
}

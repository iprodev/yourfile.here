// What a link to the app says in a link preview (Open Graph: WhatsApp,
// Telegram, Facebook, X, Slack…), in every language. The build turns these
// and the catalogs into og.json (vite.config.ts), and the server writes the
// tags into each page it serves (server/preview.go): the home page's for
// any page, the shared link's for /<code>. Plain strings, because the build
// reads this file outside the app; msg() only marks them for `npm run i18n`.
const msg = (text: string): string => text

export const PREVIEW = {
  title: msg('Send files straight to another device'),
  description: msg(
    'Any file, any size, by link or to a device nearby. Encrypted on the way, and never stored on a server.',
  ),
  // The same words the shared link's page opens with.
  shareTitle: msg('Your file. Here.'),
  shareDescription: msg(
    'Someone is sharing something with you. Open the link to get it straight from their device, encrypted and never stored.',
  ),
  imageAlt: msg('A smiling file on its way, the yourfile.here mascot'),
}

/**
 * Each language's Open Graph locale and writing direction, for every
 * language in LANGUAGES (src/lib/i18n.ts); the build stops if one is
 * missing. The locales are the codes Facebook knows: cb_IQ is Sorani.
 */
export const LOCALES: Record<string, { locale: string; dir: 'ltr' | 'rtl' }> = {
  en: { locale: 'en_US', dir: 'ltr' },
  fa: { locale: 'fa_IR', dir: 'rtl' },
  ckb: { locale: 'cb_IQ', dir: 'rtl' },
  kmr: { locale: 'ku_TR', dir: 'ltr' },
  ar: { locale: 'ar_AR', dir: 'rtl' },
  tr: { locale: 'tr_TR', dir: 'ltr' },
  fr: { locale: 'fr_FR', dir: 'ltr' },
  es: { locale: 'es_ES', dir: 'ltr' },
  pt: { locale: 'pt_BR', dir: 'ltr' },
  de: { locale: 'de_DE', dir: 'ltr' },
  sv: { locale: 'sv_SE', dir: 'ltr' },
}

/**
 * Makes the help pages, ahead of time (scripts/help.mjs): every page in
 * every language, as plain HTML that needs no script to read. They link the
 * app's own stylesheet, for its fonts, colours and light and dark themes, and
 * help.css for their own layout; theme.js only follows the theme the person
 * picked in the app.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { Pip, PipMark } from '../src/components/Pip'
import { type Catalog, LANGUAGES, type Lang, setCatalog, t } from '../src/lib/i18n'
import { TopicIcon } from './icons'
import { type HelpGroup, type HelpPage, PAGES } from './pages'
import { type Site, helpPath, site } from './site'

export { PAGES }
export const LANGS = Object.keys(LANGUAGES) as Lang[]

/** A whole page: the topics (no page), or one of them, in a language. */
export function render(where: Site, catalog: Catalog, id?: string): string {
  Object.assign(site, where)
  setCatalog(where.lang, catalog)
  const page = id === undefined ? undefined : PAGES.find((p) => p.id === id)
  if (id !== undefined && !page) throw new Error(`help: no page "${id}"`)
  return '<!doctype html>\n' + renderToStaticMarkup(<Document page={page} />) + '\n'
}

function Document({ page }: { page?: HelpPage }) {
  const lang = site.lang
  const title = page ? page.title() : t('How to use yourfile.here')
  const description = page ? page.summary() : t('Send files to your other devices, or to anyone, nearby or far away. Here’s how, step by step.')
  const here = site.origin + helpPath(lang, page?.id)
  return (
    <html lang={lang} dir={LANGUAGES[lang].dir} className="help-root">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>{`${title} – yourfile.here`}</title>
        <meta name="description" content={description} />
        <link rel="canonical" href={here} />
        {LANGS.map((code) => (
          <link key={code} rel="alternate" hrefLang={code} href={site.origin + helpPath(code, page?.id)} />
        ))}
        <link rel="alternate" hrefLang="x-default" href={site.origin + helpPath('en', page?.id)} />
        <meta property="og:type" content="article" />
        <meta property="og:site_name" content="yourfile.here" />
        <meta property="og:title" content={title} />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={here} />
        <meta property="og:image" content={site.origin + site.preview.src} />
        <meta property="og:image:width" content={String(site.preview.width)} />
        <meta property="og:image:height" content={String(site.preview.height)} />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="theme-color" content="#FFFFFF" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#0F120F" media="(prefers-color-scheme: dark)" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        {site.appStyles.map((href) => (
          <link key={href} rel="stylesheet" href={href} />
        ))}
        <link rel="stylesheet" href={site.style} />
        <script src={site.script} />
      </head>
      <body className="help">
        <a className="help-skip" href="#help-content">
          {t('Skip to the content')}
        </a>
        <Bar page={page} />
        {page ? <Article page={page} /> : <Topics />}
        <footer className="help-foot">
          <a className="help-foot__open" href={`/?lang=${lang}`}>
            {t('Open yourfile.here')}
          </a>
        </footer>
      </body>
    </html>
  )
}

/** The bar on every page: the site and the language. */
function Bar({ page }: { page?: HelpPage }) {
  const lang = site.lang
  return (
    <header className="help-bar">
      <a className="wordmark" href={`/?lang=${lang}`}>
        <span className="wordmark__tile">
          <PipMark className="wordmark__mark" />
        </span>
        <span className="wordmark__text">yourfile.here</span>
      </a>
      <div className="help-bar__end">
        <details className="help-lang">
          <summary>
            <span className="visually-hidden">{t('Language')}: </span>
            {LANGUAGES[lang].name}
          </summary>
          <ul className="help-lang__list">
            {LANGS.map((code) => (
              <li key={code}>
                <a
                  href={helpPath(code, page?.id)}
                  lang={code}
                  dir={LANGUAGES[code].dir}
                  hrefLang={code}
                  aria-current={code === lang ? 'true' : undefined}
                >
                  {LANGUAGES[code].name}
                </a>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </header>
  )
}

/** The topics' groups: what most come for, as tiles, then the rest as rows. */
const GROUPS: { id: HelpGroup; title: () => string }[] = [
  { id: 'send', title: () => t('Sending files') },
  { id: 'devices', title: () => t('Apps and devices') },
  { id: 'more', title: () => t('More') },
]

/** The front page of the help: what yourfile.here is for, and every topic. */
function Topics() {
  const [send, ...rest] = GROUPS
  return (
    <main className="help-main help-main--topics" id="help-content">
      <section className="help-hero">
        <div className="help-hero__text">
          <h1 className="help-hero__title">{t('How to use yourfile.here')}</h1>
          <p className="help-hero__lead">
            {t('Send files to your other devices, or to anyone, nearby or far away. Here’s how, step by step.')}
          </p>
        </div>
        <Pip mood="wave" size={112} />
      </section>
      <section className="help-group" aria-labelledby="group-send">
        <h2 className="help-group__title" id="group-send">
          {send.title()}
        </h2>
        <ul className="help-tiles">
          {PAGES.filter((page) => page.group === send.id).map((page) => (
            <li key={page.id}>
              <a className={`help-tile help-tile--${page.tile}`} href={helpPath(site.lang, page.id)}>
                <span className="help-tile__icon">
                  <TopicIcon name={page.icon} />
                </span>
                <span className="help-tile__title">{page.title()}</span>
                <span className="help-tile__summary">{page.summary()}</span>
              </a>
            </li>
          ))}
        </ul>
      </section>
      <div className="help-groups">
        {rest.map((group) => (
          <section key={group.id} className="help-group" aria-labelledby={`group-${group.id}`}>
            <h2 className="help-group__title" id={`group-${group.id}`}>
              {group.title()}
            </h2>
            <ul className="help-rows">
              {PAGES.filter((page) => page.group === group.id).map((page) => (
                <li key={page.id}>
                  <a className="help-row" href={helpPath(site.lang, page.id)}>
                    <span className={`help-row__icon help-tile--${page.tile}`}>
                      <TopicIcon name={page.icon} />
                    </span>
                    <span className="help-row__text">
                      <span className="help-row__title">{page.title()}</span>
                      <span className="help-row__summary">{page.summary()}</span>
                    </span>
                    <Chevron />
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </main>
  )
}

/** One topic: its steps, then the way to the one before and after it. */
function Article({ page }: { page: HelpPage }) {
  const at = PAGES.indexOf(page)
  const before = PAGES[at - 1]
  const after = PAGES[at + 1]
  return (
    <main className="help-main" id="help-content">
      <article className="help-article">
        <a className="help-back" href={helpPath(site.lang)}>
          <Chevron back />
          {t('All topics')}
        </a>
        <header className="help-head">
          <span className={`help-head__icon help-tile--${page.tile}`}>
            <TopicIcon name={page.icon} />
          </span>
          <h1 className="help-head__title">{page.title()}</h1>
          <p className="help-head__lead">{page.summary()}</p>
        </header>
        {page.body()}
        {(before || after) && (
          <nav className="help-pager" aria-label={t('More topics')}>
            {before && (
              <a className="help-pager__link help-pager__link--back" href={helpPath(site.lang, before.id)}>
                <Chevron back />
                <span>{before.title()}</span>
              </a>
            )}
            {after && (
              <a className="help-pager__link help-pager__link--next" href={helpPath(site.lang, after.id)}>
                <span>{after.title()}</span>
                <Chevron />
              </a>
            )}
          </nav>
        )}
      </article>
    </main>
  )
}

/** Points the way the page reads (help.css turns it around in right-to-left pages). */
function Chevron({ back = false }: { back?: boolean }) {
  return (
    <svg className={`icon help-chevron${back ? ' help-chevron--back' : ''}`} viewBox="0 0 24 24" aria-hidden="true">
      <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
    </svg>
  )
}

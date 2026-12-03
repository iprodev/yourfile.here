import type { ReactNode } from 'react'
import { site } from './site'

/** A button, tab or setting, by the name the app gives it in this language: <Ui>{t('Choose files')}</Ui>. */
export function Ui({ children }: { children: ReactNode }) {
  // A short name stays on one line; a long one wraps like the words around it.
  const short = typeof children === 'string' && children.length <= 24
  return <b className={short ? 'ui ui--short' : 'ui'}>{children}</b>
}

/** Steps one after another, numbered; or, plain, ways to do it to choose from (one for each kind of device, say). */
export function Steps({ plain = false, children }: { plain?: boolean; children: ReactNode }) {
  return plain ? <ul className="steps steps--plain">{children}</ul> : <ol className="steps">{children}</ol>
}

/** One step: what to do, and what it looks like on a phone (where a picture helps). */
export function Step({ title, shot, alt, children }: { title: string; shot?: string; alt?: string; children: ReactNode }) {
  return (
    <li className={shot ? 'step' : 'step step--text'}>
      <div className="step__text">
        <h3 className="step__title">{title}</h3>
        {children}
      </div>
      {shot && <Phone shot={shot} alt={alt ?? ''} />}
    </li>
  )
}

/** A screenshot in a phone's frame. */
export function Phone({ shot, alt }: { shot: string; alt: string }) {
  const found = site.shots[shot]
  if (!found) throw new Error(`help: no screenshot "${shot}" (scripts/help-shots.mjs makes them)`)
  return (
    <figure className="phone">
      <img src={found.src} width={found.width} height={found.height} alt={alt} loading="lazy" decoding="async" />
    </figure>
  )
}

/** Things worth knowing, beside the steps. */
export function Notes({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="notes">
      <h2 className="notes__title">{title}</h2>
      <ul className="notes__list">{children}</ul>
    </section>
  )
}

/** A part of a page with a heading of its own: a second way to do it, say. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="help-section">
      <h2 className="help-section__title">{title}</h2>
      {children}
    </section>
  )
}

/** A question and its answer, which opens when the question is tapped. */
export function Question({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="question">
      <summary className="question__q">{q}</summary>
      <div className="question__a">{children}</div>
    </details>
  )
}

/** What to type in a terminal, as it's typed: left to right in every language. */
export function Command({ children }: { children: string }) {
  return (
    <pre className="command" dir="ltr">
      <code>{children}</code>
    </pre>
  )
}

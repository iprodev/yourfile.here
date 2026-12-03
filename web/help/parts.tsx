import type { ReactNode } from 'react'
import { site } from './site'

/** A button, tab or setting, by the name the app gives it in this language: <Ui>{t('Choose files')}</Ui>. */
export function Ui({ children }: { children: ReactNode }) {
  // A short name stays on one line; a long one wraps like the words around it.
  const short = typeof children === 'string' && children.length <= 24
  return <b className={short ? 'ui ui--short' : 'ui'}>{children}</b>
}

/** Steps one after another, numbered. */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="steps">{children}</ol>
}

/** One step: what to do, and what it looks like on a phone. */
export function Step({ title, shot, alt, children }: { title: string; shot?: string; alt?: string; children: ReactNode }) {
  return (
    <li className="step">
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

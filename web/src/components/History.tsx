import { formatBytes, isolate } from '../lib/bytes'
import { type HistoryEntry, clearHistory, setHistoryOn, useHistory } from '../lib/history'
import { clock, day, t } from '../lib/i18n'
import { Icon } from './Icon'
import { Modal } from './Modal'

/** The app bar's button that opens the history. */
export function HistoryButton({ onOpen }: { onOpen(): void }) {
  return (
    <button className="chip chip--icon" onClick={onOpen} aria-label={t('History')} title={t('History')}>
      <Icon name="history" />
    </button>
  )
}

/** The day an entry belongs under: Today, Yesterday, or the date. */
function dayTitle(at: number, now: number): string {
  const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0)
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000)
  return days <= 0 ? t('Today') : days === 1 ? t('Yesterday') : day(at)
}

function title(entry: HistoryEntry): string {
  if (entry.text) return t('Text')
  if (entry.files === 1 && entry.names[0]) return entry.names[0]
  return entry.files === 1 ? t('1 file') : t('{n} files', { n: entry.files })
}

function who(entry: HistoryEntry): string {
  if (entry.peer) {
    const name = isolate(entry.peer)
    return entry.sent ? t('Sent to {name}', { name }) : t('Received from {name}', { name })
  }
  return entry.sent ? t('Sent by link') : t('Received by link')
}

interface Props {
  open: boolean
  onClose(): void
  /** To This device, where the history is turned on and off. */
  onSettings(): void
}

/**
 * History: what this device sent and received, the newest first, under the
 * day it happened. Only what's kept on this device (lib/history.ts).
 */
export function HistorySheet({ open, onClose, onSettings }: Props) {
  const { entries, on } = useHistory()
  const now = Date.now()
  const groups: { title: string; entries: HistoryEntry[] }[] = []
  for (const entry of entries) {
    const under = dayTitle(entry.at, now)
    const last = groups[groups.length - 1]
    if (last?.title === under) last.entries.push(entry)
    else groups.push({ title: under, entries: [entry] })
  }

  return (
    <Modal open={open} title={t('History')} onClose={onClose} variant="page" className="history">
      {!on ? (
        <div className="stack">
          <p className="muted">{t('History is off. You can turn it on in This device.')}</p>
          <button className="button button--quiet" onClick={onSettings}>
            {t('This device')}
          </button>
        </div>
      ) : entries.length === 0 ? (
        <p className="muted">{t('Nothing here yet. What you send and receive will show up here.')}</p>
      ) : (
        <>
          {groups.map((group) => (
            <section key={group.title} className="history__day">
              <h3 className="history__date">{group.title}</h3>
              <ul className="history__list">
                {group.entries.map((entry, i) => (
                  <Row key={`${entry.at}-${i}`} entry={entry} />
                ))}
              </ul>
            </section>
          ))}
          <button className="button button--quiet history__clear" onClick={clearHistory}>
            {t('Clear history')}
          </button>
        </>
      )}
    </Modal>
  )
}

function Row({ entry }: { entry: HistoryEntry }) {
  const line = (
    <>
      <span className={`history__icon history__icon--${entry.sent ? 'sent' : 'received'}`} aria-hidden="true">
        <Icon name={entry.sent ? 'sent' : 'received'} />
      </span>
      <span className="history__text">
        <span className="history__title" dir="auto">
          {title(entry)}
        </span>
        <span className="history__who">{who(entry)}</span>
        <span className="history__meta">
          {entry.text ? clock(entry.at) : `${formatBytes(entry.bytes)} · ${clock(entry.at)}`}
        </span>
      </span>
    </>
  )
  // Several files: their names open under the row.
  if (!entry.text && entry.files > 1 && entry.names.length > 0) {
    const more = entry.files - entry.names.length
    return (
      <li>
        <details className="history__row">
          <summary className="history__line">{line}</summary>
          <ul className="history__names">
            {entry.names.map((name, i) => (
              <li key={i}>
                <bdi>{name}</bdi>
              </li>
            ))}
            {more > 0 && <li className="muted">{t('and {n} more', { n: more })}</li>}
          </ul>
        </details>
      </li>
    )
  }
  return (
    <li>
      <div className="history__row history__line">{line}</div>
    </li>
  )
}

/** This device's History section: whether one is kept. */
export function HistorySetting() {
  const { on } = useHistory()
  return (
    <section className="panel-section">
      <h2 className="panel-section__title">{t('History')}</h2>
      <label className="switch">
        <input
          className="switch__input"
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => setHistoryOn(e.target.checked)}
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__label">{t('Keep a history')}</span>
      </label>
      <p className="muted">
        {t('A list of what you sent and received, kept on this device only. Turning it off clears it.')}
      </p>
    </section>
  )
}

import type { ReactNode } from 'react'
import { formatBytes } from '../lib/bytes'
import { comma, num, t } from '../lib/i18n'
import { type FileEntry, totalSize } from '../lib/transfer/protocol'
import { Pip, type PipMood } from './Pip'

export type SlotState = 'empty' | 'over' | 'filled' | 'void'

interface Props {
  state: SlotState
  children: ReactNode
}

/** The card at the top of the receive screen: where your file is, or will be. */
export function Slot({ state, children }: Props) {
  return (
    <div className={`slot slot--${state}`}>
      <div className="slot__content">{children}</div>
    </div>
  )
}

export function Placeholder({ text, hint, mood = 'wave' }: { text: string; hint?: string; mood?: PipMood }) {
  return (
    <>
      <span className="pip-float">
        <Pip mood={mood} size={96} />
      </span>
      <span className="slot__placeholder">{text}</span>
      {hint && <span className="slot__hint">{hint}</span>}
    </>
  )
}

const LISTED = 4

export function FilesCard({ files }: { files: FileEntry[] }) {
  const single = files.length === 1
  return (
    <div className="files-card">
      <span className="files-card__icon" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
        </svg>
        {!single && <span className="files-card__count">{num(files.length)}</span>}
      </span>
      <span className="files-card__text">
        <span className="slot__name" dir="auto">
          {single ? files[0].name : t('{n} files', { n: files.length })}
        </span>
        <span className="slot__meta">
          {single
            ? `${formatBytes(files[0].size)}${files[0].type ? comma() + files[0].type : ''}`
            : t('{size} in total', { size: formatBytes(totalSize(files)) })}
        </span>
      </span>
      {!single && (
        <ul className="slot__list">
          {files.slice(0, LISTED).map((f, i) => (
            <li key={i}>
              <span>{f.name}</span>
              <span>{formatBytes(f.size)}</span>
            </li>
          ))}
          {files.length > LISTED && <li>{t('and {n} more', { n: files.length - LISTED })}</li>}
        </ul>
      )}
    </div>
  )
}

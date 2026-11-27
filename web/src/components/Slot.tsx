import type { ReactNode } from 'react'
import { formatBytes } from '../lib/bytes'
import { type FileEntry, totalSize } from '../lib/transfer/protocol'

export type SlotState = 'empty' | 'over' | 'filled' | 'void'

interface Props {
  state: SlotState
  children: ReactNode
}

/**
 * The placeholder box from every layout mockup: a frame with a cross through
 * it, waiting for content. It is the drop zone, the logo and the status display.
 */
export function Slot({ state, children }: Props) {
  return (
    <div className={`slot slot--${state}`}>
      <div className="slot__content">{children}</div>
    </div>
  )
}

export function Placeholder({ text, hint }: { text: string; hint?: string }) {
  return (
    <>
      <span className="slot__placeholder">{text}</span>
      {hint && <span className="slot__hint">{hint}</span>}
    </>
  )
}

const LISTED = 4

export function FilesCard({ files }: { files: FileEntry[] }) {
  if (files.length === 1) {
    const [file] = files
    return (
      <>
        <span className="slot__name">{file.name}</span>
        <span className="slot__meta">
          {formatBytes(file.size)}
          {file.type ? `, ${file.type}` : ''}
        </span>
      </>
    )
  }
  return (
    <>
      <span className="slot__name">{files.length} files</span>
      <span className="slot__meta">{formatBytes(totalSize(files))} in total</span>
      <ul className="slot__list">
        {files.slice(0, LISTED).map((f, i) => (
          <li key={i}>{f.name}</li>
        ))}
        {files.length > LISTED && <li>and {files.length - LISTED} more</li>}
      </ul>
    </>
  )
}

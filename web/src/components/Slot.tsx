import type { ReactNode } from 'react'
import type { FileMeta } from '../lib/protocol'
import { formatBytes } from '../lib/bytes'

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

export function FileCard({ meta }: { meta: Pick<FileMeta, 'name' | 'size' | 'type'> }) {
  return (
    <>
      <span className="slot__name">{meta.name}</span>
      <span className="slot__meta">
        {formatBytes(meta.size)}
        {meta.type ? `, ${meta.type}` : ''}
      </span>
    </>
  )
}

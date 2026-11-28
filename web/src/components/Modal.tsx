import { type ReactNode, useEffect, useRef } from 'react'

interface Props {
  open: boolean
  title: string
  onClose(): void
  className?: string
  /** Shown above the title, e.g. Pip. */
  icon?: ReactNode
  children: ReactNode
}

/**
 * A native modal <dialog>: focus trapping, Escape and the backdrop come with it.
 * On phones it rises from the bottom as a sheet; on wider screens it's a card.
 */
export function Modal({ open, title, onClose, className = '', icon, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className={`modal ${className}`}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
    >
      <span className="modal__grabber" aria-hidden="true" />
      {icon && <div className="modal__icon">{icon}</div>}
      <h2 className="modal__title">{title}</h2>
      {children}
    </dialog>
  )
}

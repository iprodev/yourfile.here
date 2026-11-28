import { type ReactNode, useEffect, useRef } from 'react'

interface Props {
  open: boolean
  title: string
  onClose(): void
  className?: string
  /** Shown above the title, e.g. Pip. */
  icon?: ReactNode
  /**
   * "page" is for reading: the title stays at the top with a Done button and
   * the text scrolls underneath.
   */
  variant?: 'dialog' | 'page'
  children: ReactNode
}

/**
 * A native modal <dialog>: focus trapping, Escape and the backdrop come with it.
 * On phones it rises from the bottom as a sheet; on wider screens it's a card.
 */
export function Modal({ open, title, onClose, className = '', icon, variant = 'dialog', children }: Props) {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  if (variant === 'page') {
    return (
      <dialog
        ref={ref}
        className={`modal modal--page ${className}`}
        aria-label={title}
        onCancel={(e) => {
          e.preventDefault()
          onClose()
        }}
        onClick={(e) => {
          // A tap on the backdrop (outside the sheet) closes it.
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <div className="modal__head">
          <span className="modal__grabber" aria-hidden="true" />
          <h2 className="modal__title">{title}</h2>
          <button className="modal__done" onClick={onClose}>
            Done
          </button>
        </div>
        <div className="modal__body">{children}</div>
      </dialog>
    )
  }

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

import { type ReactNode, useEffect, useRef } from 'react'

interface Props {
  open: boolean
  title: string
  onClose(): void
  className?: string
  children: ReactNode
}

/** A native modal <dialog>: focus trapping, Escape and the backdrop come with it. */
export function Modal({ open, title, onClose, className = '', children }: Props) {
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
      <h2 className="modal__title">{title}</h2>
      {children}
    </dialog>
  )
}

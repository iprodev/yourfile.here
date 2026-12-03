import { type ReactNode, useEffect, useRef } from 'react'
import { resetSheet, useSheetDrag } from '../lib/sheetDrag'
import { t } from '../lib/i18n'

// Longer than the opening animation (380 ms in styles.css).
const SETTLE_MS = 700

// Whether the last thing the person did was a tap or click (rather than a key).
let pointerLast = false
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', () => (pointerLast = true), true)
  window.addEventListener('keydown', () => (pointerLast = false), true)
}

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
  /** False while closing would interrupt something, such as a file arriving. */
  dismissible?: boolean
  /** What Enter does when no button or field has the focus (it's the sheet's own answer). */
  onEnter?: () => void
  children: ReactNode
}

/** Whether Enter already does something of its own on this element. */
function takesEnter(target: EventTarget): boolean {
  return (
    target instanceof HTMLButtonElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLAnchorElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  )
}

/**
 * A native modal <dialog>: focus trapping, Escape and the backdrop come with it.
 * On phones it rises from the bottom as a sheet that can be dragged down to
 * close; on wider screens it's a card.
 */
export function Modal({
  open,
  title,
  onClose,
  className = '',
  icon,
  variant = 'dialog',
  dismissible = true,
  onEnter,
  children,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  useSheetDrag(ref, bodyRef, open, dismissible, onClose)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      resetSheet(dialog)
      dialog.style.animation = ''
      dialog.showModal()
      // Start on the sheet itself rather than its first button: screen
      // readers begin at the top, and touch screens show no stray focus ring.
      ;(bodyRef.current ?? dialog).focus({ preventScroll: true })
      // Safari sometimes never starts the opening animation, or leaves the
      // sheet where the animation began even after it has ended, so it hangs
      // below the screen. Once it should be over, drop it for good.
      const timer = window.setTimeout(() => {
        dialog.style.animation = 'none'
      }, SETTLE_MS)
      return () => window.clearTimeout(timer)
    }
    if (!open && dialog.open) {
      dialog.close()
      resetSheet(dialog)
      // Closing puts focus back on what opened the dialog. That helps keyboard
      // users; after a tap, Safari would draw a focus ring around it.
      if (pointerLast && document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
  }, [open])

  if (variant === 'page') {
    return (
      <dialog
        ref={ref}
        tabIndex={-1}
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
            {t('Done')}
          </button>
        </div>
        <div className="modal__body" ref={bodyRef} tabIndex={-1}>
          {children}
        </div>
      </dialog>
    )
  }

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`modal ${className}`}
      aria-label={title}
      // Escape, and Android's Back button, ask to close. A sheet that mustn't
      // close (a file arriving) stays: it has its own Cancel.
      onCancel={(e) => {
        e.preventDefault()
        if (dismissible) onClose()
      }}
      // Some browsers close it anyway after a few presses of Back.
      onClose={(e) => {
        const dialog = e.currentTarget
        if (!open || dialog.open) return
        if (dismissible) onClose()
        else dialog.showModal()
      }}
      onKeyDown={(e) => {
        if (!onEnter || e.key !== 'Enter' || e.nativeEvent.isComposing || takesEnter(e.target)) return
        e.preventDefault()
        onEnter()
      }}
    >
      <span className="modal__grabber" aria-hidden="true" />
      {icon && <div className="modal__icon">{icon}</div>}
      <h2 className="modal__title">{title}</h2>
      {children}
    </dialog>
  )
}

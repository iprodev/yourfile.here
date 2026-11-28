import { type RefObject, useEffect, useRef } from 'react'

/** Sheets are sheets only on narrow screens; on wider ones dialogs are cards. */
const SHEET_QUERY = '(max-width: 40rem)'
// Dragged further than this share of its height, or flicked, the sheet closes.
const CLOSE_SHARE = 0.25
const FLICK = 0.5 // px per ms
const SETTLE = 'transform 260ms cubic-bezier(0.2, 0.9, 0.25, 1)'

/**
 * Lets a bottom sheet be dragged down to close, as on a phone's own sheets:
 * from its top (grabber and title) at any time, and from its content when that
 * is scrolled to the top. Let go far or fast enough and it slides away;
 * otherwise it springs back. A sheet that shouldn't close (a transfer is
 * running) moves a little and springs back.
 */
export function useSheetDrag(
  dialogRef: RefObject<HTMLDialogElement | null>,
  scrollerRef: RefObject<HTMLElement | null>,
  open: boolean,
  dismissible: boolean,
  onClose: () => void,
): void {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || !open) return
    const sheet = window.matchMedia(SHEET_QUERY)

    let tracking = false
    let dragging = false
    let fromTop = false
    let startY = 0
    let lastY = 0
    let lastTime = 0
    let velocity = 0
    let draggedAt = 0

    const scroller = () => scrollerRef.current ?? dialog
    const place = (offset: number) => {
      dialog.style.transform = offset ? `translateY(${offset}px)` : ''
      dialog.style.setProperty('--drag', String(Math.max(0, Math.min(1, offset / dialog.offsetHeight))))
    }

    const onStart = (e: TouchEvent) => {
      if (!sheet.matches || e.touches.length !== 1) return
      const target = e.target as Element
      // Text fields keep their own touches (selecting, scrolling a long message).
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return
      tracking = true
      dragging = false
      fromTop = Boolean(target.closest('.modal__head, .modal__grabber, .modal__title, .modal__icon'))
      startY = lastY = e.touches[0].clientY
      lastTime = e.timeStamp
      velocity = 0
    }

    const onMove = (e: TouchEvent) => {
      if (!tracking) return
      const y = e.touches[0].clientY
      const dy = y - startY
      if (!dragging) {
        // Decide on the first movement: down from the top (or with the content
        // scrolled to its top) drags the sheet; anything else scrolls.
        if (dy > 0 && (fromTop || scroller().scrollTop <= 0)) {
          dragging = true
          dialog.style.animation = 'none'
          dialog.style.transition = 'none'
        } else if (dy !== 0) {
          tracking = false
          return
        } else {
          return
        }
      }
      e.preventDefault()
      // Past the top it resists; one that can't close resists all the way.
      const offset = dy < 0 ? dy / 6 : dismissibleRef.current ? dy : Math.sqrt(dy) * 4
      place(Math.max(offset, -16))
      const dt = e.timeStamp - lastTime
      if (dt > 0) velocity = (y - lastY) / dt
      lastY = y
      lastTime = e.timeStamp
    }

    const onEnd = () => {
      if (!tracking) return
      tracking = false
      if (!dragging) return
      dragging = false
      draggedAt = Date.now()
      const dy = lastY - startY
      dialog.style.transition = SETTLE
      const far = dy > dialog.offsetHeight * CLOSE_SHARE
      const flicked = velocity > FLICK && dy > 24
      if (dismissibleRef.current && (far || flicked)) {
        dialog.style.transform = 'translateY(100%)'
        dialog.style.setProperty('--drag', '1')
        window.setTimeout(() => closeRef.current(), 200)
      } else {
        place(0)
      }
    }

    // A drag that ends on a button isn't a tap on it.
    const onClick = (e: MouseEvent) => {
      if (Date.now() - draggedAt < 400) {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    dialog.addEventListener('touchstart', onStart, { passive: true })
    dialog.addEventListener('touchmove', onMove, { passive: false })
    dialog.addEventListener('touchend', onEnd)
    dialog.addEventListener('touchcancel', onEnd)
    dialog.addEventListener('click', onClick, true)
    return () => {
      dialog.removeEventListener('touchstart', onStart)
      dialog.removeEventListener('touchmove', onMove)
      dialog.removeEventListener('touchend', onEnd)
      dialog.removeEventListener('touchcancel', onEnd)
      dialog.removeEventListener('click', onClick, true)
    }
  }, [dialogRef, scrollerRef, open])
}

/** Puts a sheet back to where it rests, for the next time it opens. */
export function resetSheet(dialog: HTMLDialogElement): void {
  dialog.style.transform = ''
  dialog.style.transition = ''
  dialog.style.removeProperty('--drag')
}

import { useEffect } from 'react'

/**
 * Keeps the screen on while `on`. A phone that dims and locks puts the page
 * to sleep, and on an iPhone that stops a transfer and the link with it. The
 * browser lets go of the lock whenever the page is hidden, so it's asked for
 * again each time the page comes back into view. Browsers without it (or that
 * refuse, say in battery saver) simply carry on without.
 */
export function useWakeLock(on: boolean): void {
  useEffect(() => {
    if (!on || !('wakeLock' in navigator)) return
    let sentinel: WakeLockSentinel | null = null
    let done = false
    const acquire = async () => {
      if (done || document.visibilityState !== 'visible' || (sentinel && !sentinel.released)) return
      try {
        const next = await navigator.wakeLock.request('screen')
        if (done) void next.release().catch(() => {})
        else sentinel = next
      } catch {
        // Not allowed right now: asked again when the page is next shown.
      }
    }
    const onVisible = () => void acquire()
    document.addEventListener('visibilitychange', onVisible)
    void acquire()
    return () => {
      done = true
      document.removeEventListener('visibilitychange', onVisible)
      void sentinel?.release().catch(() => {})
    }
  }, [on])
}

import { useEffect, useState } from 'react'
import { startUpdates } from './update'

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: InstallPromptEvent | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

export function registerServiceWorker(): void {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js', { updateViaCache: 'none' })
        .then(startUpdates)
        .catch(() => {
          // The app works without it; it just can't be installed or open
          // offline. It still notices new versions.
          startUpdates(null)
        })
    })
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferred = e as InstallPromptEvent
    notify()
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    notify()
  })
}

export type InstallState = 'available' | 'installed' | 'ios' | 'unsupported'

function currentState(): InstallState {
  if (window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone) {
    return 'installed'
  }
  if (deferred) return 'available'
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  return ios ? 'ios' : 'unsupported'
}

/** Whether and how this browser can install the app. */
export function useInstall(): { state: InstallState; install(): Promise<void> } {
  const [state, setState] = useState(currentState)
  useEffect(() => {
    const update = () => setState(currentState())
    listeners.add(update)
    return () => {
      listeners.delete(update)
    }
  }, [])
  return {
    state,
    async install() {
      if (!deferred) return
      await deferred.prompt()
      await deferred.userChoice.catch(() => null)
      deferred = null
      notify()
    },
  }
}

export interface SharedPayload {
  files: File[]
  text: string
}

const SHARE_CACHE = 'yourfile-share'

/**
 * Files or text shared to the installed app from another app's share menu.
 * The service worker parks them in Cache Storage and opens /?shared=1.
 */
export async function takeShared(): Promise<SharedPayload | null> {
  const params = new URLSearchParams(location.search)
  if (!params.has('shared') || !('caches' in window)) return null
  history.replaceState(null, '', '/' + location.hash)
  try {
    const cache = await caches.open(SHARE_CACHE)
    const index = await cache.match('/__share/index.json')
    if (!index) return null
    const { files, text } = (await index.json()) as {
      files: { key: string; name: string; type: string; lastModified: number }[]
      text: string
    }
    const out: File[] = []
    for (const f of files) {
      const res = await cache.match(f.key)
      if (res) out.push(new File([await res.blob()], f.name, { type: f.type, lastModified: f.lastModified }))
    }
    await caches.delete(SHARE_CACHE)
    return { files: out, text: text ?? '' }
  } catch {
    return null
  }
}

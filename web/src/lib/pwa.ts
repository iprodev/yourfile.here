import { useEffect, useState } from 'react'
import { startUpdates } from './update'

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: InstallPromptEvent | null = null
// iOS has no install prompt: the app shows how to add it to the Home Screen instead.
let guideOpen = false
const GUIDE_KEY = 'yourfile.install-guide-seen'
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

/** Which steps add the app to an iPhone's or iPad's Home Screen. */
export type IosBrowser = 'safari' | 'safari-26' | 'chrome' | 'other'

export function iosBrowser(): IosBrowser {
  const ua = navigator.userAgent
  if (/CriOS\//.test(ua)) return 'chrome'
  // Other browsers, and apps that open links in a browser of their own, may have no "Add to Home Screen".
  if (!/Safari\//.test(ua) || /FxiOS|EdgiOS|OPiOS|OPT\/|YaBrowser|DuckDuckGo|GSA\/|FBAN|FBAV|Instagram|Line\/|Snapchat/.test(ua)) {
    return 'other'
  }
  // From Safari 26, Share sits behind the ••• button and every site opens as a web app.
  const version = Number(/Version\/(\d+)/.exec(ua)?.[1] ?? 0)
  return version >= 26 ? 'safari-26' : 'safari'
}

export function isIpad(): boolean {
  return /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}

function guideSeen(): boolean {
  try {
    return localStorage.getItem(GUIDE_KEY) === '1'
  } catch {
    return false
  }
}

/** Whether and how this browser can install the app. */
export function useInstall(): {
  state: InstallState
  /** Worth offering at the top of the page: an install prompt, or on iOS until its steps have been shown once. */
  offer: boolean
  install(): Promise<void>
} {
  const [state, setState] = useState(currentState)
  const [seen, setSeen] = useState(guideSeen)
  useEffect(() => {
    const update = () => {
      setState(currentState())
      setSeen(guideSeen())
    }
    listeners.add(update)
    return () => {
      listeners.delete(update)
    }
  }, [])
  return {
    state,
    offer: state === 'available' || (state === 'ios' && !seen),
    async install() {
      if (state === 'ios') {
        guideOpen = true
        notify()
        return
      }
      if (!deferred) return
      await deferred.prompt()
      await deferred.userChoice.catch(() => null)
      deferred = null
      notify()
    },
  }
}

/** The iOS steps sheet: whether it's open, and closing it (which remembers it was shown). */
export function useInstallGuide(): { open: boolean; close(): void } {
  const [open, setOpen] = useState(guideOpen)
  useEffect(() => {
    const update = () => setOpen(guideOpen)
    listeners.add(update)
    return () => {
      listeners.delete(update)
    }
  }, [])
  return {
    open,
    close() {
      guideOpen = false
      try {
        localStorage.setItem(GUIDE_KEY, '1')
      } catch {
        // Then the button stays at the top; nothing else changes.
      }
      notify()
    },
  }
}

export interface SharedPayload {
  files: File[]
  text: string
}

interface LaunchParams {
  files?: readonly FileSystemHandle[]
}

/**
 * Files opened with the installed app (its file handlers in the manifest:
 * ChromeOS's Files app, a desktop's Open with): `take` gets them, once each
 * time the app is opened that way.
 */
export function onOpenedFiles(take: (files: File[]) => void): void {
  const queue = (window as { launchQueue?: { setConsumer(consumer: (params: LaunchParams) => void): void } })
    .launchQueue
  queue?.setConsumer((params) => {
    const handles = (params.files ?? []).filter((h): h is FileSystemFileHandle => h.kind === 'file')
    if (!handles.length) return
    void Promise.all(handles.map((h) => h.getFile().catch(() => null))).then((files) => {
      const opened = files.filter((f): f is File => f !== null)
      if (opened.length) take(opened)
    })
  })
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

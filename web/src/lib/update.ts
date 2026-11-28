import { useEffect, useState } from 'react'

/**
 * Keeps the open app on the newest version.
 *
 * Every build has an id (see vite.config.ts) and the server publishes the live
 * one at /version.json. When they differ, the new service worker downloads the
 * whole new version in the background, then the app reloads into it, but only
 * when that interrupts nothing: never while a link is live, a transfer is
 * running, a dialog is open or someone is typing. In that case it waits until
 * the app is idle and out of sight, or until the person taps Restart.
 */

export type UpdateStatus = 'unknown' | 'checking' | 'current' | 'downloading' | 'ready' | 'offline'

export interface UpdateState {
  status: UpdateStatus
  /** Version number of the live build, once known. */
  latest: string | null
  /** A new version is ready but the app was busy, so it waits. */
  waiting: boolean
}

interface LiveVersion {
  version: string
  build: string
}

const CHECK_EVERY_MS = 30 * 60_000
const RECHECK_ON_RETURN_MS = 5 * 60_000
const INSTALL_TIMEOUT_MS = 60_000
// Remembers which build we already reloaded for, so a stale copy somewhere
// (a cache that ignores the headers) can never cause a reload loop.
const RELOADED_KEY = 'yourfile.reloadedFor'

let state: UpdateState = { status: 'unknown', latest: null, waiting: false }
let live: LiveVersion | null = null
let registration: ServiceWorkerRegistration | null = null
let lastCheck = 0
let switching = false
let started = false
const listeners = new Set<() => void>()
const busyReasons = new Set<string>()

function set(patch: Partial<UpdateState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}

/** Starts watching for new versions. Call once, with the service worker registration if there is one. */
export function startUpdates(reg: ServiceWorkerRegistration | null): void {
  registration = reg
  if (reg) {
    // A worker the browser found on its own (it checks sw.js on every visit).
    if (reg.waiting) void adoptIfSame(reg.waiting)
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed') void adoptIfSame(worker)
      })
    })
  }
  if (started) return
  started = true
  window.setTimeout(() => void checkForUpdate(), 2_000)
  window.setInterval(() => void checkForUpdate(), CHECK_EVERY_MS)
  window.addEventListener('online', () => void checkForUpdate())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      maybeApply()
    } else if (Date.now() - lastCheck > RECHECK_ON_RETURN_MS) {
      void checkForUpdate()
    }
  })
}

/** Asks the server which build is live. */
export async function checkForUpdate(): Promise<void> {
  if (state.status === 'checking' || state.status === 'downloading' || state.status === 'ready') return
  lastCheck = Date.now()
  set({ status: 'checking' })
  try {
    const response = await fetch('/version.json', { cache: 'no-store' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    live = (await response.json()) as LiveVersion
  } catch {
    set({ status: 'offline' })
    return
  }

  if (live.build === __APP_BUILD__) {
    set({ status: 'current', latest: live.version })
    return
  }

  set({ status: 'downloading', latest: live.version })
  await downloadNewWorker()
  set({ status: 'ready', waiting: isBusy() })
  maybeApply()
}

/** Reloads into the new version now, whatever is going on. */
export function applyUpdate(): void {
  if (switching) return
  switching = true
  if (live) sessionStorage.setItem(RELOADED_KEY, live.build)
  const waiting = registration?.waiting
  if (waiting && navigator.serviceWorker.controller) {
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true })
    waiting.postMessage({ type: 'activate' })
    window.setTimeout(() => location.reload(), 3_000)
  } else {
    waiting?.postMessage({ type: 'activate' })
    location.reload()
  }
}

/** Marks something that an update must not interrupt, such as a live link. */
export function setBusy(reason: string, busy: boolean): void {
  if (busy) {
    busyReasons.add(reason)
  } else if (busyReasons.delete(reason)) {
    maybeApply()
  }
}

export function useBusy(reason: string, busy: boolean): void {
  useEffect(() => {
    setBusy(reason, busy)
    return () => setBusy(reason, false)
  }, [reason, busy])
}

export function useUpdate(): UpdateState {
  const [snapshot, setSnapshot] = useState(state)
  useEffect(() => {
    const update = () => setSnapshot(state)
    listeners.add(update)
    update()
    return () => {
      listeners.delete(update)
    }
  }, [])
  return snapshot
}

function isBusy(): boolean {
  if (busyReasons.size > 0) return true
  if (document.querySelector('dialog[open]')) return true
  const el = document.activeElement
  if (el instanceof HTMLTextAreaElement) return true
  return el instanceof HTMLInputElement && !['file', 'radio', 'checkbox', 'button', 'submit'].includes(el.type)
}

function maybeApply(): void {
  if (state.status !== 'ready' || switching || !live) return
  if (sessionStorage.getItem(RELOADED_KEY) === live.build) return
  if (isBusy()) {
    if (!state.waiting) set({ waiting: true })
    return
  }
  // It was busy when the update arrived: don't swap the screen out from under
  // the person (say, right after "Sent"). Reload once they've switched away.
  if (state.waiting && document.visibilityState === 'visible') return
  applyUpdate()
}

/**
 * Pages always come from the network when online, so this page may already be
 * the build a newly installed worker carries. Then the worker can take over
 * right away, and nothing needs to reload.
 */
async function adoptIfSame(worker: ServiceWorker): Promise<void> {
  const build = await new Promise<string | null>((resolve) => {
    const channel = new MessageChannel()
    const timer = window.setTimeout(() => resolve(null), 2_000)
    channel.port1.onmessage = (e: MessageEvent<{ build?: string }>) => {
      window.clearTimeout(timer)
      resolve(e.data?.build ?? null)
    }
    worker.postMessage({ type: 'version' }, [channel.port2])
  })
  if (build === __APP_BUILD__) worker.postMessage({ type: 'activate' })
}

/** Gets the new service worker installed (all of its files downloaded). */
async function downloadNewWorker(): Promise<void> {
  const reg = registration
  if (!reg) return
  try {
    await reg.update()
  } catch {
    return
  }
  const worker = reg.installing
  if (!worker) return
  await new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, INSTALL_TIMEOUT_MS)
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') {
        window.clearTimeout(timer)
        resolve()
      }
    })
  })
}

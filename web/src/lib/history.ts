import { useSyncExternalStore } from 'react'
import type { Offer } from './transfer/protocol'

/**
 * History: what this device sent and received, kept on this device only (the
 * browser's own storage for this site) and never sent anywhere. The names and
 * sizes of files, who they went to or came from, and when; never the files
 * themselves, and never what a text said. It can be turned off (This device),
 * which also clears it.
 */
export interface HistoryEntry {
  /** When it finished, in milliseconds since 1970. */
  at: number
  sent: boolean
  /** The other device's name; none for a link, where there isn't one. */
  peer?: string
  /** The first files' names. */
  names: string[]
  /** How many files there were. */
  files: number
  bytes: number
  /** A text rather than files. */
  text?: boolean
}

const KEY = 'yourfile.history'
const OFF_KEY = 'yourfile.history.off'

/** As many as are kept: the oldest make way. */
export const MOST_ENTRIES = 200
/** As many names as are kept of one transfer. */
export const MOST_NAMES = 20

const listeners = new Set<() => void>()
// One list for as long as nothing changes, so React sees the same thing twice.
let cache: HistoryEntry[] | null = null

function read(): HistoryEntry[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.flatMap((e: Partial<HistoryEntry> | null) =>
      e && typeof e.at === 'number' && typeof e.sent === 'boolean' && Array.isArray(e.names)
        ? [
            {
              at: e.at,
              sent: e.sent,
              peer: typeof e.peer === 'string' ? e.peer : undefined,
              names: e.names.filter((n): n is string => typeof n === 'string').slice(0, MOST_NAMES),
              files: typeof e.files === 'number' ? e.files : e.names.length,
              bytes: typeof e.bytes === 'number' ? e.bytes : 0,
              text: e.text === true,
            },
          ]
        : [],
    )
  } catch {
    return []
  }
}

function changed(): void {
  cache = null
  listeners.forEach((l) => l())
}

/** Whether a history is kept: it is unless the person turned it off. */
export function historyOn(): boolean {
  try {
    return localStorage.getItem(OFF_KEY) !== '1'
  } catch {
    return false
  }
}

/** Turning it off also clears it. */
export function setHistoryOn(on: boolean): void {
  try {
    if (on) localStorage.removeItem(OFF_KEY)
    else {
      localStorage.setItem(OFF_KEY, '1')
      localStorage.removeItem(KEY)
    }
  } catch {
    // Private mode: nothing is kept anyway.
  }
  changed()
}

/** The newest first. */
export function loadHistory(): HistoryEntry[] {
  return (cache ??= read())
}

export function clearHistory(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing was kept.
  }
  changed()
}

/**
 * Something was sent or received in full. Two windows of the app can finish
 * something in the same moment (one sending to the other, for one), and each
 * adds to the list the other is adding to: they take turns (a lock the
 * browser keeps for the site), so neither writes over the other's entry.
 */
export function record(entry: Omit<HistoryEntry, 'at'>): void {
  if (!historyOn()) return
  const at = Date.now()
  const add = () => {
    try {
      // Turned off, or cleared, while this waited its turn.
      if (!historyOn()) return
      const next = [{ ...entry, at }, ...read()].slice(0, MOST_ENTRIES)
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      // No room, or private mode: the transfer itself is none the worse.
    }
    changed()
  }
  const locks: LockManager | undefined = navigator.locks
  if (locks?.request) void locks.request(KEY, add).catch(add)
  else add()
}

/** What an offer was, as the history keeps it. */
export function offered(offer: Offer): Pick<HistoryEntry, 'names' | 'files' | 'bytes' | 'text'> {
  return {
    names: offer.files.slice(0, MOST_NAMES).map((f) => f.name),
    files: offer.files.length,
    bytes: offer.files.reduce((sum, f) => sum + f.size, 0),
    text: offer.files.length === 0,
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  // Another tab of the app sent or received something, or cleared the list.
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === KEY || e.key === OFF_KEY) {
      cache = null
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function useHistory(): { entries: HistoryEntry[]; on: boolean } {
  const entries = useSyncExternalStore(subscribe, loadHistory)
  const on = useSyncExternalStore(subscribe, historyOn)
  return { entries, on }
}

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
  /** Its own, so two windows can tell their entries apart. */
  id: string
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
              id: typeof e.id === 'string' ? e.id : String(e.at),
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
  if (!on) mine.length = 0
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
  mine.length = 0
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing was kept.
  }
  changed()
}

/**
 * What this window added in the last few seconds. Two windows of the app can
 * finish something in the same moment (one sending to the other, for one):
 * each reads the list, adds its entry and writes it back, and the one that
 * writes last leaves the other's out. So a window looks again when another
 * has written, and a moment after its own write, and puts back what's missing.
 */
const mine: HistoryEntry[] = []
const MINE_MS = 10_000

function write(list: HistoryEntry[]): void {
  localStorage.setItem(KEY, JSON.stringify(list.slice(0, MOST_ENTRIES)))
}

function mend(): void {
  const since = Date.now() - MINE_MS
  while (mine.length && mine[0].at < since) mine.shift()
  if (mine.length === 0) return
  try {
    if (!historyOn()) return
    const kept = read()
    const missing = mine.filter((own) => !kept.some((entry) => entry.id === own.id))
    if (missing.length === 0) return
    write([...missing, ...kept].sort((a, b) => b.at - a.at))
  } catch {
    return
  }
  changed()
}

/** Something was sent or received in full. */
export function record(what: Omit<HistoryEntry, 'at' | 'id'>): void {
  if (!historyOn()) return
  const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(36)).join('')
  const entry: HistoryEntry = { ...what, id, at: Date.now() }
  try {
    write([entry, ...read()])
    mine.push(entry)
    window.setTimeout(mend, 300)
    window.setTimeout(mend, 1500)
  } catch {
    // No room, or private mode: the transfer itself is none the worse.
  }
  changed()
}

/** What an offer was, as the history keeps it. */
export function offered(offer: Offer): Omit<HistoryEntry, 'id' | 'at' | 'sent' | 'peer'> {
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

// Another window wrote: cleared or turned off there, this one lets go of what
// it added too; otherwise it puts back what that write left out.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== null && e.key !== KEY && e.key !== OFF_KEY) return
    if (e.key !== KEY || e.newValue === null) mine.length = 0
    else mend()
  })
}

export function useHistory(): { entries: HistoryEntry[]; on: boolean } {
  const entries = useSyncExternalStore(subscribe, loadHistory)
  const on = useSyncExternalStore(subscribe, historyOn)
  return { entries, on }
}

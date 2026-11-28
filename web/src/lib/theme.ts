import { useEffect, useState } from 'react'

/** Light (Pearl) or dark (Midnight): follows the device unless the person picks one. */
export type ThemePref = 'system' | 'light' | 'dark'

const KEY = 'yourfile.theme'
const BAR = { light: '#ECEEFA', dark: '#0B0828' }
const darkQuery = () => window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()

export function getThemePref(): ThemePref {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'light' || value === 'dark' ? value : 'system'
  } catch {
    return 'system'
  }
}

/** Sets data-theme on <html> and the browser bar colour. Call before the first render. */
export function applyTheme(pref: ThemePref = getThemePref()): void {
  const root = document.documentElement
  if (pref === 'system') delete root.dataset.theme
  else root.dataset.theme = pref
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
    const own = meta.media.includes('dark') ? BAR.dark : BAR.light
    meta.content = pref === 'system' ? own : BAR[pref]
  })
}

export function setThemePref(pref: ThemePref): void {
  try {
    if (pref === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, pref)
  } catch {
    // Private mode: the choice lasts until the page closes.
  }
  applyTheme(pref)
  listeners.forEach((l) => l())
}

export function useThemePref(): [ThemePref, (pref: ThemePref) => void] {
  const [pref, setPref] = useState(getThemePref)
  useEffect(() => {
    const update = () => setPref(getThemePref())
    listeners.add(update)
    const query = darkQuery()
    const onSystem = () => applyTheme()
    query.addEventListener('change', onSystem)
    return () => {
      listeners.delete(update)
      query.removeEventListener('change', onSystem)
    }
  }, [])
  return [pref, setThemePref]
}

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/manrope'
import './styles.css'
import { App } from './App'
import { wakeSounds } from './lib/chime'
import { chosenLang, detectLang, linkLang, setLang } from './lib/i18n'
import { startNews } from './lib/notify'
import { registerServiceWorker } from './lib/pwa'
import { applyTheme } from './lib/theme'
import { noZoom } from './lib/zoom'

applyTheme()
noZoom()
registerServiceWorker()
// The chime (lib/chime.ts) may play only after the person has done something on the page.
for (const kind of ['pointerdown', 'keydown'] as const) addEventListener(kind, wakeSounds, { capture: true, passive: true })

// Where the app was opened from (its icon, a shortcut) has done its job.
// Without it the address is the plain one links use, so a setup link
// (/#device/relay=…) opened while the app is open on a phone only changes
// the part after the #: no reload under a transfer.
if (new URLSearchParams(location.search).has('source')) {
  const params = new URLSearchParams(location.search)
  params.delete('source')
  const search = params.toString()
  history.replaceState(null, '', location.pathname + (search ? `?${search}` : '') + location.hash)
}

// The page's language first, so the first render is already in it: the
// person's own pick, then the one the link asks for, then the browser's.
void setLang(chosenLang() ?? linkLang() ?? detectLang()).finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  // The site's announcements, in the language just set.
  void startNews()
})

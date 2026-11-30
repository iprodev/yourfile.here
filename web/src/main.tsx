import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/manrope'
import './styles.css'
import { App } from './App'
import { chosenLang, detectLang, linkLang, setLang } from './lib/i18n'
import { registerServiceWorker } from './lib/pwa'
import { applyTheme } from './lib/theme'
import { noZoom } from './lib/zoom'

applyTheme()
noZoom()
registerServiceWorker()

// The page's language first, so the first render is already in it: the
// person's own pick, then the one the link asks for, then the browser's.
void setLang(chosenLang() ?? linkLang() ?? detectLang()).finally(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
)

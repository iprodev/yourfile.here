import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/manrope'
import './styles.css'
import { App } from './App'
import { chosenLang, detectLang, setLang } from './lib/i18n'
import { registerServiceWorker } from './lib/pwa'
import { applyTheme } from './lib/theme'

applyTheme()
registerServiceWorker()

// The page's language first, so the first render is already in it.
void setLang(chosenLang() ?? detectLang()).finally(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  ),
)

import { Home } from './pages/Home'
import { Receive } from './pages/Receive'

const SHARE_PATH = /^\/([a-z0-9]{3,12})\/?$/i

export function App() {
  const match = location.pathname.match(SHARE_PATH)
  return match ? <Receive code={match[1].toLowerCase()} /> : <Home />
}

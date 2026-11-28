import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Plugin, defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const here = fileURLToPath(new URL('.', import.meta.url))
const version = process.env.APP_VERSION || readFileSync(join(here, '../VERSION'), 'utf8').trim()

// A short id for this exact build, from everything that goes into it. The app
// compares its own id with /version.json to find out that a newer build is
// live; the same sources always give the same id, so rebuilding without
// changes never makes installed apps reload.
function buildId(): string {
  const hash = createHash('sha256').update(version)
  const add = (path: string) => {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) add(join(path, name))
    } else {
      hash.update(relative(here, path)).update(readFileSync(path))
    }
  }
  for (const path of ['src', 'public', 'index.html', 'sw.js', 'package-lock.json', 'vite.config.ts']) add(join(here, path))
  return hash.digest('hex').slice(0, 12)
}

const build = buildId()

// Writes /sw.js (from the sw.js template, with this build's files to keep for
// offline use) and /version.json (what installed apps check for updates).
function versionedServiceWorker(): Plugin {
  return {
    name: 'yourfile-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter((name) => name.startsWith('assets/') && !name.endsWith('.map'))
        .sort()
        .map((name) => `/${name}`)
      const precache = ['/', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png', ...assets]
      const source = readFileSync(join(here, 'sw.js'), 'utf8')
        .replace('__VERSION__', JSON.stringify(version))
        .replace('__BUILD__', JSON.stringify(build))
        .replace('__PRECACHE__', JSON.stringify(precache, null, 2))
      this.emitFile({ type: 'asset', fileName: 'sw.js', source })
      this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ version, build }) + '\n' })
    },
  }
}

// The Go server embeds whatever lands in ../server/public.
export default defineConfig({
  plugins: [react(), versionedServiceWorker()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __APP_BUILD__: JSON.stringify(build),
  },
  build: {
    outDir: '../server/public',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: {
    proxy: {
      '/ws': { target: 'ws://localhost:8080', ws: true },
      '/api': 'http://localhost:8080',
    },
  },
})

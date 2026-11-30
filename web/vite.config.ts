import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Plugin, defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { LOCALES, PREVIEW } from './src/lib/preview'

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

/** Same as idOf in src/lib/i18n.ts. */
function idOf(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/** A JPEG's width and height, from its first frame header. */
function jpegSize(data: Buffer): { width: number; height: number } {
  for (let i = 2; i + 9 < data.length; ) {
    if (data[i] !== 0xff) break
    const marker = data[i + 1]
    if (marker >= 0xc0 && marker <= 0xc3) return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) }
    i += 2 + data.readUInt16BE(i + 2)
  }
  throw new Error('public/og.jpg: not a JPEG')
}

// Writes /og.json: what link previews say (src/lib/preview.ts) in every
// language, and the picture (public/og.jpg, scripts/og-image.mjs). The
// server writes these into each page it serves (server/preview.go).
function linkPreviews(): Plugin {
  return {
    name: 'yourfile-link-previews',
    apply: 'build',
    generateBundle() {
      const picture = readFileSync(join(here, 'public/og.jpg'))
      const langs: Record<string, Record<string, string>> = {}
      const codes = ['en', ...readdirSync(join(here, 'src/i18n')).map((name) => name.replace(/\.json$/, ''))]
      for (const code of codes) {
        const catalog: Record<string, unknown> =
          code === 'en' ? {} : JSON.parse(readFileSync(join(here, `src/i18n/${code}.json`), 'utf8'))
        const locale = LOCALES[code]
        if (!locale) throw new Error(`src/lib/preview.ts: no locale for ${code}`)
        langs[code] = { ...locale }
        for (const [key, text] of Object.entries(PREVIEW)) {
          const translated = catalog[idOf(text)]
          langs[code][key] = typeof translated === 'string' ? translated : text
        }
      }
      const image = {
        // A new picture gets a new address, so previews don't keep the old one.
        path: `/og.jpg?v=${createHash('sha256').update(picture).digest('hex').slice(0, 10)}`,
        type: 'image/jpeg',
        ...jpegSize(picture),
      }
      this.emitFile({ type: 'asset', fileName: 'og.json', source: JSON.stringify({ image, langs }, null, 1) + '\n' })
    },
  }
}

// The Go server embeds whatever lands in ../server/public.
export default defineConfig({
  plugins: [react(), versionedServiceWorker(), linkPreviews()],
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

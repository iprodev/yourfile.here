// Unit tests: web/test/*.test.ts, bundled for Node by Vite (so they import
// the app's TypeScript as it is), then run with Node's own test runner.
//
//   npm run unit
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const tests = fileURLToPath(new URL('../test', import.meta.url))
const files = readdirSync(tests).filter((f) => f.endsWith('.test.ts'))
const out = mkdtempSync(join(tmpdir(), 'yourfile-unit-'))
try {
  await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      ssr: true,
      outDir: out,
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        input: Object.fromEntries(files.map((f) => [f.replace(/\.ts$/, ''), join(tests, f)])),
        output: { format: 'es', entryFileNames: '[name].mjs' },
      },
    },
    ssr: { noExternal: true },
  })
  // One file at a time: the transfer tests time real transfers, and a file
  // running beside them (vectors.test.ts' crypto, say) can slow them enough
  // to resend parts that weren't stuck.
  const run = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files.map((f) => join(out, f.replace(/\.ts$/, '.mjs')))], {
    stdio: 'inherit',
  })
  process.exitCode = run.status ?? 1
} finally {
  rmSync(out, { recursive: true, force: true })
}

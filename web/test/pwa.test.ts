import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import manifestText from '../public/manifest.webmanifest?raw'
import { onOpenedFiles } from '../src/lib/pwa'

interface FileHandler {
  action: string
  accept: Record<string, string[]>
}

test('files opened with the installed app open it, within its scope, for the kinds of file it names', () => {
  const manifest = JSON.parse(manifestText) as { scope: string; file_handlers?: FileHandler[] }
  const handlers = manifest.file_handlers ?? []
  assert.ok(handlers.length > 0, 'no file handlers')
  for (const handler of handlers) {
    const action = new URL(handler.action, 'https://yourfile.here/')
    assert.equal(action.origin, 'https://yourfile.here')
    assert.ok(action.pathname.startsWith(manifest.scope), `${handler.action} is outside the app`)
    const kinds = Object.entries(handler.accept)
    assert.ok(kinds.length > 0)
    for (const [mime, extensions] of kinds) {
      assert.match(mime, /^[a-z]+\/[a-z0-9.+-]+$/, mime)
      assert.ok(extensions.length > 0, `${mime} has no extensions`)
      for (const extension of extensions) assert.match(extension, /^\.[a-z0-9]+$/, `${mime}: ${extension}`)
    }
  }
})

test('files opened with the app come to it once, without folders or ones that can’t be read', async () => {
  let consumer: ((params: { files?: unknown[] }) => void) | null = null
  const win = window as unknown as { launchQueue?: unknown }
  win.launchQueue = { setConsumer: (c: typeof consumer) => (consumer = c) }
  try {
    const file = (name: string) => ({ kind: 'file', name, getFile: async () => new File(['x'], name) })
    const taken: string[][] = []
    onOpenedFiles((files) => taken.push(files.map((f) => f.name)))
    assert.ok(consumer, 'nothing waits for opened files')
    const consume = consumer as (params: { files?: unknown[] }) => void

    consume({
      files: [
        file('beach.jpg'),
        { kind: 'directory', name: 'Trip' },
        { kind: 'file', name: 'gone.txt', getFile: async () => Promise.reject(new Error('gone')) },
        file('notes.pdf'),
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(taken, [['beach.jpg', 'notes.pdf']])

    // Opened without files (from its icon): nothing to take.
    consume({})
    consume({ files: [] })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(taken.length, 1)
  } finally {
    delete win.launchQueue
  }
})

test('without a launch queue (other browsers), nothing happens', () => {
  assert.equal((window as unknown as { launchQueue?: unknown }).launchQueue, undefined)
  onOpenedFiles(() => assert.fail('nothing was opened'))
})

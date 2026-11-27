import type { FileMeta } from './protocol'

export interface FileSink {
  /** True when bytes go straight to disk instead of piling up in memory. */
  readonly toDisk: boolean
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void>
  close(): Promise<void>
  abort(): void
}

declare global {
  interface Window {
    showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>
  }
}

export function canStreamToDisk(): boolean {
  return typeof window.showSaveFilePicker === 'function'
}

/**
 * Streams to a file the user picks (Chromium browsers). Elsewhere the file is
 * assembled in memory and downloaded at the end. Returns null if the user
 * cancels the save dialog.
 */
export async function openSink(meta: FileMeta): Promise<FileSink | null> {
  if (canStreamToDisk()) {
    try {
      const handle = await window.showSaveFilePicker!({ suggestedName: meta.name })
      const writable = await handle.createWritable()
      return {
        toDisk: true,
        write: (chunk) => writable.write(chunk),
        close: () => writable.close(),
        abort: () => void writable.abort().catch(() => {}),
      }
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') return null
    }
  }

  let parts: BlobPart[] = []
  return {
    toDisk: false,
    write: async (chunk) => {
      parts.push(chunk)
    },
    close: async () => {
      download(new Blob(parts, { type: meta.type || 'application/octet-stream' }), meta.name)
      parts = []
    },
    abort: () => {
      parts = []
    },
  }
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

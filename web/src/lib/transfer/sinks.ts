import type { Bytes } from '../bytes'
import { type FileEntry, totalSize } from './protocol'
import { ZIP_LIMIT, ZipBuilder, withSuffix } from './zip'

/** Where received files go. Calls arrive strictly in order. */
export interface Sink {
  /** 'file' and 'folder' stream to disk; 'memory' holds everything until the end. */
  readonly mode: 'file' | 'folder' | 'memory'
  startFile(index: number, entry: FileEntry): Promise<void>
  write(chunk: Bytes): Promise<void>
  endFile(): Promise<void>
  finish(): Promise<void>
  abort(): void
}

declare global {
  interface Window {
    showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>
    showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>
  }
}

/** True when this browser can stream these files straight to disk. */
export function canStreamToDisk(files: FileEntry[]): boolean {
  return files.length === 1
    ? typeof window.showSaveFilePicker === 'function'
    : typeof window.showDirectoryPicker === 'function'
}

/**
 * Asks where to save. Call it straight from a click: the pickers need the
 * user gesture. Returns null if the user cancels.
 */
export async function chooseSink(files: FileEntry[]): Promise<Sink | null> {
  try {
    if (files.length === 1 && typeof window.showSaveFilePicker === 'function') {
      return fileSink(await window.showSaveFilePicker({ suggestedName: files[0].name }))
    }
    if (files.length > 1 && typeof window.showDirectoryPicker === 'function') {
      return folderSink(await window.showDirectoryPicker({ mode: 'readwrite' }))
    }
  } catch (err) {
    if ((err as DOMException)?.name === 'AbortError') return null
    // Anything else (permissions, unsupported): fall back to memory.
  }
  return memorySink(files)
}

function fileSink(handle: FileSystemFileHandle): Sink {
  let writable: FileSystemWritableFileStream | null = null
  return {
    mode: 'file',
    startFile: async () => {
      writable = await handle.createWritable()
    },
    write: (chunk) => writable!.write(chunk),
    endFile: async () => {
      await writable?.close()
      writable = null
    },
    finish: async () => {},
    abort: () => void writable?.abort().catch(() => {}),
  }
}

function folderSink(dir: FileSystemDirectoryHandle): Sink {
  let writable: FileSystemWritableFileStream | null = null
  return {
    mode: 'folder',
    startFile: async (_index, entry) => {
      const handle = await dir.getFileHandle(await freeName(dir, entry.name), { create: true })
      writable = await handle.createWritable()
    },
    write: (chunk) => writable!.write(chunk),
    endFile: async () => {
      await writable?.close()
      writable = null
    },
    finish: async () => {},
    abort: () => void writable?.abort().catch(() => {}),
  }
}

async function freeName(dir: FileSystemDirectoryHandle, name: string): Promise<string> {
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? name : withSuffix(name, i)
    try {
      await dir.getFileHandle(candidate)
    } catch (err) {
      if ((err as DOMException)?.name === 'NotFoundError') return candidate
      throw err
    }
  }
  throw new Error('no free file name')
}

/**
 * Keeps files in memory. One file downloads as itself, several as a ZIP; past
 * the ZIP size limit each file downloads on its own as it completes.
 */
function memorySink(files: FileEntry[]): Sink {
  const zip = files.length > 1 && totalSize(files) <= ZIP_LIMIT ? new ZipBuilder() : null
  let parts: BlobPart[] = []
  let entry: FileEntry | null = null
  return {
    mode: 'memory',
    startFile: async (_index, next) => {
      entry = next
      if (zip) zip.start(next.name, next.lastModified)
    },
    write: async (chunk) => {
      if (zip) zip.write(chunk)
      else parts.push(chunk)
    },
    endFile: async () => {
      if (zip) {
        zip.end()
      } else if (entry) {
        download(new Blob(parts, { type: entry.type || 'application/octet-stream' }), entry.name)
        parts = []
      }
    },
    finish: async () => {
      if (zip) download(zip.blob(), `yourfile.here (${files.length} files).zip`)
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

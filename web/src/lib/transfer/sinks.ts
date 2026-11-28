import type { Bytes } from '../bytes'
import { type FileEntry, totalSize } from './protocol'
import { ZIP_LIMIT, ZipBuilder, crc32, withSuffix } from './zip'

/** Where received files go. Calls arrive strictly in order. */
export interface Sink {
  /** 'file' and 'folder' stream to disk; 'memory' holds everything until the end. */
  readonly mode: 'file' | 'folder' | 'memory'
  startFile(index: number, entry: FileEntry): Promise<void>
  write(chunk: Bytes): Promise<void>
  endFile(): Promise<void>
  finish(): Promise<void>
  abort(): void
  /** After finish(): the files, readable, for a preview and for sharing. */
  received(): Promise<Received>
}

/** What arrived. */
export interface Received {
  files: File[]
  /** Already saved where the person chose; otherwise only in memory until downloaded or shared. */
  saved: boolean
  /** Several files in memory as one ZIP, when they fit in one. */
  zip?: () => Blob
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

/** Reads back what was written to disk; a browser that won't gives nothing to preview. */
async function readBack(handles: FileSystemFileHandle[]): Promise<File[]> {
  try {
    return await Promise.all(handles.map((h) => h.getFile()))
  } catch {
    return []
  }
}

function fileSink(handle: FileSystemFileHandle): Sink {
  let writable: FileSystemWritableFileStream | null = null
  return {
    received: async () => ({ files: await readBack([handle]), saved: true }),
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
  const written: FileSystemFileHandle[] = []
  return {
    mode: 'folder',
    received: async () => ({ files: await readBack(written), saved: true }),
    startFile: async (_index, entry) => {
      const handle = await dir.getFileHandle(await freeName(dir, entry.name), { create: true })
      written.push(handle)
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
 * Keeps files in memory, each as a File once it's complete, until the person
 * downloads or shares them. For several files that fit in one ZIP, each one's
 * CRC is worked out as it arrives, so the ZIP can be put together at once,
 * from the files themselves, without copying them.
 */
function memorySink(files: FileEntry[]): Sink {
  const zippable = files.length > 1 && totalSize(files) <= ZIP_LIMIT
  const kept: File[] = []
  const crcs: number[] = []
  let parts: BlobPart[] = []
  let crc = 0
  let entry: FileEntry | null = null
  return {
    mode: 'memory',
    startFile: async (_index, next) => {
      entry = next
      parts = []
      crc = 0
    },
    write: async (chunk) => {
      parts.push(chunk)
      if (zippable) crc = crc32(crc, chunk)
    },
    endFile: async () => {
      if (!entry) return
      kept.push(new File(parts, entry.name, { type: typeFor(entry.name, entry.type), lastModified: entry.lastModified }))
      crcs.push(crc)
      parts = []
    },
    finish: async () => {},
    abort: () => {
      parts = []
      kept.length = 0
    },
    received: async () => ({
      files: kept,
      saved: false,
      zip: zippable
        ? () => {
            const zip = new ZipBuilder()
            kept.forEach((f, i) => zip.add(f.name, f.lastModified, f, crcs[i]))
            return zip.blob()
          }
        : undefined,
    }),
  }
}

/** The name a ZIP of several received files gets. */
export function zipName(count: number): string {
  return `yourfile.here (${count} files).zip`
}

export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
}

/**
 * A received file's type: what the sender's browser said, when that looks
 * like a type at all, otherwise a guess from the name. It decides how the file
 * is previewed (never as a page) and which apps it can be shared with.
 */
export function typeFor(name: string, given: string): string {
  if (/^[a-z]+\/[\w.+-]+$/i.test(given)) return given.toLowerCase()
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return TYPES[ext] ?? 'application/octet-stream'
}

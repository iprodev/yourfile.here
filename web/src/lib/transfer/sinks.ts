import type { Bytes } from '../bytes'
import { baseName } from './paths'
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
      return fileSink(await window.showSaveFilePicker({ suggestedName: baseName(files[0].name) }))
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

/**
 * Chrome and Edge refuse some names in a real folder ("Name is not allowed"):
 * ones with a Persian half-space, : ? * and the like, a dot at the end, or a
 * file type they count as dangerous. Then it's saved under a name they take,
 * instead of the transfer failing.
 */
async function underAName<T>(name: string, use: (name: string) => Promise<T>): Promise<T> {
  const names = [name, portableName(name), `${portableName(name)}_`]
  for (const [i, candidate] of names.entries()) {
    try {
      return await use(candidate)
    } catch (err) {
      if ((err as Error)?.name !== 'TypeError' || i === names.length - 1) throw err
    }
  }
  throw new Error('no name to save under')
}

function folderSink(root: FileSystemDirectoryHandle): Sink {
  let writable: FileSystemWritableFileStream | null = null
  const written: FileSystemFileHandle[] = []
  // The folders made so far for files sent in folders, by their path.
  const folders = new Map<string, FileSystemDirectoryHandle>([['', root]])
  const folderFor = async (path: string): Promise<FileSystemDirectoryHandle> => {
    const parts = path.split('/').slice(0, -1)
    let dir = root
    for (let i = 0; i < parts.length; i++) {
      const key = parts.slice(0, i + 1).join('/')
      let next = folders.get(key)
      if (!next) {
        const parent = dir
        next = await underAName(parts[i], (name) => parent.getDirectoryHandle(name, { create: true }))
        folders.set(key, next)
      }
      dir = next
    }
    return dir
  }
  return {
    mode: 'folder',
    received: async () => ({ files: await readBack(written), saved: true }),
    startFile: async (_index, entry) => {
      const dir = await folderFor(entry.name)
      const handle = await underAName(baseName(entry.name), async (name) =>
        dir.getFileHandle(await freeName(dir, name), { create: true }),
      )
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

// Pieces of a file in memory are joined into a Blob every this many bytes.
const PIECE_BYTES = 16 * 1024 * 1024

/**
 * Keeps files in memory, each as a File once it's complete, until the person
 * downloads or shares them. For several files that fit in one ZIP, each one's
 * CRC is worked out as it arrives, so the ZIP can be put together at once,
 * from the files themselves, without copying them.
 *
 * A file is built in pieces: every 16 MB of chunks becomes a Blob, and the
 * finished File is made of those Blobs, which browsers join without copying.
 * Making it from all the chunks at the end would hold every byte twice for a
 * moment, which on a phone is what runs out of memory.
 */
export function memorySink(files: FileEntry[]): Sink {
  const zippable = files.length > 1 && totalSize(files) <= ZIP_LIMIT
  const kept: File[] = []
  // Where each sits, for a ZIP that keeps the folders.
  const paths: string[] = []
  const crcs: number[] = []
  let pieces: Blob[] = []
  let parts: BlobPart[] = []
  let pending = 0
  let crc = 0
  let entry: FileEntry | null = null
  const settle = () => {
    if (parts.length) pieces.push(new Blob(parts))
    parts = []
    pending = 0
  }
  return {
    mode: 'memory',
    startFile: async (_index, next) => {
      entry = next
      pieces = []
      parts = []
      pending = 0
      crc = 0
    },
    write: async (chunk) => {
      parts.push(chunk)
      pending += chunk.length
      if (pending >= PIECE_BYTES) settle()
      if (zippable) crc = crc32(crc, chunk)
    },
    endFile: async () => {
      if (!entry) return
      settle()
      const name = baseName(entry.name)
      kept.push(new File(pieces, name, { type: typeFor(name, entry.type), lastModified: entry.lastModified }))
      paths.push(entry.name)
      crcs.push(crc)
      pieces = []
    },
    finish: async () => {},
    abort: () => {
      pieces = []
      parts = []
      kept.length = 0
      paths.length = 0
    },
    received: async () => ({
      files: kept,
      saved: false,
      zip: zippable
        ? () => {
            const zip = new ZipBuilder()
            kept.forEach((f, i) => zip.add(paths[i], f.lastModified, f, crcs[i]))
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

/**
 * A name Chrome and Edge accept in a real folder: without the characters
 * their check refuses (base::i18n::IsFilenameLegal: "*:<>?|, control and
 * formatting characters, which include the Persian half-space), without dots,
 * spaces or ~ at either end, and not ending in an extension they block. The
 * half-space becomes a space, so Persian words stay apart.
 */
export function portableName(name: string): string {
  let out = name
    .replace(/\u200c/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/["*/:<>?\\|]/g, '_')
    .replace(/^[\s.~]+|[\s.~]+$/gu, '')
  if (/\.(lnk|scf|url)$/i.test(out) || /\.\{[^}]*\}$/.test(out)) out += '_'
  // Names Windows keeps for devices.
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(out)) out = `_${out}`
  return out || 'file'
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

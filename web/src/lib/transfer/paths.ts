// As many files as one transfer may have (MAX_FILES in protocol.ts).
const MAX_FILES = 1000

// Where a file sits in a folder that's being sent ("Photos/2026/a.jpg"): from
// the folder picker (webkitRelativePath), or from a dropped folder. A file
// picked on its own is just its name.
const paths = new WeakMap<File, string>()

export function pathOf(file: File): string {
  return paths.get(file) || file.webkitRelativePath || file.name
}

/** The last part of a path: the file's own name. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** Whether this browser can pick a whole folder, and it's worth offering (not on phones). */
export function canPickFolders(): boolean {
  return (
    typeof window !== 'undefined' &&
    'webkitdirectory' in HTMLInputElement.prototype &&
    !window.matchMedia?.('(pointer: coarse)').matches
  )
}

// Left out of a dropped folder: files the system keeps there for itself.
const SYSTEM_FILES = /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i

/**
 * Everything dropped, with folders opened up and each of their files keeping
 * its place in them. Reads what it needs from the drop at once (the browser
 * takes it away when the event is over), then walks the folders.
 */
export async function droppedFiles(data: DataTransfer): Promise<File[]> {
  const loose = Array.from(data.files)
  const entries = Array.from(data.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry?.() ?? null)
  if (!entries.length || entries.some((e) => e === null)) return loose

  const out: File[] = []
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (out.length >= MAX_FILES) return
    if (entry.isFile) {
      if (SYSTEM_FILES.test(entry.name)) return
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
      const path = entry.fullPath.replace(/^\/+/, '')
      if (path.includes('/')) paths.set(file, path)
      out.push(file)
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      // A folder's entries come in batches, until an empty one.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
        if (!batch.length) break
        for (const child of batch) await walk(child)
      }
    }
  }
  try {
    for (const entry of entries) await walk(entry!)
  } catch {
    return out.length ? out : loose
  }
  return out
}

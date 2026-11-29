import type { MouseEvent } from 'react'

declare global {
  interface Window {
    showOpenFilePicker?: (options?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>
  }
}

// Set once the document picker has failed (not just been cancelled), so
// the page goes back to the file input's own picker.
let broken = false

/**
 * On Android a file input opens a chooser with the camera, the sound
 * recorder and the apps that take "any file" (GET_CONTENT); on some phones
 * that's only "Photos & videos", the system's photo picker, with no way to
 * the phone's other files. Chrome's File System Access picker (Chrome 132
 * and later on Android) opens the system's document picker (OPEN_DOCUMENT)
 * instead: every file on the phone and in its cloud apps, with photos and
 * videos under Recent, Images and Videos.
 */
export function usesDocumentPicker(): boolean {
  return !broken && typeof window.showOpenFilePicker === 'function' && /Android/i.test(navigator.userAgent)
}

/**
 * For a file input's onClick: on Android, opens the document picker in place
 * of the input's own and hands over what was picked (nothing if the person
 * cancels). Elsewhere it leaves the input alone.
 */
export function pickDocuments(event: MouseEvent<HTMLInputElement>, onFiles: (files: File[]) => void): void {
  if (!usesDocumentPicker()) return
  event.preventDefault()
  const input = event.currentTarget
  window.showOpenFilePicker!({ multiple: true })
    .then((handles) => Promise.all(handles.map((handle) => handle.getFile())))
    .then(
      (files) => {
        if (files.length) onFiles(files)
      },
      (error: unknown) => {
        if ((error as Error | null)?.name === 'AbortError') return
        broken = true
        // Still within the tap, this opens the input's own picker; later,
        // the next tap does.
        input.click()
      },
    )
}

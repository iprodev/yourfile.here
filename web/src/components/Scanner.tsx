import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'
import { t } from '../lib/i18n'

// Reading QR codes, with the camera or from a photo: for Connect offline and
// for the Scan QR button.

/** The camera, briefly; null if it isn't available or allowed. */
export async function openCamera(): Promise<MediaStream | null> {
  try {
    return (await navigator.mediaDevices?.getUserMedia({ video: true, audio: false })) ?? null
  } catch {
    return null
  }
}

/**
 * A photo instead of the live camera: on phones this offers the system camera
 * or the photo library, which works even when the site isn't allowed the
 * camera. The picture is read on this device.
 */
export function PhotoCode({
  onCode,
  disabled,
  onMissing,
}: {
  onCode(text: string): Promise<boolean>
  disabled: boolean
  onMissing(): void
}) {
  const [reading, setReading] = useState(false)
  return (
    <label className={`button button--quiet offline__photo${disabled || reading ? ' is-disabled' : ''}`}>
      <input
        className="visually-hidden"
        type="file"
        accept="image/*"
        disabled={disabled || reading}
        onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file) return
          setReading(true)
          try {
            const text = await readPhoto(file)
            if (text) await onCode(text)
            else onMissing()
          } finally {
            setReading(false)
          }
        }}
      />
      <Icon name="image" />
      <span>{reading ? t('Reading the photo…') : t('Choose a photo')}</span>
    </label>
  )
}

type CameraProblem = 'blocked' | 'missing' | 'unsupported'

/**
 * The camera, reading QR codes. Uses the browser's own detector where there
 * is one, and a small decoder (loaded only then) everywhere else. Nothing is
 * recorded or sent: frames are read on this device and dropped.
 */
export function Scanner({ onCode, paused }: { onCode(text: string): Promise<boolean>; paused: boolean }) {
  const video = useRef<HTMLVideoElement>(null)
  const [problem, setProblem] = useState<CameraProblem | null>(null)
  const [live, setLive] = useState(false)
  const onCodeRef = useRef(onCode)
  const pausedRef = useRef(paused)
  onCodeRef.current = onCode
  pausedRef.current = paused

  useEffect(() => {
    let stream: MediaStream | null = null
    let stopped = false
    let timer = 0
    let last = ''

    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setProblem('unsupported')
        return
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        })
      } catch (err) {
        const name = (err as DOMException)?.name
        setProblem(name === 'NotAllowedError' || name === 'SecurityError' ? 'blocked' : 'missing')
        return
      }
      if (stopped) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const v = video.current
      if (!v) return
      v.srcObject = stream
      await v.play().catch(() => {})
      setLive(true)
      const read = await makeReader()

      const tick = async () => {
        if (stopped) return
        if (!pausedRef.current && v.readyState >= 2 && v.videoWidth > 0) {
          const text = await read(v).catch(() => null)
          // The same code is in view for a while: act on it once.
          if (text && text !== last && !stopped) {
            last = text
            await onCodeRef.current(text)
          }
        }
        timer = window.setTimeout(() => void tick(), 180)
      }
      void tick()
    })()

    return () => {
      stopped = true
      window.clearTimeout(timer)
      stream?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  if (problem) {
    return (
      <div className="scanner scanner--off" role="status">
        <Icon name="scan" />
        <p>
          {problem === 'blocked'
            ? t('The camera is blocked for this site. Allow it in your browser’s settings, or use a photo of the code instead.')
            : problem === 'missing'
              ? t('No camera is available here. Use a photo of the code instead.')
              : t('This browser can’t use the camera here. Use a photo of the code instead.')}
        </p>
      </div>
    )
  }
  return (
    <div className={`scanner${live ? ' scanner--live' : ''}`}>
      <video ref={video} muted playsInline aria-label={t('Camera')} />
      <span className="scanner__frame" aria-hidden="true" />
    </div>
  )
}

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>
}
interface DetectorClass {
  new (options: { formats: string[] }): Detector
  getSupportedFormats?(): Promise<string[]>
}

/** The browser's own QR detector, if it has one that reads QR codes. */
async function nativeDetector(): Promise<Detector | null> {
  const Native = (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector
  if (!Native) return null
  try {
    const formats = (await Native.getSupportedFormats?.()) ?? ['qr_code']
    return formats.includes('qr_code') ? new Native({ formats: ['qr_code'] }) : null
  } catch {
    return null
  }
}

/** Draws a picture at most `side` pixels across and looks for a QR code in it. */
async function decodeDrawn(
  source: CanvasImageSource,
  width: number,
  height: number,
  side: number,
  canvas: HTMLCanvasElement,
  invert: 'dontInvert' | 'attemptBoth',
): Promise<string | null> {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || !width || !height) return null
  const scale = Math.min(1, side / Math.max(width, height))
  const w = Math.round(width * scale)
  const h = Math.round(height * scale)
  if (canvas.width !== w) canvas.width = w
  if (canvas.height !== h) canvas.height = h
  ctx.drawImage(source, 0, 0, w, h)
  const { default: jsQR } = await import('jsqr')
  return jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: invert })?.data ?? null
}

async function makeReader(): Promise<(v: HTMLVideoElement) => Promise<string | null>> {
  const detector = await nativeDetector()
  if (detector) return async (v) => (await detector.detect(v))[0]?.rawValue ?? null
  const canvas = document.createElement('canvas')
  return (v) => decodeDrawn(v, v.videoWidth, v.videoHeight, 800, canvas, 'dontInvert')
}

/** Finds a QR code in a photo: a camera photo is big, so it tries a few sizes. */
async function readPhoto(file: File): Promise<string | null> {
  const picture = await loadPicture(file)
  if (!picture) return null
  try {
    const detector = await nativeDetector()
    if (detector) {
      const found = await detector.detect(picture.source).catch(() => [])
      if (found[0]?.rawValue) return found[0].rawValue
    }
    const canvas = document.createElement('canvas')
    for (const side of [1600, 1000, 600]) {
      const text = await decodeDrawn(picture.source, picture.width, picture.height, side, canvas, 'attemptBoth')
      if (text) return text
    }
    return null
  } finally {
    picture.release()
  }
}

async function loadPicture(
  file: File,
): Promise<{ source: CanvasImageSource; width: number; height: number; release(): void } | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() }
    } catch {
      // Older Safari: fall back to an <img>.
    }
  }
  const url = URL.createObjectURL(file)
  const img = new Image()
  try {
    img.src = url
    await img.decode()
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) }
  } catch {
    URL.revokeObjectURL(url)
    return null
  }
}

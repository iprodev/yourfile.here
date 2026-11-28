import { useEffect, useMemo, useRef, useState } from 'react'
import { encode } from 'uqr'
import { OfflineCodeError, type OfflineDiagnostics, OfflineLink, codeKind } from '../lib/nearby/offline'
import type { Nearby } from '../pages/useNearby'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { Pip } from './Pip'

type Step =
  | { name: 'start' }
  | { name: 'invite'; code: string } // first device: show the invitation
  | { name: 'scan-answer'; code: string } // first device: scan the reply
  | { name: 'scan-invite' } // second device: scan the invitation
  | { name: 'answer'; code: string } // second device: show the reply, wait
  | { name: 'connecting' }
  | { name: 'connected'; peer: string }
  | { name: 'failed'; report?: OfflineDiagnostics }

const CONNECT_TIMEOUT_MS = 20_000

/**
 * Connect offline: two devices on the same Wi-Fi or hotspot connect without
 * the server. One shows a code, the other scans it and shows its reply, the
 * first scans that. See lib/nearby/offline.ts.
 */
export function OfflineConnect({ open, onClose, nearby }: { open: boolean; onClose(): void; nearby: Nearby }) {
  const [step, setStep] = useState<Step>({ name: 'start' })
  const [hint, setHint] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const link = useRef<OfflineLink | null>(null)
  const { adoptOffline, peers } = nearby

  // Start over each time it opens.
  useEffect(() => {
    if (open) {
      setStep({ name: 'start' })
      setHint(null)
    }
  }, [open])

  // Connected once the other device has said who it is.
  const linked = link.current ? peers.find((p) => p.id === link.current?.id) : undefined
  useEffect(() => {
    if (linked && (step.name === 'answer' || step.name === 'connecting')) setStep({ name: 'connected', peer: linked.name })
  }, [linked, step.name])

  // The first device has both codes now: it either connects soon or not at all.
  useEffect(() => {
    if (step.name !== 'connecting') return
    const timer = window.setTimeout(() => setStep({ name: 'failed', report: link.current?.report() }), CONNECT_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [step.name])

  /** Drops an unfinished connection; a finished one stays, as a device in the list. */
  function abandon() {
    const current = link.current
    link.current = null
    if (current && !peers.some((p) => p.id === current.id)) current.close()
  }

  function track(next: OfflineLink) {
    abandon()
    link.current = next
    adoptOffline(next)
    next.on({
      closed: () => {
        if (link.current === next) setStep((s) => (s.name === 'connected' ? s : { name: 'failed', report: next.report() }))
      },
    })
  }

  async function showCode() {
    setWorking(true)
    setHint(null)
    // With the camera allowed, phones put their real local addresses in the
    // code instead of mDNS names, which some Wi-Fi networks don't pass on.
    // It's needed anyway to scan the reply; if it's refused, carry on.
    const camera = await openCamera()
    try {
      const { link: next, code } = await OfflineLink.invite()
      track(next)
      setStep({ name: 'invite', code })
    } catch {
      setStep({ name: 'failed' })
    } finally {
      camera?.getTracks().forEach((t) => t.stop())
      setWorking(false)
    }
  }

  // A scanned or pasted code. Returns true if it was used.
  async function takeCode(text: string): Promise<boolean> {
    const kind = codeKind(text)
    if (step.name === 'scan-invite') {
      if (kind !== 'invite') {
        setHint(
          kind === 'answer'
            ? 'That code is a reply meant for another device. Scan the code from the device that chose Show my code.'
            : 'That isn’t a yourfile.here code.',
        )
        return false
      }
      setWorking(true)
      try {
        const { link: next, code } = await OfflineLink.join(text)
        track(next)
        setHint(null)
        setStep({ name: 'answer', code })
        return true
      } catch (err) {
        if (err instanceof OfflineCodeError) setHint('That code can’t be used. Ask for a new one.')
        else setStep({ name: 'failed' })
        return false
      } finally {
        setWorking(false)
      }
    }
    if (step.name === 'scan-answer') {
      if (kind !== 'answer') {
        setHint(
          kind === 'invite'
            ? 'Both devices are showing their own code. On the other one, go back and choose Scan a code.'
            : 'That isn’t a yourfile.here code.',
        )
        return false
      }
      const current = link.current
      if (!current) return false
      try {
        await current.accept(text)
        setHint(null)
        setStep({ name: 'connecting' })
        return true
      } catch (err) {
        setHint(
          err instanceof OfflineCodeError
            ? 'That code can’t be used. Start again on both devices.'
            : 'That reply is for a different code. Start again on both devices.',
        )
        return false
      }
    }
    return false
  }

  function close() {
    abandon()
    onClose()
  }

  const title =
    step.name === 'start'
      ? 'Connect offline'
      : step.name === 'invite'
        ? 'Show this to the other device'
        : step.name === 'answer'
          ? 'Now let them scan this'
          : step.name === 'scan-invite' || step.name === 'scan-answer'
            ? 'Scan their code'
            : step.name === 'connecting'
              ? 'Connecting…'
              : step.name === 'connected'
                ? `Connected to ${step.peer}`
                : 'Couldn’t connect'

  return (
    <Modal
      open={open}
      title={title}
      onClose={close}
      className="offline"
      icon={
        step.name === 'start' || step.name === 'connected' || step.name === 'failed' ? (
          <Pip mood={step.name === 'failed' ? 'sad' : step.name === 'connected' ? 'happy' : 'wave'} size={58} />
        ) : undefined
      }
    >
      {step.name === 'start' && (
        <>
          <p className="muted">
            For two devices on the same Wi-Fi or hotspot, even with no internet. One shows a code and the other scans
            it, then the other way round.
          </p>
          <div className="choices">
            <button className="choice" onClick={() => void showCode()} disabled={working}>
              <span className="row__icon">
                <Icon name="qr" />
              </span>
              <span className="row__text">
                <span className="row__title">{working ? 'Making a code…' : 'Show my code'}</span>
                <span className="row__sub">Start here on one device</span>
              </span>
            </button>
            <button
              className="choice"
              onClick={() => {
                setHint(null)
                setStep({ name: 'scan-invite' })
              }}
              disabled={working}
            >
              <span className="row__icon">
                <Icon name="scan" />
              </span>
              <span className="row__text">
                <span className="row__title">Scan a code</span>
                <span className="row__sub">On the other device</span>
              </span>
            </button>
          </div>
          <p className="muted offline__small">Each device scans the other once, so both need a camera.</p>
        </>
      )}

      {(step.name === 'invite' || step.name === 'answer') && (
        <>
          <QrCode text={step.code} label={step.name === 'invite' ? 'Your code' : 'Your reply code'} />
          <p className="muted offline__center">
            {step.name === 'invite'
              ? 'On the other device, open Around you, choose Connect offline, then Scan a code.'
              : 'Waiting for the other device to scan this…'}
          </p>
          <CopyCode code={step.code} />
          <div className="modal__actions">
            {step.name === 'invite' ? (
              <>
                <button className="button button--quiet" onClick={close}>
                  Cancel
                </button>
                <button
                  className="button"
                  onClick={() => {
                    setHint(null)
                    setStep({ name: 'scan-answer', code: step.code })
                  }}
                >
                  Scan their code
                </button>
              </>
            ) : (
              <button className="button button--quiet" onClick={close}>
                Cancel
              </button>
            )}
          </div>
        </>
      )}

      {(step.name === 'scan-invite' || step.name === 'scan-answer') && (
        <>
          <Scanner onCode={takeCode} paused={working} />
          <p className="muted offline__center">
            {step.name === 'scan-invite'
              ? 'Point the camera at the code on the other device.'
              : 'Point the camera at the code the other device shows now.'}
          </p>
          {hint && (
            <p className="notice notice--alert offline__center" role="alert">
              {hint}
            </p>
          )}
          <div className="offline__alts">
            <PhotoCode
              onCode={takeCode}
              disabled={working}
              onMissing={() =>
                setHint('No QR code found in that picture. Try again with the whole code in view and in focus.')
              }
            />
          </div>
          <PasteCode onCode={takeCode} disabled={working} />
          <div className="modal__actions">
            <button
              className="button button--quiet"
              onClick={() => {
                setHint(null)
                if (step.name === 'scan-answer') setStep({ name: 'invite', code: step.code })
                else setStep({ name: 'start' })
              }}
            >
              Back
            </button>
          </div>
        </>
      )}

      {step.name === 'connecting' && (
        <p className="muted offline__center offline__wait">Linking the two devices over your network…</p>
      )}

      {step.name === 'connected' && (
        <>
          {linked?.route === 'internet' ? (
            <>
              <p className="notice notice--alert">
                Connected, but not directly. The two devices couldn’t reach each other on the network they share, so
                everything goes out over the internet and back: slower, and on a phone’s hotspot it uses mobile data.
              </p>
              <p className="muted">
                If one of the two is an iPhone sharing its hotspot, that’s why: its browsers can only use its mobile
                data, not the hotspot. Let the other device share its hotspot instead, or put both on the same Wi-Fi,
                and connect again.
              </p>
            </>
          ) : (
            <p className="muted">
              {step.peer} is in your list of devices now. Send files the usual way
              {linked?.route === 'local' ? ': they go straight across your network' : ''}. The connection lasts while
              the app is open on both devices.
            </p>
          )}
          {link.current && <Details report={link.current.report()} />}
          <div className="modal__actions">
            <button className="button" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      )}

      {step.name === 'failed' && (
        <>
          <p className="muted">
            Check that both devices are on the same Wi-Fi or hotspot, then start again on both. Some networks keep
            devices apart, as guest Wi-Fi often does. A phone’s hotspot can work instead, but an iPhone sharing its
            hotspot can’t be one of the two.
          </p>
          {step.report && <Apart report={step.report} />}
          {step.report && <Details report={step.report} />}
          <div className="modal__actions">
            <button className="button button--quiet" onClick={close}>
              Close
            </button>
            <button
              className="button"
              onClick={() => {
                abandon()
                setHint(null)
                setStep({ name: 'start' })
              }}
            >
              Start again
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

/** The /24 networks of the private IPv4 addresses in a code, e.g. "192.168.1". */
function localNetworks(addresses: string[]): string[] {
  return addresses
    .filter((a) => /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(a))
    .map((a) => a.split('.').slice(0, 3).join('.'))
}

/**
 * When the two codes' local addresses are on different networks (say
 * 192.168.1.x and 192.168.2.x: a second router, a mesh point or a guest
 * network), that's almost certainly why: say so plainly.
 */
function Apart({ report }: { report: OfflineDiagnostics }) {
  const ours = localNetworks(report.sent)
  const theirs = localNetworks(report.received)
  if (!ours.length || !theirs.length || ours.some((n) => theirs.includes(n))) return null
  return (
    <p className="notice notice--alert">
      The two devices are on different local networks ({ours[0]}.x here, {theirs[0]}.x on the other), so they can’t
      reach each other directly. This often happens with a second router, a mesh point or a guest network. Connect
      both to the same Wi-Fi name, or one to the other’s hotspot.
    </p>
  )
}

/** What each code carried and how far the connection got, to help find out why. */
function Details({ report }: { report: OfflineDiagnostics }) {
  const list = (items: string[]) => (items.length ? items.join(', ') : 'none')
  return (
    <details className="offline__paste offline__details">
      <summary>Technical details</summary>
      <dl>
        <dt>This device’s code</dt>
        <dd>{list(report.sent)}</dd>
        <dt>The other device’s code</dt>
        <dd>{list(report.received)}</dd>
        <dt>Connection</dt>
        <dd>{report.states.length ? report.states.join(' → ') : 'never started'}</dd>
        {report.using && (
          <>
            <dt>In use</dt>
            <dd>{report.using}</dd>
          </>
        )}
        {report.pairs.length > 0 && (
          <>
            <dt>Addresses tried</dt>
            {report.pairs.map((pair) => (
              <dd key={pair}>{pair}</dd>
            ))}
          </>
        )}
      </dl>
    </details>
  )
}

/** The camera, briefly; null if it isn't available or allowed. */
async function openCamera(): Promise<MediaStream | null> {
  try {
    return (await navigator.mediaDevices?.getUserMedia({ video: true, audio: false })) ?? null
  } catch {
    return null
  }
}

/** A QR code as crisp SVG, always dark on white so every camera reads it. */
function QrCode({ text, label }: { text: string; label: string }) {
  const { size, path } = useMemo(() => {
    const qr = encode(text, { ecc: 'M', border: 0 })
    let d = ''
    qr.data.forEach((row, y) => {
      let x = 0
      while (x < row.length) {
        if (!row[x]) {
          x++
          continue
        }
        const start = x
        while (x < row.length && row[x]) x++
        d += `M${start} ${y}h${x - start}v1h${start - x}z`
      }
    })
    return { size: qr.size, path: d }
  }, [text])
  return (
    <div className="qr">
      <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges" data-code={text}>
        <path d={path} />
      </svg>
    </div>
  )
}

function CopyCode({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [code])
  return (
    <p className="offline__center offline__small">
      <button
        className="link-button"
        onClick={async () => {
          await navigator.clipboard?.writeText(code).catch(() => {})
          setCopied(true)
        }}
      >
        {copied ? 'Code copied' : 'Copy the code as text'}
      </button>
    </p>
  )
}

/**
 * A photo instead of the live camera: on phones this offers the system camera
 * or the photo library, which works even when the site isn't allowed the
 * camera. The picture is read on this device.
 */
function PhotoCode({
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
      <span>{reading ? 'Reading the photo…' : 'Choose a photo'}</span>
    </label>
  )
}

function PasteCode({ onCode, disabled }: { onCode(text: string): Promise<boolean>; disabled: boolean }) {
  const [text, setText] = useState('')
  return (
    <details className="offline__paste">
      <summary>Can’t scan? Paste the code</summary>
      <form
        className="stack stack--tight"
        onSubmit={async (e) => {
          e.preventDefault()
          if (await onCode(text.trim())) setText('')
        }}
      >
        <label className="visually-hidden" htmlFor="offline-code">
          Code from the other device
        </label>
        <textarea
          id="offline-code"
          className="field field--area offline__field"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="YF1|…"
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
        />
        <button className="button button--quiet" type="submit" disabled={disabled || !text.trim()}>
          Use this code
        </button>
      </form>
    </details>
  )
}

type CameraProblem = 'blocked' | 'missing' | 'unsupported'

/**
 * The camera, reading QR codes. Uses the browser's own detector where there
 * is one, and a small decoder (loaded only then) everywhere else. Nothing is
 * recorded or sent: frames are read on this device and dropped.
 */
function Scanner({ onCode, paused }: { onCode(text: string): Promise<boolean>; paused: boolean }) {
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
            ? 'The camera is blocked for this site. Allow it in your browser’s settings, or use a photo of the code instead.'
            : problem === 'missing'
              ? 'No camera is available here. Use a photo of the code, or paste it, instead.'
              : 'This browser can’t use the camera here. Use a photo of the code, or paste it, instead.'}
        </p>
      </div>
    )
  }
  return (
    <div className={`scanner${live ? ' scanner--live' : ''}`}>
      <video ref={video} muted playsInline aria-label="Camera" />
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

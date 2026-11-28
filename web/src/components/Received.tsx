import { useEffect, useMemo, useState } from 'react'
import { formatBytes, isolate } from '../lib/bytes'
import { type Received, download, zipName } from '../lib/transfer/sinks'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { comma, t } from '../lib/i18n'

type Kind = 'image' | 'video' | 'audio' | 'text' | 'other'

// A text preview shows the start of the file.
const TEXT_PREVIEW_BYTES = 64 * 1024

function kindOf(file: File): Kind {
  const type = file.type
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type.startsWith('text/') || type === 'application/json') return 'text'
  return 'other'
}

/** Object URLs for the files a preview shows, revoked when the files go. */
function useUrls(files: File[]): string[] {
  const [urls, setUrls] = useState<string[]>([])
  useEffect(() => {
    const made = files.map((f) => (['image', 'video', 'audio'].includes(kindOf(f)) ? URL.createObjectURL(f) : ''))
    setUrls(made)
    return () => made.forEach((url) => url && URL.revokeObjectURL(url))
  }, [files])
  return urls
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot > name.length - 7 ? name.slice(dot + 1).toUpperCase() : 'FILE'
}

interface Props {
  open: boolean
  title: string
  /** Who sent it, if known. */
  from?: string
  result: Received | null
  onClose(): void
}

/**
 * What arrived, once it has: a preview, and the ways to keep it. Files held
 * in memory are gone when this closes, so until one is downloaded or shared,
 * closing asks twice and the sheet can't be swiped away.
 */
export function ReceivedSheet({ open, title, from, result, onClose }: Props) {
  const files = useMemo(() => result?.files ?? [], [result])
  const saved = result?.saved ?? false
  const urls = useUrls(files)
  const [selected, setSelected] = useState(0)
  const [kept, setKept] = useState(saved)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    setSelected(0)
    setKept(saved)
    setConfirming(false)
  }, [result, saved])

  const shareable = useMemo(() => {
    try {
      return files.length > 0 && typeof navigator.canShare === 'function' && navigator.canShare({ files })
    } catch {
      return false
    }
  }, [files])

  const several = files.length > 1
  const total = files.reduce((sum, f) => sum + f.size, 0)
  const file = files[selected]

  function save() {
    if (!result) return
    if (!several) download(files[0], files[0].name)
    else if (result.zip) download(result.zip(), zipName(files.length))
    else files.forEach((f) => download(f, f.name))
    setKept(true)
    setConfirming(false)
  }

  async function share() {
    try {
      // Straight from the tap: sharing needs it, so nothing is awaited first.
      await navigator.share({ files })
      setKept(true)
      setConfirming(false)
    } catch {
      // Cancelled, or the other app refused: nothing to do.
    }
  }

  function close() {
    if (kept || confirming) onClose()
    else setConfirming(true)
  }

  return (
    <Modal open={open && result !== null} title={title} onClose={close} dismissible={kept} className="incoming received">
      {file && (
        <>
          <Preview file={file} url={urls[selected]} />
          <p className="received__name" dir="auto">
            {file.name}
          </p>
          <p className="received__meta">
            {several
              ? (result?.zip && !saved
                  ? t('{index} of {count} ({total} in all, downloaded as one ZIP)', {
                      index: selected + 1,
                      count: files.length,
                      total: formatBytes(total),
                    })
                  : t('{index} of {count} ({total} in all)', { index: selected + 1, count: files.length, total: formatBytes(total) })) +
                comma()
              : ''}
            {formatBytes(file.size)}
            {from ? comma() + t('from {name}', { name: isolate(from) }) : ''}
          </p>
        </>
      )}

      {several && (
        <ul className="received__strip" aria-label={t('Files')}>
          {files.map((f, i) => (
            <li key={i}>
              <button
                className={`received__thumb${i === selected ? ' is-selected' : ''}`}
                aria-label={f.name}
                aria-pressed={i === selected}
                onClick={() => setSelected(i)}
              >
                <Thumb file={f} url={urls[i]} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {saved ? (
        <p className="notice">{t('Saved where you chose.')}</p>
      ) : confirming ? (
        <p className="notice notice--alert">
          {several
            ? t('These files aren’t saved yet: download or share them first, or they’re gone when this closes.')
            : t('This file isn’t saved yet: download or share it first, or it’s gone when this closes.')}
        </p>
      ) : null}

      {(shareable || !saved) && (
        <div className="modal__actions">
          {shareable && (
            <button className={`button${saved ? '' : ' button--quiet'}`} onClick={() => void share()}>
              <Icon name="share" />
              {several ? t('Share all') : t('Share')}
            </button>
          )}
          {!saved && (
            <button className="button received__download" onClick={save}>
              <Icon name="download" />
              {several ? t('Download all') : t('Download')}
            </button>
          )}
        </div>
      )}
      <div className="modal__actions received__close">
        <button className={`button button--quiet${confirming ? ' button--alert' : ''}`} onClick={close}>
          {confirming ? t('Close anyway') : t('Close')}
        </button>
      </div>
    </Modal>
  )
}

/** The file itself where the browser can show it: never as a page. */
function Preview({ file, url }: { file: File; url?: string }) {
  const kind = kindOf(file)
  const [broken, setBroken] = useState(false)
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    setBroken(false)
    setText(null)
    if (kind !== 'text') return
    let live = true
    void file
      .slice(0, TEXT_PREVIEW_BYTES)
      .text()
      .then((t) => live && setText(file.size > TEXT_PREVIEW_BYTES ? `${t}…` : t))
      .catch(() => live && setBroken(true))
    return () => {
      live = false
    }
  }, [file, kind])

  if (!broken && url && kind === 'image') {
    return (
      <div className="received__preview">
        <img src={url} alt="" onError={() => setBroken(true)} />
      </div>
    )
  }
  if (!broken && url && kind === 'video') {
    return (
      <div className="received__preview">
        <video src={url} controls playsInline preload="metadata" onError={() => setBroken(true)} />
      </div>
    )
  }
  if (!broken && url && kind === 'audio') {
    return (
      <div className="received__preview received__preview--audio">
        <Glyph file={file} />
        <audio src={url} controls preload="metadata" onError={() => setBroken(true)} />
      </div>
    )
  }
  if (!broken && kind === 'text' && text !== null) {
    return (
      <div className="received__preview received__preview--text">
        <pre>{text}</pre>
      </div>
    )
  }
  return (
    <div className="received__preview received__preview--plain">
      <Glyph file={file} />
    </div>
  )
}

function Thumb({ file, url }: { file: File; url?: string }) {
  const kind = kindOf(file)
  const [broken, setBroken] = useState(false)
  if (!broken && url && kind === 'image') return <img src={url} alt="" onError={() => setBroken(true)} />
  if (!broken && url && kind === 'video') {
    // A moment in, so phones show a frame rather than black.
    return <video src={`${url}#t=0.1`} muted playsInline preload="metadata" onError={() => setBroken(true)} />
  }
  return <span className="received__ext">{extension(file.name)}</span>
}

function Glyph({ file }: { file: File }) {
  return (
    <span className="received__glyph">
      <Icon name={kindOf(file) === 'image' ? 'image' : 'file'} />
      <span className="received__ext">{extension(file.name)}</span>
    </span>
  )
}

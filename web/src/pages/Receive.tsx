import { useEffect, useRef, useState } from 'react'
import { ABOUT_PAGES, AboutSheet, type AboutPage } from '../components/AboutPages'
import { AppShell } from '../components/AppShell'
import { Pip } from '../components/Pip'
import { ReceivedSheet } from '../components/Received'
import { FilesCard, Placeholder, Slot } from '../components/Slot'
import { formatBytes, speedAndRoute, speedometer } from '../lib/bytes'
import { chime } from '../lib/chime'
import { decodeLinkKey } from '../lib/crypto'
import { offered, record } from '../lib/history'
import { msg, t } from '../lib/i18n'
import { LinkReceiver } from '../lib/link/receiver'
import { trackPage } from '../lib/notify'
import { Signaling, loadIceServers } from '../lib/signaling'
import { type Offer, totalSize } from '../lib/transfer/protocol'
import { type Received, type Sink, canStreamToDisk, chooseSink } from '../lib/transfer/sinks'
import { useBusy } from '../lib/update'
import { useWakeLock } from '../lib/wakeLock'

type Phase =
  | 'connecting'
  | 'no-key'
  | 'gone'
  | 'full'
  | 'ready'
  | 'saving'
  | 'done'
  | 'bad-key'
  | 'interrupted'
  | 'limited'
  | 'failed'

const CONNECT_TIMEOUT_MS = 25_000
// After this page's connection to the server drops while it's still finding
// the sender (or the server restarts), it tries again for this long: the
// sender's link comes back on its own once the sender reconnects.
const RETRY_FOR_MS = 150_000
const RETRY_EVERY_MS = 2_000
// Once the file is on its way, a dropped connection to the server is taken
// back with this page's place in the link, sooner at first, then less often.
const REJOIN_FIRST_MS = 1_000
const REJOIN_MAX_MS = 10_000
const MEMORY_WARNING_BYTES = 2 * 1024 ** 3

export function Receive({ code }: { code: string }) {
  const [linkKey] = useState(() => decodeLinkKey(location.hash.slice(1)))
  // For the site's statistics: a link was opened; never which one.
  useEffect(() => trackPage('/receive'), [])
  const [phase, setPhase] = useState<Phase>(linkKey ? 'connecting' : 'no-key')
  const [offer, setOffer] = useState<Offer | null>(null)
  const [received, setReceived] = useState(0)
  // Bytes arrived, written or waiting for an earlier part: what the speed goes by.
  const [arrived, setArrived] = useState(0)
  const [speed, setSpeed] = useState(0)
  const [page, setPage] = useState<AboutPage | null>(null)
  // Why it's still waiting: the sender's connection dropped, or this page's.
  const [waitingFor, setWaitingFor] = useState<'sender' | 'connection' | null>(null)
  // The connection to the sender dropped and is being brought back.
  const [reconnecting, setReconnecting] = useState(false)
  // Once done: the files, shown in a sheet to look at, download or share.
  const [result, setResult] = useState<Received | null>(null)
  const sinkRef = useRef<Sink | null>(null)
  const transferRef = useRef<LinkReceiver | null>(null)
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  // An update must not reload the page while the file is on its way.
  useBusy('receive', phase === 'connecting' || phase === 'ready' || phase === 'saving')
  useWakeLock(phase === 'connecting' || phase === 'ready' || phase === 'saving')

  useEffect(() => {
    if (!linkKey) return
    let disposed = false
    let signaling: Signaling | null = null
    let timer = 0
    // What's offered, for the history once it has all arrived.
    let asked: Offer | null = null
    let retryTimer = 0
    // Set while trying again after a dropped connection.
    let retryUntil = 0
    // This page's place in the link, and whether it's taking it back: once
    // connected to the sender, the server is only needed again to bring a
    // dropped connection back.
    let me: { peer: string; token: string } | null = null
    let rejoining = false
    let rejoinDelay = 0
    const set = (next: Phase) => {
      if (!disposed) setPhase(next)
    }
    // Give up on finding the sender after a while, unless the server says
    // the sender is only away for now.
    const startTimer = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (phaseRef.current === 'connecting') {
          transferRef.current?.close()
          set('failed')
        }
      }, CONNECT_TIMEOUT_MS)
    }

    const join = (iceServers: RTCIceServer[]) => {
      if (disposed) return
      signaling?.close()
      const sig = new Signaling(
        rejoining && me ? { role: 'receiver', code, peer: me.peer, ptoken: me.token } : { role: 'receiver', code },
        {
          onMessage(message) {
            switch (message.type) {
              case 'gone':
                // The link ended while this page was away: the connection to
                // the sender carries on without the server, or ends by itself.
                if (rejoining) {
                  me = null
                  return
                }
                return set('gone')
              case 'wait':
                // The server has just restarted and holds this page until the
                // sender's link is back.
                window.clearTimeout(timer)
                setWaitingFor('sender')
                return
              case 'full':
                // Tried again when the server closes this socket.
                if (rejoining) return
                return set('full')
              case 'limited':
                if (rejoining) {
                  me = null
                  return
                }
                return set('limited')
              case 'joined':
                if (rejoining) {
                  rejoining = false
                  rejoinDelay = 0
                  // Not its old place: the sender would start over with this
                  // one, so leave the server and keep the connection there is.
                  if (message.peer !== me?.peer) {
                    me = null
                    sig.close()
                  }
                  return
                }
                me = message.token ? { peer: message.peer, token: message.token } : null
                retryUntil = 0
                setWaitingFor(null)
                // A try from before the drop that never reached the sender.
                transferRef.current?.close()
                transferRef.current = new LinkReceiver({
                  linkKey,
                  iceServers,
                  // Through whichever connection to the server is current.
                  signal: (data) => signaling?.send({ type: 'signal', data }),
                  onOffer: (o) => {
                    window.clearTimeout(timer)
                    asked = o
                    setOffer(o)
                    set('ready')
                  },
                  onProgress: (written, got) => {
                    setReceived(written)
                    setArrived(got)
                  },
                  onDone: () => {
                    signaling?.close()
                    if (asked?.files.length) chime('done')
                    if (asked) record({ sent: false, ...offered(asked) })
                    asked = null
                    void (sinkRef.current?.received() ?? Promise.resolve(null)).then((got) => {
                      if (disposed) return
                      setResult(got)
                      set('done')
                    })
                  },
                  onError: (kind) => {
                    window.clearTimeout(timer)
                    setReconnecting(false)
                    set(kind)
                  },
                  onReconnecting: (on) => {
                    if (!disposed) setReconnecting(on)
                  },
                })
                startTimer()
                return
              case 'sender-away':
                if (phaseRef.current === 'connecting') {
                  window.clearTimeout(timer)
                  setWaitingFor('sender')
                }
                return
              case 'sender-back':
                setWaitingFor(null)
                if (phaseRef.current === 'connecting') startTimer()
                return
              case 'signal':
                return transferRef.current?.handleSignal(message.data)
              case 'sender-left': {
                const now = phaseRef.current
                if (now === 'saving') set('interrupted')
                else if (now === 'connecting' || now === 'ready') set('gone')
                if (now !== 'done') transferRef.current?.close()
                return
              }
            }
          },
          onClose(unexpected) {
            if (!unexpected || disposed || signaling !== sig) return
            const now = phaseRef.current
            if (now === 'connecting') retry(iceServers)
            else if ((now === 'ready' || now === 'saving') && me) rejoin(iceServers)
          },
        },
      )
      signaling = sig
    }

    const retry = (iceServers: RTCIceServer[]) => {
      retryUntil ||= Date.now() + RETRY_FOR_MS
      if (Date.now() > retryUntil) {
        set('failed')
        return
      }
      window.clearTimeout(timer)
      setWaitingFor((w) => w ?? 'connection')
      window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(() => join(iceServers), RETRY_EVERY_MS)
    }

    // Takes this page's place in the link back, so the sender can reach it
    // to bring the connection back if it drops. The transfer doesn't wait
    // for this: it carries on as long as the connection to the sender holds.
    const rejoin = (iceServers: RTCIceServer[]) => {
      rejoining = true
      rejoinDelay = rejoinDelay ? Math.min(rejoinDelay * 2, REJOIN_MAX_MS) : REJOIN_FIRST_MS
      window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(() => join(iceServers), rejoinDelay)
    }

    void loadIceServers().then(join)

    return () => {
      disposed = true
      window.clearTimeout(timer)
      window.clearTimeout(retryTimer)
      signaling?.close()
      transferRef.current?.close()
    }
  }, [code, linkKey])

  // The speed over the last few seconds of arrivals, looked at once a second.
  const arrivedRef = useRef(arrived)
  arrivedRef.current = arrived
  useEffect(() => {
    if (phase !== 'saving') return
    const speed = speedometer()
    speed(arrivedRef.current)
    const id = setInterval(() => setSpeed(speed(arrivedRef.current) ?? 0), 1000)
    return () => clearInterval(id)
  }, [phase])

  useEffect(() => {
    document.title = `yourfile.here: ${t(TITLES[phase])}`
  }, [phase])

  const save = async () => {
    if (!offer || !transferRef.current) return
    const sink = await chooseSink(offer.files)
    if (!sink) return
    sinkRef.current = sink
    setPhase('saving')
    try {
      await transferRef.current.accept(sink)
    } catch {
      setPhase('failed')
    }
  }

  // A link can carry a message instead of files: it has arrived with the offer.
  const isText = offer !== null && offer.files.length === 0 && offer.text !== undefined
  const copy = isText && phase === 'done' ? TEXT_COPY : COPY[phase]
  const showFile = offer !== null && (phase === 'ready' || phase === 'saving' || phase === 'done')
  const total = offer ? totalSize(offer.files) : 0
  const percent = total > 0 ? Math.floor((received / total) * 100) : 0

  return (
    <AppShell>
      <section className="stage">
        <Slot state={showFile ? 'filled' : phase === 'connecting' ? 'empty' : 'void'}>
          {showFile ? (
            <>
              <span className="pip-float">
                <Pip mood={phase === 'done' ? 'happy' : phase === 'saving' ? 'look' : 'wave'} size={84} />
              </span>
              {isText ? <TextCard text={offer!.text!} /> : <FilesCard files={offer!.files} />}
            </>
          ) : phase === 'connecting' ? (
            <Placeholder mood="look" text={t('Your file. Here.')} hint={t('Connecting to the sender…')} />
          ) : (
            <Placeholder mood="sad" text={t(STAGE[phase] ?? msg('Then nowhere.'))} />
          )}
        </Slot>
      </section>

      <section className="intro intro--receive" aria-live="polite">
        <h1>{t(copy.title)}</h1>
        {copy.body && <p className="lede">{t(copy.body)}</p>}
        {phase === 'connecting' && waitingFor && (
          <p className="notice" role="status">
            {waitingFor === 'sender'
              ? t('The sender’s connection dropped for a moment. Waiting for it to come back…')
              : t('The connection dropped. Trying again…')}
          </p>
        )}

        {reconnecting && (phase === 'ready' || phase === 'saving') && (
          <p className="notice" role="status">
            {t('The connection dropped. Reconnecting… It carries on where it stopped.')}
          </p>
        )}

        {isText && phase === 'done' && <CopyText text={offer!.text!} />}

        {phase === 'ready' && !isText && (
          <div className="actions">
            <button className="button button--primary" onClick={save}>
              {offer && !canStreamToDisk(offer.files)
                ? offer.files.length > 1
                  ? t('Get {n} files', { n: offer.files.length })
                  : t('Get file')
                : offer && offer.files.length > 1
                  ? t('Save {n} files', { n: offer.files.length })
                  : t('Save file')}
            </button>
            {offer && !canStreamToDisk(offer.files) && total > MEMORY_WARNING_BYTES && (
              <p className="notice">
                {t(
                  'This browser keeps everything in memory until it’s saved. For this much data, Chrome or Edge save straight to disk.',
                )}
              </p>
            )}
          </div>
        )}

        {phase === 'saving' && offer && (
          <div className="actions">
            <progress className="meter" max={total || 1} value={received} aria-label={t('Download progress')} />
            <p className="notice">
              {t('{percent}%, {done} of {total}', { percent, done: formatBytes(received), total: formatBytes(total) })}
              {speed > 0 && speedAndRoute(speed, undefined, total - arrived)}
            </p>
          </div>
        )}
      </section>

      {/* Not links: the part of this address after the # is the file's key. */}
      <footer className="legal">
        {(Object.keys(ABOUT_PAGES) as AboutPage[]).map((p) => (
          <button key={p} className="legal__link" onClick={() => setPage(p)}>
            {t(ABOUT_PAGES[p])}
          </button>
        ))}
      </footer>
      <AboutSheet page={page} onClose={() => setPage(null)} onOpen={setPage} />
      <ReceivedSheet
        open={phase === 'done' && result !== null}
        title={
          result?.saved
            ? t('Saved.')
            : result && result.files.length > 1
              ? t('Your {n} files are here.', { n: result.files.length })
              : t('Your file is here.')
        }
        result={result}
        onClose={() => {
          setResult(null)
          sinkRef.current = null
        }}
      />
    </AppShell>
  )
}

const STAGE: Partial<Record<Phase, string>> = {
  'no-key': msg('Locked'),
  'bad-key': msg('Locked'),
  full: msg('Busy'),
  limited: msg('Busy'),
  failed: msg('No connection'),
}

// The tab's title, after "yourfile.here: ".
const TITLES: Record<Phase, string> = {
  connecting: msg('finding your file'),
  'no-key': msg('incomplete link'),
  gone: msg('link gone'),
  full: msg('busy'),
  ready: msg('your file is here'),
  saving: msg('saving'),
  done: msg('arrived'),
  'bad-key': msg('wrong key'),
  interrupted: msg('interrupted'),
  limited: msg('too many tries'),
  failed: msg('could not connect'),
}

const TEXT_COPY = {
  title: msg('Your text is here.'),
  body: msg('Straight from the sender, with no copy kept anywhere else.'),
}

/** A message that came by link. */
function TextCard({ text }: { text: string }) {
  return (
    <div className="text-card">
      <p dir="auto">{text}</p>
    </div>
  )
}

function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="actions">
      <button
        className="button button--primary"
        onClick={async () => {
          await navigator.clipboard?.writeText(text).catch(() => {})
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        }}
      >
        {copied ? t('Copied') : t('Copy text')}
      </button>
    </div>
  )
}

const COPY: Record<Phase, { title: string; body?: string }> = {
  connecting: { title: msg('Looking for your file…') },
  'no-key': {
    title: msg('This link is missing its key.'),
    body: msg('The part after the # unlocks the file. Ask the sender to copy the whole link again.'),
  },
  gone: {
    title: msg('This link is gone.'),
    body: msg('The sender closed their tab, so the file isn’t here anymore. Ask them to share it again.'),
  },
  full: {
    title: msg('Too many people are downloading this right now.'),
    body: msg('Try again in a minute.'),
  },
  ready: {
    title: msg('Yes, your file is here.'),
    body: msg('It comes straight from the sender’s browser, encrypted the whole way.'),
  },
  saving: { title: msg('Saving your file…'), body: msg('Keep this tab open until it’s done.') },
  done: {
    title: msg('It arrived.'),
    body: msg('Straight from the sender, with no copy kept anywhere else.'),
  },
  'bad-key': {
    title: msg('This link’s key doesn’t match.'),
    body: msg('The part after the # is wrong or cut off. Ask the sender to copy the whole link again.'),
  },
  interrupted: {
    title: msg('The sender closed their tab before the file finished.'),
    body: msg('Ask them to open a new link and send it again.'),
  },
  limited: {
    title: msg('Too many links that don’t exist were opened from your network.'),
    body: msg('Wait a few minutes, then open the link again.'),
  },
  failed: {
    title: msg('Couldn’t connect to the sender.'),
    body: msg('One of your networks may block direct connections. Try again, or switch to another network.'),
  },
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { AboutSheet, type AboutPage, isAboutPage } from '../components/AboutPages'
import { AboutTab } from '../components/AboutTab'
import { AppShell, type Tab, TabBar } from '../components/AppShell'
import { DevicePanel } from '../components/DevicePanel'
import { HistoryButton, HistorySheet } from '../components/History'
import { Icon, type IconName } from '../components/Icon'
import { InstallGuide } from '../components/InstallGuide'
import { Modal } from '../components/Modal'
import { NearbyStrip, Radar } from '../components/Nearby'
import { NearbyHelp } from '../components/NearbyHelp'
import { IncomingDialog, MessageComposer } from '../components/NearbyDialogs'
import { OfflineConnect } from '../components/OfflineConnect'
import { Pip } from '../components/Pip'
import { ScanLink } from '../components/ScanLink'
import { msg, t, tx } from '../lib/i18n'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { trackPage } from '../lib/notify'
import { onOpenedFiles, takeShared, useInstall } from '../lib/pwa'
import { canPickFolders, droppedFiles } from '../lib/transfer/paths'
import { pickDocuments } from '../lib/transfer/pick'
import { MAX_TEXT_CHARS, entryOf } from '../lib/transfer/protocol'
import { useBusy } from '../lib/update'
import { useWakeLock } from '../lib/wakeLock'
import { SharePanel } from './SharePanel'
import { useNearby } from './useNearby'
import { type Shared, useShare } from './useShare'

const TABS: Tab[] = ['home', 'nearby', 'device', 'about']

/** #nearby opens a tab; #about/privacy opens the About tab with that page in a sheet. */
function routeFromHash(): { tab: Tab; page: AboutPage | null } {
  const [id, sub] = location.hash.slice(1).split('/')
  const tab = TABS.includes(id as Tab) ? (id as Tab) : 'home'
  return { tab, page: tab === 'about' && isAboutPage(sub) ? sub : null }
}

export function Home() {
  const [tab, setTab] = useState<Tab>(() => routeFromHash().tab)
  const [page, setPage] = useState<AboutPage | null>(() => routeFromHash().page)
  // Whether the open sheet added a history entry (so Back, or Done, can drop it).
  const pushedPage = useRef(false)
  // What the link sends, while there is one.
  const [shared, setShared] = useState<Shared | null>(null)
  const [composeFor, setComposeFor] = useState<NearbyPeer | null>(null)
  const [draft, setDraft] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const share = useShare(shared)
  const nearby = useNearby()
  const { offer: offerInstall, install } = useInstall()

  const go = useCallback((next: Tab) => {
    setTab(next)
    setPage(null)
    history.replaceState(null, '', next === 'home' ? '/' : `/#${next}`)
  }, [])

  // For the site's statistics: which part is open, by its name alone.
  useEffect(() => trackPage(tab === 'home' ? '/' : page ? `/about/${page}` : `/${tab}`), [tab, page])

  useEffect(() => {
    const onHash = () => {
      const route = routeFromHash()
      setTab(route.tab)
      setPage(route.page)
      pushedPage.current = route.page !== null
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // From a link inside a sheet: swap the page, keeping one history entry for
  // the sheet so Done or Back closes it.
  const openPage = useCallback(
    (next: AboutPage) => {
      if (page !== null) {
        history.replaceState(null, '', `/#about/${next}`)
      } else {
        history.pushState(null, '', `/#about/${next}`)
        pushedPage.current = true
      }
      setTab('about')
      setPage(next)
    },
    [page],
  )

  const closePage = useCallback(() => {
    if (pushedPage.current) {
      history.back()
    } else {
      history.replaceState(null, '', '/#about')
      setPage(null)
    }
  }, [])

  // An update must not reload the app under a live link, a transfer, or a
  // device connected offline (whose connection a reload would end).
  const sending = Object.values(nearby.outgoing).some((o) => ['connecting', 'offered', 'sending'].includes(o.phase))
  const receiving = nearby.incoming !== null && ['asking', 'saving', 'message'].includes(nearby.incoming.phase)
  useBusy('link', shared !== null)
  useBusy('nearby', sending || receiving || nearby.peers.some((p) => p.via.includes('offline')))
  // And the screen stays on while a link is live or a file is on its way.
  useWakeLock(
    (shared !== null && share.url !== null) || sending || nearby.incoming?.phase === 'saving',
  )

  // Files opened with the installed app: ready to send, as shared ones are.
  useEffect(() => {
    onOpenedFiles((files) => {
      setShared({ files })
      go('home')
    })
  }, [go])

  // Something shared to the installed app from another app's share menu.
  useEffect(() => {
    void takeShared().then((given) => {
      if (!given) return
      if (given.files.length) {
        setShared({ files: given.files })
        go('home')
      } else if (given.text) {
        setDraft(given.text)
        go('nearby')
      }
    })
  }, [go])

  const actions = (
    <>
      {offerInstall && (
        <button className="chip chip--action" onClick={() => void install()}>
          {t('Install')}
        </button>
      )}
      <button className="chip" onClick={() => go('device')} aria-label={t('This device: {name}', { name: nearby.myName })}>
        <span className={`chip__dot chip__dot--${nearby.status}`} aria-hidden="true" />
        <span className="chip__label">{nearby.myName}</span>
      </button>
      <HistoryButton onOpen={() => setHistoryOpen(true)} />
    </>
  )

  return (
    <AppShell
      live={Boolean(share.url) && !share.error}
      actions={actions}
      nav={<TabBar tab={tab} nearbyCount={nearby.peers.length} onChange={go} />}
    >
      {tab === 'home' && <HomeTab shared={shared} onShare={setShared} share={share} onGo={go} />}
      {tab === 'nearby' && (
        <NearbyTab
          nearby={nearby}
          draft={draft}
          onMessage={setComposeFor}
          onOpenDevice={() => go('device')}
        />
      )}
      {tab === 'device' && <DevicePanel nearby={nearby} />}
      {tab === 'about' && <AboutTab />}
      <AboutSheet page={page} onClose={closePage} onOpen={openPage} />
      <HistorySheet
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onSettings={() => {
          setHistoryOpen(false)
          go('device')
        }}
      />

      <IncomingDialog request={nearby.incoming} nearby={nearby} />
      <InstallGuide />
      <MessageComposer
        peer={composeFor}
        initialText={draft}
        onClose={() => setComposeFor(null)}
        onSend={(text) => {
          if (composeFor) void nearby.sendText(composeFor.id, text)
          setComposeFor(null)
          setDraft('')
        }}
      />
    </AppShell>
  )
}

const SHORTCUTS: { label: string; icon: IconName; tone: string; to: Tab | 'scan' }[] = [
  { label: msg('Nearby'), icon: 'nearby', tone: 'mint', to: 'nearby' },
  { label: msg('Pair'), icon: 'pair', tone: 'lime', to: 'device' },
  { label: msg('Room'), icon: 'room', tone: 'peach', to: 'device' },
  { label: msg('Scan QR'), icon: 'scan', tone: 'grey', to: 'scan' },
]

const PROMISES: { title: string; text: string; icon: IconName }[] = [
  { title: msg('Straight to their device'), text: msg('Encrypted on the way, and never stored on a server.'), icon: 'lock' },
  { title: msg('Any file, any size'), text: msg('Files stream in pieces, so a bigger one only takes longer.'), icon: 'stack' },
  { title: msg('Gone when you go'), text: msg('The link stops working for good when you close the app.'), icon: 'clock' },
]

function HomeTab({
  shared,
  onShare,
  share,
  onGo,
}: {
  shared: Shared | null
  onShare(shared: Shared | null): void
  share: ReturnType<typeof useShare>
  onGo(tab: Tab): void
}) {
  const [dragging, setDragging] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [writing, setWriting] = useState(false)
  const folderInput = useRef<HTMLInputElement>(null)
  const [folders] = useState(canPickFolders)
  const onFiles = (files: File[]) => {
    if (files.length) onShare({ files })
  }

  if (shared) {
    return (
      <div className="tab send">
        <SharePanel share={share} files={shared.files.map(entryOf)} text={shared.text} onStop={() => onShare(null)} />
      </div>
    )
  }

  return (
    <div className="tab send">
      <label
        className={`dropzone hero${dragging ? ' hero--over' : ''}`}
        onDragEnter={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          void droppedFiles(e.dataTransfer).then(onFiles)
        }}
      >
        <input
          className="visually-hidden"
          type="file"
          multiple
          aria-label={t('Choose files to share with a link')}
          onClick={(e) => pickDocuments(e, onFiles)}
          onChange={(e) => onFiles(Array.from(e.target.files ?? []))}
        />
        <span className="hero__top">
          <span>{t('Send by link')}</span>
          <span>{t('Any file, any size')}</span>
        </span>
        <span className="hero__body">
          <span className="hero__title">
            <span className="hero__thin">{t('Your file.')}</span>
            <span className="hero__bold">{t('Here.')}</span>
          </span>
          <span className="pip-float hero__pip">
            <Pip mood="wave" size={92} />
          </span>
        </span>
        <span className="hero__bottom">
          <span className="hero__actions">
            <span className="hero__pill">{dragging ? t('Let go to make a link') : t('Choose files')}</span>
            {folders && (
              <button
                type="button"
                className="hero__pill hero__pill--soft"
                onClick={(e) => {
                  e.preventDefault()
                  folderInput.current?.click()
                }}
              >
                {t('Folder')}
              </button>
            )}
            <button
              type="button"
              className="hero__pill hero__pill--soft"
              onClick={(e) => {
                e.preventDefault()
                setWriting(true)
              }}
            >
              {t('Text')}
            </button>
          </span>
          <span className="hero__hint">{t('or drop them anywhere')}</span>
        </span>
      </label>
      {folders && (
        <input
          ref={folderInput}
          className="visually-hidden"
          type="file"
          multiple
          tabIndex={-1}
          aria-label={t('Choose a folder to share with a link')}
          {...{ webkitdirectory: '' }}
          onChange={(e) => onFiles(Array.from(e.target.files ?? []))}
        />
      )}
      <TextLink
        open={writing}
        onClose={() => setWriting(false)}
        onShare={(text) => {
          setWriting(false)
          onShare({ files: [], text })
        }}
      />

      <div className="send__side">
        <nav className="tiles" aria-label={t('Other ways to send')}>
          {SHORTCUTS.map((s) => (
            <button
              key={s.label}
              className={`tile tile--${s.tone}`}
              onClick={() => (s.to === 'scan' ? setScanning(true) : onGo(s.to))}
            >
              <span className="tile__icon">
                <Icon name={s.icon} />
              </span>
              <span className="tile__label">{t(s.label)}</span>
            </button>
          ))}
        </nav>

        <section className="block" aria-labelledby="promises-title">
          <h2 className="block__title" id="promises-title">
            {t('How it works')}
          </h2>
          <ul className="rows">
            {PROMISES.map((p) => (
              <li key={p.title} className="row">
                <span className="row__icon">
                  <Icon name={p.icon} />
                </span>
                <span className="row__text">
                  <span className="row__title">{t(p.title)}</span>
                  <span className="row__sub">{t(p.text)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <ScanLink open={scanning} onClose={() => setScanning(false)} />
    </div>
  )
}

/** A message to send by link instead of files. */
function TextLink({ open, onClose, onShare }: { open: boolean; onClose(): void; onShare(text: string): void }) {
  const [text, setText] = useState('')
  useEffect(() => {
    if (open) setText('')
  }, [open])
  return (
    <Modal open={open} title={t('Send text by link')} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (text.trim()) onShare(text)
        }}
      >
        <textarea
          dir="auto"
          className="field field--area"
          value={text}
          maxLength={MAX_TEXT_CHARS}
          rows={6}
          autoFocus
          aria-label={t('Text')}
          placeholder={t('Type or paste text, a link, a code…')}
          onChange={(e) => setText(e.target.value)}
        />
        <p className="muted">{t('Whoever opens the link sees it, while yourfile.here stays open on this device.')}</p>
        <div className="modal__actions">
          <button type="button" className="button button--quiet" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="button" disabled={!text.trim()}>
            {t('Make a link')}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function NearbyTab({
  nearby,
  draft,
  onMessage,
  onOpenDevice,
}: {
  nearby: ReturnType<typeof useNearby>
  draft: string
  onMessage(peer: NearbyPeer): void
  onOpenDevice(): void
}) {
  const [offlineOpen, setOfflineOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const count = nearby.peers.length
  const offline = nearby.status === 'offline'
  return (
    <div className="tab">
      {draft && <p className="banner">{t('Your shared text is ready. Choose a device and tap Message.')}</p>}
      <header className="tab__head tab__head--row">
        <h1 className="tab__title">{t('Around you')}</h1>
        <p className="count-pill">
          <span className={`chip__dot chip__dot--${nearby.status}`} aria-hidden="true" />
          {count > 0 || nearby.status === 'online' ? t('{n} nearby', { n: count }) : offline ? t('Offline') : t('Connecting…')}
        </p>
      </header>
      <div className="nearby-layout">
        <Radar peers={nearby.peers} outgoing={nearby.outgoing} onFiles={nearby.sendFiles} />
        <section className="sheet-card" aria-labelledby="devices-title">
          {count === 0 && offline ? (
            <>
              <h2 className="sheet-card__title" id="devices-title">
                {t('You’re offline')}
              </h2>
              <p className="sheet-card__text">
                {t(
                  'Without the internet, devices can’t find each other by themselves. Two devices on the same Wi-Fi or hotspot can still connect by scanning each other’s code.',
                )}
              </p>
            </>
          ) : count === 0 ? (
            <>
              <h2 className="sheet-card__title" id="devices-title">
                {t('Nobody here yet')}
              </h2>
              <p className="sheet-card__text">
                {nearby.status === 'online'
                  ? t('Open yourfile.here on another device on this network and it shows up here. This one appears as {name}.', {
                      name: nearby.myName,
                    })
                  : t('Connecting…')}
              </p>
              <div className="sheet-card__actions">
                <button className="button button--quiet" onClick={onOpenDevice}>
                  {t('Pair a device')}
                </button>
                <button className="button button--quiet" onClick={onOpenDevice}>
                  {t('Join a room')}
                </button>
              </div>
            </>
          ) : (
            <>
              <h2 className="sheet-card__title" id="devices-title">
                {t('Send to')}
              </h2>
              <NearbyStrip
                peers={nearby.peers}
                outgoing={nearby.outgoing}
                onFiles={nearby.sendFiles}
                onMessage={onMessage}
                onCancel={nearby.cancelSend}
                onRetry={nearby.retryDirect}
                onAllow={nearby.allowDirect}
              />
              <p className="sheet-card__text">
                {tx(
                  'Tap a device to send it files, or drop files on it. They’re asked before anything arrives, and both screens show the same code. Devices elsewhere can join you by {link}.',
                  {
                    link: (
                      <button className="link-button" onClick={onOpenDevice}>
                        {t('pairing or a room')}
                      </button>
                    ),
                  },
                )}
              </p>
            </>
          )}
          <button className={`choice choice--card${offline && count === 0 ? ' choice--lead' : ''}`} onClick={() => setOfflineOpen(true)}>
            <span className="row__icon">
              <Icon name="qr" />
            </span>
            <span className="row__text">
              <span className="row__title">{t('Connect offline')}</span>
              <span className="row__sub">{t('Same Wi-Fi or hotspot, no internet needed')}</span>
            </span>
          </button>
          <button className="link-button nearby-help__open" onClick={() => setHelpOpen(true)}>
            {t('Don’t see a device?')}
          </button>
        </section>
        <OfflineConnect open={offlineOpen} onClose={() => setOfflineOpen(false)} nearby={nearby} />
        <NearbyHelp
          open={helpOpen}
          onClose={() => setHelpOpen(false)}
          onPair={() => {
            setHelpOpen(false)
            onOpenDevice()
          }}
          onOffline={() => {
            setHelpOpen(false)
            setOfflineOpen(true)
          }}
        />
      </div>
    </div>
  )
}

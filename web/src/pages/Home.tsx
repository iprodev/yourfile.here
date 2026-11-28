import { useCallback, useEffect, useRef, useState } from 'react'
import { AboutSheet, type AboutPage, isAboutPage } from '../components/AboutPages'
import { AboutTab } from '../components/AboutTab'
import { AppShell, type Tab, TabBar } from '../components/AppShell'
import { DevicePanel } from '../components/DevicePanel'
import { droppedFiles, NearbyStrip } from '../components/Nearby'
import { IncomingDialog, MessageComposer } from '../components/NearbyDialogs'
import { Pip } from '../components/Pip'
import { FilesCard, Placeholder, Slot } from '../components/Slot'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { takeShared, useInstall } from '../lib/pwa'
import { entryOf } from '../lib/transfer/protocol'
import { useBusy } from '../lib/update'
import { SharePanel } from './SharePanel'
import { useNearby } from './useNearby'
import { useShare } from './useShare'

const TABS: Tab[] = ['send', 'nearby', 'device', 'about']

/** #nearby opens a tab; #about/privacy opens the About tab with that page in a sheet. */
function routeFromHash(): { tab: Tab; page: AboutPage | null } {
  const [id, sub] = location.hash.slice(1).split('/')
  const tab = TABS.includes(id as Tab) ? (id as Tab) : 'send'
  return { tab, page: tab === 'about' && isAboutPage(sub) ? sub : null }
}

export function Home() {
  const [tab, setTab] = useState<Tab>(() => routeFromHash().tab)
  const [page, setPage] = useState<AboutPage | null>(() => routeFromHash().page)
  // Whether the open sheet added a history entry (so Back, or Done, can drop it).
  const pushedPage = useRef(false)
  const [files, setFiles] = useState<File[] | null>(null)
  const [composeFor, setComposeFor] = useState<NearbyPeer | null>(null)
  const [draft, setDraft] = useState('')
  const share = useShare(files)
  const nearby = useNearby()
  const { state: installState, install } = useInstall()

  const go = useCallback((next: Tab) => {
    setTab(next)
    setPage(null)
    history.replaceState(null, '', next === 'send' ? '/' : `/#${next}`)
  }, [])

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

  // An update must not reload the app under a live link or a transfer.
  useBusy('link', files !== null)
  useBusy(
    'nearby',
    Object.values(nearby.outgoing).some((o) => ['connecting', 'offered', 'sending'].includes(o.phase)) ||
      (nearby.incoming !== null && ['asking', 'saving', 'message'].includes(nearby.incoming.phase)),
  )

  // Something shared to the installed app from another app's share menu.
  useEffect(() => {
    void takeShared().then((shared) => {
      if (!shared) return
      if (shared.files.length) {
        setFiles(shared.files)
        go('send')
      } else if (shared.text) {
        setDraft(shared.text)
        go('nearby')
      }
    })
  }, [go])

  const actions = (
    <>
      {installState === 'available' && (
        <button className="chip chip--action" onClick={() => void install()}>
          Install
        </button>
      )}
      <button className="chip" onClick={() => go('device')} aria-label={`This device: ${nearby.myName}`}>
        <span className={`chip__dot chip__dot--${nearby.status}`} aria-hidden="true" />
        <span className="chip__label">{nearby.myName}</span>
      </button>
    </>
  )

  return (
    <AppShell
      live={Boolean(share.url) && !share.error}
      actions={actions}
      nav={<TabBar tab={tab} nearbyCount={nearby.peers.length} onChange={go} />}
    >
      {tab === 'send' && <SendTab files={files} onFiles={setFiles} share={share} />}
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

      <IncomingDialog request={nearby.incoming} nearby={nearby} />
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

function SendTab({
  files,
  onFiles,
  share,
}: {
  files: File[] | null
  onFiles(files: File[] | null): void
  share: ReturnType<typeof useShare>
}) {
  const [dragging, setDragging] = useState(false)

  if (files) {
    return (
      <div className="tab">
        <section className="stage">
          <Slot state="filled">
            <FilesCard files={files.map(entryOf)} />
          </Slot>
        </section>
        <SharePanel share={share} onStop={() => onFiles(null)} />
      </div>
    )
  }

  return (
    <div className="tab tab--fill">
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
          const dropped = droppedFiles(e)
          if (dropped.length) onFiles(dropped)
        }}
      >
        <input
          className="visually-hidden"
          type="file"
          multiple
          aria-label="Choose files to share with a link"
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? [])
            if (picked.length) onFiles(picked)
          }}
        />
        <span className="hero__corner hero__corner--tl">Send by link</span>
        <span className="hero__corner hero__corner--tr">
          Any file,
          <br />
          any size
        </span>
        <span className="hero__body">
          <span className="pip-float">
            <Pip mood="wave" size={104} />
          </span>
          <span className="hero__title">
            <span className="hero__thin">Your file.</span>
            <span className="hero__bold">Here.</span>
          </span>
          <span className="hero__pill">{dragging ? 'Let go to make a link' : 'Choose files'}</span>
          <span className="hero__hint">or drop them anywhere</span>
        </span>
        <span className="hero__corner hero__corner--bl">
          Straight to their
          <br />
          device, encrypted
        </span>
        <span className="hero__corner hero__corner--br">
          Ends when you
          <br />
          close the app
        </span>
      </label>
    </div>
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
  const banner = draft ? (
    <p className="banner">Your shared text is ready. Choose a device and tap “Send a message”.</p>
  ) : null

  if (nearby.peers.length === 0) {
    return (
      <div className="tab tab--fill">
        {banner}
        <Slot state="void">
          <Placeholder
            mood="look"
            text="Nobody here yet"
            hint={
              nearby.status === 'online'
                ? `Open yourfile.here on another device on this network and it shows up here. This one appears as ${nearby.myName}.`
                : 'Connecting…'
            }
          />
        </Slot>
        <div className="tab__actions">
          <button className="button button--quiet" onClick={onOpenDevice}>
            Pair a device
          </button>
          <button className="button button--quiet" onClick={onOpenDevice}>
            Join a room
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="tab">
      {banner}
      <header className="tab__head">
        <h1 className="tab__title">
          <span className="hero__thin">Around</span> <span className="hero__bold">you</span>
        </h1>
        <p className="muted">
          {nearby.peers.length === 1 ? '1 device' : `${nearby.peers.length} devices`} you can send to
        </p>
      </header>
      <NearbyStrip peers={nearby.peers} outgoing={nearby.outgoing} onFiles={nearby.sendFiles} onMessage={onMessage} />
      <p className="tab__note">
        Tap a device to send it files, or drop files on it. They’re asked before anything arrives, and both screens show
        the same code. Devices elsewhere can join you by{' '}
        <button className="link-button" onClick={onOpenDevice}>
          pairing or a room
        </button>
        .
      </p>
    </div>
  )
}

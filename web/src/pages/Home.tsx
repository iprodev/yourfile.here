import { useCallback, useEffect, useState } from 'react'
import { AppShell, type Tab, TabBar } from '../components/AppShell'
import { DevicePanel } from '../components/DevicePanel'
import { droppedFiles, NearbyStrip } from '../components/Nearby'
import { IncomingDialog, MessageComposer } from '../components/NearbyDialogs'
import { FilesCard, Placeholder, Slot } from '../components/Slot'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { takeShared, useInstall } from '../lib/pwa'
import { entryOf } from '../lib/transfer/protocol'
import { SharePanel } from './SharePanel'
import { useNearby } from './useNearby'
import { useShare } from './useShare'

const TABS: Tab[] = ['send', 'nearby', 'device']

function tabFromHash(): Tab {
  const id = location.hash.slice(1) as Tab
  return TABS.includes(id) ? id : 'send'
}

export function Home() {
  const [tab, setTab] = useState<Tab>(tabFromHash)
  const [files, setFiles] = useState<File[] | null>(null)
  const [composeFor, setComposeFor] = useState<NearbyPeer | null>(null)
  const [draft, setDraft] = useState('')
  const share = useShare(files)
  const nearby = useNearby()
  const { state: installState, install } = useInstall()

  const go = useCallback((next: Tab) => {
    setTab(next)
    history.replaceState(null, '', next === 'send' ? '/' : `/#${next}`)
  }, [])

  useEffect(() => {
    const onHash = () => setTab(tabFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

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
        className="dropzone"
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
        <Slot state={dragging ? 'over' : 'empty'}>
          <Placeholder
            text="your file here"
            hint={dragging ? 'Let go to make a link' : 'Tap to choose files, or drop them here. You get a link to send.'}
          />
        </Slot>
      </label>
      <p className="tab__note">
        Files go straight from this device to whoever opens the link, encrypted. The link stops working when you close
        the app.
      </p>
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
            text="nobody here yet"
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

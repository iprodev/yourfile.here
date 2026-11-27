import { useState } from 'react'
import { droppedFiles, NearbyStrip } from '../components/Nearby'
import { DeviceDialog, IncomingDialog, MessageComposer } from '../components/NearbyDialogs'
import { Shell } from '../components/Shell'
import { FilesCard, Placeholder, Slot } from '../components/Slot'
import type { NearbyPeer } from '../lib/nearby/lobby'
import { entryOf } from '../lib/transfer/protocol'
import { SharePanel } from './SharePanel'
import { useNearby } from './useNearby'
import { useShare } from './useShare'

export function Home() {
  const [files, setFiles] = useState<File[] | null>(null)
  const [dragging, setDragging] = useState(false)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [composeFor, setComposeFor] = useState<NearbyPeer | null>(null)
  const share = useShare(files)
  const nearby = useNearby()

  const tools = (
    <button className="chip" onClick={() => setDeviceOpen(true)} aria-label={`This device: ${nearby.myName}. Pairing and rooms`}>
      <span className={`chip__dot chip__dot--${nearby.status}`} aria-hidden="true" />
      {nearby.myName}
    </button>
  )

  const nearbyParts = (
    <>
      {nearby.peers.length > 0 && (
        <NearbyStrip
          peers={nearby.peers}
          outgoing={nearby.outgoing}
          onFiles={nearby.sendFiles}
          onMessage={setComposeFor}
        />
      )}
      <IncomingDialog request={nearby.incoming} nearby={nearby} />
      <MessageComposer
        peer={composeFor}
        onClose={() => setComposeFor(null)}
        onSend={(text) => {
          if (composeFor) void nearby.sendText(composeFor.id, text)
          setComposeFor(null)
        }}
      />
      <DeviceDialog open={deviceOpen} onClose={() => setDeviceOpen(false)} nearby={nearby} />
    </>
  )

  if (files) {
    return (
      <Shell live={Boolean(share.url) && !share.error} tools={tools}>
        {nearbyParts}
        <section className="stage">
          <Slot state="filled">
            <FilesCard files={files.map(entryOf)} />
          </Slot>
        </section>
        <SharePanel share={share} onStop={() => setFiles(null)} />
      </Shell>
    )
  }

  return (
    <Shell tools={tools}>
      {nearbyParts}
      <section className="stage">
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
            if (dropped.length) setFiles(dropped)
          }}
        >
          <input
            className="visually-hidden"
            type="file"
            multiple
            aria-label="Choose files to share with a link"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? [])
              if (picked.length) setFiles(picked)
            }}
          />
          <Slot state={dragging ? 'over' : 'empty'}>
            <Placeholder
              text="your file here"
              hint={dragging ? 'Let go to make a link' : 'Drop files, or click to choose. You get a link to send.'}
            />
          </Slot>
        </label>
        {nearby.peers.length === 0 && nearby.status === 'online' && (
          <p className="nearby-hint">
            Devices on this network that open yourfile.here show up above, and see this one as{' '}
            <strong>{nearby.myName}</strong>. To reach your own devices anywhere,{' '}
            <button className="link-button" onClick={() => setDeviceOpen(true)}>
              pair them or open a room
            </button>
            .
          </p>
        )}
      </section>

      <section className="intro">
        <h1 className="statement">
          <span>Your file.</span> <span>Here.</span> <span>Then nowhere.</span>
        </h1>
        <p className="lede">
          Send files of any size straight from your browser to someone else’s, by link or to a device nearby. Nothing
          is uploaded or stored, and links stop working when you close the tab.
        </p>
      </section>

      <dl className="facts">
        <div>
          <dt>No size limit</dt>
          <dd>Files stream in pieces straight to the other browser, so more data only takes longer.</dd>
        </div>
        <div>
          <dt>Encrypted end to end</dt>
          <dd>
            Links carry their key after the #, which never reaches our server. Nearby transfers show a code to compare.
          </dd>
        </div>
        <div>
          <dt>Gone when you go</dt>
          <dd>A link works while this tab is open. Close it and the link stops working for good.</dd>
        </div>
      </dl>
    </Shell>
  )
}

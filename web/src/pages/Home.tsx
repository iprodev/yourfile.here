import { type DragEvent, useState } from 'react'
import { Shell } from '../components/Shell'
import { FileCard, Placeholder, Slot } from '../components/Slot'
import { SharePanel } from './SharePanel'
import { useShare } from './useShare'

export function Home() {
  const [file, setFile] = useState<File | null>(null)
  const [dragging, setDragging] = useState(false)
  const share = useShare(file)

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const dropped = e.dataTransfer.files[0]
    if (dropped) setFile(dropped)
  }

  if (file) {
    return (
      <Shell live={Boolean(share.url) && !share.error}>
        <section className="stage">
          <Slot state="filled">
            <FileCard meta={file} />
          </Slot>
        </section>
        <SharePanel share={share} onStop={() => setFile(null)} />
      </Shell>
    )
  }

  return (
    <Shell>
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
          onDrop={onDrop}
        >
          <input
            className="visually-hidden"
            type="file"
            onChange={(e) => {
              const picked = e.target.files?.[0]
              if (picked) setFile(picked)
            }}
          />
          <Slot state={dragging ? 'over' : 'empty'}>
            <Placeholder
              text="your file here"
              hint={dragging ? 'Let go to share it' : 'Drop a file, or click to choose one'}
            />
          </Slot>
        </label>
      </section>

      <section className="intro">
        <h1 className="statement">
          <span>Your file.</span> <span>Here.</span> <span>Then nowhere.</span>
        </h1>
        <p className="lede">
          Send a file of any size straight from your browser to someone else’s. Nothing is uploaded or stored, and the
          link stops working when you close the tab.
        </p>
      </section>

      <dl className="facts">
        <div>
          <dt>No size limit</dt>
          <dd>The file streams in pieces straight to the other browser, so a bigger file only takes longer.</dd>
        </div>
        <div>
          <dt>Encrypted end to end</dt>
          <dd>The key is the part of the link after the #. Browsers never send that part to our server.</dd>
        </div>
        <div>
          <dt>Gone when you go</dt>
          <dd>The link works while this tab is open. Close it and the link stops working for good.</dd>
        </div>
      </dl>
    </Shell>
  )
}

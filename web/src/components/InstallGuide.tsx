import { type ReactNode, useState } from 'react'
import { iosBrowser, isIpad, useInstallGuide } from '../lib/pwa'
import { Icon, type IconName } from './Icon'
import { Modal } from './Modal'
import { Pip } from './Pip'

/** A button as it looks on screen, so the step can be matched to it. */
function Key({ icon, label }: { icon: IconName; label: string }) {
  return (
    <span className="install__key" role="img" aria-label={label}>
      <Icon name={icon} />
    </span>
  )
}

/**
 * iPhones and iPads have no install prompt for web apps: the person adds the
 * app from the browser's Share menu. This shows how, for the browser in use.
 */
export function InstallGuide() {
  const { open, close } = useInstallGuide()
  const [copied, setCopied] = useState(false)
  const browser = iosBrowser()
  const ipad = isIpad()

  let steps: ReactNode[]
  if (browser === 'safari-26') {
    steps = [
      ipad ? (
        <>
          Tap <Key icon="share" label="Share" /> Share at the top of the screen. If it isn’t there, tap{' '}
          <Key icon="more" label="More" /> first.
        </>
      ) : (
        <>
          Tap <Key icon="more" label="More" /> next to the address bar, then <Key icon="share" label="Share" /> Share.
        </>
      ),
      <>
        Scroll down and tap <Key icon="add" label="Add to Home Screen" /> Add to Home Screen.
      </>,
      <>Leave Open as Web App on, and tap Add.</>,
    ]
  } else if (browser === 'safari') {
    steps = [
      <>
        Tap <Key icon="share" label="Share" /> Share {ipad ? 'at the top of the screen' : 'in the bar at the bottom of the screen'}.
      </>,
      <>
        Scroll down and tap <Key icon="add" label="Add to Home Screen" /> Add to Home Screen.
      </>,
      <>Tap Add.</>,
    ]
  } else if (browser === 'chrome') {
    steps = [
      <>
        Tap <Key icon="share" label="Share" /> Share at the right end of the address bar. Scroll up a little if the bar
        is hidden.
      </>,
      <>
        Scroll down and tap <Key icon="add" label="Add to Home Screen" /> Add to Home Screen.
      </>,
      <>Tap Add.</>,
    ]
  } else {
    steps = []
  }

  return (
    <Modal open={open} title="Add it to your Home Screen" onClose={close} className="install" icon={<Pip mood="wave" size={58} />}>
      {steps.length > 0 ? (
        <>
          <ol className="install__steps">
            {steps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
          <p className="muted">
            Then open yourfile.here from your Home Screen. It opens full screen, like an app, and works without
            internet once it has been opened.
          </p>
        </>
      ) : (
        <>
          <p className="muted">
            This browser may not be able to add apps to the Home Screen. Look in its Share menu for{' '}
            <Key icon="add" label="Add to Home Screen" /> Add to Home Screen. If it isn’t there, open yourfile.here in
            Safari and add it from there.
          </p>
          <div className="modal__actions">
            <button
              className="button button--quiet"
              onClick={async () => {
                await navigator.clipboard?.writeText(location.origin).catch(() => {})
                setCopied(true)
              }}
            >
              <Icon name="copy" />
              {copied ? 'Copied' : 'Copy the address'}
            </button>
          </div>
        </>
      )}
      <div className="modal__actions">
        <button className="button" onClick={close}>
          Got it
        </button>
      </div>
    </Modal>
  )
}

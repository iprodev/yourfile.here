import { useEffect, useState } from 'react'
import { useInstall } from '../lib/pwa'
import { type ThemePref, useThemePref } from '../lib/theme'
import type { Nearby } from '../pages/useNearby'

function useCountdown(until: number | null): string {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!until) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [until])
  if (!until) return ''
  const left = Math.max(0, Math.round((until - now) / 1000))
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
}

const THEMES: [ThemePref, string][] = [
  ['system', 'Automatic'],
  ['light', 'Light'],
  ['dark', 'Dark'],
]

/** The "This device" tab: name, appearance, pairing, rooms, install and about. */
export function DevicePanel({ nearby }: { nearby: Nearby }) {
  const [name, setName] = useState(nearby.myName)
  const [pairInput, setPairInput] = useState('')
  const [roomInput, setRoomInput] = useState('')
  const countdown = useCountdown(nearby.pairCode?.expiresAt ?? null)
  const { state: installState, install } = useInstall()
  const [theme, setTheme] = useThemePref()

  useEffect(() => setName(nearby.myName), [nearby.myName])

  return (
    <div className="settings" id="device">
      <section className="panel-section">
        <h2 className="panel-section__title">Name</h2>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault()
            nearby.rename(name)
          }}
        >
          <label className="stack stack--tight grow">
            <span className="label">Other devices see this device as</span>
            <input className="field" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="button button--quiet" type="submit" disabled={!name.trim() || name.trim() === nearby.myName}>
            Save
          </button>
        </form>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title" id="appearance-title">
          Appearance
        </h2>
        <div className="segmented" role="radiogroup" aria-labelledby="appearance-title">
          {THEMES.map(([value, label]) => (
            <label key={value} className="segmented__option">
              <input
                className="visually-hidden"
                type="radio"
                name="theme"
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <p className="muted">Automatic follows your device: light during the day, dark at night if it’s set that way.</p>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">Pair a device</h2>
        <p className="muted">Paired devices see each other on any network, not just this one.</p>
        {nearby.pairCode ? (
          <div className="stack">
            <p className="big-code" aria-label={`Pairing code ${nearby.pairCode.code}`}>
              {nearby.pairCode.code.slice(0, 3)} {nearby.pairCode.code.slice(3)}
            </p>
            <p className="notice">Enter this code on your other device. It expires in {countdown}.</p>
            <button className="button button--quiet" onClick={nearby.cancelPairing}>
              Cancel
            </button>
          </div>
        ) : (
          <div className="stack">
            <button className="button button--quiet" onClick={nearby.startPairing}>
              Show a pairing code
            </button>
            <form
              className="stack stack--tight"
              onSubmit={(e) => {
                e.preventDefault()
                nearby.joinPairing(pairInput)
                setPairInput('')
              }}
            >
              <label className="label" htmlFor="pair-code">
                Or enter the code from your other device
              </label>
              <div className="inline-form">
                <input
                  id="pair-code"
                  className="field field--code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  value={pairInput}
                  onChange={(e) => setPairInput(e.target.value.replace(/[^\d ]/g, ''))}
                />
                <button className="button" type="submit" disabled={pairInput.replace(/\D/g, '').length !== 6}>
                  Pair
                </button>
              </div>
            </form>
          </div>
        )}
        {nearby.pairedWith && <p className="notice notice--live">Paired with {nearby.pairedWith}.</p>}
        {nearby.pairError && <p className="notice notice--alert">{nearby.pairError}</p>}
        {nearby.pairings.length > 0 && (
          <ul className="pairings">
            {nearby.pairings.map((p) => (
              <li key={p.key}>
                <span>{p.name}</span>
                <button className="link-button" onClick={() => nearby.unpair(p.key)}>
                  Unpair
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">Temporary room</h2>
        {nearby.room ? (
          <div className="stack">
            <p className="big-code" aria-label={`Room ${nearby.room}`}>
              {nearby.room}
            </p>
            <p className="notice">Anyone who enters this code sees this device until you leave the room or close the app.</p>
            <button className="button button--quiet" onClick={nearby.leaveRoom}>
              Leave room
            </button>
          </div>
        ) : (
          <div className="stack">
            <p className="muted">Everyone in a room sees each other, wherever they are.</p>
            <button className="button button--quiet" onClick={nearby.createRoom}>
              Create a room
            </button>
            <form
              className="stack stack--tight"
              onSubmit={(e) => {
                e.preventDefault()
                nearby.joinRoom(roomInput)
                setRoomInput('')
              }}
            >
              <label className="label" htmlFor="room-code">
                Or join one with its code
              </label>
              <div className="inline-form">
                <input
                  id="room-code"
                  className="field field--code"
                  maxLength={5}
                  autoCapitalize="characters"
                  value={roomInput}
                  onChange={(e) => setRoomInput(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
                />
                <button className="button" type="submit" disabled={roomInput.length !== 5}>
                  Join
                </button>
              </div>
            </form>
          </div>
        )}
        {nearby.roomError && <p className="notice notice--alert">{nearby.roomError}</p>}
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">Install the app</h2>
        {installState === 'installed' && <p className="muted">You’re using the installed app.</p>}
        {installState === 'available' && (
          <div className="stack">
            <p className="muted">Add yourfile.here to your home screen or desktop. It opens in its own window and shows up in your share menu.</p>
            <button className="button" onClick={() => void install()}>
              Install yourfile.here
            </button>
          </div>
        )}
        {installState === 'ios' && (
          <p className="muted">In Safari, tap the Share button, then Add to Home Screen.</p>
        )}
        {installState === 'unsupported' && (
          <p className="muted">This browser can’t install apps. Chrome, Edge and Safari can.</p>
        )}
      </section>

      <section className="panel-section about">
        <h2 className="statement statement--small">
          <span>Your file.</span> <span>Here.</span> <span>Then nowhere.</span>
        </h2>
        <dl className="facts">
          <div>
            <dt>No size limit</dt>
            <dd>Files stream in pieces straight to the other browser, so more data only takes longer.</dd>
          </div>
          <div>
            <dt>Encrypted end to end</dt>
            <dd>Links carry their key after the #, which never reaches the server. Nearby transfers show a code to compare.</dd>
          </div>
          <div>
            <dt>Gone when you go</dt>
            <dd>A link works while the app is open. Close it and the link stops working for good.</dd>
          </div>
        </dl>
        <p className="colophon">
          Version {__APP_VERSION__}. © {new Date().getFullYear()} Hemin Chawroka Yekshava
        </p>
      </section>
    </div>
  )
}

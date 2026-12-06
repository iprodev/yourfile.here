import { useEffect, useState } from 'react'
import { asciiDigits, isolate } from '../lib/bytes'
import { canVibrate, chime, loadSounds, saveSounds } from '../lib/chime'
import { LANGUAGES, type Lang, chooseLang, chosenLang, detectLang, msg, t, useLang } from '../lib/i18n'
import {
  type PushState,
  doNotTrack,
  loadStats,
  pushState,
  pushSupported,
  saveStats,
  turnPushOff,
  turnPushOn,
  useNews,
  webPushKey,
} from '../lib/notify'
import { useInstall } from '../lib/pwa'
import { type ThemePref, useThemePref } from '../lib/theme'
import type { Nearby } from '../pages/useNearby'
import { HistorySetting } from './History'
import { OwnRelaySection } from './OwnRelay'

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
  ['system', msg('Automatic')],
  ['light', msg('Light')],
  ['dark', msg('Dark')],
]

/** The "This device" tab: name, appearance, pairing, rooms, install, and Advanced (the person's own relay). */
export function DevicePanel({ nearby }: { nearby: Nearby }) {
  const [name, setName] = useState(nearby.myName)
  const [pairInput, setPairInput] = useState('')
  const [roomInput, setRoomInput] = useState('')
  const countdown = useCountdown(nearby.pairCode?.expiresAt ?? null)
  const { state: installState, install } = useInstall()
  const [theme, setTheme] = useThemePref()
  const lang = useLang()
  const auto = detectLang()

  useEffect(() => setName(nearby.myName), [nearby.myName])

  return (
    <div className="settings" id="device">
      <section className="panel-section">
        <h2 className="panel-section__title">{t('Name')}</h2>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault()
            nearby.rename(name)
          }}
        >
          <label className="stack stack--tight grow">
            <span className="label">{t('Other devices see this device as')}</span>
            <input className="field" dir="auto" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
          </label>
          <button className="button button--quiet" type="submit" disabled={!name.trim() || name.trim() === nearby.myName}>
            {t('Save')}
          </button>
        </form>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title" id="appearance-title">
          {t('Appearance')}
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
              <span>{t(label)}</span>
            </label>
          ))}
        </div>
        <p className="muted">{t('Automatic follows your device: light during the day, dark at night if it’s set that way.')}</p>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">
          <label htmlFor="language">{t('Language')}</label>
        </h2>
        <select
          id="language"
          className="field"
          value={chosenLang() ?? 'auto'}
          onChange={(e) => void chooseLang(e.target.value === 'auto' ? null : (e.target.value as Lang))}
        >
          <option value="auto">{t('Automatic ({language})', { language: LANGUAGES[auto].name })}</option>
          {(Object.keys(LANGUAGES) as Lang[]).map((code) => (
            <option key={code} value={code} lang={code} dir={LANGUAGES[code].dir}>
              {LANGUAGES[code].name}
            </option>
          ))}
        </select>
        <p className="muted" key={lang}>
          {t('Automatic uses your device’s language when the app has it, English otherwise.')}
        </p>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">{t('Pair a device')}</h2>
        <p className="muted">{t('Paired devices see each other on any network, not just this one.')}</p>
        {nearby.pairCheck ? (
          <div className="stack">
            {nearby.pairCheck.code ? (
              <div className="code-line" aria-live="polite">
                <p className="code-line__label">
                  {nearby.pairCheck.confirmed
                    ? t('Tap Pair on {name} too.', { name: isolate(nearby.pairCheck.name) })
                    : t('Does {name}’s screen show the same code?', { name: isolate(nearby.pairCheck.name) })}
                </p>
                <p className="code" aria-label={t('Code {code}', { code: nearby.pairCheck.code })}>
                  {nearby.pairCheck.code}
                </p>
                <p className="code-line__label">{t('If the codes differ, cancel.')}</p>
              </div>
            ) : (
              <p className="notice">{t('Connecting…')}</p>
            )}
            <div className="inline-form">
              {nearby.pairCheck.code && !nearby.pairCheck.confirmed && (
                <button className="button" onClick={nearby.confirmPairing}>
                  {t('Pair')}
                </button>
              )}
              <button className="button button--quiet" onClick={nearby.cancelPairing}>
                {t('Cancel')}
              </button>
            </div>
          </div>
        ) : nearby.pairCode ? (
          <div className="stack">
            <p className="big-code" aria-label={t('Pairing code {code}', { code: nearby.pairCode.code })}>
              {nearby.pairCode.code.slice(0, 3)} {nearby.pairCode.code.slice(3)}
            </p>
            <p className="notice">{t('Enter this code on your other device. It expires in {time}.', { time: countdown })}</p>
            <button className="button button--quiet" onClick={nearby.cancelPairing}>
              {t('Cancel')}
            </button>
          </div>
        ) : (
          <div className="stack">
            <button className="button button--quiet" onClick={nearby.startPairing}>
              {t('Show a pairing code')}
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
                {t('Or enter the code from your other device')}
              </label>
              <div className="inline-form">
                <input
                  id="pair-code"
                  className="field field--code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  value={pairInput}
                  // A Persian or Arabic keyboard types ۱۲۳ or ١٢٣: take those too.
                  onChange={(e) => setPairInput(asciiDigits(e.target.value).replace(/[^\d ]/g, ''))}
                />
                <button className="button" type="submit" disabled={pairInput.replace(/\D/g, '').length !== 6}>
                  {t('Pair')}
                </button>
              </div>
            </form>
          </div>
        )}
        {nearby.pairedWith && <p className="notice notice--live">{t('Paired with {name}.', { name: isolate(nearby.pairedWith) })}</p>}
        {nearby.pairError && <p className="notice notice--alert">{t(nearby.pairError)}</p>}
        {nearby.pairings.length > 0 && (
          <ul className="pairings">
            {nearby.pairings.map((p) => (
              <li key={p.key}>
                <span className="pairings__name">
                  <span dir="auto">{p.name}</span>
                  {/* Paired before pairing was end to end: the server made up its key. */}
                  {!p.secret && <span className="muted">{t('Pair again to receive from it without asking.')}</span>}
                </span>
                <button className="link-button" onClick={() => nearby.unpair(p.key)}>
                  {t('Unpair')}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">{t('Receiving')}</h2>
        <SoundSetting />
        <label className="switch">
          <input
            className="switch__input"
            type="checkbox"
            role="switch"
            checked={nearby.acceptPaired}
            onChange={(e) => nearby.setAcceptPaired(e.target.checked)}
          />
          <span className="switch__track" aria-hidden="true" />
          <span className="switch__label">{t('Accept from paired devices without asking')}</span>
        </label>
        <p className="muted">{t('Files from devices you paired with arrive without asking. Everyone else still asks first.')}</p>
      </section>

      <section className="panel-section">
        <h2 className="panel-section__title">{t('Temporary room')}</h2>
        {nearby.room ? (
          <div className="stack">
            <p className="big-code" aria-label={t('Room {room}', { room: nearby.room })}>
              {nearby.room}
            </p>
            <p className="notice">{t('Anyone who enters this code sees this device until you leave the room or close the app.')}</p>
            <button className="button button--quiet" onClick={nearby.leaveRoom}>
              {t('Leave room')}
            </button>
          </div>
        ) : (
          <div className="stack">
            <p className="muted">{t('Everyone in a room sees each other, wherever they are.')}</p>
            <button className="button button--quiet" onClick={nearby.createRoom}>
              {t('Create a room')}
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
                {t('Or join one with its code')}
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
                  {t('Join')}
                </button>
              </div>
            </form>
          </div>
        )}
        {nearby.roomError && <p className="notice notice--alert">{t(nearby.roomError)}</p>}
      </section>

      <PushSection />
      <StatsSection />

      <section className="panel-section">
        <h2 className="panel-section__title">{t('Install the app')}</h2>
        {installState === 'installed' && <p className="muted">{t('You’re using the installed app.')}</p>}
        {installState === 'available' && (
          <div className="stack">
            <p className="muted">
              {t('Add yourfile.here to your home screen or desktop. It opens in its own window and shows up in your share menu.')}
            </p>
            <button className="button" onClick={() => void install()}>
              {t('Install yourfile.here')}
            </button>
          </div>
        )}
        {installState === 'ios' && (
          <div className="stack">
            <p className="muted">{t('Add yourfile.here to your Home Screen. It opens full screen, like an app.')}</p>
            <button className="button" onClick={() => void install()}>
              {t('Install yourfile.here')}
            </button>
          </div>
        )}
        {installState === 'unsupported' && (
          <p className="muted">{t('This browser can’t install apps. Chrome, Edge and Safari can.')}</p>
        )}
      </section>

      <HistorySetting />

      <OwnRelaySection />
    </div>
  )
}

/** The site's announcements as notifications, where its service sends them and the browser can show them. */
function PushSection() {
  const { on: offered } = useNews()
  const { state: install } = useInstall()
  const [sent, setSent] = useState<boolean | null>(null)
  const [state, setState] = useState<PushState | 'failed' | 'busy'>('off')
  useEffect(() => {
    if (!offered) return
    let live = true
    void webPushKey().then((key) => live && setSent(key !== null))
    if (pushSupported()) void pushState().then((now) => live && setState(now))
    return () => {
      live = false
    }
  }, [offered])
  if (!offered || !sent) return null
  // On iPhone and iPad, only the app on the Home Screen can have them.
  if (!pushSupported()) {
    if (install !== 'ios') return null
    return (
      <section className="panel-section">
        <h2 className="panel-section__title">{t('Announcements')}</h2>
        <p className="muted">{t('To get them as notifications on iPhone and iPad, add the app to your Home Screen and turn them on there.')}</p>
      </section>
    )
  }
  return (
    <section className="panel-section">
      <h2 className="panel-section__title">{t('Announcements')}</h2>
      <label className="switch">
        <input
          className="switch__input"
          type="checkbox"
          role="switch"
          checked={state === 'on'}
          disabled={state === 'busy'}
          onChange={(e) => {
            const wanted = e.target.checked
            setState('busy')
            void (wanted ? turnPushOn() : turnPushOff().then(() => 'off' as const)).then(setState)
          }}
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__label">{t('Show them as notifications')}</span>
      </label>
      <p className="muted">
        {state === 'denied'
          ? t('Notifications are blocked for this site. Allow them in your browser’s settings, then turn this on.')
          : state === 'failed'
            ? t('Notifications couldn’t be turned on. Try again later.')
            : t('New ones show as notifications, even with this page closed. Your browser’s own push service delivers them.')}
      </p>
    </section>
  )
}

/** The site's visit statistics (lib/notify.ts): on unless turned off here, or by the browser. */
function StatsSection() {
  const { on: offered } = useNews()
  const [on, setOn] = useState(loadStats)
  if (!offered) return null
  const refused = doNotTrack()
  return (
    <section className="panel-section">
      <h2 className="panel-section__title">{t('Statistics')}</h2>
      <label className="switch">
        <input
          className="switch__input"
          type="checkbox"
          role="switch"
          checked={on && !refused}
          disabled={refused}
          onChange={(e) => {
            saveStats(e.target.checked)
            setOn(e.target.checked)
          }}
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__label">{t('Count my visits')}</span>
      </label>
      <p className="muted">
        {refused
          ? t('Your browser asks sites not to track it, so nothing is counted.')
          : t('Which parts of the app are opened and where visitors come from, without saying who you are. What you send is never part of it.')}
      </p>
    </section>
  )
}

/** Whether a sound (and a vibration, where the device has one) says something is offered or done. */
function SoundSetting() {
  const [on, setOn] = useState(loadSounds)
  return (
    <>
      <label className="switch">
        <input
          className="switch__input"
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => {
            saveSounds(e.target.checked)
            setOn(e.target.checked)
            // Turned on: how it sounds.
            if (e.target.checked) chime('done')
          }}
        />
        <span className="switch__track" aria-hidden="true" />
        <span className="switch__label">{canVibrate() ? t('Sound and vibration') : t('Sound')}</span>
      </label>
      <p className="muted">{t('When something is offered to this device, and when a transfer is done.')}</p>
    </>
  )
}

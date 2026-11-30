import { useEffect, useRef, useState } from 'react'
import { t, tx } from '../lib/i18n'
import {
  type OwnRelay,
  RELAY_USES,
  type RelayCheck,
  type RelayUse,
  checkRelay,
  parseRelayUrls,
  relayFromLink,
  saveOwnRelay,
  setupLink,
  useOwnRelay,
} from '../lib/relay'
import { QrCode } from './QrCode'

type Problem = 'bad-address' | 'missing'

/** A relay of one's own in a click, with a setup link for this app. */
const YOURTURN = 'https://github.com/iprodev/YourTURN'

const USES: Record<RelayUse, { label: () => string; hint: () => string }> = {
  alongside: {
    label: () => t('Alongside ours'),
    hint: () => t('When the devices can’t connect directly, this device can use yours or ours.'),
  },
  instead: {
    label: () => t('Instead of ours'),
    hint: () => t('When the devices can’t connect directly, this device uses yours, never ours.'),
  },
  always: {
    label: () => t('Always'),
    hint: () =>
      t(
        'Everything this device sends and receives goes through yours, even when it could connect directly. The other device doesn’t see this one’s address.',
      ),
  },
}

const CHECKED: Record<RelayCheck | Problem, { ok: boolean; text: () => string }> = {
  works: { ok: true, text: () => t('It works.') },
  refused: { ok: false, text: () => t('The relay turned down this username or password.') },
  unreachable: { ok: false, text: () => t('Couldn’t reach the relay. Check the address, and that this device can reach it.') },
  'bad-address': { ok: false, text: () => t('Enter the relay’s address, starting with turn: or turns:.') },
  missing: { ok: false, text: () => t('Enter its username and password too.') },
}

/**
 * This device → Advanced: the person's own relay (lib/relay.ts). Technical
 * by nature (an address, a username and a password), so it stays folded
 * away here; it opens by itself when there's one, or when a setup link
 * (#device/relay=…) brings one to say yes to.
 */
export function OwnRelaySection() {
  const saved = useOwnRelay()
  const [offered, setOffered] = useState<OwnRelay | null>(() => relayFromLink(location.hash))
  const [opened] = useState(() => offered !== null || saved !== null)
  const details = useRef<HTMLDetailsElement>(null)
  const [address, setAddress] = useState(saved?.urls.join('\n') ?? '')
  const [username, setUsername] = useState(saved?.username ?? '')
  const [password, setPassword] = useState(saved?.credential ?? '')
  const [use, setUse] = useState<RelayUse>(saved?.use ?? 'alongside')
  const [check, setCheck] = useState<RelayCheck | Problem | 'checking' | null>(null)
  const [justSaved, setJustSaved] = useState(false)
  const [qr, setQr] = useState(false)
  const [copied, setCopied] = useState(false)

  // A setup link opened while the app already is.
  useEffect(() => {
    const onHash = () => {
      const relay = relayFromLink(location.hash)
      if (relay) setOffered(relay)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  useEffect(() => {
    if (offered && details.current) details.current.open = true
  }, [offered])

  const fill = (relay: OwnRelay | null) => {
    setAddress(relay?.urls.join('\n') ?? '')
    setUsername(relay?.username ?? '')
    setPassword(relay?.credential ?? '')
    setUse(relay?.use ?? 'alongside')
    setCheck(null)
    setQr(false)
  }
  const edited = () => {
    setCheck(null)
    setJustSaved(false)
  }
  const draft = (): OwnRelay | Problem => {
    const urls = parseRelayUrls(address)
    if (!urls) return 'bad-address'
    if (!username || !password) return 'missing'
    return { urls, username, credential: password, use }
  }
  // The setup link's address is done with: back to plain #device.
  const leaveLink = () => {
    if (location.hash.includes('relay=')) history.replaceState(null, '', '/#device')
  }

  return (
    <details className="panel-section advanced" ref={details} open={opened}>
      <summary className="advanced__summary">{t('Advanced')}</summary>
      <div className="stack advanced__body">
        <h3 className="advanced__title">{t('Your own relay')}</h3>
        <p className="muted">
          {t(
            'Connections can go through a relay of your own (a TURN server), on your network or wherever you like. Files stay encrypted on the way.',
          )}
        </p>
        {!saved && !offered && (
          <p className="muted">
            {tx('Don’t have one? {yourturn} sets one up on your computer or phone in a click.', {
              yourturn: (
                <a href={YOURTURN} target="_blank" rel="noopener noreferrer" dir="ltr">
                  YourTURN
                </a>
              ),
            })}
          </p>
        )}

        {offered && (
          <div className="notice stack advanced__offer">
            <p>{t('Use this relay on this device?')}</p>
            <p className="advanced__address" dir="ltr">
              {offered.urls.join(' ')}
            </p>
            <p className="muted">{USES[offered.use].hint()}</p>
            <div className="inline-form">
              <button
                className="button"
                onClick={async () => {
                  saveOwnRelay(offered)
                  fill(offered)
                  setOffered(null)
                  setJustSaved(true)
                  leaveLink()
                  // Whether this device reaches it (a firewall on the relay's
                  // computer, say) is worth knowing now, not mid-transfer.
                  setCheck('checking')
                  setCheck(await checkRelay(offered))
                }}
              >
                {t('Use it')}
              </button>
              <button
                className="button button--quiet"
                onClick={() => {
                  setOffered(null)
                  leaveLink()
                }}
              >
                {t('Cancel')}
              </button>
            </div>
          </div>
        )}

        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault()
            const relay = draft()
            if (typeof relay === 'string') {
              setCheck(relay)
              return
            }
            saveOwnRelay(relay)
            setCheck(null)
            setJustSaved(true)
          }}
        >
          <label className="stack stack--tight">
            <span className="label">{t('Address')}</span>
            <input
              id="relay-address"
              className="field"
              dir="ltr"
              placeholder="turn:192.168.1.10:3478"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={address}
              onChange={(e) => {
                setAddress(e.target.value)
                edited()
              }}
            />
          </label>
          <label className="stack stack--tight">
            <span className="label">{t('Username')}</span>
            <input
              id="relay-username"
              className="field"
              dir="ltr"
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => {
                setUsername(e.target.value)
                edited()
              }}
            />
          </label>
          <label className="stack stack--tight">
            <span className="label">{t('Password')}</span>
            <input
              id="relay-password"
              className="field"
              dir="ltr"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value)
                edited()
              }}
            />
          </label>
          <div className="segmented" role="radiogroup" aria-label={t('Your own relay')}>
            {RELAY_USES.map((value) => (
              <label key={value} className="segmented__option">
                <input
                  className="visually-hidden"
                  type="radio"
                  name="relay-use"
                  value={value}
                  checked={use === value}
                  onChange={() => {
                    setUse(value)
                    edited()
                  }}
                />
                <span>{USES[value].label()}</span>
              </label>
            ))}
          </div>
          <p className="muted advanced__use">{USES[use].hint()}</p>
          <div className="inline-form advanced__actions">
            <button
              type="button"
              className="button button--quiet"
              disabled={check === 'checking'}
              onClick={async () => {
                const relay = draft()
                if (typeof relay === 'string') {
                  setCheck(relay)
                  return
                }
                setCheck('checking')
                setCheck(await checkRelay(relay))
              }}
            >
              {check === 'checking' ? t('Testing…') : t('Test')}
            </button>
            <button type="submit" className="button">
              {t('Save')}
            </button>
            {saved && (
              <button
                type="button"
                className="link-button"
                onClick={() => {
                  saveOwnRelay(null)
                  fill(null)
                  setJustSaved(false)
                }}
              >
                {t('Remove')}
              </button>
            )}
          </div>
        </form>

        {check && check !== 'checking' && (
          <p className={`notice ${CHECKED[check].ok ? 'notice--live' : 'notice--alert'} advanced__check`} role="status">
            {CHECKED[check].text()}
          </p>
        )}
        {justSaved && saved && (
          <p className="notice notice--live" role="status">
            {t('Saved. This device uses it from now on.')}
          </p>
        )}

        {saved && (
          <div className="stack stack--tight">
            <p className="muted">{t('To add the same relay on another device, open this link there. It includes the password.')}</p>
            <div className="inline-form">
              <button
                className="button button--quiet"
                onClick={async () => {
                  await navigator.clipboard?.writeText(setupLink(saved)).catch(() => {})
                  setCopied(true)
                  setTimeout(() => setCopied(false), 2000)
                }}
              >
                {copied ? t('Copied') : t('Copy setup link')}
              </button>
              <button className="button button--quiet" aria-expanded={qr} onClick={() => setQr(!qr)}>
                {t('QR code')}
              </button>
            </div>
            {qr && <QrCode text={setupLink(saved)} label={t('Setup link for your own relay')} />}
          </div>
        )}
      </div>
    </details>
  )
}

import { t, tx } from '../../src/lib/i18n'
import { Phone, Section, Ui } from '../parts'
import { helpPath, site } from '../site'
import type { HelpPage } from './types'

export const troubleshooting: HelpPage = {
  id: 'troubleshooting',
  group: 'more',
  icon: 'lifebuoy',
  tile: 'peach',
  title: () => t('When something doesn’t work'),
  summary: () => t('A device missing from the list, a transfer that’s slow or stopped, a link that’s gone: what to do.'),
  body: () => (
    <>
      <Section title={t('A device isn’t in the list')}>
        <ul className="help-list">
          <li>{t('Open yourfile.here on it: a device shows up only while yourfile.here is open on it, in the app or in a browser.')}</li>
          <li>
            {t('On the same Wi-Fi? In a browser, devices show up together when they reach the internet the same way. Mobile data, a VPN or iCloud Private Relay on one of them keeps them apart.')}
          </li>
          <li>
            {tx('On different networks? {pair}.', {
              pair: <a href={helpPath(site.lang, 'pair')}>{t('Pair them, or meet in a room')}</a>,
            })}
          </li>
          <li>
            {tx('No internet? {offline}.', {
              offline: <a href={helpPath(site.lang, 'offline')}>{t('Connect them offline')}</a>,
            })}
          </li>
          <li>
            {tx('Still nothing? {link}: it works anywhere.', {
              link: <a href={helpPath(site.lang, 'send-by-link')}>{t('Send a link')}</a>,
            })}
          </li>
        </ul>
        <Phone shot="nearby-help" alt={t('“Don’t see a device?” on a phone: what to check, with a way to each fix')} />
        <p>{tx('{help}, under the list in {nearby}, goes through the same.', { help: <Ui>{t('Don’t see a device?')}</Ui>, nearby: <Ui>{t('Nearby')}</Ui> })}</p>
      </Section>
      <Section title={t('It says it isn’t going directly')}>
        <p>
          {t('The two devices are on your network but found no way across it, so what you send goes over the internet or through the relay: slower, and on a phone’s hotspot it uses mobile data.')}
        </p>
        <p>
          {tx('{retry} (on iPhone and iPad) or {allow} (in Chrome) turns the camera on for a moment, so your browser can show the other device its address on your network. Nothing is recorded.', {
            retry: <Ui>{t('Try a direct connection')}</Ui>,
            allow: <Ui>{t('Allow the camera')}</Ui>,
          })}
        </p>
      </Section>
      <Section title={t('It stopped in the middle')}>
        <p>
          {tx('When the connection drops, both screens say {reconnecting}, and for up to two minutes it carries on where it stopped once it’s back. Keep yourfile.here open on both devices.', {
            reconnecting: <Ui>{t('Reconnecting…')}</Ui>,
          })}
        </p>
        <p>{t('A phone that locks puts the page to sleep, and the transfer with it. yourfile.here keeps the screen on while it sends, where the phone allows it.')}</p>
      </Section>
      <Section title={t('A very big file in Safari or Firefox')}>
        <p>{t('Chrome and Edge save what arrives straight to disk. Other browsers keep it in memory until it’s saved, so a very big file may not fit: use Chrome, Edge or the app.')}</p>
      </Section>
      <Section title={t('The link says it’s gone')}>
        <p>
          {tx('{gone} The sender closed their page, or stopped sharing. Ask them for a new link.', {
            gone: <Ui>{t('This link is gone.')}</Ui>,
          })}
        </p>
      </Section>
      <Section title={t('The codes don’t match')}>
        <p>
          {tx('Tap {decline}: someone else may be trying to send to you. Then try again.', {
            decline: <Ui>{t('Decline')}</Ui>,
          })}
        </p>
      </Section>
    </>
  ),
}

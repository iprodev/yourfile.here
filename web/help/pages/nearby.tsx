import { t, tx } from '../../src/lib/i18n'
import { Notes, Step, Steps, Ui } from '../parts'
import { helpPath, site } from '../site'
import type { HelpPage } from './types'

export const nearby: HelpPage = {
  id: 'nearby',
  group: 'send',
  icon: 'nearby',
  tile: 'mint',
  title: () => t('Send to a device around you'),
  summary: () => t('Devices on the same Wi-Fi find each other by themselves. Tap one to send it files or a message.'),
  body: () => (
    <>
      <Steps>
        <Step
          title={t('Open Nearby on both devices')}
          shot="nearby-list"
          alt={t('Nearby on a phone: the devices around it, on a radar and in a list')}
        >
          <p>
            {tx('Open yourfile.here on each device and go to {nearby}. The other devices on your network show up under {around}, each with its name.', {
              nearby: <Ui>{t('Nearby')}</Ui>,
              around: <Ui>{t('Around you')}</Ui>,
            })}
          </p>
          <p>{tx('Each device makes up a name for itself. To change yours, go to {device}.', { device: <Ui>{t('This device')}</Ui> })}</p>
        </Step>
        <Step
          title={t('Tap the device')}
          shot="nearby-asking"
          alt={t('Waiting for the other device to accept, with the code both screens show')}
        >
          <p>
            {tx('Tap the device you’re sending to and choose the files; on a computer, you can also drop them on it. {message} sends a few words instead.', {
              message: <Ui>{t('Message')}</Ui>,
            })}
          </p>
          <p>
            {tx('Changed your mind? Until it has arrived, {cancel} beside the device stops it.', {
              cancel: <Ui>{t('Cancel')}</Ui>,
            })}
          </p>
        </Step>
        <Step
          title={t('Check the code, then accept')}
          shot="nearby-request"
          alt={t('The other phone asks whether to accept two files, and shows a six-digit code')}
        >
          <p>
            {tx('The other device asks first, and both screens show the same six-digit code. If it’s the same, tap {accept}. If it isn’t, tap {decline}: someone else may be trying to send.', {
              accept: <Ui>{t('Accept')}</Ui>,
              decline: <Ui>{t('Decline')}</Ui>,
            })}
          </p>
          <p>{t('On a computer, Enter accepts and Escape declines.')}</p>
        </Step>
        <Step title={t('The files arrive')} shot="nearby-received" alt={t('The files have arrived, with buttons to download them and to share them')}>
          <p>
            {tx('In moments they’re there, straight from one device to the other. {download} keeps them on the device, and {share} hands them to another app.', {
              download: <Ui>{t('Download all')}</Ui>,
              share: <Ui>{t('Share all')}</Ui>,
            })}
          </p>
        </Step>
      </Steps>
      <Notes title={t('Good to know')}>
        <li>
          {tx('Not on the same network? {pair} once, and the two find each other wherever they are. Or {room}: everyone in it sees each other, for as long as they stay.', {
            pair: <a href={helpPath(site.lang, 'pair')}>{t('Pair a device')}</a>,
            room: <Ui>{t('Join a room')}</Ui>,
          })}
        </li>
        <li>
          {tx('Files from a device you paired with arrive without asking. To be asked anyway, turn off {setting} in {device}.', {
            setting: <Ui>{t('Accept from paired devices without asking')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </li>
        <li>
          {tx('A sound, and on an Android phone a short vibration, says when something is offered and when it has arrived. To keep quiet, turn off {setting} in {device}.', {
            setting: <Ui>{t('Sound and vibration')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </li>
        <li>
          {tx('No internet? {offline} connects two devices on the same Wi-Fi or hotspot without it.', {
            offline: <a href={helpPath(site.lang, 'offline')}>{t('Connect offline')}</a>,
          })}
        </li>
        <li>
          {tx('A device missing from the list? {help}, under it, goes through what to check.', {
            help: <a href={helpPath(site.lang, 'troubleshooting')}>{t('Don’t see a device?')}</a>,
          })}
        </li>
        <li>
          {tx('Sending to someone far away? {link}: it works anywhere.', {
            link: <a href={helpPath(site.lang, 'send-by-link')}>{t('Send files by link')}</a>,
          })}
        </li>
      </Notes>
    </>
  ),
}

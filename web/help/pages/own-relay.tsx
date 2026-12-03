import { t, tx } from '../../src/lib/i18n'
import { Notes, Step, Steps, Ui } from '../parts'
import type { HelpPage } from './types'

const YOURTURN = 'https://github.com/iprodev/YourTURN'

export const ownRelay: HelpPage = {
  id: 'own-relay',
  group: 'more',
  icon: 'relay',
  tile: 'mint',
  title: () => t('Your own relay'),
  summary: () => t('When two devices can’t connect directly, what they send goes through a relay. It can be yours: on your network, or wherever you like.'),
  body: () => (
    <>
      <Steps>
        <Step title={t('Get a relay')}>
          <p>
            {tx('The quickest way is {yourturn}: a relay in a click, on Windows, macOS, Linux or an Android phone. Any TURN server works too.', {
              yourturn: (
                <a href={YOURTURN} dir="ltr">
                  YourTURN
                </a>
              ),
            })}
          </p>
        </Step>
        <Step title={t('Add it on this device')} shot="relay" alt={t('Your own relay, in This device: its address, username and password')}>
          <p>
            {tx('In {device}, open {advanced}. Tap {scan} and scan the relay’s setup code. Or type its {address}, starting with turn: or turns:, its {username} and {password}, then tap {test} and {save}.', {
              device: <Ui>{t('This device')}</Ui>,
              advanced: <Ui>{t('Advanced')}</Ui>,
              scan: <Ui>{t('Scan a setup code')}</Ui>,
              address: <Ui>{t('Address')}</Ui>,
              username: <Ui>{t('Username')}</Ui>,
              password: <Ui>{t('Password')}</Ui>,
              test: <Ui>{t('Test')}</Ui>,
              save: <Ui>{t('Save')}</Ui>,
            })}
          </p>
        </Step>
        <Step title={t('Choose how it’s used')}>
          <ul className="help-list">
            <li>
              {tx('{alongside}: when the devices can’t connect directly, yours first, then ours.', {
                alongside: <Ui>{t('Alongside ours')}</Ui>,
              })}
            </li>
            <li>{tx('{instead}: the same, but only yours.', { instead: <Ui>{t('Instead of ours')}</Ui> })}</li>
            <li>
              {tx('{always}: everything goes through yours, even when the devices could connect directly. The other device never sees your address.', {
                always: <Ui>{t('Always')}</Ui>,
              })}
            </li>
          </ul>
        </Step>
        <Step title={t('Bring it to your other devices')}>
          <p>
            {tx('{copy} or {qr} carries it to your other devices. Each asks before it uses it.', {
              copy: <Ui>{t('Copy setup link')}</Ui>,
              qr: <Ui>{t('QR code')}</Ui>,
            })}
          </p>
        </Step>
      </Steps>
      <Notes title={t('Good to know')}>
        <li>{t('One of the two devices is enough: the other reaches the relay too.')}</li>
        <li>{t('What you send stays encrypted through any relay. Whoever runs it sees only who connects, and when.')}</li>
        <li>{t('It’s kept on the device it was added on, and its password never reaches our server.')}</li>
        <li>
          {tx('On an iPhone, the app on the Home Screen keeps its settings apart from Safari: scan the setup code from inside it, with {scan}.', {
            scan: <Ui>{t('Scan a setup code')}</Ui>,
          })}
        </li>
      </Notes>
    </>
  ),
}

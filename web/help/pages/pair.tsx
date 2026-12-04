import { t, tx } from '../../src/lib/i18n'
import { Notes, Section, Step, Steps, Ui } from '../parts'
import type { HelpPage } from './types'

export const pair: HelpPage = {
  id: 'pair',
  group: 'send',
  icon: 'pair',
  tile: 'peach',
  title: () => t('Devices on other networks'),
  summary: () => t('Pair your own devices once, and they find each other on any network. Or meet in a room for a while.'),
  body: () => (
    <>
      <Section title={t('Pair two devices')}>
        <Steps>
          <Step title={t('Show a code on one')} shot="pair-code" alt={t('This device on a phone, showing a six-digit pairing code')}>
            <p>
              {tx('On one device, go to {device} and tap {show}. A six-digit code shows up, for five minutes.', {
                device: <Ui>{t('This device')}</Ui>,
                show: <Ui>{t('Show a pairing code')}</Ui>,
              })}
            </p>
          </Step>
          <Step title={t('Type it on the other')} shot="pair-check" alt={t('The other phone, showing a second code to compare')}>
            <p>
              {tx('On the other device, in {device} too, type the code and tap {pair}. Now both show a second six-digit code.', {
                device: <Ui>{t('This device')}</Ui>,
                pair: <Ui>{t('Pair')}</Ui>,
              })}
            </p>
          </Step>
          <Step title={t('Check that both show the same code')} shot="pair-done" alt={t('The other phone, now paired with the first')}>
            <p>
              {tx('If the second code is the same on both, tap {pair} on each. Both then say who they’re paired with. If the codes differ, tap {cancel}.', {
                pair: <Ui>{t('Pair')}</Ui>,
                cancel: <Ui>{t('Cancel')}</Ui>,
              })}
            </p>
            <p>
              {tx('From then on the two see each other on any network: at home, at work, on mobile data. In {nearby}, each shows the other as {paired}.', {
                nearby: <Ui>{t('Nearby')}</Ui>,
                paired: <Ui>{t('Paired')}</Ui>,
              })}
            </p>
          </Step>
        </Steps>
      </Section>
      <Section title={t('Or meet in a room')}>
        <Steps>
          <Step title={t('Create a room')} shot="room" alt={t('A room on a phone, with its five-letter code')}>
            <p>
              {tx('In {device}, under {room}, tap {create}. The room gets a five-letter code: tell it to the others.', {
                device: <Ui>{t('This device')}</Ui>,
                room: <Ui>{t('Temporary room')}</Ui>,
                create: <Ui>{t('Create a room')}</Ui>,
              })}
            </p>
          </Step>
          <Step title={t('The others join it')}>
            <p>
              {tx('Each of them types the code under {room} and taps {join}. Everyone in the room sees each other, wherever they are, until they tap {leave} or close yourfile.here.', {
                room: <Ui>{t('Temporary room')}</Ui>,
                join: <Ui>{t('Join')}</Ui>,
                leave: <Ui>{t('Leave room')}</Ui>,
              })}
            </p>
          </Step>
        </Steps>
      </Section>
      <Notes title={t('Good to know')}>
        <li>{t('Pair your own devices, and people you send to often. A room is for a group, for as long as you need it.')}</li>
        <li>
          {t('The second code is made from what the two devices sent each other, so it’s the same on both only if nothing came between them. What pairs them stays on the two devices: the server never learns it.')}
        </li>
        <li>
          {tx('What a paired device sends arrives without asking. To be asked anyway, turn off {setting} in {device}.', {
            setting: <Ui>{t('Accept from paired devices without asking')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </li>
        <li>
          {tx('To end a pairing, tap {unpair} beside the device’s name in {device}.', {
            unpair: <Ui>{t('Unpair')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </li>
        <li>{t('A pairing is kept on the device, in the browser or the app that made it. Clearing the site’s data in the browser forgets it.')}</li>
        <li>{t('A device paired with an older version of yourfile.here asks before its files arrive. Pair the two again to change that.')}</li>
      </Notes>
    </>
  ),
}

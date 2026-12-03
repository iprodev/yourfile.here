import { t, tx } from '../../src/lib/i18n'
import { Notes, Step, Steps, Ui } from '../parts'
import type { HelpPage } from './types'

export const offline: HelpPage = {
  id: 'offline',
  group: 'send',
  icon: 'qr',
  tile: 'grey',
  title: () => t('Connect without internet'),
  summary: () => t('On a Wi-Fi with no internet, or a phone’s hotspot, two devices can still connect: each scans the other’s code.'),
  body: () => (
    <>
      <Steps>
        <Step title={t('Show a code on one')} shot="offline-code" alt={t('Connect offline on a phone, showing its QR code')}>
          <p>
            {tx('On one device, in {nearby}, tap {connect}, then {show}. It shows a QR code.', {
              nearby: <Ui>{t('Nearby')}</Ui>,
              connect: <Ui>{t('Connect offline')}</Ui>,
              show: <Ui>{t('Show my code')}</Ui>,
            })}
          </p>
        </Step>
        <Step title={t('Scan it with the other')}>
          <p>
            {tx('On the other device, tap {connect} too, then {scan}, and point the camera at the code. It shows a code of its own in reply.', {
              connect: <Ui>{t('Connect offline')}</Ui>,
              scan: <Ui>{t('Scan a code')}</Ui>,
            })}
          </p>
        </Step>
        <Step
          title={t('Scan the reply')}
          shot="offline-connected"
          alt={t('Nearby on the first phone: the other device, connected offline')}
        >
          <p>
            {tx('Back on the first device, tap {scan} and scan the code the other one shows now. The two are connected, and each lists the other as {offline}.', {
              scan: <Ui>{t('Scan their code')}</Ui>,
              offline: <Ui>{t('Connected offline')}</Ui>,
            })}
          </p>
          <p>{t('Send files and messages as usual. They go straight across your Wi-Fi or hotspot.')}</p>
        </Step>
      </Steps>
      <Notes title={t('Good to know')}>
        <li>{t('Open yourfile.here once before, with internet, so the device has it when there’s none.')}</li>
        <li>
          {tx('No camera that can see the code? {photo} reads it from a picture of it, and {paste} takes it as text.', {
            photo: <Ui>{t('Choose a photo')}</Ui>,
            paste: <Ui>{t('Can’t scan? Paste the code')}</Ui>,
          })}
        </li>
        <li>{t('The two stay connected while yourfile.here is open on both.')}</li>
        <li>
          {tx('No Wi-Fi at all? The app for Android and for Windows can make one: under {connect}, tap {hotspot}, and the other device joins it with its camera. Then connect the two as above.', {
            connect: <Ui>{t('Connect offline')}</Ui>,
            hotspot: <Ui>{t('Make a hotspot')}</Ui>,
          })}
        </li>
      </Notes>
    </>
  ),
}

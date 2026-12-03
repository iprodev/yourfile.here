import { t, tx } from '../../src/lib/i18n'
import { Notes, Step, Steps, Ui } from '../parts'
import type { HelpPage } from './types'

export const history: HelpPage = {
  id: 'history',
  group: 'more',
  icon: 'history',
  tile: 'grey',
  title: () => t('History'),
  summary: () => t('What this device sent and received, kept on the device and nowhere else.'),
  body: () => (
    <>
      <Steps>
        <Step title={t('Open it')} shot="history" alt={t('History on a phone: what was sent and received today and yesterday')}>
          <p>
            {tx('The clock button at the top opens {history}: the newest first, under the day it happened, with the files’ names and size, the other device’s name (or that it went by link), and the time.', {
              history: <Ui>{t('History')}</Ui>,
            })}
          </p>
        </Step>
        <Step title={t('Clear it, or keep none')}>
          <p>
            {tx('{clear} empties it. To keep none at all, turn off {keep} in {device}: that empties it too.', {
              clear: <Ui>{t('Clear history')}</Ui>,
              keep: <Ui>{t('Keep a history')}</Ui>,
              device: <Ui>{t('This device')}</Ui>,
            })}
          </p>
        </Step>
      </Steps>
      <Notes title={t('Good to know')}>
        <li>{t('Only what arrived in full is in it.')}</li>
        <li>{t('A message is listed as a text, without what it said. Files are listed by name, never kept.')}</li>
        <li>{t('It’s kept in this browser, or the app, on this device. It isn’t sent to us or to anyone else.')}</li>
      </Notes>
    </>
  ),
}

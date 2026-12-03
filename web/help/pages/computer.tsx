import { t, tx } from '../../src/lib/i18n'
import { Notes, Section, Step, Steps, Ui } from '../parts'
import { helpPath, site } from '../site'
import type { HelpPage } from './types'

export const computer: HelpPage = {
  id: 'computer',
  group: 'devices',
  icon: 'laptop',
  tile: 'mint',
  title: () => t('The app on a computer'),
  summary: () => t('On Windows, macOS and Linux it keeps running with its window closed, ready to receive, and takes files from the computer’s own menus.'),
  body: () => (
    <>
      <Section title={t('Always ready to receive')}>
        <p>
          {t('Close the window and yourfile.here keeps running, so the devices around it still see it and can send to it. On Windows its icon is by the clock, on a Mac in the menu bar: click it to open the window again.')}
        </p>
        <p>
          {tx('To stop it, right-click the icon and choose {quit}. On Linux, open yourfile.here again to bring its window back.', {
            quit: <Ui>{t('Quit yourfile.here')}</Ui>,
          })}
        </p>
        <Steps plain>
          <Step title={t('In This device')}>
            <ul className="help-list">
              <li>
                {tx('{keep}: on unless you turn it off; on Linux, off until you turn it on.', {
                  keep: <Ui>{t('Keep running when the window is closed')}</Ui>,
                })}
              </li>
              <li>
                {tx('{start}: it starts in the background when you sign in to the computer.', {
                  start: <Ui>{t('Start with the computer')}</Ui>,
                })}
              </li>
              <li>{tx('{top}: its window stays above the others.', { top: <Ui>{t('Keep this window on top')}</Ui> })}</li>
            </ul>
          </Step>
        </Steps>
      </Section>
      <Section title={t('Send files from anywhere on the computer')}>
        <Steps plain>
          <Step title={t('Windows')}>
            <p>{t('Right-click the files in File Explorer, then Send to, then yourfile.here. On Windows 11, Send to is under Show more options.')}</p>
          </Step>
          <Step title={t('macOS')}>
            <p>{t('Drop the files on yourfile.here’s icon in the Dock. Or right-click them in Finder, then Services, then Send with yourfile.here.')}</p>
          </Step>
          <Step title={t('Linux')}>
            <p>{t('Right-click the files in your file manager and open them with yourfile.here.')}</p>
          </Step>
        </Steps>
        <p>
          {tx('Or drag them onto its window. Then choose: {link} for them, or {nearby}.', {
            link: <Ui>{t('Make a link')}</Ui>,
            nearby: <Ui>{t('Send to devices nearby')}</Ui>,
          })}
        </p>
      </Section>
      <Notes title={t('Good to know')}>
        <li>{t('Two computers with the app find each other on their network by themselves, even without internet, and send to each other faster than browsers can.')}</li>
        <li>{t('What arrives goes in the yourfile.here folder in your Downloads.')}</li>
        <li>
          {tx('A computer with no screen, such as a home server: {server}.', {
            server: <a href={helpPath(site.lang, 'home-server')}>{t('A computer that’s always ready to receive')}</a>,
          })}
        </li>
      </Notes>
    </>
  ),
}

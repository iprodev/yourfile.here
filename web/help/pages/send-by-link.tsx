import { t, tx } from '../../src/lib/i18n'
import { Notes, Step, Steps, Ui } from '../parts'
import { helpPath, site } from '../site'
import type { HelpPage } from './types'

export const sendByLink: HelpPage = {
  id: 'send-by-link',
  group: 'send',
  icon: 'upload',
  tile: 'lime',
  title: () => t('Send files by link'),
  summary: () => t('Make a link for your files. Whoever opens it can download them, on any device, in any browser.'),
  body: () => (
    <>
      <Steps>
        <Step title={t('Choose what to send')} shot="link-home" alt={t('The Home tab on a phone, with Choose files and Text')}>
          <p>
            {tx('On the {home} tab, tap {choose} and pick the files. {text} sends a few words instead: a message, a link, a code.', {
              home: <Ui>{t('Home')}</Ui>,
              choose: <Ui>{t('Choose files')}</Ui>,
              text: <Ui>{t('Text')}</Ui>,
            })}
          </p>
          <p>
            {tx('On a computer, {folder} sends a whole folder, and you can drop files anywhere on the page.', {
              folder: <Ui>{t('Folder')}</Ui>,
            })}
          </p>
        </Step>
        <Step
          title={t('Share the link')}
          shot="link-ready"
          alt={t('The link is live: its address, buttons to copy and share it, and its QR code')}
        >
          <p>
            {tx('Once it says {live}, the link works. {copy} copies it, to paste in a chat or an email, and {share} hands it to another app.', {
              live: <Ui>{t('Your link is live')}</Ui>,
              copy: <Ui>{t('Copy link')}</Ui>,
              share: <Ui>{t('Share')}</Ui>,
            })}
          </p>
          <p>{t('Next to the other person? They can scan the QR code with their phone’s camera.')}</p>
        </Step>
        <Step
          title={t('They open it')}
          shot="link-receive"
          alt={t('The link opened on another phone: the files, their sizes and the button that gets them')}
        >
          <p>
            {tx('The other person opens the link in their browser, with nothing to install and no account. They see what you’re sending and tap {get}.', {
              get: <Ui>{t('Get {n} files', { n: 2 })}</Ui>,
            })}
          </p>
        </Step>
        <Step
          title={t('Keep yourfile.here open until they have them')}
          shot="link-sent"
          alt={t('The sender’s phone: the person who opened the link has the files')}
        >
          <p>
            {tx('The files go straight from your device to theirs, while yourfile.here is open on yours. Under {recipients} you see who opened the link and how far along they are.', {
              recipients: <Ui>{t('Recipients')}</Ui>,
            })}
          </p>
          <p>{tx('When everyone has them, tap {stop}: the link stops working.', { stop: <Ui>{t('Stop sharing')}</Ui> })}</p>
        </Step>
      </Steps>
      <Notes title={t('Good to know')}>
        <li>
          {t('Nothing is kept on a server. The files are encrypted on the way, and the key that opens them is part of the link, after the #, which browsers don’t send to any server.')}
        </li>
        <li>{t('Any number of people can open the same link, at the same time.')}</li>
        <li>{t('If the connection drops, the transfer carries on where it stopped.')}</li>
        <li>
          {t('A phone that locks puts the page to sleep, and the link with it. yourfile.here keeps the screen on while it sends, where the phone allows it.')}
        </li>
        <li>
          {tx('Sending to a device next to you? {nearby} is quicker: no link needed.', {
            nearby: <a href={helpPath(site.lang, 'nearby')}>{t('Send to a device around you')}</a>,
          })}
        </li>
      </Notes>
    </>
  ),
}

import { t, tx } from '../../src/lib/i18n'
import { Question, Ui } from '../parts'
import type { HelpPage } from './types'

export const faq: HelpPage = {
  id: 'faq',
  group: 'more',
  icon: 'question',
  tile: 'grey',
  title: () => t('Questions'),
  summary: () => t('Short answers: what it costs, how big a file can be, whether the other person needs anything.'),
  body: () => (
    <div className="questions">
      <Question q={t('Does it cost anything?')}>
        <p>{t('No. yourfile.here is free.')}</p>
      </Question>
      <Question q={t('Do I need an account?')}>
        <p>{t('No, and neither does anyone you send to.')}</p>
      </Question>
      <Question q={t('Does the other person need to install anything?')}>
        <p>{t('No. A browser is enough, on any phone, tablet or computer.')}</p>
      </Question>
      <Question q={t('How big can a file be?')}>
        <p>
          {t('yourfile.here sets no limit. The browser that receives it can: Chrome and Edge save it straight to disk, others keep it in memory until it’s saved.')}
        </p>
      </Question>
      <Question q={t('How fast is it?')}>
        <p>{t('As fast as the way between the two devices. On the same Wi-Fi, it goes straight across it.')}</p>
      </Question>
      <Question q={t('Can several people download one link?')}>
        <p>{t('Yes, any number, each getting their own copy, while your page stays open.')}</p>
      </Question>
      <Question q={t('Does it work with someone in another country?')}>
        <p>{t('Yes. A link works anywhere, and paired devices find each other on any network.')}</p>
      </Question>
      <Question q={t('Can I send a folder?')}>
        <p>
          {tx('On a computer, {folder} sends a whole folder, and the folders in it arrive too.', {
            folder: <Ui>{t('Folder')}</Ui>,
          })}
        </p>
      </Question>
      <Question q={t('Which languages does it speak?')}>
        <p>
          {tx('English, Persian, Kurdish (Sorani and Kurmanji), Arabic, Turkish, French, Spanish, Portuguese, German and Swedish. It speaks your device’s language; to choose another, go to {language} in {device}.', {
            language: <Ui>{t('Language')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </p>
      </Question>
      <Question q={t('Can it be dark?')}>
        <p>
          {tx('It follows your device, light or dark. To choose, go to {appearance} in {device}.', {
            appearance: <Ui>{t('Appearance')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </p>
      </Question>
    </div>
  ),
}

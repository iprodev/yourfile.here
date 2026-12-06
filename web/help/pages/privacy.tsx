import { t, tx } from '../../src/lib/i18n'
import { Notes, Phone, Section, Ui } from '../parts'
import type { HelpPage } from './types'

export const privacy: HelpPage = {
  id: 'privacy',
  group: 'more',
  icon: 'lock',
  tile: 'lime',
  title: () => t('Privacy and safety'),
  summary: () => t('Your files go straight from one device to the other, encrypted. What the server sees, and what it can’t.'),
  body: () => (
    <>
      <Section title={t('Straight from device to device')}>
        <p>
          {t('Your files and messages go from your device to the other one, and nowhere else. They’re never kept on a server, and we never see them, their names or their sizes.')}
        </p>
        <p>
          {t('Our server only introduces the two devices, so they can find each other. When they can’t connect directly, what they send goes through our relay, which can’t read it. The relay keeps a short log of who connected through it, and when.')}
        </p>
      </Section>
      <Section title={t('Encrypted on the way')}>
        <p>
          {t('By link, the key that opens the files is part of the link, after the #. Browsers never send that part to a server, so only someone with the whole link can open them.')}
        </p>
        <p>{t('Nearby, both screens show the same six-digit code. If they match, the two devices are talking to each other and nobody is in between. If they don’t, decline.')}</p>
        <Phone shot="nearby-request" alt={t('The other phone asks whether to accept two files, and shows a six-digit code')} />
      </Section>
      <Section title={t('What our server sees')}>
        <p>
          {t('To introduce two devices it passes short messages between them: your IP address, the addresses a direct connection needs, and the name and type of your device, which the devices around you see. They’re kept in memory while you’re connected, and are gone when you leave. Nothing is written to disk.')}
        </p>
      </Section>
      <Section title={t('What stays on your device')}>
        <p>
          {t('Your device’s name, the devices you paired with, your settings and your history are kept on your device, and nowhere else. There are no accounts and no ads.')}
        </p>
      </Section>
      <Section title={t('Announcements and statistics')}>
        <p>
          {t('News about the service, such as a new version or work on the server, can show at the top of the app. To get it, the app asks our notification service with a made-up ID for your device, which says nothing about you.')}
        </p>
        <p>
          {tx('If you turn on {setting} in {device}, new ones come as notifications, even with the page closed. Your browser’s own push service delivers them: Google’s, Apple’s or Mozilla’s, for example.', {
            setting: <Ui>{t('Show them as notifications')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}{' '}
          {tx('In the Android app they come as notifications too, through Google’s Firebase Cloud Messaging, unless you turn off {setting} in {device}.', {
            setting: <Ui>{t('Show them as notifications')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </p>
        <p>
          {tx('The service also counts which parts of the app are opened, and which site visitors come from, without knowing who they are. Your files, your links and what you send are never part of it. To stop it, turn off {setting} in {device}. A browser that asks sites not to track it is never counted.', {
            setting: <Ui>{t('Count my visits')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </p>
      </Section>
      <Notes title={t('Good to know')}>
        <li>
          {tx('All the details, in English, are in {privacy}, under {about} in the app.', {
            privacy: <a href="/#about/privacy">{t('Privacy')}</a>,
            about: <Ui>{t('About')}</Ui>,
          })}
        </li>
        <li>{t('The camera turns on only to read a QR code, or for a moment so your browser can show your device’s address on your network. Nothing it sees is recorded or sent.')}</li>
      </Notes>
    </>
  ),
}

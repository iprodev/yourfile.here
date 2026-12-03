import { t, tx } from '../../src/lib/i18n'
import { Notes, Section, Step, Steps, Ui } from '../parts'
import { helpPath, site } from '../site'
import type { HelpPage } from './types'

/** Where each release's apps are. */
export const RELEASES = 'https://github.com/iprodev/yourfile.here/releases'

export const install: HelpPage = {
  id: 'install',
  group: 'devices',
  icon: 'download',
  tile: 'lime',
  title: () => t('Install yourfile.here'),
  summary: () => t('Add it to your phone or computer from the browser, or get the app for Android, Windows, macOS and Linux.'),
  body: () => (
    <>
      <Section title={t('Add it from the browser')}>
        <p>{t('It opens in its own window, like any other app, and other apps can share files to it.')}</p>
        <Steps plain>
          <Step title={t('iPhone and iPad')} shot="install-iphone" alt={t('The steps to add yourfile.here to the Home Screen, on an iPhone')}>
            <p>
              {tx('In Safari, tap {share}, then {add}. In Safari 26, {share} is under the ••• button. {install}, in {device}, shows you the steps.', {
                share: <Ui>{t('Share')}</Ui>,
                add: <Ui>{t('Add to Home Screen')}</Ui>,
                install: <Ui>{t('Install yourfile.here')}</Ui>,
                device: <Ui>{t('This device')}</Ui>,
              })}
            </p>
          </Step>
          <Step title={t('Android')}>
            <p>{t('In Chrome, open the ⋮ menu and tap Install app. It then shows up when you share from other apps, to send photos straight from your gallery.')}</p>
          </Step>
          <Step title={t('Computer')}>
            <p>
              {tx('In Chrome or Edge, click the install button at the right of the address bar, or {install} in {device}.', {
                install: <Ui>{t('Install yourfile.here')}</Ui>,
                device: <Ui>{t('This device')}</Ui>,
              })}
            </p>
          </Step>
        </Steps>
      </Section>
      <Section title={t('Or get the app')}>
        <p>
          {tx('The app does what the website does, and more: transfers go on while it’s in the background, two apps send to each other faster, and on a computer it’s always ready to receive. Download it from {releases}.', {
            releases: <a href={RELEASES}>{t('the releases on GitHub')}</a>,
          })}
        </p>
        <Steps plain>
          <Step title={t('Android')}>
            <p>{t('The file ending in android-universal.apk works on every Android phone and tablet. Android asks you to let your browser install apps: allow it for this one.')}</p>
          </Step>
          <Step title={t('Windows')}>
            <p>{t('The setup program: windows-x64-setup.exe for most computers, windows-arm64-setup.exe for one with an Arm processor.')}</p>
          </Step>
          <Step title={t('macOS')}>
            <p>{t('The disk image, macos.dmg: open it and drag yourfile.here to Applications.')}</p>
          </Step>
          <Step title={t('Linux')}>
            <p>{t('The .deb package for Debian and Ubuntu, or the AppImage for any other: x64 for most computers, arm64 for Arm, such as a Raspberry Pi.')}</p>
          </Step>
        </Steps>
      </Section>
      <Notes title={t('Good to know')}>
        <li>
          {t('The app isn’t signed with a developer’s certificate yet. So the first time, Windows says it protected your PC: click More info, then Run anyway. And macOS says it can’t check it: open System Settings, then Privacy & Security, and click Open Anyway.')}
        </li>
        <li>{t('There’s no app for iPhone and iPad yet. Added to the Home Screen, the website works the same.')}</li>
        <li>
          {tx('The website updates itself. In the app, {check} in {device} says whether there’s a newer one to download.', {
            check: <Ui>{t('Check for updates')}</Ui>,
            device: <Ui>{t('This device')}</Ui>,
          })}
        </li>
        <li>
          {tx('On a computer, the app can also run without its window: {computer}.', {
            computer: <a href={helpPath(site.lang, 'computer')}>{t('The app on a computer')}</a>,
          })}
        </li>
      </Notes>
    </>
  ),
}

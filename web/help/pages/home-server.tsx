import { t, tx } from '../../src/lib/i18n'
import { Command, Notes, Section, Step, Steps, Ui } from '../parts'
import { RELEASES } from './install'
import type { HelpPage } from './types'

/** How to run it as a service, and the rest, for those who want it. */
const MORE = 'https://github.com/iprodev/yourfile.here/blob/main/app/README.md'

export const homeServer: HelpPage = {
  id: 'home-server',
  group: 'devices',
  icon: 'server',
  tile: 'peach',
  title: () => t('A computer that’s always ready to receive'),
  summary: () => t('A home server, a NAS or a Raspberry Pi can keep what your devices send, with no screen: the command-line app, paired with them.'),
  body: () => (
    <>
      <Steps>
        <Step title={t('Get the command-line app')}>
          <p>
            {tx('Each of {releases} has it for Linux (on Intel and AMD, Arm and RISC-V), for macOS and for Windows: one program that needs nothing else. Or use its Docker image, below.', {
              releases: <a href={RELEASES}>{t('the releases on GitHub')}</a>,
            })}
          </p>
        </Step>
        <Step title={t('Pair it with each of your devices')}>
          <Command>{'yourfile-cli pair --name "Home server"'}</Command>
          <p>
            {tx('It shows a six-digit code. On your phone, go to {device} and type it under {pair}. Do the same for each device that should send to it.', {
              device: <Ui>{t('This device')}</Ui>,
              pair: <Ui>{t('Pair a device')}</Ui>,
            })}
          </p>
        </Step>
        <Step title={t('Leave it receiving')}>
          <Command>{'yourfile-cli nearby --name "Home server" --paired --out ~/Inbox'}</Command>
          <p>{t('What a paired device sends is saved in that folder without asking, and anyone else is turned down. On your devices it shows up in Nearby, as Home server.')}</p>
        </Step>
      </Steps>
      <Section title={t('With Docker')}>
        <p>{t('On a NAS, say. Pair it first, then leave it running; it starts again with the computer:')}</p>
        <Command>
          {[
            'mkdir -p ~/yourfile ~/Inbox',
            'docker run --rm -it --network host --user "$(id -u):$(id -g)" -v ~/yourfile:/state \\',
            '  ghcr.io/iprodev/yourfile-cli pair --name "Home server"',
            'docker run -d --name yourfile --restart unless-stopped --network host --user "$(id -u):$(id -g)" \\',
            '  -v ~/yourfile:/state -v ~/Inbox:/inbox ghcr.io/iprodev/yourfile-cli',
          ].join('\n')}
        </Command>
      </Section>
      <Notes title={t('Good to know')}>
        <li>{t('pair --list shows the devices it’s paired with, and pair --forget with a name ends a pairing.')}</li>
        <li>{t('Its pairings are kept in a file only you can read, in your settings folder.')}</li>
        <li>
          {tx('To start it with the computer, run it as a service: {how}.', {
            how: <a href={MORE}>{t('how, with systemd')}</a>,
          })}
        </li>
        <li>{t('On a Mac, a copy downloaded with a browser is stopped the first time. Run xattr -d com.apple.quarantine yourfile-cli once to allow it.')}</li>
      </Notes>
    </>
  ),
}

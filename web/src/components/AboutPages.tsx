import type { ReactNode } from 'react'
import { currentLang, msg, t, tx } from '../lib/i18n'
import { Modal } from './Modal'

export type AboutPage = 'what' | 'privacy' | 'terms'

export const ABOUT_PAGES: Record<AboutPage, string> = {
  what: msg('What’s yourfile.here'),
  privacy: msg('Privacy'),
  terms: msg('Terms of use'),
}

export function isAboutPage(value: string | undefined): value is AboutPage {
  return value === 'what' || value === 'privacy' || value === 'terms'
}

/** The email address for questions, data requests and notices (also the EU DSA point of contact). */
export const CONTACT = 'info@yourfile.here'
const UPDATED = '13 December 2026'

interface SheetProps {
  page: AboutPage | null
  onClose(): void
  /** Opens another page, for links between them. */
  onOpen(page: AboutPage): void
}

/** The About pages, each in a sheet that rises over the app. */
export function AboutSheet({ page, onClose, onOpen }: SheetProps) {
  return (
    <Modal open={page !== null} variant="page" title={page ? t(ABOUT_PAGES[page]) : ''} onClose={onClose}>
      {page === 'what' && <WhatPage onOpen={onOpen} />}
      {page === 'privacy' && <PrivacyPage onOpen={onOpen} />}
      {page === 'terms' && <TermsPage onOpen={onOpen} />}
    </Modal>
  )
}

interface PageProps {
  onOpen(page: AboutPage): void
}

function PageLink({ to, onOpen, children }: { to: AboutPage; onOpen(page: AboutPage): void; children: ReactNode }) {
  return (
    <button className="link-button" onClick={() => onOpen(to)}>
      {children}
    </button>
  )
}

function Contact({ before }: { before: string }) {
  return CONTACT ? (
    <p>
      {before} <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
    </p>
  ) : null
}

function WhatPage({ onOpen }: PageProps) {
  return (
    <article className="prose">
      <p className="statement statement--small">
        <span>{t('Your file.')}</span> <span>{t('Here.')}</span> <span>{t('Then nowhere.')}</span>
      </p>
      <p className="prose__lede">
        {t('yourfile.here sends files straight from one device to another. They’re encrypted on the way and never sit on a server.')}
      </p>

      <h3>{t('Send by link')}</h3>
      <p>
        {t(
          'Choose files and you get a link. Whoever opens it gets the files from your device while you keep the app open. Close the app and the link stops working for good.',
        )}
      </p>

      <h3>{t('Send to devices nearby')}</h3>
      <p>
        {t(
          'Devices with the app open on the same Wi-Fi find each other. Tap one to send files or a message. The other device is asked first, and both screens show the same code, so you know nobody is in between. Devices elsewhere can pair once with a six-digit code, or meet in a temporary room.',
        )}{' '}
        {t('What a device you paired with sends arrives without asking, unless you turn that off on This device.')}
      </p>

      <h3>{t('No internet? Connect offline')}</h3>
      <p>
        {t(
          'Two devices on the same Wi-Fi or a phone’s hotspot can connect without the internet: one shows a QR code, the other scans it, then the other way round. Files then go straight across your network, and our server isn’t involved at all.',
        )}
      </p>

      <h3>{t('What the server does')}</h3>
      <p>
        {t(
          'It only introduces the two devices, so they can connect directly. When a direct connection isn’t possible, the encrypted data passes through a relay that can’t read it. Nothing is stored.',
        )}
      </p>

      <h3>{t('No size limit')}</h3>
      <p>
        {t(
          'Files stream in pieces, so a bigger file only takes longer. Chrome and Edge save straight to disk; other browsers keep a download in memory until it’s saved.',
        )}
      </p>

      <h3>{t('No account')}</h3>
      <p>
        {t(
          'There’s nothing to sign up for. Your device gets a random name like Quiet Otter, which you can change in This device.',
        )}
      </p>

      <h3>{t('Install it')}</h3>
      <p>
        {t(
          'Add it to your home screen or desktop and it opens in its own window and shows up in your share menu. It updates itself when a new version comes out.',
        )}
      </p>

      <p className="prose__meta">
        {tx('How your data is handled: {privacy}. The rules for using it: {terms}.', {
          privacy: (
            <PageLink to="privacy" onOpen={onOpen}>
              {t('Privacy')}
            </PageLink>
          ),
          terms: (
            <PageLink to="terms" onOpen={onOpen}>
              {t('Terms of use')}
            </PageLink>
          ),
        })}
      </p>
      <p className="prose__meta">
        {tx('Contact: {email}', { email: <a href={`mailto:${CONTACT}`}>{CONTACT}</a> })}
      </p>
      <p className="prose__meta">
        {t('Version {version}.', { version: __APP_VERSION__ })} © {new Date().getFullYear()} yourfile.here
      </p>
    </article>
  )
}

/** Over the Privacy and Terms pages in another language: they're in English only. */
function EnglishOnly() {
  return currentLang() === 'en' ? null : (
    <p className="notice" lang={currentLang()} dir="auto">
      {t('This page is only in English, and the English text is the one that applies.')}
    </p>
  )
}

function PrivacyPage({ onOpen }: PageProps) {
  return (
    <article className="prose" lang="en" dir="ltr">
      <EnglishOnly />
      <p className="prose__meta">Last updated {UPDATED}</p>
      <p className="prose__lede">
        Your files and messages go straight to the other device, encrypted. We never see them and never keep them.
      </p>
      <p>
        yourfile.here (“we”) is built to know as little about you as possible. This page explains exactly what happens
        to your data when you use it.
      </p>

      <h3>What we never get</h3>
      <ul>
        <li>
          Your files, their names and sizes, and your messages. They travel directly between the two devices, encrypted
          with keys that only those devices have.
        </li>
        <li>The key in a share link. It’s the part after the #, which browsers never send to a server.</li>
        <li>
          The secret that pairs two devices. They agree on it between themselves, and our server sees only an id made
          from it. (When one of them has a version of the app from before 0.15.0, our server makes up the pairing’s id,
          as it used to, and files from that device ask first.)
        </li>
      </ul>

      <h3>What passes through our server</h3>
      <p>To connect two devices, our server passes short setup messages between them. They contain:</p>
      <ul>
        <li>your IP address, and the network addresses your browser offers for a direct connection</li>
        <li>your device’s name and type (iPhone, Android phone, Mac, Windows PC and so on), which nearby devices see</li>
        <li>the short code of a share link, the codes for pairing and rooms, and the ids of your device’s pairings</li>
      </ul>
      <p>
        We use your IP address to group devices on the same network, and to limit how many connections, links and
        wrong codes one network gets. All of this lives only in the server’s memory while you’re connected and is gone
        when you leave, except for two things kept in memory a little longer: when a sender’s connection drops, its link
        waits up to two minutes for it to come back, and the count of wrong codes tried from a network is kept for ten
        minutes. None of it is written to disk.
      </p>

      <h3>The relay</h3>
      <p>
        When two devices can’t reach each other directly, the encrypted data passes through our relay server, which
        can’t read it. Its log records the IP addresses and times of the connections it relays, and the IP address of
        any network it stops answering for a moment because too many requests without credentials came from it. The log
        is limited in size, and old entries are overwritten automatically.
      </p>
      <p>
        If you add your own relay in This device (under Advanced), connections that can’t go directly can pass through
        it, alongside ours or instead of it. Its address, username and password are kept only on that device. It sees
        what ours would: the IP addresses and times of the connections it relays, never what’s in them, which stays
        encrypted. Whoever runs it decides what it logs.
      </p>

      <h3>Logs</h3>
      <p>
        Our web server keeps no access log. Its error log can contain an IP address when a request fails, and is deleted
        automatically after a short time. The app itself doesn’t log IP addresses.
      </p>

      <h3>Cloudflare</h3>
      <p>
        The website reaches you through Cloudflare, which processes your IP address and request details to deliver the
        site and protect it from attacks. Your browser also asks Cloudflare’s public STUN server for its own public
        address, which direct connections need. Cloudflare handles this under its{' '}
        <a href="https://www.cloudflare.com/privacypolicy/" target="_blank" rel="noreferrer">
          own privacy policy
        </a>
        .
      </p>

      <h3>Connect offline</h3>
      <p>
        Connecting offline uses your camera to read the other device’s QR code, only while the scanner is open, or it
        reads a photo of the code that you choose. Either way the picture is read on your device and never recorded or
        sent anywhere. The camera also turns on for a moment when you show your own code: with it allowed, your browser
        puts your device’s local network address in the code, which makes connecting more reliable. The codes contain
        what a direct connection needs (network addresses and one-time connection keys) and pass only between the two
        devices. When your device is online, your browser also asks Cloudflare’s STUN server for its public address, as
        described above.
      </p>
      <p>
        Scan QR on the Home tab uses the camera, or a photo you choose, the same way: only while the scanner is open, to
        read the QR code of a download link, on your device.
      </p>
      <p>
        When a transfer between two devices on your network isn’t going directly, Try a direct connection (on iPhone
        and iPad) or Allow the camera (in Chrome and browsers built on it) turns the camera on for a moment for the same
        reason as showing your code: with it allowed, your browser can show the other device your local network address.
        Nothing is recorded. Chrome remembers that you allowed it, and from then on shows that address whenever this
        app connects. In Nearby, the app passes it on only to devices on the same network as yours; for a link, it goes
        to the recipient with the rest of what a direct connection needs.
      </p>

      <h3>On your device</h3>
      <p>
        The app saves a few things in your browser so it works the same next time: your device’s name, your light or dark
        choice and the language you picked, the devices you paired with, and the app’s own files for offline use. There are no cookies. Clearing this
        site’s data in your browser removes all of it.
      </p>
      <p>
        It also keeps a history of what you sent and received, in the same place: the names and sizes of the files,
        the name of the other device, and when. Not the files themselves, and not what a text said. The history stays
        on your device and is never sent to us or to anyone else. Clear history empties it, and turning it off under
        This device empties it and keeps nothing from then on.
      </p>

      <h3>Announcements and statistics</h3>
      <p>
        The website and the apps show our announcements, such as a new version or planned work on the server: as a
        banner at the top, a short message or a dialog. They come from NotifyCenter, a notification
        service we run ourselves. To get them, your browser or the app makes up a random ID for your device (it starts
        with “anon-” and says nothing about you), keeps it on your device, and sends it with your language, the app’s
        version and its kind (website, Android and so on); the website also the kind of system your browser runs on and
        whether it’s installed as an app, and the Android app whether it’s on a TV, so that an announcement can be meant
        for those. The service keeps which announcements that ID has seen, read,
        opened or closed, so that they don’t come back, for as long as it keeps the announcement. While the app is open
        it stays connected to the service, so that a new announcement shows at once.
      </p>
      <p>
        The first time you open the website it offers them as notifications. If you turn them on, there or later with
        Show them as notifications in This device, your browser subscribes to them with its own push
        service (Google’s for Chrome, Apple’s for Safari, Mozilla’s for Firefox) and gives our notification service the
        subscription’s address and keys, which it keeps under your device’s made-up ID until you turn them off. New
        announcements then go through that push service, encrypted, and your browser shows them, even with the page
        closed.
      </p>
      <p>
        The Android app gets them as notifications through Google’s Firebase Cloud Messaging, unless you turn off Show
        them as notifications in This device; the first time it opens, Android asks you whether it may show
        notifications at all. For that it asks Google Play services on your phone for a token for this
        copy of the app, and gives it to our notification service, which keeps it under your device’s made-up ID. New
        announcements then go through Google to your phone, which shows them, even with the app closed; Google sees what
        they say, as it carries them. Turned off, the token is deleted, on your phone and by our service. A copy built
        without Firebase, or a phone without Google Play services, never does any of this.
      </p>
      <p>
        The same service counts visits: which part of the app is opened, by its name (like Nearby, never the page’s
        address, so never a link’s code or key), the site you came from (its address only), and, worked out from the
        connection, your country and the kind of browser, system and device. Your device’s ID doesn’t go with these, and
        neither IP addresses nor browser details are stored: a visitor is counted by a code made from the day, the IP
        address and the browser, which changes every day and can’t be traced back. Visits are kept for 90 days, and the
        totals per day for two years. Your files, your links and what you send are never part of it. The apps say the
        kind of system and device they run on, as a browser does.
      </p>
      <p>
        It also counts a few things done in the app: the website installed as an app, the app’s first start, each new
        version (which one), and a language or a look chosen (which one). These go with your device’s made-up ID, which
        the service uses only to see whether you opened an announcement shortly before (within a day), so that it can
        credit the announcement with them, and doesn’t keep.
      </p>
      <p>
        Your browser’s Do Not Track or Global Privacy Control setting stops the counting. Announcements still show. Like any website, the service sees your IP address while
        it answers, and pictures in an announcement load only from it.
      </p>

      <h3>The app for Android and for computers</h3>
      <p>
        The yourfile.here app for Android, and for Linux, Windows and macOS, works like the website: it uses the same
        server and relay, and the same setup messages pass through the server, as described above. What it does
        differently:
      </p>
      <ul>
        <li>
          For a link, the app tells the recipient its device’s network addresses, on your local network and the public
          one, since a direct connection needs them. In Nearby it gives its local addresses only to devices on the same
          network as yours.
        </li>
        <li>
          In Nearby it also announces itself on your local network (mDNS), with your device’s name and kind, so that
          other copies of the app on that network find it without our server. For networks that don’t pass that on, it
          also answers another copy of the app that asks for it by its address, with the same name and kind (only to
          local addresses, never to the internet), and asks at the addresses you type in to find a device, and again
          at those that answered, while it’s in Nearby. Between two apps, files go over an
          encrypted QUIC connection instead of through our server: straight from one to the other on your network, and
          between networks through our relay for apps (below) until the two can connect directly, or all the way when
          they can’t.
        </li>
        <li>
          To be reached by other apps between networks it has a key of its own, made afresh each time it starts, which
          our server passes on to the devices that see yours in Nearby, as it does your device’s name. To make direct
          connections between networks likelier, it may ask your router to forward a port to it while it’s in Nearby
          (with UPnP, NAT-PMP or PCP, where the router offers them).
        </li>
        <li>
          With your own relay set to Instead of ours, it uses QUIC only on your network: not our relay for apps, and
          nothing asked of the router. Set to Always, it does none of the above: no announcement, no key, nothing asked
          of the router, and files between apps go through your relay like everything else.
        </li>
        <li>
          It uses the camera only while a scanner is open, to read a QR code: a download link, a Connect offline code,
          or the setup code of your own relay. The picture is read on your device and never recorded or sent anywhere.
        </li>
        <li>
          When you ask the Android app to make a hotspot (Connect offline), Android first asks you for the Nearby
          devices permission, or for Location before Android 13, which it requires of any app that makes one. The app
          uses it only for that: it never reads your location, and the hotspot has no internet behind it. The Windows
          app makes its hotspot without asking for anything, and it has no internet behind it either.
        </li>
        <li>
          It reads only the files and folders you choose or share to it, and saves the files you accept in Download/yourfile.here
          (or, on Android 10 and earlier, in the app’s own folder; on a computer, in yourfile.here in your Downloads
          folder).
        </li>
        <li>
          While a transfer is under way, the Android app shows a notification, so that Android lets it carry on in the
          background. On a computer, closing the window leaves the app running in the background unless you turn that
          off (on Linux, only if you turn it on), so it stays in Nearby, seen by the devices around it and ready to
          receive, until you quit it. If you ask it to start with the computer, it adds an entry for that to your
          account (on macOS a LaunchAgent, on Linux an autostart entry), which turning it off, or on Windows
          uninstalling, removes.
        </li>
        <li>
          It keeps your device’s name, your light or dark choice, the language you picked, the devices you paired with,
          the addresses you found devices at, how it runs on a computer, and your own relay’s address, username and
          password in its own storage on your device, which other apps
          can’t read on Android. Its history is kept there too, and for what you received it also notes where the
          files were saved, so that it can show them to you again. Uninstalling the app removes all of it on Android;
          on a computer, the app’s own folder stays until you delete it.
        </li>
        <li>
          It contains no advertising code, and connects only to our server, the relay (ours or yours), our relay for
          apps, our notification service and, on Android, Google’s Firebase Cloud Messaging for its notifications (both
          described above), Cloudflare’s STUN server and the other device. A copy downloaded from GitHub also asks GitHub for
          the list of releases when you tap Check for updates, to see whether there’s a newer version; GitHub sees your
          IP address, as any website does.
        </li>
      </ul>
      <p>
        Our relay for apps sees the IP address and key of each app that uses it, and lets in only apps that are in
        Nearby or were in the last ten minutes, which it asks our server about. It can’t read what it carries, and keeps
        no record of the connections: its log holds only error messages, with no IP addresses, is limited in size, and
        old entries are overwritten automatically.
      </p>

      <h3>No tracking</h3>
      <p>
        No accounts, no advertising, no cookies, and nothing that follows you across sites or from one day to the next:
        the statistics above count visits without knowing who makes them. The website loads nothing from other websites
        except our announcements and their pictures, from our notification service.
      </p>

      <h3>Why we handle this data</h3>
      <p>
        Only to connect your devices, to keep the service working and safe, to tell you about it, and to see how it’s
        used so that we can make it better, which is our legitimate interest under the GDPR. We don’t sell or share it,
        and we don’t use it for anything else.
      </p>

      <h3>Your rights</h3>
      <p>
        Under the GDPR you can ask what data we have about you, and ask us to correct or delete it. Since we don’t store
        data about you, there’s usually nothing to hand over. You can also complain to the Swedish Authority for Privacy
        Protection (IMY) at{' '}
        <a href="https://www.imy.se/en/" target="_blank" rel="noreferrer">
          imy.se
        </a>
        , or to the data protection authority where you live.
      </p>
      <Contact before="Questions about your data? Write to" />

      <h3>Changes</h3>
      <p>
        When this page changes, so does the date at the top. The rules for using the service are in the{' '}
        <PageLink to="terms" onOpen={onOpen}>
          Terms of use
        </PageLink>
        .
      </p>
    </article>
  )
}

function TermsPage({ onOpen }: PageProps) {
  return (
    <article className="prose" lang="en" dir="ltr">
      <EnglishOnly />
      <p className="prose__meta">Last updated {UPDATED}</p>
      <p className="prose__lede">
        yourfile.here (“we”) is a free service. By using it, you agree to these terms.
      </p>

      <h3>What the service does</h3>
      <p>
        It connects two devices so they can send files and messages directly to each other. It doesn’t store files, so
        it isn’t a backup or storage service: keep your own copies.
      </p>

      <h3>Use it fairly</h3>
      <p>Only send what you have the right to send. Don’t use yourfile.here to:</p>
      <ul>
        <li>share anything illegal, or anything that infringes someone else’s rights, such as copyright</li>
        <li>send malware, or trick people into opening harmful files</li>
        <li>harass, threaten or spam anyone</li>
        <li>attack, overload or probe the service, or use the relay for anything other than yourfile.here transfers</li>
      </ul>

      <h3>You’re responsible for what you send and receive</h3>
      <p>
        We can’t see your files, so we can’t check them. Only open links and accept files from people you trust, compare
        the code on both screens before you accept, and be careful with files you weren’t expecting.
      </p>

      <h3>No guarantees</h3>
      <p>
        We work to keep yourfile.here running and secure, but it’s provided as it is. A transfer can fail or be cut off,
        for example when a device goes offline. We may change, limit or stop the service, or parts of it, at any time.
      </p>

      <h3>Liability</h3>
      <p>
        As far as the law allows, we aren’t liable for lost data, failed transfers or indirect damage from using the
        service. Nothing in these terms limits rights that the law doesn’t allow to be limited, or our liability for
        intent or gross negligence.
      </p>

      <h3>Blocking access</h3>
      <p>We may block anyone who breaks these terms, for example by limiting an IP address.</p>

      <h3>Law</h3>
      <p>
        Swedish law applies to these terms. If you’re a consumer in the EU, you also keep the protection of the
        mandatory laws of the country where you live.
      </p>

      <h3>Changes</h3>
      <p>
        We may update these terms. The date at the top shows when they last changed, and using the service after a change
        means you accept the new terms. How your data is handled is explained in{' '}
        <PageLink to="privacy" onOpen={onOpen}>
          Privacy
        </PageLink>
        .
      </p>

      <h3>Contact</h3>
      <p>
        Write to <a href={`mailto:${CONTACT}`}>{CONTACT}</a>, in English or Swedish, with questions, reports of misuse or
        legal notices. This address is also our single point of contact for users and for authorities under the EU
        Digital Services Act (articles 11 and 12).
      </p>
    </article>
  )
}

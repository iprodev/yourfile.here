import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

const contact = 'info@yourfile.here';

/// What's yourfile.here, as the web app's About says it (the parts that hold
/// for the app), with the site's Privacy and Terms of use, which are the app's
/// too.
class AboutPage extends StatelessWidget {
  const AboutPage({super.key});

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final services = Services.of(context);
    final body = type(16, 450, color: p.inkSoft, height: 1.5);
    final heading = type(19, 750, color: p.ink, spacing: -0.3);
    final meta = type(14.5, 450, color: p.inkSoft, height: 1.45);
    List<Widget> section(String title, String text) => [
      const SizedBox(height: 20),
      Text(title, style: heading),
      const SizedBox(height: 6),
      Text(text, style: body),
    ];
    final site = services.backend.site;
    return Screen(
      back: true,
      children: [
        Text(
          '${t('Your file.')} ${t('Here.')} ${t('Then nowhere.')}',
          style: type(30, 800, color: p.ink, spacing: -0.8, height: 1.15),
        ),
        const SizedBox(height: 12),
        Text(
          t(
            'yourfile.here sends files straight from one device to another. They’re encrypted on the way and never sit on a server.',
          ),
          style: type(17.5, 550, color: p.ink, height: 1.45),
        ),
        ...section(
          t('Send by link'),
          t(
            'Choose files and you get a link. Whoever opens it gets the files from your device while you keep the app open. Close the app and the link stops working for good.',
          ),
        ),
        ...section(
          t('Send to devices nearby'),
          t(
            'Devices with the app open on the same Wi-Fi find each other. Tap one to send files or a message. The other device is asked first, and both screens show the same code, so you know nobody is in between. Devices elsewhere can pair once with a six-digit code, or meet in a temporary room.',
          ),
        ),
        ...section(
          t('No internet? Connect offline'),
          t(
            'Two devices on the same Wi-Fi or a phone’s hotspot can connect without the internet: one shows a QR code, the other scans it, then the other way round. Files then go straight across your network, and our server isn’t involved at all.',
          ),
        ),
        ...section(
          t('What the server does'),
          t(
            'It only introduces the two devices, so they can connect directly. When a direct connection isn’t possible, the encrypted data passes through a relay that can’t read it. Nothing is stored.',
          ),
        ),
        ...section(
          t('No account'),
          t(
            'There’s nothing to sign up for. Your device gets a random name like Quiet Otter, which you can change in This device.',
          ),
        ),
        const SizedBox(height: 26),
        // The site's help pages, in the app's language.
        Linked(
          t('Step by step, with pictures: {help}.'),
          links: {'help': (t('Help'), () => services.device.open('$site/help/${i18n.language.code}/'))},
          style: meta,
        ),
        const SizedBox(height: 8),
        Linked(
          t('How your data is handled: {privacy}. The rules for using it: {terms}.'),
          links: {
            'privacy': (t('Privacy'), () => services.device.open('$site/#about/privacy')),
            'terms': (t('Terms of use'), () => services.device.open('$site/#about/terms')),
          },
          style: meta,
        ),
        const SizedBox(height: 8),
        Linked(
          t('Contact: {email}'),
          links: {'email': (contact, () => services.device.open('mailto:$contact'))},
          style: meta,
        ),
        const SizedBox(height: 8),
        Text(
          [
            if (appVersion.isNotEmpty) t('Version {version}.', {'version': appVersion}),
            '© ${DateTime.now().year} yourfile.here',
          ].join(' '),
          style: meta,
        ),
      ],
    );
  }
}

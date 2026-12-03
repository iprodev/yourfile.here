import 'dart:io' show Platform;

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// Where the help's buttons lead, back on Around you.
enum HelpAction { address, pair, room, offline }

/// "Don't see a device?": what keeps two devices from seeing each other, in
/// plain words, each with what to do about it. A button that leads to
/// something on Around you closes the help with that ([HelpAction]); one
/// for the system's own settings opens them.
class NearbyHelpPage extends StatelessWidget {
  const NearbyHelpPage({super.key});

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final device = Services.of(context).device;
    final heading = type(18, 750, color: p.ink, spacing: -0.2);
    final body = type(15, 450, color: p.inkSoft, height: 1.45);
    Widget part(String title, String text, [List<Widget> actions = const []]) => Padding(
      padding: const EdgeInsets.only(bottom: 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(title, style: heading),
          const SizedBox(height: 6),
          Text(text, style: body),
          if (actions.isNotEmpty) ...[const SizedBox(height: 10), Wrap(spacing: 8, runSpacing: 8, children: actions)],
        ],
      ),
    );
    Widget go(String label, HelpAction action) =>
        Pill(label, kind: PillKind.line, onPressed: () => Navigator.of(context).pop(action));
    return Screen(
      back: true,
      children: [
        Text(t('Don’t see a device?'), style: type(30, 800, color: p.ink, spacing: -0.8)),
        const SizedBox(height: 18),
        part(
          t('Is yourfile.here open on it?'),
          t('A device shows up while yourfile.here is open on it, in the app or in a browser.'),
        ),
        part(
          t('On the same Wi-Fi?'),
          t('Both need to be on one Wi-Fi. A guest network, a VPN or mobile data on one of them keeps them apart.'),
          [
            if (device.canOpenWifiSettings)
              Pill(t('Wi-Fi settings'), kind: PillKind.line, icon: Icons.wifi, onPressed: device.openWifiSettings),
          ],
        ),
        part(
          t('Wi-Fi that keeps devices apart'),
          t(
            'Office, school and hotel Wi-Fi often does. With the app on both, add the other device by its address: it’s on its This device page.',
          ),
          [go(t('Add a device by address'), HelpAction.address)],
        ),
        if (Platform.isMacOS)
          part(
            t('Local network on a Mac'),
            t(
              'yourfile.here needs it to find devices on your network. If it’s off, turn it on in System Settings, Privacy & Security, Local Network.',
            ),
            [Pill(t('Open settings'), kind: PillKind.line, onPressed: device.openLocalNetworkSettings)],
          ),
        if (Platform.isWindows)
          part(
            t('The Windows firewall'),
            t(
              'If Windows asked whether yourfile.here may use your network and it wasn’t allowed, allow it for private networks in Windows Security, under Firewall & network protection.',
            ),
          ),
        part(
          t('On different networks?'),
          t(
            'Pair the two once with a six-digit code and they see each other on any network, or have both join one temporary room.',
          ),
          [go(t('Pair a device'), HelpAction.pair), go(t('Temporary room'), HelpAction.room)],
        ),
        part(
          t('No internet?'),
          t('Connect offline links two devices on one Wi-Fi or a phone’s hotspot with a QR code.'),
          [go(t('Connect offline'), HelpAction.offline)],
        ),
        part(
          t('Still nothing? Send a link'),
          t('A link works anywhere: make one on Send by link and open it on the other device.'),
        ),
      ],
    );
  }
}

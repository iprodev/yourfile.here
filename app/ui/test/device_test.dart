// This device, with a fake core behind it: the name, the language and how
// the app looks, the device's own relay (typed, from a setup link, tested,
// removed), About, and Check for updates.
//
//   YOURFILE_SHOTS=/tmp/shots flutter test test/device_test.dart   also saves each as a PNG
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/app.dart';
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/desktop.dart';
import 'package:yourfile/src/i18n.dart';
import 'package:yourfile/src/names.dart';
import 'package:yourfile/src/pages/about.dart';
import 'package:yourfile/src/pages/device.dart';
import 'package:yourfile/src/pages/relay.dart';
import 'package:yourfile/src/updates.dart';

import 'fakes.dart';

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

/// Taps a text, scrolling to it first (clear of the sections' bar): the page
/// is longer than the screen.
Future<void> tapText(WidgetTester tester, String text) async {
  // Built already (on screen, or just off it either way), or further down.
  if (find.text(text, skipOffstage: false).evaluate().isEmpty) {
    await tester.scrollUntilVisible(find.text(text), 150, scrollable: find.byType(Scrollable).first);
  }
  await tester.ensureVisible(find.text(text, skipOffstage: false));
  await tester.pump();
  await tester.tap(find.text(text));
  await settle(tester);
}

/// The field under a label on the relay page.
Finder fieldAfter(String label) => find.descendant(
  of: find.ancestor(of: find.text(label), matching: find.byType(Column)).first,
  matching: find.byType(TextField),
);

void main() {
  test('a name loses what would make it look like another, and keeps what Persian and emoji need', () {
    String ch(List<int> codes) => String.fromCharCodes(codes);
    // A right-to-left override, a zero-width space, a control character.
    expect(cleanName('Mom${ch([0x202e])}s phone${ch([0x200b, 0x07])}x'), 'Moms phonex');
    final persian = 'گوشی${ch([0x200c])}ها';
    expect(cleanName(persian), persian);
    final family = ch([0x1f469, 0x200d, 0x1f467]);
    expect(cleanName(family), family);
    expect(cleanName('  Desk \t\n  PC  '), 'Desk PC');
    expect(cleanName('x' * 60), 'x' * 40);
    expect(cleanName(ch([0x1f600]) * 50).runes.length, 40);
  });

  setUpAll(loadFonts);
  setUp(() {
    useLanguage('en');
    appearance.value = ThemeMode.system;
  });

  testWidgets('this device: its name, language and how it looks', (tester) async {
    final device = FakeDevice();
    await pumpApp(tester, backend: FakeBackend(), device: device);
    // The third of the app's sections.
    await tester.tap(find.text('This device'));
    await settle(tester);
    expect(find.text('Quiet Otter'), findsOneWidget);
    expect(find.text('English'), findsOneWidget);
    await shot(tester, 'device');

    await tester.tap(find.text('Name'));
    await settle(tester);
    await tester.enterText(find.byType(EditableText), 'Kitchen tablet');
    await tester.pump();
    await tapText(tester, 'Save');
    expect(device.savedName, 'Kitchen tablet');
    expect(find.text('Kitchen tablet'), findsOneWidget);

    await tester.tap(find.text('Dark'));
    await settle(tester);
    expect(device.look, 'dark');
    expect(appearance.value, ThemeMode.dark);
    await shot(tester, 'device-dark');

    await tester.tap(find.text('Language'));
    await settle(tester);
    await tester.tap(find.text('Français'));
    await settle(tester);
    expect(i18n.language.code, 'fr');
    expect(device.language, 'fr');
  });

  testWidgets('on a computer: running in the background, starting with it, on top, and quitting', (tester) async {
    final device = FakeDevice()..desktop = true;
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await settle(tester);
    // Said at the start, with the words of its icon's menu.
    expect(device.desktopCalls, ['background true: Open yourfile.here / Quit yourfile.here', 'on top false']);
    await tester.tap(find.text('This device'));
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Keep this window on top'), 150, scrollable: find.byType(Scrollable).first);
    await shot(tester, 'device-computer');

    await tapText(tester, 'Keep this window on top');
    expect(device.onTop, isTrue);
    expect(device.desktopCalls.last, 'on top true');
    await tapText(tester, 'Start with the computer');
    expect(device.startsWith, isTrue);
    await tapText(tester, 'Quit yourfile.here');
    expect(device.desktopCalls.last, 'quit');

    // Not in the background: closing the window ends the app, and there's
    // no Quit to look for.
    await tester.scrollUntilVisible(
      find.text('Keep running when the window is closed'),
      -150,
      scrollable: find.byType(Scrollable).first,
    );
    await tapText(tester, 'Keep running when the window is closed');
    expect(device.running, isFalse);
    expect(device.desktopCalls, contains('background false: Open yourfile.here / Quit yourfile.here'));
    expect(find.text('Quit yourfile.here'), findsNothing);

    // Starting with the computer is starting in the background: it keeps running.
    device.startsWith = false;
    await tapText(tester, 'Start with the computer');
    expect(device.startsWith, isFalse);
    await tapText(tester, 'Start with the computer');
    expect([device.startsWith, device.running], [true, true]);
    await tapText(tester, 'Keep running when the window is closed');
    expect(device.running, isFalse);

    // The menu's words follow the language.
    device.desktopCalls.clear();
    useLanguage('de');
    await settle(tester);
    expect(device.desktopCalls.first, startsWith('background false: '));
    expect(device.desktopCalls.first, isNot(contains('Open yourfile.here')));
  });

  test('starting with a computer: the entries macOS and Linux start the app from', () {
    expect(macBundle('/Applications/yourfile.here.app/Contents/MacOS/yourfile.here'), '/Applications/yourfile.here.app');
    final agent = launchAgent('/Users/a/Apps & Tools/yourfile.here.app');
    expect(agent, contains('<string>app.yourfile.here</string>'));
    expect(agent, contains('<string>/Users/a/Apps &amp; Tools/yourfile.here.app</string>'));
    expect(agent, contains('<string>--hidden</string>'));
    expect(autostartEntry('/opt/your file/yourfile'), contains('Exec="/opt/your file/yourfile" --hidden\n'));
    // What the Exec key's quoting asks escaped, and the file's own escaping on top.
    expect(autostartEntry(r'/home/a/50% "off"/\$x'), contains(r'Exec="/home/a/50%% \\"off\\"/\\\\\\$x" --hidden'));
    // From an AppImage, its own file: what runs is unpacked anew each time.
    const running = '/tmp/.mount_yourfiAbC123/usr/lib/yourfile.here/yourfile';
    expect(startingProgram(running, {'APPIMAGE': '/home/a/Apps/yourfile.here.AppImage'}), '/home/a/Apps/yourfile.here.AppImage');
    expect(startingProgram('/opt/yourfile.here/yourfile', {'APPIMAGE': ''}), '/opt/yourfile.here/yourfile');
  });

  test('updates on Linux: the same kind of file as this copy, for its processor', () {
    expect(linuxKind('/tmp/.mount_x/usr/lib/yourfile.here/yourfile', {'APPIMAGE': '/home/a/y.AppImage'}), 'AppImage');
    expect(linuxKind('/opt/yourfile.here/yourfile', const {}), 'deb');
    expect(linuxKind('/home/a/yourfile.here/yourfile', const {}), 'tar.gz');
    expect(linuxPackages('arm64', 'deb'), ['linux-arm64.deb', 'linux-arm64.tar.gz']);
    expect(linuxPackages('x64', 'AppImage'), ['linux-x64.AppImage', 'linux-x64.tar.gz']);
    expect(linuxPackages('x64', 'tar.gz'), ['linux-x64.tar.gz']);
    final releases = [
      Release(
        version: '0.14.0',
        pre: false,
        files: {
          for (final end in ['linux-x64.tar.gz', 'linux-arm64.tar.gz', 'linux-arm64.deb', 'linux-arm64.AppImage'])
            'yourfile.here-0.14.0-$end': 'https://example.com/$end',
        },
      ),
    ];
    Newer? newer(List<String> packages) =>
        newerVersion(running: '0.13.0', releases: releases, pre: false, packages: packages);
    expect(newer(linuxPackages('arm64', 'deb'))?.url, 'https://example.com/linux-arm64.deb');
    expect(newer(linuxPackages('arm64', 'AppImage'))?.url, 'https://example.com/linux-arm64.AppImage');
    // A release without that kind still has the folder.
    expect(newer(linuxPackages('x64', 'deb'))?.url, 'https://example.com/linux-x64.tar.gz');
  });

  testWidgets('about, and the site’s privacy and terms in the browser', (tester) async {
    final device = FakeDevice();
    await pumpApp(tester, backend: FakeBackend(), device: device, home: const DevicePage());
    await tester.scrollUntilVisible(find.text('What’s yourfile.here'), 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.text('What’s yourfile.here'));
    await settle(tester);
    expect(find.text('Your file. Here. Then nowhere.'), findsOneWidget);
    expect(find.text('Send to devices nearby'), findsOneWidget);
    expect(find.text('No internet? Connect offline'), findsOneWidget);
    // What only a browser does isn't said here.
    expect(find.text('Install it'), findsNothing);
    await shot(tester, 'about');
    await tester.pageBack();
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Terms of use'), 200);
    await tester.tap(find.text('Privacy'));
    await tester.tap(find.text('Terms of use'));
    expect(device.opened, ['https://yourfile.here/#about/privacy', 'https://yourfile.here/#about/terms']);
    expect(find.byType(AboutPage), findsNothing);
  });

  testWidgets('its own relay, typed in: checked, saved, used, and given on as a link', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device, home: const RelayPage());
    expect(find.text('Your own relay'), findsOneWidget);
    expect(find.textContaining('YourTURN'), findsOneWidget);
    await shot(tester, 'relay-empty');

    // What isn't a relay's address, then one without its password.
    await tester.enterText(fieldAfter('Address'), 'stun:nope');
    await tapText(tester, 'Save');
    expect(find.text('Enter the relay’s address, starting with turn: or turns:.'), findsOneWidget);
    await tester.enterText(fieldAfter('Address'), '192.168.1.10:3478');
    await tapText(tester, 'Save');
    expect(find.text('Enter its username and password too.'), findsOneWidget);
    // An address the app can't use (TCP only).
    await tester.enterText(fieldAfter('Address'), 'turn:192.168.1.10:3478?transport=tcp');
    await tester.enterText(fieldAfter('Username'), 'me');
    await tester.enterText(fieldAfter('Password'), 'secret');
    await tapText(tester, 'Save');
    expect(find.text('The app reaches a relay over UDP only. Add its turn: address without ?transport=tcp.'), findsOneWidget);
    expect(device.savedRelay, isNull);

    await tester.enterText(fieldAfter('Address'), '192.168.1.10:3478');
    await tapText(tester, 'Instead of ours');
    backend.checks = RelayCheck.refused;
    await tapText(tester, 'Test');
    expect(find.text('The relay turned down this username or password.'), findsOneWidget);
    expect(backend.relayInUse, isNull, reason: 'a test isn’t a save');

    backend.checks = RelayCheck.works;
    await tapText(tester, 'Save');
    expect(device.savedRelay?.urls, ['turn:192.168.1.10:3478']);
    expect(device.savedRelay?.mode, RelayMode.instead);
    expect(backend.relayInUse, device.savedRelay);
    // Saved, then checked straight away.
    expect(find.text('It works.'), findsOneWidget);
    await shot(tester, 'relay-saved');

    await tapText(tester, 'Copy setup link');
    expect(device.copied, 'https://yourfile.here/#device/relay=me');
    await tapText(tester, 'Remove');
    expect(device.savedRelay, isNull);
    expect(backend.relayInUse, isNull);
  });

  testWidgets('its own relay from a setup link: scanned or pasted, used once it’s accepted', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..scans = 'https://example.org/not-a-setup-link';
    await pumpApp(tester, backend: backend, device: device, home: const RelayPage());
    await tapText(tester, 'Scan a setup code');
    expect(find.text('That QR code isn’t a setup code for a relay.'), findsOneWidget);

    device.scans = 'https://yourfile.here/#device/relay=abc';
    await tapText(tester, 'Scan a setup code');
    expect(find.text('Use this relay on this device?'), findsOneWidget);
    expect(find.text('turn:10.0.0.2:3478'), findsOneWidget);
    expect(device.savedRelay, isNull, reason: 'nothing is used until it’s accepted');
    await shot(tester, 'relay-offered');
    await tapText(tester, 'Cancel');
    expect(find.text('Use this relay on this device?'), findsNothing);

    // Pasted into the address: offered the same way.
    await tester.enterText(fieldAfter('Address'), 'https://yourfile.here/#device/relay=abc');
    await settle(tester);
    await tapText(tester, 'Use it');
    expect(device.savedRelay?.mode, RelayMode.instead);
    expect(backend.relayInUse?.urls, ['turn:10.0.0.2:3478']);
    expect(find.text('It works.'), findsOneWidget);
  });

  testWidgets('check for updates, in an APK from GitHub', (tester) async {
    const github = 'https://github.com/iprodev/yourfile.here/releases/download';
    String apk(String version, String abi) => 'yourfile.here-$version-android-$abi.apk';
    final device = FakeDevice()
      ..version = '0.10.1'
      ..updates = 'stable'
      ..published = [
        Release(version: '0.10.3', pre: true, files: {apk('0.10.3', 'arm64-v8a'): '$github/v0.10.3/arm64'}),
        Release(version: '0.10.2', pre: false, files: {apk('0.10.2', 'universal'): '$github/v0.10.2/universal'}),
        Release(version: '0.10.1', pre: false, files: {apk('0.10.1', 'arm64-v8a'): '$github/v0.10.1/arm64'}),
      ];
    Future<void> open() async {
      await tester.pumpWidget(const SizedBox());
      await pumpApp(tester, backend: FakeBackend(), device: device, home: const DevicePage());
      await tapText(tester, 'Check for updates');
    }

    // A full release sees full releases only: 0.10.2, which has one APK for all.
    await open();
    expect(find.text('Version 0.10.1'), findsOneWidget);
    expect(find.text('Version 0.10.2 is out. Download it, then open the file to install it.'), findsOneWidget);
    await shot(tester, 'device-update');
    await tapText(tester, 'Download');
    expect(device.opened.last, '$github/v0.10.2/universal');

    // A test version sees test versions too, and gets the APK for its processor.
    device.updates = 'pre';
    await open();
    await tapText(tester, 'Download');
    expect(device.opened.last, '$github/v0.10.3/arm64');

    // As copies from GitHub are built now, their own release says: 0.10.1 is
    // a full one.
    device.updates = 'github';
    await open();
    await tapText(tester, 'Download');
    expect(device.opened.last, '$github/v0.10.2/universal');

    // The newest already; GitHub out of reach.
    device.version = '0.10.3';
    await open();
    expect(find.text('This is the newest version.'), findsOneWidget);
    expect(find.text('Check for updates'), findsOneWidget);
    device.releasesProblem = const SocketException('offline');
    await open();
    expect(find.text('Couldn’t check for a newer version. Are you online?'), findsOneWidget);
  });

  testWidgets('a copy from an app store says its version, and doesn’t check', (tester) async {
    final device = FakeDevice()..version = '0.10.1';
    await pumpApp(tester, backend: FakeBackend(), device: device, home: const DevicePage());
    await tester.scrollUntilVisible(find.text('Version 0.10.1'), 150, scrollable: find.byType(Scrollable).first);
    expect(find.text('Check for updates'), findsNothing);
  });

  testWidgets('this device in Persian, right to left', (tester) async {
    useLanguage('fa');
    final device = FakeDevice()..savedRelay = const RelaySetting(urls: ['turn:10.0.0.2:3478'], username: 'a', password: 'b', mode: RelayMode.always);
    await pumpApp(tester, backend: FakeBackend(), device: device, home: const DevicePage(), brightness: Brightness.dark);
    await settle(tester);
    expect(find.text(t('This device')), findsOneWidget);
    expect(find.text(t('Sound and vibration')), findsOneWidget);
    await tester.scrollUntilVisible(find.text('turn:10.0.0.2:3478'), 200, scrollable: find.byType(Scrollable).first);
    expect(find.text('turn:10.0.0.2:3478'), findsOneWidget);
    await shot(tester, 'device-fa-dark');
  });
}

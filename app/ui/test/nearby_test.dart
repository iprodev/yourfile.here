// Around you, with a fake core behind it: the devices in sight, sending to
// one and taking what one sends (the code on both screens), pairing, rooms,
// a connection made with no server, and what other apps hand this one.
//
//   YOURFILE_SHOTS=/tmp/shots flutter test test/nearby_test.dart   also saves each as a PNG
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/device.dart';
import 'package:yourfile/src/format.dart';
import 'package:yourfile/src/i18n.dart';
import 'package:yourfile/src/pages/radar.dart';
import 'package:yourfile/src/widgets.dart';

import 'fakes.dart';

const link = 'https://yourfile.here/a8d6w#EBESExQVFhcYGRobHB0eHw';

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

const desk = NearbyDevice(id: 'd1', name: 'Desk', device: 'desktop', platform: 'linux', via: ['network'], room: '');
const phone = NearbyDevice(id: 'd2', name: 'Red Owl', device: 'mobile', platform: 'iphone', via: ['paired'], room: '');

TransferRequest request(
  String sid, {
  List<OfferedFile> files = const [],
  String? text,
  String code = '482 913',
  bool paired = false,
}) => TransferRequest(
  sid: sid,
  from: 'd1',
  name: 'Desk',
  code: code,
  files: files,
  text: text,
  total: files.fold(0, (sum, f) => sum + f.size),
  paired: paired,
);

/// Scrolls the page until `finder` is on screen, clear of the sections' bar.
Future<void> reach(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(finder, 200);
  await tester.ensureVisible(finder);
  await settle(tester);
}

/// A device's row in the list, under the radar (which shows its name too).
Finder row(String name) => find.text(name).last;

/// A device on the radar.
Finder onRadar(String name) => find.descendant(of: find.byType(Radar), matching: find.text(name));

/// The app on its Around you section, online, with two devices in sight.
Future<void> around(WidgetTester tester, FakeBackend backend, FakeDevice device) async {
  await pumpApp(tester, backend: backend, device: device);
  await tester.tap(find.text('Around you'));
  await settle(tester);
  backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
  backend.near.add(NearbyEvent.devices, devices: [desk, phone]);
  await settle(tester);
}

void main() {
  setUpAll(loadFonts);
  setUp(() => useLanguage('en'));

  testWidgets('nobody in sight yet, and this device’s own name', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.text('Around you'));
    await settle(tester);
    // It joined under the name it had, as a phone.
    expect(backend.near.name, 'Quiet Otter');
    expect(backend.near.kind, 'mobile');
    expect(find.text('Connecting…'), findsOneWidget);
    expect(find.text('Nobody here yet'), findsOneWidget);
    expect(find.textContaining('This one appears as'), findsOneWidget);
    // The radar, with only you on it.
    expect(find.descendant(of: find.byType(Radar), matching: find.text('You')), findsOneWidget);
    await shot(tester, 'nearby-empty');

    backend.near.add(NearbyEvent.status, status: NearbyStatus.offline);
    await settle(tester);
    expect(find.text('You’re offline'), findsOneWidget);
    await reach(tester, find.text('No internet? Connect offline'));
    expect(find.text('No internet? Connect offline'), findsOneWidget);

    // A new name is kept, and the others are told.
    await tester.scrollUntilVisible(find.textContaining('This device:'), -200);
    await tester.tap(find.textContaining('This device:'));
    await settle(tester);
    await tester.enterText(find.byType(EditableText), '  Kitchen   tablet ');
    await tester.pump();
    await tester.tap(find.text('Save'));
    await settle(tester);
    expect(device.savedName, 'Kitchen tablet');
    expect(backend.near.said, contains('rename Kitchen tablet'));
    expect(find.textContaining('Kitchen tablet'), findsWidgets);
  });

  testWidgets('sending files to a device: the code, the progress, and how it ended', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..picks = ['/photos/a.jpg', '/photos/b.jpg'];
    await around(tester, backend, device);
    expect(find.text('Linux computer · On this network'), findsOneWidget);
    expect(find.text('iPhone · Paired'), findsOneWidget);

    await tester.tap(row('Desk'));
    await settle(tester);
    final (to, items, text) = backend.near.sent['sid1']!;
    expect(to, 'd1');
    expect([for (final item in items) item.path], ['/photos/a.jpg', '/photos/b.jpg']);
    expect(text, isNull);
    expect(find.text('Connecting…'), findsOneWidget);
    // The app stays alive for it.
    expect(device.busyCalls, [true]);

    backend.near.add(NearbyEvent.transfer, transfer: transferState('sid1', phase: TransferPhase.waiting, code: '482 913'));
    await settle(tester);
    expect(find.text('Waiting for them to accept, code ${ltr('482 913')}'), findsOneWidget);
    await shot(tester, 'nearby-waiting');

    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('sid1', phase: TransferPhase.moving, code: '482 913', moved: 1048576, total: 4194304),
    );
    await settle(tester);
    expect(find.text('Sending 25%, ${formatBytes(1048576)} of ${formatBytes(4194304)}'), findsOneWidget);
    await shot(tester, 'nearby-sending');

    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('sid1', phase: TransferPhase.done, moved: 4194304, total: 4194304),
    );
    await settle(tester);
    expect(find.text('Sent'), findsOneWidget);
    expect(device.busyCalls, [true, false]);
    // Done: it sounds (nothing while it was being sent).
    expect(device.chimed, [Chime.done]);

    // A message to the other one; they decline it... no: a message is read, not declined; a file is.
    await tester.tap(find.byTooltip('Send a message to Red Owl'));
    await settle(tester);
    expect(find.textContaining('Message to'), findsOneWidget);
    await tester.enterText(find.byType(EditableText), 'the code is 7f3a');
    await tester.pump();
    await tester.tap(find.text('Send'));
    await settle(tester);
    expect(backend.near.sent['sid2']!.$1, 'd2');
    expect(backend.near.sent['sid2']!.$3, 'the code is 7f3a');
    backend.near.add(NearbyEvent.transfer, transfer: transferState('sid2', phase: TransferPhase.done));
    await settle(tester);
    expect(find.text('Message delivered'), findsOneWidget);

    // Files they say no to, and files that were too many.
    await tester.tap(row('Red Owl'));
    await settle(tester);
    backend.near.add(NearbyEvent.transfer, transfer: transferState('sid3', phase: TransferPhase.declined));
    await settle(tester);
    expect(find.text('They declined'), findsOneWidget);
    backend.near.sendProblem = ShareProblem.tooManyFiles;
    await tester.tap(row('Red Owl'));
    await settle(tester);
    expect(find.text('Too many files at once. Zip them first.'), findsOneWidget);

    // The history has what was delivered, the newest first: not what was
    // declined or never went, and not what the message said.
    expect(device.keptHistory, [
      {'at': isA<int>(), 'sent': true, 'peer': 'Red Owl', 'names': <String>[], 'files': 0, 'bytes': 0, 'text': true},
      {'at': isA<int>(), 'sent': true, 'peer': 'Desk', 'names': ['a.jpg', 'b.jpg'], 'files': 2, 'bytes': 4194304},
    ]);
  });

  testWidgets('the radar: tap a device on it to send, and see how it goes', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..picks = ['/photos/a.jpg'];
    await around(tester, backend, device);
    expect(onRadar('You'), findsOneWidget);
    expect(onRadar('Desk'), findsOneWidget);
    expect(onRadar('Red Owl'), findsOneWidget);
    expect(onRadar('Linux computer'), findsOneWidget);
    expect(onRadar('iPhone'), findsOneWidget);
    // The waves keep rolling.
    expect(tester.hasRunningAnimations, isTrue);
    await shot(tester, 'radar');

    await tester.tap(onRadar('Red Owl'));
    await settle(tester);
    expect(backend.near.sent['sid1']!.$1, 'd2');
    backend.near.add(NearbyEvent.transfer, transfer: transferState('sid1', phase: TransferPhase.waiting, code: '482 913'));
    await settle(tester);
    await shot(tester, 'radar-waiting');
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('sid1', phase: TransferPhase.moving, code: '482 913', moved: 1572864, total: 4194304),
    );
    await settle(tester);
    await shot(tester, 'radar-sending');
    // While it's going, tapping it again doesn't start another.
    await tester.tap(onRadar('Red Owl'));
    await settle(tester);
    expect(backend.near.sent.keys, ['sid1']);
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('sid1', phase: TransferPhase.done, moved: 4194304, total: 4194304),
    );
    await settle(tester);
    await shot(tester, 'radar-sent');

    // Six fit; the rest are a number.
    backend.near.add(
      NearbyEvent.devices,
      devices: [
        for (var i = 1; i <= 8; i++)
          NearbyDevice(id: 'x$i', name: 'Device $i', device: 'mobile', platform: 'android', via: const ['network'], room: ''),
      ],
    );
    await settle(tester);
    expect(onRadar('Device 6'), findsOneWidget);
    expect(onRadar('Device 7'), findsNothing);
    expect(onRadar('+2'), findsOneWidget);
  });

  testWidgets('the radar stands still when animations are off', (tester) async {
    tester.platformDispatcher.accessibilityFeaturesTestValue = const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(tester.platformDispatcher.clearAccessibilityFeaturesTestValue);
    final backend = FakeBackend();
    final device = FakeDevice();
    await around(tester, backend, device);
    expect(onRadar('Desk'), findsOneWidget);
    expect(tester.hasRunningAnimations, isFalse);
    await shot(tester, 'radar-still');
  });

  testWidgets('a device offers files: the code to compare, saving them, and where they went', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk]);
    await settle(tester);
    // On the other section when it comes: it comes up in a sheet over it.
    expect(find.text('Your file.'), findsOneWidget);
    backend.near.add(
      NearbyEvent.request,
      request: request(
        'r1',
        files: const [
          OfferedFile(name: 'Trip/beach.raw', size: 3145728, mime: ''),
          OfferedFile(name: 'plan.txt', size: 1048576, mime: 'text/plain'),
        ],
      ),
    );
    await settle(tester);
    expect(find.textContaining('wants to send you 2 files'), findsOneWidget);
    expect(find.text('Your file.'), findsOneWidget);
    expect(find.text('482 913'), findsOneWidget);
    expect(find.textContaining('show the same code?'), findsOneWidget);
    expect(find.text('${formatBytes(4194304)} in total'), findsOneWidget);
    await shot(tester, 'nearby-request');

    await tester.tap(find.text('Accept'));
    await settle(tester);
    expect(backend.near.accepted, {'r1': '/storage/Download/yourfile.here'});
    expect(device.busyCalls, [true]);
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('r1', phase: TransferPhase.moving, outgoing: false, moved: 2097152, total: 4194304),
    );
    await settle(tester);
    expect(find.textContaining('50%, ${formatBytes(2097152)} of ${formatBytes(4194304)}'), findsOneWidget);
    await shot(tester, 'nearby-saving');

    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('r1', phase: TransferPhase.done, outgoing: false, moved: 4194304, total: 4194304),
    );
    backend.near.add(NearbyEvent.saved, text: 'r1', saved: ['/storage/Download/yourfile.here/plan.txt']);
    await settle(tester);
    expect(find.text('Your 2 files are here.'), findsOneWidget);
    expect(find.textContaining('Saved in'), findsOneWidget);
    expect(device.busyCalls, [true, false]);
    await shot(tester, 'nearby-saved');
    await tester.tap(find.text('Share'));
    expect(device.sharedFiles, ['/storage/Download/yourfile.here/plan.txt']);
    await tester.tap(find.text('Close'));
    await settle(tester);
    expect(find.text('Your 2 files are here.'), findsNothing);

    // One that's declined, a message, and one that broke.
    backend.near.add(NearbyEvent.request, request: request('r2', files: const [OfferedFile(name: 'a.zip', size: 9, mime: '')]));
    await settle(tester);
    expect(find.textContaining('wants to send you a file'), findsOneWidget);
    await tester.tap(find.text('Decline'));
    await settle(tester);
    expect(backend.near.declined, ['r2']);
    expect(find.textContaining('wants to send you'), findsNothing);

    backend.near.add(NearbyEvent.request, request: request('r3', text: 'Wi-Fi: correct horse'));
    backend.near.add(NearbyEvent.transfer, transfer: transferState('r3', phase: TransferPhase.done, outgoing: false));
    await settle(tester);
    expect(find.textContaining('Message from'), findsOneWidget);
    expect(find.text('Wi-Fi: correct horse'), findsOneWidget);
    await tester.tap(find.text('Copy text'));
    expect(device.copied, 'Wi-Fi: correct horse');
    await tester.tap(find.text('Close'));
    await settle(tester);

    backend.near.add(NearbyEvent.request, request: request('r4', files: const [OfferedFile(name: 'a.zip', size: 9, mime: '')]));
    await settle(tester);
    await tester.tap(find.text('Accept'));
    await settle(tester);
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('r4', phase: TransferPhase.failed, outgoing: false, problem: TransferProblem.tampered),
    );
    await settle(tester);
    expect(find.text('The connection didn’t verify, so nothing was saved.'), findsOneWidget);

    // The history has what arrived in full, with where the files went; a
    // message is there without its words.
    expect(device.keptHistory, [
      {'at': isA<int>(), 'sent': false, 'peer': 'Desk', 'names': <String>[], 'files': 0, 'bytes': 0, 'text': true},
      {
        'at': isA<int>(),
        'sent': false,
        'peer': 'Desk',
        'names': ['Trip/beach.raw', 'plan.txt'],
        'files': 2,
        'bytes': 4194304,
        'saved': ['/storage/Download/yourfile.here/plan.txt'],
      },
    ]);
  });

  testWidgets('a folder for a device, with its files by their paths in it', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..folder = ['Trip/Day 1/beach.raw', 'Trip/plan.txt'];
    await around(tester, backend, device);
    await tester.tap(find.byTooltip('Send a folder to Desk'));
    await settle(tester);
    final (to, items, _) = backend.near.sent['sid1']!;
    expect(to, 'd1');
    expect([for (final item in items) item.name], ['Trip/Day 1/beach.raw', 'Trip/plan.txt']);

    // One with more in it than can go at once says so, and nothing goes.
    device.folderTooBig = true;
    await tester.tap(find.byTooltip('Send a folder to Red Owl'));
    await settle(tester);
    expect(find.text('Too many files at once. Zip them first.'), findsOneWidget);
    expect(backend.near.sent.keys, ['sid1']);
  });

  testWidgets('the sheet for what’s offered: put away is a no, saving stays, and the next one follows', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk]);
    await settle(tester);
    const one = [OfferedFile(name: 'a.zip', size: 9, mime: '')];
    backend.near.add(NearbyEvent.request, request: request('q1', files: one, code: '111 111'));
    backend.near.add(NearbyEvent.request, request: request('q2', files: one, code: '222 222'));
    await settle(tester);
    // One at a time: the first that came.
    expect(find.text('111 111'), findsOneWidget);
    expect(find.text('222 222'), findsNothing);

    // A tap beside the sheet puts it away: that's a no, and the next comes up.
    await tester.tapAt(const Offset(20, 20));
    await settle(tester);
    expect(backend.near.declined, ['q1']);
    expect(find.text('222 222'), findsOneWidget);

    // While it's being saved, it stays; Cancel stops it.
    await tester.tap(find.text('Accept'));
    await settle(tester);
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('q2', phase: TransferPhase.moving, outgoing: false, moved: 3, total: 9),
    );
    await settle(tester);
    await tester.tapAt(const Offset(20, 20));
    await settle(tester);
    expect(find.text('Cancel'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await settle(tester);
    expect(backend.near.cancelled, ['q2']);
    expect(find.text('Cancel'), findsNothing);
    expect(find.textContaining('wants to send you'), findsNothing);
    // And the page under it is there to use again.
    await tester.tap(find.text('Around you'));
    await settle(tester);
    expect(find.text('Desk'), findsWidgets);
  });

  testWidgets('pairing with a code, and a room', (tester) async {
    final backend = FakeBackend();
    // Paired before pairing was end to end: its files ask first.
    final device = FakeDevice()..paired = const [Pairing('old-key', 'Red Owl')];
    await around(tester, backend, device);
    expect([for (final p in backend.near.pairs) (p.key, p.secret)], [('old-key', null)]);
    await reach(tester, find.text('Pair a device'));
    await tester.tap(find.text('Pair a device'));
    await settle(tester);
    expect(find.text('Pair again to receive from it without asking.'), findsOneWidget);
    await tester.tap(find.text('Show a pairing code'));
    expect(backend.near.said, contains('pair-start'));
    backend.near.add(NearbyEvent.pairCode, text: '604218', seconds: 300);
    await settle(tester);
    expect(find.text('Pairing code ${ltr('604218')}'), findsOneWidget);
    expect(find.textContaining('It expires in'), findsOneWidget);
    await shot(tester, 'nearby-pair');

    // The other device's code, typed in this one's own digits.
    await tester.enterText(find.byType(EditableText), '۱۲۳۴۵۶');
    await tester.pump();
    await tester.tap(find.text('Pair'));
    expect(backend.near.said, contains('pair-join 123456'));

    // Matched: the two agree on a secret, then both show a code to compare.
    backend.near.add(NearbyEvent.pairCheck, text: '', name: 'Red Owl');
    await settle(tester);
    expect(find.text('Connecting…'), findsOneWidget);
    expect(find.byType(EditableText), findsNothing);
    backend.near.add(NearbyEvent.pairCheck, text: '420 724', name: 'Red Owl');
    await settle(tester);
    expect(find.text('420 724'), findsOneWidget);
    expect(find.textContaining('show the same code?'), findsOneWidget);
    await shot(tester, 'nearby-pair-check');
    // Cancelled on the other device: it says so, and nothing is paired.
    backend.near.add(NearbyEvent.pairEnded, text: 'cancelled');
    await settle(tester);
    expect(find.text('Pairing was cancelled on the other device.'), findsOneWidget);
    expect(find.text('420 724'), findsNothing);
    expect(device.paired.length, 1);

    // Again; cancelled here, the other device is told.
    await tester.enterText(find.byType(EditableText), '123456');
    await tester.pump();
    await tester.tap(find.text('Pair'));
    backend.near.add(NearbyEvent.pairCheck, text: '420 724', name: 'Red Owl');
    await settle(tester);
    expect(find.text('Pairing was cancelled on the other device.'), findsNothing);
    backend.near.said.clear();
    await tester.tap(find.text('Cancel'));
    await settle(tester);
    expect(backend.near.said, ['pair-cancel']);
    expect(find.text('420 724'), findsNothing);

    // Again, and confirmed on both.
    await tester.enterText(find.byType(EditableText), '123456');
    await tester.pump();
    await tester.tap(find.text('Pair'));
    backend.near.add(NearbyEvent.pairCheck, text: '420 724', name: 'Red Owl');
    await settle(tester);
    await tester.tap(find.text('Pair'));
    await settle(tester);
    expect(backend.near.said, contains('pair-confirm'));
    expect(find.text('Tap Pair on ${isolate('Red Owl')} too.'), findsOneWidget);
    final secret = base64Url.encode(List.filled(32, 7)).replaceAll('=', '');
    backend.near.add(NearbyEvent.paired, text: 'key-1', name: 'Red Owl', secret: secret);
    await settle(tester);
    expect(find.textContaining('Paired with'), findsOneWidget);
    // Paired, and the way to pair another device is still there.
    expect(find.text('Show a pairing code'), findsOneWidget);
    // In place of the old one with that name; kept with its secret, and the core told.
    expect([for (final p in device.paired) (p.key, p.name, p.secret)], [('key-1', 'Red Owl', secret)]);
    expect([for (final p in backend.near.pairs) (p.key, p.secret)], [('key-1', secret)]);
    expect(find.text('Pair again to receive from it without asking.'), findsNothing);

    // Opened again: what was said last time is over.
    backend.near.add(NearbyEvent.pairEnded, text: 'failed');
    await settle(tester);
    expect(find.text('Pairing didn’t finish. Try again.'), findsOneWidget);
    await tester.tapAt(const Offset(10, 10));
    await settle(tester);
    await reach(tester, find.text('Pair a device'));
    await tester.tap(find.text('Pair a device'));
    await settle(tester);
    expect(find.textContaining('Paired with'), findsNothing);
    expect(find.text('Pairing didn’t finish. Try again.'), findsNothing);
    expect(find.text('Show a pairing code'), findsOneWidget);
    await tester.tap(find.text('Unpair'));
    await settle(tester);
    expect(device.paired, isEmpty);
    expect(backend.near.said, contains('pair-keys '));
    await tester.tapAt(const Offset(10, 10));
    await settle(tester);

    await tester.tap(find.text('Temporary room'));
    await settle(tester);
    await tester.tap(find.text('Create a room'));
    expect(backend.near.said, contains('room-create'));
    backend.near.add(NearbyEvent.room, text: '4821');
    await settle(tester);
    expect(find.text('Room 4821'), findsWidgets);
    expect(find.textContaining('Anyone who enters this code'), findsOneWidget);
    await tester.tap(find.text('Leave room'));
    expect(backend.near.said, contains('room-leave'));
  });

  testWidgets('with a keyboard: Enter accepts what’s offered, Escape declines it', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..desktop = true;
    await pumpApp(tester, backend: backend, device: device);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk]);
    await settle(tester);
    const one = [OfferedFile(name: 'a.zip', size: 9, mime: '')];
    backend.near.add(NearbyEvent.request, request: request('k1', files: one, code: '111 111'));
    await settle(tester);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await settle(tester);
    expect(backend.near.declined, ['k1']);
    expect(find.text('111 111'), findsNothing);

    // A button with the focus does its own thing with Enter: Decline declines.
    backend.near.add(NearbyEvent.request, request: request('k2', files: one, code: '222 222'));
    await settle(tester);
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await settle(tester);
    expect(FocusManager.instance.primaryFocus?.context?.findAncestorWidgetOfExactType<Pill>()?.label, 'Decline');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await settle(tester);
    expect(backend.near.declined, ['k1', 'k2']);

    backend.near.add(NearbyEvent.request, request: request('k3', files: one, code: '333 333'));
    await settle(tester);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await settle(tester);
    expect(backend.near.accepted.keys, ['k3']);
    expect(find.text('Cancel'), findsOneWidget);
  });

  testWidgets('on a TV: Around you first, a remote to answer, what arrived to open, and what to send from it', (
    tester,
  ) async {
    final backend = FakeBackend();
    final device = FakeDevice()
      ..tv = true
      ..receivedFiles = [
        ReceivedFile('/storage/Download/yourfile.here/beach.jpg', 'beach.jpg', 2048, DateTime(2026, 12, 3)),
        ReceivedFile('/storage/Download/yourfile.here/Trip/clip.mp4', 'Trip/clip.mp4', 4096, DateTime(2026, 12, 2)),
      ];
    // A TV's screen: wide, 1920 by 1080.
    await pumpApp(tester, backend: backend, device: device, size: const Size(1920, 1080));
    await settle(tester);
    expect(tester.widget<NavigationBar>(find.byType(NavigationBar)).selectedIndex, 1);
    expect(backend.near.kind, 'desktop');
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [phone]);
    await settle(tester);
    await shot(tester, 'tv-around');

    // The remote's middle button takes what's offered.
    const one = [OfferedFile(name: 'beach.jpg', size: 2048, mime: 'image/jpeg')];
    backend.near.add(NearbyEvent.request, request: request('t1', files: one));
    await settle(tester);
    await tester.sendKeyEvent(LogicalKeyboardKey.select);
    await settle(tester);
    expect(backend.near.accepted.keys, ['t1']);
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('t1', phase: TransferPhase.done, outgoing: false, moved: 2048, total: 2048),
    );
    backend.near.add(NearbyEvent.saved, text: 't1', saved: ['/storage/Download/yourfile.here/beach.jpg']);
    await settle(tester);
    // It opens, here; a TV has nowhere to share it to.
    expect(find.text('Share'), findsNothing);
    await shot(tester, 'tv-received');
    await tester.tap(find.text('Open'));
    await settle(tester);
    expect(device.openedFiles, ['/storage/Download/yourfile.here/beach.jpg']);
    await tester.tap(find.text('Close'));
    await settle(tester);

    // What to send comes from what it received: the device's row, under the radar.
    await tester.drag(find.byType(Scrollable).first, const Offset(0, -300));
    await settle(tester);
    await tester.tap(row('Red Owl'));
    await settle(tester);
    expect(find.text('Choose from what you received'), findsOneWidget);
    await tester.tap(find.text(isolate('Trip/clip.mp4')));
    await settle(tester);
    await shot(tester, 'tv-pick');
    await tester.tap(find.text('Send 1 file'));
    await settle(tester);
    final (to, items, _) = backend.near.sent['sid1']!;
    expect(to, 'd2');
    expect([for (final item in items) item.path], ['/storage/Download/yourfile.here/Trip/clip.mp4']);

    // Sending by link has nothing to scan with: a TV has no camera.
    await tester.tap(find.text('Send by link'));
    await settle(tester);
    expect(find.byTooltip('Scan QR'), findsNothing);
  });

  testWidgets('not enough room on this device: turned down, and it says why', (tester) async {
    final backend = FakeBackend()..freeSpace = 1000;
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk, phone]);
    await settle(tester);
    const big = [OfferedFile(name: 'film.mkv', size: 4096, mime: '')];
    backend.near.add(NearbyEvent.request, request: request('r1', files: big));
    await settle(tester);
    await tester.tap(find.text('Accept'));
    await settle(tester);
    expect(backend.near.accepted, isEmpty);
    expect(backend.near.declined, ['r1']);
    expect(find.text('There isn’t enough free space on this device.'), findsOneWidget);
    await tester.tap(find.text('Close'));
    await settle(tester);

    // From a paired device, taken without asking: the same.
    backend.near.add(NearbyEvent.request, request: request('r2', files: big, paired: true));
    await settle(tester);
    expect(backend.near.accepted, isEmpty);
    expect(backend.near.declined, ['r1', 'r2']);
    expect(find.text('There isn’t enough free space on this device.'), findsOneWidget);
    expect(device.busyCalls, isEmpty);
  });

  testWidgets('a paired device’s files are saved without asking, unless that’s turned off', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [phone]);
    await settle(tester);
    const one = [OfferedFile(name: 'a.zip', size: 9, mime: '')];
    backend.near.add(NearbyEvent.request, request: request('p1', files: one, paired: true));
    await settle(tester);
    // No code to compare and nothing to answer: it's being saved, and on a
    // computer in the background the window would show.
    expect(backend.near.accepted, {'p1': '/storage/Download/yourfile.here'});
    expect(device.desktopCalls, ['attention']);
    expect(find.textContaining('Receiving from'), findsOneWidget);
    expect(find.text('482 913'), findsNothing);
    expect(find.text('Accept'), findsNothing);
    expect(find.text('Cancel'), findsOneWidget);
    await shot(tester, 'nearby-paired-saving');
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('p1', phase: TransferPhase.done, outgoing: false, moved: 9, total: 9),
    );
    await settle(tester);
    expect(find.text('Your file is here.'), findsOneWidget);
    // Taken without asking: it sounds once it's here, not before.
    expect(device.chimed, [Chime.done]);
    // Said again (the same transfer): once is enough.
    backend.near.add(
      NearbyEvent.transfer,
      transfer: transferState('p1', phase: TransferPhase.done, outgoing: false, moved: 9, total: 9),
    );
    await settle(tester);
    expect(device.chimed, [Chime.done]);
    await tester.tap(find.text('Close'));
    await settle(tester);

    // One that isn't from a paired device still asks, and sounds when it does.
    backend.near.add(NearbyEvent.request, request: request('p2', files: one));
    await settle(tester);
    expect(find.text('482 913'), findsOneWidget);
    expect(device.chimed, [Chime.done, Chime.offer]);
    await tester.tap(find.text('Decline'));
    await settle(tester);

    // Sound and vibration off on This device: quiet.
    await tester.tap(find.text('This device'));
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Sound and vibration'), 200);
    expect(find.text('When something is offered to this device, and when a transfer is done.'), findsOneWidget);
    await tester.tap(find.text('Sound and vibration'));
    await settle(tester);
    expect(device.sounds, false);
    backend.near.add(NearbyEvent.request, request: request('p4', files: one));
    await settle(tester);
    expect(device.chimed, [Chime.done, Chime.offer]);
    await tester.tap(find.text('Decline'));
    await settle(tester);
    await tester.tap(find.text('Sound and vibration'));
    await settle(tester);
    expect(device.sounds, true);
    await tester.tap(find.text('Around you'));
    await settle(tester);

    // Turned off on This device, which also shows this device's address: a
    // paired device asks too.
    await tester.tap(find.text('This device'));
    await settle(tester);
    expect(find.text('Address on this network'), findsOneWidget);
    expect(find.text('192.168.1.5'), findsOneWidget);
    await tester.scrollUntilVisible(find.text('Accept from paired devices without asking'), 200);
    await tester.tap(find.text('Accept from paired devices without asking'));
    await settle(tester);
    expect(device.acceptPaired, false);
    backend.near.add(NearbyEvent.request, request: request('p3', files: one, paired: true));
    await settle(tester);
    expect(find.text('482 913'), findsOneWidget);
    expect(backend.near.accepted.keys, ['p1']);
  });

  testWidgets('a device by its address: found, kept for next time, and forgotten', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..foundAt = ['10.0.0.7'];
    await around(tester, backend, device);
    // The addresses found before are asked at again as soon as it's running.
    expect(backend.near.said, contains('ask-at 10.0.0.7'));
    await reach(tester, find.text('Add a device by address'));
    await tester.tap(find.text('Add a device by address'));
    await settle(tester);
    expect(find.text('This device’s address: ${ltr('192.168.1.5')}'), findsOneWidget);
    expect(find.text('10.0.0.7'), findsOneWidget);

    // Nothing there: it says so in plain words.
    backend.near.findProblem = AddressProblem.noAnswer;
    await tester.enterText(find.byType(EditableText), '192.168.1.40');
    await tester.pump();
    await tester.tap(find.text('Find'));
    await settle(tester);
    expect(find.textContaining('Nothing answered there.'), findsOneWidget);
    await shot(tester, 'nearby-address');

    // Typed in Persian digits: found, kept, and the sheet goes.
    backend.near.findProblem = null;
    await tester.enterText(find.byType(EditableText), '۱۹۲٫۱۶۸٫۱٫۲۰');
    await tester.pump();
    await tester.tap(find.text('Find'));
    await settle(tester);
    expect(backend.near.said, contains('find ۱۹۲٫۱۶۸٫۱٫۲۰'));
    expect(find.text('Found ${isolate('Attic PC')}.'), findsOneWidget);
    expect(device.foundAt, ['192.168.1.20', '10.0.0.7']);

    // One found before, forgotten: it's no longer asked at.
    await tester.tap(find.text('Add a device by address'));
    await settle(tester);
    await tester.tap(find.byTooltip('Forget').last);
    await settle(tester);
    expect(device.foundAt, ['192.168.1.20']);
    expect(backend.near.said.last, 'ask-at 192.168.1.20');
  });

  testWidgets('connect offline with no Wi-Fi to share: a hotspot of this phone’s own', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..hotspotProblem = HotspotProblem.location;
    await around(tester, backend, device);
    await tester.scrollUntilVisible(find.text('Connect offline'), 200);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    expect(find.text('No Wi-Fi to share?'), findsOneWidget);

    // Android wants Location on first; then it's made.
    await tester.tap(find.text('Make a hotspot'));
    await settle(tester);
    expect(find.textContaining('Turn on Location'), findsOneWidget);
    expect(device.hotspotOn, isFalse);
    device.hotspotProblem = null;
    await tester.tap(find.text('Try again'));
    await settle(tester);
    expect(device.hotspotOn, isTrue);
    expect(find.text('AndroidShare_4821'), findsOneWidget);
    expect(find.text('k7;mq"2x'), findsOneWidget);
    // The code a camera joins it by, with what would end a field kept apart.
    expect(tester.widget<QrView>(find.byType(QrView)).text, r'WIFI:T:WPA;S:AndroidShare_4821;P:k7\;mq\"2x;;');
    await shot(tester, 'hotspot');
    await tester.tap(find.byTooltip('Copy password'));
    expect(device.copied, 'k7;mq"2x');
    await tester.pump(const Duration(seconds: 3));

    // Back on Connect offline it says it's on, and leads back to how it's joined.
    await tester.scrollUntilVisible(find.text('Done'), 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.text('Done'));
    await settle(tester);
    expect(find.textContaining('Hotspot on:'), findsOneWidget);
    expect(find.text('Make a hotspot'), findsNothing);
    await shot(tester, 'offline-hotspot-on');

    // The phone ends it by itself (Wi-Fi turned off, say).
    device.hotspotGone.add(null);
    await settle(tester);
    expect(find.text('Make a hotspot'), findsOneWidget);

    // Made again, then turned off from its page.
    await tester.tap(find.text('Make a hotspot'));
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Turn off the hotspot'), 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.text('Turn off the hotspot'));
    await settle(tester);
    expect(device.hotspotOn, isFalse);
    expect(find.text('Make a hotspot'), findsOneWidget);

    // A device that can't make one (a computer) isn't offered it.
    device.canMakeHotspot = false;
    await tester.tap(find.byTooltip('Back'));
    await settle(tester);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    expect(find.text('Start here on one device'), findsOneWidget);
    expect(find.text('No Wi-Fi to share?'), findsNothing);
  });

  testWidgets('a computer that can make a hotspot offers it in its own words', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()
      ..desktop = true
      ..hotspotProblem = HotspotProblem.unavailable;
    await around(tester, backend, device);
    await tester.scrollUntilVisible(find.text('Connect offline'), 200);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    expect(find.textContaining('This computer can make a hotspot'), findsOneWidget);
    // Its Wi-Fi can't: it says so, and nothing is on.
    await tester.tap(find.text('Make a hotspot'));
    await settle(tester);
    expect(find.textContaining('This computer couldn’t make a hotspot'), findsOneWidget);
    expect(device.hotspotOn, isFalse);
  });

  testWidgets('connect offline: this device shows its code and scans the reply', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await around(tester, backend, device);
    await tester.scrollUntilVisible(find.text('Connect offline'), 200);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    expect(find.text('Start here on one device'), findsOneWidget);
    await shot(tester, 'offline-start');

    await tester.tap(find.text('Show my code'));
    await settle(tester);
    expect(find.text('Your code'), findsOneWidget);
    expect(find.textContaining('then Scan a code'), findsOneWidget);
    await shot(tester, 'offline-code');

    // A code that isn't the other device's reply, then the reply.
    backend.offline!.answerProblem = OfflineProblem.isInvite;
    device.scans = 'YF1|o|theirs';
    await tester.tap(find.text('Scan their code'));
    await settle(tester);
    expect(find.textContaining('Both devices are showing their own code'), findsOneWidget);
    backend.offline!.answerProblem = null;
    device.scans = 'YF1|a|their-reply';
    await tester.tap(find.text('Scan their code'));
    await settle(tester);
    expect(backend.offline!.answered, 'YF1|a|their-reply');
    expect(find.text('Linking the two devices over your network…'), findsOneWidget);

    backend.offline!.add(OfflineEvent.open);
    backend.offline!.add(OfflineEvent.hello, name: 'Laptop', device: 'desktop');
    await settle(tester);
    expect(find.textContaining('Connected to'), findsOneWidget);
    await shot(tester, 'offline-connected');
    await tester.tap(find.text('Done'));
    await settle(tester);

    // It's a device to send to now, like the others: in sight, however far
    // down the page was scrolled to reach Connect offline.
    expect(onRadar('Laptop').hitTestable(), findsOneWidget);
    expect(find.text('Computer · Connected offline'), findsOneWidget);
    device.picks = ['/photos/a.jpg'];
    await tester.tap(row('Laptop'));
    await settle(tester);
    expect(backend.offline!.sent.single.$1.single.path, '/photos/a.jpg');
    backend.offline!.add(OfflineEvent.transfer, transfer: transferState('off1', phase: TransferPhase.waiting, code: '111 222'));
    await settle(tester);
    expect(find.text('Waiting for them to accept, code ${ltr('111 222')}'), findsOneWidget);

    // And when it goes, it's gone from the list.
    backend.offline!.add(OfflineEvent.closed);
    await settle(tester);
    expect(find.text('Laptop'), findsNothing);
  });

  testWidgets('connected through this phone’s hotspot with nobody in sight: the device is in sight on Around you', (
    tester,
  ) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.text('Around you'));
    await settle(tester);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    await settle(tester);
    expect(find.text('Nobody here yet'), findsOneWidget);

    // Down the page to Connect offline, a hotspot, then the two codes.
    await reach(tester, find.text('Connect offline'));
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    await tester.tap(find.text('Make a hotspot'));
    await settle(tester);
    expect(device.hotspotOn, isTrue);
    await tester.scrollUntilVisible(find.text('Done'), 200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.text('Done'));
    await settle(tester);
    await tester.tap(find.text('Show my code'));
    await settle(tester);
    device.scans = 'YF1|a|their-reply';
    await tester.tap(find.text('Scan their code'));
    await settle(tester);
    backend.offline!.add(OfflineEvent.open);
    backend.offline!.add(OfflineEvent.hello, name: 'Pocket', device: 'mobile', platform: 'iphone');
    await settle(tester);
    await tester.tap(find.text('Done'));
    await settle(tester);

    // Back on Around you, it's on the radar and in the list, with no scrolling
    // back up (or going to another section and back) to see it.
    await shot(tester, 'offline-back');
    expect(onRadar('Pocket').hitTestable(), findsOneWidget);
    expect(find.text('iPhone · Connected offline').hitTestable(), findsOneWidget);
  });

  testWidgets('the first device in sight brings the page back up to it; one more joining a list leaves it be', (
    tester,
  ) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.text('Around you'));
    await settle(tester);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    await settle(tester);

    // Down at the other ways to send, nobody in sight yet: then someone is.
    await reach(tester, find.text('Add a device by address'));
    expect(find.byType(Radar).hitTestable(), findsNothing);
    backend.near.add(NearbyEvent.devices, devices: [desk]);
    await settle(tester);
    expect(onRadar('Desk').hitTestable(), findsOneWidget);

    // A second device joining doesn't move the page from where it was scrolled to.
    await reach(tester, find.text('Add a device by address'));
    backend.near.add(NearbyEvent.devices, devices: [desk, phone]);
    await settle(tester);
    expect(find.text('Add a device by address').hitTestable(), findsOneWidget);
    expect(onRadar('Red Owl').hitTestable(), findsNothing);

    // One that came while a sheet was open over the page is in sight once it's closed.
    await tester.tap(find.text('Add a device by address'));
    await settle(tester);
    backend.near.add(
      NearbyEvent.devices,
      devices: const [
        desk,
        phone,
        NearbyDevice(id: 'd3', name: 'Attic PC', device: 'desktop', platform: 'windows', via: ['network'], room: ''),
      ],
    );
    await settle(tester);
    await tester.tapAt(const Offset(10, 10));
    await settle(tester);
    expect(onRadar('Attic PC').hitTestable(), findsOneWidget);
  });

  testWidgets('connect offline: this device scans first and shows its reply', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await around(tester, backend, device);
    await tester.scrollUntilVisible(find.text('Connect offline'), 200);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);

    backend.offlineProblem = OfflineProblem.isAnswer;
    device.scans = 'YF1|a|a-reply';
    await tester.tap(find.text('Scan a code'));
    await settle(tester);
    expect(find.textContaining('That code is a reply meant for another device'), findsOneWidget);

    backend.offlineProblem = null;
    device.scans = 'YF1|o|their-invitation';
    await tester.tap(find.text('Scan a code'));
    await settle(tester);
    expect(backend.joined, 'YF1|o|their-invitation');
    expect(find.text('Your reply code'), findsOneWidget);
    expect(find.text('Waiting for the other device to scan this…'), findsOneWidget);
    await shot(tester, 'offline-reply');

    // Left before it connected: the connection is let go.
    await tester.pageBack();
    await settle(tester);
    expect(backend.offline!.closed, isTrue);
  });

  testWidgets('what the app is handed: a link opens, a shared text goes to a device nearby', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..openedWith = const Incoming(link: link);
    await pumpApp(tester, backend: backend, device: device);
    await settle(tester);
    // Opened with a link that was tapped: it's being received.
    expect(backend.opened, link);
    expect(find.text('Looking for your file…'), findsOneWidget);
    await tester.pageBack();
    await settle(tester);

    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk]);
    device.handed.add(const Incoming(text: 'see you at 8'));
    await settle(tester);
    expect(find.text('Make a link'), findsOneWidget);
    await shot(tester, 'shared-to');
    await tester.tap(find.text('Send to devices nearby'));
    await settle(tester);
    expect(find.text('Your shared text is ready. Choose a device and tap Message.'), findsOneWidget);
    await tester.tap(find.byTooltip('Send a message to Desk'));
    await settle(tester);
    // The text is in the sheet, ready to go.
    expect(find.text('see you at 8'), findsOneWidget);
    await tester.tap(find.text('Send'));
    await settle(tester);
    expect(backend.near.sent['sid1']!.$3, 'see you at 8');
    expect(find.text('Your shared text is ready. Choose a device and tap Message.'), findsNothing);

    // Files another app shared, as a link.
    device.handed.add(Incoming(items: [itemAt('/cache/report.pdf')]));
    await settle(tester);
    expect(find.text('1 file'), findsOneWidget);
    await tester.tap(find.text('Make a link'));
    await settle(tester);
    expect(backend.sharedPaths, ['/cache/report.pdf']);
  });

  testWidgets('don’t see a device? what to check, with a way to each fix', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await around(tester, backend, device);
    await tester.scrollUntilVisible(find.text('Don’t see a device?'), 200);
    await tester.tap(find.text('Don’t see a device?'));
    await settle(tester);
    expect(find.text('On the same Wi-Fi?'), findsOneWidget);
    await shot(tester, 'nearby-help');
    await tester.tap(find.text('Wi-Fi settings'));
    expect(device.opened, ['wifi-settings']);
    // A fix that's on Around you closes the help and opens it there.
    await tester.scrollUntilVisible(find.text('Add a device by address'), 200);
    await tester.tap(find.text('Add a device by address'));
    await settle(tester);
    expect(find.text('This device’s address: ${ltr('192.168.1.5')}'), findsOneWidget);
    await tester.tapAt(const Offset(10, 10));
    await settle(tester);

    await tester.scrollUntilVisible(find.text('Don’t see a device?'), -200);
    await tester.tap(find.text('Don’t see a device?'));
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Connect offline'), 200);
    await tester.drag(find.byType(Scrollable).first, const Offset(0, -300));
    await settle(tester);
    await tester.tap(find.text('Connect offline'));
    await settle(tester);
    expect(find.text('Start here on one device'), findsOneWidget);
  });

  testWidgets('opened from the Quick Settings tile: Around you', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..openedWith = const Incoming(nearby: true);
    await pumpApp(tester, backend: backend, device: device);
    await settle(tester);
    expect(find.text('Other ways to send'), findsOneWidget);
    // And again while the app is open, from another section.
    await tester.tap(find.text('This device'));
    await settle(tester);
    device.handed.add(const Incoming(nearby: true));
    await settle(tester);
    expect(find.text('Other ways to send'), findsOneWidget);
  });

  testWidgets('scanning a link’s QR code from the first screen', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..scans = 'YF1|o|not-a-link';
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.byTooltip('Scan QR'));
    await settle(tester);
    expect(find.textContaining('That’s a Connect offline code'), findsOneWidget);
    device.scans = link;
    await tester.tap(find.byTooltip('Scan QR'));
    await settle(tester);
    expect(backend.opened, link);
  });

  testWidgets('around you in Persian, right to left, in the dark', (tester) async {
    useLanguage('fa');
    final backend = FakeBackend();
    final device = FakeDevice()..savedName = 'سمور آرام';
    await pumpApp(tester, backend: backend, device: device, brightness: Brightness.dark);
    await tester.tap(find.text(t('Around you')));
    await settle(tester);
    backend.near.add(NearbyEvent.status, status: NearbyStatus.online);
    backend.near.add(NearbyEvent.devices, devices: [desk, phone]);
    backend.near.add(
      NearbyEvent.request,
      request: request('r1', files: const [OfferedFile(name: 'گزارش.pdf', size: 2097152, mime: '')]),
    );
    await settle(tester);
    expect(find.text(t('Accept')), findsOneWidget);
    // The code stays in digits both people can read aloud.
    expect(find.textContaining('482 913'), findsOneWidget);
    await shot(tester, 'nearby-fa-dark');
  });
}

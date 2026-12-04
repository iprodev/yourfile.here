// History, with a fake core behind it: what the list shows under each day,
// an entry in full, clearing it, and turning it off in This device.
//
//   YOURFILE_SHOTS=/tmp/shots flutter test test/history_test.dart   also saves each as a PNG
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/format.dart';
import 'package:yourfile/src/history.dart';

import 'fakes.dart';

Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

/// What a device kept: a photo sent a moment ago, a folder received today,
/// a link and a message from yesterday, and a video from last week.
List<Object?> kept() {
  final now = DateTime.now();
  final noon = DateTime(now.year, now.month, now.day, 12);
  Map<String, Object?> entry(Duration ago, bool sent, {String? peer, List<String> names = const [], int? files, int bytes = 0, bool text = false, List<String> saved = const []}) =>
      HistoryEntry(
        at: noon.subtract(ago),
        sent: sent,
        peer: peer,
        names: names,
        files: files ?? names.length,
        bytes: bytes,
        text: text,
        saved: saved,
      ).toJson();
  return [
    entry(Duration.zero, true, peer: 'Red Owl', names: ['IMG_2041.jpg'], bytes: 2516582),
    entry(
      const Duration(minutes: 5),
      false,
      peer: 'Desk',
      names: ['Trip/Day 1/beach.raw', 'Trip/Day 1/sunset.raw', 'Trip/notes.txt'],
      files: 12,
      bytes: 155189248,
      saved: ['/storage/Download/yourfile.here/Trip/Day 1/beach.raw', '/storage/Download/yourfile.here/Trip/notes.txt'],
    ),
    entry(const Duration(days: 1), true, names: ['report-final.pdf'], bytes: 901120),
    entry(const Duration(days: 1, minutes: 30), false, peer: 'Desk', text: true),
    entry(const Duration(days: 9), false, names: ['video.mp4'], bytes: 1551892480, saved: ['/storage/Download/yourfile.here/video.mp4']),
  ];
}

void main() {
  setUpAll(loadFonts);
  setUp(() => useLanguage('en'));

  testWidgets('what was sent and received, under its day, and one in full', (tester) async {
    final device = FakeDevice()..keptHistory = kept();
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.tap(find.byTooltip('History'));
    await settle(tester);
    expect(find.text('Today'), findsOneWidget);
    expect(find.text('Yesterday'), findsOneWidget);
    expect(find.text(isolate('IMG_2041.jpg')), findsOneWidget);
    expect(find.text('Sent to ${isolate('Red Owl')}'), findsOneWidget);
    expect(find.text('12 files'), findsOneWidget);
    expect(find.text('Received from ${isolate('Desk')}'), findsNWidgets(2));
    expect(find.text('Sent by link'), findsOneWidget);
    expect(find.text('Text'), findsOneWidget);
    await shot(tester, 'history');

    // Several files: their names, and the way to the ones still there.
    device.gone.add('/storage/Download/yourfile.here/Trip/notes.txt');
    await tester.tap(find.text('12 files'));
    await settle(tester);
    expect(find.text(isolate('Trip/Day 1/sunset.raw')), findsOneWidget);
    expect(find.text('and 9 more'), findsOneWidget);
    await shot(tester, 'history-entry');
    await tester.tap(find.text('Share'));
    expect(device.sharedFiles, ['/storage/Download/yourfile.here/Trip/Day 1/beach.raw']);
    await tester.tapAt(const Offset(20, 20));
    await settle(tester);

    // What was sent has nothing more to show.
    await tester.tap(find.text(isolate('IMG_2041.jpg')));
    await settle(tester);
    expect(find.text('Share'), findsNothing);

    await tester.scrollUntilVisible(find.text('Clear history'), 200, scrollable: find.byType(Scrollable).first);
    expect(find.text('Received by link'), findsOneWidget);
    await tester.tap(find.text('Clear history'));
    await settle(tester);
    expect(find.textContaining('Nothing here yet.'), findsOneWidget);
    expect(device.keptHistory, isEmpty);
    await shot(tester, 'history-empty');
  });

  testWidgets('turned off in This device: cleared, nothing more kept, and it says where to turn it on', (tester) async {
    final device = FakeDevice()..keptHistory = kept();
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.tap(find.text('This device'));
    await settle(tester);
    await tester.scrollUntilVisible(find.text('Keep a history'), 200, scrollable: find.byType(Scrollable).first);
    await shot(tester, 'history-setting');
    await tester.tap(find.text('Keep a history'));
    await settle(tester);
    expect(device.historyOn, isFalse);
    expect(device.keptHistory, isEmpty);

    // The button is on every section, at its top.
    await tester.scrollUntilVisible(find.byTooltip('History'), -200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.byTooltip('History'));
    await settle(tester);
    expect(find.textContaining('History is off.'), findsOneWidget);
    expect(find.text('Clear history'), findsNothing);
    await tester.tap(find.byTooltip('Back'));
    await settle(tester);

    await tester.scrollUntilVisible(find.text('Keep a history'), 200, scrollable: find.byType(Scrollable).first);
    // Up from under the tab bar, where scrolling may have stopped.
    await tester.ensureVisible(find.text('Keep a history'));
    await settle(tester);
    await tester.tap(find.text('Keep a history'));
    await settle(tester);
    expect(device.historyOn, isTrue);
    await tester.scrollUntilVisible(find.byTooltip('History'), -200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.byTooltip('History'));
    await settle(tester);
    expect(find.textContaining('Nothing here yet.'), findsOneWidget);
  });

  testWidgets('history in Persian, right to left, in the dark', (tester) async {
    useLanguage('fa');
    final device = FakeDevice()..keptHistory = kept();
    await pumpApp(tester, backend: FakeBackend(), device: device, brightness: Brightness.dark);
    await tester.tap(find.byTooltip('تاریخچه'));
    await settle(tester);
    expect(find.text('امروز'), findsOneWidget);
    expect(find.text('با لینک فرستاده شد'), findsOneWidget);
    await shot(tester, 'fa-history-dark');
  });
}

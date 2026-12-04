// The screens, with a fake core behind them: what each shows, and what its
// buttons ask of the core and the device.
//
//   YOURFILE_SHOTS=/tmp/shots flutter test test/screens_test.dart   also saves each as a PNG
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/pages/receive.dart';
import 'package:yourfile/src/pages/share.dart';
import 'package:yourfile/src/widgets.dart';

import 'fakes.dart';

const link = 'https://yourfile.here/a8d6w#EBESExQVFhcYGRobHB0eHw';

/// Lets sheets and screens finish moving. (Not pumpAndSettle: a spinner never settles.)
Future<void> settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  setUpAll(loadFonts);
  setUp(() => useLanguage('en'));

  testWidgets('home: choosing files opens a link for them', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..picks = ['/cache/Trip photos.zip'];
    await pumpApp(tester, backend: backend, device: device);
    expect(find.text('Your file.'), findsOneWidget);
    expect(find.text('Here.'), findsOneWidget);
    expect(find.text('How it works'), findsOneWidget);
    await shot(tester, 'home');

    await tester.tap(find.text('Choose files'));
    await settle(tester);
    expect(backend.sharedPaths, ['/cache/Trip photos.zip']);
    expect(find.text('Creating your link…'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    await shot(tester, 'share-creating');

    backend.sharing!.link(link);
    await settle(tester);
    expect(find.text('Your link is live'), findsOneWidget);
    expect(find.text('3.2'), findsNothing); // the size is one text with its unit
    expect(find.textContaining('Trip photos.zip'), findsOneWidget);
    expect(find.text('No one has opened the link yet.'), findsOneWidget);
    await shot(tester, 'share-live');

    await tester.tap(find.text('Copy link'));
    await tester.pump();
    expect(device.copied, link);
    await tester.tap(find.text('Share link'));
    expect(device.sharedText, link);
    await tester.pump(const Duration(seconds: 3));
    await settle(tester);

    backend.sharing!.recipient('p1', RecipientPhase.connecting);
    backend.sharing!.recipient('p2', RecipientPhase.waiting);
    await tester.pump();
    expect(find.text('2 opened the link'), findsOneWidget);
    expect(find.text('Connected, waiting for them to save'), findsOneWidget);
    backend.sharing!.recipient('p1', RecipientPhase.sending, confirmed: 1258291);
    backend.sharing!.recipient('p2', RecipientPhase.delivered, confirmed: 3355443);
    await tester.pump();
    expect(find.textContaining('Sending 37%, 1.2 MB of 3.2 MB'), findsOneWidget);
    expect(find.text('Delivered'), findsOneWidget);
    await shot(tester, 'share-recipients');
    // The one that got all of it is in the history, once, however often it's said.
    backend.sharing!.recipient('p2', RecipientPhase.delivered, confirmed: 3355443);
    await tester.pump();
    expect(device.keptHistory, [
      {'at': isA<int>(), 'sent': true, 'names': ['Trip photos.zip'], 'files': 1, 'bytes': 3355443},
    ]);

    await tester.tap(find.text('QR code'));
    await settle(tester);
    expect(find.text('Scan to get the files'), findsOneWidget);
    expect(find.byType(QrView), findsOneWidget);
    await shot(tester, 'share-qr');
    await tester.tap(find.text('Done'));
    await settle(tester);

    // Stop sharing leaves the screen, and leaving ends the link.
    await tester.tap(find.text('Stop sharing'));
    await settle(tester);
    expect(backend.sharing!.stopped, isTrue);
    expect(find.text('Your file.'), findsOneWidget);
  });

  testWidgets('home: a text makes a link too', (tester) async {
    final backend = FakeBackend();
    await pumpApp(tester, backend: backend, device: FakeDevice());
    await tester.tap(find.text('Text'));
    await settle(tester);
    expect(find.text('Send text by link'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'The Wi-Fi password is 7f3a-91.');
    await tester.pump();
    await shot(tester, 'text-sheet');
    await tester.tap(find.text('Make a link'));
    await settle(tester);
    expect(backend.sharedText, 'The Wi-Fi password is 7f3a-91.');
    backend.sharing!.link(link);
    await settle(tester);
    expect(find.textContaining('can read the text'), findsOneWidget);
    await shot(tester, 'share-text');
  });

  testWidgets('home: a pasted link is checked, then opened', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..clipboard = 'a shopping list';
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.text('Open a link'));
    await settle(tester);
    await tester.tap(find.text('Paste'));
    await tester.pump();
    await tester.tap(find.text('Open'));
    await tester.pump();
    expect(find.text('That isn’t a yourfile.here link.'), findsOneWidget);
    await shot(tester, 'link-sheet-wrong');

    device.clipboard = ' $link\n';
    await tester.tap(find.text('Paste'));
    await tester.pump();
    await tester.tap(find.text('Open'));
    await settle(tester);
    expect(backend.opened, link);
    expect(find.text('Looking for your file…'), findsOneWidget);
  });

  testWidgets('receive: an offer, saving, and where it went', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice();
    await pumpApp(tester, backend: backend, device: device, home: const ReceivePage(link: link));
    expect(find.text('Looking for your file…'), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 400));
    await shot(tester, 'receive-connecting');
    backend.receiving!.send(ReceiveEvent.waiting, waitingFor: WaitingOn.sender);
    await tester.pump();
    expect(find.textContaining('Waiting for it to come back'), findsOneWidget);

    const files = [OfferedFile(name: 'Trip photos.zip', size: 3355443, mime: 'application/zip')];
    backend.receiving!.send(ReceiveEvent.going);
    backend.receiving!.send(ReceiveEvent.offer, files: files, total: 3355443);
    await tester.pump();
    expect(find.text('Yes, your file is here.'), findsOneWidget);
    expect(find.textContaining('Trip photos.zip'), findsOneWidget);
    expect(find.text('3.2 MB'), findsOneWidget);
    await shot(tester, 'receive-ready');

    await tester.tap(find.text('Save file'));
    await tester.pump();
    await tester.pump();
    expect(backend.receiving!.acceptedInto, '/storage/Download/yourfile.here');
    backend.receiving!.send(ReceiveEvent.progress, written: 1258291, total: 3355443);
    await tester.pump();
    expect(find.text('Saving your file…'), findsOneWidget);
    expect(find.textContaining('37%, 1.2 MB of 3.2 MB'), findsOneWidget);
    await shot(tester, 'receive-saving');

    backend.receiving!.send(ReceiveEvent.done, saved: ['/storage/Download/yourfile.here/Trip photos.zip']);
    await tester.pump();
    expect(find.text('It arrived.'), findsOneWidget);
    expect(find.textContaining('Download/yourfile.here'), findsOneWidget);
    await shot(tester, 'receive-done');
    await tester.tap(find.text('Share'));
    expect(device.sharedFiles, ['/storage/Download/yourfile.here/Trip photos.zip']);
    // And in the history, with where it went.
    expect(device.keptHistory, [
      {
        'at': isA<int>(),
        'sent': false,
        'names': ['Trip photos.zip'],
        'files': 1,
        'bytes': 3355443,
        'saved': ['/storage/Download/yourfile.here/Trip photos.zip'],
      },
    ]);
  });

  testWidgets('receive: not enough room on this device, so it’s turned down, and it says why', (tester) async {
    final backend = FakeBackend()..freeSpace = 100000;
    await pumpApp(tester, backend: backend, device: FakeDevice(), home: const ReceivePage(link: link));
    backend.receiving!.send(
      ReceiveEvent.offer,
      files: const [OfferedFile(name: 'film.mkv', size: 250000, mime: '')],
      total: 250000,
    );
    await tester.pump();
    await tester.tap(find.text('Save file'));
    await tester.pump();
    await tester.pump();
    expect(backend.receiving!.acceptedInto, isNull);
    expect(backend.receiving!.declined, isTrue);
    expect(find.text('There isn’t enough free space on this device.'), findsOneWidget);
    expect(find.text('Free some up, then open the link again.'), findsOneWidget);
  });

  testWidgets('receive: several files, a text alone, and what can go wrong', (tester) async {
    final backend = FakeBackend();
    await pumpApp(tester, backend: backend, device: FakeDevice(), home: const ReceivePage(link: link));
    backend.receiving!.send(
      ReceiveEvent.offer,
      files: const [
        OfferedFile(name: 'Trip/Day 1/beach.raw', size: 250000, mime: ''),
        OfferedFile(name: 'Trip/plan.txt', size: 900, mime: 'text/plain'),
        OfferedFile(name: 'notes.txt', size: 1500, mime: 'text/plain'),
        OfferedFile(name: 'empty.dat', size: 0, mime: ''),
      ],
      text: 'From the trip',
      total: 252400,
    );
    await tester.pump();
    expect(find.text('4 files'), findsOneWidget);
    expect(find.text('246 KB in total'), findsOneWidget);
    expect(find.text('and 1 more'), findsOneWidget);
    expect(find.text('Save 4 files'), findsOneWidget);
    expect(find.text('From the trip'), findsOneWidget);
    await shot(tester, 'receive-several');

    backend.receiving!.send(ReceiveEvent.failed, failure: ReceiveFailure.interrupted);
    await tester.pump();
    expect(find.text('The sender left before the file finished.'), findsOneWidget);
    await shot(tester, 'receive-interrupted');


    final texts = FakeBackend();
    await pumpApp(tester, backend: texts, device: FakeDevice(), home: const ReceivePage(link: '$link '));
    await tester.pump();
    final device = FakeDevice();
    await pumpApp(tester, backend: texts, device: device, home: ReceivePage(key: UniqueKey(), link: link));
    texts.receiving!.send(ReceiveEvent.offer, text: 'سلام! The Wi-Fi password is 7f3a-91.');
    texts.receiving!.send(ReceiveEvent.done);
    await tester.pump();
    expect(find.text('Your text is here.'), findsOneWidget);
    await tester.tap(find.text('Copy text'));
    await tester.pump();
    expect(device.copied, 'سلام! The Wi-Fi password is 7f3a-91.');
    await shot(tester, 'receive-text');
    await tester.pump(const Duration(seconds: 3));

    for (final (failure, title) in const [
      (ReceiveFailure.gone, 'This link is gone.'),
      (ReceiveFailure.badKey, 'This link’s key doesn’t match.'),
      (ReceiveFailure.full, 'Too many people are downloading this right now.'),
      (ReceiveFailure.limited, 'Too many links that don’t exist were opened from your network.'),
      (ReceiveFailure.failed, 'Couldn’t connect to the sender.'),
      (ReceiveFailure.folder, 'Couldn’t save the files on this device.'),
    ]) {
      final failing = FakeBackend();
      await pumpApp(tester, backend: failing, device: FakeDevice(), home: ReceivePage(key: UniqueKey(), link: link));
      failing.receiving!.send(ReceiveEvent.failed, failure: failure);
      await tester.pump();
      expect(find.text(title), findsOneWidget, reason: '$failure');
    }
    await shot(tester, 'receive-failed');
  });

  testWidgets('share: what can go wrong', (tester) async {
    final unreadable = FakeBackend()..shareProblem = ShareProblem.unreadable;
    await pumpApp(tester, backend: unreadable, device: FakeDevice(), home: SharePage(items: [itemAt('/gone')]));
    await tester.pump();
    expect(find.text('Couldn’t read those files.'), findsOneWidget);

    final refused = FakeBackend();
    await pumpApp(tester, backend: refused, device: FakeDevice(), home: SharePage(key: UniqueKey(), items: [itemAt('/a')]));
    await tester.pump();
    refused.sharing!.fail(ShareFailure.refused, 'too many open links from this network');
    await tester.pump();
    expect(find.textContaining('Too many links are open from your network'), findsOneWidget);
    await shot(tester, 'share-refused');
  });

  testWidgets('in Persian, right to left and in its own digits; in the dark too', (tester) async {
    useLanguage('fa');
    final backend = FakeBackend();
    await pumpApp(
      tester,
      backend: backend,
      device: FakeDevice()..picks = ['/cache/عکس‌های سفر.zip'],
      brightness: Brightness.dark,
    );
    expect(Directionality.of(tester.element(find.byType(Pip).first)), TextDirection.rtl);
    expect(find.text('فایل شما.'), findsOneWidget);
    await shot(tester, 'fa-home-dark');
    await tester.tap(find.text('انتخاب فایل‌ها'));
    await settle(tester);
    backend.sharing!.link(link);
    backend.sharing!.recipient('p1', RecipientPhase.sending, confirmed: 1258291);
    await settle(tester);
    expect(find.textContaining('۳۷'), findsOneWidget);
    await shot(tester, 'fa-share-dark');

    useLanguage('ckb');
    await pumpApp(tester, backend: FakeBackend(), device: FakeDevice());
    await shot(tester, 'ckb-home');
  });

  testWidgets('the language sheet switches the app and remembers the choice', (tester) async {
    final device = FakeDevice();
    await pumpApp(tester, backend: FakeBackend(), device: device);
    // In This device, from the first screen.
    await tester.tap(find.text('This device'));
    await settle(tester);
    await tester.tap(find.text('Language'));
    await settle(tester);
    expect(find.text('Automatic (English)'), findsOneWidget);
    await shot(tester, 'languages');
    // The catalogs come from the app's assets here, as they do on a device.
    await tester.runAsync(() async {
      await tester.tap(find.text('Français'));
      await Future<void>.delayed(const Duration(milliseconds: 300));
    });
    await settle(tester);
    expect(device.language, 'fr');
    expect(find.text('Langue'), findsWidgets);
    expect(find.text('Automatic (English)'), findsNothing);
  });

  testWidgets('a folder by link: everything in it, by its path there', (tester) async {
    final backend = FakeBackend();
    final device = FakeDevice()..folder = ['Trip/Day 1/beach.raw', 'Trip/plan.txt'];
    await pumpApp(tester, backend: backend, device: device);
    await tester.tap(find.text('Folder'));
    await settle(tester);
    expect(backend.sharedNames, ['Trip/Day 1/beach.raw', 'Trip/plan.txt']);
    expect(find.text('Creating your link…'), findsOneWidget);
    await tester.pageBack();
    await settle(tester);

    // More in it than can go at once: it says so, and no link is made.
    backend.sharedNames = null;
    device.folderTooBig = true;
    await tester.tap(find.text('Folder'));
    await settle(tester);
    expect(find.text('Too many files at once. Zip them first.'), findsOneWidget);
    expect(backend.sharedNames, isNull);

    // An empty one, or none picked: nothing happens.
    device
      ..folderTooBig = false
      ..folder = const [];
    await tester.tap(find.text('Folder'));
    await settle(tester);
    expect(backend.sharedNames, isNull);
    expect(find.text('Your file.'), findsOneWidget);
  });
}

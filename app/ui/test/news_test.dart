import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/news.dart';

import 'fakes.dart';

/// One announcement as the service sends it.
Map<String, Object?> item(String id, String display, String title, [Map<String, Object?> extra = const {}]) => {
  'id': id,
  'display': display,
  'level': 'info',
  'title': title,
  'html': '',
  'text': '',
  'locale': 'en',
  'dir': 'ltr',
  'imageUrl': '',
  'url': '',
  'actions': <Object>[],
  'data': <String, Object>{},
  'priority': 0,
  'dismissible': true,
  'inbox': display == 'inbox',
  'appearance': <String, Object>{},
  'createdAt': DateTime.now().toUtc().toIso8601String(),
  'endsAt': null,
  'state': {'seen': false, 'read': false, 'clicked': false, 'dismissed': false},
  ...extra,
};

void main() {
  setUp(() => useLanguage('en'));

  test('the service the site names is checked', () {
    expect(NotifyService.fromJson({'server': 'https://notify.example.com', 'key': 'pk_ExampleExampleExample1'})?.server.toString(),
        'https://notify.example.com');
    expect(NotifyService.fromJson({'server': 'http://127.0.0.1:9090', 'key': 'pk_ExampleExampleExample1'}), isNotNull);
    for (final bad in [
      {'server': 'http://notify.example.com', 'key': 'pk_ExampleExampleExample1'},
      {'server': 'https://notify.example.com/v1', 'key': 'pk_ExampleExampleExample1'},
      {'server': 'https://notify.example.com', 'key': 'sk_ExampleExampleExample1'},
      {'server': 'https://notify.example.com'},
      'nothing',
    ]) {
      expect(NotifyService.fromJson(bad), isNull, reason: '$bad');
    }
  });

  testWidgets('announcements: a banner, a toast, the bell and its list, and the statistics', (tester) async {
    final asked = <Uri>[];
    final events = <Map<String, Object?>>[];
    final collected = <Map<String, Object?>>[];
    var readAll = 0;
    final items = [
      item('b1', 'banner', 'Maintenance tonight', {'level': 'warning', 'html': '<p>From <strong>22:00</strong>.</p>'}),
      item('i1', 'inbox', 'Version 9.9 is out', {'html': '<p>Try it.</p>', 'url': 'https://example.com/v9'}),
      item('t1', 'toast', 'Something new', {'level': 'success', 'appearance': {'duration': 4}}),
    ];
    final service = MockClient((request) async {
      switch (request.url.path) {
        case '/v1/inbox':
          asked.add(request.url);
          return http.Response(
            jsonEncode({'items': items, 'pollAfter': 60, 'analytics': true}),
            200,
            headers: {'content-type': 'application/json'},
          );
        case '/v1/inbox/events':
          for (final e in (jsonDecode(request.body) as Map)['events'] as List) {
            events.add(Map<String, Object?>.from(e as Map));
          }
          return http.Response('{}', 202);
        case '/v1/inbox/read-all':
          readAll++;
          return http.Response('{}', 202);
        case '/v1/collect':
          collected.add(Map<String, Object?>.from(jsonDecode(request.body) as Map));
          return http.Response('{"accepted":1}', 202);
      }
      return http.Response('', 404);
    });
    final device = FakeDevice()
      ..notify = NotifyService(Uri.parse('https://notify.example.com'), 'pk_ExampleExampleExample1')
      ..newsHttp = service;
    List<String> did() => [for (final e in events) '${e['id']} ${e['type']}'];
    List<Object?> views() => [for (final c in collected) for (final e in c['events'] as List) (e as Map)['path']];

    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump();

    // Asked for as this copy, in its language.
    expect(asked.single.queryParameters['user'], 'anon-0123456789abcdef01234567');
    expect(asked.single.queryParameters['locale'], 'en');
    expect(asked.single.queryParameters['key'], isNull, reason: 'the key goes in a header');

    // The banner, with its words; the toast, seen as it shows.
    expect(find.text('Maintenance tonight'), findsOneWidget);
    expect(find.textContaining('22:00', findRichText: true), findsOneWidget);
    expect(find.text('Something new'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(did(), contains('t1 seen'));
    await shot(tester, 'news');

    // The statistics: the section's name, no device ID.
    await tester.pump(const Duration(seconds: 3));
    expect(views(), ['/']);
    expect(collected.first.containsKey('user'), isFalse);

    // The toast goes by itself.
    await tester.pump(const Duration(seconds: 4));
    expect(find.text('Something new'), findsNothing);

    // The bell lists the one for it; opened, it's read.
    expect(find.byIcon(Icons.notifications_none_rounded), findsOneWidget);
    await tester.tap(find.byIcon(Icons.notifications_none_rounded));
    await tester.pumpAndSettle();
    expect(find.text('Announcements'), findsOneWidget);
    expect(find.text('Version 9.9 is out'), findsOneWidget);
    expect(readAll, 1);
    await tester.tap(find.text('Open'));
    await tester.pump(const Duration(seconds: 1));
    expect(device.opened.last, 'https://example.com/v9');
    expect(did(), contains('i1 click'));
    await tester.tapAt(const Offset(10, 10));
    await tester.pumpAndSettle();

    // Closing the banner.
    await tester.tap(find.descendant(of: find.ancestor(of: find.text('Maintenance tonight'), matching: find.byType(Material)).first, matching: find.byIcon(Icons.close)));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Maintenance tonight'), findsNothing);
    expect(did(), contains('b1 dismiss'));

    // This device counts as a section of its own, and has the switch; off, nothing more is counted.
    await tester.tap(find.text('This device'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 3));
    expect(views(), ['/', '/device']);
    await tester.scrollUntilVisible(find.text('Count my visits'), 200, scrollable: find.byType(Scrollable).first);
    await tester.ensureVisible(find.text('Count my visits'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Count my visits'));
    await tester.pumpAndSettle();
    expect(device.stats, isFalse);
    // (Around you's radar keeps moving: no settling.)
    await tester.tap(find.text('Around you'));
    await tester.pump(const Duration(seconds: 4));
    expect(views(), ['/', '/device'], reason: 'turned off');
  });

  testWidgets('without a service, nothing of it shows', (tester) async {
    final device = FakeDevice();
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.notifications_none_rounded), findsNothing);
    await tester.tap(find.text('This device'));
    await tester.pumpAndSettle();
    expect(find.text('Count my visits'), findsNothing);
  });
}

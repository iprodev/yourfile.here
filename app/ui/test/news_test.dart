import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/device.dart' show Incoming;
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

  testWidgets('announcements: banners, a toast, and the statistics', (tester) async {
    final asked = <Uri>[];
    final events = <Map<String, Object?>>[];
    final collected = <Map<String, Object?>>[];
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

    // The one meant for a list is a banner too (there's no list), seen as it shows.
    expect(find.text('Version 9.9 is out'), findsOneWidget);
    expect(did(), contains('i1 seen'));
    expect(find.byIcon(Icons.notifications_none_rounded), findsNothing);
    await tester.tap(find.text('Open'));
    await tester.pump(const Duration(seconds: 1));
    expect(device.opened.last, 'https://example.com/v9');
    expect(did(), contains('i1 click'));

    // Closing the banners.
    Finder closeOf(String title) =>
        find.descendant(of: find.ancestor(of: find.text(title), matching: find.byType(Material)).first, matching: find.byIcon(Icons.close));
    await tester.tap(closeOf('Maintenance tonight'));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Maintenance tonight'), findsNothing);
    expect(did(), contains('b1 dismiss'));
    await tester.tap(closeOf('Version 9.9 is out'));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Version 9.9 is out'), findsNothing);
    expect(did(), contains('i1 dismiss'));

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

  testWidgets('as notifications: the token with the service, the switch, and one tapped', (tester) async {
    final sent = <String, List<Map<String, Object?>>>{};
    var fcm = true;
    final service = MockClient((request) async {
      final path = request.url.path;
      if (path == '/v1/inbox') {
        return http.Response(jsonEncode({'items': <Object>[], 'pollAfter': 60}), 200, headers: {'content-type': 'application/json'});
      }
      if (path == '/v1/push/config') {
        return http.Response(jsonEncode({'webPush': {'enabled': false}, 'fcm': {'enabled': fcm}}), 200, headers: {'content-type': 'application/json'});
      }
      if (path.startsWith('/v1/push/')) {
        (sent[path] ??= []).add(Map<String, Object?>.from(jsonDecode(request.body) as Map));
        return http.Response('{"fcmConfigured":true,"removed":true}', 200, headers: {'content-type': 'application/json'});
      }
      return http.Response('{}', 202);
    });
    final device = FakeDevice()
      ..notify = NotifyService(Uri.parse('https://notify.example.com'), 'pk_ExampleExampleExample1')
      ..newsHttp = service
      ..pushAvailable = true
      ..notificationsAllowed = false;

    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump();

    // On unless turned off: the token goes to the service even before Android
    // lets the app show them, with their channel named.
    expect(device.pushCalls, ['token Announcements']);
    final subscribed = sent['/v1/push/subscriptions']!.single;
    expect(subscribed['type'], 'fcm');
    expect(subscribed['token'], 'fcm-token-1');
    expect(subscribed['user'], 'anon-0123456789abcdef01234567');

    // The switch is off while Android doesn't let them show; turned on, it's asked.
    await tester.tap(find.text('This device'));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(find.text('Show them as notifications'), 200, scrollable: find.byType(Scrollable).first);
    await tester.pumpAndSettle();
    SwitchListTile toggle() => tester.widget<SwitchListTile>(find.ancestor(of: find.text('Show them as notifications'), matching: find.byType(SwitchListTile)));
    expect(toggle().value, isFalse);
    await tester.tap(find.text('Show them as notifications'));
    await tester.pumpAndSettle();
    expect(device.pushCalls, ['token Announcements', 'allow', 'token Announcements']);
    expect(toggle().value, isTrue);
    expect(find.text('New ones show as notifications, even with the app closed. Google’s push service delivers them.'), findsOneWidget);

    // Off: the token deleted, and forgotten by the service.
    await tester.tap(find.text('Show them as notifications'));
    await tester.pumpAndSettle();
    expect(device.pushCalls.last, 'off');
    expect(sent['/v1/push/unsubscribe']!.single, {'type': 'fcm', 'token': 'fcm-token-1'});
    expect(device.pushWantedSetting, isFalse);
    expect(toggle().value, isFalse);

    // On again where Android won't let them show: it says where to allow them.
    device
      ..notificationsAllowed = false
      ..allowWhenAsked = false;
    await tester.tap(find.text('Show them as notifications'));
    await tester.pumpAndSettle();
    expect(toggle().value, isFalse);
    expect(find.text('Notifications are off for this app. Allow them in Android’s settings, then turn this on.'), findsOneWidget);

    // One tapped in Android's notifications: counted as opened, its link opened.
    device.handed.add(const Incoming(news: {'id': 'n1', 'url': '/about', 'delivery': 'd-123'}));
    await tester.pump(const Duration(seconds: 1));
    expect(sent['/v1/push/opened']!.single, {'delivery': 'd-123'});
    expect(device.opened.last, 'https://yourfile.here/about');
  });

  testWidgets("not where they can't come as notifications", (tester) async {
    final service = MockClient((request) async {
      if (request.url.path == '/v1/inbox') {
        return http.Response(jsonEncode({'items': <Object>[], 'pollAfter': 60}), 200, headers: {'content-type': 'application/json'});
      }
      if (request.url.path == '/v1/push/config') {
        return http.Response(jsonEncode({'fcm': {'enabled': false}}), 200, headers: {'content-type': 'application/json'});
      }
      return http.Response('{}', 202);
    });
    final device = FakeDevice()
      ..notify = NotifyService(Uri.parse('https://notify.example.com'), 'pk_ExampleExampleExample1')
      ..newsHttp = service
      ..pushAvailable = true;
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump();
    expect(device.pushCalls, isEmpty, reason: 'the service has no Firebase credentials');
    await tester.tap(find.text('This device'));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(find.text('Count my visits'), 200, scrollable: find.byType(Scrollable).first);
    expect(find.text('Show them as notifications'), findsNothing);
  });

  testWidgets('without a service, nothing of it shows', (tester) async {
    final device = FakeDevice()..pushAvailable = true;
    await pumpApp(tester, backend: FakeBackend(), device: device);
    await tester.pumpAndSettle();
    await tester.tap(find.text('This device'));
    await tester.pumpAndSettle();
    expect(find.text('Count my visits'), findsNothing);
    expect(find.text('Show them as notifications'), findsNothing);
    expect(device.pushCalls, isEmpty);
  });
}

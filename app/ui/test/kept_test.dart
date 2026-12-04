// The settings file (lib/src/kept.dart): written whole, one change after
// another, and readable by its owner alone.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:yourfile/src/kept.dart';

void main() {
  late Directory dir;
  late File file;
  late KeptJson kept;

  setUp(() {
    dir = Directory.systemTemp.createTempSync('yourfile-kept-');
    file = File('${dir.path}/app/settings.json');
    kept = KeptJson(() async => file);
  });
  tearDown(() => dir.deleteSync(recursive: true));

  test('many changes at once: none is lost', () async {
    await Future.wait([
      for (var i = 0; i < 50; i++) kept.update((s) => s['key$i'] = i),
    ]);
    final back = await kept.read();
    expect(back.length, 50);
    expect(back['key49'], 49);
    // Nothing left beside it.
    expect(file.parent.listSync().map((f) => f.uri.pathSegments.last), ['settings.json']);
  });

  test('a file that can’t be read is kept aside, not written over', () async {
    file.parent.createSync(recursive: true);
    file.writeAsStringSync('{"pairings": [{"key": "k1"');
    expect(await kept.read(), isEmpty);
    await kept.update((s) => s['name'] = 'Desk');
    expect(await kept.read(), {'name': 'Desk'});
    expect(File('${file.path}.unreadable').readAsStringSync(), startsWith('{"pairings"'));
    // An empty one is just empty.
    await kept.update((s) => s.clear());
    await kept.update((s) => s['name'] = 'Desk');
    expect(await kept.read(), {'name': 'Desk'});
  });

  test('a write that fails leaves the one before it, and the next still works', () async {
    await kept.update((s) => s['name'] = 'Desk');
    // Where the next file is written, a folder stands: writing it fails.
    Directory('${file.path}.new').createSync();
    await expectLater(kept.update((s) => s['name'] = 'Laptop'), throwsA(anything));
    expect(await kept.read(), {'name': 'Desk'});
    Directory('${file.path}.new').deleteSync();
    await kept.update((s) => s['theme'] = 'dark');
    expect(await kept.read(), {'name': 'Desk', 'theme': 'dark'});
  });

  test('its folder is readable by its owner alone', () async {
    await kept.update((s) => s['name'] = 'Desk');
    if (Platform.isLinux || Platform.isMacOS) {
      expect(file.parent.statSync().mode & 0x1ff, 0x1c0); // 0700
    }
  }, skip: !(Platform.isLinux || Platform.isMacOS));
}

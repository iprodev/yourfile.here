// The bridge itself, on this machine: the Dart side calls the Rust core (built
// for the host), which sends to and receives from the command-line tool
// through a real server. What the screens are given by the fake core in
// screens_test.dart, the real one gives here.
//
// Needs three things, and skips itself without them (`make app-check` in the
// repository's root sets them up):
//   YOURFILE_BRIDGE  the bridge built for this machine (app/target/debug/librust_lib_yourfile.so)
//   YOURFILE_CLI     the command-line tool (app/target/debug/yourfile-cli)
//   BASE_URL         a running server (bin/yourfile-here)
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:qr/qr.dart' as qr;
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/rust/frb_generated.dart';

/// The tool with --json: its events as they come.
class Tool {
  Tool._(this._process);

  final Process _process;
  final events = <Map<String, Object?>>[];
  final _changed = StreamController<void>.broadcast();

  static Future<Tool> run(List<String> args) async {
    final tool = Tool._(await Process.start(Platform.environment['YOURFILE_CLI']!, ['--json', ...args]));
    tool._process.stdout.transform(utf8.decoder).transform(const LineSplitter()).listen((line) {
      if (line.trim().isEmpty) return;
      tool.events.add((json.decode(line) as Map).cast<String, Object?>());
      tool._changed.add(null);
    });
    tool._process.stderr.drain<void>();
    return tool;
  }

  Future<int> get exited => _process.exitCode;
  void kill() => _process.kill(ProcessSignal.sigint);

  Future<Map<String, Object?>> next(bool Function(Map<String, Object?>) test) async {
    for (;;) {
      for (final event in events) {
        if (test(event)) return event;
      }
      await _changed.stream.first.timeout(const Duration(seconds: 60));
    }
  }
}

void main() {
  final env = Platform.environment;
  final lib = env['YOURFILE_BRIDGE'];
  final site = env['BASE_URL'];
  if (lib == null || site == null || env['YOURFILE_CLI'] == null) {
    test('the bridge', () {}, skip: 'set YOURFILE_BRIDGE, YOURFILE_CLI and BASE_URL (make app-check does)');
    return;
  }
  late Directory scratch;
  late File big;
  late CoreBackend backend;

  setUpAll(() async {
    await RustLib.init(externalLibrary: ExternalLibrary.open(lib));
    backend = CoreBackend(site: site);
    scratch = await Directory.systemTemp.createTemp('yourfile-bridge-');
    final random = Random(7);
    big = File('${scratch.path}/sample.bin');
    await big.writeAsBytes(List.generate(6 * 1024 * 1024 + 123, (_) => random.nextInt(256)));
  });
  tearDownAll(() => scratch.delete(recursive: true));

  test('reading a QR code from a camera frame, on the device', () async {
    const text = 'YF1|o|AbCd|0123456789abcdefABCDEF+/|AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHv8|p|0|192.168.1.20 5003';
    final image = qr.QrImage(qr.QrCode(payload: qr.QrPayload.fromString(text)));
    const scale = 5, margin = 30, pad = 12;
    final side = image.moduleCount * scale + 2 * margin;
    final stride = side + pad;
    // A grey frame, the code on a white page in it, rows padded as a camera's are.
    final luma = Uint8List(stride * side)..fillRange(0, stride * side, 128);
    for (var y = margin - 4 * scale; y < side - margin + 4 * scale; y++) {
      for (var x = margin - 4 * scale; x < side - margin + 4 * scale; x++) {
        final (row, col) = ((y - margin) ~/ scale, (x - margin) ~/ scale);
        final inside = y >= margin && x >= margin && row < image.moduleCount && col < image.moduleCount;
        luma[y * stride + x] = inside && image.isDark(row, col) ? 25 : 230;
      }
    }
    expect(await backend.readQr(side, side, stride, luma), text);
    expect(await backend.readQr(side, side, stride, Uint8List(stride * side)), isNull);
  });

  test('this device’s own relay: what was typed, a setup link, and what the app can use', () {
    final relay = backend.relayOf('192.168.1.10:3478', 'me', 'pw', RelayMode.always)!;
    expect(relay.urls, ['turn:192.168.1.10:3478']);
    expect(backend.relayUsable(relay), isTrue);
    expect(backend.relayOf('stun:x', 'me', 'pw', RelayMode.always), isNull);
    expect(backend.relayOf('turn:x', '', 'pw', RelayMode.always), isNull);
    final link = backend.relayLink(relay);
    expect(link, startsWith('$site/#device/relay='));
    final back = backend.relayFromLink(link)!;
    expect([back.urls, back.username, back.password, back.mode], [relay.urls, 'me', 'pw', RelayMode.always]);
    final tcp = backend.relayOf('turn:x?transport=tcp', 'me', 'pw', RelayMode.alongside)!;
    expect(backend.relayUsable(tcp), isFalse);
  });

  test('a text that should be a link', () {
    expect(backend.linkProblem('$site/a8d6w#EBESExQVFhcYGRobHB0eHw'), isNull);
    expect(backend.linkProblem('a shopping list'), LinkProblem.notALink);
    expect(backend.linkProblem('$site/a8d6w'), LinkProblem.missingKey);
    expect(backend.linkProblem('$site/a8d6w#'), LinkProblem.missingKey);
    expect(backend.linkProblem('$site/a8d6w#tooshort'), LinkProblem.badKey);
    expect(() => backend.receive('nothing'), throwsA(LinkProblem.notALink));
  });

  test('receives what the tool shares: a file, a folder’s file and a message', () async {
    final folder = Directory('${scratch.path}/Trip/Day 1')..createSync(recursive: true);
    File('${folder.path}/note.txt').writeAsStringSync('at the beach');
    final sender = await Tool.run([
      'send', '--site', site, '--once', big.path, '${scratch.path}/Trip', '--text', 'سلام! From the trip', //
    ]);
    final link = (await sender.next((e) => e['event'] == 'link'))['url']! as String;

    final session = backend.receive(link);
    final into = Directory('${scratch.path}/in');
    final seen = <ReceiveEvent>[];
    final done = Completer<ReceiveUpdate>();
    ReceiveUpdate? offer;
    var written = 0;
    session.run().listen((update) {
      seen.add(update.event);
      switch (update.event) {
        case ReceiveEvent.offer:
          offer = update;
          session.accept(into.path);
        case ReceiveEvent.progress:
          expect(update.written, greaterThanOrEqualTo(written));
          written = update.written;
        case ReceiveEvent.done:
          done.complete(update);
        case ReceiveEvent.failed:
          done.completeError('failed: ${update.failure}');
        default:
      }
    });
    final result = await done.future.timeout(const Duration(seconds: 60));
    expect(offer!.text, 'سلام! From the trip');
    expect([for (final f in offer!.files) (f.name, f.size)], [('sample.bin', big.lengthSync()), ('Trip/Day 1/note.txt', 12)]);
    expect(offer!.total, big.lengthSync() + 12);
    expect(written, offer!.total);
    expect(result.saved, ['${into.path}/sample.bin', '${into.path}/Trip/Day 1/note.txt']);
    expect(File(result.saved[0]).readAsBytesSync(), big.readAsBytesSync());
    expect(File(result.saved[1]).readAsStringSync(), 'at the beach');
    expect(await sender.exited, 0);
    expect(seen.first, isNot(ReceiveEvent.ended));
  });

  test('shares what the tool receives, and stops', () async {
    final session = await backend.share(items: [itemAt(big.path)]);
    expect([for (final f in session.files) (f.name, f.size)], [('sample.bin', big.lengthSync())]);
    expect(session.totalSize, big.lengthSync());
    final link = Completer<String>();
    final delivered = Completer<void>();
    final ended = Completer<void>();
    final phases = <RecipientPhase>[];
    session.run().listen((update) {
      switch (update.event) {
        case ShareEvent.link:
          link.complete(update.link);
        case ShareEvent.recipient:
          final phase = update.recipient!.phase;
          if (phases.isEmpty || phases.last != phase) phases.add(phase);
          if (phase == RecipientPhase.delivered) delivered.complete();
        case ShareEvent.failed:
          link.completeError('failed: ${update.failure} ${update.reason}');
        case ShareEvent.ended:
          ended.complete();
        default:
      }
    });
    final url = await link.future.timeout(const Duration(seconds: 30));
    expect(url, matches(RegExp(r'/[a-z2-9]{5}#[A-Za-z0-9_-]{22}$')));
    final receiver = await Tool.run(['receive', url, '--yes', '--out', '${scratch.path}/out']);
    expect(await receiver.exited, 0);
    await delivered.future.timeout(const Duration(seconds: 30));
    expect(File('${scratch.path}/out/sample.bin').readAsBytesSync(), big.readAsBytesSync());
    expect(phases, [RecipientPhase.connecting, RecipientPhase.waiting, RecipientPhase.sending, RecipientPhase.delivered]);

    session.stop();
    await ended.future.timeout(const Duration(seconds: 15));
    // The link ended with it.
    final late = await Tool.run(['receive', url, '--yes', '--out', '${scratch.path}/late']);
    expect((await late.next((e) => e['event'] == 'error'))['error'], 'gone');
  });

  test('a message alone, and what’s wrong with what’s to be sent', () async {
    final session = await backend.share(items: const [], text: 'the code is 7f3a');
    final link = Completer<String>();
    final delivered = Completer<void>();
    session.run().listen((update) {
      if (update.event == ShareEvent.link) link.complete(update.link);
      if (update.recipient?.phase == RecipientPhase.delivered) delivered.complete();
    });
    final receiver = await Tool.run(['receive', await link.future, '--yes', '--out', '${scratch.path}/none']);
    expect((await receiver.next((e) => e['event'] == 'offer'))['text'], 'the code is 7f3a');
    expect(await receiver.exited, 0);
    await delivered.future.timeout(const Duration(seconds: 30));
    session.stop();

    await expectLater(backend.share(items: const []), throwsA(ShareProblem.empty));
    await expectLater(backend.share(items: [itemAt('${scratch.path}/not-there')]), throwsA(ShareProblem.unreadable));
    await expectLater(backend.share(items: const [], text: 'x' * 20001), throwsA(ShareProblem.textTooLong));
  });

  test('a link with the wrong key is refused, and one that isn’t there is gone', () async {
    final sender = await Tool.run(['send', '--site', site, big.path]);
    final link = (await sender.next((e) => e['event'] == 'link'))['url']! as String;
    Future<ReceiveFailure?> failureOf(String link) async {
      final failed = Completer<ReceiveFailure?>();
      backend.receive(link).run().listen((update) {
        if (update.event == ReceiveEvent.failed) failed.complete(update.failure);
        if (update.event == ReceiveEvent.offer) failed.complete(null);
      });
      return failed.future.timeout(const Duration(seconds: 60));
    }

    expect(await failureOf('${link.split('#').first}#${'A' * 22}'), ReceiveFailure.badKey);
    sender.kill();
    await sender.exited;
    expect(await failureOf(link), ReceiveFailure.gone);
  });

  test('nearby: the tool is in sight, sends, and is sent to; both show the same code', () async {
    final near = backend.nearby(name: 'Bridge Phone', device: 'mobile', pairKeys: const []);
    final updates = <NearbyUpdate>[];
    final changed = StreamController<void>.broadcast();
    near.run().listen((update) {
      updates.add(update);
      changed.add(null);
    });
    Future<NearbyUpdate> next(bool Function(NearbyUpdate) test) async {
      for (;;) {
        for (final update in updates) {
          if (test(update)) return update;
        }
        await changed.stream.first.timeout(const Duration(seconds: 60));
      }
    }

    // The tool sends to this device by its name.
    final sender = await Tool.run(['nearby', '--site', site, '--name', 'Tin Robot', '--to', 'Bridge Phone', big.path]);
    final request = (await next((u) => u.event == NearbyEvent.request)).request!;
    expect(request.name, 'Tin Robot');
    expect(request.files.single.name, 'sample.bin');
    final theirs = await sender.next((e) => e['event'] == 'transfer' && e['phase'] == 'waiting');
    expect(request.code, theirs['code']);
    expect(request.code, matches(RegExp(r'^\d{3} \d{3}$')));
    final into = await Directory('${scratch.path}/nearby').create();
    expect(near.accept(request.sid, into.path), isTrue);
    final saved = await next((u) => u.event == NearbyEvent.saved && u.text == request.sid);
    expect(saved.saved, ['${into.path}/sample.bin']);
    expect(await File(saved.saved.single).readAsBytes(), await big.readAsBytes());
    expect(await sender.exited, 0);

    // And this device sends to the tool, which is in sight under its name.
    final listener = await Tool.run(['nearby', '--site', site, '--name', 'Copper Robot', '--yes', '--out', '${scratch.path}/tool']);
    final seen = await next((u) => u.event == NearbyEvent.devices && u.devices.any((d) => d.name == 'Copper Robot'));
    final robot = seen.devices.firstWhere((d) => d.name == 'Copper Robot');
    expect(robot.via, ['network']);
    expect(robot.platform, isNotEmpty);
    final sid = await near.send(robot.id, items: [itemAt(big.path)], text: 'from the phone');
    await next((u) => u.event == NearbyEvent.transfer && u.transfer!.sid == sid && u.transfer!.phase == TransferPhase.done);
    final got = await listener.next((e) => e['event'] == 'done');
    expect((got['saved']! as List).single, '${scratch.path}/tool/sample.bin');
    expect((await listener.next((e) => e['event'] == 'request'))['text'], 'from the phone');
    listener.kill();
    near.close();
  });

  test('nearby: a device found by its address, where nothing else would find it', () async {
    final near = backend.nearby(name: 'Bridge Desk', device: 'desktop', pairKeys: const []);
    final updates = <NearbyUpdate>[];
    final changed = StreamController<void>.broadcast();
    near.run().listen((update) {
      updates.add(update);
      changed.add(null);
    });
    Future<NearbyUpdate> next(bool Function(NearbyUpdate) test) async {
      for (;;) {
        for (final update in updates) {
          if (test(update)) return update;
        }
        await changed.stream.first.timeout(const Duration(seconds: 60));
      }
    }

    // The tool with no server and no mDNS: only its address finds it.
    final into = '${scratch.path}/by-address';
    final shelf = await Tool.run(['--no-mdns', 'nearby', '--site', 'http://127.0.0.1:9', '--name', 'Far Shelf', '--yes', '--out', into]);
    await shelf.next((e) => e['event'] == 'status' && e['status'] == 'offline');
    await next((u) => u.event == NearbyEvent.status);
    for (final address in near.addresses()) {
      expect(address, matches(RegExp(r'^\d+\.\d+\.\d+\.\d+(:\d+)?$')));
    }
    await expectLater(near.findAt('8.8.8.8'), throwsA(AddressProblem.notLocal));
    await expectLater(near.findAt('192.168.1'), throwsA(AddressProblem.notAnAddress));
    expect(await near.findAt('127.0.0.1'), 'Far Shelf');
    final seen = await next((u) => u.event == NearbyEvent.devices && u.devices.any((d) => d.name == 'Far Shelf'));
    final far = seen.devices.firstWhere((d) => d.name == 'Far Shelf');
    expect(far.via, ['network']);
    final sid = await near.send(far.id, items: [itemAt(big.path)]);
    await next((u) => u.event == NearbyEvent.transfer && u.transfer!.sid == sid && u.transfer!.phase == TransferPhase.done);
    final got = await shelf.next((e) => e['event'] == 'done');
    expect((got['saved']! as List).single, '$into/sample.bin');
    shelf.kill();
    near.close();
  });

  test('connect offline: this side invites, the tool joins and sends; nothing but the two codes between them', () async {
    final link = await backend.offlineInvite(name: 'Bridge Phone', device: 'mobile');
    expect(backend.offlineCodeKind(link.code), OfflineCodeKind.invite);
    expect(link.answer('not a code'), OfflineProblem.notOurs);
    expect(link.answer(link.code), OfflineProblem.isInvite);
    final updates = <OfflineUpdate>[];
    final changed = StreamController<void>.broadcast();
    link.run().listen((update) {
      updates.add(update);
      changed.add(null);
    });
    Future<OfflineUpdate> next(bool Function(OfflineUpdate) test) async {
      for (;;) {
        for (final update in updates) {
          if (test(update)) return update;
        }
        await changed.stream.first.timeout(const Duration(seconds: 60));
      }
    }

    final joiner = await Tool.run(['offline', '--join', link.code, '--name', 'Tin Robot', big.path]);
    final answer = (await joiner.next((e) => e['event'] == 'code'))['code']! as String;
    expect(backend.offlineCodeKind(answer), OfflineCodeKind.answer);
    expect(link.answer(answer), isNull);
    expect((await next((u) => u.event == OfflineEvent.hello)).name, 'Tin Robot');
    final request = (await next((u) => u.event == OfflineEvent.request)).request!;
    expect(request.files.single.size, await big.length());
    final into = await Directory('${scratch.path}/offline').create();
    expect(link.accept(request.sid, into.path), isTrue);
    final saved = await next((u) => u.event == OfflineEvent.saved);
    expect(await File(saved.saved.single).readAsBytes(), await big.readAsBytes());
    expect(await joiner.exited, 0);
    link.close();
    // A code that isn't an invitation can't be joined.
    await expectLater(
      backend.offlineJoin(answer, name: 'Bridge Phone', device: 'mobile'),
      throwsA(OfflineProblem.isAnswer),
    );
  });
}

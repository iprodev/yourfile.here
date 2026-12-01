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
    final session = await backend.share(paths: [big.path]);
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
    final session = await backend.share(paths: const [], text: 'the code is 7f3a');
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

    await expectLater(backend.share(paths: const []), throwsA(ShareProblem.empty));
    await expectLater(backend.share(paths: ['${scratch.path}/not-there']), throwsA(ShareProblem.unreadable));
    await expectLater(backend.share(paths: const [], text: 'x' * 20001), throwsA(ShareProblem.textTooLong));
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
}

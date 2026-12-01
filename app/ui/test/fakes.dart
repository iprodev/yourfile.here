// A core and a device that tests drive by hand.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/app.dart';
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/device.dart';
import 'package:yourfile/src/i18n.dart';

class FakeShare implements ShareSession {
  FakeShare(this.files);

  @override
  final List<OfferedFile> files;
  // Sync: an update is on screen at the next frame.
  final updates = StreamController<ShareUpdate>(sync: true);
  bool stopped = false;

  @override
  int get totalSize => files.fold(0, (sum, f) => sum + f.size);
  @override
  Stream<ShareUpdate> run() => updates.stream;
  @override
  void stop() => stopped = true;

  void link(String url) => updates.add(ShareUpdate(event: ShareEvent.link, link: url));
  void recipient(String id, RecipientPhase phase, {int confirmed = 0, bool reconnecting = false}) => updates.add(
    ShareUpdate(
      event: ShareEvent.recipient,
      recipient: Recipient(
        id: id,
        phase: phase,
        confirmed: confirmed,
        arrived: confirmed,
        total: totalSize,
        reconnecting: reconnecting,
      ),
    ),
  );
  void fail(ShareFailure failure, [String? reason]) =>
      updates.add(ShareUpdate(event: ShareEvent.failed, failure: failure, reason: reason));
}

class FakeReceive implements ReceiveSession {
  final updates = StreamController<ReceiveUpdate>(sync: true);
  String? acceptedInto;
  bool cancelled = false;

  @override
  Stream<ReceiveUpdate> run() => updates.stream;
  @override
  void accept(String folder) => acceptedInto = folder;
  @override
  void decline() {}
  @override
  void cancel() => cancelled = true;

  void send(
    ReceiveEvent event, {
    WaitingOn? waitingFor,
    List<OfferedFile> files = const [],
    String? text,
    int written = 0,
    int total = 0,
    List<String> saved = const [],
    ReceiveFailure? failure,
  }) => updates.add(
    ReceiveUpdate(
      event: event,
      waitingFor: waitingFor,
      files: files,
      text: text,
      written: written,
      arrived: written,
      total: total,
      saved: saved,
      failure: failure,
    ),
  );
}

class FakeBackend implements Backend {
  FakeShare? sharing;
  FakeReceive? receiving;
  List<String>? sharedPaths;
  String? sharedText;
  String? opened;

  /// What files look like once read: the name is the path's, the size is set here.
  int sizeOfEach = 3355443;
  ShareProblem? shareProblem;

  @override
  Future<ShareSession> share({required List<String> paths, String? text}) async {
    if (shareProblem != null) throw shareProblem!;
    sharedPaths = paths;
    sharedText = text;
    return sharing = FakeShare([
      for (final path in paths) OfferedFile(name: path.split('/').last, size: sizeOfEach, mime: ''),
    ]);
  }

  @override
  ReceiveSession receive(String link) {
    final problem = linkProblem(link);
    if (problem != null) throw problem;
    opened = link;
    return receiving = FakeReceive();
  }

  @override
  LinkProblem? linkProblem(String text) {
    if (!text.startsWith('https://yourfile.here/')) return LinkProblem.notALink;
    if (!text.contains('#')) return LinkProblem.missingKey;
    return text.split('#').last.length == 22 ? null : LinkProblem.badKey;
  }
}

class FakeDevice extends Device {
  List<String> picks = const [];
  String? clipboard;
  String? copied;
  String? sharedText;
  List<String>? sharedFiles;
  String? language;

  @override
  Future<List<String>> pickFiles() async => picks;
  @override
  Future<void> forgetPicked() async {}
  @override
  Future<SaveFolder> saveFolder() async => const SaveFolder('/storage/Download/yourfile.here', 'Download/yourfile.here');
  @override
  Future<void> shareText(String text) async => sharedText = text;
  @override
  Future<void> shareFiles(List<String> paths) async => sharedFiles = paths;
  @override
  Future<void> copy(String text) async => copied = text;
  @override
  Future<String?> clipboardText() async => clipboard;
  @override
  Future<String?> chosenLanguage() async => language;
  @override
  Future<void> chooseLanguage(String? code) async => language = code;
}

/// The app's own fonts and icons instead of the test font's boxes.
Future<void> loadFonts() async {
  final manifest = json.decode(await rootBundle.loadString('FontManifest.json')) as List;
  for (final font in manifest.cast<Map<String, Object?>>()) {
    final loader = FontLoader(font['family']! as String);
    for (final file in (font['fonts']! as List).cast<Map<String, Object?>>()) {
      loader.addFont(rootBundle.load(file['asset']! as String));
    }
    await loader.load();
  }
}

/// A language's catalog, read from the web app's folder (tests run in app/ui).
void useLanguage(String code) {
  final catalog = code == 'en'
      ? const <String, Object?>{}
      : (json.decode(File('assets/i18n/$code.json').readAsStringSync()) as Map).cast<String, Object?>();
  i18n.use(languageOf(code), catalog);
}

const _shot = ValueKey('shot');

/// The app on a phone-size screen, with a fake core and device.
Future<void> pumpApp(
  WidgetTester tester, {
  required FakeBackend backend,
  required FakeDevice device,
  Widget? home,
  Brightness brightness = Brightness.light,
}) async {
  tester.view.physicalSize = const Size(780, 1688);
  tester.view.devicePixelRatio = 2;
  tester.platformDispatcher.platformBrightnessTestValue = brightness;
  addTearDown(tester.view.reset);
  addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
  await tester.pumpWidget(
    RepaintBoundary(
      key: _shot,
      child: YourfileApp(backend: backend, device: device, home: home),
    ),
  );
  await tester.pump();
}

/// Saves what's on screen as a PNG, when YOURFILE_SHOTS names a folder for
/// them: a way to look at the screens without a device.
Future<void> shot(WidgetTester tester, String name) async {
  final folder = Platform.environment['YOURFILE_SHOTS'];
  if (folder == null) return;
  final boundary = tester.renderObject<RenderRepaintBoundary>(find.byKey(_shot));
  await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    await Directory(folder).create(recursive: true);
    await File('$folder/$name.png').writeAsBytes(bytes!.buffer.asUint8List());
  });
}

// A core and a device that tests drive by hand.
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:yourfile/src/app.dart';
import 'package:yourfile/src/backend.dart';
import 'package:yourfile/src/device.dart';
import 'package:yourfile/src/i18n.dart';
import 'package:yourfile/src/news.dart';
import 'package:yourfile/src/updates.dart';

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
  bool declined = false;

  @override
  Stream<ReceiveUpdate> run() => updates.stream;
  @override
  void accept(String folder) => acceptedInto = folder;
  @override
  void decline() => declined = true;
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
  List<String>? sharedNames;
  String? sharedText;
  String? opened;

  /// What files look like once read: the name is the path's, the size is set here.
  int sizeOfEach = 3355443;
  ShareProblem? shareProblem;

  /// The bytes free on the disk a folder is on.
  int freeSpace = 1 << 40;

  @override
  bool hasRoom(String folder, int bytes) => bytes <= freeSpace;

  @override
  String get site => 'https://yourfile.here';

  /// What the camera "reads" in a frame.
  String? qrText;

  @override
  Future<String?> readQr(int width, int height, int stride, Uint8List luma) async => qrText;

  // This device's own relay, checked as the core would (enough of it for the screens).
  RelaySetting? relayInUse;
  RelayCheck checks = RelayCheck.works;
  final checked = <RelaySetting>[];

  @override
  bool relayAddresses(String text) {
    final urls = text.split(RegExp(r'[\s,]+')).where((u) => u.isNotEmpty).toList();
    // A host, maybe a port, maybe a transport; "turn:" or "turns:" in front or not.
    return urls.isNotEmpty &&
        urls.every((u) => RegExp(r'^(turns?:)?[a-z0-9.\-]+(:\d+)?(\?transport=(udp|tcp))?$').hasMatch(u));
  }

  @override
  RelaySetting? relayOf(String urls, String username, String password, RelayMode mode) {
    if (!relayAddresses(urls) || username.isEmpty || password.isEmpty) return null;
    return RelaySetting(
      urls: [
        for (final u in urls.split(RegExp(r'[\s,]+')).where((u) => u.isNotEmpty)) u.startsWith('turn') ? u : 'turn:$u',
      ],
      username: username,
      password: password,
      mode: mode,
    );
  }

  @override
  RelaySetting? relayFromLink(String text) => text.startsWith('https://yourfile.here/#device/relay=')
      ? const RelaySetting(urls: ['turn:10.0.0.2:3478'], username: 'me', password: 'pw', mode: RelayMode.instead)
      : null;

  @override
  String relayLink(RelaySetting setting) => 'https://yourfile.here/#device/relay=${setting.username}';

  @override
  bool relayUsable(RelaySetting setting) =>
      setting.urls.any((u) => u.startsWith('turn:') && !u.contains('transport=tcp'));

  @override
  void useRelay(RelaySetting? setting) => relayInUse = setting;

  @override
  Future<RelayCheck> checkRelay(RelaySetting setting) async {
    checked.add(setting);
    return checks;
  }

  @override
  Future<ShareSession> share({required List<SendItem> items, String? text}) async {
    if (shareProblem != null) throw shareProblem!;
    final paths = [for (final item in items) item.path];
    sharedPaths = paths;
    sharedNames = [for (final item in items) item.name];
    sharedText = text;
    return sharing = FakeShare([
      for (final path in paths) OfferedFile(name: path.split('/').last, size: sizeOfEach, mime: ''),
    ]);
  }

  /// Nearby mode, as the last page that joined it sees it.
  final FakeNearby near = FakeNearby();
  FakeOffline? offline;
  String? joined;
  OfflineProblem? offlineProblem;

  @override
  NearbySession nearby({required String name, required String device, required List<KeptPairing> pairs}) => near
    ..name = name
    ..kind = device
    ..pairs = pairs;

  @override
  Future<OfflineSession> offlineInvite({required String name, required String device}) async =>
      offline = FakeOffline('YF1|o|invitation');

  @override
  Future<OfflineSession> offlineJoin(String invitation, {required String name, required String device}) async {
    if (offlineProblem != null) throw offlineProblem!;
    joined = invitation;
    return offline = FakeOffline('YF1|a|answer');
  }

  @override
  OfflineCodeKind? offlineCodeKind(String text) =>
      text.startsWith('YF1|o|') ? OfflineCodeKind.invite : (text.startsWith('YF1|a|') ? OfflineCodeKind.answer : null);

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

/// Nearby mode with a test in place of the server and the other devices.
class FakeNearby implements NearbySession {
  final updates = StreamController<NearbyUpdate>(sync: true);
  String name = '';
  String kind = '';
  List<KeptPairing> pairs = const [];
  int _sids = 0;

  /// What was sent: (device id, items, text) by transfer id.
  final sent = <String, (String, List<SendItem>, String?)>{};
  final accepted = <String, String>{};
  final declined = <String>[];
  final cancelled = <String>[];
  final said = <String>[];
  ShareProblem? sendProblem;

  void add(NearbyEvent event, {
    NearbyStatus? status,
    List<NearbyDevice> devices = const [],
    String? text,
    String? name,
    String? secret,
    int seconds = 0,
    TransferRequest? request,
    TransferState? transfer,
    List<String> saved = const [],
  }) => updates.add(
    NearbyUpdate(
      event: event,
      status: status,
      devices: devices,
      text: text,
      name: name,
      secret: secret,
      seconds: seconds,
      request: request,
      transfer: transfer,
      saved: saved,
    ),
  );

  @override
  Stream<NearbyUpdate> run() => updates.stream;
  @override
  Future<String> send(String to, {required List<SendItem> items, String? text}) async {
    if (sendProblem != null) throw sendProblem!;
    final sid = 'sid${++_sids}';
    sent[sid] = (to, items, text);
    return sid;
  }

  @override
  bool accept(String sid, String folder) {
    accepted[sid] = folder;
    return true;
  }

  @override
  void decline(String sid) => declined.add(sid);
  @override
  void cancel(String sid) => cancelled.add(sid);
  @override
  void rename(String name) => said.add('rename $name');
  @override
  void pairStart() => said.add('pair-start');
  @override
  void pairCancel() => said.add('pair-cancel');
  @override
  void pairJoin(String code) => said.add('pair-join $code');
  @override
  void pairConfirm() => said.add('pair-confirm');
  @override
  void setPairs(List<KeptPairing> pairs) {
    this.pairs = pairs;
    said.add('pair-keys ${[for (final p in pairs) p.key].join(',')}');
  }
  @override
  void roomCreate() => said.add('room-create');
  @override
  void roomJoin(String code) => said.add('room-join $code');
  @override
  void roomLeave() => said.add('room-leave');

  /// Who answers at an address (its name), or why nothing does.
  String foundName = 'Attic PC';
  AddressProblem? findProblem;
  List<String> mine = const ['192.168.1.5'];
  @override
  Future<String> findAt(String address) async {
    said.add('find $address');
    if (findProblem != null) throw findProblem!;
    return foundName;
  }

  @override
  void askAt(List<String> addresses) => said.add('ask-at ${addresses.join(',')}');
  @override
  List<String> addresses() => mine;
  @override
  void close() => said.add('close');
}

/// A connection made offline, with a test on the other side.
class FakeOffline implements OfflineSession {
  FakeOffline(this.code);

  @override
  final String code;
  final updates = StreamController<OfflineUpdate>(sync: true);
  String? answered;
  OfflineProblem? answerProblem;
  final sent = <(List<SendItem>, String?)>[];
  bool closed = false;

  void add(
    OfflineEvent event, {
    String? name,
    String? device,
    String? platform,
    TransferRequest? request,
    TransferState? transfer,
  }) =>
      updates.add(
        OfflineUpdate(
          event: event,
          name: name,
          device: device,
          platform: platform,
          request: request,
          transfer: transfer,
          text: null,
          saved: const [],
        ),
      );

  @override
  OfflineProblem? answer(String code) {
    if (answerProblem != null) return answerProblem;
    answered = code;
    return null;
  }

  @override
  Stream<OfflineUpdate> run() => updates.stream;
  @override
  Future<String> send({required List<SendItem> items, String? text}) async {
    sent.add((items, text));
    return 'off${sent.length}';
  }

  @override
  bool accept(String sid, String folder) => true;
  @override
  void decline(String sid) {}
  @override
  void cancel(String sid) {}
  @override
  void close() => closed = true;
}

/// A transfer as the core would report it.
TransferState transferState(
  String sid, {
  required TransferPhase phase,
  bool outgoing = true,
  String code = '',
  int moved = 0,
  int total = 0,
  TransferProblem? problem,
}) => TransferState(
  sid: sid,
  peer: '',
  outgoing: outgoing,
  phase: phase,
  code: code,
  moved: moved,
  arrived: moved,
  total: total,
  reconnecting: false,
  problem: problem,
);

class FakeDevice extends Device {
  /// A phone, unless a test says it's a computer.
  @override
  bool desktop = false;
  @override
  bool canShare = true;
  List<String> picks = const [];
  String? savedName = 'Quiet Otter';
  List<Pairing> paired = const [];

  /// What the camera "sees" the next time a page scans.
  String? scans;
  Incoming? openedWith;
  final handed = StreamController<Incoming>.broadcast(sync: true);
  final busyCalls = <bool>[];

  @override
  Future<String?> scanCode(BuildContext context, {required String title, required String hint}) async => scans;
  @override
  Future<Incoming?> opening() async => openedWith;
  @override
  Stream<Incoming> get incoming => handed.stream;
  @override
  Future<void> busy(bool on, {String title = '', String text = ''}) async => busyCalls.add(on);
  @override
  Future<String?> name() async => savedName;
  @override
  Future<void> setName(String name) async => savedName = name;
  @override
  Future<List<Pairing>> pairings() async => paired;
  @override
  Future<void> setPairings(List<Pairing> pairings) async => paired = pairings;
  bool acceptPaired = true;
  List<String> foundAt = const [];

  /// On a computer: how it runs, as last saved, and what the app told it.
  bool running = true;
  bool onTop = false;
  bool startsWith = false;
  final desktopCalls = <String>[];
  @override
  Future<bool> keepsRunning() async => running;
  @override
  Future<void> setKeepsRunning(bool on) async => running = on;
  @override
  Future<bool> staysOnTop() async => onTop;
  @override
  Future<void> setStaysOnTop(bool on) async => onTop = on;
  @override
  Future<bool> backgroundNoted() async => false;
  @override
  Future<void> runInBackground(bool on, {required String open, required String quit, String note = ''}) async =>
      desktopCalls.add('background $on: $open / $quit');
  @override
  Future<void> keepOnTop(bool on) async => desktopCalls.add('on top $on');
  @override
  Future<void> attention() async => desktopCalls.add('attention');
  @override
  Future<void> quit() async => desktopCalls.add('quit');
  @override
  Future<bool> startsWithSystem() async => startsWith;
  @override
  Future<void> setStartsWithSystem(bool on) async => startsWith = on;
  @override
  Future<bool> acceptsPaired() async => acceptPaired;
  @override
  Future<void> setAcceptsPaired(bool on) async => acceptPaired = on;

  /// What [chime] was asked to say, while sounds are on.
  bool sounds = true;
  final chimed = <Chime>[];
  @override
  Future<void> chime(Chime kind) async {
    if (sounds) chimed.add(kind);
  }

  @override
  Future<bool> soundsOn() async => sounds;
  @override
  Future<void> setSounds(bool on) async => sounds = on;

  /// The site's notification service, when a test gives it one, and how it's reached.
  NotifyService? notify;
  @override
  http.Client? newsHttp;
  /// The version it ran before this start (null: its first start).
  String? previous = appVersion;
  @override
  Future<NotifyService?> notifyService(String site) async => notify;
  @override
  Future<String> newsId() async => 'anon-0123456789abcdef01234567';
  @override
  Future<String?> get previousVersion async => previous;

  /// The announcements as notifications: whether this phone can have them,
  /// whether Android lets the app show them (and does once asked), the token,
  /// whether they're wanted, and what was asked of it.
  bool pushAvailable = false;
  bool notificationsAllowed = true;
  bool allowWhenAsked = true;
  String? token = 'fcm-token-1';
  bool pushWantedSetting = true;
  final pushCalls = <String>[];
  @override
  Future<({bool available, bool allowed})> pushState() async => (available: pushAvailable, allowed: notificationsAllowed);
  @override
  Future<bool> allowNotifications() async {
    pushCalls.add('allow');
    if (allowWhenAsked) notificationsAllowed = true;
    return notificationsAllowed;
  }

  @override
  Future<String?> pushToken(String name) async {
    pushCalls.add('token $name');
    return token;
  }

  @override
  Future<void> pushOff() async => pushCalls.add('off');
  @override
  Future<bool> pushWanted() async => pushWantedSetting;
  @override
  Future<void> setPushWanted(bool on) async => pushWantedSetting = on;
  @override
  Future<List<String>> addresses() async => foundAt;
  @override
  Future<void> setAddresses(List<String> addresses) async => foundAt = addresses;
  String? clipboard;
  String? copied;
  RelaySetting? savedRelay;
  String look = 'system';
  final opened = <String>[];

  @override
  Future<RelaySetting?> relay() async => savedRelay;
  @override
  Future<void> setRelay(RelaySetting? relay) async => savedRelay = relay;
  @override
  Future<String> appearance() async => look;
  @override
  Future<void> setAppearance(String appearance) async => look = appearance;
  @override
  Future<bool> open(String url) async {
    opened.add(url);
    return true;
  }

  /// Files opened in another app, and what the device has received.
  final openedFiles = <String>[];
  List<ReceivedFile> receivedFiles = const [];
  @override
  Future<bool> openFile(String path) async {
    openedFiles.add(path);
    return true;
  }

  @override
  Future<List<ReceivedFile>> received() async => receivedFiles;

  @override
  bool get canOpenWifiSettings => true;
  @override
  Future<void> openWifiSettings() async => opened.add('wifi-settings');
  String? sharedText;
  List<String>? sharedFiles;
  String? language;

  @override
  Future<List<SendItem>> pickFiles() async => [for (final path in picks) itemAt(path)];

  /// The folder the person "picks": its files by their paths in it, or more than can go.
  List<String> folder = const [];
  bool folderTooBig = false;
  @override
  Future<FolderPick> pickFolder() async => FolderPick([
    for (final path in folder) SendItem(path: '', fd: 7, name: path),
  ], tooMany: folderTooBig);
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

  /// The hotspot this phone "makes", or why it can't; whether it's on, and
  /// the phone ending it by itself.
  @override
  bool canMakeHotspot = true;
  WifiNetwork hotspotMade = const WifiNetwork('AndroidShare_4821', 'k7;mq"2x');
  HotspotProblem? hotspotProblem;
  bool hotspotOn = false;
  final hotspotGone = StreamController<void>.broadcast(sync: true);

  @override
  Future<WifiNetwork> startHotspot() async {
    if (hotspotProblem != null) throw hotspotProblem!;
    hotspotOn = true;
    return hotspotMade;
  }

  @override
  Future<void> stopHotspot() async => hotspotOn = false;
  @override
  Stream<void> get hotspotEnded => hotspotGone.stream;

  /// The history as the app last saved it, whether one is kept, and the
  /// saved files that aren't where they were any more.
  List<Object?> keptHistory = const [];
  bool historyOn = true;
  final gone = <String>{};

  @override
  Future<bool> keepsHistory() async => historyOn;
  @override
  Future<void> setKeepsHistory(bool on) async => historyOn = on;
  @override
  Future<List<Object?>> history() async => keptHistory;
  @override
  Future<void> setHistory(List<Object?> entries) async => keptHistory = entries;
  @override
  Future<bool> stillThere(String path) async => !gone.contains(path);

  @override
  String version = '';
  @override
  String updates = '';
  @override
  List<String> packages = const ['android-arm64-v8a.apk', 'android-universal.apk'];

  /// What GitHub has, or why it can't be asked.
  List<Release> published = const [];
  Object? releasesProblem;

  @override
  Future<List<Release>> releases() async {
    if (releasesProblem != null) throw releasesProblem!;
    return published;
  }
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

/// The app on a phone-size screen (or another: a TV's, say), with a fake core and device.
Future<void> pumpApp(
  WidgetTester tester, {
  required FakeBackend backend,
  required FakeDevice device,
  Widget? home,
  Brightness brightness = Brightness.light,
  Size size = const Size(780, 1688),
}) async {
  tester.view.physicalSize = size;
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

/// What the app asks of the device it runs on: choosing files, a folder to
/// save into, what other apps hand it, staying alive while a transfer runs,
/// the share sheet, the clipboard, and remembering a few settings. Behind one
/// class, so tests can stand in for a phone.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'package:flutter/widgets.dart' show BuildContext, Navigator;
import 'package:material_ui/material_ui.dart' show MaterialPageRoute;

import 'app.dart' show appVersion;
import 'backend.dart' show RelayMode, RelaySetting, SendItem;
import 'pages/scan.dart';
import 'updates.dart';

/// A folder received files are saved into.
class SaveFolder {
  const SaveFolder(this.path, this.shown);

  /// Where it is on the device.
  final String path;

  /// How to say where it is: "Download/yourfile.here".
  final String shown;
}

/// What the app was opened with, or handed while open: a link to receive
/// from, or files or a text another app shared to send.
class Incoming {
  const Incoming({this.link, this.items = const [], this.text});

  final String? link;
  final List<SendItem> items;
  final String? text;

  bool get isEmpty => link == null && items.isEmpty && (text == null || text!.isEmpty);
}

/// What's in a folder the person picked to send: its files, each named by its
/// path from the folder up. `tooMany`: it holds more than can go at once.
class FolderPick {
  const FolderPick(this.items, {this.tooMany = false});

  final List<SendItem> items;
  final bool tooMany;
}

/// A device this one is paired with.
class Pairing {
  const Pairing(this.key, this.name);

  final String key;
  final String name;
}

class Device {
  // The Android side: android/app/src/main/kotlin/…/MainActivity.kt.
  static const _channel = MethodChannel('app.yourfile.here/device');
  final _incoming = StreamController<Incoming>.broadcast();
  bool _listening = false;

  /// The files the person picks to send; empty if they pick none. On Android
  /// each is a file descriptor open on what was picked, read where it is; one
  /// that can't be read that way comes as a copy in the app's cache.
  Future<List<SendItem>> pickFiles() async {
    if (!Platform.isAndroid) return const [];
    return _items(await _channel.invokeMethod<Object?>('pick'));
  }

  /// A folder the person picks to send, with everything in it; nothing if
  /// they pick none.
  Future<FolderPick> pickFolder() async {
    if (!Platform.isAndroid) return const FolderPick([]);
    final picked = await _channel.invokeMethod<Object?>('pickFolder');
    if (picked is! Map) return const FolderPick([]);
    return FolderPick(_items(picked['items']), tooMany: picked['tooMany'] == true);
  }

  /// What the app was opened with: a link that was tapped, or what another app shared to it.
  Future<Incoming?> opening() async {
    if (!Platform.isAndroid) return null;
    final incoming = _incomingOf(await _channel.invokeMethod<Object?>('opening'));
    return incoming.isEmpty ? null : incoming;
  }

  /// The same, for what comes while the app is open.
  Stream<Incoming> get incoming {
    if (!_listening && Platform.isAndroid) {
      _listening = true;
      _channel.setMethodCallHandler((call) async {
        if (call.method == 'incoming') {
          final incoming = _incomingOf(call.arguments);
          if (!incoming.isEmpty) _incoming.add(incoming);
        }
      });
    }
    return _incoming.stream;
  }

  /// What a QR code says, read with the camera (or pasted instead); null if the person gives up.
  Future<String?> scanCode(BuildContext context, {required String title, required String hint}) => Navigator.of(
    context,
  ).push<String>(MaterialPageRoute<String>(builder: (_) => ScanPage(title: title, hint: hint)));

  /// A transfer is under way (or none is any more): while one is, Android
  /// keeps the app running in the background, with a notification that says so.
  Future<void> busy(bool on, {String title = '', String text = ''}) async {
    if (!Platform.isAndroid) return;
    try {
      await _channel.invokeMethod<void>('busy', {'on': on, 'title': title, 'text': text});
    } catch (_) {
      // Without it the transfer still runs while the app is in front.
    }
  }

  /// Lets go of the copies made of what was sent.
  Future<void> forgetPicked() async {
    if (!Platform.isAndroid) return;
    try {
      await _channel.invokeMethod<void>('forget');
    } catch (_) {
      // Nothing to clear, or nowhere to: the system empties the cache itself.
    }
  }

  static List<SendItem> _items(Object? list) => [
    for (final item in (list as List?) ?? const [])
      if (item is Map)
        SendItem(
          path: (item['path'] as String?) ?? '',
          fd: (item['fd'] as int?) ?? -1,
          name: (item['name'] as String?) ?? '',
        ),
  ];

  static Incoming _incomingOf(Object? value) {
    if (value is! Map) return const Incoming();
    return Incoming(link: value['link'] as String?, items: _items(value['items']), text: value['text'] as String?);
  }

  /// Where received files go: the device's Downloads when the app may write
  /// there (Android 11 and later let an app keep its own files there), its own
  /// folder otherwise.
  Future<SaveFolder> saveFolder() async {
    const name = 'yourfile.here';
    if (Platform.isAndroid) {
      // The app's own folder on shared storage is .../Android/data/<app>/files:
      // what's before "Android" is the storage's root.
      final own = await getExternalStorageDirectory();
      final at = own?.path.indexOf('/Android/') ?? -1;
      if (own != null && at > 0) {
        final downloads = Directory('${own.path.substring(0, at)}/Download/$name');
        if (await _writable(downloads)) return SaveFolder(downloads.path, 'Download/$name');
      }
      if (own != null && await _writable(own)) return SaveFolder(own.path, name);
    } else {
      final downloads = await getDownloadsDirectory();
      if (downloads != null) {
        final folder = Directory('${downloads.path}/$name');
        if (await _writable(folder)) return SaveFolder(folder.path, '${baseNameOf(downloads.path)}/$name');
      }
    }
    final own = await getApplicationDocumentsDirectory();
    return SaveFolder(own.path, name);
  }

  Future<bool> _writable(Directory folder) async {
    try {
      await folder.create(recursive: true);
      final probe = File('${folder.path}/.yourfile-${DateTime.now().microsecondsSinceEpoch}');
      await probe.writeAsBytes(const [], flush: true);
      await probe.delete();
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Hands a link (or any text) to the system's share sheet.
  Future<void> shareText(String text) => SharePlus.instance.share(ShareParams(text: text));

  /// Hands files to the system's share sheet: to open them, or pass them on.
  Future<void> shareFiles(List<String> paths) =>
      SharePlus.instance.share(ShareParams(files: [for (final path in paths) XFile(path)]));

  Future<void> copy(String text) => Clipboard.setData(ClipboardData(text: text));

  Future<String?> clipboardText() async => (await Clipboard.getData(Clipboard.kTextPlain))?.text;

  /// This device's name among the others, once it has one.
  Future<String?> name() async => (await _settings())['name'] as String?;

  Future<void> setName(String name) => _set('name', name);

  /// The devices this one is paired with.
  Future<List<Pairing>> pairings() async => [
    for (final p in ((await _settings())['pairings'] as List?) ?? const [])
      if (p is Map && p['key'] is String) Pairing(p['key'] as String, (p['name'] as String?) ?? ''),
  ];

  Future<void> setPairings(List<Pairing> pairings) => _set('pairings', [
    for (final p in pairings) {'key': p.key, 'name': p.name},
  ]);

  Future<void> _set(String key, Object? value) async {
    final settings = await _settings();
    if (value == null) {
      settings.remove(key);
    } else {
      settings[key] = value;
    }
    try {
      await (await _settingsFile()).writeAsString(json.encode(settings), flush: true);
    } catch (_) {
      // It lasts until the app closes.
    }
  }

  /// This device's own relay, if one was saved.
  Future<RelaySetting?> relay() async {
    final saved = (await _settings())['relay'];
    if (saved is! Map) return null;
    final urls = saved['urls'];
    if (urls is! List || saved['username'] is! String || saved['password'] is! String) return null;
    return RelaySetting(
      urls: [for (final url in urls) '$url'],
      username: saved['username'] as String,
      password: saved['password'] as String,
      mode: RelayMode.values.firstWhere((m) => m.name == saved['mode'], orElse: () => RelayMode.alongside),
    );
  }

  /// Keeps it on this device only (the app's own files, which no other app reads), or forgets it.
  Future<void> setRelay(RelaySetting? relay) => _set(
    'relay',
    relay == null
        ? null
        : {'urls': relay.urls, 'username': relay.username, 'password': relay.password, 'mode': relay.mode.name},
  );

  /// Light, dark, or following the device (`system`).
  Future<String> appearance() async => (await _settings())['appearance'] as String? ?? 'system';

  Future<void> setAppearance(String appearance) => _set('appearance', appearance);

  /// Opens a page in the browser, or a new email. False if nothing could.
  Future<bool> open(String url) async {
    try {
      return await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }

  /// This copy's version (the repository's VERSION when it was built).
  String get version => appVersion;

  /// Where this copy came from, for Check for updates: `stable` or `pre` for
  /// an APK from GitHub (`pre` sees test versions too); empty when it came
  /// from an app store, which updates it, or was built by hand.
  String get updates => const String.fromEnvironment('UPDATES');

  /// The kind of processor it runs on, as the APKs are named.
  String get abi {
    final dart = Platform.version;
    if (dart.contains('android_arm64')) return 'arm64-v8a';
    if (dart.contains('android_arm')) return 'armeabi-v7a';
    if (dart.contains('android_x64')) return 'x86_64';
    return 'universal';
  }

  /// The app's releases on GitHub. Throws if they can't be had.
  Future<List<Release>> releases() async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final request = await client.getUrl(
        Uri.https('api.github.com', '/repos/$releasesRepository/releases', {'per_page': '20'}),
      );
      request.headers
        ..set(HttpHeaders.acceptHeader, 'application/vnd.github+json')
        ..set(HttpHeaders.userAgentHeader, 'yourfile.here');
      final response = await request.close().timeout(const Duration(seconds: 20));
      final body = await response.transform(utf8.decoder).join().timeout(const Duration(seconds: 20));
      if (response.statusCode != HttpStatus.ok) throw HttpException('GitHub answered ${response.statusCode}');
      return Release.listFrom(json.decode(body));
    } finally {
      client.close(force: true);
    }
  }

  /// The language the person chose, or null to follow the device's.
  Future<String?> chosenLanguage() async => (await _settings())['language'] as String?;

  Future<void> chooseLanguage(String? code) async {
    final settings = await _settings();
    if (code == null) {
      settings.remove('language');
    } else {
      settings['language'] = code;
    }
    try {
      await (await _settingsFile()).writeAsString(json.encode(settings), flush: true);
    } catch (_) {
      // It lasts until the app closes.
    }
  }

  Future<File> _settingsFile() async => File('${(await getApplicationSupportDirectory()).path}/settings.json');

  Future<Map<String, Object?>> _settings() async {
    try {
      return (json.decode(await (await _settingsFile()).readAsString()) as Map).cast<String, Object?>();
    } catch (_) {
      return {};
    }
  }
}

String baseNameOf(String path) => path.substring(path.lastIndexOf(Platform.pathSeparator) + 1);

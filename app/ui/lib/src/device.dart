/// What the app asks of the device it runs on: choosing files, a folder to
/// save into, what other apps hand it, staying alive while a transfer runs,
/// the share sheet, the clipboard, and remembering a few settings. Behind one
/// class, so tests can stand in for a phone.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:file_selector/file_selector.dart' as selector;
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'package:flutter/widgets.dart' show BuildContext, Navigator;
import 'package:material_ui/material_ui.dart' show MaterialPageRoute;

import 'app.dart' show appVersion;
import 'backend.dart' show KeptPairing, RelayMode, RelaySetting, SendItem, itemAt;
import 'desktop.dart';
import 'kept.dart';
import 'news.dart' show NotifyService;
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

/// A file this device received, in its folder for them.
class ReceivedFile {
  const ReceivedFile(this.path, this.name, this.size, this.modified);

  final String path;

  /// Its path in the folder ("Trip/beach.jpg").
  final String name;
  final int size;
  final DateTime modified;
}

/// What the app was opened with, or handed while open: a link to receive
/// from, or files or a text another app shared to send.
class Incoming {
  const Incoming({this.link, this.items = const [], this.text, this.nearby = false, this.news});

  final String? link;
  final List<SendItem> items;
  final String? text;

  /// Nothing handed over: the app was opened to show Around you (Android's Quick Settings tile).
  final bool nearby;

  /// An announcement's notification, tapped (Android): its id, url and delivery (News.tapped).
  final Map<String, String?>? news;

  bool get isEmpty => link == null && items.isEmpty && (text == null || text!.isEmpty) && !nearby && news == null;
}

/// What's in a folder the person picked to send: its files, each named by its
/// path from the folder up. `tooMany`: it holds more than can go at once.
class FolderPick {
  const FolderPick(this.items, {this.tooMany = false});

  final List<SendItem> items;
  final bool tooMany;
}

/// A Wi-Fi network this phone made for another device to join.
class WifiNetwork {
  const WifiNetwork(this.name, this.password);

  final String name;
  final String password;

  /// What a camera reads to join it: the way Wi-Fi networks are written in a QR code.
  String get joinCode => 'WIFI:T:WPA;S:${_escaped(name)};P:${_escaped(password)};;';

  static String _escaped(String text) => text.replaceAllMapped(RegExp(r'[\\;,:"]'), (m) => '\\${m[0]}');
}

/// Why this phone has no network of its own to offer.
enum HotspotProblem {
  /// The person didn't allow what Android wants before an app may make one.
  permission,

  /// Location is off in the phone's settings, which Android up to 12 wants on.
  location,

  /// The phone won't make one.
  unavailable,
}

/// A device this one is paired with.
class Pairing {
  const Pairing(this.key, this.name, [this.secret]);

  final String key;
  final String name;

  /// The secret only the two devices know (base64url), when they paired end
  /// to end. A pairing made with an older version has none: the server made
  /// up its key, so what that device sends asks first.
  final String? secret;

  /// As the core takes it.
  KeptPairing get kept => KeptPairing(key: key, secret: secret);
}

/// What a [Device.chime] says: something is offered, or a transfer is done.
enum Chime { offer, done }

class Device {
  // The Android side: android/app/src/main/kotlin/…/MainActivity.kt; a
  // computer's: windows/runner/flutter_window.cpp, macos/Runner/AppDelegate.swift
  // and linux/runner/my_application.cc.
  static const _channel = MethodChannel('app.yourfile.here/device');

  /// The settings file (kept.dart): written whole, one change after another.
  late final _kept = KeptJson(() async => File('${(await getApplicationSupportDirectory()).path}/settings.json'));

  /// What the app was started with on a computer: files to send (Windows'
  /// Send to, a file manager's Open with) and `--hidden` when it started
  /// with the computer. Set by main.
  static List<String> arguments = const [];

  /// An Android TV: it opens on Around you, picks what to send from what it
  /// received (a TV has no file picker), and opens what arrives. Set by [detect].
  bool tv = false;

  /// Finds out what kind of device this is, before the app starts.
  Future<void> detect() async {
    if (!Platform.isAndroid) return;
    try {
      tv = await _channel.invokeMethod<bool>('tv') ?? false;
    } catch (_) {
      // A phone, then.
    }
  }

  /// Opens a received file in an app that shows it; false if nothing could.
  Future<bool> openFile(String path) async {
    if (!Platform.isAndroid) return open(Uri.file(path).toString());
    try {
      return await _channel.invokeMethod<bool>('openFile', {'path': path}) ?? false;
    } catch (_) {
      return false;
    }
  }

  /// What this device has received: the files in its folder for them, the newest first.
  Future<List<ReceivedFile>> received() async {
    final folder = Directory((await saveFolder()).path);
    final found = <ReceivedFile>[];
    try {
      await for (final entity in folder.list(recursive: true, followLinks: false)) {
        if (entity is! File) continue;
        final stat = await entity.stat();
        final name = entity.path.startsWith(folder.path) ? entity.path.substring(folder.path.length + 1) : entity.path;
        found.add(ReceivedFile(entity.path, name, stat.size, stat.modified));
        if (found.length >= 2000) break;
      }
    } catch (_) {
      // A folder that isn't there yet, or can't be read: what was found so far.
    }
    found.sort((a, b) => b.modified.compareTo(a.modified));
    return found;
  }
  final _incoming = StreamController<Incoming>.broadcast();
  final _hotspotEnded = StreamController<void>.broadcast();
  bool _listening = false;

  /// On a computer: files are picked by their paths, and what's received is
  /// shown in its folder rather than handed to another app.
  bool get desktop => Platform.isLinux || Platform.isWindows || Platform.isMacOS;

  /// The files the person picks to send; empty if they pick none. On Android
  /// each is a file descriptor open on what was picked, read where it is; one
  /// that can't be read that way comes as a copy in the app's cache. On a
  /// computer each is its path.
  Future<List<SendItem>> pickFiles() async {
    if (desktop) {
      return [
        for (final file in await selector.openFiles())
          if (file.path.isNotEmpty) SendItem(path: file.path, fd: -1, name: file.name),
      ];
    }
    if (!Platform.isAndroid) return const [];
    return _items(await _channel.invokeMethod<Object?>('pick'));
  }

  /// A folder the person picks to send, with everything in it; nothing if
  /// they pick none. On a computer it's the folder's path, which the core walks.
  Future<FolderPick> pickFolder() async {
    if (desktop) {
      final folder = await selector.getDirectoryPath();
      return FolderPick([
        if (folder != null && folder.isNotEmpty) SendItem(path: folder, fd: -1, name: baseNameOf(folder)),
      ]);
    }
    if (!Platform.isAndroid) return const FolderPick([]);
    final picked = await _channel.invokeMethod<Object?>('pickFolder');
    if (picked is! Map) return const FolderPick([]);
    return FolderPick(_items(picked['items']), tooMany: picked['tooMany'] == true);
  }

  /// What the app was opened with: a link that was tapped, or what another
  /// app shared to it; on a computer, the files it was started with or handed
  /// before the interface was there to take them.
  Future<Incoming?> opening() async {
    if (desktop) {
      final paths = [
        for (final argument in arguments)
          if (!argument.startsWith('-') && FileSystemEntity.typeSync(argument) != FileSystemEntityType.notFound)
            argument,
      ];
      try {
        final handed = await _channel.invokeMethod<Object?>('opening');
        if (handed is Map) paths.addAll(_strings(handed['paths']));
      } catch (_) {
        // A computer that doesn't hand anything over: its own command line only.
      }
      return paths.isEmpty ? null : Incoming(items: [for (final path in paths) itemAt(path)]);
    }
    if (!Platform.isAndroid) return null;
    final incoming = _incomingOf(await _channel.invokeMethod<Object?>('opening'));
    return incoming.isEmpty ? null : incoming;
  }

  /// The same, for what comes while the app is open.
  Stream<Incoming> get incoming {
    _listen();
    return _incoming.stream;
  }

  /// What the system tells the app unasked: something handed to it, its
  /// hotspot gone, or (Windows) that the first close's note was shown.
  void _listen() {
    if (_listening || !(Platform.isAndroid || desktop)) return;
    _listening = true;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'incoming') {
        final incoming = _incomingOf(call.arguments);
        if (!incoming.isEmpty) _incoming.add(incoming);
      } else if (call.method == 'hotspotEnded') {
        _hotspotEnded.add(null);
      } else if (call.method == 'noted') {
        await _set('backgroundNoted', true);
      }
    });
  }

  /// Whether this device can make a Wi-Fi network of its own for another to
  /// join (Connect offline): an Android phone can, and a Windows computer
  /// whose Wi-Fi does Wi-Fi Direct (windows/runner/hotspot.cpp). macOS gives
  /// apps no way to.
  bool get canMakeHotspot => Platform.isAndroid || Platform.isWindows;

  /// Makes the network: a hotspot with no internet behind it, there for as
  /// long as the app is open or until [stopHotspot]. Android asks the person
  /// first. Throws a [HotspotProblem].
  Future<WifiNetwork> startHotspot() async {
    if (!canMakeHotspot) throw HotspotProblem.unavailable;
    _listen();
    Object? made;
    try {
      made = await _channel.invokeMethod<Object?>('hotspot');
    } catch (_) {
      throw HotspotProblem.unavailable;
    }
    if (made is Map && made['name'] is String && made['password'] is String) {
      return WifiNetwork(made['name'] as String, made['password'] as String);
    }
    throw switch (made is Map ? made['problem'] : null) {
      'permission' => HotspotProblem.permission,
      'location' => HotspotProblem.location,
      _ => HotspotProblem.unavailable,
    };
  }

  Future<void> stopHotspot() async {
    if (!canMakeHotspot) return;
    try {
      await _channel.invokeMethod<void>('hotspotStop');
    } catch (_) {
      // It ends with the app at the latest.
    }
  }

  /// The network is gone without having been stopped here (the phone ended it).
  Stream<void> get hotspotEnded {
    _listen();
    return _hotspotEnded.stream;
  }

  /// What a QR code says, read with the camera (or pasted instead); null if the person gives up.
  Future<String?> scanCode(BuildContext context, {required String title, required String hint}) => Navigator.of(context)
      .push<String>(
        MaterialPageRoute<String>(
          builder: (_) => ScanPage(title: title, hint: hint),
        ),
      );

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

  static List<String> _strings(Object? list) => [
    for (final item in (list as List?) ?? const [])
      if (item is String) item,
  ];

  static Incoming _incomingOf(Object? value) {
    if (value is! Map) return const Incoming();
    return Incoming(
      link: value['link'] as String?,
      items: [..._items(value['items']), for (final path in _strings(value['paths'])) itemAt(path)],
      text: value['text'] as String?,
      nearby: value['tab'] == 'nearby',
      news: value['news'] is Map && (value['news'] as Map)['id'] is String
          ? {
              for (final key in const ['id', 'url', 'delivery'])
                key: (value['news'] as Map)[key] is String ? (value['news'] as Map)[key] as String : null,
            }
          : null,
    );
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

  /// Whether the system has a share sheet to hand a link to (Linux has none).
  bool get canShare => !Platform.isLinux;

  /// Hands a link (or any text) to the system's share sheet.
  Future<void> shareText(String text) async {
    try {
      await SharePlus.instance.share(ShareParams(text: text));
    } catch (_) {
      // Nothing to share it with: the link can still be copied.
    }
  }

  /// Hands files to the system's share sheet: to open them, or pass them on.
  /// On a computer, opens the folder they're in instead.
  Future<void> shareFiles(List<String> paths) async {
    if (!desktop) {
      await SharePlus.instance.share(ShareParams(files: [for (final path in paths) XFile(path)]));
    } else if (paths.isNotEmpty) {
      await open(Uri.directory(File(paths.first).parent.path).toString());
    }
  }

  Future<void> copy(String text) => Clipboard.setData(ClipboardData(text: text));

  Future<String?> clipboardText() async => (await Clipboard.getData(Clipboard.kTextPlain))?.text;

  /// This device's name among the others, once it has one.
  Future<String?> name() async => (await _settings())['name'] as String?;

  Future<void> setName(String name) => _set('name', name);

  /// The devices this one is paired with.
  Future<List<Pairing>> pairings() async => [
    for (final p in ((await _settings())['pairings'] as List?) ?? const [])
      if (p is Map && p['key'] is String)
        Pairing(p['key'] as String, (p['name'] as String?) ?? '', p['secret'] is String ? p['secret'] as String : null),
  ];

  /// Keeps them in the app's own files, which no other app reads (nor a backup: see AndroidManifest.xml).
  Future<void> setPairings(List<Pairing> pairings) => _set('pairings', [
    for (final p in pairings) {'key': p.key, 'name': p.name, if (p.secret != null) 'secret': p.secret},
  ]);

  Future<void> _set(String key, Object? value) async {
    try {
      await _kept.update((settings) {
        if (value == null) {
          settings.remove(key);
        } else {
          settings[key] = value;
        }
      });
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

  /// Whether what paired devices send is saved without asking (it is unless turned off).
  Future<bool> acceptsPaired() async => (await _settings())['acceptPaired'] != false;

  Future<void> setAcceptsPaired(bool on) => _set('acceptPaired', on ? null : false);

  /// The addresses other devices were found at, newest first.
  Future<List<String>> addresses() async => [
    for (final address in ((await _settings())['addresses'] as List?) ?? const [])
      if (address is String) address,
  ];

  Future<void> setAddresses(List<String> addresses) => _set('addresses', addresses.isEmpty ? null : addresses);

  // ---- How the app runs on a computer

  /// Whether closing the window leaves the app running, to receive: on unless
  /// turned off on Windows and macOS, which show it in the notification area
  /// or the menu bar; off unless turned on on Linux, which may have nowhere
  /// to show it.
  Future<bool> keepsRunning() async => (await _settings())['background'] as bool? ?? !Platform.isLinux;

  Future<void> setKeepsRunning(bool on) => _set('background', on);

  /// Whether the window stays above the others.
  Future<bool> staysOnTop() async => (await _settings())['onTop'] == true;

  Future<void> setStaysOnTop(bool on) => _set('onTop', on ? true : null);

  /// Whether the note the first close shows (Windows) has been shown.
  Future<bool> backgroundNoted() async => (await _settings())['backgroundNoted'] == true;

  /// Tells the computer how the app runs: in the background or not, with the
  /// words its icon's menu shows, and what the first close says.
  Future<void> runInBackground(bool on, {required String open, required String quit, String note = ''}) async {
    if (!desktop) return;
    try {
      await _channel.invokeMethod<void>('background', {
        'on': on,
        'tip': 'yourfile.here',
        'open': open,
        'quit': quit,
        'note': note,
      });
    } catch (_) {
      // A computer without it: the window closes the app, as before.
    }
  }

  /// Keeps the window above the others, or no longer.
  Future<void> keepOnTop(bool on) async {
    if (!desktop) return;
    try {
      await _channel.invokeMethod<void>('onTop', {'on': on});
    } catch (_) {
      // A computer without it.
    }
  }

  /// Something arrived: a hidden window shows, without taking the focus, and
  /// asks for the person's attention.
  /// A sound, and on a phone a short vibration, when something is offered
  /// and when a transfer is done, unless it's turned off ([soundsOn]). As the
  /// phone's own notifications: nothing in silent mode or Do not disturb, only
  /// the vibration when it's set to vibrate. On a computer, the system's alert
  /// sound. At most one of each kind a second and a half, so many at once
  /// sound once.
  Future<void> chime(Chime kind) async {
    final now = DateTime.now();
    final last = _chimed[kind];
    if (last != null && now.difference(last) < const Duration(milliseconds: 1500)) return;
    _chimed[kind] = now;
    if (!await soundsOn()) return;
    try {
      if (Platform.isAndroid) {
        await _channel.invokeMethod<void>('chime', {'kind': kind.name});
      } else if (desktop) {
        await SystemSound.play(SystemSoundType.alert);
      }
    } catch (_) {
      // Quietly, then.
    }
  }

  final _chimed = <Chime, DateTime>{};

  /// Whether [chime] sounds (it does unless turned off).
  Future<bool> soundsOn() async => (await _settings())['sounds'] != false;

  Future<void> setSounds(bool on) => _set('sounds', on ? null : false);

  /// The site's notification service, for its announcements and statistics
  /// (GET /api/notify): null when it has none, or can't be reached.
  Future<NotifyService?> notifyService(String site) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final request = await client.getUrl(Uri.parse('$site/api/notify'));
      request.headers.set(HttpHeaders.userAgentHeader, 'yourfile.here');
      final response = await request.close().timeout(const Duration(seconds: 20));
      final body = await response.transform(utf8.decoder).join().timeout(const Duration(seconds: 20));
      if (response.statusCode != HttpStatus.ok) return null;
      return NotifyService.fromJson(json.decode(body));
    } catch (_) {
      return null;
    } finally {
      client.close(force: true);
    }
  }

  /// This copy's made-up ID for the announcements: anon- and random, kept, and
  /// nothing about the person.
  Future<String> newsId() async {
    final kept = (await _settings())['newsId'];
    if (kept is String && RegExp(r'^anon-[0-9a-f]{24}$').hasMatch(kept)) return kept;
    final random = Random.secure();
    final made = 'anon-${List.generate(12, (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0')).join()}';
    await _set('newsId', made);
    return made;
  }

  /// The version this copy ran before this start, and this one noted for the
  /// next: null on its very first start, '' for a copy from before versions
  /// were noted (0.17.0). Ask it before anything else writes the settings on
  /// a first start (News.start does).
  Future<String?> get previousVersion => _previousVersion ??= _notePreviousVersion();
  Future<String?>? _previousVersion;

  Future<String?> _notePreviousVersion() async {
    String? before;
    try {
      await _kept.update((settings) {
        final noted = settings['version'];
        before = noted is String ? noted : (settings.isEmpty ? null : '');
        settings['version'] = version;
      });
    } catch (_) {
      // Can't be noted: as if it were this one, then.
      return version;
    }
    return before;
  }

  /// How the announcements reach the service: null for the usual way (tests stand in).
  http.Client? get newsHttp => null;

  /// Whether the announcements can come as notifications on this device
  /// (Android, with Firebase in the build and Google Play services on the
  /// device), and whether Android lets the app show notifications.
  Future<({bool available, bool allowed})> pushState() async {
    if (!Platform.isAndroid) return (available: false, allowed: false);
    try {
      final state = await _channel.invokeMethod<Object?>('push');
      if (state is Map) return (available: state['available'] == true, allowed: state['allowed'] == true);
    } catch (_) {
      // An Android side without it: none.
    }
    return (available: false, allowed: false);
  }

  /// Asks Android to let the app show notifications (from Android 13 on the
  /// person is asked; once they've said no for good, the app's notification
  /// settings open): whether it may.
  Future<bool> allowNotifications() async {
    if (!Platform.isAndroid) return false;
    try {
      return await _channel.invokeMethod<bool>('pushAllow') ?? false;
    } catch (_) {
      return false;
    }
  }

  /// This copy's token for the notifications, with their channel named [name]
  /// (Android's settings show it); null when none can be had.
  Future<String?> pushToken(String name) async {
    if (!Platform.isAndroid) return null;
    try {
      return await _channel.invokeMethod<String>('pushToken', {'name': name});
    } catch (_) {
      return null;
    }
  }

  /// No more notifications: the token is deleted.
  Future<void> pushOff() async {
    if (!Platform.isAndroid) return;
    try {
      await _channel.invokeMethod<void>('pushOff');
    } catch (_) {
      // Nothing to delete.
    }
  }

  /// Whether the announcements come as notifications (on unless turned off).
  Future<bool> pushWanted() async => (await _settings())['push'] != false;

  Future<void> setPushWanted(bool on) => _set('push', on ? null : false);

  Future<void> attention() async {
    if (!desktop) return;
    try {
      await _channel.invokeMethod<void>('attention');
    } catch (_) {
      // A computer without it.
    }
  }

  /// Ends the app on a computer, in the background or not.
  Future<void> quit() async {
    try {
      await _channel.invokeMethod<void>('quit');
    } catch (_) {
      exit(0);
    }
  }

  /// Whether the app starts, in the background, when the person signs in to
  /// this computer: Windows' Run entry, a LaunchAgent on macOS, an autostart
  /// entry on Linux.
  Future<bool> startsWithSystem() async {
    try {
      if (Platform.isWindows) return await _channel.invokeMethod<bool>('startsWithSystem') ?? false;
      if (Platform.isMacOS) return await _launchAgent().exists();
      if (Platform.isLinux) return await _autostart().exists();
    } catch (_) {
      // Unknown: as if it doesn't.
    }
    return false;
  }

  Future<void> setStartsWithSystem(bool on) async {
    try {
      if (Platform.isWindows) {
        await _channel.invokeMethod<bool>('startWithSystem', {'on': on});
        return;
      }
      final File file;
      final String content;
      if (Platform.isMacOS) {
        file = _launchAgent();
        content = launchAgent(macBundle(Platform.resolvedExecutable));
      } else if (Platform.isLinux) {
        file = _autostart();
        content = autostartEntry(startingProgram(Platform.resolvedExecutable, Platform.environment));
      } else {
        return;
      }
      if (on) {
        await file.parent.create(recursive: true);
        await file.writeAsString(content, flush: true);
      } else if (await file.exists()) {
        await file.delete();
      }
    } catch (_) {
      // Left as it was: the switch shows how it stands when it's opened again.
    }
  }

  File _launchAgent() => File('${Platform.environment['HOME']}/Library/LaunchAgents/$appId.plist');

  File _autostart() {
    final config = Platform.environment['XDG_CONFIG_HOME'] ?? '';
    final base = config.isNotEmpty ? config : '${Platform.environment['HOME']}/.config';
    return File('$base/autostart/$appId.desktop');
  }

  /// Whether a history of what was sent and received is kept (it is unless turned off).
  Future<bool> keepsHistory() async => (await _settings())['history'] != false;

  Future<void> setKeepsHistory(bool on) => _set('history', on ? null : false);

  /// The history as it was last saved: a file of its own in the app's private storage.
  Future<List<Object?>> history() async {
    try {
      final saved = json.decode(await (await _historyFile()).readAsString());
      return saved is List ? saved : const [];
    } catch (_) {
      return const [];
    }
  }

  /// Keeps the history; an empty one removes the file.
  Future<void> setHistory(List<Object?> entries) async {
    try {
      final file = await _historyFile();
      if (entries.isEmpty) {
        if (await file.exists()) await file.delete();
      } else {
        await writeWhole(file, json.encode(entries));
      }
    } catch (_) {
      // It lasts until the app closes.
    }
  }

  Future<File> _historyFile() async => File('${(await getApplicationSupportDirectory()).path}/history.json');

  /// Whether a file is still where it was saved.
  Future<bool> stillThere(String path) async {
    try {
      return await File(path).exists();
    } catch (_) {
      return false;
    }
  }

  /// Opens a page in the browser, or a new email. False if nothing could.
  Future<bool> open(String url) async {
    try {
      return await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }

  /// Whether [openWifiSettings] can open this device's Wi-Fi settings.
  bool get canOpenWifiSettings => Platform.isAndroid || Platform.isWindows || Platform.isMacOS;

  /// Opens this device's Wi-Fi settings.
  Future<void> openWifiSettings() async {
    if (Platform.isAndroid) {
      try {
        await _channel.invokeMethod<void>('wifiSettings');
      } catch (_) {
        // A device without them: nothing opens.
      }
    } else if (Platform.isWindows) {
      await open('ms-settings:network-wifi');
    } else if (Platform.isMacOS) {
      await open('x-apple.systempreferences:com.apple.wifi-settings-extension');
    }
  }

  /// Opens where a Mac lets apps use the local network.
  Future<void> openLocalNetworkSettings() =>
      open('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork');

  /// This copy's version (the repository's VERSION when it was built).
  String get version => appVersion;

  /// Where this copy came from, for Check for updates: `github` for one from
  /// GitHub (`stable` or `pre` for older ones, `pre` seeing test versions
  /// too); empty when it came from an app store, which updates it, or was
  /// built by hand.
  String get updates => const String.fromEnvironment('UPDATES');

  /// The files of a release this device can use, the best first, each named
  /// by what follows the version in its name: on Android the APK for its kind
  /// of processor, then the one for all.
  List<String> get packages {
    // Dart says what it runs on at the end of its version: on "android_arm64".
    final on = RegExp(r'on "([a-z0-9_]+)"').firstMatch(Platform.version)?.group(1) ?? '';
    return switch (on) {
      'android_arm64' => const ['android-arm64-v8a.apk', 'android-universal.apk'],
      'android_arm' => const ['android-armeabi-v7a.apk', 'android-universal.apk'],
      'android_x64' => const ['android-x86_64.apk', 'android-universal.apk'],
      'windows_x64' => const ['windows-x64-setup.exe'],
      // Windows on Arm runs the Intel/AMD one too, more slowly.
      'windows_arm64' => const ['windows-arm64-setup.exe', 'windows-x64-setup.exe'],
      'linux_x64' => linuxPackages('x64', linuxKind(Platform.resolvedExecutable, Platform.environment)),
      'linux_arm64' => linuxPackages('arm64', linuxKind(Platform.resolvedExecutable, Platform.environment)),
      'macos_arm64' || 'macos_x64' => const ['macos.dmg'],
      _ => Platform.isAndroid ? const ['android-universal.apk'] : const [],
    };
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

  Future<void> chooseLanguage(String? code) => _set('language', code);

  Future<Map<String, Object?>> _settings() => _kept.read();
}

String baseNameOf(String path) => path.substring(path.lastIndexOf(Platform.pathSeparator) + 1);

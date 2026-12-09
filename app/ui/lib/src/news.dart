/// The site's announcements and statistics, from the NotifyCenter it names
/// (GET /api/notify, as the website gets them: web/src/lib/notify.ts).
/// Nothing happens without one.
///
/// Announcements: this copy's inbox, under a made-up ID (anon-…, kept on the
/// device, nothing about the person), kept up to date while the app is in
/// front. The app shows them its own way (pages/news.dart).
///
/// Each shows where, as large, as late and for as long as it says (its
/// appearance, set in the service): this class keeps the times.
///
/// On Android, in a build with Firebase in it, they come as notifications too
/// while the app is closed, when the service sends with Firebase (it has the
/// project's credentials): on unless turned off in This device, and when
/// Android lets the app show notifications (it asks the first time the app
/// opens). The service then keeps this copy's Firebase token under its
/// made-up ID. One tapped opens the app (and its link), and the service
/// counts it as opened.
///
/// Targeting: an Android TV says so, as the tag `tv`.
///
/// Statistics: which section of the app is on screen, by a name made here
/// ('/nearby'), and nothing else: no device ID goes with them, so the service
/// counts a visitor by a code made from the day, the address and the app,
/// which it can't trace from one day to the next. The app says what kind of
/// system it runs on (its User-Agent), as a browser does. A few events too,
/// each named for the action with its details in props, which the service
/// breaks down by value: the app's first start ('install'), a new version
/// ('update', with the version and the one before), a language or a look
/// chosen. They go with the made-up ID, which the
/// service uses only to credit them to an announcement opened shortly before
/// (a conversion) and doesn't keep.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:clock/clock.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';
import 'package:notifycenter/notifycenter.dart';

import 'device.dart';
import 'i18n.dart';

/// The service and the site's public key there.
class NotifyService {
  const NotifyService(this.server, this.key);

  final Uri server;
  final String key;

  /// As /api/notify says, checked: null when it isn't one.
  static NotifyService? fromJson(Object? body) {
    if (body is! Map) return null;
    final server = Uri.tryParse(body['server'] is String ? body['server'] as String : '');
    final key = body['key'];
    if (server == null || key is! String || !RegExp(r'^pk_[A-Za-z0-9_-]{8,128}$').hasMatch(key)) return null;
    final local = server.host == 'localhost' || server.host == '127.0.0.1' || server.host == '::1';
    if (!(server.scheme == 'https' || (server.scheme == 'http' && local)) || server.host.isEmpty) return null;
    if (server.path.isNotEmpty && server.path != '/') return null;
    return NotifyService(server.replace(path: ''), key);
  }
}

class News extends ChangeNotifier {
  News({required this.device, required this.site});

  final Device device;

  /// The site whose service it is (the backend's).
  final String site;

  NotifyService? _service;
  NotifyCenterClient? _client;
  http.Client? _own;
  AppLifecycleListener? _life;
  bool _disposed = false;
  String _last = '';
  final _screens = <Map<String, Object?>>[];
  final _happenings = <Map<String, Object?>>[];
  Timer? _screenTimer;

  /// Whether the site has announcements at all.
  bool get on => _client != null;

  /// Every live one, highest first.
  List<NotifyItem> get items => _client?.items ?? const [];

  // ---- When each shows

  // What this run has done with them: when each one with a delay first came
  // (it shows that long after), and since when each banner or dialog with a
  // duration has been up (it goes when the time is over and, being shown
  // once, doesn't come back).
  final _cameAt = <String, DateTime>{};
  final _upSince = <String, DateTime>{};
  Timer? _due;
  DateTime? _dueAt;

  /// Whether its delay is over.
  bool ready(NotifyItem item, DateTime now) {
    final delay = item.display == NotifyDisplay.inbox ? null : item.appearance.delay;
    if (delay == null || delay <= Duration.zero) return true;
    return !_cameAt.putIfAbsent(item.id, () => now).add(delay).isAfter(now);
  }

  bool _timed(NotifyItem item) => item.display != NotifyDisplay.inbox && item.appearance.timed;

  /// Whether a banner or dialog may be up now: its delay over, and, with a
  /// duration, not shown before or still in its time.
  bool _showable(NotifyItem item, DateTime now) {
    if (!ready(item, now)) return false;
    if (!_timed(item)) return true;
    final since = _upSince[item.id];
    if (since == null) return !item.state.seen;
    return since.add(item.appearance.duration!).isAfter(now);
  }

  List<NotifyItem> _up(List<NotifyItem> shown, DateTime now) {
    for (final item in shown) {
      if (_timed(item)) _upSince.putIfAbsent(item.id, () => now);
    }
    _wakeForNext(now);
    return shown;
  }

  /// Banners, until closed (where they may be) or their time is over: those
  /// at the top of the screens, with those meant for a list (there's none),
  /// or those at the bottom.
  List<NotifyItem> banners({bool bottom = false}) {
    final now = clock.now();
    return _up([
      for (final i in items)
        if ((i.display == NotifyDisplay.banner || i.display == NotifyDisplay.inbox) &&
            !i.state.dismissed &&
            (i.display == NotifyDisplay.banner && i.appearance.position == 'bottom') == bottom &&
            _showable(i, now))
          i,
    ], now);
  }

  /// The dialog that's up: closed only by the person (where it may be), its end, or its time.
  NotifyItem? get dialog {
    final now = clock.now();
    for (final i in items) {
      if (i.display == NotifyDisplay.modal && !i.state.dismissed && !(i.dismissible && i.state.clicked) && _showable(i, now)) {
        return _up([i], now).first;
      }
    }
    _wakeForNext(now);
    return null;
  }

  /// The next toast to show: new, and its delay over.
  NotifyItem? get nextToast {
    final now = clock.now();
    for (final i in items) {
      if (i.display == NotifyDisplay.toast && !i.state.seen && !i.state.dismissed && ready(i, now)) return i;
    }
    _wakeForNext(now);
    return null;
  }

  /// Tells the screens again when the next delay or time is over.
  void _wakeForNext(DateTime now) {
    DateTime? next;
    void consider(DateTime? at) {
      if (at != null && at.isAfter(now) && (next == null || at.isBefore(next!))) next = at;
    }

    for (final i in items) {
      final delay = i.appearance.delay;
      if (delay != null && _cameAt[i.id] != null) consider(_cameAt[i.id]!.add(delay));
      if (_timed(i) && _upSince[i.id] != null) consider(_upSince[i.id]!.add(i.appearance.duration!));
    }
    final at = next;
    if (at == null || _disposed || (at == _dueAt && (_due?.isActive ?? false))) return;
    _due?.cancel();
    _dueAt = at;
    _due = Timer(at.difference(now) + const Duration(milliseconds: 20), () {
      if (!_disposed) notifyListeners();
    });
  }

  http.Client get _http => device.newsHttp ?? (_own ??= IOClient(HttpClient()..userAgent = _agent()));

  /// What the app says it is, as a browser does, so the statistics know the
  /// kind of system and device: yourfile.here/0.17.1 (Linux; Android; Mobile).
  String _agent() {
    final view = WidgetsBinding.instance.platformDispatcher.views.firstOrNull;
    final shortest = view == null ? 0 : view.physicalSize.shortestSide / view.devicePixelRatio;
    final system = switch (Platform.operatingSystem) {
      'android' when device.tv => 'Linux; Android; TV',
      'android' => shortest >= 600 ? 'Linux; Android' : 'Linux; Android; Mobile',
      'windows' => 'Windows NT 10.0',
      'macos' => 'Macintosh; Mac OS X',
      'linux' => 'X11; Linux',
      'ios' => 'iPhone; Mobile',
      final other => other,
    };
    return 'yourfile.here/${device.version} ($system)';
  }

  /// Asks the site for its service, then follows the inbox while the app is in front.
  Future<void> start() async {
    // The version this copy ran before, noted first thing, before anything
    // else writes the settings: none on its very first start.
    final before = device.previousVersion;
    final service = await device.notifyService(site);
    if (service == null || _disposed) return;
    final user = await device.newsId();
    if (_disposed) return;
    final client = NotifyCenterClient(
      server: service.server,
      publicKey: service.key,
      user: user,
      locale: i18n.language.code,
      version: device.version,
      tags: [if (device.tv) 'tv'],
      httpClient: _http,
      // A test's stand-in answers once; the real service keeps a stream open.
      realtime: device.newsHttp == null,
    );
    _service = service;
    _client = client;
    client.addListener(_changed);
    i18n.addListener(_language);
    _life = AppLifecycleListener(
      onShow: () => unawaited(client.resume()),
      onHide: client.pause,
      // Back from Android's question or its settings: whether it may show them now.
      onResume: () => unawaited(_pushAgain()),
    );
    notifyListeners();
    final previous = await before;
    if (previous == null) {
      event('install', {'kind': 'app', 'system': Platform.operatingSystem});
    } else if (previous != device.version) {
      event('update', {'version': device.version, 'from': previous.isEmpty ? 'older' : previous, 'system': Platform.operatingSystem});
    }
    await client.start();
    _sendSoon();
    final tapped = _tapped;
    _tapped = null;
    if (tapped != null) unawaited(client.trackPushOpen(tapped));
    await _startPush(client);
  }

  void _changed() {
    notifyListeners();
    _sendSoon();
  }

  void _language() {
    _client?.setLocale(i18n.language.code);
    // Their channel, named again in the new language.
    if (_pushWanted && _pushAllowed && _client?.pushToken != null) unawaited(device.pushToken(t('Announcements')));
  }

  /// Something the person did with one, as the service counts it.
  void seen(String id) => _client?.markSeen(id);
  void clicked(String id) => _client?.click(id);
  void dismiss(String id) => _client?.dismiss(id);

  /// Opens one of their links: a web address in the browser, a page of the site there too.
  void open(String url) {
    final address = url.startsWith('/') ? '$site$url' : url;
    final uri = Uri.tryParse(address);
    if (uri == null || !(uri.scheme == 'https' || uri.scheme == 'http')) return;
    unawaited(device.open(address));
  }

  // ---- As notifications (Android)

  bool _pushOffered = false;
  bool _pushWanted = true;
  bool _pushAllowed = false;
  bool _pushBusy = false;
  PushNote? _pushNote;
  Map<String, dynamic>? _tapped;

  /// Whether they can come as notifications here: this build and this device
  /// can have them, and the service sends them.
  bool get pushOffered => _pushOffered;

  /// Whether they do: turned on (as they are unless turned off), and Android
  /// lets the app show notifications.
  bool get push => _pushWanted && _pushAllowed;

  /// While turning them on or off.
  bool get pushBusy => _pushBusy;

  /// Why they couldn't be turned on, the last time it was tried.
  PushNote? get pushNote => _pushNote;

  Future<void> _startPush(NotifyCenterClient client) async {
    final state = await device.pushState();
    if (!state.available || _disposed) return;
    try {
      if (!(await client.pushConfig()).fcm) return;
    } catch (_) {
      // Offline, or the service is down: not this time.
      return;
    }
    if (_disposed) return;
    _pushOffered = true;
    _pushWanted = await device.pushWanted();
    _pushAllowed = state.allowed;
    notifyListeners();
    // Even before Android lets the app show them: once it does (it asks the
    // first time a transfer runs), they show.
    if (_pushWanted) await _register(client);
  }

  /// This copy's token, with the service; whether it got there. Everyone
  /// behind one address shares the service's limit on these (a mobile
  /// network, a class on one Wi-Fi): told to wait (429), it tries again a few
  /// seconds later, a little apart from the others, up to three times.
  Future<bool> _register(NotifyCenterClient client) async {
    final token = await device.pushToken(t('Announcements'));
    if (token == null || _disposed) return false;
    for (var tries = 0; ; tries++) {
      try {
        await client.registerPushToken(token);
        return true;
      } on NotifyCenterException catch (e) {
        if (e.statusCode != 429 || tries >= 3 || _disposed) return false;
        await Future<void>.delayed(retryWait(_random.nextDouble()));
        if (_disposed) return false;
      } catch (_) {
        return false;
      }
    }
  }

  final _random = Random();

  /// How long to wait when the service says to: five seconds (the Flutter
  /// client doesn't pass its Retry-After on), and up to three more.
  @visibleForTesting
  static Duration retryWait(double jitter) => Duration(milliseconds: 5000 + (jitter * 3000).round());

  /// Back in the app: whether Android lets it show them now (its settings may have changed).
  Future<void> _pushAgain() async {
    final client = _client;
    if (!_pushOffered || client == null || _pushBusy) return;
    final allowed = (await device.pushState()).allowed;
    if (_disposed) return;
    if (allowed != _pushAllowed) {
      _pushAllowed = allowed;
      if (allowed && _pushNote == PushNote.blocked) _pushNote = null;
      notifyListeners();
    }
    if (_pushWanted && client.pushToken == null) await _register(client);
  }

  /// Turns them on (asking Android to let the app show them) or off (the
  /// token deleted, and forgotten by the service).
  Future<void> setPush(bool on) async {
    final client = _client;
    if (client == null || _pushBusy) return;
    _pushBusy = true;
    _pushNote = null;
    notifyListeners();
    try {
      _pushWanted = on;
      await device.setPushWanted(on);
      if (on) {
        _pushAllowed = await device.allowNotifications();
        if (!_pushAllowed) {
          _pushNote = PushNote.blocked;
        } else if (!await _register(client)) {
          _pushWanted = false;
          _pushNote = PushNote.failed;
        }
      } else {
        final token = client.pushToken;
        await device.pushOff();
        if (token != null) {
          try {
            await client.unregisterPushToken(token);
          } catch (_) {
            // The service forgets it when Firebase says it's gone.
          }
        }
      }
    } finally {
      _pushBusy = false;
      if (!_disposed) notifyListeners();
    }
  }

  /// One of them tapped in Android's notifications: counted as opened, and its link opened.
  void tapped(Map<String, String?> values) {
    final opened = {'nc_id': values['id'], 'nc_delivery': values['delivery']};
    final client = _client;
    if (client != null) {
      unawaited(client.trackPushOpen(opened));
    } else {
      _tapped = opened;
    }
    final url = values['url'];
    if (url != null && url.isNotEmpty) open(url);
  }

  /// The section on screen, for the statistics: a name the caller makes, never an address.
  void screen(String path) {
    if (path == _last) return;
    _last = path;
    if (_disposed) return;
    if (_screens.length >= 50) _screens.removeAt(0);
    _screens.add({'type': 'pageview', 'path': path});
    _sendSoon();
  }

  /// Something the person did, for the statistics, named for the action, with
  /// the details in [props], which the service breaks down by value:
  /// ('language', {'language': 'fa'}). Never anything about what's sent.
  void event(String name, [Map<String, String>? props]) {
    if (_disposed) return;
    if (_happenings.length >= 50) _happenings.removeAt(0);
    _happenings.add({'type': 'event', 'name': name, 'props': ?props});
    _sendSoon();
  }

  void _sendSoon() {
    if ((_screens.isEmpty && _happenings.isEmpty) || _client?.statsEnabled != true || (_screenTimer?.isActive ?? false)) return;
    _screenTimer = Timer(const Duration(seconds: 2), () => unawaited(_send()));
  }

  Future<void> _send() async {
    final service = _service;
    if (service == null || _disposed || _client?.statsEnabled != true) return;
    // The page views with no ID; the events with the made-up one, which the
    // service uses only to credit them to an announcement opened shortly before.
    final views = [..._screens];
    final done = [..._happenings];
    _screens.clear();
    _happenings.clear();
    for (final (batch, user) in [(views, null), (done, _client?.user)]) {
      if (batch.isEmpty) continue;
      try {
        await _http
            .post(
              service.server.replace(path: '/v1/collect', queryParameters: {'key': service.key}),
              headers: {'Content-Type': 'text/plain'},
              body: jsonEncode({'user': ?user, 'events': batch}),
            )
            .timeout(const Duration(seconds: 20));
      } catch (_) {
        // Offline, or the service is down: these go uncounted.
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _screenTimer?.cancel();
    _due?.cancel();
    _life?.dispose();
    i18n.removeListener(_language);
    _client?.removeListener(_changed);
    _client?.dispose();
    _own?.close();
    super.dispose();
  }
}

/// Why the announcements couldn't be turned on as notifications.
enum PushNote {
  /// Android doesn't let the app show notifications (its settings say so).
  blocked,

  /// No token could be had, or the service couldn't be told it.
  failed,
}

/// The announcements, for the screens under it.
class NewsScope extends InheritedNotifier<News> {
  const NewsScope({super.key, required News news, required super.child}) : super(notifier: news);

  /// The announcements, rebuilding with them.
  static News? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<NewsScope>()?.notifier;

  /// The announcements, without rebuilding (to count a screen, say).
  static News? read(BuildContext context) => context.getInheritedWidgetOfExactType<NewsScope>()?.notifier;
}

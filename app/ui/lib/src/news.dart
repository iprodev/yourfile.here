/// The site's announcements and statistics, from the NotifyCenter it names
/// (GET /api/notify, as the website gets them: web/src/lib/notify.ts).
/// Nothing happens without one.
///
/// Announcements: this copy's inbox, under a made-up ID (anon-…, kept on the
/// device, nothing about the person), kept up to date while the app is in
/// front. The app shows them its own way (pages/news.dart).
///
/// On Android, in a build with Firebase in it, they come as notifications too
/// while the app is closed, when the service sends with Firebase (it has the
/// project's credentials): on unless turned off in This device, and when
/// Android lets the app show notifications. The service then keeps this
/// copy's Firebase token under its made-up ID. One tapped opens the app (and
/// its link), and the service counts it as opened.
///
/// Statistics: which section of the app is on screen, by a name made here
/// ('/nearby'), and nothing else: no device ID goes with them, so the service
/// counts a visitor by a code made from the day, the address and the app,
/// which it can't trace from one day to the next. Off when turned off in This
/// device.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;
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
  bool _stats = true;
  bool _disposed = false;
  String _last = '';
  final _screens = <Map<String, Object?>>[];
  Timer? _screenTimer;

  /// Whether the site has announcements at all.
  bool get on => _client != null;

  /// Every live one, highest first.
  List<NotifyItem> get items => _client?.items ?? const [];

  /// Those across the top of the screens: banners, and those meant for a list
  /// (there's none), until closed.
  List<NotifyItem> get banners => [
    for (final i in items)
      if ((i.display == NotifyDisplay.banner || i.display == NotifyDisplay.inbox) && !i.state.dismissed) i,
  ];

  /// Whether this copy's screens are counted (This device).
  bool get stats => _stats;

  http.Client get _http => device.newsHttp ?? (_own ??= http.Client());

  /// Asks the site for its service, then follows the inbox while the app is in front.
  Future<void> start() async {
    final service = await device.notifyService(site);
    if (service == null || _disposed) return;
    _stats = await device.statsOn();
    final user = await device.newsId();
    if (_disposed) return;
    final client = NotifyCenterClient(
      server: service.server,
      publicKey: service.key,
      user: user,
      locale: i18n.language.code,
      version: device.version,
      httpClient: _http,
      // A test's stand-in answers once; the real service keeps a stream open.
      realtime: device.newsHttp == null,
    );
    _service = service;
    _client = client;
    client.addListener(_changed);
    i18n.addListener(_language);
    _life = AppLifecycleListener(
      onShow: () {
        unawaited(client.resume());
        unawaited(_pushAgain());
      },
      onHide: client.pause,
    );
    notifyListeners();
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

  /// This copy's token, with the service; whether it got there.
  Future<bool> _register(NotifyCenterClient client) async {
    final token = await device.pushToken(t('Announcements'));
    if (token == null || _disposed) return false;
    try {
      await client.registerPushToken(token);
      return true;
    } catch (_) {
      return false;
    }
  }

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
    if (!_stats || _disposed) return;
    if (_screens.length >= 50) _screens.removeAt(0);
    _screens.add({'type': 'pageview', 'path': path});
    _sendSoon();
  }

  Future<void> setStats(bool on) async {
    _stats = on;
    if (!on) _screens.clear();
    notifyListeners();
    await device.setStats(on);
  }

  void _sendSoon() {
    if (_screens.isEmpty || _client?.statsEnabled != true || (_screenTimer?.isActive ?? false)) return;
    _screenTimer = Timer(const Duration(seconds: 2), () => unawaited(_send()));
  }

  Future<void> _send() async {
    final service = _service;
    if (service == null || _disposed || !_stats || _client?.statsEnabled != true || _screens.isEmpty) return;
    final batch = [..._screens];
    _screens.clear();
    try {
      await _http
          .post(
            service.server.replace(path: '/v1/collect', queryParameters: {'key': service.key}),
            headers: {'Content-Type': 'text/plain'},
            body: jsonEncode({'events': batch}),
          )
          .timeout(const Duration(seconds: 20));
    } catch (_) {
      // Offline, or the service is down: these go uncounted.
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _screenTimer?.cancel();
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

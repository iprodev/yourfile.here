/// The site's announcements and statistics, from the NotifyCenter it names
/// (GET /api/notify, as the website gets them: web/src/lib/notify.ts).
/// Nothing happens without one.
///
/// Announcements: this copy's inbox, under a made-up ID (anon-…, kept on the
/// device, nothing about the person), kept up to date while the app is in
/// front. The app shows them its own way (pages/news.dart).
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

  /// Those under the bell.
  List<NotifyItem> get listed => [for (final i in items) if (i.inbox && !i.state.dismissed) i];

  int get unread => listed.where((i) => !i.state.read).length;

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
    _life = AppLifecycleListener(onShow: () => unawaited(client.resume()), onHide: client.pause);
    notifyListeners();
    await client.start();
    _sendSoon();
  }

  void _changed() {
    notifyListeners();
    _sendSoon();
  }

  void _language() => _client?.setLocale(i18n.language.code);

  /// Something the person did with one, as the service counts it.
  void seen(String id) => _client?.markSeen(id);
  void clicked(String id) => _client?.click(id);
  void dismiss(String id) => _client?.dismiss(id);

  /// Everything under the bell read.
  Future<void> readAll() async {
    if (unread > 0) await _client?.markAllRead();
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

/// The announcements, for the screens under it.
class NewsScope extends InheritedNotifier<News> {
  const NewsScope({super.key, required News news, required super.child}) : super(notifier: news);

  /// The announcements, rebuilding with them.
  static News? of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<NewsScope>()?.notifier;

  /// The announcements, without rebuilding (to count a screen, say).
  static News? read(BuildContext context) => context.getInheritedWidgetOfExactType<NewsScope>()?.notifier;
}

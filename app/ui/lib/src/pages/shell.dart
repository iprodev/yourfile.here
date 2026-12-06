import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../i18n.dart';
import '../nearby.dart';
import '../news.dart';
import '../theme.dart';
import '../widgets.dart';
import 'device.dart';
import 'home.dart';
import 'nearby.dart';
import 'receive.dart';
import 'request.dart';
import 'share.dart';

/// The app's frame: its three sections (send by link, the devices around
/// you, and this device with its settings), nearby mode running under them
/// for as long as the app is open, and
/// what the app is handed from outside: a link that was tapped, or what
/// another app shared.
class Shell extends StatefulWidget {
  const Shell({super.key});

  @override
  State<Shell> createState() => _ShellState();
}

class _ShellState extends State<Shell> {
  NearbyController? _nearby;
  StreamSubscription<Incoming>? _incoming;
  Device? _desktop;
  int _tab = 0;
  int _waiting = 0;

  /// What another app shared, until a device is chosen for it.
  Incoming? _pending;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_nearby != null) return;
    final services = Services.of(context);
    // A TV is mostly for receiving: it opens on Around you.
    if (services.device.tv) _tab = 1;
    // One for as long as the app is open: this page comes and goes with the language.
    final nearby = services.kept.nearby ??= NearbyController(
      backend: services.backend,
      device: services.device,
      history: services.history,
      // A TV shows as a screen, as a computer does.
      kind: services.device.desktop || services.device.tv
          ? 'desktop'
          : (MediaQuery.sizeOf(context).shortestSide >= 600 ? 'tablet' : 'mobile'),
    )..start();
    _nearby = nearby;
    _waiting = nearby.waiting;
    nearby.addListener(_onNearby);
    _incoming = services.device.incoming.listen(_handle);
    services.device.opening().then((incoming) {
      if (incoming != null && mounted) _handle(incoming);
    });
    // On a computer: how the app runs, said again in a new language (its
    // icon's menu has words too).
    if (services.device.desktop) {
      _desktop = services.device;
      _applyDesktop();
      i18n.addListener(_applyDesktop);
    }
  }

  void _applyDesktop() {
    if (_desktop != null) applyDesktop(_desktop!);
  }

  @override
  void dispose() {
    if (_desktop != null) i18n.removeListener(_applyDesktop);
    _incoming?.cancel();
    _nearby?.removeListener(_onNearby);
    super.dispose();
  }

  /// How many things are offered to this device, on the section's badge.
  /// (Each comes up in a sheet of its own, whatever is on screen: RequestSheets.)
  void _onNearby() {
    final waiting = _nearby!.waiting;
    if (waiting != _waiting) setState(() => _waiting = waiting);
  }

  Future<void> _handle(Incoming incoming) async {
    final services = Services.of(context);
    final navigator = Navigator.of(context);
    if (incoming.news case final tapped?) {
      NewsScope.read(context)?.tapped(tapped);
      return;
    }
    if (incoming.nearby) {
      navigator.popUntil((route) => route.isFirst);
      setState(() => _tab = 1);
      return;
    }
    final link = incoming.link ?? (incoming.items.isEmpty ? _linkIn(incoming.text, services.backend) : null);
    if (link != null) {
      if (services.backend.linkProblem(link) == null) {
        await navigator.push(MaterialPageRoute<void>(builder: (_) => ReceivePage(link: link)));
      }
      return;
    }
    final nearby = await showSheet<bool>(context, _ShareTo(incoming: incoming));
    if (nearby == null || !mounted) return;
    if (nearby) {
      navigator.popUntil((route) => route.isFirst);
      setState(() {
        _pending = incoming;
        _tab = 1;
      });
    } else {
      await navigator.push(
        MaterialPageRoute<void>(builder: (_) => SharePage(items: incoming.items, text: incoming.text)),
      );
    }
  }

  /// A text that's nothing but a link to receive from: it's opened, not sent on.
  static String? _linkIn(String? text, Backend backend) {
    final one = text?.trim() ?? '';
    return one.isNotEmpty && !one.contains(RegExp(r'\s')) && backend.linkProblem(one) == null ? one : null;
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    // For the site's statistics: which section is open, by the name the website gives it.
    NewsScope.read(context)?.screen(const ['/', '/nearby', '/device'][_tab]);
    final bar = NavigationBar(
      selectedIndex: _tab,
      onDestinationSelected: (tab) => setState(() => _tab = tab),
      backgroundColor: p.bg,
      indicatorColor: Brand.green,
      destinations: [
        NavigationDestination(icon: const Icon(Icons.link), label: t('Send by link')),
        NavigationDestination(
          icon: Badge(
            isLabelVisible: _waiting > 0,
            label: Text(num_(_waiting)),
            child: const Icon(Icons.radar),
          ),
          label: t('Around you'),
        ),
        NavigationDestination(icon: const Icon(Icons.tune), label: t('This device')),
      ],
    );
    return RequestSheets(
      nearby: _nearby!,
      child: switch (_tab) {
        0 => HomePage(bottomBar: bar),
        1 => NearbyPage(
          nearby: _nearby!,
          pending: _pending,
          onSent: () => setState(() => _pending = null),
          bottomBar: bar,
        ),
        _ => DevicePage(bottomBar: bar),
      },
    );
  }
}

/// What to do with what another app shared: a link for it, or a device nearby.
class _ShareTo extends StatelessWidget {
  const _ShareTo({required this.incoming});

  final Incoming incoming;

  @override
  Widget build(BuildContext context) {
    final n = incoming.items.length;
    return Sheet(
      title: n == 0 ? t('Text') : (n == 1 ? t('1 file') : t('{n} files', {'n': n})),
      children: [
        Pill(t('Make a link'), kind: PillKind.green, icon: Icons.link, onPressed: () => Navigator.of(context).pop(false)),
        const SizedBox(height: 10),
        Pill(
          t('Send to devices nearby'),
          kind: PillKind.line,
          icon: Icons.radar,
          onPressed: () => Navigator.of(context).pop(true),
        ),
      ],
    );
  }
}

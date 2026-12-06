import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'backend.dart';
import 'device.dart';
import 'history.dart';
import 'hotspot.dart';
import 'i18n.dart';
import 'nearby.dart';
import 'news.dart';
import 'pages/news.dart';
import 'pages/shell.dart';
import 'theme.dart';
import 'widgets.dart';

/// Light, dark, or as the device is: what This device → Appearance sets.
final appearance = ValueNotifier<ThemeMode>(ThemeMode.system);

ThemeMode themeModeOf(String name) => switch (name) {
  'light' => ThemeMode.light,
  'dark' => ThemeMode.dark,
  _ => ThemeMode.system,
};

/// The app's version, as the release build names it (--dart-define=APP_VERSION=…); empty in a build for working on it.
const appVersion = String.fromEnvironment('APP_VERSION');

/// What outlives the screens, which are all built again when the language
/// changes: nearby mode, with whatever it's in the middle of.
class Kept {
  NearbyController? nearby;
  History? history;
  Hotspot? hotspot;
}

/// The core and the device, for every screen under it.
class Services extends InheritedWidget {
  const Services({super.key, required this.backend, required this.device, required this.kept, required super.child});

  final Backend backend;
  final Device device;
  final Kept kept;

  static Services of(BuildContext context) => context.getInheritedWidgetOfExactType<Services>()!;

  /// What this device sent and received: one list for as long as the app is open.
  History get history => kept.history ??= History(device)..load();

  /// The network this phone makes for another device to join, if it makes one.
  Hotspot get hotspot => kept.hotspot ??= Hotspot(device);

  @override
  bool updateShouldNotify(Services old) => old.backend != backend || old.device != device;
}

class YourfileApp extends StatefulWidget {
  const YourfileApp({super.key, required this.backend, required this.device, this.home});

  final Backend backend;
  final Device device;

  /// The first screen, when it isn't Home (tests).
  final Widget? home;

  @override
  State<YourfileApp> createState() => _YourfileAppState();
}

class _YourfileAppState extends State<YourfileApp> {
  final _kept = Kept();

  /// The site's announcements, for as long as the app is open.
  late final News _news;

  @override
  void initState() {
    super.initState();
    _news = News(device: widget.device, site: widget.backend.site);
    unawaited(_news.start());
  }

  @override
  void dispose() {
    _kept.nearby?.dispose();
    _kept.hotspot?.dispose();
    _news.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Services(
    backend: widget.backend,
    device: widget.device,
    kept: _kept,
    child: NewsScope(
      news: _news,
      // Everything is built again when the language changes.
      child: ListenableBuilder(
      listenable: Listenable.merge([i18n, appearance]),
      builder: (context, _) {
        final language = i18n.language;
        return MaterialApp(
          title: 'yourfile.here',
          debugShowCheckedModeBanner: false,
          theme: themeFor(Brightness.light),
          darkTheme: themeFor(Brightness.dark),
          themeMode: appearance.value,
          // The framework's own few words (a button's hint, say) in the nearest
          // language it has; the app's are its own (i18n.dart).
          locale: Locale(language.material),
          supportedLocales: {for (final l in languages) Locale(l.material)}.toList(),
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          builder: (context, child) => Directionality(
            textDirection: language.rtl ? TextDirection.rtl : TextDirection.ltr,
            // Toasts and an announcement's dialog over every screen.
            child: NewsPopups(news: _news, child: child!),
          ),
          home: KeyedSubtree(key: ValueKey(language.code), child: widget.home ?? const Shell()),
        );
      },
      ),
    ),
  );
}

/// A screen: the app's mark and name (or a way back) on top, its content under it.
class Screen extends StatelessWidget {
  const Screen({
    super.key,
    required this.children,
    this.back = false,
    this.actions = const [],
    this.bottomBar,
    this.controller,
  });

  final List<Widget> children;

  /// For a page that scrolls itself (Around you, back up to a device that came into sight).
  final ScrollController? controller;

  /// The app's sections, under the first screens.
  final Widget? bottomBar;

  /// A way back instead of the mark alone.
  final bool back;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Scaffold(
      bottomNavigationBar: bottomBar,
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 560),
            child: ListView(
              controller: controller,
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 32),
              children: [
                SizedBox(
                  height: 48,
                  child: Row(
                    children: [
                      if (back) ...[
                        IconButton(
                          onPressed: () => Navigator.of(context).maybePop(),
                          icon: const BackButtonIcon(),
                          tooltip: t('Back'),
                          color: p.ink,
                          style: IconButton.styleFrom(backgroundColor: p.surface, fixedSize: const Size(40, 40)),
                        ),
                        const SizedBox(width: 10),
                      ],
                      const PipMark(),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          'yourfile.here',
                          textDirection: TextDirection.ltr,
                          textAlign: Directionality.of(context) == TextDirection.rtl ? TextAlign.right : TextAlign.left,
                          style: type(18, 750, color: p.ink, spacing: -0.3),
                        ),
                      ),
                      ...actions,
                      const NewsBell(),
                    ],
                  ),
                ),
                const SizedBox(height: 14),
                const NewsBanners(),
                ...children,
              ],
            ),
          ),
        ),
      ),
    );
  }
}

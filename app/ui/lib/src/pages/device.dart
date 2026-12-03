import 'dart:io' show Platform;

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../i18n.dart';
import '../names.dart';
import '../theme.dart';
import '../updates.dart';
import '../widgets.dart';
import 'about.dart';
import 'history.dart';
import 'relay.dart';

/// This device, the app's third section: its name among the others, how the
/// app looks and reads, whether a history is kept, its own relay, and what
/// yourfile.here is.
class DevicePage extends StatefulWidget {
  const DevicePage({super.key, this.bottomBar});

  /// The app's sections, when this is one of them.
  final Widget? bottomBar;

  @override
  State<DevicePage> createState() => _DevicePageState();
}

class _DevicePageState extends State<DevicePage> {
  String _name = '';
  String _appearance = 'system';
  RelaySetting? _relay;
  bool _loaded = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_loaded) {
      _loaded = true;
      _load();
    }
  }

  Future<void> _load() async {
    final device = Services.of(context).device;
    final name = Services.of(context).kept.nearby?.name ?? await device.name() ?? '';
    final look = await device.appearance();
    final relay = await device.relay();
    if (!mounted) return;
    setState(() {
      _name = name;
      _appearance = look;
      _relay = relay;
    });
  }

  Future<void> _rename() async {
    final services = Services.of(context);
    final next = await showSheet<String>(context, NameSheet(name: _name));
    if (next == null || cleanName(next).isEmpty) return;
    final nearby = services.kept.nearby;
    if (nearby != null) {
      await nearby.rename(next);
    } else {
      await services.device.setName(cleanName(next));
    }
    if (mounted) setState(() => _name = cleanName(next));
  }

  Future<void> _look(String look) async {
    setState(() => _appearance = look);
    appearance.value = themeModeOf(look);
    await Services.of(context).device.setAppearance(look);
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final services = Services.of(context);
    final heading = type(20, 750, color: p.ink, spacing: -0.3);
    final hint = type(14, 450, color: p.inkSoft, height: 1.4);
    Widget choice(String look, String label) => ChoiceChip(
      label: Text(label, style: type(15, 650, color: _appearance == look ? Brand.onGreen : p.ink)),
      selected: _appearance == look,
      onSelected: (_) => _look(look),
      selectedColor: Brand.green,
      backgroundColor: p.surface,
      showCheckmark: false,
      side: BorderSide.none,
      shape: const StadiumBorder(),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
    );
    final history = services.history;
    return Screen(
      back: widget.bottomBar == null,
      bottomBar: widget.bottomBar,
      actions: const [HistoryButton()],
      children: [
        Text(t('This device'), style: type(30, 800, color: p.ink, spacing: -0.8)),
        const SizedBox(height: 16),
        SettingsRow(
          icon: Icons.badge_outlined,
          title: t('Name'),
          body: _name.isEmpty ? null : _name,
          onTap: _rename,
        ),
        const SizedBox(height: 10),
        if (services.kept.nearby case final nearby?) ...[
          if (nearby.myAddresses() case final addresses when addresses.isNotEmpty) ...[
            SettingsRow(
              icon: Icons.lan_outlined,
              title: t('Address on this network'),
              body: addresses.join('   '),
              ltrBody: true,
              onTap: () async {
                await services.device.copy(addresses.first);
                if (context.mounted) {
                  ScaffoldMessenger.of(context)
                    ..hideCurrentSnackBar()
                    ..showSnackBar(SnackBar(content: Text(t('Copied'))));
                }
              },
            ),
            const SizedBox(height: 8),
            Text(
              t('If this device doesn’t show up on another one, type this address there: Around you, then Add a device by address.'),
              style: hint,
            ),
            const SizedBox(height: 10),
          ],
        ],
        SettingsRow(
          icon: Icons.language,
          title: t('Language'),
          body: i18n.language.name,
          onTap: () => showSheet<void>(context, const LanguageSheet()),
        ),
        const SizedBox(height: 22),
        Text(t('Appearance'), style: heading),
        const SizedBox(height: 10),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [choice('system', t('Automatic')), choice('light', t('Light')), choice('dark', t('Dark'))],
        ),
        const SizedBox(height: 8),
        Text(t('Automatic follows your device: light during the day, dark at night if it’s set that way.'), style: hint),
        if (services.kept.nearby case final nearby?) ...[
          const SizedBox(height: 22),
          Text(t('Receiving'), style: heading),
          const SizedBox(height: 10),
          ListenableBuilder(
            listenable: nearby,
            builder: (context, _) => Material(
              color: p.surface,
              borderRadius: BorderRadius.circular(24),
              clipBehavior: Clip.antiAlias,
              child: SwitchListTile(
                value: nearby.acceptPaired,
                onChanged: nearby.setAcceptPaired,
                title: Text(t('Accept from paired devices without asking'), style: type(16, 700, color: p.ink)),
                activeThumbColor: Brand.onGreen,
                activeTrackColor: Brand.green,
                contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 2),
              ),
            ),
          ),
          const SizedBox(height: 8),
          Text(t('Files from devices you paired with arrive without asking. Everyone else still asks first.'), style: hint),
        ],
        const SizedBox(height: 22),
        Text(t('History'), style: heading),
        const SizedBox(height: 10),
        ListenableBuilder(
          listenable: history,
          builder: (context, _) => Material(
            color: p.surface,
            borderRadius: BorderRadius.circular(24),
            clipBehavior: Clip.antiAlias,
            child: SwitchListTile(
              value: history.on,
              onChanged: history.setOn,
              title: Text(t('Keep a history'), style: type(16, 700, color: p.ink)),
              activeThumbColor: Brand.onGreen,
              activeTrackColor: Brand.green,
              contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 2),
            ),
          ),
        ),
        const SizedBox(height: 8),
        Text(
          t('A list of what you sent and received, kept on this device only. Turning it off clears it.'),
          style: hint,
        ),
        const SizedBox(height: 22),
        Text(t('Advanced'), style: heading),
        const SizedBox(height: 10),
        SettingsRow(
          icon: Icons.dns_outlined,
          title: t('Your own relay'),
          body: _relay?.urls.join(' '),
          ltrBody: true,
          onTap: () async {
            await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const RelayPage()));
            _load();
          },
        ),
        const SizedBox(height: 22),
        Text(t('About'), style: heading),
        const SizedBox(height: 10),
        SettingsRow(
          icon: Icons.info_outline,
          title: t('What’s yourfile.here'),
          onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const AboutPage())),
        ),
        const SizedBox(height: 10),
        SettingsRow(
          icon: Icons.privacy_tip_outlined,
          title: t('Privacy'),
          external: true,
          onTap: () => services.device.open('${services.backend.site}/#about/privacy'),
        ),
        const SizedBox(height: 10),
        SettingsRow(
          icon: Icons.gavel_outlined,
          title: t('Terms of use'),
          external: true,
          onTap: () => services.device.open('${services.backend.site}/#about/terms'),
        ),
        if (services.device.version.isNotEmpty) ...[const SizedBox(height: 22), const _Version()],
      ],
    );
  }
}

enum _Check { not, checking, newest, failed, found }

/// This copy's version and, for a copy from GitHub, whether a newer one is
/// out, with the newer one's file to download (as the web app's About says
/// whether it's the newest).
class _Version extends StatefulWidget {
  const _Version();

  @override
  State<_Version> createState() => _VersionState();
}

class _VersionState extends State<_Version> {
  var _check = _Check.not;
  Newer? _newer;

  Future<void> _run() async {
    final device = Services.of(context).device;
    setState(() => _check = _Check.checking);
    Newer? newer;
    var failed = false;
    try {
      newer = newerVersion(
        running: device.version,
        releases: await device.releases(),
        pre: device.updates == 'pre',
        packages: device.packages,
      );
    } catch (_) {
      failed = true;
    }
    if (!mounted) return;
    setState(() {
      _newer = newer;
      _check = failed ? _Check.failed : (newer == null ? _Check.newest : _Check.found);
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final device = Services.of(context).device;
    final newer = _newer;
    final status = switch (_check) {
      _Check.not => null,
      _Check.checking => t('Checking for a newer version…'),
      _Check.newest => t('This is the newest version.'),
      _Check.failed => t('Couldn’t check for a newer version. Are you online?'),
      _Check.found => '${t('Version {version} is out.', {'version': newer!.version})} '
          '${device.desktop && Platform.isLinux ? t('Download it and use it in place of this one.') : t('Download it, then open the file to install it.')}',
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(t('Version {version}', {'version': device.version}), style: type(20, 750, color: p.ink, spacing: -0.3)),
        Semantics(
          liveRegion: true,
          child: status == null
              ? const SizedBox.shrink()
              : Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Text(status, style: type(14, 450, color: p.inkSoft, height: 1.4)),
                ),
        ),
        if (device.updates.isNotEmpty) ...[
          const SizedBox(height: 12),
          if (newer != null)
            Pill(t('Download'), kind: PillKind.green, icon: Icons.download, onPressed: () => device.open(newer.url))
          else
            Pill(
              t('Check for updates'),
              kind: PillKind.quiet,
              onPressed: _check == _Check.checking ? null : _run,
            ),
        ],
      ],
    );
  }
}

/// A row that opens something: a page, a sheet, or (`external`) the browser.
class SettingsRow extends StatelessWidget {
  const SettingsRow({
    super.key,
    required this.icon,
    required this.title,
    this.body,
    this.ltrBody = false,
    this.external = false,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String? body;

  /// The body is an address or a code: left to right whatever the language.
  final bool ltrBody;
  final bool external;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Material(
      color: p.surface,
      borderRadius: BorderRadius.circular(24),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(color: p.rowIconBg, borderRadius: BorderRadius.circular(13)),
                child: Icon(icon, size: 21, color: p.accent),
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(title, style: type(16.5, 700, color: p.ink)),
                    if (body != null && body!.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        body!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        textDirection: ltrBody ? TextDirection.ltr : null,
                        style: type(14, 500, color: p.inkFaint),
                      ),
                    ],
                  ],
                ),
              ),
              Icon(external ? Icons.open_in_new : Icons.adaptive.arrow_forward, size: 20, color: p.inkFaint),
            ],
          ),
        ),
      ),
    );
  }
}

/// This device's name among the others.
class NameSheet extends StatefulWidget {
  const NameSheet({super.key, required this.name});

  final String name;

  @override
  State<NameSheet> createState() => _NameSheetState();
}

class _NameSheetState extends State<NameSheet> {
  late final _name = TextEditingController(text: widget.name);

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Sheet(
      title: t('Other devices see this device as'),
      children: [
        TextField(
          controller: _name,
          autofocus: true,
          maxLength: 40,
          buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
          style: type(16, 450, color: p.ink),
          decoration: fieldDecoration(context, hint: t('Name')),
          onChanged: (_) => setState(() {}),
          onSubmitted: (value) => Navigator.of(context).pop(value),
        ),
        const SizedBox(height: 16),
        Pill(
          t('Save'),
          kind: PillKind.green,
          onPressed: _name.text.trim().isEmpty ? null : () => Navigator.of(context).pop(_name.text),
        ),
      ],
    );
  }
}

class LanguageSheet extends StatefulWidget {
  const LanguageSheet({super.key});

  @override
  State<LanguageSheet> createState() => _LanguageSheetState();
}

class _LanguageSheetState extends State<LanguageSheet> {
  String? _chosen;
  bool _loaded = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_loaded) return;
    _loaded = true;
    Services.of(context).device.chosenLanguage().then((code) {
      if (mounted) setState(() => _chosen = code);
    });
  }

  Future<void> _choose(String? code) async {
    final device = Services.of(context).device;
    setState(() => _chosen = code);
    await device.chooseLanguage(code);
    await i18n.setLanguage(code ?? detectLanguage(WidgetsBinding.instance.platformDispatcher.locales));
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final automatic = languageOf(detectLanguage(WidgetsBinding.instance.platformDispatcher.locales));
    Widget row(String label, String? code, {bool ltr = false}) {
      final selected = _chosen == code;
      return InkWell(
        onTap: () => _choose(code),
        borderRadius: BorderRadius.circular(14),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 13),
          child: Row(
            children: [
              Expanded(child: Text(label, style: type(16.5, selected ? 700 : 500, color: p.ink))),
              if (selected) Icon(Icons.check, size: 20, color: p.accent),
            ],
          ),
        ),
      );
    }

    return Sheet(
      title: t('Language'),
      children: [
        ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.55),
          child: ListView(
            shrinkWrap: true,
            children: [
              row(t('Automatic ({language})', {'language': automatic.name}), null),
              for (final language in languages) row(language.name, language.code),
            ],
          ),
        ),
        const SizedBox(height: 8),
        Text(
          t('Automatic uses your device’s language when the app has it, English otherwise.'),
          style: type(14, 450, color: p.inkSoft, height: 1.4),
        ),
      ],
    );
  }
}

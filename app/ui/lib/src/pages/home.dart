import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';
import 'receive.dart';
import 'share.dart';

/// Where everything starts: send files or a text with a link, or open a link someone sent.
class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  bool _picking = false;

  Future<void> _chooseFiles() async {
    if (_picking) return;
    setState(() => _picking = true);
    final services = Services.of(context);
    List<String> paths = const [];
    try {
      paths = await services.device.pickFiles();
    } catch (_) {
      // Nothing picked.
    }
    if (!mounted) return;
    setState(() => _picking = false);
    if (paths.isEmpty) return;
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => SharePage(paths: paths)));
    await services.device.forgetPicked();
  }

  Future<void> _writeText() async {
    final text = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      backgroundColor: Palette.of(context).bg,
      builder: (_) => const _TextSheet(),
    );
    if (text == null || !mounted) return;
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => SharePage(text: text)));
  }

  Future<void> _openLink() async {
    final link = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      backgroundColor: Palette.of(context).bg,
      builder: (_) => const _LinkSheet(),
    );
    if (link == null || !mounted) return;
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ReceivePage(link: link)));
  }

  Future<void> _chooseLanguage() => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    backgroundColor: Palette.of(context).bg,
    builder: (_) => const _LanguageSheet(),
  );

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Screen(
      actions: [
        IconButton(
          onPressed: _chooseLanguage,
          icon: const Icon(Icons.language),
          tooltip: t('Language'),
          color: p.ink,
          style: IconButton.styleFrom(backgroundColor: p.surface, fixedSize: const Size(40, 40)),
        ),
      ],
      children: [
        GradientCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Flexible(child: Text(t('Send by link'), style: type(14.5, 650))),
                  const SizedBox(width: 12),
                  Flexible(child: Text(t('Any file, any size'), style: type(14.5, 650), textAlign: TextAlign.end)),
                ],
              ),
              const SizedBox(height: 22),
              Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(t('Your file.'), style: type(40, 400, height: 1.05, spacing: -1.4)),
                        Text(t('Here.'), style: type(40, 800, height: 1.05, spacing: -1.4)),
                      ],
                    ),
                  ),
                  const Pip(size: 86),
                  const SizedBox(width: 6),
                ],
              ),
              const SizedBox(height: 24),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  Pill(t('Choose files'), onPressed: _picking ? null : _chooseFiles),
                  Pill(t('Text'), kind: PillKind.outline, onPressed: _writeText),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),
        Material(
          color: p.surface,
          borderRadius: BorderRadius.circular(24),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: _openLink,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
              child: IconRow(
                icon: Icons.link,
                title: t('Open a link'),
                body: t('Paste a link you were sent to get its files.'),
                trailing: Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Icon(Icons.adaptive.arrow_forward, size: 20, color: p.inkFaint),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 28),
        Text(t('How it works'), style: type(20, 750, color: p.ink, spacing: -0.3)),
        const SizedBox(height: 8),
        IconRow(
          icon: Icons.lock_outline,
          title: t('Straight to their device'),
          body: t('Encrypted on the way, and never stored on a server.'),
        ),
        IconRow(
          icon: Icons.layers_outlined,
          title: t('Any file, any size'),
          body: t('Files stream in pieces, so a bigger one only takes longer.'),
        ),
        IconRow(
          icon: Icons.schedule,
          title: t('Gone when you go'),
          body: t('The link stops working for good when you close the app.'),
        ),
      ],
    );
  }
}

/// A sheet's inside: a title, then what it's for, clear of the keyboard.
class _Sheet extends StatelessWidget {
  const _Sheet({required this.title, required this.children});

  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.fromLTRB(20, 0, 20, 20 + MediaQuery.viewInsetsOf(context).bottom),
    child: SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(title, style: type(22, 750, color: Palette.of(context).ink, spacing: -0.3)),
          const SizedBox(height: 14),
          ...children,
        ],
      ),
    ),
  );
}

InputDecoration _field(BuildContext context, {required String hint, String? error}) {
  final p = Palette.of(context);
  OutlineInputBorder border(Color color) =>
      OutlineInputBorder(borderRadius: BorderRadius.circular(18), borderSide: BorderSide(color: color));
  return InputDecoration(
    hintText: hint,
    hintStyle: type(16, 450, color: p.inkFaint),
    errorText: error,
    errorStyle: type(14, 550, color: p.alert),
    errorMaxLines: 3,
    filled: true,
    fillColor: p.field,
    contentPadding: const EdgeInsets.all(16),
    enabledBorder: border(p.fieldBorder),
    focusedBorder: border(p.ink),
    errorBorder: border(p.alert),
    focusedErrorBorder: border(p.alert),
  );
}

/// A message to send with a link instead of files.
class _TextSheet extends StatefulWidget {
  const _TextSheet();

  @override
  State<_TextSheet> createState() => _TextSheetState();
}

class _TextSheetState extends State<_TextSheet> {
  final _text = TextEditingController();

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return _Sheet(
      title: t('Send text by link'),
      children: [
        TextField(
          controller: _text,
          autofocus: true,
          minLines: 3,
          maxLines: 8,
          maxLength: 20000,
          buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
          style: type(16, 450, color: p.ink, height: 1.4),
          decoration: _field(context, hint: t('Type or paste text, a link, a code…')),
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 10),
        Text(
          t('Whoever opens the link sees it, while yourfile.here stays open on this device.'),
          style: type(14.5, 450, color: p.inkSoft, height: 1.4),
        ),
        const SizedBox(height: 16),
        Pill(
          t('Make a link'),
          kind: PillKind.green,
          onPressed: _text.text.trim().isEmpty ? null : () => Navigator.of(context).pop(_text.text),
        ),
      ],
    );
  }
}

/// A link someone sent, pasted in.
class _LinkSheet extends StatefulWidget {
  const _LinkSheet();

  @override
  State<_LinkSheet> createState() => _LinkSheetState();
}

class _LinkSheetState extends State<_LinkSheet> {
  final _link = TextEditingController();
  String? _error;

  @override
  void dispose() {
    _link.dispose();
    super.dispose();
  }

  Future<void> _paste() async {
    final text = await Services.of(context).device.clipboardText();
    if (text == null || text.trim().isEmpty || !mounted) return;
    setState(() {
      _link.text = text.trim();
      _error = null;
    });
  }

  void _open() {
    final link = _link.text.trim();
    final problem = Services.of(context).backend.linkProblem(link);
    if (problem == null) return Navigator.of(context).pop(link);
    setState(() {
      _error = switch (problem) {
        LinkProblem.notALink => t('That isn’t a yourfile.here link.'),
        LinkProblem.missingKey =>
          '${t('This link is missing its key.')} ${t('The part after the # unlocks the file. Ask the sender to copy the whole link again.')}',
        LinkProblem.badKey =>
          '${t('This link’s key doesn’t match.')} ${t('The part after the # is wrong or cut off. Ask the sender to copy the whole link again.')}',
      };
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return _Sheet(
      title: t('Open a link'),
      children: [
        TextField(
          controller: _link,
          autofocus: true,
          autocorrect: false,
          enableSuggestions: false,
          keyboardType: TextInputType.url,
          textInputAction: TextInputAction.go,
          // A link reads left to right in every language.
          textDirection: TextDirection.ltr,
          style: type(16, 500, color: p.ink),
          decoration: _field(context, hint: 'https://yourfile.here/…', error: _error),
          onChanged: (_) => setState(() => _error = null),
          onSubmitted: (_) => _open(),
        ),
        const SizedBox(height: 16),
        Row(
          children: [
            Expanded(child: Pill(t('Paste'), kind: PillKind.quiet, icon: Icons.content_paste, onPressed: _paste)),
            const SizedBox(width: 10),
            Expanded(
              child: Pill(t('Open'), kind: PillKind.green, onPressed: _link.text.trim().isEmpty ? null : _open),
            ),
          ],
        ),
      ],
    );
  }
}

/// The app's languages, and following the device's.
class _LanguageSheet extends StatefulWidget {
  const _LanguageSheet();

  @override
  State<_LanguageSheet> createState() => _LanguageSheetState();
}

class _LanguageSheetState extends State<_LanguageSheet> {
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

    return _Sheet(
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

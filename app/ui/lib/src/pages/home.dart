import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';
import 'files.dart';
import 'history.dart';
import 'receive.dart';
import 'share.dart';

/// Where everything starts: send files or a text with a link, or open a link someone sent.
class HomePage extends StatefulWidget {
  const HomePage({super.key, this.bottomBar});

  /// The app's sections.
  final Widget? bottomBar;

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  bool _picking = false;

  Future<void> _chooseFiles() async {
    if (_picking) return;
    setState(() => _picking = true);
    final services = Services.of(context);
    List<SendItem> items = const [];
    try {
      // A TV has no file picker: what it received is what it can send.
      items = services.device.tv ? await pickReceived(context) : await services.device.pickFiles();
    } catch (_) {
      // Nothing picked.
    }
    if (!mounted) return;
    setState(() => _picking = false);
    if (items.isEmpty) return;
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => SharePage(items: items)));
    await services.device.forgetPicked();
  }

  /// A folder, with everything in it.
  Future<void> _chooseFolder() async {
    if (_picking) return;
    setState(() => _picking = true);
    final services = Services.of(context);
    var picked = const FolderPick([]);
    try {
      picked = await services.device.pickFolder();
    } catch (_) {
      // Nothing picked.
    }
    if (!mounted) return;
    setState(() => _picking = false);
    if (picked.tooMany) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(t('Too many files at once. Zip them first.'))));
      return;
    }
    if (picked.items.isEmpty) return;
    await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => SharePage(items: picked.items)));
    await services.device.forgetPicked();
  }

  /// A link's QR code, read with the camera.
  Future<void> _scan() async {
    final services = Services.of(context);
    final text = await services.device.scanCode(
      context,
      title: t('Scan a download link'),
      hint: t('Point the camera at the QR code of a yourfile.here link.'),
    );
    if (text == null || !mounted) return;
    if (services.backend.linkProblem(text) == null) {
      await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ReceivePage(link: text.trim())));
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          services.backend.offlineCodeKind(text) != null
              ? t('That’s a Connect offline code. To use it, open Nearby, choose Connect offline, then Scan a code.')
              : t('That QR code isn’t a yourfile.here download link.'),
        ),
      ),
    );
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

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Screen(
      bottomBar: widget.bottomBar,
      actions: [
        // A TV has no camera to scan with.
        if (!Services.of(context).device.tv) ...[
          IconButton(
            onPressed: _scan,
            icon: const Icon(Icons.qr_code_scanner),
            tooltip: t('Scan QR'),
            color: p.ink,
            style: IconButton.styleFrom(backgroundColor: p.surface, fixedSize: const Size(40, 40)),
          ),
          const SizedBox(width: 8),
        ],
        const HistoryButton(),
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
                  // (A TV can't pick a folder.)
                  if (!Services.of(context).device.tv)
                    Pill(t('Folder'), kind: PillKind.outline, onPressed: _picking ? null : _chooseFolder),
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
    return Sheet(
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
          decoration: fieldDecoration(context, hint: t('Type or paste text, a link, a code…')),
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
    return Sheet(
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
          decoration: fieldDecoration(context, hint: 'https://yourfile.here/…', error: _error),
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

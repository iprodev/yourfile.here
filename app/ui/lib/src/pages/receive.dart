import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../format.dart';
import '../i18n.dart';
import '../news.dart';
import '../theme.dart';
import '../widgets.dart';

enum _Phase { connecting, ready, saving, done, failed }

/// A link someone sent: finds its sender, shows what's offered, and saves it.
class ReceivePage extends StatefulWidget {
  const ReceivePage({super.key, required this.link});

  final String link;

  @override
  State<ReceivePage> createState() => _ReceivePageState();
}

class _ReceivePageState extends State<ReceivePage> {
  ReceiveSession? _session;
  StreamSubscription<ReceiveUpdate>? _updates;
  _Phase _phase = _Phase.connecting;
  WaitingOn? _waitingFor;
  List<OfferedFile> _files = const [];
  String? _text;
  int _total = 0;
  int _written = 0;
  double? _rate;
  bool _reconnecting = false;
  final Speedometer _speed = Speedometer();
  SaveFolder? _folder;
  List<String> _saved = const [];

  /// What went wrong, in two lines.
  (String, String?)? _problem;
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started) return;
    _started = true;
    // For the site's statistics: a link was opened, never which one.
    NewsScope.read(context)?.screen('/receive');
    try {
      final session = Services.of(context).backend.receive(widget.link);
      _session = session;
      _updates = session.run().listen(_on);
    } on LinkProblem catch (problem) {
      _phase = _Phase.failed;
      _problem = switch (problem) {
        LinkProblem.missingKey => (
          t('This link is missing its key.'),
          t('The part after the # unlocks the file. Ask the sender to copy the whole link again.'),
        ),
        LinkProblem.badKey => _badKey(),
        LinkProblem.notALink => (t('That isn’t a yourfile.here link.'), null),
      };
    }
  }

  (String, String?) _badKey() => (
    t('This link’s key doesn’t match.'),
    t('The part after the # is wrong or cut off. Ask the sender to copy the whole link again.'),
  );

  void _on(ReceiveUpdate update) {
    if (!mounted) return;
    setState(() {
      switch (update.event) {
        case ReceiveEvent.waiting:
          _waitingFor = update.waitingFor;
        case ReceiveEvent.going:
          _waitingFor = null;
        case ReceiveEvent.offer:
          _files = update.files;
          _text = update.text;
          _total = update.total;
          _phase = _Phase.ready;
        case ReceiveEvent.progress:
          _written = update.written;
          _total = update.total;
          _rate = _speed.add(update.arrived);
        case ReceiveEvent.reconnecting:
          _reconnecting = true;
        case ReceiveEvent.reconnected:
          _reconnecting = false;
        case ReceiveEvent.done:
          Services.of(context).history.add(
            sent: false,
            names: [for (final file in _files) file.name],
            bytes: _total,
            text: _files.isEmpty,
            saved: update.saved,
          );
          _saved = update.saved;
          _written = _total;
          _phase = _Phase.done;
          _device?.busy(false);
          unawaited(Services.of(context).device.chime(Chime.done));
        case ReceiveEvent.failed:
          _phase = _Phase.failed;
          _device?.busy(false);
          _problem = switch (update.failure) {
            ReceiveFailure.gone => (
              t('This link is gone.'),
              t('The sender stopped sharing, so the file isn’t here anymore. Ask them to share it again.'),
            ),
            ReceiveFailure.full => (t('Too many people are downloading this right now.'), t('Try again in a minute.')),
            ReceiveFailure.limited => (
              t('Too many links that don’t exist were opened from your network.'),
              t('Wait a few minutes, then open the link again.'),
            ),
            ReceiveFailure.badKey => _badKey(),
            ReceiveFailure.interrupted => (
              t('The sender left before the file finished.'),
              t('Ask them to open a new link and send it again.'),
            ),
            ReceiveFailure.folder => (t('Couldn’t save the files on this device.'), null),
            _ => (
              t('Couldn’t connect to the sender.'),
              t('One of your networks may block direct connections. Try again, or switch to another network.'),
            ),
          };
        case ReceiveEvent.ended:
          break;
      }
    });
  }

  @override
  void dispose() {
    _updates?.cancel();
    if (_phase != _Phase.done) _session?.cancel();
    _device?.busy(false);
    super.dispose();
  }

  /// The device, while it's keeping the app running for this transfer.
  Device? _device;

  Future<void> _save() async {
    final services = Services.of(context);
    final device = services.device;
    final folder = await device.saveFolder();
    if (!mounted || _phase != _Phase.ready) return;
    if (!services.backend.hasRoom(folder.path, _total)) {
      // Turned down, so the sender isn't left waiting; this device says why.
      _session?.decline();
      setState(() {
        _phase = _Phase.failed;
        _problem = (t('There isn’t enough free space on this device.'), t('Free some up, then open the link again.'));
      });
      return;
    }
    setState(() {
      _folder = folder;
      _phase = _Phase.saving;
    });
    _device = device;
    device.busy(true, title: 'yourfile.here', text: t('A transfer is under way.'));
    _session?.accept(folder.path);
  }

  Future<void> _copyText() async {
    await Services.of(context).device.copy(_text ?? '');
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(t('Copied')), duration: const Duration(seconds: 2)));
  }

  /// The offer has no files: the text is all there is, and it has arrived.
  bool get _onlyText => _files.isEmpty && _text != null;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final title = type(30, 800, color: p.ink, height: 1.12, spacing: -0.8);
    final body = type(16.5, 450, color: p.inkSoft, height: 1.45);
    Widget back() => Align(
      alignment: AlignmentDirectional.centerStart,
      child: Pill(t('Back'), kind: PillKind.quiet, onPressed: () => Navigator.of(context).maybePop()),
    );

    final List<Widget> content;
    switch (_phase) {
      case _Phase.connecting:
        content = [
          _card(happy: false),
          const SizedBox(height: 22),
          Text(t('Looking for your file…'), style: title),
          const SizedBox(height: 10),
          Text(switch (_waitingFor) {
            WaitingOn.sender => t('The sender’s connection dropped for a moment. Waiting for it to come back…'),
            WaitingOn.connection => t('The connection dropped. Trying again…'),
            null => t('Connecting to the sender…'),
          }, style: body),
          const SizedBox(height: 22),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: SizedBox(width: 28, height: 28, child: CircularProgressIndicator(color: p.ink, strokeWidth: 3)),
          ),
        ];
      case _Phase.ready when _onlyText:
      case _Phase.done when _onlyText:
        content = [
          Text(t('Your text is here.'), style: title),
          const SizedBox(height: 10),
          Text(t('Straight from the sender, with no copy kept anywhere else.'), style: body),
          const SizedBox(height: 18),
          _textCard(p),
          const SizedBox(height: 18),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Pill(t('Copy text'), kind: PillKind.green, icon: Icons.copy_rounded, onPressed: _copyText),
          ),
        ];
      case _Phase.ready:
        content = [
          _card(happy: false),
          const SizedBox(height: 22),
          Text(t('Yes, your file is here.'), style: title),
          const SizedBox(height: 10),
          Text(t('Straight from the sender, with no copy kept anywhere else.'), style: body),
          if (_text != null) ...[const SizedBox(height: 18), _textCard(p)],
          const SizedBox(height: 22),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Pill(
              _files.length == 1 ? t('Save file') : t('Save {n} files', {'n': _files.length}),
              kind: PillKind.green,
              onPressed: _save,
            ),
          ),
        ];
      case _Phase.saving:
        final fraction = _total > 0 ? _written / _total : 0.0;
        content = [
          _card(happy: false),
          const SizedBox(height: 22),
          Text(t('Saving your file…'), style: title),
          const SizedBox(height: 10),
          Text(
            _reconnecting
                ? t('The connection dropped. Reconnecting… It carries on where it stopped.')
                : t('Keep the app open until it’s done.'),
            style: body,
          ),
          const SizedBox(height: 20),
          Meter(fraction, label: t('Download progress')),
          const SizedBox(height: 10),
          Text(
            t('{percent}%, {done} of {total}', {
                  'percent': (fraction * 100).floor(),
                  'done': formatBytes(_written),
                  'total': formatBytes(_total),
                }) +
                speedAndTime(_rate, _total - _written),
            style: type(15, 550, color: p.inkSoft),
          ),
          const SizedBox(height: 22),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Pill(t('Cancel'), kind: PillKind.quiet, onPressed: () => Navigator.of(context).maybePop()),
          ),
        ];
      case _Phase.done:
        content = [
          _card(happy: true),
          const SizedBox(height: 22),
          Text(t('It arrived.'), style: title),
          const SizedBox(height: 10),
          Text(_folder == null ? t('Saved.') : t('Saved in {folder}.', {'folder': isolate(_folder!.shown)}), style: body),
          if (_text != null) ...[const SizedBox(height: 18), _textCard(p)],
          const SizedBox(height: 22),
          Wrap(
            spacing: 10,
            runSpacing: 10,
            children: [
              if (_saved.isNotEmpty)
                Pill(
                  Services.of(context).device.desktop ? t('Show in folder') : t('Share'),
                  kind: PillKind.green,
                  icon: Services.of(context).device.desktop ? Icons.folder_open : Icons.ios_share,
                  onPressed: () => Services.of(context).device.shareFiles(_saved),
                ),
              Pill(t('Done'), kind: PillKind.quiet, onPressed: () => Navigator.of(context).maybePop()),
            ],
          ),
        ];
      case _Phase.failed:
        final (what, more) = _problem ?? (t('Couldn’t connect to the sender.'), null);
        content = [
          Text(what, style: title),
          if (more != null) ...[const SizedBox(height: 10), Text(more, style: body)],
          const SizedBox(height: 22),
          back(),
        ];
    }
    return Screen(back: true, children: content);
  }

  /// What's offered, on the gradient: Pip, then the file, or how many and how much.
  Widget _card({required bool happy}) {
    final String name;
    final String detail;
    if (_files.isEmpty) {
      name = '';
      detail = '';
    } else if (_files.length == 1) {
      name = isolate(baseName(_files.first.name));
      detail = formatBytes(_files.first.size);
    } else {
      name = t('{n} files', {'n': _files.length});
      detail = t('{size} in total', {'size': formatBytes(_total)});
    }
    final more = _files.length - 3;
    return GradientCard(
      child: Column(
        children: [
          const SizedBox(height: 6),
          Pip(size: 76, happy: happy),
          const SizedBox(height: 14),
          if (_files.isNotEmpty)
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 50,
                  height: 50,
                  decoration: BoxDecoration(color: const Color(0x8cffffff), borderRadius: BorderRadius.circular(16)),
                  child: Icon(
                    _files.length == 1 ? Icons.insert_drive_file_outlined : Icons.folder_copy_outlined,
                    color: Brand.onGradient,
                    size: 22,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: type(19, 750, height: 1.25)),
                      const SizedBox(height: 2),
                      Text(detail, style: type(14.5, 550, color: Brand.onGradientSoft)),
                      if (_files.length > 1) ...[
                        const SizedBox(height: 8),
                        for (final file in _files.take(3))
                          Text(
                            isolate(file.name),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: type(14, 500, color: Brand.onGradientSoft, height: 1.45),
                          ),
                        if (more > 0)
                          Text(
                            t('and {n} more', {'n': more}),
                            style: type(14, 500, color: Brand.onGradientSoft, height: 1.45),
                          ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
        ],
      ),
    );
  }

  Widget _textCard(Palette p) => Container(
    width: double.infinity,
    padding: const EdgeInsets.all(18),
    decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(22)),
    child: SelectableText(_text ?? '', style: type(17, 500, color: p.ink, height: 1.5)),
  );
}

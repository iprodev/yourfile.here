import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../format.dart';
import '../history.dart';
import '../i18n.dart';
import '../theme.dart';
import '../widgets.dart';

/// A link being served: the link and ways to hand it over, and everyone who opened it.
class SharePage extends StatefulWidget {
  const SharePage({super.key, this.items = const [], this.text});

  /// What was picked to send.
  final List<SendItem> items;

  /// A message instead of files.
  final String? text;

  @override
  State<SharePage> createState() => _SharePageState();
}

class _SharePageState extends State<SharePage> {
  ShareSession? _session;
  StreamSubscription<ShareUpdate>? _updates;
  String? _link;
  String? _error;
  bool _reconnecting = false;

  /// Everyone who opened the link, in the order they came.
  final List<Recipient> _recipients = [];
  final Map<String, Speedometer> _speeds = {};
  final Map<String, double?> _rates = {};
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started) return;
    _started = true;
    // A link is served for as long as this page is open, in the background too.
    _device = Services.of(context).device;
    _history = Services.of(context).history;
    _device!.busy(true, title: 'yourfile.here', text: t('A transfer is under way.'));
    _start(Services.of(context).backend);
  }

  Device? _device;
  History? _history;

  Future<void> _start(Backend backend) async {
    try {
      final session = await backend.share(items: widget.items, text: widget.text);
      if (!mounted) return session.stop();
      setState(() => _session = session);
      _updates = session.run().listen(_on);
    } on ShareProblem catch (problem) {
      _fail(switch (problem) {
        ShareProblem.tooManyFiles => t('Too many files at once. Zip them first.'),
        _ => t('Couldn’t read those files.'),
      });
    } catch (_) {
      _fail(t('Couldn’t read those files.'));
    }
  }

  void _fail(String message) {
    if (mounted) setState(() => _error = message);
  }

  void _on(ShareUpdate update) {
    if (!mounted) return;
    setState(() {
      switch (update.event) {
        case ShareEvent.link:
          _link = update.link;
          _error = null;
        case ShareEvent.reconnecting:
          _reconnecting = true;
        case ShareEvent.reconnected:
          _reconnecting = false;
        case ShareEvent.recipient:
          final recipient = update.recipient!;
          final at = _recipients.indexWhere((r) => r.id == recipient.id);
          final session = _session;
          // Once for each device that got all of it.
          if (session != null &&
              recipient.phase == RecipientPhase.delivered &&
              (at < 0 || _recipients[at].phase != RecipientPhase.delivered)) {
            unawaited(Services.of(context).device.chime(Chime.done));
            _history?.add(
              sent: true,
              names: [for (final file in session.files) file.name],
              bytes: session.totalSize,
              text: session.files.isEmpty,
            );
          }
          if (at < 0) {
            _recipients.add(recipient);
          } else {
            _recipients[at] = recipient;
          }
          _rates[recipient.id] = recipient.phase == RecipientPhase.sending
              ? (_speeds[recipient.id] ??= Speedometer()).add(recipient.arrived)
              : null;
        case ShareEvent.failed:
          _link = null;
          _reconnecting = false;
          _error = switch (update.failure) {
            ShareFailure.gone => t(
              'The connection to the server was down too long, so the link stopped working. Choose the files again for a new link.',
            ),
            ShareFailure.lost => t('Lost the connection to the server, so the link stopped working.'),
            _ => _refusal(update.reason),
          };
        case ShareEvent.ended:
          break;
      }
    });
  }

  /// What the server said when it wouldn't make a link, in words for a person.
  String _refusal(String? reason) {
    if (reason?.startsWith('server is at capacity') ?? false) return t('The server is busy right now. Try again shortly.');
    if (reason?.startsWith('too many open links') ?? false) {
      return t('Too many links are open from your network. Stop sharing one, then try again.');
    }
    return t('The server could not create a link.');
  }

  @override
  void dispose() {
    _updates?.cancel();
    _session?.stop();
    _device?.busy(false);
    super.dispose();
  }

  bool get _isText => widget.items.isEmpty && widget.text != null;

  Future<void> _copy() async {
    final link = _link;
    if (link == null) return;
    await Services.of(context).device.copy(link);
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(t('Copied')), duration: const Duration(seconds: 2)));
  }

  void _showQr() {
    final link = _link;
    if (link == null) return;
    final p = Palette.of(context);
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      backgroundColor: p.bg,
      builder: (context) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                _isText ? t('Scan to get the text') : t('Scan to get the files'),
                style: type(22, 750, color: p.ink, spacing: -0.3),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 16),
              Semantics(label: t('QR code of the link'), child: QrView(link, size: 260)),
              const SizedBox(height: 16),
              Pill(t('Done'), kind: PillKind.quiet, onPressed: () => Navigator.of(context).pop()),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final session = _session;
    final files = session?.files ?? const <OfferedFile>[];
    final link = _link;
    final (amount, unit) = sizeParts(session?.totalSize ?? 0);
    final String what;
    if (files.isEmpty) {
      what = '';
    } else if (files.length == 1) {
      what = isolate(baseName(files.first.name));
    } else {
      what = t('{name} and {n} more', {'name': isolate(baseName(files.first.name)), 'n': files.length - 1});
    }
    return Screen(
      back: true,
      children: [
        GradientCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  if (link != null) ...[
                    Container(
                      width: 9,
                      height: 9,
                      decoration: const BoxDecoration(color: Brand.onGradient, shape: BoxShape.circle),
                    ),
                    const SizedBox(width: 9),
                  ],
                  Expanded(
                    child: Text(
                      link != null
                          ? t('Your link is live')
                          : _error != null
                          ? t('No connection')
                          : t('Creating your link…'),
                      style: type(15, 700),
                    ),
                  ),
                  if (files.isNotEmpty)
                    Text(files.length == 1 ? t('1 file') : t('{n} files', {'n': files.length}), style: type(14.5, 650)),
                ],
              ),
              const SizedBox(height: 18),
              if (_isText)
                Text(widget.text!, maxLines: 4, overflow: TextOverflow.ellipsis, style: type(20, 600, height: 1.35))
              else ...[
                Text.rich(
                  TextSpan(
                    children: [
                      TextSpan(text: amount, style: type(52, 800, height: 1, spacing: -2)),
                      const WidgetSpan(child: SizedBox(width: 5)),
                      TextSpan(text: unit, style: type(22, 700, color: Brand.onGradientSoft)),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
                Text(what, maxLines: 2, overflow: TextOverflow.ellipsis, style: type(15.5, 550, height: 1.3)),
              ],
            ],
          ),
        ),
        const SizedBox(height: 16),
        if (_error != null) ...[
          Note(_error!, icon: Icons.error_outline),
          const SizedBox(height: 16),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Pill(t('Back'), kind: PillKind.quiet, onPressed: () => Navigator.of(context).maybePop()),
          ),
        ] else if (link == null)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 28),
            child: Center(child: CircularProgressIndicator(color: p.ink, strokeWidth: 3)),
          )
        else ...[
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 15),
            decoration: BoxDecoration(
              color: p.surface,
              borderRadius: BorderRadius.circular(22),
              border: Border.all(color: p.fieldBorder),
            ),
            // A link reads left to right in every language, from its start.
            child: Directionality(
              textDirection: TextDirection.ltr,
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: SelectableText(link, maxLines: 1, style: type(15.5, 550, color: p.ink)),
              ),
            ),
          ),
          const SizedBox(height: 14),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Tile(icon: Icons.copy_rounded, label: t('Copy link'), color: Brand.tilePeach, onTap: _copy),
              ),
              Expanded(
                child: Tile(icon: Icons.qr_code_2, label: t('QR code'), color: Brand.tileLime, onTap: _showQr),
              ),
              if (Services.of(context).device.canShare)
                Expanded(
                  child: Tile(
                    icon: Icons.ios_share,
                    label: t('Share link'),
                    color: Brand.tileMint,
                    onTap: () => Services.of(context).device.shareText(link),
                  ),
                ),
              Expanded(
                child: Tile(
                  icon: Icons.crop_square_rounded,
                  label: t('Stop sharing'),
                  color: p.tileGrey,
                  ink: p.ink,
                  onTap: () => Navigator.of(context).maybePop(),
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Note(
            _reconnecting
                ? t('Reconnecting…')
                : _isText
                ? t('Anyone with this link can read the text while yourfile.here stays open on this device.')
                : t('Anyone with this link can download the files while yourfile.here stays open on this device.'),
            icon: _reconnecting ? Icons.sync : Icons.schedule,
          ),
          const SizedBox(height: 26),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: [
              Text(t('Recipients'), style: type(20, 750, color: p.ink, spacing: -0.3)),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  _recipients.isEmpty
                      ? ''
                      : _recipients.length == 1
                      ? t('1 opened the link')
                      : t('{n} opened the link', {'n': _recipients.length}),
                  textAlign: TextAlign.end,
                  style: type(14, 500, color: p.inkSoft),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          if (_recipients.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text(t('No one has opened the link yet.'), style: type(15, 450, color: p.inkSoft)),
            ),
          for (final (index, recipient) in _recipients.indexed)
            _RecipientRow(number: index + 1, recipient: recipient, rate: _rates[recipient.id]),
        ],
      ],
    );
  }
}

class _RecipientRow extends StatelessWidget {
  const _RecipientRow({required this.number, required this.recipient, required this.rate});

  final int number;
  final Recipient recipient;
  final double? rate;

  @override
  Widget build(BuildContext context) {
    final r = recipient;
    final sending = r.phase == RecipientPhase.sending;
    final fraction = r.total > 0 ? r.confirmed / r.total : 0.0;
    final status = r.reconnecting && !_final(r.phase)
        ? t('Reconnecting…')
        : switch (r.phase) {
            RecipientPhase.connecting => t('Connecting…'),
            RecipientPhase.waiting => t('Connected, waiting for them to save'),
            RecipientPhase.sending =>
              t('Sending {percent}%, {done} of {total}', {
                    'percent': (fraction * 100).floor(),
                    'done': formatBytes(r.confirmed),
                    'total': formatBytes(r.total),
                  }) +
                  speedAndTime(rate, r.total - r.confirmed),
            RecipientPhase.delivered => t('Delivered'),
            RecipientPhase.failed => t('Connection failed'),
            RecipientPhase.left => t('Left before it finished'),
          };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        IconRow(
          icon: switch (r.phase) {
            RecipientPhase.delivered => Icons.check,
            RecipientPhase.failed || RecipientPhase.left => Icons.close,
            _ => Icons.file_download_outlined,
          },
          title: t('Recipient {number}', {'number': number}),
          body: status,
        ),
        if (sending)
          Padding(
            padding: const EdgeInsetsDirectional.only(start: 58, bottom: 8),
            child: Meter(fraction, label: t('Recipient {number} progress', {'number': number})),
          ),
      ],
    );
  }

  static bool _final(RecipientPhase phase) =>
      phase == RecipientPhase.delivered || phase == RecipientPhase.failed || phase == RecipientPhase.left;
}

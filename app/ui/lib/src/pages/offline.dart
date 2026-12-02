import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../format.dart';
import '../i18n.dart';
import '../nearby.dart';
import '../theme.dart';
import '../widgets.dart';
import 'hotspot.dart';

/// Connect offline: two devices on one Wi-Fi or hotspot find each other with
/// no server, by scanning each other's code once. One shows its code first;
/// the other scans it and shows its reply; the first scans that.
class OfflinePage extends StatefulWidget {
  const OfflinePage({super.key, required this.nearby});

  final NearbyController nearby;

  @override
  State<OfflinePage> createState() => _OfflinePageState();
}

class _OfflinePageState extends State<OfflinePage> {
  OfflineLink? _link;

  /// This device showed its code first.
  bool _invited = false;
  bool _working = false;

  /// The other device's reply was read: the two are finding each other.
  bool _answered = false;
  String? _error;

  @override
  void dispose() {
    final link = _link;
    link?.removeListener(_changed);
    // One that never connected is let go; one that did stays, as a device to send to.
    if (link != null && link.peer == null) widget.nearby.offlineClose(link);
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  void _use(OfflineLink link) {
    link.addListener(_changed);
    setState(() => _link = link);
  }

  Future<String?> _scan(String hint) =>
      Services.of(context).device.scanCode(context, title: t('Connect offline'), hint: hint);

  Future<void> _showMine() async {
    setState(() {
      _working = true;
      _error = null;
    });
    try {
      final link = await widget.nearby.offlineInvite();
      if (!mounted) return widget.nearby.offlineClose(link);
      _invited = true;
      _use(link);
    } on OfflineProblem {
      if (mounted) setState(() => _error = t('Couldn’t connect'));
    }
    if (mounted) setState(() => _working = false);
  }

  Future<void> _scanTheirs() async {
    final code = await _scan(t('Point the camera at the code on the other device.'));
    if (code == null || !mounted) return;
    setState(() {
      _working = true;
      _error = null;
    });
    try {
      final link = await widget.nearby.offlineJoin(code);
      if (!mounted) return widget.nearby.offlineClose(link);
      _use(link);
    } on OfflineProblem catch (problem) {
      if (mounted) {
        setState(
          () => _error = switch (problem) {
            OfflineProblem.isAnswer => t(
              'That code is a reply meant for another device. Scan the code from the device that chose Show my code.',
            ),
            OfflineProblem.failed => t('Couldn’t connect'),
            _ => t('That isn’t a yourfile.here code.'),
          },
        );
      }
    }
    if (mounted) setState(() => _working = false);
  }

  Future<void> _scanReply() async {
    final code = await _scan(t('Point the camera at the code the other device shows now.'));
    if (code == null || !mounted) return;
    final problem = _link!.session.answer(code);
    setState(() {
      _answered = problem == null;
      _error = switch (problem) {
        null => null,
        OfflineProblem.isInvite => t(
          'Both devices are showing their own code. On the other one, go back and choose Scan a code.',
        ),
        OfflineProblem.notOurs => t('That isn’t a yourfile.here code.'),
        _ => t('That code can’t be used. Start again on both devices.'),
      };
    });
  }

  void _startAgain() {
    final link = _link;
    link?.removeListener(_changed);
    if (link != null) widget.nearby.offlineClose(link);
    setState(() {
      _link = null;
      _invited = false;
      _answered = false;
      _error = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final link = _link;
    final body = type(15, 450, color: p.inkSoft, height: 1.45);
    final error = _error == null
        ? const <Widget>[]
        : [const SizedBox(height: 12), Text(_error!, style: type(15, 600, color: p.alert, height: 1.4))];
    final List<Widget> content;
    if (link == null) {
      content = [
        Text(t('Start here on one device'), style: type(17, 700, color: p.ink)),
        const SizedBox(height: 6),
        Text(t('Each device scans the other once, so both need a camera.'), style: body),
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            Pill(
              _working ? t('Making a code…') : t('Show my code'),
              kind: PillKind.green,
              icon: Icons.qr_code_2,
              onPressed: _working ? null : _showMine,
            ),
            Pill(
              t('Scan a code'),
              kind: PillKind.line,
              icon: Icons.qr_code_scanner,
              onPressed: _working ? null : _scanTheirs,
            ),
          ],
        ),
        ...error,
        const HotspotOffer(),
      ];
    } else if (link.peer != null) {
      content = [
        const Center(child: Pip(size: 84, happy: true)),
        const SizedBox(height: 12),
        Text(
          t('Connected to {name}', {'name': isolate(link.peer!.isEmpty ? t('A nearby device') : link.peer!)}),
          textAlign: TextAlign.center,
          style: type(22, 750, color: p.ink, spacing: -0.3),
        ),
        const SizedBox(height: 16),
        Center(
          child: Pill(t('Done'), kind: PillKind.green, onPressed: () => Navigator.of(context).maybePop()),
        ),
      ];
    } else if (link.closed) {
      content = [
        Text(t('Couldn’t connect'), style: type(20, 750, color: p.ink)),
        const SizedBox(height: 6),
        Text(t('That code can’t be used. Start again on both devices.'), style: body),
        const SizedBox(height: 16),
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: Pill(t('Start again'), kind: PillKind.solid, onPressed: _startAgain),
        ),
      ];
    } else {
      final linking = link.open || _answered;
      content = [
        Text(_invited ? t('Your code') : t('Your reply code'), style: type(17, 700, color: p.ink)),
        const SizedBox(height: 4),
        Text(
          linking
              ? t('Linking the two devices over your network…')
              : _invited
              ? t('On the other device, open Around you, choose Connect offline, then Scan a code.')
              : t('Now let them scan this'),
          style: body,
        ),
        const SizedBox(height: 16),
        Center(
          child: Semantics(
            label: _invited ? t('Show this to the other device') : t('Now let them scan this'),
            child: QrView(link.session.code, size: 280),
          ),
        ),
        const SizedBox(height: 16),
        Wrap(
          alignment: WrapAlignment.center,
          spacing: 8,
          runSpacing: 8,
          children: [
            if (_invited && !linking)
              Pill(t('Scan their code'), kind: PillKind.green, icon: Icons.qr_code_scanner, onPressed: _scanReply),
            Pill(
              t('Copy the code as text'),
              kind: PillKind.line,
              icon: Icons.copy,
              onPressed: () => Services.of(context).device.copy(link.session.code),
            ),
          ],
        ),
        if (!_invited && !linking) ...[
          const SizedBox(height: 12),
          Text(t('Waiting for the other device to scan this…'), textAlign: TextAlign.center, style: body),
        ],
        ...error,
      ];
    }
    return Screen(
      back: true,
      children: [
        Text(t('Connect offline'), style: type(30, 800, color: p.ink, spacing: -0.8)),
        const SizedBox(height: 6),
        Text(t('Same Wi-Fi or hotspot, no internet needed'), style: body),
        const SizedBox(height: 20),
        ...content,
      ],
    );
  }
}

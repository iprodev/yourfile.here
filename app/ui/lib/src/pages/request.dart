import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../format.dart';
import '../i18n.dart';
import '../nearby.dart';
import '../theme.dart';
import '../widgets.dart';
import 'files.dart';

/// Brings up what's offered to this device in a sheet, over whatever is on
/// screen, as the web app does: the code to compare and the answer, how
/// saving goes, and where it went. One at a time; the next comes up when
/// the one on show is put away.
class RequestSheets extends StatefulWidget {
  const RequestSheets({super.key, required this.nearby, required this.child});

  final NearbyController nearby;
  final Widget child;

  @override
  State<RequestSheets> createState() => _RequestSheetsState();
}

class _RequestSheetsState extends State<RequestSheets> {
  bool _open = false;

  @override
  void initState() {
    super.initState();
    widget.nearby.addListener(_show);
    WidgetsBinding.instance.addPostFrameCallback((_) => _show());
  }

  @override
  void dispose() {
    widget.nearby.removeListener(_show);
    super.dispose();
  }

  Future<void> _show() async {
    final nearby = widget.nearby;
    if (_open || !mounted || nearby.requests.isEmpty) return;
    _open = true;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      // Put away with its buttons, the way back, or a tap beside it; not by a
      // slip of the thumb.
      enableDrag: false,
      backgroundColor: Palette.of(context).bg,
      builder: (_) => _RequestSheet(nearby: nearby),
    );
    _open = false;
    // Put away without an answer: that's a no to what was asked, and what
    // was only there to read has been read.
    final left = nearby.requests.firstOrNull;
    if (left != null && left.phase != RequestPhase.saving) {
      (left.phase == RequestPhase.asking && !left.isMessage) ? nearby.decline(left) : nearby.dismiss(left);
    }
    _show();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

class _RequestSheet extends StatelessWidget {
  const _RequestSheet({required this.nearby});

  final NearbyController nearby;

  // As many files by name as the web app lists.
  static const _listed = 5;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: nearby,
    builder: (context, _) {
      final request = nearby.requests.firstOrNull;
      if (request == null) {
        // The last one was answered: the sheet goes.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (context.mounted && ModalRoute.of(context)?.isCurrent == true) Navigator.of(context).pop();
        });
        return const SizedBox(height: 1);
      }
      return PopScope(
        // Saving isn't put away by accident: Cancel stops it.
        canPop: _phase(request) != RequestPhase.saving,
        child: Focus(
          autofocus: true,
          // With a keyboard or a TV's remote: Enter (or the remote's middle
          // button) takes it while no button has the focus; one that has it
          // does its own thing. Escape (or Back) puts the sheet away: a no.
          onKeyEvent: (node, event) {
            final enter = {
              LogicalKeyboardKey.enter,
              LogicalKeyboardKey.numpadEnter,
              LogicalKeyboardKey.select,
            }.contains(event.logicalKey);
            if (event is! KeyDownEvent || !enter || !node.hasPrimaryFocus) return KeyEventResult.ignored;
            if (_phase(request) == RequestPhase.asking && !request.isMessage) nearby.accept(request);
            return KeyEventResult.handled;
          },
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(context).height * 0.88),
            child: SingleChildScrollView(
              padding: EdgeInsets.fromLTRB(20, 22, 20, 20 + MediaQuery.viewPaddingOf(context).bottom),
              child: _content(context, request),
            ),
          ),
        ),
      );
    },
  );

  /// What it shows: one from a paired device is being saved from the start,
  /// with nothing to answer.
  static RequestPhase _phase(Request request) =>
      request.auto && request.phase == RequestPhase.asking ? RequestPhase.saving : request.phase;

  Widget _content(BuildContext context, Request request) {
    final p = Palette.of(context);
    final r = request.request;
    final name = isolate(r.name.isEmpty ? t('A nearby device') : r.name);
    final files = r.files;
    final body = type(15, 450, color: p.inkSoft, height: 1.4);
    final phase = _phase(request);
    final String title;
    if (request.phase == RequestPhase.done) {
      title = files.length == 1 ? t('Your file is here.') : t('Your {n} files are here.', {'n': files.length});
    } else if (request.phase == RequestPhase.failed) {
      title = t('The transfer stopped.');
    } else if (request.isMessage) {
      title = t('Message from {name}', {'name': name});
    } else if (request.auto) {
      title = t('Receiving from {name}', {'name': name});
    } else if (files.length == 1) {
      title = t('{name} wants to send you a file', {'name': name});
    } else {
      title = t('{name} wants to send you {n} files', {'name': name, 'n': files.length});
    }
    final fraction = r.total == 0 ? 0.0 : (request.written / r.total).clamp(0.0, 1.0);
    // The code alone, left to right whatever the language: read aloud on both
    // devices, it has to be the same.
    final code = [
      Text(t('Does {name}’s screen show the same code?', {'name': name}), textAlign: TextAlign.center, style: body),
      const SizedBox(height: 4),
      Semantics(
        label: t('Code {code}', {'code': r.code}),
        excludeSemantics: true,
        child: Text(
          r.code,
          textDirection: TextDirection.ltr,
          textAlign: TextAlign.center,
          style: type(36, 800, color: p.ink, spacing: 2),
        ),
      ),
      const SizedBox(height: 4),
      Text(t('If the codes differ, decline.'), textAlign: TextAlign.center, style: body),
    ];
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Center(
          child: Pip(size: 58, happy: request.phase == RequestPhase.done || request.isMessage, waving: !request.isMessage),
        ),
        const SizedBox(height: 14),
        Text(title, textAlign: TextAlign.center, style: type(22, 750, color: p.ink, spacing: -0.3, height: 1.2)),
        if (r.text != null && r.text!.isNotEmpty) ...[
          const SizedBox(height: 14),
          Container(
            decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(18)),
            padding: const EdgeInsets.all(14),
            child: SelectableText(r.text!, style: type(16, 450, color: p.ink, height: 1.4)),
          ),
        ],
        if (files.isNotEmpty && request.phase != RequestPhase.done) ...[
          const SizedBox(height: 14),
          Container(
            decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(18)),
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                for (final file in files.take(_listed))
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            isolate(file.name),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: type(15, 600, color: p.ink),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Text(formatBytes(file.size), style: type(14, 500, color: p.inkFaint)),
                      ],
                    ),
                  ),
                if (files.length > _listed)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Text(
                      t('and {n} more', {'n': files.length - _listed}),
                      style: type(14, 500, color: p.inkFaint),
                    ),
                  ),
                if (files.length > 1)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Text(
                      t('{size} in total', {'size': formatBytes(r.total)}),
                      style: type(14, 500, color: p.inkFaint),
                    ),
                  ),
              ],
            ),
          ),
        ],
        ...switch (phase) {
          RequestPhase.asking => [
            const SizedBox(height: 16),
            ...code,
            const SizedBox(height: 18),
            if (request.isMessage) ...[
              Pill(
                t('Copy text'),
                kind: PillKind.green,
                icon: Icons.copy,
                onPressed: () => Services.of(context).device.copy(r.text ?? ''),
              ),
              const SizedBox(height: 8),
              Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
            ] else ...[
              Pill(t('Accept'), kind: PillKind.green, onPressed: () => nearby.accept(request)),
              const SizedBox(height: 8),
              Pill(t('Decline'), kind: PillKind.line, onPressed: () => nearby.decline(request)),
            ],
          ],
          RequestPhase.saving => [
            const SizedBox(height: 16),
            Meter(fraction, label: t('Download progress')),
            const SizedBox(height: 6),
            Text(
              request.reconnecting
                  ? t('The connection dropped. Reconnecting… It carries on where it stopped.')
                  : [
                      t('{percent}%, {done} of {total}', {
                        'percent': (fraction * 100).floor(),
                        'done': formatBytes(request.written),
                        'total': formatBytes(r.total),
                      }),
                      speedAndTime(request.rate, r.total - request.written),
                    ].where((s) => s.isNotEmpty).join(' · '),
              style: type(14, 500, color: p.inkFaint, height: 1.35),
            ),
            const SizedBox(height: 16),
            Pill(t('Cancel'), kind: PillKind.line, onPressed: () => nearby.decline(request)),
          ],
          RequestPhase.done => [
            const SizedBox(height: 6),
            Text(t('Saved in {folder}.', {'folder': isolate(request.folder)}), textAlign: TextAlign.center, style: body),
            const SizedBox(height: 18),
            if (request.saved.isNotEmpty) ...[
              if (Services.of(context).device.desktop)
                Pill(
                  t('Show in folder'),
                  kind: PillKind.green,
                  icon: Icons.folder_open,
                  onPressed: () => Services.of(context).device.shareFiles(request.saved),
                )
              else ...[
                // One file opens in an app that shows it (a photo, a video);
                // several are listed with the rest of what arrived.
                if (request.saved.length == 1)
                  Pill(
                    t('Open'),
                    kind: PillKind.green,
                    icon: Icons.open_in_new,
                    onPressed: () => openReceived(context, request.saved.single),
                  )
                else
                  Pill(
                    t('Show files'),
                    kind: PillKind.green,
                    icon: Icons.folder_open,
                    onPressed: () => Navigator.of(
                      context,
                    ).push(MaterialPageRoute<void>(builder: (_) => const ReceivedPage())),
                  ),
                // (A TV has nowhere to share to.)
                if (!Services.of(context).device.tv) ...[
                  const SizedBox(height: 8),
                  Pill(
                    t('Share'),
                    kind: PillKind.line,
                    icon: Icons.ios_share,
                    onPressed: () => Services.of(context).device.shareFiles(request.saved),
                  ),
                ],
              ],
              const SizedBox(height: 8),
            ],
            Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
          ],
          RequestPhase.failed => [
            const SizedBox(height: 12),
            Text(
              switch (request.problem) {
                _ when request.noRoom => t('There isn’t enough free space on this device.'),
                TransferProblem.tampered => t('The connection didn’t verify, so nothing was saved.'),
                null => t('Couldn’t save the files on this device.'),
                _ => t('The connection to {name} dropped before the files finished.', {'name': name}),
              },
              textAlign: TextAlign.center,
              style: type(15, 600, color: p.alert, height: 1.4),
            ),
            const SizedBox(height: 16),
            Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
          ],
        },
      ],
    );
  }
}

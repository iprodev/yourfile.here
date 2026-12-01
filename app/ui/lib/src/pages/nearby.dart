import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../app.dart';
import '../backend.dart';
import '../device.dart';
import '../format.dart';
import '../i18n.dart';
import '../nearby.dart';
import '../theme.dart';
import '../widgets.dart';
import 'offline.dart';

/// Around you: the devices this one can send to, what they've offered it, and
/// the other ways to be in sight (a connection with no server, pairing, a room).
class NearbyPage extends StatelessWidget {
  const NearbyPage({super.key, required this.nearby, this.pending, this.onSent, this.bottomBar});

  final NearbyController nearby;

  /// What another app handed this one to send, waiting for a device to be chosen.
  final Incoming? pending;
  final VoidCallback? onSent;
  final Widget? bottomBar;

  Future<void> _send(BuildContext context, DeviceEntry to) async {
    nearby.clear(to);
    if (pending != null && pending!.items.isNotEmpty) {
      await nearby.sendTo(to, items: pending!.items, text: pending!.text);
      onSent?.call();
      return;
    }
    final items = await Services.of(context).device.pickFiles();
    if (items.isNotEmpty) await nearby.sendTo(to, items: items);
  }

  Future<void> _message(BuildContext context, DeviceEntry to) async {
    nearby.clear(to);
    final shared = pending?.items.isEmpty == true ? pending?.text : null;
    final text = await showSheet<String>(context, _MessageSheet(to: to.name, text: shared ?? ''));
    if (text == null || text.trim().isEmpty) return;
    await nearby.sendTo(to, text: text);
    if (shared != null) onSent?.call();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: nearby,
    builder: (context, _) {
      final p = Palette.of(context);
      final devices = nearby.devices;
      final offline = nearby.status == NearbyStatus.offline;
      return Screen(
        bottomBar: bottomBar,
        children: [
          Row(
            children: [
              Expanded(child: Text(t('Around you'), style: type(30, 800, color: p.ink, spacing: -0.8))),
              if (nearby.status != NearbyStatus.online)
                Text(
                  offline ? t('You’re offline') : t('Connecting…'),
                  style: type(14, 650, color: offline ? p.alert : p.inkFaint),
                ),
            ],
          ),
          const SizedBox(height: 14),
          for (final request in nearby.requests) ...[
            _RequestCard(nearby: nearby, request: request),
            const SizedBox(height: 12),
          ],
          if (pending != null) ...[
            Note(
              pending!.items.isEmpty
                  ? t('Your shared text is ready. Choose a device and tap Message.')
                  : t('Send to devices nearby'),
              icon: Icons.ios_share,
            ),
            const SizedBox(height: 12),
          ],
          if (devices.isEmpty) ...[
            const SizedBox(height: 8),
            const Center(child: Pip(size: 84)),
            const SizedBox(height: 12),
            Center(child: Text(t('Nobody here yet'), style: type(19, 750, color: p.ink))),
            const SizedBox(height: 6),
            Text(
              t('Open yourfile.here on another device on this network and it shows up here. This one appears as {name}.', {
                'name': isolate(nearby.name),
              }),
              textAlign: TextAlign.center,
              style: type(15, 450, color: p.inkSoft, height: 1.45),
            ),
            const SizedBox(height: 14),
          ] else ...[
            for (final device in devices) ...[
              _DeviceTile(
                device: device,
                sent: nearby.outgoing[device.id],
                onSend: () => _send(context, device),
                onMessage: () => _message(context, device),
                onStop: () => nearby.stop(device),
              ),
              const SizedBox(height: 10),
            ],
            const SizedBox(height: 6),
          ],
          _Row(
            icon: Icons.badge_outlined,
            title: t('This device: {name}', {'name': isolate(nearby.name)}),
            onTap: () async {
              final name = await showSheet<String>(context, _NameSheet(name: nearby.name));
              if (name != null) await nearby.rename(name);
            },
          ),
          const SizedBox(height: 22),
          Text(t('Other ways to send'), style: type(20, 750, color: p.ink, spacing: -0.3)),
          const SizedBox(height: 10),
          _Row(
            icon: Icons.qr_code_2,
            title: offline ? t('No internet? Connect offline') : t('Connect offline'),
            body: t('Same Wi-Fi or hotspot, no internet needed'),
            onTap: () => Navigator.of(
              context,
            ).push(MaterialPageRoute<void>(builder: (_) => OfflinePage(nearby: nearby))),
          ),
          const SizedBox(height: 10),
          _Row(
            icon: Icons.link,
            title: t('Pair a device'),
            body: t('Paired devices see each other on any network, not just this one.'),
            onTap: () => showSheet<void>(context, _PairSheet(nearby: nearby)),
          ),
          const SizedBox(height: 10),
          _Row(
            icon: Icons.meeting_room_outlined,
            title: nearby.room.isEmpty ? t('Temporary room') : t('Room {room}', {'room': nearby.room}),
            body: t('Everyone in a room sees each other, wherever they are.'),
            onTap: () => showSheet<void>(context, _RoomSheet(nearby: nearby)),
          ),
        ],
      );
    },
  );
}

/// A row that opens something.
class _Row extends StatelessWidget {
  const _Row({required this.icon, required this.title, this.body, required this.onTap});

  final IconData icon;
  final String title;
  final String? body;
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
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
          child: IconRow(
            icon: icon,
            title: title,
            body: body,
            trailing: Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Icon(Icons.adaptive.arrow_forward, size: 20, color: p.inkFaint),
            ),
          ),
        ),
      ),
    );
  }
}

/// One device: tap it to send files, or its Message button to send a text.
class _DeviceTile extends StatelessWidget {
  const _DeviceTile({required this.device, this.sent, required this.onSend, required this.onMessage, required this.onStop});

  final DeviceEntry device;
  final Outgoing? sent;
  final VoidCallback onSend;
  final VoidCallback onMessage;
  final VoidCallback onStop;

  /// How what's being sent is going, and how far along it is (if it's moving).
  (String, double?) _status() {
    final sent = this.sent;
    if (sent == null) return ('', null);
    if (sent.unsent != null) {
      return (
        sent.unsent == ShareProblem.unreadable
            ? t('Couldn’t read those files.')
            : t('Too many files at once. Zip them first.'),
        null,
      );
    }
    final state = sent.state;
    if (state == null) return (t('Connecting…'), null);
    if (state.reconnecting && !state.phase.finished) return (t('Reconnecting…'), null);
    switch (state.phase) {
      case TransferPhase.connecting || TransferPhase.asking:
        return (t('Connecting…'), null);
      case TransferPhase.waiting:
        return ('${t('Waiting for them to accept, code')} ${ltr(state.code)}', null);
      case TransferPhase.moving:
        final fraction = state.total == 0 ? 0.0 : (state.moved / state.total).clamp(0.0, 1.0);
        return (
          t('Sending {percent}%, {done} of {total}', {
            'percent': (fraction * 100).floor(),
            'done': formatBytes(state.moved),
            'total': formatBytes(state.total),
          }),
          fraction,
        );
      case TransferPhase.done:
        return (sent.isText ? t('Message delivered') : t('Sent'), null);
      case TransferPhase.declined:
        return (t('They declined'), null);
      case TransferPhase.stopped:
        return (t('Stopped before it finished.'), null);
      case TransferPhase.failed:
        if (state.problem == TransferProblem.tooLarge) return (t('Too many files at once. Zip them first.'), null);
        return (state.moved > 0 ? t('Stopped before it finished.') : t('Couldn’t connect. Try again.'), null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final (status, fraction) = _status();
    final active = sent?.active ?? false;
    return Material(
      color: p.surface,
      borderRadius: BorderRadius.circular(24),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: active ? null : onSend,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 10, 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(color: p.rowIconBg, borderRadius: BorderRadius.circular(14)),
                    child: Icon(switch (device.kind) {
                      'mobile' => Icons.smartphone,
                      'tablet' => Icons.tablet_android,
                      _ => Icons.computer,
                    }, color: p.accent),
                  ),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Semantics(
                      button: true,
                      label: t('Send files to {name}', {'name': device.name}),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(device.name, style: type(17, 700, color: p.ink), maxLines: 1, overflow: TextOverflow.ellipsis),
                          const SizedBox(height: 2),
                          Text(
                            [device.type, device.how].where((s) => s.isNotEmpty).join(' · '),
                            style: type(13.5, 500, color: p.inkFaint),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ),
                    ),
                  ),
                  if (active)
                    IconButton(onPressed: onStop, icon: const Icon(Icons.close), tooltip: t('Cancel'), color: p.ink)
                  else
                    IconButton(
                      onPressed: onMessage,
                      icon: const Icon(Icons.chat_bubble_outline),
                      tooltip: t('Send a message to {name}', {'name': device.name}),
                      color: p.ink,
                    ),
                ],
              ),
              if (status.isNotEmpty) ...[
                const SizedBox(height: 10),
                Text(status, style: type(14.5, 600, color: p.ink, height: 1.35)),
                if (fraction != null) ...[
                  const SizedBox(height: 8),
                  Meter(fraction, label: t('Progress to {name}', {'name': device.name})),
                  const SizedBox(height: 4),
                  Text(
                    speedAndTime(sent!.rate, sent!.state!.total - sent!.state!.moved),
                    style: type(13, 500, color: p.inkFaint),
                  ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// What a device offered: the code to compare, what it is, and the answer;
/// then how saving it goes, and where it went.
class _RequestCard extends StatelessWidget {
  const _RequestCard({required this.nearby, required this.request});

  final NearbyController nearby;
  final Request request;

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final r = request.request;
    final name = isolate(r.name.isEmpty ? t('A nearby device') : r.name);
    final files = r.files;
    final body = type(15, 450, color: p.inkSoft, height: 1.4);
    final String title;
    if (request.phase == RequestPhase.done) {
      title = files.length == 1 ? t('Your file is here.') : t('Your {n} files are here.', {'n': files.length});
    } else if (request.isMessage) {
      title = t('Message from {name}', {'name': name});
    } else if (files.length == 1) {
      title = t('{name} wants to send you a file', {'name': name});
    } else {
      title = t('{name} wants to send you {n} files', {'name': name, 'n': files.length});
    }
    final fraction = r.total == 0 ? 0.0 : (request.written / r.total).clamp(0.0, 1.0);
    return Container(
      decoration: BoxDecoration(
        color: p.bg,
        borderRadius: BorderRadius.circular(28),
        border: Border.all(color: p.ink, width: 1.5),
      ),
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(title, style: type(20, 750, color: p.ink, spacing: -0.3, height: 1.2)),
          if (request.phase == RequestPhase.asking) ...[
            const SizedBox(height: 12),
            // The code alone, left to right whatever the language: read aloud
            // on both devices, it has to be the same.
            Semantics(
              label: t('Code {code}', {'code': r.code}),
              excludeSemantics: true,
              child: Text(
                r.code,
                textDirection: TextDirection.ltr,
                textAlign: TextAlign.center,
                style: type(34, 800, color: p.ink, spacing: 2),
              ),
            ),
            const SizedBox(height: 6),
            Text(
              '${t('Does {name}’s screen show the same code?', {'name': name})} ${t('If the codes differ, decline.')}',
              style: body,
            ),
          ],
          if (r.text != null && r.text!.isNotEmpty) ...[
            const SizedBox(height: 12),
            Container(
              decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(18)),
              padding: const EdgeInsets.all(14),
              child: SelectableText(r.text!, style: type(16, 450, color: p.ink, height: 1.4)),
            ),
          ],
          if (files.isNotEmpty && request.phase != RequestPhase.done) ...[
            const SizedBox(height: 12),
            for (final file in files.take(3))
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
            if (files.length > 3) Text(t('and {n} more', {'n': files.length - 3}), style: type(14, 500, color: p.inkFaint)),
            if (files.length > 1)
              Text(t('{size} in total', {'size': formatBytes(r.total)}), style: type(14, 500, color: p.inkFaint)),
          ],
          ...switch (request.phase) {
            RequestPhase.asking => [
              const SizedBox(height: 16),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: request.isMessage
                    ? [
                        Pill(
                          t('Copy text'),
                          kind: PillKind.green,
                          icon: Icons.copy,
                          onPressed: () => Services.of(context).device.copy(r.text ?? ''),
                        ),
                        Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
                      ]
                    : [
                        Pill(t('Accept'), kind: PillKind.green, onPressed: () => nearby.accept(request)),
                        Pill(t('Decline'), kind: PillKind.line, onPressed: () => nearby.decline(request)),
                      ],
              ),
            ],
            RequestPhase.saving => [
              const SizedBox(height: 14),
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
              const SizedBox(height: 12),
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: Pill(t('Cancel'), kind: PillKind.line, onPressed: () => nearby.decline(request)),
              ),
            ],
            RequestPhase.done => [
              const SizedBox(height: 6),
              Text(t('Saved in {folder}.', {'folder': isolate(request.folder)}), style: body),
              const SizedBox(height: 14),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  if (request.saved.isNotEmpty)
                    Pill(
                      t('Share'),
                      kind: PillKind.green,
                      icon: Icons.ios_share,
                      onPressed: () => Services.of(context).device.shareFiles(request.saved),
                    ),
                  Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
                ],
              ),
            ],
            RequestPhase.failed => [
              const SizedBox(height: 10),
              Text(switch (request.problem) {
                TransferProblem.tampered => t('The connection didn’t verify, so nothing was saved.'),
                null => t('Couldn’t save the files on this device.'),
                _ => t('The connection to {name} dropped before the files finished.', {'name': name}),
              }, style: type(15, 600, color: p.alert, height: 1.4)),
              const SizedBox(height: 12),
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: Pill(t('Close'), kind: PillKind.line, onPressed: () => nearby.dismiss(request)),
              ),
            ],
          },
        ],
      ),
    );
  }
}

/// A text for one device.
class _MessageSheet extends StatefulWidget {
  const _MessageSheet({required this.to, this.text = ''});

  final String to;
  final String text;

  @override
  State<_MessageSheet> createState() => _MessageSheetState();
}

class _MessageSheetState extends State<_MessageSheet> {
  late final _text = TextEditingController(text: widget.text);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    return Sheet(
      title: t('Message to {name}', {'name': isolate(widget.to)}),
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
        const SizedBox(height: 16),
        Pill(
          t('Send'),
          kind: PillKind.green,
          onPressed: _text.text.trim().isEmpty ? null : () => Navigator.of(context).pop(_text.text),
        ),
      ],
    );
  }
}

/// This device's name among the others.
class _NameSheet extends StatefulWidget {
  const _NameSheet({required this.name});

  final String name;

  @override
  State<_NameSheet> createState() => _NameSheetState();
}

class _NameSheetState extends State<_NameSheet> {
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

/// Pairing: show a code for another device to enter, or enter the one it shows.
class _PairSheet extends StatefulWidget {
  const _PairSheet({required this.nearby});

  final NearbyController nearby;

  @override
  State<_PairSheet> createState() => _PairSheetState();
}

class _PairSheetState extends State<_PairSheet> {
  final _code = TextEditingController();
  // The code's time runs down on screen.
  late final Timer _clock = Timer.periodic(const Duration(seconds: 1), (_) {
    if (widget.nearby.pairCode != null) setState(() {});
  });

  @override
  void initState() {
    super.initState();
    _clock.isActive;
  }

  @override
  void dispose() {
    _clock.cancel();
    _code.dispose();
    // A code nobody used is let go.
    if (widget.nearby.pairCode != null) widget.nearby.pairCancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.nearby,
    builder: (context, _) {
      final p = Palette.of(context);
      final nearby = widget.nearby;
      final body = type(15, 450, color: p.inkSoft, height: 1.4);
      final until = nearby.pairExpires?.difference(DateTime.now()).inSeconds ?? 0;
      final left = until < 0 ? 0 : until;
      return Sheet(
        title: t('Pair a device'),
        children: [
          Text(t('Paired devices see each other on any network, not just this one.'), style: body),
          const SizedBox(height: 14),
          if (nearby.pairedWith != null)
            Text(t('Paired with {name}.', {'name': isolate(nearby.pairedWith!)}), style: type(17, 700, color: p.ink))
          else if (nearby.pairCode != null) ...[
            Text(
              t('Pairing code {code}', {'code': ltr(nearby.pairCode!)}),
              textAlign: TextAlign.center,
              style: type(28, 800, color: p.ink, spacing: 1.5),
            ),
            const SizedBox(height: 6),
            Text(
              t('Enter this code on your other device. It expires in {time}.', {
                'time': '${num_(left ~/ 60)}:${num_(left % 60 ~/ 10)}${num_(left % 10)}',
              }),
              style: body,
            ),
          ] else
            Pill(t('Show a pairing code'), kind: PillKind.green, onPressed: nearby.pairStart),
          const SizedBox(height: 18),
          Text(t('Or enter the code from your other device'), style: type(15, 650, color: p.ink)),
          const SizedBox(height: 8),
          TextField(
            controller: _code,
            keyboardType: TextInputType.number,
            textDirection: TextDirection.ltr,
            style: type(18, 600, color: p.ink, spacing: 2),
            decoration: fieldDecoration(context, hint: '000000', error: nearby.pairError == null ? null : _pairError()),
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: 12),
          Pill(
            t('Pair'),
            kind: PillKind.solid,
            onPressed: asciiDigits(_code.text).length == 6 ? () => nearby.pairJoin(_code.text) : null,
          ),
          if (nearby.pairings.isNotEmpty) ...[
            const SizedBox(height: 18),
            for (final pairing in nearby.pairings)
              Row(
                children: [
                  Expanded(
                    child: Text(pairing.name.isEmpty ? t('Paired') : pairing.name, style: type(15.5, 600, color: p.ink)),
                  ),
                  TextButton(
                    onPressed: () => nearby.unpair(pairing),
                    child: Text(t('Unpair'), style: type(14.5, 650, color: p.alert)),
                  ),
                ],
              ),
          ],
        ],
      );
    },
  );

  String _pairError() => t('That code can’t be used. Ask for a new one.');
}

/// A room: everyone who enters its code sees each other, wherever they are.
class _RoomSheet extends StatefulWidget {
  const _RoomSheet({required this.nearby});

  final NearbyController nearby;

  @override
  State<_RoomSheet> createState() => _RoomSheetState();
}

class _RoomSheetState extends State<_RoomSheet> {
  final _code = TextEditingController();

  @override
  void dispose() {
    _code.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.nearby,
    builder: (context, _) {
      final p = Palette.of(context);
      final nearby = widget.nearby;
      final body = type(15, 450, color: p.inkSoft, height: 1.4);
      if (nearby.room.isNotEmpty) {
        return Sheet(
          title: t('Room {room}', {'room': nearby.room}),
          children: [
            Text(
              t('Anyone who enters this code sees this device until you leave the room or close the app.'),
              style: body,
            ),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                Pill(
                  t('Copy the code as text'),
                  kind: PillKind.green,
                  icon: Icons.copy,
                  onPressed: () => Services.of(context).device.copy(nearby.room),
                ),
                Pill(t('Leave room'), kind: PillKind.line, onPressed: nearby.roomLeave),
              ],
            ),
          ],
        );
      }
      return Sheet(
        title: t('Temporary room'),
        children: [
          Text(t('Everyone in a room sees each other, wherever they are.'), style: body),
          const SizedBox(height: 14),
          Pill(t('Create a room'), kind: PillKind.green, onPressed: nearby.roomCreate),
          const SizedBox(height: 18),
          Text(t('Or join one with its code'), style: type(15, 650, color: p.ink)),
          const SizedBox(height: 8),
          TextField(
            controller: _code,
            textDirection: TextDirection.ltr,
            style: type(18, 600, color: p.ink, spacing: 2),
            decoration: fieldDecoration(
              context,
              hint: '',
              error: nearby.roomError == null ? null : t('That code can’t be used. Ask for a new one.'),
            ),
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: 12),
          Pill(t('Join'), kind: PillKind.solid, onPressed: _code.text.trim().isEmpty ? null : () => nearby.roomJoin(_code.text)),
        ],
      );
    },
  );
}

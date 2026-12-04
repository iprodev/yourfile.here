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
import 'device.dart';
import 'files.dart';
import 'help.dart';
import 'history.dart';
import 'offline.dart';
import 'radar.dart';

/// Around you: the devices this one can send to, and the other ways to be in
/// sight (a connection with no server, pairing, a room). What a device offers
/// this one comes up in a sheet, over whatever is on screen (request.dart).
class NearbyPage extends StatefulWidget {
  const NearbyPage({super.key, required this.nearby, this.pending, this.onSent, this.bottomBar});

  final NearbyController nearby;

  /// What another app handed this one to send, waiting for a device to be chosen.
  final Incoming? pending;
  final VoidCallback? onSent;
  final Widget? bottomBar;

  @override
  State<NearbyPage> createState() => _NearbyPageState();
}

class _NearbyPageState extends State<NearbyPage> {
  final _scroll = ScrollController();

  /// The devices this page has shown, and how many are in sight now.
  final _seen = <String>{};
  var _count = 0;

  ModalRoute<Object?>? _route;
  var _still = false;

  NearbyController get nearby => widget.nearby;
  Incoming? get pending => widget.pending;
  VoidCallback? get onSent => widget.onSent;

  @override
  void initState() {
    super.initState();
    _seen.addAll([for (final device in nearby.devices) device.id]);
    _count = nearby.devices.length;
    nearby.addListener(_onDevices);
  }

  @override
  void didUpdateWidget(NearbyPage old) {
    super.didUpdateWidget(old);
    if (old.nearby != widget.nearby) {
      old.nearby.removeListener(_onDevices);
      widget.nearby.addListener(_onDevices);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _route = ModalRoute.of(context);
    _still = MediaQuery.disableAnimationsOf(context);
  }

  @override
  void dispose() {
    nearby.removeListener(_onDevices);
    _scroll.dispose();
    super.dispose();
  }

  /// The ways to bring a device into sight (Connect offline, pairing, a room,
  /// an address) are under the radar, so the page is scrolled down to reach
  /// them: a device that comes into sight is shown, not left above the screen.
  /// One that came while something was open over the page (Connect offline,
  /// a sheet) is there when it's closed; the first one in sight brings the page
  /// back up to it. Not while someone is scrolling it, and not for each device
  /// that joins a list that already had some.
  void _onDevices() {
    final devices = nearby.devices;
    final before = _count;
    _count = devices.length;
    var arrived = false;
    for (final device in devices) {
      if (_seen.add(device.id)) arrived = true;
    }
    if (!arrived || !_scroll.hasClients) return;
    final position = _scroll.position;
    if (!position.hasContentDimensions || position.isScrollingNotifier.value) return;
    if (position.pixels <= position.minScrollExtent) return;
    final covered = !(_route?.isCurrent ?? true);
    if (covered || (before == 0 && _still)) {
      position.jumpTo(position.minScrollExtent);
    } else if (before == 0) {
      position.animateTo(position.minScrollExtent, duration: const Duration(milliseconds: 450), curve: Curves.easeOutCubic);
    }
  }

  Future<void> _send(BuildContext context, DeviceEntry to) async {
    nearby.clear(to);
    if (pending != null && pending!.items.isNotEmpty) {
      await nearby.sendTo(to, items: pending!.items, text: pending!.text);
      onSent?.call();
      return;
    }
    final device = Services.of(context).device;
    // A TV has no file picker: what it received is what it can send.
    final items = device.tv ? await pickReceived(context) : await device.pickFiles();
    if (items.isNotEmpty) await nearby.sendTo(to, items: items);
  }

  /// A folder for a device, with everything in it.
  Future<void> _sendFolder(BuildContext context, DeviceEntry to) async {
    nearby.clear(to);
    final messenger = ScaffoldMessenger.of(context);
    final picked = await Services.of(context).device.pickFolder();
    if (picked.tooMany) {
      messenger
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(t('Too many files at once. Zip them first.'))));
    } else if (picked.items.isNotEmpty) {
      await nearby.sendTo(to, items: picked.items);
    }
  }

  /// "Don't see a device?", and what its buttons lead to here.
  Future<void> _help(BuildContext context) async {
    final action = await Navigator.of(context).push<HelpAction>(
      MaterialPageRoute<HelpAction>(builder: (_) => const NearbyHelpPage()),
    );
    if (action == null || !context.mounted) return;
    switch (action) {
      case HelpAction.address:
        await showSheet<void>(context, AddressSheet(nearby: nearby));
      case HelpAction.pair:
        await showSheet<void>(context, _PairSheet(nearby: nearby));
      case HelpAction.room:
        await showSheet<void>(context, _RoomSheet(nearby: nearby));
      case HelpAction.offline:
        await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => OfflinePage(nearby: nearby)));
    }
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
        controller: _scroll,
        bottomBar: widget.bottomBar,
        actions: const [HistoryButton()],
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
          if (pending != null) ...[
            Note(
              pending!.items.isEmpty
                  ? t('Your shared text is ready. Choose a device and tap Message.')
                  : t('Send to devices nearby'),
              icon: Icons.ios_share,
            ),
            const SizedBox(height: 12),
          ],
          Radar(devices: devices, outgoing: nearby.outgoing, onTap: (device) => _send(context, device)),
          const SizedBox(height: 16),
          if (devices.isEmpty) ...[
            const SizedBox(height: 4),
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
                // What another app shared is what goes: no folder beside it.
                // (A TV can't pick a folder.)
                onFolder: pending == null && !Services.of(context).device.tv ? () => _sendFolder(context, device) : null,
                onMessage: () => _message(context, device),
                onStop: () => nearby.stop(device),
              ),
              const SizedBox(height: 10),
            ],
            const SizedBox(height: 6),
          ],
          Center(
            child: TextButton.icon(
              onPressed: () => _help(context),
              icon: Icon(Icons.help_outline, size: 19, color: p.accent),
              label: Text(t('Don’t see a device?'), style: type(15, 650, color: p.accent)),
            ),
          ),
          const SizedBox(height: 10),
          _Row(
            icon: Icons.badge_outlined,
            title: t('This device: {name}', {'name': isolate(nearby.name)}),
            onTap: () async {
              final name = await showSheet<String>(context, NameSheet(name: nearby.name));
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
          const SizedBox(height: 10),
          _Row(
            icon: Icons.lan_outlined,
            title: t('Add a device by address'),
            body: t('For a device on this network that doesn’t show up by itself'),
            onTap: () => showSheet<void>(context, AddressSheet(nearby: nearby)),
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
  const _DeviceTile({
    required this.device,
    this.sent,
    required this.onSend,
    this.onFolder,
    required this.onMessage,
    required this.onStop,
  });

  final DeviceEntry device;
  final Outgoing? sent;
  final VoidCallback onSend;
  final VoidCallback? onFolder;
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
                            style: type(13.5, 500, color: p.inkFaint, height: 1.25),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ),
                    ),
                  ),
                  if (active)
                    IconButton(onPressed: onStop, icon: const Icon(Icons.close), tooltip: t('Cancel'), color: p.ink)
                  else ...[
                    if (onFolder != null)
                      IconButton(
                        onPressed: onFolder,
                        icon: const Icon(Icons.folder_outlined),
                        tooltip: t('Send a folder to {name}', {'name': device.name}),
                        color: p.ink,
                      ),
                    IconButton(
                      onPressed: onMessage,
                      icon: const Icon(Icons.chat_bubble_outline),
                      tooltip: t('Send a message to {name}', {'name': device.name}),
                      color: p.ink,
                    ),
                  ],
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


/// Pairing: show a code for another device to enter, or enter the one it
/// shows; then both show a second code, to compare and confirm on both.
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
    // What was said the last time it was open (paired, cancelled) is over.
    widget.nearby.pairFresh();
  }

  @override
  void dispose() {
    _clock.cancel();
    _code.dispose();
    // A code nobody used is let go, and pairing that wasn't confirmed is over.
    if (widget.nearby.pairCode != null || widget.nearby.pairCheck != null) widget.nearby.pairCancel();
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
      final check = nearby.pairCheck;
      return Sheet(
        title: t('Pair a device'),
        children: [
          Text(t('Paired devices see each other on any network, not just this one.'), style: body),
          const SizedBox(height: 14),
          // Paired: said, and the way to pair another device is still there.
          if (nearby.pairedWith != null && check == null && nearby.pairCode == null) ...[
            Text(t('Paired with {name}.', {'name': isolate(nearby.pairedWith!)}), style: type(17, 700, color: p.ink)),
            const SizedBox(height: 12),
          ],
          if (nearby.pairEnded != null) ...[
            Text(
              nearby.pairEnded == 'cancelled'
                  ? t('Pairing was cancelled on the other device.')
                  : t('Pairing didn’t finish. Try again.'),
              style: type(15, 600, color: p.alert, height: 1.4),
            ),
            const SizedBox(height: 12),
          ],
          if (check != null) ...[
            if (check.code == null)
              Text(t('Connecting…'), style: body)
            else ...[
              // The code alone, left to right whatever the language: it has to
              // be the same on both devices.
              Text(
                check.confirmed
                    ? t('Tap Pair on {name} too.', {'name': isolate(check.name)})
                    : t('Does {name}’s screen show the same code?', {'name': isolate(check.name)}),
                textAlign: TextAlign.center,
                style: type(15, 650, color: p.ink, height: 1.4),
              ),
              const SizedBox(height: 4),
              Semantics(
                label: t('Code {code}', {'code': check.code!}),
                excludeSemantics: true,
                child: Text(
                  check.code!,
                  textDirection: TextDirection.ltr,
                  textAlign: TextAlign.center,
                  style: type(36, 800, color: p.ink, spacing: 2),
                ),
              ),
              const SizedBox(height: 4),
              Text(t('If the codes differ, cancel.'), textAlign: TextAlign.center, style: body),
              const SizedBox(height: 14),
              if (!check.confirmed) ...[
                Pill(t('Pair'), kind: PillKind.solid, onPressed: nearby.pairConfirm),
                const SizedBox(height: 8),
              ],
            ],
            Pill(t('Cancel'), kind: PillKind.line, onPressed: nearby.pairCancel),
          ] else if (nearby.pairCode != null) ...[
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
          if (check == null) ...[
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
          ],
          if (nearby.pairings.isNotEmpty) ...[
            const SizedBox(height: 18),
            for (final pairing in nearby.pairings)
              Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(pairing.name.isEmpty ? t('Paired') : pairing.name, style: type(15.5, 600, color: p.ink)),
                        // Paired before pairing was end to end: the server made up its key.
                        if (pairing.secret == null)
                          Text(t('Pair again to receive from it without asking.'), style: type(13, 450, color: p.inkSoft)),
                      ],
                    ),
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

/// Another device by its address, for a network where the two don't see
/// each other by themselves (a Wi-Fi that keeps devices apart, say). The
/// addresses found before are there to tap again, or forget.
class AddressSheet extends StatefulWidget {
  const AddressSheet({super.key, required this.nearby});

  final NearbyController nearby;

  @override
  State<AddressSheet> createState() => _AddressSheetState();
}

class _AddressSheetState extends State<AddressSheet> {
  final _address = TextEditingController();
  bool _looking = false;
  AddressProblem? _problem;

  @override
  void dispose() {
    _address.dispose();
    super.dispose();
  }

  Future<void> _find([String? again]) async {
    if (again != null) _address.text = again;
    final typed = _address.text;
    if (typed.trim().isEmpty || _looking) return;
    setState(() {
      _looking = true;
      _problem = null;
    });
    try {
      final name = await widget.nearby.findAt(typed);
      if (!mounted) return;
      final messenger = ScaffoldMessenger.of(context);
      Navigator.of(context).pop();
      messenger
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(t('Found {name}.', {'name': isolate(name.isEmpty ? t('A nearby device') : name)}))));
    } on AddressProblem catch (problem) {
      if (mounted) {
        setState(() {
          _looking = false;
          _problem = problem;
        });
      }
    }
  }

  String _why(AddressProblem problem) => switch (problem) {
    AddressProblem.notAnAddress => t('That isn’t an address. One looks like 192.168.1.20.'),
    AddressProblem.notLocal => t('That address isn’t on this network. Both devices need to be on the same Wi-Fi.'),
    AddressProblem.noAnswer => t('Nothing answered there. Is the yourfile.here app open on that device, on the same Wi-Fi?'),
    AddressProblem.unavailable => t('Finding devices by address doesn’t work on this device right now.'),
  };

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.nearby,
    builder: (context, _) {
      final p = Palette.of(context);
      final nearby = widget.nearby;
      final body = type(15, 450, color: p.inkSoft, height: 1.4);
      final mine = nearby.myAddresses();
      return Sheet(
        title: t('Add a device by address'),
        children: [
          Text(
            t('The other device needs the yourfile.here app, not the website. Its address is on its This device page.'),
            style: body,
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _address,
            autofocus: true,
            keyboardType: TextInputType.url,
            textDirection: TextDirection.ltr,
            autocorrect: false,
            enableSuggestions: false,
            style: type(18, 600, color: p.ink),
            decoration: fieldDecoration(context, hint: '192.168.1.20', error: _problem == null ? null : _why(_problem!)),
            onChanged: (_) => setState(() => _problem = null),
            onSubmitted: (_) => _find(),
          ),
          const SizedBox(height: 12),
          Pill(
            _looking ? t('Looking…') : t('Find'),
            kind: PillKind.solid,
            onPressed: _looking || _address.text.trim().isEmpty ? null : _find,
          ),
          if (nearby.addresses.isNotEmpty) ...[
            const SizedBox(height: 18),
            Text(t('Found before'), style: type(15, 650, color: p.ink)),
            const SizedBox(height: 4),
            for (final address in nearby.addresses)
              Row(
                children: [
                  Expanded(
                    child: Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: TextButton(
                        onPressed: _looking ? null : () => _find(address),
                        child: Text(address, textDirection: TextDirection.ltr, style: type(15.5, 650, color: p.accent)),
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: t('Forget'),
                    onPressed: () => nearby.forgetAddress(address),
                    icon: Icon(Icons.close, size: 20, color: p.inkFaint),
                  ),
                ],
              ),
          ],
          if (mine.isNotEmpty) ...[
            const SizedBox(height: 14),
            Text(t('This device’s address: {address}', {'address': ltr(mine.first)}), style: body),
          ],
        ],
      );
    },
  );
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

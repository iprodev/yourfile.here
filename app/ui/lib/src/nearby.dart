/// Nearby mode as the interface sees it: who's in sight (on this network,
/// paired, in a room, or connected with no server), what's being sent to
/// each, and what's been offered to this device. One of these lives as long
/// as the app is open; the pages show it and call it.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'backend.dart';
import 'device.dart';
import 'format.dart';
import 'history.dart';
import 'i18n.dart';
import 'names.dart';

/// Another device this one can send to.
class DeviceEntry {
  DeviceEntry({
    required this.id,
    required this.name,
    required this.kind,
    required this.platform,
    this.via = const [],
    this.room = '',
    this.offline,
  });

  final String id;
  final String name;

  /// `desktop`, `mobile` or `tablet`.
  final String kind;
  final String platform;

  /// How the server sees it: `network`, `paired`, `room`.
  final List<String> via;
  final String room;

  /// The connection to it, when it was made with no server.
  final OfflineSession? offline;

  /// What it is, as the web app says it.
  String get type => switch (platform) {
    'iphone' => 'iPhone',
    'ipad' => 'iPad',
    'android' => kind == 'tablet' ? t('Android tablet') : (kind == 'mobile' ? t('Android phone') : 'Android'),
    'mac' => 'Mac',
    'windows' => t('Windows PC'),
    'linux' => t('Linux computer'),
    'chromeos' => 'Chromebook',
    _ => kind == 'mobile' ? t('Phone') : (kind == 'tablet' ? t('Tablet') : t('Computer')),
  };

  /// How it's in sight.
  String get how {
    if (offline != null) return t('Connected offline');
    if (via.contains('network')) return t('On this network');
    if (via.contains('paired')) return t('Paired');
    if (via.contains('room')) return t('Room {room}', {'room': room});
    return '';
  }
}

/// What's being sent to a device, as it stands.
class Outgoing {
  Outgoing(this.sid, {required this.isText, this.to = '', this.names = const []});

  /// The transfer's id; empty when it never started.
  final String sid;
  final bool isText;

  /// The device's name and the files' names, for the history once it's delivered.
  final String to;
  final List<String> names;
  TransferState? state;

  /// Why it never started.
  ShareProblem? unsent;
  double? rate;

  bool get active => unsent == null && !(state?.phase.finished ?? false);
}

enum RequestPhase { asking, saving, done, failed }

/// What a device offered this one.
class Request {
  Request(this.request, {this.offline, this.auto = false});

  final TransferRequest request;
  final OfflineSession? offline;

  /// From a paired device, taken without asking.
  final bool auto;
  RequestPhase phase = RequestPhase.asking;
  int written = 0;
  int arrived = 0;
  double? rate;
  bool reconnecting = false;
  TransferProblem? problem;

  /// Not taken: there wasn't room for it on this device.
  bool noRoom = false;

  /// Where it's being saved, as it's said ("Download/yourfile.here"), and what was.
  String folder = '';
  List<String> saved = const [];

  /// It's in the history.
  bool noted = false;

  String get sid => request.sid;
  bool get isMessage => request.files.isEmpty;
}

/// A connection made (or being made) with no server.
class OfflineLink extends ChangeNotifier {
  OfflineLink(this.session);

  final OfflineSession session;
  bool open = false;

  /// The other device's name, once it has said.
  String? peer;
  bool closed = false;
}

extension Finished on TransferPhase {
  bool get finished =>
      this == TransferPhase.done ||
      this == TransferPhase.declined ||
      this == TransferPhase.stopped ||
      this == TransferPhase.failed;
}

/// Pairing with another device: both screens show a code made from what
/// the two sent each other, and the person confirms on both that they match.
class PairCheck {
  const PairCheck(this.name, this.code, {this.confirmed = false});

  /// The other device, as it names itself.
  final String name;

  /// The code to compare, once the two have it.
  final String? code;

  /// Confirmed on this device: waiting for the other.
  final bool confirmed;
}

class NearbyController extends ChangeNotifier {
  NearbyController({required this.backend, required this.device, required this.kind, this.history});

  final Backend backend;
  final Device device;

  /// Where what's delivered and what arrives in full is noted.
  final History? history;

  /// `mobile` or `tablet`.
  final String kind;

  NearbyStatus status = NearbyStatus.connecting;
  String name = '';
  String room = '';
  String? roomError;
  String? pairCode;
  DateTime? pairExpires;
  String? pairError;

  /// Comparing codes with the device that typed this one's code (or whose
  /// code was typed here), until the two confirm or one cancels.
  PairCheck? pairCheck;

  /// Pairing ended without the two being paired: `cancelled` on the other
  /// device, or `failed` (it didn't finish).
  String? pairEnded;

  /// The name of the device just paired with.
  String? pairedWith;
  List<Pairing> pairings = const [];

  /// Whether what paired devices send is saved without asking.
  bool acceptPaired = true;

  /// The addresses other devices were found at (typed in), newest first:
  /// asked again while nearby mode is on, so those devices stay in sight.
  List<String> addresses = const [];
  bool _askedAt = false;

  /// By device id.
  final Map<String, Outgoing> outgoing = {};
  final List<Request> requests = [];

  NearbySession? _session;
  StreamSubscription<NearbyUpdate>? _updates;
  List<DeviceEntry> _listed = const [];
  final List<DeviceEntry> _offline = [];
  final Map<String, String> _deviceOf = {};
  final Map<String, Speedometer> _speeds = {};
  int _links = 0;
  bool _busy = false;
  bool _started = false;

  List<DeviceEntry> get devices => [..._offline, ..._listed];

  /// Requests that wait for an answer or are being saved: what a badge counts.
  int get waiting => requests.where((r) => r.phase == RequestPhase.asking || r.phase == RequestPhase.saving).length;

  /// Joins nearby mode as this device: under the name it has, or a new one.
  Future<void> start() async {
    if (_started) return;
    _started = true;
    var saved = cleanName(await device.name() ?? '');
    if (saved.isEmpty) {
      saved = randomName();
      await device.setName(saved);
    }
    name = saved;
    pairings = await device.pairings();
    acceptPaired = await device.acceptsPaired();
    addresses = await device.addresses();
    final session = backend.nearby(name: name, device: kind, pairs: [for (final p in pairings) p.kept]);
    _session = session;
    _updates = session.run().listen(_on);
    notifyListeners();
  }

  @override
  void dispose() {
    _updates?.cancel();
    _session?.close();
    for (final entry in _offline) {
      entry.offline?.close();
    }
    if (_busy) device.busy(false);
    super.dispose();
  }

  void _on(NearbyUpdate update) {
    switch (update.event) {
      case NearbyEvent.status:
        status = update.status ?? status;
        if (status != NearbyStatus.online) room = '';
        // The first thing it tells: it's running, and can be given the addresses to ask at.
        if (!_askedAt) {
          _askedAt = true;
          if (addresses.isNotEmpty) _session?.askAt(addresses);
        }
      case NearbyEvent.me:
        break;
      case NearbyEvent.devices:
        _listed = [
          for (final d in update.devices)
            DeviceEntry(id: d.id, name: d.name, kind: d.device, platform: d.platform, via: d.via, room: d.room),
        ];
      case NearbyEvent.pairCode:
        pairCode = update.text;
        pairExpires = DateTime.now().add(Duration(seconds: update.seconds));
        pairError = null;
        pairEnded = null;
        pairedWith = null;
      case NearbyEvent.pairCheck:
        final code = update.text ?? '';
        pairCode = null;
        pairError = null;
        pairEnded = null;
        pairedWith = null;
        pairCheck = PairCheck(update.name ?? '', code.isEmpty ? null : code);
      case NearbyEvent.paired:
        final key = update.text ?? '';
        final with_ = update.name ?? '';
        final secret = update.secret;
        pairings = [
          // One paired the old way with a device of that name: this takes its place.
          ...pairings.where((p) => p.key != key && (secret == null || p.secret != null || p.name != with_)),
          Pairing(key, with_, secret),
        ];
        device.setPairings(pairings);
        _session?.setPairs([for (final p in pairings) p.kept]);
        pairCode = null;
        pairCheck = null;
        pairError = null;
        pairEnded = null;
        pairedWith = with_;
      case NearbyEvent.pairError:
        pairError = update.text ?? '';
      case NearbyEvent.pairEnded:
        pairCheck = null;
        pairEnded = update.text ?? 'failed';
      case NearbyEvent.room:
        room = update.text ?? '';
        roomError = null;
      case NearbyEvent.roomError:
        roomError = update.text ?? '';
      case NearbyEvent.request:
        final offered = update.request;
        if (offered != null) {
          // A message is shown either way: it's only there to be read.
          final request = Request(offered, auto: offered.paired && acceptPaired && offered.files.isNotEmpty);
          requests.add(request);
          if (request.auto) unawaited(accept(request));
          // Taken without asking, it sounds once it's here.
          if (!request.auto) unawaited(device.chime(Chime.offer));
          // On a computer running in the background, the window shows.
          unawaited(device.attention());
        }
      case NearbyEvent.transfer:
        if (update.transfer != null) _onTransfer(update.transfer!);
      case NearbyEvent.saved:
        _onSaved(update.text ?? '', update.saved);
      case NearbyEvent.ended:
        status = NearbyStatus.offline;
    }
    _changed();
  }

  void _onTransfer(TransferState state) {
    if (state.outgoing) {
      final sent = outgoing[_deviceOf[state.sid]];
      if (sent == null || sent.sid != state.sid) return;
      if (state.phase == TransferPhase.done && sent.state?.phase != TransferPhase.done) {
        unawaited(device.chime(Chime.done));
        history?.add(
          sent: true,
          peer: sent.to,
          names: sent.names,
          bytes: state.total,
          text: sent.isText,
        );
      }
      sent.state = state;
      if (state.phase == TransferPhase.moving) {
        sent.rate = (_speeds[state.sid] ??= Speedometer()).add(state.arrived);
      } else if (state.phase.finished) {
        _speeds.remove(state.sid);
        if (!_sending) device.forgetPicked();
      }
      return;
    }
    final request = requests.where((r) => r.sid == state.sid).firstOrNull;
    if (request == null) return;
    request.reconnecting = state.reconnecting;
    switch (state.phase) {
      case TransferPhase.moving:
        request.written = state.moved;
        request.arrived = state.arrived;
        request.rate = (_speeds[state.sid] ??= Speedometer()).add(state.arrived);
      case TransferPhase.done:
        request.written = state.total;
        // A message has nothing to save: it stays as it is, to be read.
        if (!request.isMessage && request.phase != RequestPhase.done) {
          request.phase = RequestPhase.done;
          unawaited(device.chime(Chime.done));
        }
        // Files are noted once it's known where they went (_onSaved, which follows).
        if (request.isMessage && !request.noted) {
          request.noted = true;
          history?.add(sent: false, peer: request.request.name, text: true);
        }
      case TransferPhase.failed:
        request.problem = state.problem ?? TransferProblem.failed;
        request.phase = RequestPhase.failed;
      case TransferPhase.declined || TransferPhase.stopped:
        requests.remove(request);
      default:
        break;
    }
    if (state.phase.finished) _speeds.remove(state.sid);
  }

  void _onSaved(String sid, List<String> saved) {
    for (final request in requests) {
      if (request.sid != sid) continue;
      request.saved = saved;
      if (request.noted) continue;
      request.noted = true;
      history?.add(
        sent: false,
        peer: request.request.name,
        names: [for (final file in request.request.files) file.name],
        bytes: request.request.total,
        saved: saved,
      );
    }
  }

  bool get _sending => outgoing.values.any((o) => o.active);

  /// Tells the pages, and the device whether anything is under way.
  void _changed() {
    final busy = _sending || requests.any((r) => r.phase == RequestPhase.saving);
    if (busy != _busy) {
      _busy = busy;
      device.busy(busy, title: 'yourfile.here', text: t('A transfer is under way.'));
    }
    notifyListeners();
  }

  // ---- Sending

  /// Offers files, or a message, to a device.
  Future<void> sendTo(DeviceEntry to, {List<SendItem> items = const [], String? text}) async {
    if (items.isEmpty && (text == null || text.isEmpty)) return;
    final before = outgoing[to.id];
    if (before != null && before.active) return;
    try {
      final sid = to.offline != null
          ? await to.offline!.send(items: items, text: text)
          : await _session!.send(to.id, items: items, text: text);
      outgoing[to.id] = Outgoing(
        sid,
        isText: items.isEmpty,
        to: to.name,
        names: [for (final item in items) item.name.isEmpty ? baseNameOf(item.path) : item.name],
      );
      _deviceOf[sid] = to.id;
    } on ShareProblem catch (problem) {
      outgoing[to.id] = Outgoing('', isText: items.isEmpty)..unsent = problem;
    }
    _changed();
  }

  /// Stops what's being sent to a device.
  void stop(DeviceEntry to) {
    final sent = outgoing[to.id];
    if (sent == null || !sent.active) return;
    (to.offline != null) ? to.offline!.cancel(sent.sid) : _session?.cancel(sent.sid);
  }

  /// Forgets how the last transfer to a device went.
  void clear(DeviceEntry to) {
    if (outgoing[to.id]?.active == false) {
      outgoing.remove(to.id);
      notifyListeners();
    }
  }

  // ---- Receiving

  /// Takes what a request offers into this device's folder.
  Future<void> accept(Request request) async {
    if (request.phase != RequestPhase.asking) return;
    final folder = await device.saveFolder();
    if (request.phase != RequestPhase.asking) return;
    if (!backend.hasRoom(folder.path, request.request.total)) {
      // Turned down, so the sender isn't left waiting; this device says why.
      (request.offline != null) ? request.offline!.decline(request.sid) : _session?.decline(request.sid);
      request.noRoom = true;
      request.phase = RequestPhase.failed;
      _changed();
      return;
    }
    final ok = request.offline != null
        ? request.offline!.accept(request.sid, folder.path)
        : (_session?.accept(request.sid, folder.path) ?? false);
    request.folder = folder.shown;
    if (ok) {
      request.phase = RequestPhase.saving;
    } else {
      request.phase = RequestPhase.failed;
    }
    _changed();
  }

  void decline(Request request) {
    if (request.phase == RequestPhase.asking && !request.isMessage) {
      (request.offline != null) ? request.offline!.decline(request.sid) : _session?.decline(request.sid);
    } else if (request.phase == RequestPhase.saving) {
      (request.offline != null) ? request.offline!.cancel(request.sid) : _session?.cancel(request.sid);
    }
    requests.remove(request);
    _changed();
  }

  /// Puts away a request that's over (or a message that's been read).
  void dismiss(Request request) {
    requests.remove(request);
    notifyListeners();
  }

  // ---- This device's name, pairing and rooms

  Future<void> rename(String to) async {
    final next = cleanName(to);
    if (next.isEmpty || next == name) return;
    name = next;
    await device.setName(next);
    _session?.rename(next);
    notifyListeners();
  }

  void pairStart() {
    pairError = null;
    pairEnded = null;
    pairedWith = null;
    pairCheck = null;
    _session?.pairStart();
  }

  /// Stops pairing: the code this device shows, or comparing codes (the other device is told).
  void pairCancel() {
    pairCode = null;
    pairCheck = null;
    _session?.pairCancel();
    notifyListeners();
  }

  void pairJoin(String code) {
    pairError = null;
    pairEnded = null;
    pairedWith = null;
    pairCheck = null;
    _session?.pairJoin(asciiDigits(code));
  }

  /// Pairing is opened anew: what was said last time (paired, cancelled,
  /// a wrong code) is over. Changes nothing anyone is listening for yet.
  void pairFresh() {
    pairedWith = null;
    pairError = null;
    pairEnded = null;
  }

  /// The code on the other device is the same as on this one.
  void pairConfirm() {
    final check = pairCheck;
    if (check == null || check.code == null || check.confirmed) return;
    pairCheck = PairCheck(check.name, check.code, confirmed: true);
    _session?.pairConfirm();
    notifyListeners();
  }

  Future<void> unpair(Pairing pairing) async {
    pairings = [...pairings.where((p) => p.key != pairing.key)];
    await device.setPairings(pairings);
    _session?.setPairs([for (final p in pairings) p.kept]);
    notifyListeners();
  }

  void roomCreate() {
    roomError = null;
    _session?.roomCreate();
  }

  void roomJoin(String code) {
    roomError = null;
    _session?.roomJoin(code.trim());
  }

  void roomLeave() => _session?.roomLeave();

  // ---- Settings, and devices by address

  Future<void> setAcceptPaired(bool on) async {
    acceptPaired = on;
    notifyListeners();
    await device.setAcceptsPaired(on);
  }

  /// This device's addresses, as someone would type them on another device to find this one.
  List<String> myAddresses() => _session?.addresses() ?? const [];

  /// Looks for another device's app at an address someone typed: its name,
  /// and it's in sight with the others from then on. Throws an [AddressProblem].
  Future<String> findAt(String typed) async {
    final session = _session;
    if (session == null) throw AddressProblem.unavailable;
    final name = await session.findAt(typed);
    final address = plainAddress(typed);
    addresses = [address, ...addresses.where((a) => a != address)].take(8).toList();
    notifyListeners();
    await device.setAddresses(addresses);
    return name;
  }

  /// Stops asking at an address found before.
  Future<void> forgetAddress(String address) async {
    addresses = [...addresses.where((a) => a != address)];
    _session?.askAt(addresses);
    notifyListeners();
    await device.setAddresses(addresses);
  }

  // ---- Connect offline

  /// Starts a connection with no server: its code is the invitation to show.
  Future<OfflineLink> offlineInvite() async => _adopt(await backend.offlineInvite(name: name, device: kind));

  /// Joins the device that showed `invitation`: its code is the answer to show.
  Future<OfflineLink> offlineJoin(String invitation) async =>
      _adopt(await backend.offlineJoin(invitation, name: name, device: kind));

  OfflineLink _adopt(OfflineSession session) {
    final link = OfflineLink(session);
    DeviceEntry? entry;
    session.run().listen((update) {
      switch (update.event) {
        case OfflineEvent.open:
          link.open = true;
        case OfflineEvent.hello:
          link.peer = update.name ?? '';
          if (entry != null) _offline.remove(entry);
          entry = DeviceEntry(
            id: entry?.id ?? 'offline-${++_links}',
            name: link.peer!.isEmpty ? t('A nearby device') : link.peer!,
            kind: update.device ?? 'desktop',
            platform: update.platform ?? '',
            offline: session,
          );
          _offline.add(entry!);
        case OfflineEvent.request:
          if (update.request != null) {
            requests.add(Request(update.request!, offline: session));
            unawaited(device.attention());
          }
        case OfflineEvent.transfer:
          if (update.transfer != null) _onTransfer(update.transfer!);
        case OfflineEvent.saved:
          _onSaved(update.text ?? '', update.saved);
        case OfflineEvent.closed:
          link.closed = true;
          if (entry != null) {
            _offline.remove(entry);
            outgoing.remove(entry!.id);
          }
      }
      link.notifyListeners();
      _changed();
    });
    return link;
  }

  /// Gives up a connection that wasn't finished, or leaves one that was.
  void offlineClose(OfflineLink link) => link.session.close();
}

/// An address as typed, the way it's kept: ASCII digits (whichever digits it
/// was typed in), dots for the decimal separators phones put in, no spaces.
String plainAddress(String text) {
  final out = StringBuffer();
  for (final rune in text.runes) {
    if (rune >= 0x06F0 && rune <= 0x06F9) {
      out.writeCharCode(rune - 0x06F0 + 0x30);
    } else if (rune >= 0x0660 && rune <= 0x0669) {
      out.writeCharCode(rune - 0x0660 + 0x30);
    } else if (rune == 0x066B || rune == 0x06D4) {
      out.write('.');
    } else if (String.fromCharCode(rune).trim().isNotEmpty) {
      out.writeCharCode(rune);
    }
  }
  return out.toString();
}

/// Digits as ASCII, whichever digits they were typed in (Persian, Arabic), and nothing else.
String asciiDigits(String text) {
  final out = StringBuffer();
  for (final rune in text.runes) {
    if (rune >= 0x30 && rune <= 0x39) {
      out.writeCharCode(rune);
    } else if (rune >= 0x06F0 && rune <= 0x06F9) {
      out.writeCharCode(rune - 0x06F0 + 0x30);
    } else if (rune >= 0x0660 && rune <= 0x0669) {
      out.writeCharCode(rune - 0x0660 + 0x30);
    }
  }
  return out.toString();
}

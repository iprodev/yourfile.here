/// What the interface asks of the core: sharing with a link and receiving
/// one, the devices nearby, and a connection made offline. The real one is the
/// Rust core through the bridge (lib/src/rust, generated); tests have their
/// own.
library;

import 'dart:io' show Platform;
import 'dart:typed_data';

import 'rust/api/nearby.dart' as near;
import 'rust/api/relay.dart' as relay;
import 'rust/api/scan.dart' as scan;
import 'rust/api/transfer.dart' as core;

export 'rust/api/nearby.dart'
    show
        AddressProblem,
        KeptPairing,
        NearbyDevice,
        NearbyEvent,
        NearbyStatus,
        NearbyUpdate,
        OfflineCodeKind,
        OfflineEvent,
        OfflineProblem,
        OfflineUpdate,
        TransferPhase,
        TransferProblem,
        TransferRequest,
        TransferState;
export 'rust/api/relay.dart' show RelayCheck, RelayMode, RelaySetting;
export 'rust/api/transfer.dart'
    show
        LinkProblem,
        OfferedFile,
        ReceiveEvent,
        ReceiveFailure,
        ReceiveUpdate,
        Recipient,
        RecipientPhase,
        SendItem,
        ShareEvent,
        ShareFailure,
        ShareProblem,
        ShareUpdate,
        WaitingOn;

/// Something picked to send that has a path on this device.
core.SendItem itemAt(String path) => core.SendItem(path: path, fd: -1, name: '');

/// A link being served.
abstract class ShareSession {
  List<core.OfferedFile> get files;
  int get totalSize;

  /// Makes the link; what happens to it and to everyone who opens it, until it ends.
  Stream<core.ShareUpdate> run();
  void stop();
}

/// A link being received.
abstract class ReceiveSession {
  Stream<core.ReceiveUpdate> run();
  void accept(String folder);
  void decline();
  void cancel();
}

/// Nearby mode: this device among the others the site lists.
abstract class NearbySession {
  /// Joins; what happens until [close].
  Stream<near.NearbyUpdate> run();

  /// Offers files (and a message) to a device; the transfer's id. Throws a [core.ShareProblem].
  Future<String> send(String to, {required List<core.SendItem> items, String? text});

  /// Takes what a request offers into a folder; false if nothing can be saved there.
  bool accept(String sid, String folder);
  void decline(String sid);
  void cancel(String sid);
  void rename(String name);
  void pairStart();

  /// Stops pairing: the code this device shows, or comparing codes with
  /// another device (which is told).
  void pairCancel();
  void pairJoin(String code);

  /// The other device shows the same code as this one (`pairCheck`).
  void pairConfirm();

  /// The devices this one is paired with, after one was added or forgotten.
  void setPairs(List<near.KeptPairing> pairs);
  void roomCreate();
  void roomJoin(String code);
  void roomLeave();

  /// Finds another device's app at an address someone typed: its name. It's
  /// in sight with the others from then on, while it answers. Throws an
  /// [near.AddressProblem].
  Future<String> findAt(String address);

  /// The addresses found before, to keep asking at (in place of the ones before).
  void askAt(List<String> addresses);

  /// This device's addresses, as someone would type them on another device
  /// to find this one; none while it can't be found that way.
  List<String> addresses();
  void close();
}

/// A connection to one other device, made with no server.
abstract class OfflineSession {
  /// The code to show the other device: the invitation, or the answer to theirs.
  String get code;

  /// The inviting side reads the other device's answer; what's wrong with it, if anything.
  near.OfflineProblem? answer(String code);
  Stream<near.OfflineUpdate> run();
  Future<String> send({required List<core.SendItem> items, String? text});
  bool accept(String sid, String folder);
  void decline(String sid);
  void cancel(String sid);
  void close();
}

abstract class Backend {
  /// The site this app works with: its server, and where its pages are.
  String get site;

  /// What the QR code in a camera frame says (its Y plane), if one reads.
  Future<String?> readQr(int width, int height, int stride, Uint8List luma);

  /// This device's own relay from what was typed; null if something is missing or wrong.
  relay.RelaySetting? relayOf(String urls, String username, String password, relay.RelayMode mode);

  /// The relay a setup link carries, if it's one.
  relay.RelaySetting? relayFromLink(String text);

  /// Whether the text is a list of relay addresses (turn: or turns:).
  bool relayAddresses(String text);

  /// A link that sets the relay up on another device.
  String relayLink(relay.RelaySetting setting);

  /// Whether the app can use any of its addresses (turn: over UDP).
  bool relayUsable(relay.RelaySetting setting);

  /// Every connection from now on uses this relay, or none.
  void useRelay(relay.RelaySetting? setting);

  /// Asks the relay for a session, as a connection would.
  Future<relay.RelayCheck> checkRelay(relay.RelaySetting setting);

  /// Reads what's to be sent. Throws a [core.ShareProblem].
  Future<ShareSession> share({required List<core.SendItem> items, String? text});

  /// Whether `bytes` fit on the disk a folder is on, with some to spare:
  /// asked before saving what's offered (true when it can't be told).
  bool hasRoom(String folder, int bytes);

  /// `device` is `mobile` or `tablet`; `pairs` the devices this one is paired with.
  NearbySession nearby({required String name, required String device, required List<near.KeptPairing> pairs});

  /// Starts a connection with no server. Throws an [near.OfflineProblem].
  Future<OfflineSession> offlineInvite({required String name, required String device});

  /// Joins the device that showed `invitation`. Throws an [near.OfflineProblem].
  Future<OfflineSession> offlineJoin(String invitation, {required String name, required String device});

  /// Which of Connect offline's codes a text is, if it's one.
  near.OfflineCodeKind? offlineCodeKind(String text);

  /// Throws a [core.LinkProblem] for a text that isn't a link.
  ReceiveSession receive(String link);

  /// What's wrong with a text that should be a link; null if nothing is.
  core.LinkProblem? linkProblem(String text);
}

/// The Rust core, making its links on `site`.
class CoreBackend implements Backend {
  const CoreBackend({this.site = 'https://yourfile.here'});

  @override
  final String site;

  /// What this is to other devices: the protocol's name for what it runs on.
  static final platform = switch (Platform.operatingSystem) {
    'android' => 'android',
    'ios' => 'iphone',
    'macos' => 'mac',
    'windows' => 'windows',
    _ => 'linux',
  };

  @override
  Future<String?> readQr(int width, int height, int stride, Uint8List luma) =>
      scan.readQr(width: width, height: height, stride: stride, luma: luma);

  @override
  relay.RelaySetting? relayOf(String urls, String username, String password, relay.RelayMode mode) =>
      relay.relayOf(urls: urls, username: username, password: password, mode: mode);

  @override
  relay.RelaySetting? relayFromLink(String text) => relay.relayFromLink(text: text);

  @override
  bool relayAddresses(String text) => relay.relayUrls(text: text) != null;

  @override
  String relayLink(relay.RelaySetting setting) => relay.relayLink(relay: setting, origin: site);

  @override
  bool relayUsable(relay.RelaySetting setting) => relay.relayUsable(relay: setting);

  @override
  void useRelay(relay.RelaySetting? setting) => relay.useRelay(relay: setting);

  @override
  Future<relay.RelayCheck> checkRelay(relay.RelaySetting setting) => relay.checkRelay(relay: setting);

  @override
  Future<ShareSession> share({required List<core.SendItem> items, String? text}) async =>
      _CoreShare(await core.Share.open(site: site, items: items, text: text));

  @override
  bool hasRoom(String folder, int bytes) => core.hasRoom(folder: folder, bytes: bytes);

  @override
  NearbySession nearby({required String name, required String device, required List<near.KeptPairing> pairs}) =>
      _CoreNearby(near.Nearby.open(site: site, name: name, device: device, platform: platform, pairs: pairs));

  @override
  Future<OfflineSession> offlineInvite({required String name, required String device}) async =>
      _CoreOffline(await near.Offline.invite(name: name, device: device, platform: platform));

  @override
  Future<OfflineSession> offlineJoin(String invitation, {required String name, required String device}) async =>
      _CoreOffline(await near.Offline.join(invitation: invitation, name: name, device: device, platform: platform));

  @override
  near.OfflineCodeKind? offlineCodeKind(String text) => near.offlineCodeKind(text: text);

  @override
  ReceiveSession receive(String link) => _CoreReceive(core.Receive.open(link: link));

  @override
  core.LinkProblem? linkProblem(String text) => core.linkProblem(text: text);
}

class _CoreShare implements ShareSession {
  _CoreShare(this._share);

  final core.Share _share;

  @override
  late final List<core.OfferedFile> files = _share.files();
  @override
  late final int totalSize = _share.totalSize();
  @override
  Stream<core.ShareUpdate> run() => _share.run();
  @override
  void stop() => _share.stop();
}

class _CoreReceive implements ReceiveSession {
  _CoreReceive(this._receive);

  final core.Receive _receive;

  @override
  Stream<core.ReceiveUpdate> run() => _receive.run();
  @override
  void accept(String folder) => _receive.accept(folder: folder);
  @override
  void decline() => _receive.decline();
  @override
  void cancel() => _receive.cancel();
}

class _CoreNearby implements NearbySession {
  _CoreNearby(this._nearby);

  final near.Nearby _nearby;

  @override
  Stream<near.NearbyUpdate> run() => _nearby.run();
  @override
  Future<String> send(String to, {required List<core.SendItem> items, String? text}) =>
      _nearby.send(to: to, items: items, text: text);
  @override
  bool accept(String sid, String folder) => _nearby.accept(sid: sid, folder: folder);
  @override
  void decline(String sid) => _nearby.decline(sid: sid);
  @override
  void cancel(String sid) => _nearby.cancel(sid: sid);
  @override
  void rename(String name) => _nearby.rename(name: name);
  @override
  void pairStart() => _nearby.pairStart();
  @override
  void pairCancel() => _nearby.pairCancel();
  @override
  void pairJoin(String code) => _nearby.pairJoin(code: code);
  @override
  void pairConfirm() => _nearby.pairConfirm();
  @override
  void setPairs(List<near.KeptPairing> pairs) => _nearby.setPairs(pairs: pairs);
  @override
  void roomCreate() => _nearby.roomCreate();
  @override
  void roomJoin(String code) => _nearby.roomJoin(code: code);
  @override
  void roomLeave() => _nearby.roomLeave();
  @override
  Future<String> findAt(String address) => _nearby.findAt(address: address);
  @override
  void askAt(List<String> addresses) => _nearby.askAt(addresses: addresses);
  @override
  List<String> addresses() => _nearby.addresses();
  @override
  void close() => _nearby.close();
}

class _CoreOffline implements OfflineSession {
  _CoreOffline(this._offline);

  final near.Offline _offline;

  @override
  late final String code = _offline.code();
  @override
  near.OfflineProblem? answer(String code) => _offline.answer(code: code);
  @override
  Stream<near.OfflineUpdate> run() => _offline.run();
  @override
  Future<String> send({required List<core.SendItem> items, String? text}) => _offline.send(items: items, text: text);
  @override
  bool accept(String sid, String folder) => _offline.accept(sid: sid, folder: folder);
  @override
  void decline(String sid) => _offline.decline(sid: sid);
  @override
  void cancel(String sid) => _offline.cancel(sid: sid);
  @override
  void close() => _offline.close();
}

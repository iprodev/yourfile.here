/// What the interface asks of the core: sharing with a link, and receiving
/// one. The real one is the Rust core through the bridge (lib/src/rust,
/// generated); tests have their own.
library;

import 'rust/api/transfer.dart' as core;

export 'rust/api/transfer.dart'
    show
        LinkProblem,
        OfferedFile,
        ReceiveEvent,
        ReceiveFailure,
        ReceiveUpdate,
        Recipient,
        RecipientPhase,
        ShareEvent,
        ShareFailure,
        ShareProblem,
        ShareUpdate,
        WaitingOn;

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

abstract class Backend {
  /// Reads what's to be sent. Throws a [core.ShareProblem].
  Future<ShareSession> share({required List<String> paths, String? text});

  /// Throws a [core.LinkProblem] for a text that isn't a link.
  ReceiveSession receive(String link);

  /// What's wrong with a text that should be a link; null if nothing is.
  core.LinkProblem? linkProblem(String text);
}

/// The Rust core, making its links on `site`.
class CoreBackend implements Backend {
  const CoreBackend({this.site = 'https://yourfile.here'});

  final String site;

  @override
  Future<ShareSession> share({required List<String> paths, String? text}) async =>
      _CoreShare(await core.Share.open(site: site, paths: paths, text: text));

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

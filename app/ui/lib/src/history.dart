/// History: what this device sent and received, kept on this device only
/// (a file in the app's private storage) and never sent anywhere. The names
/// and sizes of files, who they went to or came from, when, and where what
/// was received is; never what a text said. It can be turned off (This
/// device), which also clears it.
library;

import 'package:flutter/foundation.dart';

import 'device.dart';

/// One thing that was sent or received in full.
class HistoryEntry {
  const HistoryEntry({
    required this.at,
    required this.sent,
    this.peer,
    this.names = const [],
    this.files = 0,
    this.bytes = 0,
    this.text = false,
    this.saved = const [],
  });

  /// When it finished.
  final DateTime at;
  final bool sent;

  /// The other device's name; none for a link, where there isn't one.
  final String? peer;

  /// The first files' names.
  final List<String> names;

  /// How many files there were.
  final int files;
  final int bytes;

  /// A text rather than files.
  final bool text;

  /// Where the first received files are on this device.
  final List<String> saved;

  Map<String, Object?> toJson() => {
    'at': at.millisecondsSinceEpoch,
    'sent': sent,
    if (peer != null) 'peer': peer,
    'names': names,
    'files': files,
    'bytes': bytes,
    if (text) 'text': true,
    if (saved.isNotEmpty) 'saved': saved,
  };

  /// Null for what isn't an entry.
  static HistoryEntry? fromJson(Object? json) {
    if (json is! Map || json['at'] is! int || json['sent'] is! bool) return null;
    List<String> strings(Object? list) => [
      if (list is List)
        for (final one in list.take(History.mostNames))
          if (one is String) one,
    ];
    final names = strings(json['names']);
    return HistoryEntry(
      at: DateTime.fromMillisecondsSinceEpoch(json['at'] as int),
      sent: json['sent'] as bool,
      peer: json['peer'] is String ? json['peer'] as String : null,
      names: names,
      files: json['files'] is int ? json['files'] as int : names.length,
      bytes: json['bytes'] is int ? json['bytes'] as int : 0,
      text: json['text'] == true,
      saved: strings(json['saved']),
    );
  }
}

/// The list, the newest first, and whether one is kept. One for as long as
/// the app is open; the pages listen to it.
class History extends ChangeNotifier {
  History(this._device);

  /// As many as are kept: the oldest make way.
  static const mostEntries = 200;

  /// As many names (and places) as are kept of one transfer.
  static const mostNames = 20;

  final Device _device;
  List<HistoryEntry> _entries = const [];
  bool _on = true;
  Future<void>? _loading;
  Future<void> _saved = Future.value();

  List<HistoryEntry> get entries => _entries;

  /// Whether a history is kept: it is unless the person turned it off.
  bool get on => _on;

  /// Reads what was kept, once.
  Future<void> load() => _loading ??= _load();

  Future<void> _load() async {
    _on = await _device.keepsHistory();
    _entries = [
      if (_on)
        for (final json in await _device.history()) ?HistoryEntry.fromJson(json),
    ];
    notifyListeners();
  }

  /// Something was sent or received in full.
  Future<void> add({
    required bool sent,
    String? peer,
    List<String> names = const [],
    int? files,
    int bytes = 0,
    bool text = false,
    List<String> saved = const [],
  }) async {
    await load();
    if (!_on) return;
    final entry = HistoryEntry(
      at: DateTime.now(),
      sent: sent,
      peer: (peer == null || peer.isEmpty) ? null : peer,
      names: names.take(mostNames).toList(),
      files: files ?? names.length,
      bytes: bytes,
      text: text,
      saved: saved.take(mostNames).toList(),
    );
    _entries = [entry, ..._entries.take(mostEntries - 1)];
    notifyListeners();
    await _save();
  }

  Future<void> clear() async {
    await load();
    _entries = const [];
    notifyListeners();
    await _save();
  }

  /// Turning it off also clears it.
  Future<void> setOn(bool on) async {
    await load();
    _on = on;
    if (!on) _entries = const [];
    notifyListeners();
    await _device.setKeepsHistory(on);
    if (!on) await _save();
  }

  /// One write at a time, each of the list as it is by then: two things that
  /// finish in the same moment can't leave the older list in the file.
  Future<void> _save() =>
      _saved = _saved.then((_) => _device.setHistory([for (final entry in _entries) entry.toJson()]));
}

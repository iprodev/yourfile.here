import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// A file the app keeps its settings in, as JSON: the settings, its pairings
/// with their secrets, this device's own relay and its password.
///
/// It's written whole to a file beside it and then put in its place, so a
/// crash or a full disk part way leaves the one before it rather than half a
/// file (which reads as nothing at all, and the next change would keep only
/// itself). Changes are made one after another, so two at once (a pairing and
/// a setting, say) don't lose one. Where the system has owners (Linux, macOS)
/// its folder is readable by this user alone.
class KeptJson {
  KeptJson(this._file);

  final Future<File> Function() _file;
  Future<void> _last = Future.value();

  /// What's kept, or nothing if there's no file yet (or it can't be read).
  /// (After the changes asked for before it.)
  Future<Map<String, Object?>> read() async {
    await _last;
    return (await _load(await _file())) ?? {};
  }

  /// What's kept; nothing if there's no file yet, and null if there is one
  /// that can't be read as settings.
  static Future<Map<String, Object?>?> _load(File file) async {
    final String text;
    try {
      text = await file.readAsString();
    } on PathNotFoundException {
      return {};
    } catch (_) {
      return null;
    }
    try {
      final saved = json.decode(text);
      return saved is Map ? saved.cast<String, Object?>() : null;
    } catch (_) {
      return null;
    }
  }

  /// Changes it: [change] gets what's kept now, and changes it in place.
  /// Throws if it couldn't be written (it lasts until the app closes, then).
  Future<void> update(void Function(Map<String, Object?> kept) change) {
    final done = _last.then((_) async {
      final file = await _file();
      var kept = await _load(file);
      if (kept == null) {
        // There, but it can't be read: kept aside rather than written over,
        // since it may still hold pairings someone can get back.
        try {
          await file.rename('${file.path}.unreadable');
        } catch (_) {
          // Written over, then.
        }
        kept = {};
      }
      change(kept);
      await writeWhole(file, json.encode(kept));
    });
    _last = done.catchError((_) {});
    return done;
  }
}

/// Writes a file whole, without ever leaving half of it: to a file beside it
/// first, then put in its place.
Future<void> writeWhole(File file, String text) async {
  await ownerOnly(file.parent);
  final next = File('${file.path}.new');
  await next.writeAsString(text, flush: true);
  await next.rename(file.path);
}

final _private = <String>{};

/// Makes a folder of the app's readable by this user alone, where the system
/// has owners (Linux, macOS; Android and Windows keep an app's own storage
/// to itself already). Once per folder while the app runs.
Future<void> ownerOnly(Directory dir) async {
  if (!(Platform.isLinux || Platform.isMacOS) || !_private.add(dir.path)) return;
  try {
    await dir.create(recursive: true);
    await Process.run('chmod', ['700', dir.path]);
  } catch (_) {
    // As it was.
  }
}

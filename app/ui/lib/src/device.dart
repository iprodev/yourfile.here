/// What the app asks of the device it runs on: choosing files, a folder to
/// save into, the share sheet, the clipboard, and remembering a setting.
/// Behind one class, so tests can stand in for a phone.
library;

import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

/// A folder received files are saved into.
class SaveFolder {
  const SaveFolder(this.path, this.shown);

  /// Where it is on the device.
  final String path;

  /// How to say where it is: "Download/yourfile.here".
  final String shown;
}

class Device {
  /// The files the person picks to send, as paths the core can read; empty if they pick none.
  Future<List<String>> pickFiles() async {
    // Copies of what was picked, in the app's cache: paths the core can read.
    final picked = await FilePicker.pickFiles();
    return [for (final file in picked) ?file.path];
  }

  /// Lets go of the copies the picker made of what was sent.
  Future<void> forgetPicked() async {
    try {
      await FilePicker.clearTemporaryFiles();
    } catch (_) {
      // Nothing to clear, or nowhere to: the system empties the cache itself.
    }
  }

  /// Where received files go: the device's Downloads when the app may write
  /// there (Android 11 and later let an app keep its own files there), its own
  /// folder otherwise.
  Future<SaveFolder> saveFolder() async {
    const name = 'yourfile.here';
    if (Platform.isAndroid) {
      // The app's own folder on shared storage is .../Android/data/<app>/files:
      // what's before "Android" is the storage's root.
      final own = await getExternalStorageDirectory();
      final at = own?.path.indexOf('/Android/') ?? -1;
      if (own != null && at > 0) {
        final downloads = Directory('${own.path.substring(0, at)}/Download/$name');
        if (await _writable(downloads)) return SaveFolder(downloads.path, 'Download/$name');
      }
      if (own != null && await _writable(own)) return SaveFolder(own.path, name);
    } else {
      final downloads = await getDownloadsDirectory();
      if (downloads != null) {
        final folder = Directory('${downloads.path}/$name');
        if (await _writable(folder)) return SaveFolder(folder.path, '${baseNameOf(downloads.path)}/$name');
      }
    }
    final own = await getApplicationDocumentsDirectory();
    return SaveFolder(own.path, name);
  }

  Future<bool> _writable(Directory folder) async {
    try {
      await folder.create(recursive: true);
      final probe = File('${folder.path}/.yourfile-${DateTime.now().microsecondsSinceEpoch}');
      await probe.writeAsBytes(const [], flush: true);
      await probe.delete();
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Hands a link (or any text) to the system's share sheet.
  Future<void> shareText(String text) => SharePlus.instance.share(ShareParams(text: text));

  /// Hands files to the system's share sheet: to open them, or pass them on.
  Future<void> shareFiles(List<String> paths) =>
      SharePlus.instance.share(ShareParams(files: [for (final path in paths) XFile(path)]));

  Future<void> copy(String text) => Clipboard.setData(ClipboardData(text: text));

  Future<String?> clipboardText() async => (await Clipboard.getData(Clipboard.kTextPlain))?.text;

  /// The language the person chose, or null to follow the device's.
  Future<String?> chosenLanguage() async => (await _settings())['language'] as String?;

  Future<void> chooseLanguage(String? code) async {
    final settings = await _settings();
    if (code == null) {
      settings.remove('language');
    } else {
      settings['language'] = code;
    }
    try {
      await (await _settingsFile()).writeAsString(json.encode(settings), flush: true);
    } catch (_) {
      // It lasts until the app closes.
    }
  }

  Future<File> _settingsFile() async => File('${(await getApplicationSupportDirectory()).path}/settings.json');

  Future<Map<String, Object?>> _settings() async {
    try {
      return (json.decode(await (await _settingsFile()).readAsString()) as Map).cast<String, Object?>();
    } catch (_) {
      return {};
    }
  }
}

String baseNameOf(String path) => path.substring(path.lastIndexOf(Platform.pathSeparator) + 1);

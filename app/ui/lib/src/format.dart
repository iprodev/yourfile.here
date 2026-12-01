/// Sizes, speeds and times in words, as the web app writes them (web/src/lib/bytes.ts).
library;

import 'i18n.dart';

/// A size as its number and its unit, written the language's way: ("2.4", "MB").
(String, String) sizeParts(int n) {
  if (n < 1024) return (num_(n), t('B'));
  var value = n / 1024;
  var i = 0;
  while (value >= 1024 && i < 3) {
    value /= 1024;
    i++;
  }
  final units = [t('KB'), t('MB'), t('GB'), t('TB')];
  return (value < 10 ? num_(value, tenth: true) : num_(value.round()), units[i]);
}

/// "2.4 MB".
String formatBytes(int n) {
  final (amount, unit) = sizeParts(n);
  return t('{n} {unit}', {'n': amount, 'unit': unit});
}

/// "2.1 MB/s".
String formatRate(double bytesPerSecond) =>
    t('{size}/s', {'size': formatBytes(bytesPerSecond < 0 ? 0 : bytesPerSecond.round())});

/// "3 min left", at this speed; null while there's no telling.
String? timeLeft(int bytesLeft, double? rate) {
  if (rate == null || rate <= 0 || bytesLeft <= 0) return null;
  final seconds = (bytesLeft / rate).ceil();
  if (seconds < 60) return t('{n} s left', {'n': seconds});
  final minutes = (seconds / 60).ceil();
  if (minutes < 60) return t('{n} min left', {'n': minutes});
  final hours = minutes ~/ 60;
  if (hours >= 100) return null;
  return minutes % 60 != 0 ? t('{h} h {m} min left', {'h': hours, 'm': minutes % 60}) : t('{h} h left', {'h': hours});
}

/// The language's comma between two parts of a phrase (", " or "، ").
String comma() => t('{a}, {b}', {'a': '', 'b': ''});

/// ", 2.1 MB/s, 3 min left": whichever of them is known.
String speedAndTime(double? rate, int bytesLeft) => [
  if (rate != null) formatRate(rate),
  ?timeLeft(bytesLeft, rate),
].map((part) => comma() + part).join();

/// Bytes per second over the last three seconds, from a transfer's running
/// total; null until there is half a second to go on.
class Speedometer {
  final List<(Duration, int)> _samples = [];
  final Stopwatch _clock = Stopwatch()..start();

  double? add(int bytes) {
    final now = _clock.elapsed;
    _samples.add((now, bytes));
    while (_samples.length > 2 && now - _samples.first.$1 > const Duration(seconds: 3)) {
      _samples.removeAt(0);
    }
    final (at, first) = _samples.first;
    final span = (now - at).inMilliseconds;
    return span > 500 ? (bytes - first) * 1000 / span : null;
  }
}

/// The last part of a path: the file's own name.
String baseName(String path) => path.substring(path.lastIndexOf('/') + 1);

/// Keeps a name (which can be Persian or Arabic) from reordering the sentence
/// around it: the Unicode first-strong isolate characters set it apart.
String isolate(String text) => '${String.fromCharCode(0x2068)}$text${String.fromCharCode(0x2069)}';

/// A code of digits in the middle of a sentence, kept left to right whatever
/// the sentence's direction: "482 913" must not read as "913 482" in Persian
/// when two people compare it aloud.
String ltr(String text) => '${String.fromCharCode(0x2066)}$text${String.fromCharCode(0x2069)}';

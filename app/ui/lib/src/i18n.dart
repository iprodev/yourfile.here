/// The app's languages, the same way the web app does them
/// (web/src/lib/i18n.ts), from the same translations (web/src/i18n/): English
/// is written in the code, every other language is a catalog that maps each
/// English text's id to its translation, or, for a text with a count in it, to
/// one translation per plural form. `node web/scripts/i18n.mjs` checks those
/// catalogs against the texts in both apps, and `… i18n.mjs app` writes this
/// app's texts out of them into assets/i18n/, which is what it carries.
library;

import 'dart:convert';
import 'dart:ui';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';

class Language {
  const Language(
    this.code,
    this.name, {
    this.rtl = false,
    required this.intl,
    String? plural,
    this.groupsFrom = 1000,
    required this.material,
  }) : plural = plural ?? intl;

  final String code;

  /// Its own name, for the list of languages.
  final String name;
  final bool rtl;

  /// The locale numbers are written by, and the one whose rule picks a plural
  /// form: the language's own, or for the two Kurdish ones, which Dart's intl
  /// doesn't have, one that does the same (test/i18n_test.dart holds them to
  /// what the web app's Intl does).
  final String intl;
  final String plural;

  /// The smallest number written with a thousands separator (Spanish writes
  /// 1234, then 12.345).
  final int groupsFrom;

  /// The nearest language Flutter's own widgets have their few words in.
  final String material;
}

const List<Language> languages = [
  Language('en', 'English', intl: 'en', material: 'en'),
  Language('fa', 'فارسی', rtl: true, intl: 'fa', material: 'fa'),
  Language('ckb', 'کوردیی ناوەندی', rtl: true, intl: 'ar_EG', plural: 'en', material: 'ar'),
  Language('kmr', 'Kurmancî', intl: 'tr', material: 'tr'),
  Language('ar', 'العربية', rtl: true, intl: 'ar', material: 'ar'),
  Language('tr', 'Türkçe', intl: 'tr', material: 'tr'),
  Language('fr', 'Français', intl: 'fr', material: 'fr'),
  Language('es', 'Español', intl: 'es', groupsFrom: 10000, material: 'es'),
  Language('pt', 'Português', intl: 'pt', material: 'pt'),
  Language('de', 'Deutsch', intl: 'de', material: 'de'),
  Language('sv', 'Svenska', intl: 'sv', material: 'sv'),
];

Language languageOf(String code) => languages.firstWhere((l) => l.code == code, orElse: () => languages.first);

/// A text's id in the catalogs: FNV-1a of the English text's UTF-16 units, in base 36.
String idOf(String text) {
  var h = 0x811c9dc5;
  for (final unit in text.codeUnits) {
    h ^= unit;
    h = (h * 0x01000193) & 0xffffffff;
  }
  return h.toRadixString(36);
}

/// The language a device asks for, of the ones the app has; English if none.
String detectLanguage(List<Locale> wanted) {
  for (final locale in wanted) {
    final base = locale.languageCode.toLowerCase();
    final script = locale.scriptCode?.toLowerCase();
    final country = locale.countryCode?.toLowerCase();
    // Kurdish: Sorani (Arabic script, Iraq and Iran) or Kurmanji (Latin script).
    if (base == 'ckb' || (base == 'ku' && (script == 'arab' || country == 'iq' || country == 'ir'))) return 'ckb';
    if (base == 'kmr' || base == 'ku') return 'kmr';
    if (base == 'prs') return 'fa';
    if (languages.any((l) => l.code == base)) return base;
  }
  return 'en';
}

/// The current language and its catalog. Listeners hear when it changes.
class I18n extends ChangeNotifier {
  Language _language = languages.first;
  Map<String, Object?> _catalog = const {};
  NumberFormat _numbers = NumberFormat('#,##0.#', 'en');
  NumberFormat _tenths = NumberFormat('#,##0.0', 'en');
  // The same without thousands separators.
  NumberFormat _plain = NumberFormat('0.#', 'en');
  NumberFormat _plainTenths = NumberFormat('0.0', 'en');

  Language get language => _language;

  /// Loads a language's catalog and switches to it. False if it has none.
  Future<bool> setLanguage(String code, {AssetBundle? bundle}) async {
    final next = languageOf(code);
    Map<String, Object?> loaded = const {};
    if (next.code != 'en') {
      try {
        final text = await (bundle ?? rootBundle).loadString('$catalogs${next.code}.json');
        loaded = (json.decode(text) as Map).cast<String, Object?>();
      } catch (_) {
        return false;
      }
    }
    use(next, loaded);
    return true;
  }

  /// Switches to a language with its catalog already in hand.
  void use(Language next, Map<String, Object?> catalog) {
    _language = next;
    _catalog = catalog;
    final locale = NumberFormat.localeExists(next.intl) ? next.intl : 'en';
    _numbers = NumberFormat('#,##0.#', locale);
    _tenths = NumberFormat('#,##0.0', locale);
    _plain = NumberFormat('0.#', locale);
    _plainTenths = NumberFormat('0.0', locale);
    notifyListeners();
  }

  /// A number written the language's way (Persian digits in Persian, say); `tenth` keeps one decimal.
  String number(num n, {bool tenth = false}) {
    if (n.abs() >= 1000 && n.abs() < _language.groupsFrom) return (tenth ? _plainTenths : _plain).format(n);
    return (tenth ? _tenths : _numbers).format(n);
  }

  String translate(String text, [Map<String, Object>? params]) {
    final found = _catalog[idOf(text)];
    var out = switch (found) {
      String s => s,
      Map m => _plural(m, params?['n']),
      _ => text,
    };
    if (params != null) {
      out = out.replaceAllMapped(RegExp(r'\{(\w+)\}'), (m) {
        final value = params[m[1]];
        if (value == null) return m[0]!;
        return value is num ? number(value) : value.toString();
      });
    }
    return out;
  }

  String _plural(Map forms, Object? n) {
    String? form(String name) => forms[name] as String?;
    final other = form('other') ?? (forms.values.isEmpty ? '' : forms.values.first as String);
    final count = n is num ? n : num.tryParse('$n');
    if (count == null) return other;
    // The language's own rule picks the form (as Intl.PluralRules does in the
    // web app); one the catalog doesn't have falls back to "other".
    final picked = Intl.pluralLogic<String?>(
      count,
      locale: _language.plural,
      useExplicitNumberCases: false,
      zero: form('zero'),
      one: form('one'),
      two: form('two'),
      few: form('few'),
      many: form('many'),
      other: other,
    );
    return picked ?? other;
  }
}

/// Where the catalogs are among the app's assets. They're made from the web
/// app's (node web/scripts/i18n.mjs app), which is where a text is translated.
const String catalogs = 'assets/i18n/';

final I18n i18n = I18n();

/// The text in the current language. `{name}` in it is replaced by
/// `params['name']`; numbers are written the language's way, and `n` picks
/// the plural form.
String t(String text, [Map<String, Object>? params]) => i18n.translate(text, params);

/// A number written the language's way.
String num_(num n, {bool tenth = false}) => i18n.number(n, tenth: tenth);

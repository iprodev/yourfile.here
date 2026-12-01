// The app's languages against the web app's: the same ids for the same texts,
// and numbers and plurals written the way the web app writes them.
//
// test/numbers.json is what the browser's Intl gives for each language (the
// script that made it is at the end of this file).
import 'dart:convert';
import 'dart:io';
import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';
import 'package:yourfile/src/format.dart';
import 'package:yourfile/src/i18n.dart';

import 'fakes.dart';

void main() {
  test('a text has the id the web app gives it', () {
    // From web/src/i18n/fa.json: these are the keys of those texts there.
    expect(idOf('Privacy'), '1th4hrb');
    expect(idOf('Open this page over HTTPS'), 'hbn2d9');
    expect(idOf('What’s yourfile.here'), 'wpex8k');
  });

  test('every language has its catalog, and the texts in it', () {
    for (final language in languages.skip(1)) {
      useLanguage(language.code);
      expect(t('How it works'), isNot('How it works'), reason: language.code);
      expect(t('Choose files'), isNot('Choose files'), reason: language.code);
    }
    useLanguage('en');
    expect(t('Choose files'), 'Choose files');
  });

  test('numbers are written as the web app writes them', () {
    final web = (json.decode(File('test/numbers.json').readAsStringSync()) as Map).cast<String, Map>();
    const samples = [0, 7, 42, 1234, 2.44, 9.96, 12345, 1234567.8];
    const tenths = [2.44, 9.96, 0];
    for (final language in languages) {
      useLanguage(language.code);
      expect([for (final n in samples) num_(n)], web[language.code]!['numbers'], reason: language.code);
      expect([for (final n in tenths) num_(n, tenth: true)], web[language.code]!['tenths'], reason: language.code);
    }
  });

  test('a count picks the plural form the web app picks', () {
    final web = (json.decode(File('test/numbers.json').readAsStringSync()) as Map).cast<String, Map>();
    // Whole counts: the app counts files, people and seconds.
    const counts = [0, 1, 2, 3, 11, 21, 100, 1000];
    const forms = {'zero': 'zero', 'one': 'one', 'two': 'two', 'few': 'few', 'many': 'many', 'other': 'other'};
    for (final language in languages) {
      // A catalog with every form, named after itself, under a text's id.
      i18n.use(language, {idOf('{n} files'): forms});
      expect([for (final n in counts) t('{n} files', {'n': n})], web[language.code]!['plurals'], reason: language.code);
    }
  });

  test('params, sizes and times', () {
    useLanguage('en');
    expect(t('Recipient {number}', {'number': 3}), 'Recipient 3');
    expect(t('{name} and {n} more', {'name': 'a.jpg', 'n': 2}), 'a.jpg and 2 more');
    expect(formatBytes(999), '999 B');
    expect(formatBytes(1536), '1.5 KB');
    expect(formatBytes(3355443), '3.2 MB');
    expect(formatBytes(25 * 1024 * 1024), '25 MB');
    expect(formatBytes(5 * 1024 * 1024 * 1024 * 1024 * 1024), '5,120 TB');
    expect(timeLeft(1000, null), isNull);
    expect(timeLeft(50000, 1000), '50 s left');
    expect(timeLeft(600000, 1000), '10 min left');
    expect(timeLeft(7500000, 1000), '2 h 5 min left');
    useLanguage('fa');
    expect(formatBytes(3355443), '۳٫۲ مگابایت');
    expect(t('Recipient {number}', {'number': 3}), contains('۳'));
  });

  test('the language follows the device, Kurdish by its script and country', () {
    expect(detectLanguage(const [Locale('fa', 'IR')]), 'fa');
    expect(detectLanguage(const [Locale('ja'), Locale('sv', 'SE')]), 'sv');
    expect(detectLanguage(const [Locale('ku', 'TR')]), 'kmr');
    expect(detectLanguage(const [Locale('ku', 'IQ')]), 'ckb');
    expect(detectLanguage(const [Locale.fromSubtags(languageCode: 'ku', scriptCode: 'Arab')]), 'ckb');
    expect(detectLanguage(const [Locale('ckb')]), 'ckb');
    expect(detectLanguage(const [Locale('ja')]), 'en');
  });
}

// node -e '
// const langs = {en:"en",fa:"fa",ckb:"ckb",kmr:"ku",ar:"ar",tr:"tr",fr:"fr",es:"es",pt:"pt",de:"de",sv:"sv"}
// const out = {}
// for (const [code, intl] of Object.entries(langs)) {
//   const n = new Intl.NumberFormat(intl, {maximumFractionDigits: 1})
//   const t = new Intl.NumberFormat(intl, {minimumFractionDigits: 1, maximumFractionDigits: 1})
//   const p = new Intl.PluralRules(intl)
//   out[code] = {
//     numbers: [0, 7, 42, 1234, 2.44, 9.96, 12345, 1234567.8].map((x) => n.format(x)),
//     tenths: [2.44, 9.96, 0].map((x) => t.format(x)),
//     plurals: [0, 1, 2, 3, 11, 21, 100, 1000].map((x) => p.select(x)),
//   }
// }
// console.log(JSON.stringify(out, null, 1))' > test/numbers.json

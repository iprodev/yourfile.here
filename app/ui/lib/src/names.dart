/// A name for this device among the others, made once and remembered, the
/// way the web app makes one (web/src/lib/nearby/identity.ts): 64 × 64 names,
/// so that two devices on one network rarely share one.
library;

import 'dart:math';

const _adjectives = [
  'Amber', 'Bold', 'Brave', 'Breezy', 'Bright', 'Calm', 'Cheery', 'Clever', 'Cozy', 'Coral', 'Cosmic',
  'Crimson', 'Curious', 'Dapper', 'Dreamy', 'Eager', 'Fancy', 'Fluffy', 'Fuzzy', 'Gentle', 'Giddy', 'Golden',
  'Happy', 'Hidden', 'Honest', 'Humble', 'Indigo', 'Jolly', 'Jumpy', 'Kind', 'Lively', 'Lucky', 'Mellow',
  'Merry', 'Mighty', 'Misty', 'Nimble', 'Noble', 'Olive', 'Peppy', 'Plucky', 'Polite', 'Proud', 'Quick',
  'Quiet', 'Rapid', 'Rosy', 'Royal', 'Rusty', 'Shiny', 'Silver', 'Sleepy', 'Smart', 'Snowy', 'Sunny',
  'Swift', 'Teal', 'Tidy', 'Tiny', 'Velvet', 'Wise', 'Witty', 'Zany', 'Zesty',
];

const _animals = [
  'Badger', 'Bear', 'Beaver', 'Bison', 'Camel', 'Crane', 'Deer', 'Dolphin', 'Eagle', 'Falcon', 'Ferret',
  'Finch', 'Fox', 'Gecko', 'Gibbon', 'Goose', 'Hare', 'Hawk', 'Hedgehog', 'Heron', 'Hippo', 'Ibex', 'Jaguar',
  'Kiwi', 'Koala', 'Lark', 'Lemur', 'Lion', 'Llama', 'Lynx', 'Marten', 'Meerkat', 'Mole', 'Moose', 'Newt',
  'Okapi', 'Orca', 'Otter', 'Owl', 'Panda', 'Parrot', 'Pelican', 'Penguin', 'Puffin', 'Quail', 'Rabbit',
  'Raven', 'Robin', 'Seal', 'Sloth', 'Sparrow', 'Stork', 'Swan', 'Tapir', 'Tiger', 'Toucan', 'Turtle',
  'Walrus', 'Whale', 'Wolf', 'Wombat', 'Yak', 'Zebra', 'Salmon',
];

String randomName([Random? random]) {
  final r = random ?? Random.secure();
  return '${_adjectives[r.nextInt(_adjectives.length)]} ${_animals[r.nextInt(_animals.length)]}';
}

/// A name as it's kept and sent: without control characters or invisible
/// ones (Unicode's format characters, but for the zero-width non-joiner and
/// joiner that Persian and emoji need), one line, 40 characters at most, as
/// the server and the core keep names.
String cleanName(String name) {
  final kept = name.replaceAllMapped(
    RegExp(r'[\p{Cc}\p{Cf}]', unicode: true),
    (m) => m[0]!.runes.first == 0x200c || m[0]!.runes.first == 0x200d ? m[0]! : '',
  );
  final one = kept.replaceAll(RegExp(r'\s+'), ' ').trim();
  final runes = one.runes.toList();
  return runes.length > 40 ? String.fromCharCodes(runes.take(40)).trim() : one;
}

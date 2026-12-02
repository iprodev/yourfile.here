// Check for updates: what GitHub's API answers, versions in order, and which
// APK a copy of the app should get.
import 'package:flutter_test/flutter_test.dart';
import 'package:yourfile/src/updates.dart';

Map<String, Object?> release(String tag, {bool pre = false, bool draft = false, List<String> files = const []}) => {
  'tag_name': tag,
  'prerelease': pre,
  'draft': draft,
  'assets': [
    for (final name in files) {'name': name, 'browser_download_url': 'https://github.com/x/$tag/$name'},
  ],
};

void main() {
  test('versions in order; a build between releases counts as its release', () {
    expect(compareVersions('0.10.2', '0.10.1'), greaterThan(0));
    expect(compareVersions('0.10.1', '0.9.12'), greaterThan(0));
    expect(compareVersions('1.0.0', '0.99.99'), greaterThan(0));
    expect(compareVersions('0.10.1', '0.10.1'), 0);
    expect(compareVersions('0.10.1-dev', '0.10.1'), 0);
    expect(compareVersions('0.10.1', '0.10.2-dev'), lessThan(0));
  });

  test('what GitHub answers: drafts and tags that aren’t versions are left out', () {
    final releases = Release.listFrom([
      release('v0.10.2', pre: true, files: ['yourfile.here-0.10.2-android-arm64-v8a.apk']),
      release('v0.10.3', draft: true),
      release('nightly'),
      release('v0.10.1', files: ['yourfile.here-v0.10.1.tar.gz']),
      'not a release',
    ]);
    expect([for (final r in releases) (r.version, r.pre)], [('0.10.2', true), ('0.10.1', false)]);
    expect(releases.first.files, {
      'yourfile.here-0.10.2-android-arm64-v8a.apk': 'https://github.com/x/v0.10.2/yourfile.here-0.10.2-android-arm64-v8a.apk',
    });
    expect(Release.listFrom({'message': 'API rate limit exceeded'}), isEmpty);
  });

  test('the APK to get: the newest newer release that has one for this device', () {
    final releases = Release.listFrom([
      release('v0.12.0', pre: true, files: ['yourfile.here-0.12.0-android-x86_64.apk']),
      release('v0.11.1', pre: true, files: ['yourfile.here-0.11.1-android-arm64-v8a.apk']),
      // Its APKs aren't there yet.
      release('v0.11.0', files: ['yourfile.here-v0.11.0.tar.gz']),
      release('v0.10.2', files: ['yourfile.here-0.10.2-android-armeabi-v7a.apk', 'yourfile.here-0.10.2-android-universal.apk']),
      release('v0.10.1', files: ['yourfile.here-0.10.1-android-arm64-v8a.apk']),
    ]);
    NewerApk? newer(String running, {bool pre = false, String abi = 'arm64-v8a'}) =>
        newerApk(running: running, releases: releases, pre: pre, abi: abi);

    expect(newer('0.10.1')?.version, '0.10.2');
    expect(newer('0.10.1')?.url, endsWith('0.10.2-android-universal.apk'));
    expect(newer('0.10.1', abi: 'armeabi-v7a')?.url, endsWith('0.10.2-android-armeabi-v7a.apk'));
    expect(newer('0.10.1', pre: true)?.url, endsWith('0.11.1-android-arm64-v8a.apk'));
    expect(newer('0.10.1', pre: true, abi: 'x86_64')?.version, '0.12.0');
    expect(newer('0.10.2'), isNull);
    expect(newer('0.11.1-dev', pre: true), isNull);
  });
}

/// Check for updates, for the copies on GitHub (Android's APKs, and the app
/// for Linux, Windows and macOS): the app's releases there, and which one
/// this copy should get. (From an app store the store updates it.)
library;

/// Where the releases are.
const releasesRepository = 'iprodev/yourfile.here';

/// One release on GitHub: its version, whether it's a test version (a
/// pre-release), and its files by name, each with where it downloads from.
class Release {
  const Release({required this.version, required this.pre, required this.files});

  final String version;
  final bool pre;
  final Map<String, String> files;

  /// The releases in what GitHub's API answers; drafts and tags that aren't
  /// a version are left out.
  static List<Release> listFrom(Object? json) => [
    if (json is List)
      for (final entry in json)
        if (entry is Map && entry['draft'] != true && _numbers(_tagVersion(entry['tag_name'])) != null)
          Release(
            version: _tagVersion(entry['tag_name'])!,
            pre: entry['prerelease'] == true,
            files: {
              for (final asset in entry['assets'] is List ? entry['assets'] as List : const [])
                if (asset is Map && asset['name'] is String && asset['browser_download_url'] is String)
                  asset['name'] as String: asset['browser_download_url'] as String,
            },
          ),
  ];

  static String? _tagVersion(Object? tag) => tag is String ? (tag.startsWith('v') ? tag.substring(1) : tag) : null;
}

/// A newer version, and the file to download for it.
class Newer {
  const Newer(this.version, this.url);

  final String version;
  final String url;
}

/// The three numbers of a version, without what follows a "-" (a build
/// made between releases, 0.10.1-dev, counts as 0.10.1); null if it isn't one.
List<int>? _numbers(String? version) {
  if (version == null) return null;
  final parts = version.split('-').first.split('.');
  if (parts.length != 3) return null;
  final numbers = [for (final part in parts) int.tryParse(part)];
  return numbers.contains(null) ? null : numbers.cast<int>();
}

/// Negative when `a` is older than `b`, positive when newer, 0 when the same.
int compareVersions(String a, String b) {
  final x = _numbers(a) ?? const [0, 0, 0], y = _numbers(b) ?? const [0, 0, 0];
  for (var i = 0; i < 3; i++) {
    if (x[i] != y[i]) return x[i] - y[i];
  }
  return 0;
}

/// Whether a copy from GitHub sees test versions too when it checks, by how
/// it was built (`UPDATES`): `github`, as copies are now, when its own
/// release is a test version, or it's newer than every release (a build
/// between releases); `pre` and `stable`, as older copies were built, say so
/// themselves. A copy whose release isn't among those listed (an old one)
/// sees full releases only.
bool seesTestVersions({required String updates, required String running, required List<Release> releases}) {
  if (updates == 'pre') return true;
  if (updates != 'github') return false;
  for (final release in releases) {
    if (release.version == running) return release.pre;
  }
  return releases.every((release) => compareVersions(release.version, running) < 0);
}

/// The newest release that's newer than `running` and has a file for this
/// device: the first of `packages` it has, each the end of a file's name
/// after the version (`android-arm64-v8a.apk`, `windows-x64-setup.exe`). Test
/// versions count only when `pre` (a copy that is one, or a build between
/// releases).
Newer? newerVersion({
  required String running,
  required List<Release> releases,
  required bool pre,
  required List<String> packages,
}) {
  Newer? best;
  for (final release in releases) {
    if (release.pre && !pre) continue;
    if (compareVersions(release.version, running) <= 0) continue;
    if (best != null && compareVersions(release.version, best.version) <= 0) continue;
    for (final package in packages) {
      final url = release.files['yourfile.here-${release.version}-$package'];
      if (url == null) continue;
      best = Newer(release.version, url);
      break;
    }
  }
  return best;
}

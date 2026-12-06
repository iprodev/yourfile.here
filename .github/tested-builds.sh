#!/bin/sh
# The builds a release publishes are the ones the App workflow (app.yml)
# built and tested. It builds the app and the command-line app for every
# system from what's in the repository, and keeps what a release needs as
# artifacts named after what they were built from: release-<fingerprint>-<part>.
# The release workflow (release.yml) finds them for the commit it releases and
# publishes those very files, rather than building them again.
#
#   .github/tested-builds.sh fingerprint
#       what this commit's builds are made from, in 16 characters: the same
#       for every commit where none of it changed. With ANDROID_GOOGLE_SERVICES
#       (the repository's secret: the Android app's Firebase project, for
#       announcements as notifications) the project is part of it, so builds
#       made before it was added, or with another one, aren't taken for these.
#   .github/tested-builds.sh check
#       what the fingerprint covers is what app.yml runs for
#   .github/tested-builds.sh find FINGERPRINT
#       the newest App run of this repository's own that built every part of
#       it and passed (its number), or nothing and failure
#   .github/tested-builds.sh expect VERSION DIR
#       DIR holds every file of a release, and nothing else
#   .github/tested-builds.sh signed DIR
#       the Android files in DIR are signed with the release key, from the
#       environment as for app/ui/tool/signing-key.sh
#
# find needs GH_TOKEN and GITHUB_REPOSITORY, and the token may read Actions.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)

# What the builds are made from. app.yml runs when any of it changes.
PATHS="app protocol web/src/i18n web/scripts/i18n.mjs VERSION .github/workflows/app.yml"
# What a run keeps for a release, one artifact each.
PARTS="android linux-x64 linux-arm64 windows-x64 windows-arm64 macos cli-linux cli-macos cli-windows"

fingerprint() {
  # The commits' own record of each path (a folder's tree, a file's blob).
  {
    # shellcheck disable=SC2086
    git -C "$root" ls-tree HEAD -- $PATHS
    if [ -n "${ANDROID_GOOGLE_SERVICES:-}" ]; then
      printf 'firebase %s\n' "$(printf '%s' "$ANDROID_GOOGLE_SERVICES" | sha256sum | cut -c1-64)"
    fi
  } | sha256sum | cut -c1-16
}

check() {
  # shellcheck disable=SC2086
  want=$(printf '%s\n' $PATHS | sort)
  have=$(sed -n "s|^      - '\([^']*\)'\$|\1|p" "$root/.github/workflows/app.yml" | sed 's|/\*\*$||' | sort -u)
  if [ "$want" != "$have" ]; then
    echo "app.yml runs for:" >&2
    echo "$have" >&2
    echo "but the fingerprint covers:" >&2
    echo "$want" >&2
    exit 1
  fi
}

find_run() {
  fingerprint=$1
  repo=${GITHUB_REPOSITORY:?}
  own=$(gh api "repos/$repo" --jq .id)
  # The runs that kept the first part, newest first, from this repository's
  # own branches (not a fork's pull request).
  runs=$(gh api "repos/$repo/actions/artifacts?name=release-$fingerprint-android&per_page=100" --jq \
    "[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == $own)]
     | sort_by(.created_at) | reverse | .[].workflow_run.id")
  for run in $runs; do
    gh api "repos/$repo/actions/runs/$run" \
      --jq 'select((.path | startswith(".github/workflows/app.yml")) and .conclusion == "success") | .id' |
      grep -q . || continue
    kept=$(gh api "repos/$repo/actions/runs/$run/artifacts?per_page=100" --jq '.artifacts[] | select(.expired | not) | .name')
    all=true
    for part in $PARTS; do
      printf '%s\n' "$kept" | grep -qx "release-$fingerprint-$part" || { all=false; break; }
    done
    if [ "$all" = true ]; then
      echo "$run"
      return 0
    fi
  done
  return 1
}

expect() {
  version=$1
  dir=$2
  want=$(mktemp)
  have=$(mktemp)
  trap 'rm -f "$want" "$have"' EXIT
  {
    for name in android-arm64-v8a.apk android-armeabi-v7a.apk android-x86_64.apk android-universal.apk android.aab \
      linux-x64.tar.gz linux-x64.deb linux-x64.AppImage linux-arm64.tar.gz linux-arm64.deb linux-arm64.AppImage \
      windows-x64-setup.exe windows-arm64-setup.exe macos.dmg; do
      echo "yourfile.here-$version-$name"
    done
    for name in linux-x64.tar.gz linux-arm64.tar.gz linux-armv7.tar.gz linux-riscv64.tar.gz macos.tar.gz \
      windows-x64.exe windows-arm64.exe; do
      echo "yourfile.here-cli-$version-$name"
    done
  } | sort > "$want"
  find "$dir" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort > "$have"
  if ! cmp -s "$want" "$have"; then
    echo "The builds aren't a release's, as expected (-) and as found (+):" >&2
    diff "$want" "$have" >&2 || true
    exit 1
  fi
}

# A certificate's SHA-256, as lowercase hex without colons.
digest() {
  sed -n 's/^[[:space:]]*SHA256: //p' | head -1 | tr -d ':' | tr 'A-F' 'a-f'
}

signed() {
  dir=$1
  if [ -z "${ANDROID_KEYSTORE:-}" ]; then
    echo "A release needs the release key: the repository's ANDROID_KEYSTORE secret." >&2
    exit 1
  fi
  store=$(mktemp)
  trap 'rm -f "$store"' EXIT
  printf '%s' "$ANDROID_KEYSTORE" | base64 -d > "$store"
  want=$(keytool -list -v -keystore "$store" -storepass:env ANDROID_KEYSTORE_PASSWORD -alias "$ANDROID_KEY_ALIAS" | digest)
  [ -n "$want" ] || { echo "The release key's certificate couldn't be read." >&2; exit 1; }
  apksigner=$(printf '%s\n' "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -1)
  checked=0
  for apk in "$dir"/*.apk; do
    [ -e "$apk" ] || continue
    checked=$((checked + 1))
    said=$("$apksigner" verify --print-certs "$apk")
    # "Signer #1 certificate SHA-256 digest: …", or per scheme ("V2 Signer:
    # certificate SHA-256 digest: …") as newer apksigners say it.
    got=$(printf '%s\n' "$said" | grep -v '^Source Stamp' | sed -n 's/^.*[Ss]igner.*certificate SHA-256 digest: //p' | sort -u)
    if [ "$got" != "$want" ]; then
      echo "$(basename "$apk") isn't signed with the release key alone: its certificates are" >&2
      echo "${got:-(none)}, the key's is $want. apksigner says:" >&2
      printf '%s\n' "$said" >&2
      exit 1
    fi
  done
  for bundle in "$dir"/*.aab; do
    [ -e "$bundle" ] || continue
    checked=$((checked + 1))
    jarsigner -verify "$bundle" | grep -q '^jar verified' || { echo "$(basename "$bundle") isn't signed." >&2; exit 1; }
    got=$(keytool -printcert -jarfile "$bundle" | digest)
    if [ "$got" != "$want" ]; then
      echo "$(basename "$bundle") isn't signed with the release key: its certificate is ${got:-(none)}, the key's is $want." >&2
      exit 1
    fi
  done
  [ "$checked" -gt 0 ] || { echo "There's nothing for Android in $dir." >&2; exit 1; }
  echo "Signed with the release key ($want): $checked files."
}

case ${1:-} in
  fingerprint) fingerprint ;;
  check) check ;;
  find) find_run "$2" ;;
  expect) expect "$2" "$3" ;;
  signed) signed "$2" ;;
  *)
    sed -n '2,21p' "$0" >&2
    exit 2
    ;;
esac

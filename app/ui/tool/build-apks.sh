#!/bin/sh
# Builds a release for Android into build/apks: an APK per kind of processor
# (arm64-v8a for today's phones, armeabi-v7a for old ones, x86_64 for
# emulators and a few tablets), a universal one that has all three, and the
# bundle Google Play takes (.aab).
#
#   tool/build-apks.sh [version]     the version defaults to the repository's VERSION
#
# Signed with the release key when android/key.properties names one
# (android/app/build.gradle.kts), with the debug key otherwise.
#
# The APKs check GitHub for newer ones when asked (This device, Check for
# updates), pre-releases too when they're from one (UPDATES=github; pre and
# stable, as older ones were built, say which at build time). The bundle
# doesn't check: Google Play updates the app.
set -eu
cd "$(dirname "$0")/.."
version=${1:-$(cat ../../VERSION)}
# 0.7.6 is 7006: it grows with every release, and is the same in every APK of one.
code=$(echo "$version" | awk -F. '{ print $1 * 1000000 + $2 * 1000 + $3 }')
out=build/apks
rm -rf "$out"
mkdir -p "$out"

updates=${UPDATES:-github}

build() {
  flutter build apk --release --build-name="$version" --build-number="$code" --dart-define=APP_VERSION="$version" \
    --dart-define=UPDATES="$updates" --android-project-arg=force-version-code-ignoring-abi=true "$@"
}

build --split-per-abi --target-platform android-arm,android-arm64,android-x64
for abi in arm64-v8a armeabi-v7a x86_64; do
  cp "build/app/outputs/flutter-apk/app-$abi-release.apk" "$out/yourfile.here-$version-android-$abi.apk"
done
build --target-platform android-arm,android-arm64,android-x64
cp build/app/outputs/flutter-apk/app-release.apk "$out/yourfile.here-$version-android-universal.apk"
flutter build appbundle --release --build-name="$version" --build-number="$code" --dart-define=APP_VERSION="$version" \
  --target-platform android-arm,android-arm64,android-x64
cp build/app/outputs/bundle/release/app-release.aab "$out/yourfile.here-$version-android.aab"
ls -l "$out"

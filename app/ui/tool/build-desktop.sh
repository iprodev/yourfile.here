#!/bin/sh
# Builds the app for the computer this runs on into build/desktop, packed as
# a release has it:
#
#   yourfile.here-<version>-linux-x64.tar.gz    unpack it, then run yourfile.here/yourfile
#   yourfile.here-<version>-windows-x64.zip     unpack it, then run yourfile.here\yourfile.exe
#   yourfile.here-<version>-macos.zip           yourfile.here.app, for both kinds of Mac
#
#   tool/build-desktop.sh [version]     the version defaults to the repository's VERSION
#
# What was built stays beside the archive (build/desktop/yourfile.here, or
# yourfile.here.app), to start it where it is.
#
# The app checks GitHub for a newer one when asked (This device, Check for
# updates): UPDATES=pre makes it see pre-releases too. NAMED names the
# archive something other than the version (a build between releases: dev).
#
# None of them is signed with a developer's certificate: Windows and macOS
# ask before they open one the first time.
set -eu
cd "$(dirname "$0")/.."
version=${1:-$(cat ../../VERSION)}
named=${NAMED:-$version}
updates=${UPDATES:-stable}
# The numbers alone: the systems' own version fields take nothing after them.
numbers=${version%%-*}
out=build/desktop
rm -rf "$out"
mkdir -p "$out"

# VERBOSE=1 has Flutter say everything it does (what a build that failed on
# another system's machine is read from).
build() {
  flutter build "$1" --release --build-name="$numbers" --dart-define=APP_VERSION="$version" \
    --dart-define=UPDATES="$updates" ${VERBOSE:+-v}
}

case $(uname -s) in
  Linux)
    case $(uname -m) in
      x86_64) arch=x64 ;;
      aarch64) arch=arm64 ;;
      *) echo "The app isn't built for this kind of processor." >&2; exit 1 ;;
    esac
    build linux
    cp -R "build/linux/$arch/release/bundle" "$out/yourfile.here"
    tar -C "$out" -czf "$out/yourfile.here-$named-linux-$arch.tar.gz" yourfile.here
    ;;
  Darwin)
    build macos
    cp -R build/macos/Build/Products/Release/yourfile.here.app "$out/yourfile.here.app"
    ditto -c -k --sequesterRsrc --keepParent "$out/yourfile.here.app" "$out/yourfile.here-$named-macos.zip"
    ;;
  MINGW* | MSYS* | CYGWIN*)
    build windows
    cp -R build/windows/x64/runner/Release "$out/yourfile.here"
    # What Visual C++ programs need to start, for a computer that doesn't have it.
    for dll in msvcp140.dll vcruntime140.dll vcruntime140_1.dll; do
      if [ -f "/c/Windows/System32/$dll" ]; then cp "/c/Windows/System32/$dll" "$out/yourfile.here/"; fi
    done
    powershell -NoProfile -Command \
      "Compress-Archive -Path '$out/yourfile.here' -DestinationPath '$out/yourfile.here-$named-windows-x64.zip'"
    ;;
  *)
    echo "The app isn't built for this system." >&2
    exit 1
    ;;
esac
ls -l "$out"

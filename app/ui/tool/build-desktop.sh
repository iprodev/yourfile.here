#!/bin/sh
# Builds the app for the computer this runs on into build/desktop, as a
# release has it:
#
#   yourfile.here-<version>-windows-x64-setup.exe     the setup program, for Windows on
#   yourfile.here-<version>-windows-arm64-setup.exe   Intel/AMD or on Arm (built on that kind)
#   yourfile.here-<version>-macos.dmg                 yourfile.here.app to drag into Applications,
#                                                     for both kinds of Mac
#   yourfile.here-<version>-linux-x64.tar.gz          a folder to unpack, then run yourfile.here/yourfile,
#   yourfile.here-<version>-linux-x64.deb             a package, and one file to run (with
#   yourfile.here-<version>-linux-x64.AppImage        APPIMAGETOOL; tool/package-linux.sh), for
#                                                     Linux on Intel/AMD, or arm64 on Arm (built
#                                                     on that kind)
#
#   tool/build-desktop.sh [version]     the version defaults to the repository's VERSION
#
# What was built stays beside it (build/desktop/yourfile.here, or
# yourfile.here.app), to start it where it is. The setup program is made
# with Inno Setup 6 (iscc), from windows/installer.iss.
#
# The app checks GitHub for a newer one when asked (This device, Check for
# updates), pre-releases too when it's from one (UPDATES=github; pre and
# stable, as older ones were built, say which at build time). NAMED names the
# files something other than the version.
#
# None of them is signed with a developer's certificate: Windows and macOS
# ask before they open one the first time.
set -eu
cd "$(dirname "$0")/.."
version=${1:-$(cat ../../VERSION)}
named=${NAMED:-$version}
updates=${UPDATES:-github}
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
    tool/package-linux.sh "$out/yourfile.here" "$version" "$arch" "$out/yourfile.here-$named-linux-$arch"
    ;;
  Darwin)
    build macos
    cp -R build/macos/Build/Products/Release/yourfile.here.app "$out/yourfile.here.app"
    # The disk image: the app, and a way to Applications to drag it to.
    staging=$(mktemp -d)
    cp -R "$out/yourfile.here.app" "$staging/"
    ln -s /Applications "$staging/Applications"
    hdiutil create -volname yourfile.here -srcfolder "$staging" -fs HFS+ -format UDZO -ov \
      "$out/yourfile.here-$named-macos.dmg"
    rm -rf "$staging"
    ;;
  MINGW* | MSYS* | CYGWIN*)
    build windows
    # Flutter builds for the kind of processor it runs on.
    if [ -d build/windows/arm64/runner/Release ]; then arch=arm64; else arch=x64; fi
    cp -R "build/windows/$arch/runner/Release" "$out/yourfile.here"
    # What Visual C++ programs need to start, for a computer that doesn't have it.
    for dll in msvcp140.dll vcruntime140.dll vcruntime140_1.dll; do
      if [ -f "/c/Windows/System32/$dll" ]; then cp "/c/Windows/System32/$dll" "$out/yourfile.here/"; fi
    done
    iscc=$(command -v iscc || command -v ISCC || true)
    for found in "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" "/c/Program Files/Inno Setup 6/ISCC.exe"; do
      if [ -z "$iscc" ] && [ -f "$found" ]; then iscc=$found; fi
    done
    if [ -z "$iscc" ]; then
      echo "Inno Setup 6 (iscc) makes the setup program: https://jrsoftware.org/isdl.php" >&2
      exit 1
    fi
    # Git's shell turns arguments that start with / into paths; these are switches.
    payload=$(cygpath -w "$PWD/$out/yourfile.here")
    into=$(cygpath -w "$PWD/$out")
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' "$iscc" "/DAppVersion=$version" "/DVersionNumbers=$numbers" \
      "/DArch=$arch" "/DPayload=$payload" "/DOutputDir=$into" \
      "/DOutputName=yourfile.here-$named-windows-$arch-setup" "$(cygpath -w "$PWD/windows/installer.iss")"
    ;;
  *)
    echo "The app isn't built for this system." >&2
    exit 1
    ;;
esac
ls -l "$out"

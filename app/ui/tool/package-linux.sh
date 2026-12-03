#!/bin/sh
# Packs the Linux app (the bundle `flutter build linux` makes) the two ways
# Linux computers install programs, beside the folder to unpack:
#
#   <out>.deb        for Debian, Ubuntu and the systems made from them: the app
#                    in /opt/yourfile.here, yourfile.here on the PATH, and its
#                    entry and icon in the system's menu
#   <out>.AppImage   one file that runs on most Linux computers; made with
#                    appimagetool, when APPIMAGETOOL says where it is
#
#   tool/package-linux.sh <bundle> <version> <x64|arm64> <out>
#
# Each is made only where its tool is (dpkg-deb, appimagetool): it says
# which it left out. The release and the App workflow have both.
set -eu
cd "$(dirname "$0")/.."
bundle=$1
version=$2
arch=$3
out=$4

case $arch in
  x64) deb_arch=amd64 image_arch=x86_64 ;;
  arm64) deb_arch=arm64 image_arch=aarch64 ;;
  *) echo "No package for $arch." >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The app's entry in the menu: the same for both.
entry() {
  cat <<'EOF'
[Desktop Entry]
Type=Application
Name=yourfile.here
GenericName=File transfer
Comment=Send files to your other devices, nearby or by link
Exec=yourfile.here %F
Icon=app.yourfile.here
Terminal=false
Categories=Network;FileTransfer;
Keywords=send;share;transfer;nearby;files;
StartupWMClass=app.yourfile.here
EOF
}

# Debian's version order: what follows the numbers (a build between
# releases: dev) comes before the release itself.
numbers=${version%%-*}
case $version in
  *-*) deb_version="$numbers~${version#*-}" ;;
  *) deb_version=$numbers ;;
esac

if command -v dpkg-deb >/dev/null; then
  root="$work/deb"
  mkdir -p "$root/DEBIAN" "$root/opt" "$root/usr/bin" "$root/usr/share/applications" \
    "$root/usr/share/icons/hicolor/256x256/apps"
  cp -R "$bundle" "$root/opt/yourfile.here"
  ln -s /opt/yourfile.here/yourfile "$root/usr/bin/yourfile.here"
  entry > "$root/usr/share/applications/app.yourfile.here.desktop"
  cp linux/runner/icon.png "$root/usr/share/icons/hicolor/256x256/apps/app.yourfile.here.png"
  chmod -R u=rwX,go=rX "$root"
  size=$(du -sk "$root/opt" "$root/usr" | awk '{ total += $1 } END { print total }')
  # GTK 3 brings what else the window needs; the core needs a C library
  # from 2021 on (glibc 2.34: Debian 12, Ubuntu 22.04).
  cat > "$root/DEBIAN/control" <<EOF
Package: yourfile.here
Version: $deb_version
Architecture: $deb_arch
Maintainer: iProDev <1952944+iprodev@users.noreply.github.com>
Installed-Size: $size
Depends: libgtk-3-0t64 | libgtk-3-0, libstdc++6, libc6 (>= 2.34)
Section: net
Priority: optional
Homepage: https://yourfile.here
Description: Send files to your other devices
 Files and texts go straight from one device to another, encrypted: to the
 devices around you, or with a link that opens anywhere.
EOF
  dpkg-deb --root-owner-group -Zxz --build "$root" "$out.deb"
else
  echo "No dpkg-deb here: no .deb." >&2
fi

if [ -n "${APPIMAGETOOL:-}" ]; then
  dir="$work/yourfile.here.AppDir"
  mkdir -p "$dir/usr/lib" "$dir/usr/share/applications" "$dir/usr/share/icons/hicolor/256x256/apps"
  cp -R "$bundle" "$dir/usr/lib/yourfile.here"
  # What the AppImage runs: the app, from wherever the AppImage put it.
  cat > "$dir/AppRun" <<'EOF'
#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
exec "$here/usr/lib/yourfile.here/yourfile" "$@"
EOF
  chmod 755 "$dir/AppRun"
  entry > "$dir/app.yourfile.here.desktop"
  cp "$dir/app.yourfile.here.desktop" "$dir/usr/share/applications/"
  cp linux/runner/icon.png "$dir/app.yourfile.here.png"
  cp linux/runner/icon.png "$dir/usr/share/icons/hicolor/256x256/apps/app.yourfile.here.png"
  ln -s app.yourfile.here.png "$dir/.DirIcon"
  chmod -R u=rwX,go=rX "$dir"
  ARCH=$image_arch "$APPIMAGETOOL" --no-appstream "$dir" "$out.AppImage"
else
  echo "No APPIMAGETOOL given: no AppImage." >&2
fi

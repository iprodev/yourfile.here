#!/bin/sh
# Builds the command-line app for other computers too, into target/cli, with
# the names a release gives them:
#
#   yourfile.here-cli-<version>-linux-x64.tar.gz      Linux, one static program that
#   yourfile.here-cli-<version>-linux-arm64.tar.gz    needs nothing else: Intel/AMD, 64-bit
#   yourfile.here-cli-<version>-linux-armv7.tar.gz    Arm (a Raspberry Pi with a 64-bit
#   yourfile.here-cli-<version>-linux-riscv64.tar.gz  system, Arm servers), 32-bit Arm (one
#                                                     with a 32-bit system, older NAS), RISC-V
#   yourfile.here-cli-<version>-macos.tar.gz          both kinds of Mac, in one program
#   yourfile.here-cli-<version>-windows-x64.exe       Windows on Intel/AMD,
#   yourfile.here-cli-<version>-windows-arm64.exe     and on Arm
#
#   tool/build-cli.sh linux|macos|windows [version]
#
# Linux's are built with cargo-zigbuild (zig as each kind's C compiler and
# linker), on any Linux; the others on their own system, with its tools.
# `yourfile-cli --version` says the version.
set -eu
cd "$(dirname "$0")/.."
system=$1
version=${2:-$(cat ../VERSION)}
out=target/cli
rm -rf "$out"
mkdir -p "$out"
export YOURFILE_VERSION="$version"

# A .tar.gz with the program in it, as yourfile-cli.
pack() {
  staging=$(mktemp -d)
  cp "$1" "$staging/yourfile-cli"
  chmod 755 "$staging/yourfile-cli"
  tar -C "$staging" -czf "$out/yourfile.here-cli-$version-$2.tar.gz" yourfile-cli
  rm -rf "$staging"
}

case $system in
  linux)
    kinds="x86_64-unknown-linux-musl:x64 aarch64-unknown-linux-musl:arm64
      armv7-unknown-linux-musleabihf:armv7 riscv64gc-unknown-linux-musl:riscv64"
    for kind in $kinds; do rustup target add "${kind%%:*}"; done
    for kind in $kinds; do
      target=${kind%%:*}
      cargo zigbuild --locked --release -p yourfile-cli --target "$target"
      pack "target/$target/release/yourfile-cli" "linux-${kind#*:}"
    done
    ;;
  macos)
    for target in aarch64-apple-darwin x86_64-apple-darwin; do
      rustup target add "$target"
      cargo build --locked --release -p yourfile-cli --target "$target"
    done
    lipo -create -output target/yourfile-cli-macos \
      target/aarch64-apple-darwin/release/yourfile-cli target/x86_64-apple-darwin/release/yourfile-cli
    pack target/yourfile-cli-macos macos
    ;;
  windows)
    for kind in x86_64-pc-windows-msvc:x64 aarch64-pc-windows-msvc:arm64; do
      target=${kind%%:*}
      rustup target add "$target"
      cargo build --locked --release -p yourfile-cli --target "$target"
      cp "target/$target/release/yourfile-cli.exe" "$out/yourfile.here-cli-$version-windows-${kind#*:}.exe"
    done
    ;;
  *)
    echo "Which system: linux, macos or windows." >&2
    exit 2
    ;;
esac
ls -l "$out"

#!/bin/sh
# Checks that a built yourfile.here.app runs on both kinds of Mac, Apple
# silicon (arm64) and Intel (x86_64): the app itself and its core. Whichever
# kind of Mac it was built on, both have to be in it.
#
#   tool/both-macs.sh path/to/yourfile.here.app
set -eu
app=$1
list=$(mktemp)
trap 'rm -f "$list"' EXIT
find "$app/Contents" -type f \( -name yourfile.here -o -name rust_lib_yourfile \) > "$list"
found=0
while IFS= read -r file; do
  kinds=$(lipo -archs "$file")
  echo "$file: $kinds"
  case " $kinds " in *" arm64 "*) ;; *) echo "It isn't built for Apple silicon: $file" >&2; exit 1 ;; esac
  case " $kinds " in *" x86_64 "*) ;; *) echo "It isn't built for Intel: $file" >&2; exit 1 ;; esac
  found=$((found + 1))
done < "$list"
[ "$found" -ge 2 ] || { echo "Found $found of its two programs (the app and its core)." >&2; exit 1; }

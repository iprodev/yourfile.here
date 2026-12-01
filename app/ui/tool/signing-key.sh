#!/bin/sh
# For the workflows: puts the release key where the build looks for it
# (android/key.properties), from the repository's secrets in the environment:
#
#   ANDROID_KEYSTORE            the keystore file, in base64
#   ANDROID_KEYSTORE_PASSWORD   its password
#   ANDROID_KEY_ALIAS           the key's name in it
#   ANDROID_KEY_PASSWORD        the key's password (the keystore's, if left out)
#
# Without them it does nothing, and the build signs with the debug key. Prints
# signed=true or signed=false, for a step's output. Nothing it writes is in
# the repository's folder but key.properties, which is never committed.
set -eu
cd "$(dirname "$0")/.."
if [ -z "${ANDROID_KEYSTORE:-}" ]; then
  echo "signed=false"
  exit 0
fi
store=${RUNNER_TEMP:-${TMPDIR:-/tmp}}/yourfile-release.jks
umask 077
echo "$ANDROID_KEYSTORE" | base64 -d > "$store"
cat > android/key.properties <<END
storeFile=$store
storePassword=$ANDROID_KEYSTORE_PASSWORD
keyAlias=$ANDROID_KEY_ALIAS
keyPassword=${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}
END
echo "signed=true"

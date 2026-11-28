#!/bin/bash
#
# Starts coturn with one extra rule: relaying to this container's own address
# is allowed.
#
# When both browsers use the relay, each one's peer is the other's relay
# address on this server. coturn maps that public address back to the
# container's private address (172.x), which turnserver.conf denies along with
# all other private ranges, so relay-to-relay transfers failed. Allowing just
# this one address fixes that; nothing else runs on the TURN container's
# network, so it opens no way into anything else.

usable() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && "$1" != 127.* ]]; }

self=$(hostname -i 2>/dev/null | cut -d' ' -f1)
if ! usable "$self"; then
  self=""
  # No hostname command, or it gave a loopback address: Docker lists the
  # container's address in /etc/hosts.
  while read -r ip name _; do
    if [[ "$name" == "$HOSTNAME" ]]; then self=$ip; break; fi
  done </etc/hosts
fi

if usable "$self"; then
  exec turnserver "$@" --allowed-peer-ip="$self"
fi
echo "turn-entrypoint: couldn't find this container's address; transfers where both sides need the relay will fail" >&2
exec turnserver "$@"

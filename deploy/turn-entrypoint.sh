#!/bin/bash
#
# Starts coturn. docker-compose.yml runs this as root, with NET_ADMIN, only to
# set up a queue on this container's own network interface; coturn itself
# then runs as nobody, with no capabilities.
#
# Bandwidth. Everything the relay sends leaves through this container's
# interface. A queue there holds it to TURN_BANDWIDTH Mbit/s and shares that
# fairly between connections (fq_codel), so a fast connection gets its full
# speed when the relay isn't busy, and the relay never takes more than its
# share of the server's connection. Packets wait in the queue instead of being
# dropped: coturn's own limits drop them, and a transfer then slows to about
# half the limit. TURN_MAX_BPS caps one relay session (bytes per second).
#
# If the queue can't be set up, coturn's own limits are used instead: the
# total becomes --bps-capacity, and each session reserves TURN_FALLBACK_MAX_BPS
# of it when it starts (by default a 32nd, so 32 sessions at once); when it's
# all reserved, coturn refuses new sessions (486). With the queue, sessions
# reserve nothing.
#
# Secret. The app signs each credential with TURN_SECRET, and coturn checks
# it with the same secret. On coturn's command line anyone on the host could
# read it with ps, so it comes in the environment and goes into a copy of
# turnserver.conf on this container's own /tmp, readable only by the user
# coturn runs as, and is gone from the environment before coturn starts.
#
# Peers. When both browsers use the relay, each one's peer is the other's
# relay address on this server. coturn maps that public address back to the
# container's private address (172.x), which turnserver.conf denies along with
# all other private ranges. Allowing just this one address makes those
# transfers work; nothing else runs on the TURN container's network, so it
# opens no way into anything else.
#
# Lanes. On a slow path a transfer opens up to seven more connections beside
# its first ("lanes"; see ARCHITECTURE.md), and when the first goes through the
# relay, so do the lanes: through a second coturn on TURN_LANE_PORT, with
# relay ports of its own (TURN_LANE_MIN_PORT-TURN_LANE_MAX_PORT), so lanes
# never take the ports the first connections need. Both coturns send through
# this container's one queue, so together they still stay within
# TURN_BANDWIDTH. Without the queue the lanes' relay isn't started: coturn's
# own limits would give it a total of its own, on top of the first one's.
# Both run as nobody under this script (also nobody by then), which stops the
# container if the first coturn stops, and starts the lanes' one again if it
# does.

set -u

config=/etc/coturn/turnserver.conf
if [[ -n "${TURN_SECRET:-}" ]]; then
  if [[ ! "$TURN_SECRET" =~ ^[[:graph:]]+$ ]]; then
    echo "turn-entrypoint: TURN_SECRET must be a single word, without spaces" >&2
    exit 1
  fi
  # The secret reaches the copy through a pipe, never a command line.
  write='umask 077; { cat /etc/coturn/turnserver.conf; printf "\nstatic-auth-secret=%s\n" "$(cat)"; } >/tmp/turnserver.conf'
  if [[ $EUID -eq 0 ]]; then
    printf '%s' "$TURN_SECRET" | setpriv --reuid=nobody --regid=nogroup --clear-groups sh -c "$write"
  else
    printf '%s' "$TURN_SECRET" | sh -c "$write"
  fi || {
    echo "turn-entrypoint: couldn't write coturn's settings to /tmp" >&2
    exit 1
  }
  config=/tmp/turnserver.conf
  unset TURN_SECRET
fi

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
peers=()
if usable "$self"; then
  peers=(--allowed-peer-ip="$self")
else
  echo "turn-entrypoint: couldn't find this container's address; transfers where both sides need the relay will fail" >&2
fi

# shape RATE: queue everything leaving through the default route's interface
# to RATE Mbit/s, shared between connections by fq_codel (or sfq, on a kernel
# without it). Prints what it set up.
shape() {
  local dev fair
  [[ $EUID -eq 0 ]] && command -v tc >/dev/null || return 1
  dev=$(ip -o route show default 2>/dev/null | awk '{print $5; exit}')
  [[ -n "$dev" ]] || return 1
  if ! tc qdisc replace dev "$dev" root handle 1: htb default 10 ||
    ! tc class replace dev "$dev" parent 1: classid 1:10 htb rate "$1mbit" ceil "$1mbit" burst 1mb cburst 1mb quantum 60000; then
    tc qdisc del dev "$dev" root 2>/dev/null
    return 1
  fi
  for fair in fq_codel sfq; do
    if tc qdisc replace dev "$dev" parent 1:10 handle 10: "$fair" 2>/dev/null; then
      echo "$dev, shared by $fair"
      return 0
    fi
  done
  echo "$dev, first come first served (this kernel has neither fq_codel nor sfq)"
}

rate=${TURN_BANDWIDTH:-800}
session=${TURN_MAX_BPS:-25000000}
fallback=${TURN_FALLBACK_MAX_BPS:-}
[[ "$rate" =~ ^[0-9]+$ ]] || rate=800
[[ "$session" =~ ^[0-9]+$ ]] || session=25000000
[[ "$fallback" =~ ^[1-9][0-9]*$ ]] || fallback=$((rate * 125000 / 32))
limits=(--max-bps="$session")
queued=1
if ((rate > 0)); then
  if dev=$(shape "$rate" 2>/dev/null); then
    echo "turn-entrypoint: relay traffic queued to $rate Mbit/s on $dev"
  else
    queued=0
    limits=(--max-bps="$fallback" --bps-capacity=$((rate * 125000)))
    echo "turn-entrypoint: couldn't set up the queue; using coturn's own limits instead ($fallback bytes/s per session, $rate Mbit/s in total, $((rate * 125000 / fallback)) sessions at once)" >&2
  fi
fi

main=(-c "$config" "$@" "${limits[@]}" "${peers[@]}")

lanes=()
lane_port=${TURN_LANE_PORT:-3479}
lane_min=${TURN_LANE_MIN_PORT:-}
lane_max=${TURN_LANE_MAX_PORT:-}
# Relay sessions one network may hold on the lanes' relay: three transfers'
# worth of lanes at once (see user-quota in turnserver.conf).
lane_quota=${TURN_LANE_USER_QUOTA:-21}
numbers() { local v; for v in "$@"; do [[ "$v" =~ ^[0-9]{1,5}$ ]] || return 1; done; }
if [[ -n "$lane_min$lane_max" ]]; then
  if ! numbers "$lane_port" "$lane_min" "$lane_max" "$lane_quota" || ((lane_min > lane_max || lane_max > 65535)); then
    echo "turn-entrypoint: TURN_LANE_PORT, TURN_LANE_MIN_PORT, TURN_LANE_MAX_PORT and TURN_LANE_USER_QUOTA must be numbers, and the range in order; the lanes' relay is off" >&2
  elif ((!queued)); then
    echo "turn-entrypoint: without the queue the lanes' relay would add to the total, so it's off; transfers use one connection" >&2
  else
    # The same settings, but its own port and relay ports, and no TCP.
    shared=()
    for a in "$@"; do
      case $a in --min-port=* | --max-port=* | --listening-port=*) ;; *) shared+=("$a") ;; esac
    done
    lanes=(-c "$config" "${shared[@]}" --listening-port="$lane_port" --no-tcp
      --min-port="$lane_min" --max-port="$lane_max"
      --user-quota="$lane_quota" --total-quota=$((lane_max - lane_min + 1))
      --pidfile=/tmp/turnserver-lanes.pid "${limits[@]}" "${peers[@]}")
    echo "turn-entrypoint: lanes' relay on port $lane_port, relay ports $lane_min-$lane_max"
  fi
fi

if ((${#lanes[@]} == 0)); then
  if [[ $EUID -eq 0 ]]; then
    exec setpriv --reuid=nobody --regid=nogroup --clear-groups turnserver "${main[@]}"
  fi
  exec turnserver "${main[@]}"
fi

# supervise MAIN_ARGS... -- LANE_ARGS...: runs both coturns, and exits with
# the first one; the lanes' one is started again 5 s after it stops. Its log
# lines start with "lanes: ".
supervise() {
  local first=() second=() m l code
  while (($#)) && [[ $1 != -- ]]; do first+=("$1"); shift; done
  shift
  second=("$@")
  trap 'kill "$m" "$l" 2>/dev/null; wait; exit 0' TERM INT
  turnserver "${first[@]}" & m=$!
  turnserver "${second[@]}" > >(exec sed -u 's/^/lanes: /') 2>&1 & l=$!
  while :; do
    wait -n
    if ! kill -0 "$m" 2>/dev/null; then
      wait "$m"; code=$?
      kill "$l" 2>/dev/null; wait
      exit "$code"
    fi
    if ! kill -0 "$l" 2>/dev/null; then
      echo "turn-entrypoint: the lanes' relay stopped; starting it again in 5 s" >&2
      sleep 5
      turnserver "${second[@]}" > >(exec sed -u 's/^/lanes: /') 2>&1 & l=$!
    fi
  done
}
export -f supervise
# shellcheck disable=SC2016 # "$@" is for the inner bash
if [[ $EUID -eq 0 ]]; then
  exec setpriv --reuid=nobody --regid=nogroup --clear-groups bash -c 'supervise "$@"' supervise "${main[@]}" -- "${lanes[@]}"
fi
exec bash -c 'supervise "$@"' supervise "${main[@]}" -- "${lanes[@]}"

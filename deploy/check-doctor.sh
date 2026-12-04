#!/usr/bin/env bash
#
# Runs doctor's checks of what the app gives devices (../yourfile: app_config,
# app_relay_checks, app_p2p_check) against the app built from this commit, set
# up as an install sets it up (docker-compose.yml) and set up wrong in the ways
# doctor has to notice. CI runs it with the image it builds; locally, the
# program from `make build` works too:
#
#   deploy/check-doctor.sh yourfile-here:test     an image (Docker)
#   deploy/check-doctor.sh bin/yourfile-here      the program
#
# It needs python3 and curl, as doctor does on a server.
set -euo pipefail

SERVER=${1:?give an image or the program to check}
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../yourfile
source "$HERE/../yourfile"
trap - ERR

failures=0
found=()
ok() { :; }
note() { found+=("note: $*"); }
problem() { found+=("problem: $1"); }

free_port() { python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }

# start PORT VAR=VALUE...: the app, set up as given (a later VAR= in place of
# an earlier one), answering on 127.0.0.1:PORT
start() {
  local port=$1; shift
  local -A setting=()
  local order=() pair
  for pair in "$@"; do
    [[ -v "setting[${pair%%=*}]" ]] || order+=("${pair%%=*}")
    setting[${pair%%=*}]=${pair#*=}
  done
  local name environment=()
  for name in "${order[@]}"; do environment+=("$name=${setting[$name]}"); done
  if [[ -x "$SERVER" ]]; then
    env "${environment[@]}" ADDR="127.0.0.1:$port" "$SERVER" >/dev/null 2>&1 &
    RUNNING=$!
  else
    local args=()
    for pair in "${environment[@]}"; do args+=(-e "$pair"); done
    RUNNING=$(docker run -d --rm --read-only -p "127.0.0.1:$port:8080" "${args[@]}" "$SERVER")
  fi
  local i
  for ((i = 0; i < 50; i++)); do
    curl --noproxy '*' -fs --max-time 1 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  echo "the app didn't start: $*" >&2
  stop
  exit 1
}

stop() {
  if [[ -x "$SERVER" ]]; then kill "$RUNNING" 2>/dev/null || true; wait "$RUNNING" 2>/dev/null || true
  else docker rm -f "$RUNNING" >/dev/null 2>&1 || true
  fi
}

# How many nearby devices the app has (it says to a request from this machine).
nearby_devices() {
  curl --noproxy '*' -fs --max-time 2 "http://127.0.0.1:$1/healthz" | python3 -c 'import json, sys; print(json.load(sys.stdin).get("nearby_devices", "?"))'
}

# scenario NAME LANES P2P EXPECTED... -- VAR=VALUE...: doctor finds exactly the
# problems EXPECTED (parts of their messages), nothing else.
scenario() {
  local name=$1 lanes=$2 p2p=$3; shift 3
  local expected=()
  while [[ $1 != -- ]]; do expected+=("$1"); shift; done
  shift
  local port given i left
  port=$(free_port)
  start "$port" "$@"
  given=$(app_config "$port")
  found=()
  app_relay_checks "$given" "$lanes"
  if ((p2p)); then app_p2p_check "$given"; fi
  # The nearby session doctor opened is gone again.
  for ((i = 0; i < 25; i++)); do
    left=$(nearby_devices "$port")
    [[ "$left" == 0 ]] && break
    sleep 0.2
  done
  stop
  local wrong=0 want got matched
  if [[ "$left" != 0 ]]; then
    echo "  ✘ $name: doctor left a nearby session behind ($left)"
    wrong=1
  fi
  if [[ "$(answer_of session "$given")" != ok && "$(answer_of answered "$given")" == yes ]]; then
    echo "  ✘ $name: doctor couldn't open a nearby session ($(tr '\n' ' ' <<<"$given"))"
    wrong=1
  fi
  for want in "${expected[@]}"; do
    matched=0
    for got in "${found[@]}"; do [[ "$got" == *"$want"* ]] && matched=1; done
    ((matched)) || { echo "  ✘ $name: doctor didn't say \"$want\""; wrong=1; }
  done
  if ((${#found[@]} != ${#expected[@]})); then
    echo "  ✘ $name: doctor said ${#found[@]} thing(s) where ${#expected[@]} were expected:"
    for got in "${found[@]}"; do echo "      $got"; done
    wrong=1
  fi
  if grep -qi 'credential=\|"credential"\|username=' <<<"$given"; then
    echo "  ✘ $name: doctor's answer has credentials in it"
    wrong=1
  fi
  if ((wrong)); then failures=$((failures + 1)); else echo "  ok  $name"; fi
}

# As docker-compose.yml sets the app up (and `yourfile p2p` with the relay for apps on).
INSTALLED=(
  CLIENT_IP_HEADER=X-Real-IP
  'ICE_SERVERS=[{"urls":["stun:stun.cloudflare.com:3478"]}]'
  'TURN_URLS=turn:turn.example.test:3478?transport=udp,turn:turn.example.test:3478?transport=tcp'
  'TURN_LANE_URLS=turn:turn.example.test:3479?transport=udp'
  TURN_SECRET=check-doctor-secret
  TURN_TTL=1h
  P2P_RELAY_URLS=https://turn.example.test:3340
  P2P_RELAY_QUIC_PORT=7842
  P2P_RELAY_AUTH_TOKEN=check-doctor-token
)

echo "doctor's checks of the app ($SERVER)"
scenario "as installed: a device in nearby mode gets the relay and the lanes' relay, nobody else does" 1 1 \
  -- "${INSTALLED[@]}"
scenario "without the lanes' relay, doctor says so" 1 1 \
  "relay for transfers' extra connections" \
  -- "${INSTALLED[@]}" TURN_LANE_URLS=
scenario "without a relay at all, doctor says so" 1 1 \
  "doesn't say it has a relay" "relay's credentials" "relay for transfers' extra connections" \
  -- "${INSTALLED[@]}" TURN_URLS= TURN_LANE_URLS=
scenario "with the relay for apps off but expected, doctor says so" 1 1 \
  "doesn't tell apps about the relay for apps" \
  -- "${INSTALLED[@]}" P2P_RELAY_URLS=
# Not answering at all is doctor's "The app isn't answering": nothing more here.
given=$(app_config "$(free_port)")
found=()
app_relay_checks "$given" 1
app_p2p_check "$given"
if [[ "$(answer_of answered "$given")" == no && ${#found[@]} == 0 ]]; then
  echo "  ok  an app that doesn't answer adds nothing to doctor's own \"isn't answering\""
else
  echo "  ✘ an app that doesn't answer: ${found[*]:-} ($(tr '\n' ' ' <<<"$given"))"
  failures=$((failures + 1))
fi

if ((failures)); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "  all of doctor's checks of the app passed"

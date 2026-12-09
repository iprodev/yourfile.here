#!/usr/bin/env bash
#
# Checks that this project's build cache is cleaned (../yourfile: "build
# cache") without touching anyone else's: with another project's cache in
# Docker's built-in builder and in a builder of that project's own, and an old
# image of that project, it
#
#   1. builds this project's images twice, as install and update do: each
#      build keeps only its own cache, and this project's builder is nobody
#      else's default (nor in their list of builders);
#   2. leaves an older build's cache and image behind, as a version before the
#      trimming did, and runs `clean`: it says what it would remove and
#      changes nothing; with --yes it removes that, and keeps the newest
#      build's cache;
#   3. builds again, as the next update does, and the app in the image answers;
#   4. removes the builder, as uninstall does.
#
# Throughout, the other project's cache and image are all still there. CI
# runs it on a runner of its own; it needs Docker with buildx, curl, python3
# and the network (BuildKit's image and the base images):
#
#   deploy/check-clean.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../yourfile
source "$HERE/../yourfile"
trap - ERR
need_root() { :; }

ENV_FILE=$(mktemp)
OTHER=$(mktemp -d)
OUT=$(mktemp)
VERSION_WAS=$(cat "$ROOT/VERSION")
APP_TEST=check-clean-app

cleanup() {
  printf '%s\n' "$VERSION_WAS" >"$ROOT/VERSION"
  docker rm -f "$APP_TEST" >/dev/null 2>&1 || true
  builder_remove
  docker buildx rm other-project >/dev/null 2>&1 || true
  docker image rm other-project:latest ${OTHER_OLD:+"$OTHER_OLD"} >/dev/null 2>&1 || true
  rm -rf "$ENV_FILE" "$OTHER" "$OUT"
}
trap cleanup EXIT
fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok  %s\n' "$*"; }

# What Docker's built-in builder holds (every project's shared cache), as the
# Engine API lists it: its records' ids.
shared_ids() {
  curl -fsS --unix-socket /var/run/docker.sock 'http://localhost/system/df?type=build-cache' |
    python3 -c 'import json, sys; print("\n".join(sorted(r["ID"] for r in json.load(sys.stdin).get("BuildCache") or [])))'
}
# A container builder's records: "id size" lines.
records_of() { # records_of CONTAINER
  docker exec "$1" buildctl du --format '{{json .}}' |
    python3 -c 'import json, sys; print("\n".join(sorted("%s %s" % (r["id"], r["size"]) for r in json.load(sys.stdin) or [])))'
}
ours() { records_of "$BUILDER_CONTAINER" | cut -d' ' -f1; }
# Every line of $1 is in $2.
all_in() { [[ -z "$(comm -23 <(sort <<<"$1") <(sort <<<"$2"))" ]]; }
other_unchanged() {
  all_in "$SHARED" "$(shared_ids)" || fail "a record of the shared cache is gone ($1)"
  [[ "$(records_of buildx_buildkit_other-project0)" == "$OTHER_RECORDS" ]] || fail "the other project's builder changed ($1)"
  ! ((KEEPS_OLD)) || docker image inspect "$OTHER_OLD" >/dev/null 2>&1 || fail "the other project's old image is gone ($1)"
}
version() { printf '%s\n' "$1" >"$ROOT/VERSION"; }

builder_remove # from an earlier run here

# ---- another project's cache and image ----
printf 'FROM alpine:3.21\nCOPY data /data\nRUN wc -c /data > /size\n' >"$OTHER/Dockerfile"
head -c 300000 /dev/urandom >"$OTHER/data"
docker build -q -t other-project:latest --label com.docker.compose.project=other-project "$OTHER" >/dev/null
# And with a builder of its own, as this project builds, twice: the image the
# second took the tag from is an old image of that project.
docker buildx create --name other-project --driver docker-container >/dev/null
head -c 300000 /dev/urandom >"$OTHER/data"
docker buildx build -q --builder other-project --load -t other-project:latest --label com.docker.compose.project=other-project "$OTHER" >/dev/null
OTHER_OLD=$(docker image inspect -f '{{.Id}}' other-project:latest)
head -c 300000 /dev/urandom >"$OTHER/data"
docker buildx build -q --builder other-project --load -t other-project:latest --label com.docker.compose.project=other-project "$OTHER" >/dev/null
# Docker's own image store keeps an image a newer one took the tag from;
# containerd's may not.
KEEPS_OLD=0
! docker image inspect "$OTHER_OLD" >/dev/null 2>&1 || KEEPS_OLD=1
# GitHub's runners keep them, so there the old images are checked too.
[[ -z "${CI:-}" ]] || ((KEEPS_OLD)) || fail "Docker here doesn't keep old images: they can't be checked"
SHARED=$(shared_ids)
OTHER_RECORDS=$(records_of buildx_buildkit_other-project0)
[[ -n "$SHARED" && -n "$OTHER_RECORDS" ]] || fail "no cache of the other project to compare"
pass "another project's cache: $(wc -l <<<"$SHARED") records in the shared builder, $(wc -l <<<"$OTHER_RECORDS") in its own builder$( ((KEEPS_OLD)) && echo ", and an old image")"

# ---- 1. two builds, as install and update do ----
version "$VERSION_WAS-check.1"
build_images
docker image inspect "$IMAGE" "$TURN_IMAGE" >/dev/null || fail "the images weren't built"
[[ "$(docker image inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$IMAGE")" == "$PROJECT" ]] || fail "the app's image has no project label"
! builder_running || fail "the builder still runs after building"
[[ -n "$(env_get BUILT_AT)" ]] || fail "BUILT_AT wasn't noted"
! docker buildx ls | grep -q "^$BUILDER " || fail "this project's builder is among everyone's builders"
[[ "$(docker buildx inspect | sed -n 's/^Name: *//p' | head -1)" != "$BUILDER" ]] || fail "this project's builder became the default"
other_unchanged "first build"
pass "first build: with this project's own builder, stopped afterwards, nobody else's default"

builder_ready
FIRST=$(ours)
version "$VERSION_WAS-check.2"
build_images >"$OUT" 2>&1
cat "$OUT"
builder_ready
SECOND=$(ours)
[[ "$(cache_plan "$(env_get BUILT_AT)" | sed -n 's/^drop //p')" == "0 0" ]] || fail "older cache left after an update's build"
[[ -n "$(comm -23 <(sort <<<"$FIRST") <(sort <<<"$SECOND"))" ]] || fail "the first build's own records weren't removed"
! ((KEEPS_OLD)) || grep -q "Old images of this project removed: [1-9]" "$OUT" || fail "the first build's images weren't removed"
builder_stop
other_unchanged "second build"
pass "second build: what only the first build used is gone, with its images"

# ---- 2. an older build's cache left behind, then clean ----
version "$VERSION_WAS-check.3"
builder_ready
build_one app "$IMAGE" "$ROOT" >/dev/null 2>&1
OLD_IMAGE=$(docker image inspect -f '{{.Id}}' "$IMAGE")
sleep 2
version "$VERSION_WAS-check.4"
since=$(date +%s)
build_one app "$IMAGE" "$ROOT" >/dev/null 2>&1
build_one turn "$TURN_IMAGE" "$ROOT/deploy/turn.Dockerfile" "$ROOT/deploy" >/dev/null 2>&1
env_set BUILT_AT "$since"
builder_stop
builder_ready
BEFORE=$(ours)
PLAN=$(cache_plan "$since")
WOULD=$(sed -n 's/^drop //p' <<<"$PLAN")
GONE=$(sed -n 's/^gone //p' <<<"$PLAN")
[[ "${WOULD%% *}" -gt 0 ]] || fail "no older cache to clean"
builder_stop

ASSUME_YES=0 cmd_clean >"$OUT"
cat "$OUT"
grep -q "Nothing was changed" "$OUT" || fail "clean without --yes didn't say it changed nothing"
grep -q "${WOULD%% *} records, .* are from older builds" "$OUT" || fail "clean didn't say what it would remove"
builder_ready
[[ "$(ours)" == "$BEFORE" ]] || fail "clean without --yes changed the cache"
! ((KEEPS_OLD)) || docker image inspect "$OLD_IMAGE" >/dev/null || fail "clean without --yes removed an image"
builder_stop
other_unchanged "clean without --yes"
pass "clean without --yes: says what it would remove (${WOULD%% *} records), changes nothing"

ASSUME_YES=1 cmd_clean >"$OUT"
cat "$OUT"
grep -q "Freed" "$OUT" || fail "clean --yes didn't say what it freed"
! builder_running || fail "clean left the builder running"
builder_ready
AFTER=$(ours)
[[ "$(cache_plan "$since" | sed -n 's/^drop //p')" == "0 0" ]] || fail "older cache left after clean --yes"
[[ "$AFTER" == "$(comm -23 <(sort <<<"$BEFORE") <(sort <<<"$GONE"))" ]] || fail "clean removed other than it said"
all_in "$AFTER" "$BEFORE" || fail "clean made records"
! docker image inspect "$OLD_IMAGE" >/dev/null 2>&1 || fail "the older build's image is still there"
builder_stop
other_unchanged "clean --yes"
pass "clean --yes: the older build's cache and image are gone, the newest build's cache stays"

# ---- 3. the next update ----
version "$VERSION_WAS"
build_images >"$OUT" 2>&1
cat "$OUT"
# It starts from the cache clean kept: the web app's and the server's
# dependencies aren't fetched again.
grep -A1 'RUN npm ci' "$OUT" | grep -q CACHED || fail "the next update fetched the web app's dependencies again"
grep -A1 'RUN go mod download' "$OUT" | grep -q CACHED || fail "the next update fetched the server's dependencies again"
docker run -d --name "$APP_TEST" -p 127.0.0.1:18091:8080 --read-only "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:18091/healthz >/dev/null && break; sleep 1; done
curl -fs http://127.0.0.1:18091/healthz >/dev/null || fail "the app built after clean doesn't answer"
docker rm -f "$APP_TEST" >/dev/null
# As doctor reads it, as root (Docker's volumes are root's).
size=$(sudo bash -c 'source "$1"; trap - ERR; cache_size' _ "$HERE/../yourfile")
((size > 0)) || fail "doctor can't see the cache's size"
other_unchanged "the next update"
pass "the next update starts from the cache clean kept, and its app answers; the cache is $(bytes "$size")"

# ---- 4. uninstall ----
builder_remove
! docker container inspect "$BUILDER_CONTAINER" >/dev/null 2>&1 || fail "the builder's container is still there"
! docker volume inspect "$BUILDER_VOLUME" >/dev/null 2>&1 || fail "the builder's cache is still there"
other_unchanged "uninstall"
pass "uninstall: this project's builder and cache are gone; the other project's cache and image are all there"

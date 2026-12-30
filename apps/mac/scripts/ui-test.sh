#!/bin/sh
# Runs the Mac app's UI tests against fresh cockpit stand-ins. Locked with the UI tests.
# usage: apps/mac/scripts/ui-test.sh <derived-data-dir> [xcodebuild test args...]
# CI: apps/mac/scripts/ui-test.sh <derived-data-dir> --part <1|2|3> [test args...] uses unpacked products.
# For local builds: the core built (apps/mac/scripts/build-core.sh) and the project generated (xcodegen in apps/mac).
set -eu
DERIVED="${1:?derived data dir}"; shift || true
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
if [ "${1:-}" = --part ]; then
  filters="$(node "$ROOT/apps/mac/scripts/ui-parts.mjs" "${2:?UI part}")"
  shift 2
  # Only validated Swift identifiers reach this loop. An empty selection would run the whole scheme.
  [ -n "$filters" ] || exit 1
  for filter in $filters; do
    set -- "$@" "$filter"
  done
  set -- test-without-building -xctestrun "$DERIVED/Build/Products/"*.xctestrun "$@"
else
  set -- test -project Morndo.xcodeproj -scheme Morndo -derivedDataPath "$DERIVED" "$@"
fi
POOL_OUT="$(mktemp)"
node "$ROOT/apps/mac/scripts/standin-pool.mjs" "$ROOT/apps/cockpit-standin/src/main.ts" > "$POOL_OUT" 2>/dev/null &
POOL_PID=$!
# The API key sheet tests give each launch a defaults suite of its own, and the test runner cannot remove the app's
# defaults, so the suites are removed here: those a stopped run left before this one, and this run's at its end.
# `defaults delete` empties a domain and leaves its file, so the empty file goes too.
forget_suites() {
  for plist in "$HOME"/Library/Preferences/com.morndo.Morndo.ui-tests.api-keys.*.plist; do
    [ -f "$plist" ] || continue
    defaults delete "$(basename "$plist" .plist)" >/dev/null 2>&1 || true
    rm -f "$plist"
  done
}
forget_suites
trap 'kill "$POOL_PID" 2>/dev/null || true; rm -f "$POOL_OUT"; forget_suites' EXIT INT TERM
i=0; POOL=""
while [ $i -lt 50 ]; do
  POOL="$(sed -n 's/.*"pool":"\([^"]*\)".*/\1/p' "$POOL_OUT" | head -1)"
  [ -n "$POOL" ] && break
  i=$((i + 1)); sleep 0.2
done
[ -n "$POOL" ] || { echo "the stand-in pool did not start" >&2; exit 1; }
cd "$ROOT/apps/mac"
# The node the pool runs on is the one the tests' helpers use too (the runner gets no PATH of its own).
TEST_RUNNER_MORNDO_STANDIN_POOL="$POOL" TEST_RUNNER_MORNDO_NODE="$(command -v node)" xcodebuild "$@" -destination 'platform=macOS'

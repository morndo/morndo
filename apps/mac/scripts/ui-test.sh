#!/bin/sh
# Runs the Mac app's UI tests against fresh cockpit stand-ins. Locked with the UI tests.
# usage: apps/mac/scripts/ui-test.sh <derived-data-dir> [xcodebuild test args...]
# Needs: the core built (apps/mac/scripts/build-core.sh) and the project generated (xcodegen in apps/mac).
set -eu
DERIVED="${1:?derived data dir}"; shift || true
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
POOL_OUT="$(mktemp)"
node "$ROOT/apps/mac/scripts/standin-pool.mjs" "$ROOT/apps/cockpit-standin/src/main.ts" > "$POOL_OUT" 2>/dev/null &
POOL_PID=$!
trap 'kill "$POOL_PID" 2>/dev/null || true; rm -f "$POOL_OUT"' EXIT INT TERM
i=0; POOL=""
while [ $i -lt 50 ]; do
  POOL="$(sed -n 's/.*"pool":"\([^"]*\)".*/\1/p' "$POOL_OUT" | head -1)"
  [ -n "$POOL" ] && break
  i=$((i + 1)); sleep 0.2
done
[ -n "$POOL" ] || { echo "the stand-in pool did not start" >&2; exit 1; }
cd "$ROOT/apps/mac"
# The node the pool runs on is the one the tests' helpers use too (the runner gets no PATH of its own).
TEST_RUNNER_MORNDO_STANDIN_POOL="$POOL" TEST_RUNNER_MORNDO_NODE="$(command -v node)" xcodebuild test -project Morndo.xcodeproj -scheme Morndo \
  -destination 'platform=macOS' -derivedDataPath "$DERIVED" "$@"

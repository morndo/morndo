#!/bin/sh
# Real screenshots of Morndo's window in the states the look rounds compare with the mock-up (MorndoUITests/
# LookCaptureTests.swift, LookChatCaptureTests.swift for a lane's chat, LookNewLaneCaptureTests.swift for New lane in both
# modules, LookDecisionCaptureTests.swift for replying to a decision and the palette's choices, LookRestCaptureTests.swift
# for the Manager and the Decide list in both modules, LookPagesCaptureTests.swift for the topic and project pages, Drafts,
# Skills and Settings, LookThemeCaptureTests.swift for the workspace colour), saved as
# <out-dir>/<nn>-<state>.png. Xcode's UI test runner is sandboxed and may not write outside its
# container, so the tests keep each frame as an attachment of their result and this script exports them.
# usage: apps/mac/scripts/look-capture.sh <derived-data-dir> <out-dir> [xcodebuild test args...]
# Needs what ui-test.sh needs, and the screen: the frames are what is on it. With MORNDO_SESSIONS_BIN set (a folder with
# morndo-sessiond and morndo-keeper), it also starts a session daemon whose agent is the scripted apps/mac/scripts/
# look-claude.mjs and two stand-ins on it (go-to-market and development), for the lane captures; all are stopped, and
# their folder removed, at the end.
# LOOK_XCTESTRUN=<file.xctestrun> runs an already built app and test bundle instead of building this tree (the before).
set -eu
DERIVED="${1:?derived data dir}"; OUT="${2:?out dir}"; shift 2
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d)"
LOOK_ROOT=""; DAEMON=""; STANDIN=""; STANDIN_DEV=""; LOOK_HUB=""; LOOK_HUB_DEV=""
cleanup() {
  [ -n "$STANDIN_DEV" ] && kill "$STANDIN_DEV" 2>/dev/null || true
  [ -n "$STANDIN" ] && kill "$STANDIN" 2>/dev/null || true
  [ -n "$STANDIN" ] && sleep 2
  [ -n "$DAEMON" ] && kill "$DAEMON" 2>/dev/null || true
  [ -n "$LOOK_ROOT" ] && { sleep 1; rm -rf "$LOOK_ROOT"; }
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

wait_line() { # <file> <sed expression printing the value>
  i=0
  while [ $i -lt 100 ]; do
    value="$(sed -n "$2" "$1" | head -1)"
    [ -n "$value" ] && { echo "$value"; return 0; }
    i=$((i + 1)); sleep 0.2
  done
  return 1
}

if [ -n "${MORNDO_SESSIONS_BIN:-}" ]; then
  # A short folder: Unix socket paths are limited to about 100 bytes.
  LOOK_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/mlook.XXXXXX")"
  mkdir -p "$LOOK_ROOT/lanes"
  "$MORNDO_SESSIONS_BIN/morndo-sessiond" --data-dir "$LOOK_ROOT/data" --run-dir "$LOOK_ROOT/run" \
    --claude-bin "$ROOT/apps/mac/scripts/look-claude.mjs" --keeper-bin "$MORNDO_SESSIONS_BIN/morndo-keeper" > "$LOOK_ROOT/daemon.out" 2>&1 &
  DAEMON=$!
  SOCKET="$(wait_line "$LOOK_ROOT/daemon.out" 's/.*"socket":"\([^"]*\)".*/\1/p')" || { echo "the session daemon did not start" >&2; exit 1; }
  node "$ROOT/apps/cockpit-standin/src/main.ts" --module gtm --port 0 --sessiond-socket "$SOCKET" --session-cwd "$LOOK_ROOT/lanes" \
    > "$LOOK_ROOT/standin.out" 2>&1 &
  STANDIN=$!
  LOOK_HUB="$(wait_line "$LOOK_ROOT/standin.out" 's/.*listening on \(http[^ ]*\).*/\1/p')" || { echo "the stand-in did not start" >&2; exit 1; }
  mkdir -p "$LOOK_ROOT/lanes-dev"
  node "$ROOT/apps/cockpit-standin/src/main.ts" --module dev --port 0 --sessiond-socket "$SOCKET" --session-cwd "$LOOK_ROOT/lanes-dev" \
    > "$LOOK_ROOT/standin-dev.out" 2>&1 &
  STANDIN_DEV=$!
  LOOK_HUB_DEV="$(wait_line "$LOOK_ROOT/standin-dev.out" 's/.*listening on \(http[^ ]*\).*/\1/p')" || { echo "the development stand-in did not start" >&2; exit 1; }
fi

STATUS=0
if [ -n "${LOOK_XCTESTRUN:-}" ]; then
  POOL_OUT="$WORK/pool.out"
  node "$ROOT/apps/mac/scripts/standin-pool.mjs" "$ROOT/apps/cockpit-standin/src/main.ts" > "$POOL_OUT" 2>/dev/null &
  POOL_PID=$!
  POOL="$(wait_line "$POOL_OUT" 's/.*"pool":"\([^"]*\)".*/\1/p')" || { echo "the stand-in pool did not start" >&2; exit 1; }
  TEST_RUNNER_MORNDO_STANDIN_POOL="$POOL" TEST_RUNNER_MORNDO_NODE="$(command -v node)" TEST_RUNNER_MORNDO_LOOK_DIR="$OUT" \
    TEST_RUNNER_MORNDO_LOOK_HUB="$LOOK_HUB" TEST_RUNNER_MORNDO_LOOK_HUB_DEV="$LOOK_HUB_DEV" xcodebuild test-without-building -xctestrun "$LOOK_XCTESTRUN" -destination 'platform=macOS' \
    -only-testing:MorndoUITests/LookCaptureTests -only-testing:MorndoUITests/LookChatCaptureTests \
    -only-testing:MorndoUITests/LookNewLaneCaptureTests -only-testing:MorndoUITests/LookDecisionCaptureTests \
    -only-testing:MorndoUITests/LookRestCaptureTests -only-testing:MorndoUITests/LookPagesCaptureTests \
    -only-testing:MorndoUITests/LookThemeCaptureTests \
    -resultBundlePath "$WORK/look.xcresult" "$@" || STATUS=$?
  kill "$POOL_PID" 2>/dev/null || true
else
  TEST_RUNNER_MORNDO_LOOK_DIR="$OUT" TEST_RUNNER_MORNDO_LOOK_HUB="$LOOK_HUB" TEST_RUNNER_MORNDO_LOOK_HUB_DEV="$LOOK_HUB_DEV" "$ROOT/apps/mac/scripts/ui-test.sh" "$DERIVED" \
    -only-testing:MorndoUITests/LookCaptureTests -only-testing:MorndoUITests/LookChatCaptureTests \
    -only-testing:MorndoUITests/LookNewLaneCaptureTests -only-testing:MorndoUITests/LookDecisionCaptureTests \
    -only-testing:MorndoUITests/LookRestCaptureTests -only-testing:MorndoUITests/LookPagesCaptureTests \
    -only-testing:MorndoUITests/LookThemeCaptureTests \
    -resultBundlePath "$WORK/look.xcresult" "$@" || STATUS=$?
fi
xcrun xcresulttool export attachments --path "$WORK/look.xcresult" --output-path "$WORK/attachments" >/dev/null
node -e '
  const { copyFileSync, readFileSync } = require("node:fs");
  const [from, to] = process.argv.slice(1);
  const names = [];
  for (const test of JSON.parse(readFileSync(from + "/manifest.json", "utf8"))) {
    for (const item of test.attachments) {
      const name = /^\d\d-[a-z0-9-]+/.exec(item.suggestedHumanReadableName ?? "")?.[0];
      if (!name) continue;
      copyFileSync(from + "/" + item.exportedFileName, to + "/" + name + ".png");
      names.push(name);
    }
  }
  console.log("look capture: " + names.length + " frames in " + to + (names.length ? ": " + names.join(", ") : ""));
' "$WORK/attachments" "$OUT"
exit "$STATUS"

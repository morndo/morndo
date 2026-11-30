#!/bin/sh
# Bursts of screenshots of Morndo's window while each kind of motion runs (MorndoUITests/LookMotionCaptureTests.swift),
# saved as <out-dir>/rm-<kind>-<off|on|pulse>-NN.png. The runner is sandboxed, so the tests keep each frame as an
# attachment of their result and this script exports them.
# usage: apps/mac/scripts/motion-capture.sh <derived-data-dir> <out-dir> <off|on|pulse> [xcodebuild test args...]
# Needs what ui-test.sh needs (and MORNDO_SESSIONS_BIN for the disclosure's lane), and the screen. The slow-motion factor
# is MORNDO_LOOK_SLOW (default 4), the frames per burst MORNDO_LOOK_FRAMES (default 14).
set -eu
DERIVED="${1:?derived data dir}"; OUT="${2:?out dir}"; MODE="${3:?off, on or pulse}"; shift 3
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
STATUS=0
TEST_RUNNER_MORNDO_LOOK_DIR="$OUT" TEST_RUNNER_MORNDO_LOOK_MOTION="$MODE" TEST_RUNNER_MORNDO_LOOK_SLOW="${MORNDO_LOOK_SLOW:-4}" \
  TEST_RUNNER_MORNDO_LOOK_FRAMES="${MORNDO_LOOK_FRAMES:-14}" "$ROOT/apps/mac/scripts/ui-test.sh" "$DERIVED" \
  -only-testing:MorndoUITests/LookMotionCaptureTests -resultBundlePath "$WORK/motion.xcresult" "$@" || STATUS=$?
xcrun xcresulttool export attachments --path "$WORK/motion.xcresult" --output-path "$WORK/attachments" >/dev/null
node -e '
  const { copyFileSync, readFileSync } = require("node:fs");
  const [from, to] = process.argv.slice(1);
  let count = 0;
  for (const test of JSON.parse(readFileSync(from + "/manifest.json", "utf8"))) {
    for (const item of test.attachments) {
      const name = /^rm-[a-z0-9-]+/.exec(item.suggestedHumanReadableName ?? "")?.[0];
      if (!name) continue;
      copyFileSync(from + "/" + item.exportedFileName, to + "/" + name + ".png");
      count += 1;
    }
  }
  console.log("motion capture: " + count + " frames in " + to);
' "$WORK/attachments" "$OUT"
exit "$STATUS"

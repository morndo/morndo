#!/bin/sh
# Real screenshots of Morndo's window in the states the look rounds compare with the mock-up (MorndoUITests/
# LookCaptureTests.swift), saved as <out-dir>/<nn>-<state>.png. Xcode's UI test runner is sandboxed and may not write
# outside its container, so the test keeps each frame as an attachment of its result and this script exports them.
# usage: apps/mac/scripts/look-capture.sh <derived-data-dir> <out-dir> [xcodebuild test args...]
# Needs what ui-test.sh needs, and the screen: the frames are what is on it.
set -eu
DERIVED="${1:?derived data dir}"; OUT="${2:?out dir}"; shift 2
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
STATUS=0
TEST_RUNNER_MORNDO_LOOK_DIR="$OUT" "$ROOT/apps/mac/scripts/ui-test.sh" "$DERIVED" -only-testing:MorndoUITests/LookCaptureTests \
  -resultBundlePath "$WORK/look.xcresult" "$@" || STATUS=$?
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

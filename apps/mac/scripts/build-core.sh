#!/bin/sh
# Builds the Mac core (crates/morndo-core) for Apple silicon, generates its Swift bindings with the workspace-pinned
# UniFFI, and assembles the XCFramework the MorndoCore package wraps. Everything it makes is ignored by git.
#
#   CARGO_TARGET_DIR=<dir> apps/mac/scripts/build-core.sh
#
# Without CARGO_TARGET_DIR it builds into apps/mac/.build/cargo. The build uses CARGO_BUILD_JOBS (six by default)
# and no debug info; delete the target folder when you are done with it.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
MAC="$ROOT/apps/mac"
TRIPLE="aarch64-apple-darwin"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$MAC/.build/cargo}"
export CARGO_PROFILE_RELEASE_DEBUG=0
export CARGO_INCREMENTAL=0
# The app targets macOS 26.0; the Rust objects must not claim a newer one.
export MACOSX_DEPLOYMENT_TARGET="26.0"
CORE="$MAC/MorndoCore"
OUT="$CORE/.generated"

cd "$ROOT"
cargo build -p morndo-core --release --locked --target "$TRIPLE" -j "${CARGO_BUILD_JOBS:-6}"
cargo build -p morndo-core --release --locked --features bindgen --bin uniffi-bindgen -j "${CARGO_BUILD_JOBS:-6}"

LIB="$CARGO_TARGET_DIR/$TRIPLE/release/libmorndo_core.a"
BINDGEN="$CARGO_TARGET_DIR/release/uniffi-bindgen"
rm -rf "$OUT" "$CORE/MorndoCoreFFI.xcframework" "$CORE/Sources/MorndoCore"
mkdir -p "$OUT" "$CORE/Sources/MorndoCore" "$OUT/headers"
"$BINDGEN" generate --library "$LIB" --language swift --out-dir "$OUT"

cp "$OUT/morndo_core.swift" "$CORE/Sources/MorndoCore/morndo_core.swift"
cp "$OUT/morndo_coreFFI.h" "$OUT/headers/"
cp "$OUT/morndo_coreFFI.modulemap" "$OUT/headers/module.modulemap"
xcodebuild -create-xcframework -library "$LIB" -headers "$OUT/headers" -output "$CORE/MorndoCoreFFI.xcframework" >/dev/null
echo "built $CORE/MorndoCoreFFI.xcframework"

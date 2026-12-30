#!/bin/sh
# Builds morndo-core for Apple silicon, generates its Swift bindings with the workspace-pinned
# UniFFI, and assembles the XCFramework the MorndoCore package wraps. Everything it makes is ignored by git.
#
#   CORE_PLATFORMS="macos ios-sim ios" CARGO_TARGET_DIR=<dir> apps/mac/scripts/build-core.sh
#
# Without CARGO_TARGET_DIR it builds into apps/mac/.build/cargo. The build uses CARGO_BUILD_JOBS (six by default)
# and no debug info; delete the target folder when you are done with it.
set -efu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
MAC="$ROOT/apps/mac"
TRIPLE="aarch64-apple-darwin"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$MAC/.build/cargo}"
export CARGO_PROFILE_RELEASE_DEBUG=0
export CARGO_INCREMENTAL=0
CORE="$MAC/MorndoCore"
OUT="$CORE/.generated"

# Validate the platform list before building or replacing any artifacts.
set -- ${CORE_PLATFORMS:-macos}
[ "$#" -gt 0 ] || { echo "Choose at least one core platform." >&2; exit 2; }
platforms="$*"
for platform in "$@"; do
    case "$platform" in
        macos|ios|ios-sim) ;;
        *) echo "Unknown core platform: $platform" >&2; exit 2 ;;
    esac
done

cd "$ROOT"
jobs=${CARGO_BUILD_JOBS:-6}
# UniFFI reads metadata from a host library. The host slice is included only when requested.
MACOSX_DEPLOYMENT_TARGET=26.0 SDKROOT="$(xcrun --sdk macosx --show-sdk-path)" \
    cargo build -p morndo-core --release --locked --target "$TRIPLE" -j "$jobs"
for platform in ios ios-sim; do
    case " $platforms " in *" $platform "*) ;; *) continue ;; esac
    case "$platform" in
        ios) sdk=iphoneos; target=aarch64-apple-ios ;;
        ios-sim) sdk=iphonesimulator; target=aarch64-apple-ios-sim ;;
    esac
    IPHONEOS_DEPLOYMENT_TARGET=26.0 SDKROOT="$(xcrun --sdk "$sdk" --show-sdk-path)" \
        cargo build -p morndo-core --release --locked --target "$target" -j "$jobs"
done
MACOSX_DEPLOYMENT_TARGET=26.0 SDKROOT="$(xcrun --sdk macosx --show-sdk-path)" \
    cargo build -p morndo-core --release --locked --features bindgen --bin uniffi-bindgen -j "$jobs"

LIB="$CARGO_TARGET_DIR/$TRIPLE/release/libmorndo_core.a"
BINDGEN="$CARGO_TARGET_DIR/release/uniffi-bindgen"
rm -rf "$OUT" "$CORE/MorndoCoreFFI.xcframework" "$CORE/Sources/MorndoCore"
mkdir -p "$OUT" "$CORE/Sources/MorndoCore" "$OUT/headers"
"$BINDGEN" generate --library "$LIB" --language swift --out-dir "$OUT"

cp "$OUT/morndo_core.swift" "$CORE/Sources/MorndoCore/morndo_core.swift"
cp "$OUT/morndo_coreFFI.h" "$OUT/headers/"
cp "$OUT/morndo_coreFFI.modulemap" "$OUT/headers/module.modulemap"
set -- -create-xcframework
for platform in macos ios ios-sim; do
    case " $platforms " in *" $platform "*) ;; *) continue ;; esac
    case "$platform" in
        macos) target=$TRIPLE ;;
        ios) target=aarch64-apple-ios ;;
        ios-sim) target=aarch64-apple-ios-sim ;;
    esac
    set -- "$@" -library "$CARGO_TARGET_DIR/$target/release/libmorndo_core.a" -headers "$OUT/headers"
done
xcodebuild "$@" -output "$CORE/MorndoCoreFFI.xcframework" >/dev/null
echo "built $CORE/MorndoCoreFFI.xcframework"

#!/bin/sh
# Builds the session runtime's native executables for this platform (ship slice S1, S3) and copies them into <outdir>,
# the folder `main.ts stage --native` reads. Run from the repository's root with VERSION set to the Release's Version.
#
#   VERSION=0.4.0 sh scripts/release/build-native.sh "$RUNNER_TEMP/native"
#
# Morndo's version is baked in (MORNDO_VERSION, read by crates/sessions through option_env!), so `morndo-sessiond
# --version` and its `initialize` answer name the Release: the updater's health probe compares them with the Version.
# The build is repeatable (S3): [profile.release] strips and drops debug information, the workspace and the cargo home
# are remapped to fixed names so no checkout path reaches the binary, and SOURCE_DATE_EPOCH is the commit's time (the
# caller's when set, else HEAD's).
set -eu

out=${1:?usage: build-native.sh <outdir>}
: "${VERSION:?VERSION is the Version of the Release}"

here=$(pwd -P)
cargo_home=${CARGO_HOME:-$HOME/.cargo}
if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
  SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
fi
export SOURCE_DATE_EPOCH
export MORNDO_VERSION="$VERSION"
export RUSTFLAGS="--remap-path-prefix=$here=/morndo --remap-path-prefix=$cargo_home=/cargo"
target=${CARGO_TARGET_DIR:-$here/target}

cargo build --release --locked -p sessions

rm -rf "$out"
mkdir -p "$out"
for name in morndo-sessiond morndo-keeper morndo-session; do
  cp "$target/release/$name" "$out/$name"
  chmod 0755 "$out/$name"
done

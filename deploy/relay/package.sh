#!/usr/bin/env bash
# Called on the owner's Mac. Only the committed source crosses to the builder.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=${1:?supply an output directory}
mkdir -p "$dir"
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
{
    cat <<'SETUP'
set -euo pipefail
export PATH=$HOME/.nvm/versions/node/v24.21.0/bin:$HOME/.cargo/bin:$PATH CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0
export CARGO_NET_OFFLINE=true
mkdir -p ~/keryx-builds/relay-machine
cd ~/keryx-builds/relay-machine
export TMPDIR=$PWD CARGO_TARGET_DIR=$PWD/target
src=$(mktemp -d "$PWD/release.XXXXXXXX")
cd "$src"
base64 -d <<'ARCHIVE' | tar xz
SETUP
    git archive HEAD | gzip | base64
    cat <<'BUILD'
ARCHIVE
bash deploy/relay/build.sh >&2
target=$(cat .relay-target)
cd "$CARGO_TARGET_DIR/$target/release"
tar cf - morndo-relay SHA256SUMS
BUILD
} > "$tmp/build.sh"
while true; do
    if ssh "${BUILDER:?supply the build login}" '$HOME/orch-tools/turn.sh heavy --wait 1800 --as mac-morndo -- nice -n 10 bash' < "$tmp/build.sh" > "$tmp/build.tar"; then break; else code=$?; fi
    if [[ $code != 75 ]]; then exit "$code"; fi
    sleep 60
done
tar xf "$tmp/build.tar" -C "$tmp" morndo-relay SHA256SUMS
(cd "$tmp" && shasum -a 256 -c SHA256SUMS)
mv "$tmp/morndo-relay" "$tmp/SHA256SUMS" "$dir/"

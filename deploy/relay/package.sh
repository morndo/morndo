#!/usr/bin/env bash
# The remote command reads a Bash program on stdin and returns a tar stream.
set -euo pipefail
out=${1:?supply an output directory}
if [[ $out != /* ]]; then out=$PWD/$out; fi
cd "$(dirname "$0")/../.."
commit=$(git rev-parse --verify HEAD)
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
attempt=$(openssl rand -hex 16)
folder=${BUILD_DIR:-.}
[[ $folder =~ ^[a-zA-Z0-9_./-]+$ ]] || exit 2
{
    echo 'set -euo pipefail'
    printf 'mkdir -p %q\ncd %q\n' "$folder" "$folder"
    cat <<'SETUP'
export TMPDIR=$PWD CARGO_TARGET_DIR=$PWD/target
export CARGO_NET_OFFLINE=true
src=$(mktemp -d "$PWD/release.XXXXXXXX")
trap 'rm -r "$src"' EXIT
cd "$src"
base64 -d <<'ARCHIVE' | tar xz
SETUP
    git archive "$commit" | gzip | base64
    echo ARCHIVE
    printf 'bash deploy/relay/build.sh %s %s >&2\n' "$commit" "$attempt"
    cat <<'BUILD'
target=$(cat .relay-target)
cd "$CARGO_TARGET_DIR/$target/release"
tar cf - morndo-relay SHA256SUMS BUILT
BUILD
} > "$tmp/build.sh"
# shellcheck disable=SC2029
ssh "${BUILDER:?supply the build login}" "${BUILD_WITH:-bash}" < "$tmp/build.sh" > "$tmp/build.tar"
tar xf "$tmp/build.tar" -C "$tmp" morndo-relay SHA256SUMS BUILT
(
    cd "$tmp"
    test -x morndo-relay
    shasum -a 256 morndo-relay > expected
    cmp expected SHA256SUMS
    { printf '%s %s\n' "$commit" "$attempt"; cat expected; } | cmp - BUILT
)
mkdir -p "$out"
mv "$tmp/morndo-relay" "$tmp/SHA256SUMS" "$out/"

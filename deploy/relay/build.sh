#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
target=x86_64-unknown-linux-musl
if ! rustup target list --installed | grep -Fxq "$target" || ! command -v musl-gcc >/dev/null; then
    # Fall back only to the same userland as the target.
    grep -Fxq 'ID=ubuntu' /etc/os-release
    grep -Fxq 'VERSION_ID="26.04"' /etc/os-release
    target=x86_64-unknown-linux-gnu
fi
printf '%s\n' "$target" > .relay-target
cargo build --release --locked --target "$target" -j4 -p morndo-relay --bin morndo-relay
cd "${CARGO_TARGET_DIR:-target}/$target/release"
readelf -l morndo-relay > program-headers
readelf -d morndo-relay > dynamic-table
if [[ $target == *musl ]] && grep -E "INTERP|NEEDED" program-headers dynamic-table; then exit 1; fi
sha256sum morndo-relay > SHA256SUMS
sha256sum -c SHA256SUMS
# A previous release in the shared target must never certify a failed run.
{ printf '%s %s\n' "${1:?commit}" "${2:?attempt}"; cat SHA256SUMS; } > BUILT.new
mv BUILT.new BUILT

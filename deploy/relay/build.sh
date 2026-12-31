#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
target=x86_64-unknown-linux-musl
cargo build --release --locked --target "$target" -j4 -p morndo-relay --bin morndo-relay
cd "${CARGO_TARGET_DIR:-target}/$target/release"
readelf -l morndo-relay > program-headers
readelf -d morndo-relay > dynamic-table
if grep -E "INTERP|NEEDED" program-headers dynamic-table; then exit 1; fi
sha256sum morndo-relay > SHA256SUMS
sha256sum -c SHA256SUMS

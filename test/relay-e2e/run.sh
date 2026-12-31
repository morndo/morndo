#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked -j4 -p morndo-relay --bin morndo-relay --example relay-test-clock
node --test test/relay-e2e/talk.test.ts

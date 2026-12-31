#!/usr/bin/env bash
set -euo pipefail
test -s "$(dirname "$0")/../../deploy/relay/Caddyfile" || { echo "missing Caddyfile" >&2; exit 1; }
test "$(uname)" = Linux
cd "$(dirname "$0")/../.."
dir=$(mktemp -d)
trap 'rm -r "$dir"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -subj /CN=Sample -keyout "$dir/ca.key" -out "$dir/ca.crt" -days 1
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -subj /CN=loopback -keyout "$dir/site.key" -out "$dir/site.csr"
openssl x509 -req -in "$dir/site.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" \
    -set_serial 1 -days 1 -out "$dir/site.crt" -extfile <(echo subjectAltName=IP:127.0.0.1)
export RELAY_FRONT="$dir" NODE_EXTRA_CA_CERTS="$dir/ca.crt"
export XDG_DATA_HOME="$dir" XDG_CONFIG_HOME="$dir"
python3 test/relay-machine/headers.py
bash test/relay-e2e/run.sh

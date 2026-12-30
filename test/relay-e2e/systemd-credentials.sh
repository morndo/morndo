#!/usr/bin/env bash
# Run only in Linux CI with a system manager and sudo.
set -euo pipefail
cd "$(dirname "$0")/../.."
# Keep the fixture visible with ProtectHome and PrivateTmp enabled.
scratch=$(sudo mktemp -d /opt/relay-credentials.XXXXXX)
sudo chown "$(id -u)" "$scratch"
trap 'rm -rf "$scratch"' EXIT
node_modules/.bin/esbuild apps/relay-asker/src/main.ts --bundle --platform=node --format=esm \
  --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' \
  --outfile="$scratch/asker.mjs"
cp "$(command -v node)" "$scratch/node"
chmod 0755 "$scratch" "$scratch/node"
chmod 0644 "$scratch/asker.mjs"
properties=()
while IFS= read -r setting; do
  case "$setting" in
    ""|"["*|Description=*|After=*|Wants=*|User=*|Group=*|ExecStart=*|EnvironmentFile=*|LoadCredential=*) ;;
    *) properties+=(--property="$setting") ;;
  esac
done < apps/relay-asker/morndo-relay-asker.service
for name in hub-token relay-key model-key; do
  (umask 077; node -e 'console.log(require("node:crypto").randomBytes(24).toString("base64url"))' > "$scratch/$name")
  properties+=(--property="LoadCredential=$name:$scratch/$name")
done
output=$(sudo systemd-run --quiet --collect --wait --pipe --property=User=daemon \
  "${properties[@]}" \
  --setenv=MORNDO_RELAY_ASKER_HUB=https://hub.example \
  --setenv=MORNDO_RELAY_ASKER_RELAY=https://relay.example \
  /bin/sh -eu -c '
    test "$(id -u)" -ne 0
    for name in hub-token relay-key model-key; do
      test "$(stat -c "%u:%a" "$CREDENTIALS_DIRECTORY/$name")" = 0:440
    done
    exec "$1/node" "$1/asker.mjs" check-settings
  ' sh "$scratch")
printf '%s\n' "$output"
[[ "$output" == "- settings checked" ]]

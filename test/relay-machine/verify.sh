#!/usr/bin/env bash
set -euo pipefail
for file in morndo-relay.service nftables.conf Caddyfile first-boot.yaml firewall.json; do
    test -s "$(dirname "$0")/../../deploy/relay/$file" || { echo "missing $file" >&2; exit 1; }
done
cd "$(dirname "$0")/../../deploy/relay"
shellcheck ./*.sh ../../test/relay-machine/*.sh
systemd-analyze verify morndo-relay.service
score=$(SYSTEMD_COLORS=0 systemd-analyze security --offline=yes morndo-relay.service | awk '/exposure level/ {print $(NF-1)}')
awk -v score="$score" 'BEGIN {exit !(score != "" && score <= 3.0)}'
nft -c -f nftables.conf
caddy validate --config Caddyfile
if command -v cloud-init >/dev/null; then
    cloud-init schema --config-file first-boot.yaml
fi
python3 -m json.tool firewall.json >/dev/null

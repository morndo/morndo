#!/usr/bin/env bash
set -euo pipefail
for file in morndo-relay.service nftables.conf Caddyfile first-boot.yaml firewall.json; do
    test -s "$(dirname "$0")/../../deploy/relay/$file" || { echo "missing $file" >&2; exit 1; }
done
cd "$(dirname "$0")/../../deploy/relay"
shellcheck ./*.sh ../../test/relay-machine/*.sh
dir=$(mktemp -d)
trap 'rm -r "$dir"' EXIT
sed 's|^ExecStart=/usr/local/bin/morndo-relay |ExecStart=/bin/true |' morndo-relay.service > "$dir/morndo-relay.service"
systemd-analyze verify "$dir/morndo-relay.service"
score=$(SYSTEMD_COLORS=0 systemd-analyze security --offline=yes morndo-relay.service | awk '/exposure level/ {for (i=1;i<=NF;i++) if ($i ~ /^[0-9]+[.][0-9]+$/) print $i}')
awk -v score="$score" 'BEGIN {exit !(score != "" && score <= 3.0)}'
nft -c -f nftables.conf
sed "s|/var/log/caddy/relay.log|$dir/relay.log|" Caddyfile > "$dir/Caddyfile"
XDG_DATA_HOME="$dir" XDG_CONFIG_HOME="$dir" caddy validate --config "$dir/Caddyfile"
if command -v cloud-init >/dev/null; then
    cloud-init schema --config-file first-boot.yaml
fi
python3 -m json.tool firewall.json >/dev/null

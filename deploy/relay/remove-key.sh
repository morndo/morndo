#!/usr/bin/env bash
set -euo pipefail
# Use only for final handback. An already removed login cannot confirm.
ssh "operator@${1:?supply retiring host}" 'sudo bash -se' <<'RETIRE'
systemctl disable --now caddy morndo-relay
if mountpoint -q /var/lib/morndo-relay; then umount /var/lib/morndo-relay; fi
rm -f /var/lib/relay.ext4 /etc/morndo/relay.toml /usr/local/bin/morndo-relay{,.previous}
rm -rf /var/lib/caddy/.local/share/caddy
rm -f ~operator/.ssh/authorized_keys
RETIRE

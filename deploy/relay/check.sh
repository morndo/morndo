#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
if [[ ${1:-} == --on-machine ]]; then
    for unit in caddy morndo-relay nftables apt-daily.timer apt-daily-upgrade.timer; do
        systemctl is-enabled --quiet "$unit"
        systemctl is-active --quiet "$unit"
    done
    test "$(getent passwd morndo-relay | cut -d: -f7)" = /usr/sbin/nologin
    test "$(stat -c '%U:%G:%a' /var/lib/morndo-relay)" = morndo-relay:morndo-relay:700
    test "$(stat -c '%U:%G:%a' /etc/morndo/relay.toml)" = root:morndo-relay:640
    test "$(stat -c '%U:%G:%a' /usr/local/bin/morndo-relay)" = root:root:755
    test "$(stat -c '%U:%G:%a' /var/lib/morndo-relay/live)" = morndo-relay:morndo-relay:700
    test "$(stat -c '%U:%G:%a' /var/lib/morndo-relay/live/relay.sqlite3)" = morndo-relay:morndo-relay:600
    for account in caddy morndo-relay; do
        test "$(systemctl show "$account" -p User --value)" = "$account"
        passwd -S "$account" | grep -E '^[^ ]+ L '
    done
    passwd -Sa | awk '$2 != "L" {bad=1} END {exit (bad || !NR)}'
    sshd -t
    for rule in 'allowusers operator' 'permitrootlogin no' 'disableforwarding yes' 'authenticationmethods publickey' 'passwordauthentication no'; do
        sshd -T | grep -Fx "$rule"
    done
    timedatectl show -p NTPSynchronized --value | grep -Fx yes
    test "$(timedatectl show -p Timezone --value)" = Europe/Berlin
    apt-config dump | grep -F 'Unattended-Upgrade::Automatic-Reboot "true"'
    apt-config dump | grep -F 'Unattended-Upgrade::Automatic-Reboot-Time "03:30"'
    apt-config dump | grep -F 'APT::Periodic::Unattended-Upgrade "1"'
    apt-config dump | grep -Fx 'Unattended-Upgrade::Origins-Pattern:: "origin=cloudsmith/caddy/stable";'
    mountpoint -q /var/lib/morndo-relay
    df -Pk / /var/lib/morndo-relay | awk 'NR > 1 && $4 < 65536 {exit 1}'
    ss -H -lnt | awk '
        $4 == "127.0.0.1:8765" { relay=1; next }
        $4 ~ /:22$/ { ssh=1; next }
        $4 ~ /:443$/ { tls=1; next }
        $4 !~ /^(127\.|\[::1\])/ { bad=1 }
        END { exit !(relay && ssh && tls && !bad) }'
    ss -H -lnu | awk '$4 !~ /^(127\.|\[::1\])/ && $4 !~ /:(68|546)$/ {exit 1}'
    for chain in input output forward; do
        nft list chain inet relay "$chain" | grep 'policy drop'
    done
    exit 0
fi
host=${1:?supply public name}
[[ $host =~ ^[a-z0-9][a-z0-9.-]+$ ]] || exit 2
dir=$(mktemp -d)
trap 'rm -r "$dir"' EXIT
scan() {
    local rc=0 family=IPv4
    if [[ $1 == -6 ]]; then family=IPv6; fi
    echo "Scanning $family for $host. Allow about two minutes."
    nmap -sT -Pn -n -p- --open --min-rate 1000 --max-retries 1 "$@" > "$dir/scan" 2> "$dir/error" || rc=$?
    if [[ $1 == -6 ]] && grep -Eiq 'no route|network is unreachable|failed to determine route' "$dir/error" "$dir/scan"; then
        echo "This computer has no IPv6 route to $host." >&2
        exit 3
    fi
    cat "$dir/error" >&2
    test "$rc" = 0
    awk '/^[0-9]+\/tcp/ {print $1, $2}' "$dir/scan" | diff - <(printf '22/tcp open\n443/tcp open\n')
}
scan "$host"
# Ask for AAAA even on a computer without a configured IPv6 interface.
if command -v getent >/dev/null; then
    # Linux's hosts database tries IPv6 first and also sees local names.
    getent hosts "$host" > "$dir/addresses"
else
    dig +short AAAA "$host" > "$dir/addresses"
fi
message="Public checks passed. No IPv6 address is published."
while read -r address _; do
    if [[ $address == *:* ]]; then
        scan -6 "$address"
        message="Public checks passed."
    fi
done < "$dir/addresses"
if curl -q --noproxy '*' -s --max-time 5 "http://$host/" -o /dev/null; then exit 1; fi
probe() {
    local path=$1 expected=$2 status
    shift 2
    status=$(curl -q --path-as-is --noproxy '*' -sS --max-time 15 -D "$dir/head" -o "$dir/body" \
        -w '%{http_code}' "$@" "https://$host/$path")
    test "$status" = "$expected"
    if grep -Eiq '^(server|via|x-powered-by):|caddy|openssh|ubuntu|morndo/[0-9]' "$dir/head" "$dir/body"; then exit 1; fi
}
probe healthz 200
for path in missing MCP %2Fmcp /mcp mcp/ %6dcp; do
    probe "$path" 404
    test ! -s "$dir/body"
done
probe healthz 404 -H 'Host: other.example.invalid'
test ! -s "$dir/body"
probe mcp 401 -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"sample","version":"1"}}}'
head -c 32769 /dev/zero > "$dir/large"
probe mcp 413 --data-binary "@$dir/large"
echo "$message"

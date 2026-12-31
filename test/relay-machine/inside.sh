#!/usr/bin/env bash
set -euo pipefail
trap 'echo "Rehearsal failed at line $LINENO" >&2' ERR
export PATH=/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin
cd /root
site=relay.example.invalid
state=/var/lib/morndo-relay
until systemctl list-jobs >/dev/null 2>&1; do sleep 1; done
ready() {
    curl -fsS --retry 10 --retry-connrefused --retry-max-time 30 http://127.0.0.1:8765/healthz
}
apply() {
    echo "Applying test release"
    sha256sum morndo-relay > SHA256SUMS
    bash install.sh --apply "$site"
    ready
}
stamp() { systemctl show "$1" -p InvocationID --value; }
recall() {
    python3 -c 'import sqlite3; print(sqlite3.connect("file:/var/lib/morndo-relay/live/relay.sqlite3?mode=ro", uri=True).execute("select recall from state").fetchone()[0])'
}
case $1 in
    setup)
        cp /fixture/site/* .
        cp /fixture/public.toml .
        sed -i 's/# test certificate/tls internal/' Caddyfile
        # The container has no metadata service or Internet route.
        printf '#!/bin/sh\necho "status: done"\n' > /usr/local/sbin/cloud-init
        chmod 755 /usr/local/sbin/cloud-init
        # shellcheck disable=SC2016
        printf '#!/bin/sh\nif [ "$2" = https://dl.cloudsmith.io/public/caddy/stable/gpg.key ]; then cp /cache/stable/key.asc "$4"; else exec /usr/bin/curl "$@"; fi\n' > /usr/local/sbin/curl
        chmod 755 /usr/local/sbin/curl
        # APT verifies the unchanged Cloudsmith signature and package hashes.
        mkdir /caddy
        ln -s /cache/stable /caddy/stable
        # shellcheck disable=SC2016
        sed -i 's|\$repo/deb/debian|file:/caddy/stable|' install.sh
        systemctl enable --now ssh.socket
        useradd -m -g users operator
        ssh-keygen -A
        python3 /fixture/boot.py < /fixture/boot.json
        mountpoint -q "$state" || mount "$state"
        sha256sum morndo-relay > SHA256SUMS
        # Resolve boundaries from real commands so no test switch ships.
        for point in "apt-get update" "chmod 700" "systemctl daemon-reload"; do
            awk -v point="$point" '
                !cut && index($0, point) {
                    if (point == "chmod 700") print
                    print "    exit 88"
                    cut=1
                    if (point == "chmod 700") next
                }
                {print}
                END {if (!cut) exit 1}
            ' install.sh > interrupted.sh
            rc=0
            bash interrupted.sh --apply "$site" || rc=$?
            test "$rc" = 88
            test ! -f /etc/morndo/morndo-relay.sha256
            echo "Interrupted at $point"
        done
        apply
        rm /usr/local/sbin/curl
        systemd-analyze verify /etc/systemd/system/morndo-relay.service
        relay-check --on-machine
        passwd -S root | grep '^root L '
        passwd -S operator | grep '^operator L '

        ;;
    exercise)
        doc=$(mktemp /tmp/relay-start.XXXXXXXX)
        cat /fixture/start.json > "$doc"
        echo START | script -qec "relay-console start $doc" /dev/null
        test ! -f "$doc"
        umask 077
        relay-console grok > /run/grok
        relay-console asker > /run/asker
        test -s /run/asker
        get() {
            local status
            status=$(curl --resolve "$site:443:127.0.0.1" -sS -o /run/response -w '%{http_code}' --cacert /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt \
                -H @/run/auth -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
                -H 'Mcp-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: relay_fetch' \
                -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"relay_fetch","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"sample-grok","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}' "https://$site/mcp")
            echo "Authenticated response $status"
            test "$status" = 200
            grep -q structuredContent /run/response
        }
        sed 's/^/Authorization: Bearer /' /run/grok > /run/auth
        get
        a=$(stamp morndo-relay)
        b=$(stamp caddy)
        apply
        test "$(stamp morndo-relay)" = "$a"
        test "$(stamp caddy)" = "$b"
        cp /fixture/updated morndo-relay
        apply
        test "$(stamp morndo-relay)" != "$a"
        test "$(stamp caddy)" = "$b"
        echo "Rolling back"
        relay-console back
        ready
        cmp /fixture/site/morndo-relay /usr/local/bin/morndo-relay
        apply
        test "$(stamp caddy)" = "$b"
        systemctl kill --signal=KILL morndo-relay
        echo "Killed Relay"
        sleep 12
        ready
        recall > /root/last-recall
        systemctl stop morndo-relay
        umount "$state"
        systemctl mask --runtime var-lib-morndo\\x2drelay.mount
        systemctl daemon-reload
        if systemctl start morndo-relay; then echo "Started without mount"; exit 1; fi
        echo "Empty folder refused"
        test ! -d "$state/live"
        ;;
    reboot)
        ready
        systemctl is-active --quiet caddy
        test "$(recall)" -gt "$(cat /root/last-recall)"
        echo "Restart recalled the taps"
        systemctl stop morndo-relay
        umount "$state"
        mount -t tmpfs -o size=32m,mode=700 tmpfs "$state"
        cp -a /state/. "$state"
        chown morndo-relay:morndo-relay "$state"
        systemctl start morndo-relay
        ready
        dd if=/dev/zero of="$state/pad" bs=4096 count=8193 status=none 2>/dev/null || true
        if relay-console grok >/dev/null 2>/run/failure; then exit 1; fi
        grep -Ei 'full|space|storage' /run/failure
        ;;
esac

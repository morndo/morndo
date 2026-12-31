#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin
cd /root
site=relay.example.invalid
state=/var/lib/morndo-relay
until systemctl list-jobs >/dev/null 2>&1; do sleep 1; done
ready() {
    curl -fsS --retry 10 --retry-connrefused --retry-max-time 30 http://127.0.0.1:8765/healthz
}
apply() {
    sha256sum morndo-relay > SHA256SUMS
    bash install.sh --apply "$site"
    ready
}
stamp() { systemctl show "$1" -p InvocationID --value; }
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
        sed -i 's|https://dl.cloudsmith.io/public/caddy/stable/deb/debian|file:/cache/stable|' install.sh
        systemctl enable --now ssh.socket
        useradd -m operator
        ssh-keygen -A
        python3 /fixture/boot.py < /fixture/boot.json
        mountpoint -q "$state" || mount "$state"
        apply
        rm /usr/local/sbin/curl
        systemd-analyze verify /etc/systemd/system/morndo-relay.service
        relay-check --on-machine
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
            status=$(curl -sS -o /run/response -w '%{http_code}' --cacert /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt \
                -H @/run/auth -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
                -H 'Mcp-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: relay_fetch' \
                -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"relay_fetch","arguments":{}}}' "https://$site/mcp")
            test "$status" = 200
        }
        sed 's/^/Authorization: Bearer /' /run/grok > /run/auth
        get
        a=$(stamp morndo-relay)
        b=$(stamp caddy)
        apply
        test "$(stamp morndo-relay)" = "$a"
        test "$(stamp caddy)" = "$b"
        # A second executable with a distinct checksum, using the same schema.
        printf '\\0' >> morndo-relay
        apply
        test "$(stamp morndo-relay)" != "$a"
        test "$(stamp caddy)" = "$b"
        relay-console back
        ready
        cmp /fixture/site/morndo-relay /usr/local/bin/morndo-relay
        apply
        test "$(stamp caddy)" = "$b"
        systemctl kill --signal=KILL morndo-relay
        sleep 12
        ready
        systemctl stop morndo-relay
        umount "$state"
        if systemctl start morndo-relay; then exit 1; fi
        test ! -d "$state/live"
        ;;
    reboot)
        ready
        systemctl is-active --quiet caddy
        python3 -c 'import sqlite3; assert sqlite3.connect("file:/var/lib/morndo-relay/live/relay.sqlite3?mode=ro", uri=True).execute("select open from state").fetchone() == (0,)'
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

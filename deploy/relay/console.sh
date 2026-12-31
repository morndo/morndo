#!/usr/bin/env bash
set -euo pipefail
relay=(runuser -u morndo-relay -- /usr/local/bin/morndo-relay --settings /etc/morndo/relay.toml)
exec 9>/run/relay-install.lock
flock -n 9
mountpoint -q /var/lib/morndo-relay
test -f /var/lib/morndo-relay/live/relay.sqlite3
umask 077
case $1 in
    grok|asker) "${relay[@]}" key "$1" ;;
    start)
        file=${2:?}
        [[ $file =~ ^/tmp/relay-start\.[a-zA-Z0-9]+$ ]]
        trap 'rm -f "$file"' EXIT
        chown morndo-relay:morndo-relay "$file"
        "${relay[@]}" start-again --document "$file"
        ;;
    back)
        cd /usr/local/bin
        test -x morndo-relay.previous
        mv -f morndo-relay.previous morndo-relay
        systemctl restart morndo-relay
        rm -f /etc/morndo/morndo-relay.sha256
        ;;
    *) exit 2 ;;
esac

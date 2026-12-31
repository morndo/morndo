#!/usr/bin/env bash
set -euo pipefail
host=operator@${1:?supply relay name and action}
case ${2:?} in
    grok)
        test -t 1
        ssh "$host" sudo relay-console grok
        ;;
    asker)
        ssh "$host" sudo relay-console asker |
            ssh "${3:?supply asker login}" 'sudo -n bash -c '\''set -eu
                umask 077
                cd /etc/morndo/relay-asker
                f=$(mktemp)
                trap "rm -f $f" EXIT
                cat > "$f"
                test "$(wc -l < "$f")" = 1
                grep -Eq "^mrk_[A-Za-z0-9_-]{43}$" "$f"
                mv "$f" relay-key'\'''
        ;;
    start-again)
        doc=${3:?supply signed file}
        file=$(ssh "$host" 'set -eu; umask 077; f=$(mktemp /tmp/relay-start.XXXXXXXX); cat > "$f"; echo "$f"' < "$doc")
        [[ $file =~ ^/tmp/relay-start\.[a-zA-Z0-9]+$ ]]
        trap 'ssh "$host" rm -f "$file"' EXIT
        ssh -t "$host" sudo relay-console start "$file"
        ;;
    check) ssh "$host" sudo relay-check --on-machine ;;
    back) ssh "$host" sudo relay-console back ;;
    *) exit 2 ;;
esac

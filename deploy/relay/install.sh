#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
case ${1:-} in
    --stage)
        root=${2:?}
        bundle=${3:?}
        host=${4:?}
        test -d "$root"
        test "$root" != /
        ;;
    --apply)
        test "$EUID" = 0
        root=
        bundle=$PWD
        host=${2:?}
        ;;
    *)
        host=${1:?supply host, build directory and hub public settings}
        [[ $host =~ ^[a-z0-9][a-z0-9.-]+$ ]] || exit 2
        # The owner sends only the two public verification keys.
        stage=$(mktemp -d)
        trap 'rm -r "$stage"' EXIT
        cp -- Caddyfile morndo-relay.service caddy.conf nftables.conf install.sh check.sh console.sh "$2/morndo-relay" "$2/SHA256SUMS" "$stage/"
        grep -E '^(work|stop)_key = "[a-zA-Z0-9_-]{43}"$' "$3" > "$stage/public.toml"
        test "$(wc -l < "$stage/public.toml")" -eq 2
        # shellcheck disable=SC2029
        COPYFILE_DISABLE=1 tar -C "$stage" -cf - . | ssh "operator@$host" \
            "set -eu; umask 077; d=\$(mktemp -d); trap 'rm -r \"\$d\"' EXIT; tar -C \"\$d\" -xf -; sudo bash \"\$d/install.sh\" --apply $host"
        exit
        ;;
esac
[[ $host =~ ^[a-z0-9][a-z0-9.-]+$ ]] || exit 2
(cd "$bundle" && grep -Ex '[0-9a-f]{64}  morndo-relay' SHA256SUMS | sha256sum --strict -c -)
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
sed "s/relay\.example\.invalid/$host/g" Caddyfile > "$tmp/Caddyfile"
{
    echo 'listen = "127.0.0.1:8765"'
    echo 'database = "/var/lib/morndo-relay/live"'
    echo "allowed_hosts = [\"$host\"]"
    if [[ -z $root ]]; then cat "$bundle/public.toml"; fi
} > "$tmp/relay.toml"

if [[ -z $root ]]; then
    exec 9>/run/relay-install.lock
    flock -n 9
    cloud-init status --wait >/dev/null
    grep -qx 'ID=ubuntu' /etc/os-release
    grep -qx 'VERSION_ID="26.04"' /etc/os-release
    nft -c -f nftables.conf
    if ! cmp -s nftables.conf /etc/nftables.conf || ! nft list table inet relay >/dev/null 2>&1; then
        nft -f nftables.conf
    fi
    # shellcheck disable=SC2016
    if ! dpkg-query -W -f='${Status}' caddy 2>/dev/null | grep -q 'install ok installed'; then
        systemctl mask --runtime caddy
        curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o "$tmp/repo.asc"
        gpg --batch --dearmor -o "$tmp/caddy.gpg" "$tmp/repo.asc"
        install -m644 "$tmp/caddy.gpg" /usr/share/keyrings/caddy-stable-archive-keyring.gpg
        curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o "$tmp/repo.list"
        install -m644 "$tmp/repo.list" /etc/apt/sources.list.d/caddy-stable.list
        apt-get update
        DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
    fi
    systemctl unmask --runtime caddy
    install -d -m755 /etc/caddy
    if ! id morndo-relay >/dev/null 2>&1; then
        useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin morndo-relay
    fi
    install -d -o caddy -g caddy -m750 /var/log/caddy
    install -d -m755 /etc/morndo
    image=/var/lib/relay.ext4
    if [[ ! -e $image ]]; then
        test ! -f /etc/morndo/morndo-relay.sha256
        fallocate -l 512M "$image.new"
        mkfs.ext4 -q -F "$image.new"
        chmod 600 "$image.new"
        mv "$image.new" "$image"
    fi
    state=/var/lib/morndo-relay
    mkdir -p "$state"
    if ! grep -q "^$image " /etc/fstab; then
        cp -p /etc/fstab /etc/fstab.relay-new
        echo "$image $state ext4 loop,nodev,nosuid,noexec 0 0" >> /etc/fstab.relay-new
        mv /etc/fstab.relay-new /etc/fstab
    fi
    mountpoint -q "$state" || mount "$state"
    chown morndo-relay:morndo-relay "$state"
    chmod 700 "$state"
    # Validation runs as root. Keep it from creating the service log as root.
    mkdir "$tmp/validation"
    sed "s|/var/log/caddy/relay.log|$tmp/relay.log|" "$tmp/Caddyfile" > "$tmp/validation/Caddyfile"
    XDG_DATA_HOME="$tmp" XDG_CONFIG_HOME="$tmp" caddy validate --config "$tmp/validation/Caddyfile"
    if [[ -f /etc/morndo/relay.toml ]]; then
        diff -q <(grep '_key =' /etc/morndo/relay.toml | sort) <(sort "$bundle/public.toml")
    fi
fi

step=0
put() {
    local src=$1 dest=$root$2 mode=$3 group=${4:-root}
    mkdir -p "$(dirname "$dest")"
    if ! cmp -s "$src" "$dest" || [[ $(stat -c %a "$dest") != "$mode" ]] ||
        [[ -z $root && $(stat -c %U:%G "$dest") != "root:$group" ]]; then
        install -m "$mode" "$src" "$dest.new"
        if [[ -z $root ]]; then chown "root:$group" "$dest.new"; fi
        mv -f "$dest.new" "$dest"
    fi
    step=$((step+1))
    if [[ -n $root && ${RELAY_INTERRUPT:-0} == "$step" ]]; then exit 88; fi
}
put nftables.conf /etc/nftables.conf 644
put morndo-relay.service /etc/systemd/system/morndo-relay.service 644
put caddy.conf /etc/systemd/system/caddy.service.d/relay.conf 644
put "$tmp/Caddyfile" /etc/caddy/Caddyfile 644
put "$tmp/relay.toml" /etc/morndo/relay.toml 640 morndo-relay
put check.sh /usr/local/sbin/relay-check 755
put console.sh /usr/local/sbin/relay-console 755
bin=/usr/local/bin/morndo-relay
if [[ -f $root$bin ]] && ! cmp -s "$bundle/morndo-relay" "$root$bin"; then
    put "$root$bin" "$bin.previous" 755
fi
put "$bundle/morndo-relay" "$bin" 755
if [[ -n $root ]]; then exit 0; fi

# A receipt follows each successful activation. A cut before the receipt
# retries that service even when its files already match.
activate() {
    local unit=$1 receipt="/etc/morndo/$1.sha256"
    shift
    sha256sum "$@" > "$tmp/$unit"
    systemctl is-enabled --quiet "$unit" || systemctl enable "$unit"
    if ! cmp -s "$tmp/$unit" "$receipt" || ! systemctl is-active --quiet "$unit"; then
        systemctl restart "$unit"
        mv "$tmp/$unit" "$receipt"
    fi
}
systemctl daemon-reload
systemctl enable --now nftables
activate morndo-relay "$bin" /etc/morndo/relay.toml /etc/systemd/system/morndo-relay.service
activate caddy /etc/caddy/Caddyfile /etc/systemd/system/caddy.service.d/relay.conf

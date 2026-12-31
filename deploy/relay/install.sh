#!/usr/bin/env bash
set -euo pipefail
umask 077
caller=$PWD
cd "$(dirname "$0")"
case ${1:-} in
    --stage)
        root=${2:?}
        bundle=${3:?}
        host=${4:?}
        if [[ $root != /* ]]; then root=$caller/$root; fi
        if [[ $bundle != /* ]]; then bundle=$caller/$bundle; fi
        test -d "$root"
        test "$(cd "$root" && pwd -P)" != /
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
        bundle=${2:?supply build directory}
        public=${3:?supply public settings}
        if [[ $bundle != /* ]]; then bundle=$caller/$bundle; fi
        if [[ $public != /* ]]; then public=$caller/$public; fi
        cp -- Caddyfile morndo-relay.service caddy.conf nftables.conf install.sh check.sh console.sh "$bundle/morndo-relay" "$bundle/SHA256SUMS" "$stage/"
        grep -E '^(work|stop)_key = "[a-zA-Z0-9_-]{43}"$' "$public" > "$stage/public.toml"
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
    status=0
    cloud-init status --wait --long || status=$?
    [[ $status == 0 || $status == 2 ]] || exit "$status"
    grep -qx 'ID=ubuntu' /etc/os-release
    grep -qx 'VERSION_ID="26.04"' /etc/os-release
    nft -c -f nftables.conf
    if ! cmp -s nftables.conf /etc/nftables.conf || ! nft list table inet relay >/dev/null 2>&1; then
        nft -f nftables.conf
    fi
    repo=https://dl.cloudsmith.io/public/caddy/stable
    ring=/usr/share/keyrings/caddy-stable-archive-keyring.gpg
    list=/etc/apt/sources.list.d/caddy-stable.list
    # https://cloudsmith.io/~caddy/repos/stable/pub-keys/
    pinned=65760C51EDEA2017CEA2CA15155B6D79CA56EA34
    export GNUPGHOME=$tmp/gnupg
    mkdir "$GNUPGHOME"
    fingerprint() {
        gpg --batch --with-colons --show-keys "$1" |
            awk -F: '$1=="pub" {primary=1} $1=="fpr" && primary {print $10; primary=0}'
    }
    if [[ ! -s $ring || $(fingerprint "$ring") != "$pinned" ]]; then
        curl -fsSL "$repo/gpg.key" -o "$tmp/repo.asc"
        if [[ $(fingerprint "$tmp/repo.asc") != "$pinned" ]]; then
            echo "Unexpected Caddy signing key" >&2
            exit 1
        fi
        gpg --batch --dearmor -o "$tmp/caddy.gpg" "$tmp/repo.asc"
        install -m644 "$tmp/caddy.gpg" "$ring"
    fi
    echo "deb [signed-by=$ring] $repo/deb/debian any-version main" > "$tmp/source"
    if ! cmp -s "$tmp/source" "$list"; then
        install -m644 "$tmp/source" "$list"
        apt-get update --error-on=any
    fi
    # shellcheck disable=SC2016
    if ! dpkg-query -W -f='${Status}' caddy 2>/dev/null | grep -q 'install ok installed'; then
        systemctl mask --runtime caddy
        apt-get update --error-on=any
        DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
    fi
    systemctl unmask --runtime caddy
    version=$(dpkg-query -W -f='${Version}' caddy)
    if ! dpkg --compare-versions "$version" ge 2.11.0; then
        echo 'Upgrade Caddy to 2.11.0 or later before installing Relay.' >&2
        exit 1
    fi
    # Read the authenticated Release metadata for the repository we use.
    origin=$(awk '/^Origin:/ {print $2}' /var/lib/apt/lists/*caddy*stable*InRelease)
    test "$origin" = cloudsmith/caddy/stable
    echo "Unattended-Upgrade::Origins-Pattern:: \"origin=$origin\";" > "$tmp/updates"
    if ! cmp -s "$tmp/updates" /etc/apt/apt.conf.d/99relay-caddy; then
        install -m644 "$tmp/updates" /etc/apt/apt.conf.d/99relay-caddy
    fi
    install -d -m755 /etc/caddy
    if ! id morndo-relay >/dev/null 2>&1; then
        useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin morndo-relay
    fi
    install -d -o caddy -g caddy -m750 /var/log/caddy
    install -d -m755 /etc/morndo
    state=/var/lib/morndo-relay
    image=/var/lib/relay.ext4
    if ! mountpoint -q "$state" || grep -q "^$image " /etc/fstab; then
        if [[ ! -e $image ]]; then
            test ! -f /etc/morndo/morndo-relay.sha256
            fallocate -l 512M "$image.new"
            mkfs.ext4 -q -F "$image.new"
            chmod 600 "$image.new"
            mv "$image.new" "$image"
        fi
        mkdir -p "$state"
        if ! grep -q "^$image .*nofail" /etc/fstab; then
            cp -p /etc/fstab /etc/fstab.relay-new
            sed -i "\|^$image |d" /etc/fstab.relay-new
            echo "$image $state ext4 loop,nodev,nosuid,noexec,nofail 0 0" >> /etc/fstab.relay-new
            mv /etc/fstab.relay-new /etc/fstab
        fi
        mountpoint -q "$state" || mount "$state"
    fi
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
    sha256sum "$@" > "$tmp/$unit.sha256"
    systemctl is-enabled --quiet "$unit" || systemctl enable "$unit"
    if ! cmp -s "$tmp/$unit.sha256" "$receipt" || ! systemctl is-active --quiet "$unit"; then
        systemctl restart "$unit"
        mv "$tmp/$unit.sha256" "$receipt"
    fi
}
systemctl daemon-reload
systemctl enable --now nftables
activate morndo-relay "$bin" /etc/morndo/relay.toml /etc/systemd/system/morndo-relay.service
activate caddy /etc/caddy/Caddyfile /etc/systemd/system/caddy.service.d/relay.conf

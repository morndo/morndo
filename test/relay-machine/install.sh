#!/usr/bin/env bash
set -euo pipefail
test -s "$(dirname "$0")/../../deploy/relay/install.sh" || { echo "missing install.sh" >&2; exit 1; }
cd "$(dirname "$0")/../.."
d=$(mktemp -d)
trap 'rm -r "$d"' EXIT
root=$d/machine
mkdir "$root"
cp /bin/true "$d/morndo-relay"
cd "$d"
sha256sum morndo-relay > SHA256SUMS
cd - >/dev/null
install=(bash deploy/relay/install.sh --stage "$root" "$d" relay.example.invalid)
snapshot() {
    (cd "$root" && find . -type f -exec stat -c '%n %a %i %y' {} + | sort && find . -type f -exec sha256sum {} + | sort)
}
"${install[@]}"
test -x "$root/usr/local/bin/morndo-relay"
test -s "$root/etc/caddy/Caddyfile"
test -s "$root/etc/nftables.conf"
test -s "$root/etc/systemd/system/morndo-relay.service"
snapshot > "$d/expected"
"${install[@]}"
snapshot | diff "$d/expected" -
cp /bin/false "$d/morndo-relay"
if "${install[@]}"; then exit 1; fi
snapshot | diff "$d/expected" -
cp /bin/true "$d/morndo-relay"
for step in {1..40}; do
    root="$d/retry-$step"
    mkdir "$root"
    apply=(bash deploy/relay/install.sh --stage "$root" "$d" relay.example.invalid)
    if RELAY_INTERRUPT=$step "${apply[@]}"; then
        test "$step" -gt 5
        break
    else
        test "$?" -eq 88
    fi
    "${apply[@]}"
    diff -r "$d/machine" "$root"
done
test "$step" -lt 40
root=$d/machine
cp /bin/false "$d/morndo-relay"
(cd "$d" && sha256sum morndo-relay > SHA256SUMS)
"${install[@]}"
"${install[@]}"
cmp /bin/true "$root/usr/local/bin/morndo-relay.previous"
cmp /bin/false "$root/usr/local/bin/morndo-relay"

# Exercise the Mac entry point with both input paths relative to the checkout.
input=$(mktemp -d ./install.XXXXXXXX)
trap 'rm -r "$d" "$input"' EXIT
cp "$d/morndo-relay" "$d/SHA256SUMS" "$input/"
printf '%s_key = "%043d"\n' work 1 stop 2 > "$input/public.toml"
cat > "$d/ssh" <<'STUB'
#!/bin/sh
tar xf - -C "$DEST"
STUB
chmod +x "$d/ssh"
mkdir "$d/bundle"
DEST="$d/bundle" PATH="$d:$PATH" bash deploy/relay/install.sh relay.example.invalid "$input" "$input/public.toml"
cmp "$input/public.toml" "$d/bundle/public.toml"
cmp "$input/morndo-relay" "$d/bundle/morndo-relay"
echo 'Installer received both caller files.'

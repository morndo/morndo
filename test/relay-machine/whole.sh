#!/usr/bin/env bash
# The owner provides the offline Ubuntu dependencies and signed repository.
set -euo pipefail
cd "$(dirname "$0")/../.."
cache=${CACHE:-$PWD/offline-new}
bin=${BINARY:-$PWD/target/x86_64-unknown-linux-gnu/release/morndo-relay}
test -s "$cache/stable/key.asc"
label=morndo-relay-machine
id=relay-test-$$
net=$id-net
server=$id-site
name=relay.example.invalid
d=$(mktemp -d)
chmod 700 "$d"
cleanup() {
    for c in "$server" "$id"; do
        if docker inspect -f '{{json .Config.Labels}}' "$c" 2>/dev/null | grep -q "$label"; then
            docker rm -f "$c" >/dev/null
        fi
    done
    docker network rm "$net" >/dev/null 2>&1 || true
    docker image rm "$id" >/dev/null 2>&1 || true
    rm -r "$d"
}
trap cleanup EXIT
cp -R deploy/relay "$d/site"
python3 -c 'import json, yaml; print(json.dumps(yaml.safe_load(open("deploy/relay/first-boot.yaml"))))' > "$d/boot.json"
TEST_DOC="$d/start.json" node --input-type=module > "$d/public.toml" <<'JS'
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
for (const role of ["work","stop"]) {
    const {publicKey, privateKey} = generateKeyPairSync("ed25519");
    console.log(role + '_key = "' + publicKey.export({format:"jwk"}).x + '"');
    if (role === "stop") {
        const now = Math.floor(Date.now()/1000);
        const document = ["relay-start/1","stop=1","issued="+now,"until="+(now+600),
            "nonce="+randomBytes(16).toString("base64url"),""].join("\n");
        const signature = sign(null, Buffer.from(document), privateKey).toString("base64url");
        writeFileSync(process.env.TEST_DOC, JSON.stringify({document, signature}));
    }
}
JS
cargo build --offline --locked --release -j4 --target x86_64-unknown-linux-gnu -p morndo-relay --bin morndo-relay
cp "$bin" "$d/site/morndo-relay"
cargo rustc --offline --locked --release -j4 --target x86_64-unknown-linux-gnu -p morndo-relay --bin morndo-relay -- -C debuginfo=1 -C strip=none
cp "$bin" "$d/updated"
if cmp -s "$d/site/morndo-relay" "$d/updated"; then exit 1; fi
cp test/relay-machine/{boot.py,inside.sh,limits.py} "$d/"
docker network create --label "$label" --internal "$net" >/dev/null
docker create --label "$label" --name "$id" --pull never --network none \
    -v "$cache:/cache:ro" ubuntu:26.04 bash -ec '
    export DEBIAN_FRONTEND=noninteractive
    printf "#!/bin/sh\\nexit 101\\n" > /usr/sbin/policy-rc.d
    chmod +x /usr/sbin/policy-rc.d
    for p in /cache/debs/*.deb; do
        n=${p##*/}
        case "$n" in
            gcc-16-base.deb|libgcc-s1.deb|libstdc++6.deb) ;;
            *) if dpkg-query -W -f="\${Status}" "${n%.deb}" 2>/dev/null | grep -q "install ok installed"; then continue; fi ;;
        esac
        set -- "$@" "$p"
    done
    apt-get -y --no-install-recommends install "$@" > /run/packages.log 2>&1 || { tail /run/packages.log; exit 1; }
    rm /usr/sbin/policy-rc.d
    rm -f /etc/apt/sources.list.d/ubuntu.sources
    mkdir -p /var/lib/morndo-relay /state
    echo "/state /var/lib/morndo-relay none bind,nofail 0 0" >> /etc/fstab
    systemctl enable ssh.socket
    ' >/dev/null
docker start -a "$id"
docker commit --change "LABEL $label=1" "$id" "$id" >/dev/null
docker run --name "$server" --pull never --label "$label" --network "$net" --network-alias "$name" \
    --cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt apparmor=unconfined \
    --cgroupns=private --tmpfs /run --tmpfs /tmp --stop-signal SIGRTMIN+3 \
    -v "$cache:/cache:ro" -v "$d:/fixture:ro" -d "$id" bash -ec \
    'mount -o remount,rw /sys/fs/cgroup; exec /sbin/init' >/dev/null
inside() { docker exec "$server" bash /fixture/inside.sh "$1"; }
inside setup
docker cp "$server:/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt" "$d/root.crt"
docker run --rm --pull never --label "$label" --network "$net" -v "$d:/fixture:ro" "$id" \
    bash -ec 'export CURL_CA_BUNDLE=/fixture/root.crt
        function nmap() { /usr/bin/nmap --min-rate 5000 --max-retries 1 "$@"; }
        export -f nmap
        bash /fixture/site/check.sh relay.example.invalid'
docker run --rm --pull never --label "$label" --network "$net" -v "$d:/fixture:ro" "$id" \
    python3 /fixture/limits.py > "$d/slots" &
caller=$!
for _ in {1..50}; do
    if grep -q 'Share filled' "$d/slots"; then break; fi
    sleep 0.1
done
grep 'Share filled' "$d/slots"
docker run --rm --pull never --label "$label" --network "$net" -v "$d:/fixture:ro" "$id" \
    curl -fsS --max-time 2 --cacert /fixture/root.crt "https://$name/healthz"
wait "$caller"
echo 'Second caller served'
inside exercise
docker restart -t 25 "$server" >/dev/null
inside reboot
echo "Machine rehearsal passed."

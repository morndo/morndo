#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
d=$(mktemp -d)
trap 'rm -r "$d"' EXIT
export PATH="$d:$PATH" BUILDER=builder.example.invalid BUILD_WITH='nice -n 10 bash' BUILD_DIR=sample
cat > "$d/ssh" <<'STUB'
#!/usr/bin/env bash
# The wrapper hides a failed script and returns a stale, consistent pair.
cat > "$FIXTURE/script"
cd "$FIXTURE"
echo stale > morndo-relay
chmod +x morndo-relay
shasum -a 256 morndo-relay > SHA256SUMS
if [[ $MODE == missing ]]; then
    tar cf - morndo-relay SHA256SUMS
else
    if [[ $MODE == fresh ]]; then
        awk '/^bash deploy\/relay\/build.sh / {print $3, $4}' script > BUILT
    else
        echo "stale attempt" > BUILT
    fi
    cat SHA256SUMS >> BUILT
    tar cf - morndo-relay SHA256SUMS BUILT
fi
exit 0
STUB
chmod +x "$d/ssh"
export FIXTURE=$d
for MODE in missing stale; do
    export MODE
    if bash deploy/relay/package.sh "$d/out"; then echo 'accepted stale build' >&2; exit 1; fi
    test ! -e "$d/out/morndo-relay"
done
grep -q BUILD_WITH deploy/relay/package.sh
if grep -Eq 'sleep 60|[.]nvm' deploy/relay/package.sh; then exit 1; fi

relative=$(mktemp -d ./package.XXXXXXXX)
trap 'rm -r "$d" "$relative"' EXIT
MODE=fresh bash deploy/relay/package.sh "$relative/release"
cmp "$relative/release/morndo-relay" "$d/morndo-relay"
echo 'Release in caller directory.'

# The same relative spelling from another directory must stay there.
kit=$PWD/deploy/relay
(
    cd "$relative"
    MODE=fresh bash "$kit/package.sh" "$relative/nested"
    cmp "$relative/nested/morndo-relay" "$d/morndo-relay"
)

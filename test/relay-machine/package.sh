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
shasum -a 256 morndo-relay > SHA256SUMS
tar cf - morndo-relay SHA256SUMS
exit 0
STUB
chmod +x "$d/ssh"
export FIXTURE=$d
if bash deploy/relay/package.sh "$d/out"; then echo 'accepted stale build' >&2; exit 1; fi
test ! -e "$d/out/morndo-relay"
grep -q BUILD_WITH deploy/relay/package.sh
if grep -Eq 'sleep 60|[.]nvm' deploy/relay/package.sh; then exit 1; fi

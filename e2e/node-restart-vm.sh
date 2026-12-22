#!/bin/bash
# A node agent that crashes or restarts must leave its lanes running, also when it started while the machine was still
# booting. This runs a real fleet and a real agent as units of a throwaway user's own systemd, starts one lane, kills the
# agent, restarts it, and looks for the same tmux server and the same process in the lane each time.
#
# For a throwaway machine only (CI's runner): it makes a user, gives it linger and restarts its systemd.
# Usage, as root: MORNDO_THROWAWAY_MACHINE=1 bash e2e/node-restart-vm.sh <repository> <node binary>
set -euo pipefail
[ "${MORNDO_THROWAWAY_MACHINE-}" = 1 ] || { echo "refused: only for a throwaway machine (MORNDO_THROWAWAY_MACHINE=1)" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "refused: needs root" >&2; exit 2; }
REPO=$(realpath "$1")
NODE=$(realpath "$2")
NAME=morndocheck
HOME_DIR=/srv/$NAME
SRC=/srv/$NAME-src

! id -u "$NAME" >/dev/null 2>&1 || { echo "refused: the user $NAME exists already" >&2; exit 2; }
useradd --create-home --home-dir "$HOME_DIR" --shell /bin/bash "$NAME"
ID=$(id -u "$NAME")
# The checkout can sit in a home only its owner may enter.
mkdir -p "$SRC"
mount --bind "$REPO" "$SRC"
# The lane's program: it only has to stay.
printf '#!/bin/sh\nexec sleep 100000\n' > /usr/local/bin/claude
chmod 755 /usr/local/bin/claude

as() { runuser -u "$NAME" -- env -C "$HOME_DIR" HOME="$HOME_DIR" XDG_RUNTIME_DIR="/run/user/$ID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$ID/bus" "$@"; }
SOCK=$HOME_DIR/.local/state/morndo-fleet/fleet.sock
api() { local path=$1; shift; as curl -fsS -m 40 -H "x-morndo-client: lanes" --unix-socket "$SOCK" "$@" "http://fleet$path"; }
within() { local s=$1; shift; for _ in $(seq "$s"); do if "$@" >/dev/null 2>&1; then return 0; fi; sleep 1; done; return 1; }
agent_pid() { as systemctl --user show morndo-node.service -p MainPID --value; }
online() { [ "$(api /v1/nodes | jq -r '.[] | select(.name == "node-1") | .status')" = online ]; }
log() { journalctl --no-pager -o cat _SYSTEMD_USER_UNIT=morndo-node.service; }
failed() { echo "FAIL $*"; echo "--- agent log"; log | tail -40; echo "--- units"; as systemctl --user list-units --no-pager 'morndo*' '*.scope' || true; as systemctl --user list-jobs --no-pager || true; exit 1; }
tm() { as tmux -u "$@"; }

as mkdir -p .config/systemd/user .config/morndo-node work
UNITS=$HOME_DIR/.config/systemd/user
# The unit as Morndo installs it, with this checkout's agent as its program.
sed "s#^ExecStart=.*#ExecStart=$NODE $SRC/apps/node-agent/src/main.ts run#" "$REPO/apps/updater/units/morndo-node.service" > "$UNITS/morndo-node.service"
cat > "$UNITS/morndo-fleet.service" <<UNIT
[Service]
ExecStart=$NODE $SRC/apps/fleet/src/main.ts serve
[Install]
WantedBy=default.target
UNIT
# A machine that is still booting: default.target waits for everything it wants, and this takes a while.
cat > "$UNITS/slow-boot.service" <<UNIT
[Service]
Type=oneshot
ExecStart=/bin/sleep 25
[Install]
WantedBy=default.target
UNIT
# GitHub's image names its own user's runtime directory in /etc/environment, for every user of the machine. With that one
# the agent reaches no systemd at all, and the run would say nothing about a boot.
grep -E '^(DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)=' /etc/environment || echo "/etc/environment names no runtime directory"
mkdir -p "$UNITS/morndo-node.service.d"
printf '[Service]\nEnvironment=XDG_RUNTIME_DIR=/run/user/%s DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/%s/bus\n' "$ID" "$ID" > "$UNITS/morndo-node.service.d/bus.conf"
chown -R "$NAME:" "$UNITS"

loginctl enable-linger "$NAME"
within 20 as systemctl --user show -p Version || failed "the user's systemd did not start"
as systemctl --user daemon-reload
as systemctl --user start morndo-fleet.service
within 30 test -S "$SOCK" || failed "the fleet did not start"
JOIN=$(as "$NODE" "$SRC/apps/fleet/src/main.ts" node add node-1 | grep -m1 '^morndo-join:1:')
as "$NODE" "$SRC/apps/node-agent/src/main.ts" join "$JOIN" >/dev/null
as systemctl --user enable -q morndo-fleet.service morndo-node.service slow-boot.service

echo "== boot"
systemctl stop "user@$ID.service"
systemctl start "user@$ID.service" &
# Its answer or its error ("could not start the tmux server ..."): only "scoped" passes, checked at the end, so that a
# failing run still shows what became of the lane.
hosted() { log | grep -q 'tmux server'; }
within 24 hosted || failed "the agent did not start while the machine was booting"
BOOT=$(as systemctl --user is-active default.target || true)
[ "$BOOT" != active ] || failed "default.target was up already: this run did not try a boot"
SAID=$(log | grep -m1 'tmux server')
echo "default.target was $BOOT when the agent said: $SAID"
wait
within 40 online || failed "the node did not come online"

echo "== a lane"
api /v1/op -H 'content-type: application/json' -d "$(jq -n --arg cwd "$HOME_DIR/work" '{node: "node-1", op: "lane.start", args: {name: "kept", cwd: $cwd}, key: "lane:kept", timeoutMs: 30000}')" | tee /tmp/lane.json; echo
WORKER=$(jq -r '.result.workerId // empty' /tmp/lane.json)
[ -n "$WORKER" ] || failed "the lane did not start"
SERVER=$(tm display-message -p '#{pid}')
LANE=$(tm list-panes -a -F '#{window_name} #{pane_pid}' | awk '$1 == "kept" { print $2 }')
echo "tmux server $SERVER in $(cut -d: -f3 "/proc/$SERVER/cgroup")"
echo "lane        $LANE in $(cut -d: -f3 "/proc/$LANE/cgroup")"
echo "agent       $(agent_pid) in $(cut -d: -f3 "/proc/$(agent_pid)/cgroup")"

lane_lives() {
  [ "$(tm display-message -p '#{pid}' 2>/dev/null)" = "$SERVER" ] || failed "$1: the tmux server is gone"
  [ "$(tm list-panes -a -F '#{window_name} #{pane_pid}' | awk '$1 == "kept" { print $2 }')" = "$LANE" ] || failed "$1: the lane's process is gone"
  seen() { [ "$(api /v1/lanes/kept | jq -r '.workerId')" = "$WORKER" ]; }
  within 40 seen || failed "$1: the fleet does not list the same lane"
  echo "ok   $1: same tmux server, same process in the lane, same lane in the fleet"
}
new_agent() { local pid; pid=$(agent_pid); [ "$pid" != 0 ] && [ "$pid" != "$1" ] && online; }

OLD=$(agent_pid)
echo "== crash (kill -9 $OLD)"
kill -9 "$OLD"
within 60 new_agent "$OLD" || failed "the agent did not come back after the crash"
lane_lives "crash"

OLD=$(agent_pid)
echo "== restart"
as systemctl --user restart morndo-node.service
within 60 new_agent "$OLD" || failed "the agent did not come back after the restart"
lane_lives "restart"

case "$(cut -d: -f3 "/proc/$SERVER/cgroup")" in */morndo-node.service*) failed "the tmux server sits in the agent's unit" ;; esac
case "$SAID" in *"tmux server: scoped") ;; *) failed "during the boot the agent did not give tmux its own scope: $SAID" ;; esac

# A server that sits in the unit already, left there by an agent that used no scope and a stop that spared it: the next
# agent must say so and not "scoped".
echo "== a server left in the unit"
tm kill-server
as systemctl --user stop morndo-node.service
drop() { printf '[Service]\nKillMode=process\n%s\n' "$1" > "$UNITS/morndo-node.service.d/left.conf"; as systemctl --user daemon-reload; }
last() { log | grep 'info: tmux server' | tail -1; }
drop "Environment=MORNDO_TMUX_NO_SCOPE=1"
as systemctl --user start morndo-node.service
within 30 online || failed "the agent without a scope did not come online"
LEFT=$(tm display-message -p '#{pid}')
drop ""
OLD=$(agent_pid)
as systemctl --user restart morndo-node.service
within 60 new_agent "$OLD" || failed "the agent did not come back beside the server in its unit"
[ "$(tm display-message -p '#{pid}')" = "$LEFT" ] || failed "the server in the unit did not outlast the stop: nothing was tried"
case "$(last)" in *"tmux server: in-unit") echo "ok   it says: $(last)" ;; *) failed "a server in the unit, but the agent said: $(last)" ;; esac
log | grep -q 'warn: the tmux server runs inside this service' || failed "the agent did not warn"
echo "PASS"

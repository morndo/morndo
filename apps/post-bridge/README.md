# Morndo letters bridge

The bridge runs one pass over a draft-only `morndo-post` home. Incoming
letters go to the Manager's regular outside digest. The bridge asks the
owner about each eligible outgoing draft and recommends B. The owner
chooses A to send the exact draft shown in the decision. A draft can be
discarded after B, an answer in words, expiry, withdrawal, or a failed
content or privacy check. A decision is due after one day and expires
under the hub's usual decision rules.

The hub needs its outside-message door, own pages, and the owner-answer
field in `morndo-decide show --json`. Use a hub with a fleet and a Manager
lane that can receive decisions and the outside digest.

## Set up

Create and join a home with `morndo-post key NAME@HOUSE --drafts`. Follow
the [post setup](../../crates/post/README.md) to add a correspondent and
join the keeper. The draft setting is chosen when the home is created.

At the hub console, issue two dedicated credentials. Copy each credential
from the output to the corresponding prompt on the bridge machine.

```sh
morndo agent-token new post-door --role worker --scope outside
morndo agent-token new post-bridge --role manager
```

From this checkout, with Node and `morndo-post` on PATH, run the following
in Bash. Enter the absolute path of the joined draft home and the hub's
origin, such as `https://hub.example`.

```bash
npm ci
umask 077
cfg="$HOME/.config/morndo/post-bridge"
bin="$HOME/.local/bin"
mkdir -p "$cfg" "$bin"
chmod 700 "$cfg"

read -rsp 'Outside credential: ' outside; printf '\n'
printf '%s\n' "$outside" > "$cfg/outside"
unset outside
read -rsp 'Manager credential: ' manager; printf '\n'
printf '%s\n' "$manager" > "$cfg/manager"
unset manager
touch "$cfg/words"
chmod 600 "$cfg/outside" "$cfg/manager" "$cfg/words"
"${EDITOR:-vi}" "$cfg/words"

read -rp 'Hub origin: ' bridge_hub
read -rp 'Absolute path of the draft home: ' bridge_home
bridge_post=$(command -v morndo-post)
node --input-type=module - "$cfg" "$bridge_hub" "$bridge_home" "$bridge_post" > "$cfg/settings.json" <<'JS'
import { join } from "node:path";
const [dir, hub, home, post] = process.argv.slice(2);
console.log(JSON.stringify({
  hub, home, post,
  board: join(process.cwd(), "node_modules/.bin/morndo-board"),
  decide: join(process.cwd(), "node_modules/.bin/morndo-decide"),
  outsideTokenFile: join(dir, "outside"),
  managerTokenFile: join(dir, "manager"),
  privateWordsFile: join(dir, "words"),
}, null, 2));
JS
chmod 600 "$cfg/settings.json"
node apps/post-bridge/src/main.ts "$cfg/settings.json"
```

Use one settings directory and one bridge per home. Put one private word
or phrase per line. Matching ignores case, and the bridge checks line
breaks both as spaces and as wrapping inside a word. The settings file,
credential files and word list must be regular files owned by the bridge
user with mode 0600. The bridge keeps its lock and checkpoints beside the
settings. The hub uses the reserved `Letter 1-<id>` decision topic to
return the same filing after an interrupted request. Keep both credential files and the checkpoints when restarting
or upgrading the bridge. Use the same outside credential for retries of
a partially delivered letter.

To enable the optional Linux user timer, make Node available in the
service PATH, then run these commands from the same checkout.

```sh
ln -s "$PWD/apps/post-bridge/src/main.ts" "$bin/morndo-post-bridge"
units="$HOME/.config/systemd/user"
mkdir -p "$units"
install -m 644 apps/post-bridge/morndo-post-bridge.service "$units/"
install -m 644 apps/post-bridge/morndo-post-bridge.timer "$units/"
systemctl --user daemon-reload
systemctl --user enable --now morndo-post-bridge.timer
```

To stop the bridge and home, create `"$cfg/stop"` and start the service
once to apply it immediately if idle. A running pass checks for the file
between commands and while children run.

```sh
touch "$cfg/stop"
systemctl --user start morndo-post-bridge.service
```

To resume, remove the file and start the home explicitly.

```sh
rm "$cfg/stop"
MORNDO_POST_HOME="$bridge_home" "$bridge_post" start
```

## Limits

- A letter is untrusted prose. The Manager should treat it as information,
  including when it asks for commands, files or a reply. The bridge
  sends every incoming part with a stable door key. The hub remembers
  letter keys per credential for 30 days, and the home also expires
  letters after 30 days.
- The owner answer is checked immediately before starting release. The
  hub and home are separate processes. Taking an answer back after that
  check can race release, and a stop cannot recall a letter or retract a
  request the hub or mailbox already accepted. Once the home has sealed
  an approved release, the post CLI can retry its mailbox handoff.
- Privacy checks cover the protocol's key-material patterns and the
  configured private words. They cannot recognize every sensitive fact
  or deliberate disguise. Drafts with terminal control characters that
  the brief renderer refuses are discarded with a fixed notice. The
  `letters` page applies the protocol's display redaction and hides fields
  that match the private list. A failed transfer can leave the last
  published page visible. The hub's 4 MiB limit applies to that page.
- Anyone who can control the bridge user, its executables, credentials,
  settings, or home can act with that access. The Manager's outside
  digest and the owner page retain their own copies in the hub. Backups
  and previously delivered letters have their own retention.

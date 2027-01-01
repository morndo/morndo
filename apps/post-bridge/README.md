# Morndo letters bridge

The bridge runs one pass over a draft-only `morndo-post` home. Incoming
letters go to the Manager's regular outside digest. The bridge asks the
owner about each eligible outgoing draft and recommends B. The owner
chooses A to send the exact draft shown in the decision. A draft can be
discarded after B, an answer in words, expiry, withdrawal, or a failed
content or privacy check. A decision is due one day after the hub files it and expires
under the hub's usual decision rules. During a filing outage the draft
waits and the Manager gets one notice. A settled decision still counts
if the owner chose the first version's A, **Send it**. Taking the answer
back, withdrawal and decline prevent release.

Use a hub that reports post bridge decision API version 3 from
`morndo-decide list --capabilities --json`. The bridge requires
`postBridgeDecisionVersion: 3`, first-version filing lookup, and the
owner provenance, shown label and version on answers. A stock 0.12.0 hub and earlier bridge preview builds lack
this version. Use the board and decide commands from this checkout.
The hub also needs a fleet and a Manager lane that can receive decisions
and the outside digest.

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
or phrase per line. Matching applies Unicode NFKC and full case
folding, then ignores whitespace. Each place can be wrapped or spaced
independently, even inside a word. The settings file,
credential files and word list must be regular files owned by the bridge
user with mode 0600. The bridge keeps its lock and checkpoints beside the
settings. A letter is identified by its sender and id. The hub uses the
reserved `Letter 1-<key>` decision topic to return the same filing after
an interrupted request. Keep both credential files and the checkpoints
when restarting or upgrading the bridge. Use the same outside credential
for retries of a partially delivered letter. The first pass after an
upgrade from the bare-id preview can replay previously opened letters.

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

## Pass outcomes

The bridge runs one inbox check. The post program drains its own bounded
mailbox pages and keeps its continuation for future checks. The bridge
uses paged local history and opens up to 32 letters per pass. It tries
previously failed opens after fresh letters. It also picks up letters
already opened by hand or by an interrupted pass. It checkpoints a
sender/id pair only after the outside door accepts every part. The
owner's decision shows the receiver's full line. A draft without a
saved line is discarded and has to be composed again.

| Post exit | Bridge outcome |
| --- | --- |
| 0 | Use the result and continue. |
| 64, 65, 69 | Report a command, input or setup failure by exit code. |
| 66 | Skip a letter that vanished during read, discard or release. A missing home or failed history lookup fails the pass. |
| 67 | Leave remaining work in post and send one fixed refusal notice for the continuing condition. |
| 68 | Discard a release whose digest no longer matches. The owner must review a new draft to send it. |
| 70 | End the pass when the home or keeper has stopped. |
| 74, 76 | Report a failed pass and retry on the next run. An inbox failure can still leave cached opened mail deliverable. |
| 75, 77 | Leave remaining work in post and send one fixed limit notice for the continuing condition. |
| 78 | Treat the inbox as having no further work. The bridge does not long-poll. |

Post records incoming refusals, held-quota warnings and missing letters
in history. The bridge issues up to 16 fixed notices per pass, one per
history notice ID, and keeps the
post diagnostics out of the Manager's digest. A sealed outgoing
letter that is still held gets a single fixed waiting notice. An inbox
check or open has a 50-second child deadline. The other children have
an eight-second deadline, and each child has a 12 MiB output ceiling. Local history pages hold at
most 128 letters.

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
  or deliberate disguise. The bridge's display rule in
  `src/privacy.ts` refuses controls, format characters, unassigned
  characters, invisible characters and nonstandard blanks. Space,
  tabs, line breaks and visible emoji characters are allowed. The
  same approval rule runs before filing and before release. The post
  program's `crates/post/src/text.rs` sanitizer handles terminal output. The
  `letters` page applies the protocol's display redaction and hides fields
  that match the private list. A failed transfer can leave the last
  published page visible. Under the hub's 4 MiB limit, the page keeps the
  newest letters and counts the older letters it omits. Unopened letters
  show size and state.
- The same user on this machine can use `morndo-post release` without
  the owner's answer. Give composing agents a different OS user and
  keep the draft home private to the bridge user. When mail leaves
  without a recorded bridge release attempt, the Manager gets one
  notice and the page says “sent without release”. An interrupted
  approved release attempt can be indistinguishable from a separate
  release in the same interval. Anyone who controls the bridge
  executables, credentials, settings, or home can act with that access. The Manager's outside
  digest and the owner page retain their own copies in the hub. Backups
  and previously delivered letters have their own retention.

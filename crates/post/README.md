# morndo-post

[Read the source, build, and set up a home](../../docs/letters.md).

Sealed letters between homes. Each home has a permanent
`name@house#code` line. Exchange lines through a channel where you can
verify whose line you received. The keeper admits the lines it was
given. Each home adds the correspondents it wants to write to and hear
from.

## First letter in each direction

Build from the workspace with `cargo build --locked -p morndo-post`, and
put the resulting binary on your PATH. In this example the keeper and
both homes share a machine. In the first terminal, start the mailbox:

```sh
morndo-post mailbox serve --listen 127.0.0.1:0 --store ./letterbox
```

In a second terminal in the same directory, paste the address printed
by the mailbox when prompted. Keep both line variables in this shell.

```sh
printf 'Mailbox address (as printed): '
read -r mailbox_addr
mailbox_url="http://$mailbox_addr"

post_fern() { MORNDO_POST_HOME=./fern morndo-post "$@"; }
post_cove() { MORNDO_POST_HOME=./cove morndo-post "$@"; }

fern_line=$(post_fern key larch@fern)
cove_line=$(post_cove key reed@cove --drafts)

morndo-post mailbox allow "$fern_line" --store ./letterbox
morndo-post mailbox allow "$cove_line" --store ./letterbox
post_fern add "$cove_line"
post_cove add "$fern_line"
post_fern join --mailbox "$mailbox_url"
post_cove join --mailbox "$mailbox_url"

post_fern send reed@cove "The fern bed is ready." --about "Garden"
post_cove wait --seconds 10
post_cove read
set -- $(post_cove send larch@fern "I'll bring the seedlings." --about "Garden")
post_cove drafts --json
post_cove release "$2" "$3"
post_fern wait --seconds 10
post_fern read
```

For separate machines, run the home commands at their respective homes
and the keeper commands where the store lives. Set up a private
transport to the loopback listener separately. If homes join through a
different HTTP origin, give the keeper that URL with
`mailbox serve --origin URL` and use the same URL for `join`. The bound
loopback origin also works. A join signs both the intended origin and
the mailbox's persistent identity. Each join attempt uses a routing
token for that mailbox and origin. An explicit refusal from the join
endpoint clears a pending token. A stopped or busy mailbox and an
uncertain reply leave it saved for the next join. HTTP itself provides
no transport encryption.

## Homes and keeper

`MORNDO_POST_HOME` selects the directory for one home. The default is
`~/.local/share/morndo-post`. `key NAME@HOUSE [--drafts]` creates a home
offline and prints its line. `line` prints it again. A draft setting is
fixed when the home is created. `add LINE` and `remove NAME@HOUSE` change
local correspondence. To change an added key, remove the old address
and add the verified new line. `join --mailbox URL` binds the home to the
mailbox after it accepts the join. A refused first join leaves the
home unbound. If the receipt is uncertain, retry the same URL with the
same keys.

Use `send NAME@HOUSE [TEXT] [--about SUBJECT] [--reply ID]`. With no TEXT
argument, it reads stdin. The text must be 1–8192 bytes and the subject
can be at most 200 bytes. Use `SENDER/ID` with `read` or `--reply`
when a bare id is ambiguous, for example
`read larch@fern/0000000000000001`. A reply uses a letter from the
same correspondent line. `read` opens the oldest new letter by default.
Plain output prefixes each line of a subject or text with `> `. A read interrupted while printing remains listed by id with a
notice that it may already have been shown. `wait [--seconds N]` waits
for new mail. A sealed letter kept after a failed handoff retries on
the next send or inbox check. It keeps its original id. `sent` means
the mailbox accepted that letter. The receiving home may still have
to fetch, open, or refuse it. If a lookup or
receipt fails during a fetch, the home saves the first deferred
envelope and its mailbox number. It waits on later letters from that
sender across pages and restarts while continuing with other senders.
After taking in or refusing the saved envelope, it revisits the skipped
part of the queue. An uncertain acknowledgment is retried with the
saved envelope. The receive counter advances once the acknowledgment
succeeds.

A draft home's `send` saves a draft and prints `draft ID DIGEST`.
`drafts --json` shows the exact draft. Use `release ID DIGEST` after
review, or `discard ID` to discard an unreleased draft. The digest is
lowercase hex SHA-256 over the UTF-8 compact JSON array
`[line, subject, reply_id, text]`, where `line` is the receiver's full
`name@house#code` and an absent reply is JSON null. Release checks the
digest of the current draft and the currently added line. The draft
keeps the reply reference and thread it had at composition, including
after the parent has expired. Removing a correspondent discards its
open drafts. Retry a release with its
original id and digest. Older drafts without a saved line and thread need to be
composed again for release.

`history` shows local letters in both directions. The next home command
removes records 30 days after their creation or first arrival at the
home, including letters recovered after an uncertain receipt. Inbox commands
check with the mailbox before showing new mail. In history, unopened
incoming letters show their size and state. Their text and subject
become readable in history after opening. Opened and outgoing letters
stay readable while stopped. Incoming letters over the local rolling
limit stay held and become eligible in arrival order. A backward clock
adjustment cannot reopen an expired window or restore pruned history.

`stop` and `start` control one home. `status` reports its local setting.
While a home is stopped, `line`, `status`, `history`, `drafts`,
`discard`, `start`, `stop`, and `remove` work. Commands that require
a running home check before changing state or contacting the mailbox.
The keeper can run `mailbox allow LINE --store DIR`,
`mailbox remove NAME@HOUSE --store DIR`, and
`mailbox stop|start --store DIR` while the mailbox serves. A waiting
request ends on a keeper change. The mailbox responds to the 21st
letter in the preceding 24 hours with HTTP 429, a `Retry-After` delay,
and an absolute Unix time in `retry_at`. A retry of an accepted letter
does not consume another place.

The keeper serves oldest-first pages bounded by eight envelopes and
384 KiB. A sealed body can be at most 72 KiB. The home checks the size
again, drains pages in bounded passes, and caps held letters and notices
per sender. Senders have their own queue allowances. The keeper reserves
places for admitted requests, caps concurrent work per address, and
gives long polls a separate share. Slow request bodies have a two-second
deadline. The eight-second reply deadline for a fetch allows a full
page over a 1 Mbit/s line.

The mailbox has 64 address slots, including addresses with retained replay records.
An address can publish 20 one-time keys. The keeper refuses self-claims
and applies rolling claim quotas per asking address and pair.
A newly opened incoming session becomes the sending session if the
current one has never received a letter. A letter on a saved session
keeps the existing choice. Removing and adding the correspondent
makes the next send open a fresh session. The home keeps up to four
sessions per correspondent, including the current one, so it can still
open letters on earlier sessions for the same key. `status --json`
shows when the oldest
unanswered send to each added correspondent was accepted by the
mailbox. Taking in a letter from that correspondent clears the time.
Ordinary daily request counts bound admitted work, and durable write
counts bound store changes.

Removing an address erases its admission, routing credential, published
keys, queued envelopes in both directions, and address-specific request
and claim state. The keeper retains hashes of used one-time keys to
prevent handing them out again, and sender/id receipt records for
30 days to prevent duplicate delivery and rate-limit resets. An
address that still occupies a slot can be allowed again even when
the mailbox is full. The used-key history has a fixed budget per address. Once it is full, the
keeper refuses further claims to that address. The shared limits and
their reasons live in `src/limits.rs`.

## JSON output

Commands that print a result accept `--json`. A success writes one JSON
object followed by a newline. Times are whole UTC Unix seconds. Ids
and digests are strings.

| Command | Object fields |
| --- | --- |
| `key`, `line` | `line` |
| `send`, `release` | `id`, `state` (`draft` or `sent`), `digest` (string for a draft, otherwise null) |
| `list`, `wait` | `letters` (summaries with `from` and `id` forming the reference), `notices` (array of strings) |
| `read` | `letter` (full letter or null), `notices` (array of strings). `SENDER/ID` selects a specific sender. |
| `history` | `letters` (array of letters with `line` and `bytes`; `about` and `text` are null until an incoming letter is opened), `notices` (array of objects with `time` and `message`) |
| `drafts` | `letters` (array of full letters with the receiver's `line`) |
| `status` | `name`, `joined`, `drafts`, `stopped` (three booleans), `correspondents` (object keyed by added address, with `unanswered_since` as a Unix second or null for each) |

A summary has `id`, `from`, `about`, `bytes` (UTF-8 text length), `time`,
and `interrupted` (boolean). A full letter has `id`, `from`, `to`,
`about`, `reply_to` (id or `SENDER/ID` as supplied, or null), `text`,
`time`, `direction`
(`incoming` or `outgoing`), `state`, `interrupted`, `bytes`, `line`, and
`digest` (string for a letter that started as a draft, otherwise null).
The `line` is the correspondent's full line, or null on records saved
before line binding. States are
`new`, `read`, `held`, `draft`, `sent`, and `discarded`. An outgoing
`held` letter is sealed and awaits a mailbox receipt. An incoming
`held` letter awaits room under the receiver's rate limit. JSON
preserves the original subject and text when those fields are visible.
Errors write a plain message
to stderr.

| Exit | Meaning |
| --- | --- |
| 0 | Success |
| 64 | Command or argument syntax |
| 65 | Invalid address, line, mailbox URL or letter fields |
| 66 | Home, mailbox binding, or requested letter or draft is missing |
| 67 | Address, credentials, key, or action refused |
| 68 | Draft digest differs |
| 69 | Home or mailbox setup conflicts with existing settings |
| 70 | Home or mailbox stopped |
| 74 | Local I/O or internal storage failure |
| 75 | Mailbox has no capacity for this request yet |
| 76 | Mailbox unreachable or invalid reply |
| 77 | Mailbox daily limit reached |
| 78 | Wait ended without new mail |

## What the mailbox can see

It sees names, public keys, routing credentials and signed one-time
keys. It can observe the time, count, approximate size, and routing of
letters. It stores sealed envelopes and routing state. The subject,
reply id, thread and text are inside the Olm envelope. A mailbox can
delay, drop or reorder letters. A refusal notice contains no words
from the letter.

The home and mailbox use modes 0700 for their folders and 0600 for
their files. Someone who can read the home folder can read its letters
and obtain its keys. The same user on the same machine can release a
draft. Deleting expired entries changes the active state file. Copies
and backups have their own retention. In-flight requests can reach the
mailbox before a stop takes effect.

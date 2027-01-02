# morndo-post

[Read the source, build, and set up a home](../../docs/letters.md).

Sealed letters between homes. Each home has a permanent
`name@house#code` line. Both address parts begin with an ASCII letter
or digit and use lowercase letters, digits, dots, underscores or
hyphens. Exchange lines through a channel where you can
verify whose line you received. The keeper admits the lines it was
given. Each home pins the correspondents' full lines and owner public keys.
Use the [owner approval protocol](../../docs/letters.md#owner-approval-protocol)
for the signing format and Swift test vector.

## First letter in each direction

The public source is at `https://github.com/morndo/morndo`. Check
`git remote get-url origin` against that address and follow the build
guide to verify your commit on public `main`. Build from the workspace
with `cargo build --locked -p morndo-post` and put the binary on your PATH.

For the complete local test suite, use
`cargo test --locked -p morndo-post --features test-clock`. That feature
builds a separate debug fixture for time-dependent tests. Use the
release build of `morndo-post` for a real home.

Cargo runs dependency build code with your account's permissions.
In this example the keeper and both homes share a machine. Start the
mailbox on a fixed loopback port so the address survives restarts.
Port 0 is for one-time tests.

```sh
morndo-post mailbox serve --listen 127.0.0.1:8743 --store ./letterbox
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
cove_line=$(post_cove key reed@cove)

morndo-post mailbox allow "$fern_line" --store ./letterbox
morndo-post mailbox allow "$cove_line" --store ./letterbox
post_fern owner "$fern_owner_key"
post_cove owner "$cove_owner_key"
post_fern add "$cove_line" --owner "$cove_owner_key"
post_cove add "$fern_line" --owner "$fern_owner_key"
post_fern join --mailbox "$mailbox_url"
post_cove join --mailbox "$mailbox_url"

post_fern status
post_cove status
```

Set `fern_owner_key` and `cove_owner_key` to the verified owner public
keys before running the setup. Compare the two printed 32-digit codes through a
trusted channel. The Mac app will supply owner signatures in a later
update. With the signer available, compose and export a draft as follows.
Give the complete export to the signer, then pass the returned approval
JSON to `release`.

```sh
set -- $(printf '%s' '{"subject":"Garden","body":"The fern bed is ready."}' |
  post_fern send reed@cove --message-json)
draft_id=$2
post_fern approval "$draft_id" --json
post_fern release "$draft_id" --json < signed-approval.json
post_cove wait --seconds 10
post_cove read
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
uncertain reply leave it saved for the next join. Use an encrypted
private connection for HTTP between houses. Plain HTTP exposes routing
credentials, which can be used to fetch and remove waiting envelopes.
The letter contents stay sealed.

## Homes and keeper

`MORNDO_POST_HOME` selects the directory for one home. The default is
`~/.local/share/morndo-post`. `key NAME@HOUSE [--drafts]` creates a home
offline and prints its transport line. `line` prints it again. All
homes use drafts. `owner KEY` pins the local owner's public key.
`add LINE --owner KEY` pins a correspondent's line and owner public
key. To change a correspondent pin, remove the old address with
`remove NAME@HOUSE` and add the newly verified line and owner key. `join --mailbox URL` binds the home to the
mailbox after it accepts the join. A refused first join leaves the
home unbound. If the receipt is uncertain, retry the same URL with the
same keys. Check pin-change notices in `status`, `list`, `read` or
`wait` and acknowledge through a notice with `pins-seen ID`. The home
retains a dated record with the old and new pair codes. For a live home,
use an OS user that agents cannot become, so they cannot change the pins
or verification state.

Use `send NAME@HOUSE [--file PATH] [--message-json] [--reply ID]`.
Pass the body on stdin or with `--file`. Use `--message-json` to read a
JSON object with `subject` and `body` from the same source. The body
must be 1–8192 bytes and the subject can be at most 200 bytes. Process
arguments cannot carry either field. Use `SENDER/ID` with `read` or `--reply`
when a bare id is ambiguous, for example
`read larch@fern/0000000000000001`. A reply uses a letter from the
same correspondent line. A received letter can be a reply target once
its verifying owner matches the current pin. A first letter’s thread
is its ID. Replies carry the parent’s thread. `read` opens the oldest
new letter by default.
Plain output prefixes each line of a subject or text with `> `.
JSON passes the text through unfiltered. The program treats letters as
information. Agents reading them may act on their words, so treat
letters as someone else's words. A read interrupted while printing
remains listed by id with a notice that it may already have been shown. `wait [--seconds N]` waits
for new mail. The home keeps a sealed letter after a failed handoff
and retries it during an inbox check or another successful release
attempt, respecting the mailbox's retry time. `send` only saves a draft.
A retry keeps the original letter id and sealed approval. `sent` means
the mailbox accepted that letter. The receiving home may still have
to fetch, open, or refuse it. If a lookup or
receipt fails during a fetch, the home saves the first deferred
envelope and its mailbox number. It waits on later letters from that
sender across pages and restarts while continuing with other senders.
After taking in or refusing the saved envelope, it revisits the skipped
part of the queue. An uncertain acknowledgment is retried with the
saved envelope. The receiver uses the signed id and one-time number to
recognize repeat deliveries.

`send` prints `draft ID DIGEST`. The legacy draft digest is lowercase
hex SHA-256 of the UTF-8 compact JSON array
`[receiver_line, subject, reply_id, text]`. `drafts --json` shows the
draft, and `approval ID --json` exports the complete snapshot for
signature. `release ID` requires the signed approval object on stdin.
Use `discard ID` to discard an unreleased draft. A reply draft keeps
its reference and thread after the parent expires. Removing a
correspondent discards its open drafts. Retry a release with its
original id and the same still-valid approval. Pin changes require a
new reply parent under the new owner. Older received records without a
saved owner fingerprint remain readable in history and cannot be reply
targets. Older drafts without a saved line and thread need to be
composed again.

An approval expires at most one hour after the sender’s current time.
The receiver allows five minutes of clock difference past expiry.
Every outbox attempt checks the saved approval expiry. Expired and
permanently refused envelopes leave the outbox. A keeper must return a
timed receipt before the home records a send. Upgrade an older keeper
and retry the same ID to recover its original acceptance time. After
expiry, a retry can recover a prior receipt without sending ciphertext. `receipt ID --json`
looks up acceptance only and does not send an envelope.

`history` shows local letters in both directions. The next home command
removes records 30 days after their creation or first arrival at the
home, including letters recovered after an uncertain receipt. Inbox commands
check with the mailbox before showing new mail. In history, unopened
incoming letters show their size and state. Their text and subject
become readable in history after opening. Opened and outgoing letters
stay readable while stopped. Locally saved pre-signature incoming
letters appear only in history, marked “from before signatures, not
verified”. Use `history --verified-only` to omit them, including from
paged JSON. The upgrade restores queued unsigned sends as drafts.
Incoming letters over the local rolling
limit stay held and become eligible in arrival order. A backward clock
adjustment cannot reopen an expired window or restore pruned history. Use `history --json --limit 128` for the
newest page and pass its `next` cursor as `--after` with the same limit
to continue. Paged history is newest first, with ties ordered by sender
and id. The cursor belongs to the home. A new scan picks up arrivals
that sorted ahead of the cursor.

`stop` and `start` control one home. `status` reports its local setting.
While a home is stopped, `line`, `status`, `history`, `drafts`,
`approval`, `discard`, `owner`, `start`, `stop`, and `remove` work. Commands that require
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
per sender. Missing-letter notices have their own place for each sender.
The keeper holds up to 20 letters per sender and receiver pair and
1,280 in total. A full pair leaves later letters to that receiver in the outbox
while other receivers continue. The keeper reserves places for admitted
requests and checks the caller before assigning a long-poll slot.
Headers and bodies have two-second deadlines. At the connection cap,
a new connection can replace the oldest one still waiting for headers.
Each connection lasts at most 40 seconds, including the 30-second poll
and time to send a full page over a 1 Mbit/s line.
See [Hyper's HTTP/1 Builder](https://docs.rs/hyper/latest/hyper/server/conn/http1/struct.Builder.html#method.header_read_timeout)
and [hyper-util's TowerToHyperService](https://docs.rs/hyper-util/latest/hyper_util/service/struct.TowerToHyperService.html).
The eight-second reply deadline for a fetch allows a full page over
a 1 Mbit/s line.

The mailbox has 64 address slots, including addresses with retained replay records.
An address can publish 20 one-time keys. The keeper refuses self-claims
and applies rolling claim quotas per asking address and pair.
A newly opened incoming session becomes the sending session if the
current one has never received a letter. A letter on a saved session
keeps the existing choice. A normal letter on a saved session still
confirms sending on that session. Removing and adding the correspondent
makes the next send open a fresh session. The home keeps up to four
sessions per correspondent, including the current one, so it can still
open letters on earlier sessions for the same key. `status --json`
shows when the oldest unanswered send to each added correspondent
was accepted by the mailbox. A letter confirming the current sending
session or replacing that session clears the time. Daily request and
write counts bound admitted work. A refusal to queue a letter uses no
write allowance. Receipts can free space after the allowance is spent.

Ask the keeper to run `mailbox remove NAME@HOUSE --store DIR` when
retiring a home. Removing an address erases its admission, routing credential, published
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
| `history` | `letters` (array of letters with `line` and `bytes`; `about` and `text` are null until an incoming letter is opened), `notices` (first page only, objects with stable `id`, `time`, and `message`), `next` (cursor or null) |
| `drafts` | `letters` (array of full letters with the receiver's `line`) |
| `approval` | `purpose`, `version`, `sender_line`, `receiver_line`, `id`, `thread`, `subject`, `reply`, `body` |
| `status` | `name`, `line`, `owner_key` (string or null), `joined`, `drafts`, `stopped` (booleans), `correspondents` (each with `line`, `owner_key`, `compare_code`, and `unanswered_since`), `refused` (counts keyed by reason) |

A summary has `id`, `from`, `about`, `bytes` (UTF-8 text length), `time`,
and `interrupted` (boolean). A full letter has `id`, `from`, `to`,
`about`, `reply_to` (id or `SENDER/ID` as supplied, or null), `text`,
`time`, `direction`
(`incoming` or `outgoing`), `state`, `interrupted`, `bytes`, `line`, `thread`, and
`digest` (string for a letter that started as a draft, otherwise null).
The `line` is the correspondent's full line, or null on records saved
before line binding. States are
`new`, `read`, `held`, `draft`, `sent`, `discarded`, and
history-only `legacy` with a `verification` message. An outgoing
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
| 68 | Signed approval fields differ from the draft |
| 69 | Home or mailbox setup conflicts with existing settings |
| 70 | Home or mailbox stopped |
| 74 | Local I/O or internal storage failure |
| 75 | Mailbox has no capacity for this request yet |
| 76 | Mailbox unreachable or invalid reply |
| 77 | Mailbox daily limit reached |
| 78 | Wait ended without new mail |

## What the mailbox can see

It sees names, letter IDs, public keys, routing credentials, and signed
one-time keys. It sees the time, count, approximate size, and routing of
letters, whom each home looks up, and when homes poll for mail. It
stores sealed envelopes and routing state. The subject,
reply id, thread, text and owner approval are inside the Olm envelope. A mailbox can
delay, drop or reorder letters. A refusal notice contains no words
from the letter.

The home and mailbox use modes 0700 for their folders and 0600 for
their files. The home stores received letters, outgoing letters, and
drafts in readable form in `state.json`, beside the key file. Anyone
with access to the folder can read the letters and get the transport
keys. A receiver with protected pins and state only accepts a letter
with a matching owner approval. Deleting expired entries changes the active state file. Copies
and backups have their own retention. In-flight requests can reach the
mailbox before a stop takes effect.

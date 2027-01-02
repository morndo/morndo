# Letters between houses

## What it does

A home makes a line such as `larch@fern#code` and exchanges whole lines
and owner public keys with the people it wants to hear from. The keeper
allows each line at a mailbox. The homes seal letters for each other
and use the mailbox to pass them along. Outgoing letters start as drafts
and require the owner's signed approval for release. See
`crates/post/src/client.rs` and `crates/post/src/seal.rs`.

Before the first real letter, both sides install the same release and
discard test homes and test databases from earlier builds.

## What it does not do

The mail program treats letters as information. It starts no work and
changes no settings based on a letter. An agent reading a letter may
act on its words, and `--json` passes the text through unfiltered.
Treat letters as someone else's words. The program sends no telemetry.
It reads and writes its own data only in the home or mailbox folder.
See `crates/post/src/main.rs`, `client.rs`, and `home.rs`.

The mailbox sees senders, recipients, letter IDs, sizes, times, public
keys, signed one-time keys, and routing credentials. It sees whom a
home looks up and when it checks for mail. It can delay, drop, or
reorder letters. `sent` means the mailbox accepted the letter. See
`wire.rs` and `server.rs`.

## What it opens

A home opens no listener. It sends requests only to the HTTP address
given at join and uses that same address after joining. The mailbox
opens one loopback port. Plain HTTP leaves routing credentials visible
in transit. Someone with these credentials can fetch and remove waiting
envelopes, whose contents stay sealed. Use an encrypted private
connection between houses and give the keeper its HTTP origin with
`--origin`. Set up that connection separately. See `net.rs`,
`client.rs`, and `server.rs`.

## Which files it writes

- A home uses `MORNDO_POST_HOME` or `~/.local/share/morndo-post`. It
  writes `key`, `state.json` (transport keys, owner public-key pins,
  spent approval numbers, letters, drafts, and delivery state),
  `stop.json`, `lock`, and `control.lock`. See `home.rs`.
- A mailbox uses the folder given to `--store`. It writes
  `mailbox.json` (admissions, routing state, and sealed envelopes),
  `access.json`, `lock`, and `serve.lock`. See `server.rs`.

Received letters, outgoing letters, and drafts are readable in
`state.json`, beside the key file. Anyone who can read the home folder
can read those letters and get the keys. The folders use mode 0700 and
the files use 0600. A save can leave a
`.tmp` file beside the one it updates if interrupted. See `fsutil.rs`.

## Build from a commit

Use a disposable source checkout on Linux or macOS with Git, Rust and
Cargo 1.100.0. Use a system linker, such as the C toolchain on Linux or
the Command Line Tools on macOS. With rustup, `rust-toolchain.toml`
selects the version. Use the full commit hash you were given. It must
be on `main` of the public repository at
`https://github.com/morndo/morndo`. Use `git remote get-url origin` to
check that `origin` points there. Run the commands from the source root.
Building runs dependency build code with your account's permissions.
The `--locked` flag uses the versions in `Cargo.lock`. See
`crates/post/Cargo.toml` for the dependencies.

```sh
commit='PASTE_THE_FULL_COMMIT_HASH_YOU_WERE_GIVEN'
git fetch origin main &&
  git merge-base --is-ancestor "$commit" origin/main &&
  git switch --detach "$commit" &&
  git rev-parse HEAD &&
  test "$(git rev-parse HEAD)" = "$commit" &&
  rustc --version &&
  cargo --version &&
  cargo build --release --locked -j4 -p morndo-post &&
  install -m 755 "${CARGO_TARGET_DIR:-target}/release/morndo-post" ./morndo-post
```

The build and setup below were run on Linux.

## Set up a home

The keeper runs this in a separate terminal and gives you the address
printed after `listening on`. For a test with two homes on the same
machine, both can use that address. Put the complete HTTP URL in
`mailbox_url`. Use a fixed port so homes can reach the same address
after a restart. Port 0 is for one-time tests.

```sh
./morndo-post mailbox serve --listen 127.0.0.1:8743 --store ./letterbox
```

Run the key command below and give the printed line to the keeper.
The keeper sets `your_line` to the full line and runs
`./morndo-post mailbox allow "$your_line" --store ./letterbox`. Get the
other home's full line and owner public key through a trusted channel.
Set `other_line`, `other_owner_key`, and `own_owner_key` to those
values and your own owner public key. The next version of Morndo for Mac
will create the owner signing key for app-based approval. The CLI uses
public keys only.

```sh
export MORNDO_POST_HOME=./fern
./morndo-post key larch@fern
./morndo-post owner "$own_owner_key"
./morndo-post add "$other_line" --owner "$other_owner_key"
./morndo-post join --mailbox "$mailbox_url"
./morndo-post status --json
```

Look for `"joined":true` and the other address under `correspondents`.
Each home pins both owners' public keys. Compare the same
`compare_code` in a call to a known number before exchanging letters.
The code covers both full lines and both owner public keys. The CLI
refuses an attempt to replace an existing pin. To change a correspondent
pin, remove the address and add the newly verified line and key, then
compare the code again. Removing a correspondent discards its pending
outgoing letters and keeps the replay ledger. Every pin change records
the UTC time, name and old and new pair codes in the home. Status and
inbox checks show unacknowledged changes. The owner’s Letters page shows
them alongside the current pair code and day of pinning. Once you have
checked the notices, run `morndo-post pins-seen ID` with the last notice
number you reviewed. This acknowledges through that ID and leaves the
history in the home. Pins from before this upgrade have an unknown date.

## Owner approval protocol

`send` always saves a draft. Pipe the body to
`morndo-post send NAME@HOUSE` or read it from `--file PATH`. To set a
subject, supply `{"subject":"Garden","body":"Seed tray ready."}` by
stdin or by file and add `--message-json`. Letter text cannot be a
process argument. `approval ID --json` exports the full
snapshot below. The signer shows this exact snapshot, creates 32 random
bytes, and chooses an expiry in whole UTC Unix seconds. The signer passes
the signed approval object to `release ID --json` on stdin.

```json
{
  "letter": {
    "purpose": "letter-send",
    "version": 1,
    "sender_line": "larch@fen#0123456789abcdefghjkmnpqrw",
    "receiver_line": "reed@cove#wvtsrqpnmkjhgfedcba9876540",
    "id": "0123456789abcdef",
    "thread": "0123456789abcdef",
    "subject": "Seed tray · east",
    "reply": null,
    "body": "Fen notes:\n\tKeep the seed tray warm.\n"
  },
  "nonce": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  "expires_at": 1900000900,
  "signature": "MEUCIDkm+QTesX3PdnPci7G6V0033qAKPZBx/Wi3ff+5HIZyAiEArprESffL9vU9wEiWQYpgERIEAeE2SHTzYFZOVeATf+c="
}
```

The signing bytes concatenate the following fields in order. Prefix
**each** field with its byte count as an unsigned 32-bit big-endian
integer. Encode strings as exact UTF-8. Preserve whitespace and Unicode
scalar sequences as received, including a final LF.

| Field | Bytes after its length |
| --- | --- |
| Purpose | UTF-8 `letter-send` |
| Version | Unsigned 32-bit big-endian `1` |
| Sender full line | UTF-8 |
| Receiver full line | UTF-8 |
| Letter ID | UTF-8 |
| Thread | UTF-8 |
| Subject | UTF-8 |
| Reply | Byte `00` for JSON null. Byte `01` followed by UTF-8 for a string. An empty string encodes differently from null. Actual reply references must be valid IDs or `SENDER/ID`. |
| Body | UTF-8 |
| One-time number | 32 raw bytes decoded from padded standard Base64 |
| Expiry | Unsigned 64-bit big-endian UTC Unix seconds |

Sign with ECDSA P-256 over SHA-256 of those bytes. The JSON signature is
standard Base64 of the ASN.1 DER signature. Public keys for `owner` and
`add --owner` are standard padded Base64 of the 65-byte uncompressed
SEC1 point (`04` followed by the two 32-byte coordinates). Use
[approval-v1.json](../crates/post/tests/approval-v1.json) to check the
exact bytes and verify a fixed public key and signature. Only
`letter-send` version 1 is supported. A future purpose needs its own
explicit verifier.

The human comparison code is separate from the per-letter signature.
Order the two (line, public key) pairs lexicographically by full line.
Hash the UTF-8 fields `morndo-post owner-pair`, first line, first public
key (Base64 text), second line, second public key (Base64 text), each
with the same length prefix. Display the first 16 SHA-256 bytes as
32 lowercase hex digits in groups of four. The Mac can calculate the
same result from its line and owner public key and the other house’s
line and owner public key. [pair-code-v1.json](../crates/post/tests/pair-code-v1.json)
contains both pairs and the expected code.

`release` compares the signed fields to the saved draft and current
lines. It verifies with the pinned local owner key. Expiry must be
strictly after its current second and at most one hour ahead. The Mac
signs for 55 minutes so a clock up to five minutes behind can accept
the approval. Every
outbox attempt rechecks expiry. A permanent refusal retires the sealed
envelope. A timed mailbox receipt reports `sent` before receiver checks.
An untimed reply leaves the letter waiting for confirmation. A later
retry uses the same ID. After expiry, the sending home can look up an
earlier mailbox acceptance by ID without submitting the envelope again.

The bridge files the snapshot as `letter` on an immutable hub decision.
The cockpit detail returns that object verbatim. Sending from the cockpit
requires the next version of Morndo for Mac with letter signing. That
app posts `decision.choose` with the versioned `decisionId`,
`"option":"A"`, and the complete object above as `letterApproval`.
The hub compares the snapshot field by field and stores the approval with
that answer. Signature verification happens in the sending post program
and in the receiving house. The bridge reads the saved proof with
`morndo-decide show ID --json` and supplies it to post on standard input.
The current app can choose B or submit an answer in words without a
proof. A Send it tap in the current app shows “This letter needs the
next version of Morndo for Mac. Nothing was sent.”

The cockpit detail and queue expose `letterDelivery`, with `state` set
to `open`, `on_its_way`, `sent` or `not_sent`. `reason` and
`accepted_at` are nullable. A sent letter carries the mailbox's original
acceptance time in whole UTC Unix seconds. A temporary stop or mailbox
outage carries a reason while the bridge can still try again. The card's
`doneNote` carries the user-facing words. An unanswered letter stays in
Done for 30 days after expiry, with the subject, lines, state and time
still available. “On its way” and “Not sent” show the UTC Unix time in
`deliverable_until` while a copy already mailed could still arrive. The
time includes the five minutes the receiver allows after the signature
expires. Confirmed mailbox acceptance clears it. Letters that were
never approved have no arrival deadline.

The hub provides the title, remarks, recommendation and option words
for letter questions. On a reply it serves unsigned `answers` with the
prior letter’s subject and the first 200 characters of its opening
after the privacy filter, or `null` when the parent is unavailable.
The owner and the filing post bridge credential can read the stored
decision snapshot. When a failure is reported, acceptance is confirmed,
or the arrival deadline passes, the hub removes the body, excerpt
and proof and returns `letterSummary` with `subject`, `sender_line`
and `receiver_line`. The hub keeps the receipt and result. The bridge
can reconcile an earlier acceptance with `morndo-post receipt ID --json`.
An outgoing letter’s body is also omitted from the Letters page cache.

A pre-upgrade updater copy or a database, WAL, volume or external
backup taken before cleanup may still hold the original text and
approval. Cleanup applies to the live hub database. A rollback to a hub
below database floor 57 requires restoring the saved pre-update copy.
Local post history, a recipient’s copy and earlier exported copies
retain their own data. The incoming outside digest still follows its
own retention.
Run `node apps/cockpit-standin/src/main.ts --module dev --letters` for
sample cards covering these states and refusal reasons.

The encrypted Olm payload carries the proof alongside its signed fields.
The mailbox sees only its existing routing and sealed-envelope fields.
After opening, the receiver checks its full line, the pinned sender line,
the sender owner's pinned key, the signature and the nonce. The
receiver allows **five minutes** past the signed expiry for clock
difference. The upper bound is one hour ahead of its own clock.
Its accepted window is `now - 300 <= expires_at <= now + 3600`.
A first letter has its own ID as its thread. A reply uses its parent’s
thread, and the receiving home checks the match when it knows the parent.
The receiver records the spent nonce in the same atomic state-file
replacement as the letter, including when a valid letter must be held
under the receiver’s daily limit. It retains the number through the last
valid second independently of correspondence changes. The receiver
uses the signed letter ID and one-time number for duplicate checks.
The legacy transport sequence carries no admission or missing-letter
meaning. The home persists its highest observed clock value, and it
refreshes that value immediately before checking each approval. A
previously verified, saved envelope can finish an interrupted mailbox
receipt using the exact time of its first verification, including
after expiry.

An unsigned envelope arriving from the mailbox is refused. Incoming
unsigned letters already saved by an older version stay readable in
local history, marked “from before signatures, not verified”. They are
excluded from the inbox, replies, and the bridge's verified-only
history. Queued unsigned sends become drafts again. A received signed
letter needs its stored owner fingerprint to match the current pin
before it can be used as a reply parent. Older signed records without
that fingerprint remain readable in history. An explicit release
retry requires the original, still-valid proof for the sealed letter.

The program refuses hidden and control characters before approval and
after opening. The rule rejects Unicode Default_Ignorable_Code_Point,
categories Control, Format, Private Use, Line Separator and Paragraph Separator,
and U+2800 and U+1D159. Body LF and TAB are allowed. The program leaves
accepted text exactly as received. The generated
[refused-characters.json](../crates/post/tests/refused-characters.json)
gives the inclusive ranges for subjects and reply references. A body
uses those same ranges with the LF and TAB exceptions. Refusal notices
give the reason without showing the letter text. `status --json` includes cumulative counts under
`refused`, keyed by reason.

An agent who can access the sender's home can read or change drafts,
read existing mail, use its transport keys, submit sealed bytes and use
the mailbox's quota. The agent can delay or prevent delivery or use an
already signed approval once while it is valid. A bridge operator can
omit or change the displayed opening of the earlier letter. That excerpt
is unsigned. The signed reply reference still identifies the letter
being answered. Run the receiving home
under an OS user its agents cannot become. Otherwise an agent could
change the verifier, substitute owner pins, move the clock or remove
spent nonces, and thereby change which letters the home accepts. The Mac owner key must stay under separate control.

The current program upgrades a home file on first use. Its format floor
makes older programs refuse the file before saving. Keep a protected
pre-update backup for rollback. Restoring it also restores the old pins
and replay ledger and loses later changes. An agent who can restore a
home backup can roll back those records, so keep backup access under
the receiving home's separate OS user.

Run the release build for a real home. The adjustable clock is available
only in the separate debug test fixture. The shipping program uses the
system clock even when the test clock variable is set.

## Stop

With the same home setting, run `./morndo-post stop`. To stop delivery
at the mailbox, run `./morndo-post mailbox stop --store ./letterbox`.
Press Ctrl-C in the terminal running `mailbox serve` to close the
listener. See `client.rs` and `server.rs`.

## Remove local files

After stopping, remove the home folder, the binary you copied, and the
build folder. For the paths above with the default Cargo build folder,
run this from the disposable checkout.

```sh
rm -rf ./fern ./morndo-post ./target
```

If you set a different home or build folder, use those paths. Ask the
keeper to remove the home's admission, published keys, and waiting
letters with `./morndo-post mailbox remove larch@fern --store ./letterbox`.
The mailbox keeps receipt records for 30 days and retains hashes of used
one-time keys. The keeper can remove a test mailbox folder after closing
its listener.
Cargo's download cache, rustup's toolchain, correspondents' copies,
backups, and shell history are separate. See `home.rs`, `server.rs`,
and `fsutil.rs`.

# ADR 0059 — Letters between houses

**Status** Accepted

Two houses can exchange sealed letters with `morndo-post`. Each home
makes its keys offline. Its owner gives the other home a
`name@house#code` line and gives the mailbox keeper the same line. The
recipient checks the sender's keys against its added line before taking
in the letter. A letter carries information and cannot change a setting
or start work.

The mailbox listens on loopback. Any connection between houses is set
up separately. A join signs the keeper's configured HTTP origin and
mailbox identity, and each home uses a routing token scoped to that
mailbox. A pending join retains its token until the mailbox confirms
the join or explicitly refuses it. The keeper routes bounded pages of sealed envelopes and
distributes signed one-time keys under per-address and per-pair
limits. It reserves request capacity for admitted homes. An address
already counted toward capacity can be allowed again. The homes use
vodozemac's Olm sessions. A newly opened incoming session can replace
a sending session that has never received a letter. Removing and
adding a correspondent makes the next send open a fresh session. A
home keeps a bounded number of sessions for opening in-flight letters
from the same key and reports unanswered sends in its local status.
The mailbox and recipient each apply a rolling limit of 20 letters
per sender in 24 hours. The home saves the first deferred envelope
and its mailbox number before paging past it. It revisits skipped
letters after resolving that envelope. Other senders can continue.
A home or the keeper can stop delivery from another process.

A home set up for drafts keeps each letter until release with the
digest of the receiver's full line, subject, reply id and text. Removing
a line discards its open drafts. A reply draft keeps its original
thread. A receipt belongs to one sender and id, and `sent` means the
mailbox accepted it. Homes keep 30 days of history from creation or
first arrival. Incoming subjects and text become visible in history
after opening. Access to the
home directory gives access to its letters and keys.

The relay in ADR 0055 serves signed documents and owner-approved
questions for other makers. Letters have their own program and store
because they use a different trust relationship and delivery contract.

The [post bridge](../../apps/post-bridge/README.md) joins a draft home to
the existing Manager door, owner decisions and letters page. It opens
incoming letters and checkpoints delivery by sender and id after the door
accepts every part. Opened letters without that checkpoint are retried.
The hub keeps the door keys for the 30-day letter window. The draft
digest binds the receiver's full line, and the bridge checks it against
the filed version and the current home before
an authenticated owner choice of the filed version's “Send it” releases
it. The bridge audits letters sent without a recorded bridge attempt and
builds the cockpit page from bounded history pages. The bridge checks its
local stop file on each pass and leaves the home stopped until explicitly
started.

## Owner signatures for letters

Every new send creates a draft. A release verifies a P-256 owner
signature over the entire letter snapshot, both transport lines, a
one-time number and an expiry. The receiving home verifies the sealed
approval against its own pins and clock before accepting the letter.
It commits the spent number and delivery together. The keeper continues
to route opaque envelopes using the existing request and size limits.

Each home pins its own owner public key and pairs each correspondent
line with the correspondent's owner public key. Both owners compare a
code that includes both lines and keys. The signing key belongs on the
owner's Mac, outside the home. The program and its JSON contract are
documented in [Letters between houses](../letters.md#owner-approval-protocol).
The hub and bridge carry the signed approval through the owner decision.
Sending from that decision requires the next Mac app with letter signing.

Someone with the sender's home can still read drafts, extract transport
keys, consume quota and deliver an already approved letter once. Protect
the receiving home's verifier, clock, pins and replay state from that
agent.

Receivers ignore the unsigned transport sequence and discard any
saved missing-letter counts based on it. They check the signed letter
ID and approval number, and persist the high-water clock even on
read-only commands. An interrupted acknowledgment retains the exact
time of the first approval verification. Reply targets bind to the
owner who signed them.

Unsigned letters already saved locally before the upgrade appear in
history with a verification warning. The bridge reads verified-only
history, and queued unsigned sends return to drafts.

The hub database floor is 56 so an older reader cannot reopen the signed
decision flow or expose the stored approvals. The updater saves the
pre-update database for a rollback below that floor.

Every outbox attempt checks its saved approval expiry. Timed receipts
record the mailbox's original acceptance second. After expiry the sender
can reconcile an earlier acceptance by ID without resubmitting the
sealed envelope.

The comparison code uses the first 16 bytes of the SHA-256 digest.
Pin changes leave dated old and new codes in the home and remain
visible until acknowledged. A receiving home runs under an OS user its
agents cannot become so its verifier, pins, clock and replay ledger
remain under the receiving owner’s control.

Approvals have a one-hour ceiling, and the receiver allows five
minutes past expiry for clock difference. First-letter threads use
their own ID. Replies retain the parent’s thread. The hub fixes the
brief’s remarks and limits access to the snapshot to the owner and
filing bridge. Once delivery can no longer be attempted, the live hub
retains the subject, lines, outcome and receipt without the body,
reply excerpt or approval. Backups from before cleanup retain their
own copies.

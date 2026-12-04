# ADR-0048: Cockpit commands on the hub

- **Status:** Accepted, 2026-12-01, on the owner's direction that the real hub carries out what the cockpit asks and that a
  command is never lost, doubled or done by someone who may not do it.
- **Builds on:** ADR-0044 (the cockpit; the hub decides what each person sees), ADR-0046 (session lanes and the relay),
  ADR-0047 (sealed text and the keyring), ADR-0019 (updates hold the hub's writes), ADR-0008 (numbered migrations).
- **Amends:** ADR-0019's list of held writes (cockpit writes are on it now), and the scope of AC7 in `docs/domain.md`: the
  passkey window covers commands that act on work, people or outside systems, not a reader's own view state.

## Context

Until now the hub carried out three cockpit commands, `lane.file`, `lane.act` and `lane.undoFile`, in a function that knew no
caller, kept what it had done in memory, answered no receipt and published no frame. Every other command was refused by a
list of names. A restart forgot every key, so a command sent again after one ran twice. The feed had one sequence and no
reader, so every socket heard every frame, and the update hold left cockpit writes out on purpose, which would cut a
command in half and answer an update with `internal`.

## Decision

1. **The caller reaches every command.** A command is run for `{session, endpoint, person}`. The hub has one person, the
   owner, until members come, and it never acts as someone else: `?as=` stays refused.
2. **One pipeline** (`application/cockpit-commands.ts`), in this order, so no command built later can skip a step: read the
   body (1 MB, as before); validate it against the contract's `Command` (a field the contract does not have is 400 with its
   JSON Pointer in `errors`); the update hold; the passkey window; a command the hub does not carry out yet; rights; the
   answer kept for this person's key; the effect; the frames it published; the answer. Rights come before the lookup, so
   no one learns anything about a key that is not theirs (decision 10). A command not built yet is 400 "The hub does not
   carry out `<type>` yet." and changes nothing. An Idempotency-Key longer than the contract's 200 characters is 400, before
   anything is stored. The comment commands keep their own stored table and stay the
   owner's, and go through the same validation, hold and passkey steps.
3. **Stored idempotency, per person and key.** Table `cockpit_commands`, keyed by person and key, holds a keyed digest of
   the body, a state (`done`, or `placed` for a `lane.file` whose create is in doubt, with its node), the answer (sealed, as
   ADR-0047 seals text), its status, and a day's expiry that an hourly sweep and every command enforce. The same key and
   body answer what was answered then, to a caller who may still have it; the same key and another body is 409
   `idempotencyKeyReused`, before and after a restart; two requests with one key at once run the command once, and the
   second waits for the first's answer. A command with no key is run fresh, and a repeat is a new command. The digest is an
   HMAC under the key ADR-0047 derives from the keyring, never a plain hash, so a copy of the database cannot confirm a
   guessed ask; the ask is nowhere in the database in the clear. The digest names the keyring key it was made under, and a
   repeat is compared under that key: with the key in the keyring (the same keyring, or a lost one mended by `morndo
   keyring add`) the same body gets the stored answer and another body is `idempotencyKeyReused`; without it the hub cannot
   say, and answers 409 "use a new key". One lookup serves every command, comment commands included: a key already used
   for another command or body is `idempotencyKeyReused` and nothing runs or is written, the same body replays the stored
   answer with its frames, and a key the keyring lacks is 409 "use a new key". No sealed text or arguments of a command are
   kept past 24 hours, with a margin of about an hour: they are cleared when a lookup finds them past the day or at the next
   hourly sweep, and the cleared value stays in freed database pages, still sealed. A `placed` row outlives its day until a retry settles it, but then keeps only its node (the fleet key
   comes from the person's key): a retry after the day asks that node what became of the fleet key (`op.status`), and the
   node's outcome is the answer; a node that says only that it started gets the answer "the first attempt may have made the lane, look in the lane list
   before you file it again" (naming the lane if the node does); a node that does not know it, is gone, or fails gets "the
   first attempt cannot be confirmed, send it again with a new key". Nothing is sent but `op.status`. A row still in doubt after 7 days is dropped, with one log line. Digests are
   compared in constant time. The owner's fleet keys stay `cockpit:<key>`, so a retry
   across the upgrade still dedupes; another person's are `cockpit:<person>/<key>` (hashed when long). A failed command
   stores nothing. A create in doubt keeps the node it went to and what it asked across a restart, and a retry asks that
   node with the same fleet key and never another (R7a).
4. **Receipts and events.** The answer's `events` are exactly the frames the command published that its caller may see, with
   the sequence numbers the feed gave them (a comment command's answer lists its `comment.changed`). `lane.file` answers a receipt: the ask as text, filed under the Manager, the
   lane's lead (Claude on a Claude Code lane, the owner on a terminal), `chain` false, the lane, no action id (nothing is
   undone by an id until agents' actions are records) and no message (until messaging). `lane.file` publishes `lane.filed`,
   `lane.act` stop and restart publish `lane.changed`. Close (`lane.act` with `act: "close"`) and
   `lane.undoFile` publish `lane.removed`. Close hides the lane from the roster and preserves its history and session files.
5. **The passkey window covers what acts on work, people or an outside system.** A reader's own view state (`prefs.set`,
   `pin.add`, `pin.remove`, `pin.move`, `recent.visit`, `topic.seen`, `since.edit`, `module.switch`) needs a valid session
   only: `recent.visit` fires on every page, and a passkey for a sidebar width would be absurd.
6. **A feed per reader.** Each logged frame carries its audience, the people it is for. A frame reaches a socket, live and in
   a replay, only when the socket's person is in the audience (and may still see it). A private event (`prefs.changed`,
   `pins.changed`, `module.changed`, `drafts.changed`, and what `topic.seen` touches) goes to the person who acted and nobody
   else. The log keeps 1,000 frames. A cursor older than the log, from another process or from the future is `feed.reset`;
   the epoch is still one per process. Frames are validated against `FeedEvent` in the hub's tests, not at run time: a bad
   frame must not stop the hub, and clients skip an event they do not know.
7. **The hold.** While the update hold names the hub, `POST /actions`, `/uploads`, `/auth/token`, `/auth/link` and its
   collect answer 503 with the ApiError code `unavailable` and `Retry-After: 1`, run nothing and store nothing. A command that
   began before the hold finishes and is counted in flight (`{kind: "cockpit", id: "<type> <key hash>"}`), so the updater's
   drain waits for it. Reads, revocations, a sign-out and a step-up stay open. A relay write (`session.send`, `answer`,
   `interrupt`, `input` and the other acting calls) answers JSON-RPC -32053 with `data.code: "unavailable"`; the relay's reads
   and subscriptions go on.
8. **Contract 1.7.0** (additive over 1.6.0) says it: `ErrorCode::Unavailable`, 503 on `/uploads`, `/auth/token` and the link
   routes as it is on `/actions`, the relay's -32052 (a fresh passkey, `data.code: "step_up_required"`) and -32053
   (`data.code: "unavailable"`), `CommandResult.invitation` (the link shown once to the person who invited), and the link
   sign-in routes. A reader that does not know the new code reads it as unknown.
9. **Clients send a held command again.** The Mac core sends a command answered 503 `unavailable` again with the same key
   after `Retry-After` (at most 5 s a wait, 60 s in all) and then returns the 503; the web's session commands and relay calls
   do the same for 503 and -32053. Any other answer is returned as it is. The key makes this safe: nothing ran the first time.
10. **Fail closed in between.** Until the rights module lands, another person's command is 403 before any lookup, and their
    feed carries only their own private events.

## Consequences

- A command is carried out once however often it is sent, across a restart and an update, and a caller who may not do it
  is refused before anything is looked up.
- The migration is additive (one table). The previous release ignores it and opens the database; a command run after a
  rollback by that release is kept in memory there, as it was.
- A hub that loses its keyring and starts with a new key cannot read the answers it kept, and says so (409, use a new key)
  rather than run the command again; once `morndo keyring add` brings the old key back and the hub restarts, the same key replays its answer again. They are a day old at most.
- The record's lines for a command (what a lane's filing wrote in the history) join the same step when lanes belong to
  topics; no line is written for a lane that has no topic.
- Not decided here: who may see which lane (rights, with members); decisions and their undo; messages and uploads.

## Alternatives

- **Idempotency in memory** (as before): a restart forgets the key, and the command runs twice.
- **Keep the pipeline per command:** each new command would have to remember the hold, the passkey and the key; one place
  cannot be forgotten.
- **A plain sha256 of the body as the key's fingerprint:** a copy of the database confirms a guessed ask.
- **Send every frame to every socket and let the client filter:** ADR-0044 says the hub decides what each person sees.
- **Refuse cockpit writes with `internal` while held** (the 503 the first comments run mapped): clients cannot tell an
  update from a fault, and cannot send it again.

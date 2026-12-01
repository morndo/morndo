# ADR-0047: The hub keeps the record, sealed

- **Status:** Accepted, 2026-12-01, on the owner's direction that the cockpit shows a history per topic and lane and that
  what people write in it is not readable from a copy of the database.
- **Builds on:** ADR-0044 (the cockpit; text is encrypted at rest), ADR-0004 (one principal; lanes run as the hub's
  user), ADR-0008 (numbered migrations), ADR-0019 (updates keep a backup of `morndo.db` and a floor).
- **Amends:** `docs/domain.md`: "Candidate: Record context" becomes the Record section (RC1 to RC9).

## Context

The cockpit shows, for every topic, a history of what happened (a lane filed, a task moved, access granted) and where
each reader last looked. The hub has no such record today. It also already keeps chat text in its database: the text of
page comments and of the Manager's pending deliveries. A copy of `morndo.db` (an updater backup, a copied data
directory, a disk image) therefore holds words people wrote, in the clear.

## Decision

1. **The record is a table of lines.** `record_entries` holds one line per change: id `h<seq>`, time, topic, lane, who
   did it (kind, id, name), a kind from a closed list, flags (decision, sent outside, undoable, undone), a count,
   samples, decision and check ids, and the text. It is append-only: only `undone` ever changes, and a database trigger
   refuses any other update and every delete. The text is neutral ("Moved Fix login to Web app."); the actor stands
   beside it, so no line is rewritten per reader.
2. **History is read newest first,** grouped by day in the workspace's time zone, with a cursor on the sequence number
   that stays stable while lines arrive, a limit of 1 to 100 and a lane filter. A day is a calendar date, never 24 hours
   before now (a day of 23 or 25 hours moves nothing), and reads as the cockpit writes it: "Today", "Yesterday", then
   "Friday, 13 November" (with the year when it is not this one), and `since` as "That is everything since the topic began
   on 2 November." Owners and full readers see a topic's history; readers with `view` access, and readers with access by
   stage until it is decided (C23), get 403.
3. **Seen marks** are one row per person and target (`topic:<id>`), written when a person looks, never pruned. The
   history's "seen" row and `newSince` follow the reader's own mark.
4. **Sealing.** Text is sealed in the hub with AES-256-GCM from `node:crypto`, a fresh random 96-bit nonce per value,
   and additional data that binds the table, the row id, the column and the key id, so a value moved to another place
   does not open. One text value: `s1.<keyId>.<nonce>.<ciphertext and tag>`, base64url. Sealed: the record's text and
   samples, comment text and a words comment's quote, and the text of Manager deliveries still to be sent. In the
   clear: ids, times, kinds, flags and the names of people, topics and lanes, which are needed to list, sort and decide
   rights. Every new value is sealed, whatever its text looks like: nothing decides "already sealed" from a text's form, so
   a comment that happens to read like a sealed value is stored sealed like any other. A value that cannot be opened (a key
   this hub does not have, or a value that was changed or moved) reads as the sealed-key notice and never makes a list or a
   page fail. Text is redacted on the way out like every cockpit body, never on the way in. Field-level sealing was chosen
   over a SQLite cipher: no new native dependency, older hubs still open the file, the updater's backup and floors do
   not change.
5. **The keyring** is `~/.config/morndo/record-keys.json` (`MORNDO_RECORD_KEYS` names another path): `{current, keys}`,
   mode 0600 in a folder of mode 0700, written atomically, made at first start. It is never inside the data directory,
   never in the database, a log line or an error message. A rotation adds a key; old keys stay to open old values. A
   keyring others can read is narrowed to 0600 at start, and its folder, when it exists already (the agents' token files
   live in `~/.config/morndo`), to 0700, each with one warning that names the path. Only the hub makes the keyring, at its
   first start (`morndo serve`), and makes it exclusively (written whole to a file of its own and linked into place, which
   fails if the path exists): two first starts end with one key, and the one who lost reads the winner's file. Every other
   entry point (the console commands, `morndo lanes start --task`) opens the existing keyring at the hub's path, from the
   same environment as its data folder, and is refused with that path named when it is not there, so it never seals under
   a key the hub lacks. Tests, the e2e hubs and the demo office set `MORNDO_RECORD_KEYS` to a file in their own temporary
   folder; a test run that would open the real path is refused.
6. **A missing key.** The ids of the keys the sealed values name are kept in one settings row. While one of them is not in
   the keyring, the hub starts with the keys it has (a new one, when the file was gone), and every start logs one line that
   names the keyring's path and raises one alert (`record_keyring_missing`, urgent, so it is pushed, and named in the web's
   words), until the key is back. Old values read "Sealed with a key this hub does not have" meanwhile; putting the old file
   back makes them readable again. Values sealed under the new key in between need that key: add its entry to the old file
   rather than replacing the new file with it.
7. **Hashes of words are keyed.** The reply dedupe that kept sha256 hashes of agents' replies, the fingerprint of a saved
   comment command, the digest a delivered message keeps and the digest in the audit line of a sent comment are
   HMAC-SHA256 values under a key derived from the keyring with HKDF (info "morndo-record-hmac"), so a stolen copy cannot
   confirm a guessed text. A hash an earlier build kept the plain way is kept as the HMAC of that hash (`l1:`), and a claim
   or a command hashed the old way finds it: every reply and every command the hub already took stays recognised, in
   whatever form it came in, with no plain hash left. Audit lines an earlier build already wrote keep the 16 characters they
   have.
8. **Earlier rows.** Comment rows and pending deliveries written by an earlier build in the clear are sealed, and their
   plaintext blanked, once, at the first start of this build, guarded by a marker of its own (a database this build made
   gets the marker at once). The database is rewritten with `secure_delete` on, then once more with `VACUUM` so text an
   earlier build had already freed is not left in the free pages, and the write-ahead log is truncated; each step has its
   own marker, so a start that stopped between them finishes the work. A second start changes nothing. **Backups taken
   before that first start still hold the text** (the updater's copy of `morndo.db`, a disk image) until they age out;
   nothing here reaches them. Tables a release already ships keep their names and columns (`pending_answers`, board text,
   decision briefs, memory notes); text this build seals in `manager_deliveries.body` and in comments is sealed text to the
   release before it, so a rollback to that release strands a delivery still pending and shows sealed comment text.
9. **Backup of the keyring.** One copy goes to the owner's password manager, saved once by one process when the keyring
   is first made in production. Normal operation never reads that copy. Nothing here builds it.
10. **Retention: nothing is dropped.** Export (a person's or a topic's record, owner only, with a fresh passkey) and
    per-person deletion (sealed text overwritten by a tombstone, with `secure_delete`) are rules of this ADR, built
    with messaging, when chat text arrives.

## Consequences

- A copy of `morndo.db`, its write-ahead log or an online backup holds no readable record or comment text.
- **The limit, said plainly:** a process running as the hub's user can read the keyring (lanes run as that user, see
  ADR-0004). Sealing protects copies of the database, not the running machine.
- The migration is additive (two tables). The previous release ignores them and opens the database; comment text sealed
  by this build is unreadable to a build that predates it, and no release is such a build. The append-only trigger is
  made by the hub at each start, because an additive migration may not create one.
- A search index over sealed text cannot live in SQLite in the clear. That is decided with search (C19), not here.
- Losing the keyring and its backup loses the text it sealed. The ids, times, kinds and names remain.
- Not decided here: search over sealed text; decisions (C7); access by stage and status links (C23).

## Alternatives

- **A SQLite cipher** (SQLCipher or similar): protects every column, but adds a native dependency, makes older hubs
  unable to open the file, and changes the updater's backup and floor rules.
- **The key in the data directory or the database:** a copy of the data would carry its own key.
- **Plain text with file permissions only:** does not protect copies.
- **Sealing everything:** names and ids are needed in the clear to list, sort and check rights, and already sit in the
  clear in the fleet's registry.

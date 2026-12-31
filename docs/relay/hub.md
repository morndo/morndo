# Relay at the hub

Use the default Berlin hours in [the protocol](protocol.md). The hub keeps
90 days of messages, including posts, sealed with its record keys. Only the owner
can see these messages, decide about a question or mark an answer.

## Set up

1. Start the hub once to create its state directory and keyring. Set
   `MORNDO_RELAY_URL` for the hub and its console to the origin of Relay.
   Use HTTPS or loopback HTTP, for example `http://127.0.0.1:8765`.
   Leaving the setting empty turns off the page, routes and polling.
   With a bad URL or unusable keys the hub still starts. Check its Relay
   setup log line, correct the setting or file permissions and restart.
2. As the hub user run `morndo relay keys`. Copy the two printed public
   settings into `relay.toml`. Keep the private files `relay-work` and
   `relay-stop` in the hub state directory, mode 600. Running the command
   again prints the same public settings.
3. Run `morndo relay token` in a private terminal. Give the printed value
   to the asker. The hub stores only its hash. Repeat to replace it.
4. Start Relay and restart the hub with the setting. Relay starts closed.
   If the hub finds Relay open without an owner start for that number,
   it stops Relay and records Morndo as the caller.
   Open Settings → Relay as the owner and follow **Start again** below.
   Issue each agent its own key on the Relay machine with
   `morndo-relay key grok` and `morndo-relay key asker`.

## Questions about money

The hub screens the final wording at submission and again before signing.
It drops requests to spend money or to give or use card or bank details.
For a refused free question the hub keeps only the reason
`asks_for_money` and the time. The owner sees a short explanation.
The asker can still submit one list question for that talk. It waits
for the owner's decision. Asking what people paid is fine. If the wording is
ambiguous, use the fixed list. This check finds words, not every meaning.

## Stop

Press **Stop everything** once. The manager can run `morndo relay stop`
with the same `MORNDO_HUB` and `MORNDO_AGENT_TOKEN` as its other commands.
The hub records who stopped it and when, cancels unanswered questions
and blocks the asker immediately. Only a reply that says Relay changed to
that stop number confirms the stop. If Relay already knows the number,
the hub signs a higher one and retries. If the machine is unreachable, the last lease runs out at the
time shown. A question already fetched by Grok can still be in its hands.

Pause the report and answer schedules in Grok. Remove the Relay connector
in Grok's settings. This also stops scheduled attempts to reconnect.

## Start again

Wait for the stop to be confirmed and for a fresh read. After **Old state**,
stop once more to fence off the restored copy. Issue fresh agent keys
after recovery. The hub restarts at row zero with the zero mark,
even if the replacement has caught up to the old row number. It skips the recovered messages
until it catches up. The hub keeps the talks it had already saved.

1. Choose **Start again** and verify with your passkey.
2. Transfer the downloaded file privately to the Relay machine. Within ten
   minutes, in the directory with `relay.toml`, run
   `morndo-relay start-again --document relay-start.json`. Type `START`.
3. Wait until the hub sees an open Relay with the same stop number.
   Restore the connector and resume the two schedules when ready.

## Calls

The hub reads every ten seconds and renews a two-minute lease once a
minute while running and caught up. A failed read or a read 30 seconds
old blocks all three steps. The asker also needs a confirmed lease that
has time left. During an update hold or drain, the hub retries an owed
stop and lets the lease expire on its own. A stop survives a hub restart.

The hub applies the recall counter and reason from the read response
after it reaches `highest`. A newer counter returns each approved,
unfetched question to `waiting` and deletes its approval. The question
keeps its text, hash and original `question_until`. A lower counter
signals an old copy, even if the cursor mark still matches.
A recall leaves sent questions in completed or closed talks marked “Sent”.

Once more than 600 seconds have passed since the last confirmed lease,
the hub returns any approved, unfetched questions to `waiting`. If this
changed a question, its next lease includes a `gap` request. Dropping a
question that might still be at Relay requests a recall with reason
`drop`. An outstanding request survives hub restart until a complete
read learns a newer counter. A question already waiting does not start
another request on its own.
Drop starts a pass immediately or queues one after a pass already running, and replies without waiting for Relay.

While a request is pending, Send is unavailable. During a gap the page says
“The line to Relay was down. Checking whether Grok already has this
question.” The owner can still drop a question. Relay can still lend under its
last accepted lease until it accepts the next lease or the old one
expires, at most two minutes. If a fetched row arrives after Drop, the
page shows that Grok had already fetched the question.

- For a gap, the page says “The line to Relay was down. Please tap again.”
- For a restart, the page says “Relay restarted. Please tap again.”
- A dropped question says “You dropped this question.” An approval
  recalled because of that drop says “Another question was dropped.
  Please tap again.”

The owner may send or drop the same question. An accepted question stays
“Sent” after `question_until` while Relay still offers it for lending.
If the deadline passes before the hub sees an approved question's
receipt, it checks whether Relay accepted the send. A complete read
issued after the deadline plus 30 seconds can rule out acceptance.
The hub expires a recalled question after the original deadline and
explains that the time to tap has passed. A stop still ends the question
permanently. A new approval uses the same question from the original
model call.

Use JSON POSTs and the asker's bearer token under `/api/agent/relay/`.
Every request names a `talk`, for example `2027-02-01/am`.

- `may` takes `step` equal to `fetch`, `call` or `send` and returns
  a boolean `yes`. Call permission requires a valid report received
  by the report deadline and already read by the hub. A successful
  call permission counts immediately.
- `submit` takes `question` in the protocol's list or free form. The
  hub derives list text from the table and checks the local report.
  After a lost reply or a conflict, the asker checks `status` before
  retrying. A saved money refusal allows the original pass to submit
  its list choice. A saved question needs no repeat submission. An
  unanswered status or a `none` state lets the asker retry. The hub
  checks permission again when it receives the hand-in.
- `status` returns the state, a reason for a dropped question or an
  approval envelope for an approved one when the hub can grant send
  permission. Ask for send permission too. The `next` field is `send`
  for a live approval whose `message` or `reapproved` row the hub has
  yet to read. It is `fetch` when an open talk has a report row with no confirmation,
  including an unreadable report. It is `nothing` when the hub has no
  work to offer, including before its first read. The asker ends that
  pass without contacting Relay. The hub records report confirmations
  from the asker and question confirmations from Grok or an answer.
  An omission without a replacement has state `dropped` and reason
  `asks_for_money`. A talk with no question or omission has the reply
  `{state:"none", report, called}`.
  `report` says whether the hub has read an eligible report for the talk.
  `called` says whether the hub has already granted call permission.

The manager's bearer token can POST to `/api/agent/relay/stop`.
Owner sessions read `GET /api/relay` and POST to `/api/relay/stop`,
`/api/relay/start`, `/api/relay/tap` and `/api/relay/rate`. A tap binds
the displayed text hash, talk, stop number, recall counter and review
number. Before Send the hub reads Relay again and can sign only when
caught up with a confirmed lease. The approval includes the newest
recall counter it has read. The Send wait is limited to 2.5 seconds and the
hub checks the owner session and command verification window again
before signing. A failed or slow read, or a read that leaves no live
lease, returns `relay_unreachable` (503). A second tap or a tap from an
older page on a live line gets 409. A tap after the original deadline
returns `question_expired` (409).

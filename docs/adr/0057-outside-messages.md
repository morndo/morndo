# ADR 0057 — Messages from outside

**Status** Accepted

An outside script can leave a text with the Manager through
`morndo-board tell`. A token issued with `--scope outside` can only
`POST /api/agent/outside` and `GET /api/agent/whoami`. The hub checks this
allowlist before routing any agent request. The scope takes precedence over
role and other scopes. Its credentials use a prefix that older hubs reject,
so a rollback through migration 52 preserves the scope restriction.

Manager and worker tokens can submit too. The hub validates the text,
sender, urgency and optional retry key. An omitted `from` uses the
authenticated token's name. A supplied `from` is only the sender's own
word. The hub seals it with the text and the authenticated
token's name before returning the id and effective urgency. Digests and
history show the token behind a sender claim, and JSON history calls it
`via`. The key belongs to one token for seven days. The letters bridge's
part, discard and notice keys last 30 days, the home's history window.
The bridge derives each letter's key from its sender and id. The record
sealer keys each hash before storage.
The same text returns the first receipt. Different text under that key
gets a conflict. After six urgent messages in the preceding hour, the hub
accepts further submissions as regular messages and says why. A token with
100 messages waiting gets a refusal and a retry interval. Without a fleet,
submissions are refused before storage.

The hub checks every five seconds. A waiting urgent message makes a digest
due. The oldest regular message makes it due after 20 minutes, as does a
count of unconfirmed messages. During trouble, both regular triggers wait
until 20 minutes after the last handoff. A fleet receipt clears that brake.
The digest puts urgent items first and preserves arrival order within each
group. It shows at most ten entries and 6000 characters, with a count for
the overflow. Previews stop at 600 characters and tell the Manager how to
read the whole message. Times in the digest use the workspace time zone.
The tag folds the digest as a notice. A fixed sentence tells the Manager
who decides what to do. Each line of the sender's words is indented and
control characters are removed before delivery. The digest replaces
ASCII and small at-signs with the full-width form in the text, sender
and token name. Claude Code expands at-sign file references even inside
indented text, so the digest uses characters that leave files unopened.
History keeps the original characters.

Migration 52 adds sealed message and digest tables. The hub commits the
digest before asking the fleet to deliver it. It keeps the id, text, lane
and transport binding for a retry across a process restart. A refusal that
confirms nothing was sent leaves an unbound digest waiting under its id.
A bound digest gets a final try under that id on the first pass at least
two minutes after binding.
The hub retires it if the final try goes unconfirmed. Once the fleet's
seven-day replay window expires, or if the seal cannot be opened, it
retires the digest without a try. It logs the count and moves the messages
to history. The handoff time and count survive a restart, and the count
clears when the fleet takes a digest carrying it. The hub suspends passes
during an update hold.

Only the Manager's token can list or read full text through
`GET /api/agent/outside`. The command shows seven days of history,
including overflow. A retired digest's messages also stay visible for
seven days after retirement, within the 30-day retention limit from
arrival. An unreadable message is shown as “This text can't be read any
more.” while other messages remain available.

# ADR 0057 — Messages from outside

**Status** Accepted

An outside script can leave a text with the Manager through
`morndo-board tell`. A token issued with `--scope outside` can only
`POST /api/agent/outside` and `GET /api/agent/whoami`. The hub checks this
allowlist before routing any agent request. The scope takes precedence over
role and other scopes. Its credentials use a prefix that older hubs reject,
so a rollback through migration 52 preserves the scope restriction.

Manager and worker tokens can submit too. The hub validates the text,
sender, urgency and optional retry key. The `from` field is only the
sender's own word. The hub seals it with the text and the authenticated
token's name before returning the id and effective urgency. Digests and
history show the token behind a sender claim, and JSON history calls it
`via`. The key belongs to one token for seven days.
The same text returns the first receipt. Different text under that key
gets a conflict. After six urgent messages in the preceding hour, the hub
accepts further submissions as regular messages and says why. A token with
100 messages waiting gets a refusal and a retry interval. Without a fleet,
submissions are refused before storage.

The hub checks every five seconds. An urgent message triggers a digest on
the next pass. Otherwise the oldest message triggers it after 20 minutes.
The digest puts urgent items first and preserves arrival order within each
group. It shows at most ten entries and 6000 characters, with a count for
the overflow. Previews stop at 600 characters and tell the Manager how to
read the whole message. Times in the digest use the workspace time zone.
The tag folds the digest as a notice. A fixed sentence tells the Manager
who decides what to do. Each line of the sender's words is indented and
control characters are removed before delivery.

Migration 52 adds sealed message and digest tables. The hub commits the
digest before asking the fleet to deliver it. It keeps the id, text, lane
and transport binding for a retry across a process restart. A receipt lost
after the fleet takes the digest is recovered using the same id within the
fleet's replay window. Once that window closes, the hub retires an
unconfirmed digest to avoid replaying a message the Manager may have seen.
The hub logs how many messages were in it and carries the count into the
next digest. The count survives a restart and clears when the fleet takes
a digest carrying it.

Only the Manager's token can list or read full text through
`GET /api/agent/outside`. The command shows seven days of history,
including overflow. The hub removes stored records after 30 days.

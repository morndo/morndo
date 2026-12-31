# ADR 0056 — Chat with one agent

**Status** Accepted

The owner can read and write to one agent in a terminal window through
`lane:<LaneId>`. The Manager keeps its two existing threads. A structured
session points to its own page and handles conversation through its relay.

A window and the Manager both have a transcript and a marked paste. Sharing
the reader and delivery records from ADR 0054 gives them the same paging,
redaction, note folding and echo matching. Only the owner can read, send or
hear changes. Tool notes carry the name alone. Inputs and results stay on
the hub. The hub keeps a window page for ten minutes after the last read.

Lane records live under `lane.chat.` so older hubs see only their Manager
records. A sealed send identifies the lane, name and transcript session.
The hub checks the destination before typing and accepts an echo or retry
only in that conversation. A missing reply leaves the attempt uncertain.
Only the owner can retry a definite refusal. Window sends are text only
and go directly to the named window, with no queue or file uploads.

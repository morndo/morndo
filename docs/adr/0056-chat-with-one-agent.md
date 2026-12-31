# ADR 0056 — Chat with one agent

**Status** Accepted

The owner can read and write to one agent in a terminal window through
`lane:<LaneId>`. The Manager keeps its two existing threads. A structured
session points to its own page and handles conversation through its relay.

A window and the Manager both have a transcript and a marked paste. Sharing
the reader and delivery records from ADR 0054 gives them the same paging,
redaction, note folding and echo matching. Only the owner can read, send or
hear changes. An agent’s question appears as its words. A file sent to the
owner has its name, caption and link. Both use the Manager’s redaction.
Other tool calls show only the tool name. Their arguments and results
stay on the hub.

The hub types only into the conversation the owner last read. A read of
the newest page records the transcript session for that lane across the
owner’s devices. Its sealed record under `lane.chat.read.` survives page
expiry and restart. Each newest read renews it for thirty days. Older
pages and sends cannot renew it.

A send carries the recorded session and the window’s current name to
the node. A refusal prompts a fresh inventory check. Only a different
session in the same window calls for another read. The hub never
redirects the paste.

A failed send never reached the agent. Its words stay visible across
renames and session changes. The owner can retry after reading the
current conversation. Waiting and uncertain receipts follow the window
and its transcript session through a rename. A conversation that carries
its history forward still shows the owner’s words.

The hub drops the page and stops routine changes ten minutes after the
last read. A refusal for a missing or stale read still tells the owner’s
open chat to reload. A waiting receipt can still match a live echo
until its deadline. After a restart, only the newest page decides whether a
waiting send has its echo. A missing reply stays uncertain and the
hub never types it again on its own.

A repeated request key returns the stored outcome even after a window
closes. An offline node or a name conflict leaves a failed row the
owner can retry once the agent is available. The window accepts text
only. There is no queue or file upload.

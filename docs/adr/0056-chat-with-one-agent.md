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

A sealed send under `lane.chat.` records the window, agent name and
transcript session. The hub pins the paste to that name and session.
The node checks them against the live window and session registry. If
the session changed, a refusal keeps the draft available for review.
A retry or receipt cannot follow a window into
another conversation. The transcript still shows the owner’s words
when history follows a rename or a change of session.

The hub drops the page and stops change events ten minutes after the
last read. A waiting receipt can still match a live echo until its
deadline. After a restart, only the newest page decides whether a
waiting send has its echo. A missing reply stays uncertain and the
hub never types it again on its own.

A repeated request key returns the stored outcome even after a window
closes. An offline node or a name conflict leaves a failed row the
owner can retry once the agent is available. The window accepts text
only. There is no queue or file upload.

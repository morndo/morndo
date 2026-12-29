# ADR 0054 — Manager chat and agent notes

**Status** Accepted

The Manager coordinates work in a Claude Code window or a structured session. The owner needs to see both sides of their conversation even while other agents are reporting.

The owner-only `manager` and `general` threads read the window conversation that Observation already follows for the web app. They use its transcript paging and the same output redaction. The Mac continues to read the structured Manager’s timeline from the session relay. If no Manager is available, the thread says so. Both thread IDs receive coalesced change events.

The window view folds consecutive notes the transcript parser already recognises, including peer messages, task notices, tool activity and system events. The row gives a count and opens to the sender, kind, time and text. Unclassified text stays in the conversation. Operators can add exact bracketed notice tags through `MORNDO_MACHINE_TAGS`. The classifier does not inspect the meaning of a message.

Manager sends use the existing steering and passkey policy. The hub keeps each send in a sealed record with a stable row ID. It uses the transcript’s existing paste marker format to join the exact echo and confirm arrival. An uncertain attempt remains visible and can settle if its echo appears. A definite refusal can be tried again in the same row. The new response fields are optional, and the folded row also has a plain text count for older readers.

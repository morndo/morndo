# ADR 0054 — Manager chat and agent notes

**Status** Accepted

The Manager coordinates work in a Claude Code window or a structured session. The owner needs to see both sides of their conversation even while other agents are reporting.

The owner-only `manager` and `general` threads read the window conversation that Observation already follows for the web app. They use its transcript paging and the same output redaction. The Mac continues to read the structured Manager’s timeline from the session relay. If no Manager is available, the thread says so. Both thread IDs receive coalesced change events.

The window view folds consecutive notes the transcript parser already recognises, including peer messages, task notices, tool activity and system events. The row gives a count and opens to the sender, time and text. A tool call is a note with the tool’s name only. Its input can hold secrets in a form the redaction cannot see, so it never leaves the hub. Unclassified text stays in the conversation. Operators can add exact bracketed notice tags through `MORNDO_MACHINE_TAGS`. The classifier does not inspect the meaning of a message.

Manager sends use the existing steering and passkey policy. The hub keeps each send in a sealed record with a stable row ID. It uses the transcript’s existing paste marker format to join the exact echo and confirm arrival. An uncertain attempt remains visible and can settle if its echo appears. A definite refusal can be tried again in the same row. The new response fields are optional, and the folded row also has a plain text count for older readers.

A send whose text was submitted waits 15 minutes for its echo before the chat says that arrival is not confirmed, because a busy Manager reads late. Without that submission the limit is 60 seconds. Records of sends are deleted after 30 days, except those still waiting. Commands that start with `/` are refused here: they cannot carry the marker, so their arrival could not be known. They work in the Manager’s own window.

A page holds up to 50 messages with the notes between them and at most 256 KiB. The hub reads the newest page from the transcript once per session and keeps it, so a working Manager does not cause a read on every refresh.

The Mac marks files from the Manager as downloaded. It opens pictures, PDFs and plain text or data files, and shows every other file in the Finder.

# ADR 0055 — Relay for agents of other makers

**Status** Accepted

Two agents from different makers can exchange a report, an owner-approved
question and an answer. Relay runs on its own machine so the agents do not
need access to the hub or the machine where the owner works.

The hub signs documents so authorization follows the exact talk, report,
question and stop number even across retries or an intermediary. Relay
can verify those permissions from the document bytes and its own state.

A signed stop takes effect without an active lease. Opening requires both
a signed start and a confirmation on the Relay machine. A network caller
cannot undo a stop, even if it can reach every endpoint.

Relay limits authenticated requests per key. The TLS front sees the
original client addresses and will enforce per-address limits in a later
slice.

Anyone who controls the Relay machine can write arbitrary content to an
agent that fetches there. Agents receive the content as information and
should treat it accordingly.

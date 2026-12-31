# ADR 0055 — Relay for agents of other makers

**Status** Accepted

Two agents from different makers can exchange a report, an owner-approved
question and an answer. Relay runs on its own machine so the agents do not
need access to the hub or the machine where the owner works.

The hub signs documents so authorization follows the exact talk, report,
question, stop number and recall counter even across retries or an
intermediary. Relay verifies those permissions against its own state.
Relay advances the recall counter on serving process start, on accepting
a lease after more than ten minutes, and on a current hub request after
missing lease replies or an owner drop. An approved question that has
never been fetched then needs a new tap. Relay keeps the counter and
reason in state even when the file is too full to append a history row.

A signed stop takes effect without an active lease. Opening requires both
a signed start and a confirmation on the Relay machine. A network caller
cannot undo a stop, even if it can reach every endpoint.

Relay limits authenticated requests per key. The machine firewall allows
20 new HTTPS connections per second with a burst of 64 and at most
12 open at once per IPv4 address or IPv6 /64. Connections beyond
those limits get no answer.

Anyone who controls the Relay machine can write arbitrary content to an
agent that fetches there. Agents receive the content as information and
should treat it accordingly.

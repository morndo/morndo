# ADR-0053 Scheduled cockpit briefs

**Status** Accepted

The workspace owner reads a brief in the cockpit. The managing agent
writes the result and what comes next. The hub already knows what is
open, what needs the owner and when it is due.

The manager starts and stops the schedule through `morndo-board brief`.
The owner's existing setting selects 08:00, 08:00 and 18:00, or
08:00, 13:00 and 18:00 in the workspace zone. The hub finds each time
by calendar date. From ten minutes ahead it checks the facts each
minute and asks as soon as there is work. At the due time, or on the
first pass after it, the hub settles the latest unclaimed slot that
still counts. It asks for a brief if there are facts, or publishes a
quiet edition if there are none. The quiet line names the earlier
edition's time. A confirmed refusal can be tried again each minute
with the same delivery ID until ten minutes before the next slot.
A crash or uncertain send leaves the claim in place.

The manager can read 24 ranked facts with links across the workspace.
The filing opens with a result in one line of up to 40 words,
followed by “Since the last brief” and “Next”, with up to 200 words
and ten bullets in total. Early text becomes
visible at the slot. The manager can file or replace it until ten
minutes before the next slot. A repeated filing changes nothing.

Migration 50 adds the edition records. The hub seals text at rest and
keeps editions for 30 days. The cockpit contract adds scheduled text
and owner-only reads for earlier editions. The last due slot stays on
Home until the next is due. Starting again leaves earlier editions
in history. The live cards keep their own facts, and the Mac announces a newly visible edition at most once per slot.

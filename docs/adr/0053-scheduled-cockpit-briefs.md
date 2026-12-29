# ADR-0053 Scheduled cockpit briefs

**Status** Accepted

The workspace owner reads a brief in the cockpit. The managing agent
writes the result and what comes next. The hub already knows what is
open, what needs the owner and when it is due.

The manager starts and stops the schedule through `morndo-board brief`.
The owner's existing setting selects 08:00, 08:00 and 18:00, or
08:00, 13:00 and 18:00 in the workspace zone. The hub finds each time
by calendar date. It checks at startup, at boundaries and each minute.
It commits a claim before asking the manager ten minutes ahead.
A confirmed refusal can be tried again each minute with the same
delivery id until the slot is due. A crash or uncertain send leaves
the claim in place. A quiet period gets a hub-written edition.

The manager can read 24 ranked facts with links across the workspace.
The filing opens with a result in one line of up to 40 words,
followed by “Since the last brief” and “Next”, with up to 200 words
and ten bullets in total. Early text becomes
visible at the slot. The manager can file or replace it until ten
minutes before the next slot. A repeated filing changes nothing.

Migration 50 adds the edition records. The hub seals text at rest and
keeps editions for 30 days. The cockpit contract adds scheduled text
and owner-only reads for earlier editions. The last due slot stays on
Home until the next is due. The live cards keep their own facts, and
the Mac announces a newly visible edition at most once per slot.

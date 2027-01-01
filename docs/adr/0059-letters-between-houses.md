# ADR 0059 — Letters between houses

**Status** Accepted

Two houses can exchange sealed letters with `morndo-post`. Each home
makes its keys offline. Its owner gives the other home a
`name@house#code` line and gives the mailbox keeper the same line. The
recipient checks the sender's keys against its added line before taking
in the letter. A letter carries information and cannot change a setting
or start work.

The mailbox listens on loopback. Any connection between houses is set
up separately. It routes sealed envelopes and distributes signed
one-time keys. The homes use vodozemac's Olm sessions. The mailbox and
recipient each apply a rolling limit of 20 letters per sender in 24
hours. A failed receipt defers later letters from that sender until
the preceding letter can be taken in. Other senders can continue. A
home or the keeper can stop delivery from another process.

A home set up for drafts keeps each letter until release with the
digest of the receiver's full line, subject, reply id and text. Removing
a line discards its open drafts. Homes keep 30 days of history. Incoming
subjects and text become visible in history after opening. Access to the
home directory gives access to its letters and keys.

The relay in ADR 0055 serves signed documents and owner-approved
questions for other makers. Letters have their own program and store
because they use a different trust relationship and delivery contract.

# ADR-0049 · People in the hub

Accepted on 2026-12-01. This decision extends [ADR-0004](0004-principal-web-endpoint.md) and the Access rules in
[the domain model](../domain.md#access-which-devices-speak-for-which-person).

## People and devices

The owner is the first person, with the reserved id `owner` and the office name, or “You” if the office has no name.
The hub stores a row for each teammate. A teammate has an opaque id, a name and short name, optional email and role,
and invitation, joining and removal dates. The email is lowercased. A teammate starts invited, becomes active when
they accept, and stays in the hub's history if removed. The current Members view shows the owner, active members
and invited members. The owner can also see removed people in the console.

An endpoint belongs to one person. Sessions inherit that person from the endpoint. Existing endpoints and pairing
tokens have a null person id, which means the owner. Existing agent tokens keep the authority granted when issued.
Each person can have six active devices: the cap counts per person, and the owner's device lists say whose each device
is that is not the owner's, with the owner's own devices first. A Mac signed in through the sheet is that of the person whose passkey
approved it. The owner's passkey account keeps its existing handle. Member passkey accounts use their opaque ids.
The owner sets one access policy for the whole workspace.

## Invitations and removal

The owner runs `morndo people invite <name>` and can supply an email, role or topic. The console checks that a current
owner session has a passkey verification less than five minutes old. It prints a link and a six-digit code once.
The owner gives the invitee the code separately. The hub stores the link secret's hash and a code digest keyed by
that secret. The pairing token belongs to the invitee, expires after seven days, and is spent by a successful
pairing or a wrong code. Renewing a pending invitation replaces its token. The topic identifies the invitation's
intended scope for the access decision that follows.

The invitee pairs on the web with their own passkey and starts as invited. Pairing sends `members.changed` to the owner.
Acceptance is the invitee's decision and needs no approval from the owner. The owner can list people or remove a
person with `morndo people`. Removal journals all device revocations, and the removal itself in `removed-people.log`,
before committing them, ends sessions and pending pairing tokens, and closes open sockets with code 4401. Every start
applies that journal: a person removed there is removed and their invitations withdrawn, whatever a restored database
says, so a removal survives a restore like a revocation does. A pairing or Mac sign-in of a member is audited with the
person and the device it paired. The console prints the link with a note that, until the door below is set up, it opens
only from a network login this hub already admits.

## Access outside the cockpit

The existing web app and its data belong to the owner. A member can see their identity and devices, revoke their own
devices, verify their passkey and sign out. The web landing page directs them to Morndo for Mac and lists their own
devices with Revoke; it is the one page a member has, and the six-device refusal points them to it. An invitation
that fails tells the invitee to ask the person who invited them, as they have no signed-in device and no console. Every
other legacy route and socket requires the owner. Members use the cockpit, under the rights below.

## Rights in the cockpit

A person is the owner or a member. A member holds one grant on each topic: `all` (works it), `view` (sees its status) or
`none`. The grant is kept per person and topic. Access by stage is not part of this decision: a topic has no stages, so
the hub refuses `stages` until it has them. An invited person, who has not accepted yet, holds at most `view` of what
they were invited to. One pure module in the domain, `rights.ts`, holds the rules. The hub's views, its commands, its
feed's audiences, its replays and its session relay all ask it, so none of them restates a rule.

| View or command | Owner | `all` | `view` | none | Invited |
|---|---|---|---|---|---|
| Workspace, settings, recent pages | yes | their own | their own | their own | their own |
| Sidebar | the module's topics, the Manager's lanes and the Manager | readable topics, lanes of the `all` topics, no Manager lanes | the topic, no lanes | not listed | as `view` |
| Topic | all of it | all of it | name, kind, icon, health, who they are on it, who else has it; no lanes, tasks or history | not found | as `view` |
| Topic history | yes | yes | forbidden | not found | forbidden |
| A topic's access, members, the Manager, usage, skills, pulls, comments | yes | forbidden | forbidden | forbidden | forbidden |
| A lane in a topic | yes | yes | forbidden | not found | forbidden |
| A lane in no topic | yes | not found | not found | not found | not found |
| Brief, decisions | the owner's | nothing waits, empty queue | same | same | same |
| File a lane into the topic, move it (both topics), act on it, undo its filing | yes | yes | forbidden | not found | forbidden |
| File a lane in no topic | yes | forbidden | forbidden | forbidden | forbidden |
| Mark a topic seen | yes | yes | yes | not found | forbidden |
| Preferences, pins, recent pages, module | yes | yes | yes | yes | forbidden |
| Set access, invite, revoke; comments | yes | forbidden | forbidden | forbidden | forbidden |
| Accept an invitation | not applicable | their own | their own | their own | their own |
| The session relay: read, answer, send | yes | lanes of `all` topics | refused | refused | refused |

A record the reader has no role on is not found, not forbidden, so no topic or lane id reveals what exists. Forbidden
means the reader may read it and not do this; the owner-only routes answer forbidden before any lookup. Two things differ
from the stand-in: members pin and switch their own module, because pins and the module are per person, and what a member
may pin is Brief, Decide and their readable topics. Decisions stay the owner's until their own slice.

Views are worked out for the person who reads them: their own person reads "You" and every other person, the owner
included, reads their name. A line in a topic's record that refers to another topic keeps which topic, and its name is
chosen when the line is read: a reader of that topic gets the name, anyone else gets "a topic you do not see". A topic's
health is that of its real lanes whatever the reader may see of them, and a lane's state change reaches the readers of
its topic as `topic.changed` as well as the holders of `all` as `lane.changed`.

The owner invites from the cockpit with `access.invite`: the person is invited with `view` of the topic, and the answer
carries the link and the code once. A repeat of the command answers without them, because the hub keeps only hashes.
Inviting someone still pending renews the token and withdraws the old one; inviting someone already active answers no link
and grants nothing. The owner needs a passkey from the last five minutes. `access.set` changes what a person holds,
`access.revoke` withdraws a pending invitation with its person or ends an accepted person's access to its topic, and
`access.accept` is the invitee's own: it needs a valid session and no fresh passkey, because the passkey that paired
the device is the person's and a pairing gives no step-up credit. Each change writes a line in the topic's record.

An invitee finds their own invitation in their own workspace, and needs nothing from the owner's answer, the members list
or the topic's access page, which are the owner's. After the link has paired their device, `GET /workspace` carries
`me.pendingInvitations` (contract 1.10.0, additive): each invitation they hold and have not accepted, with its `id`, the
topic it lets them see (id and name, only while they hold `view` or more of it, else null), who invited them (the owner reads
as the office name, or as the workspace's name when none is set, never "You"), when, and, while the link is still unused, when
it lapses. Once a device has paired with the link the invitation does not lapse and the list carries no expiry; it stays until
accepted or withdrawn, even after retention has deleted the used pairing token. The hub fills it from the caller's own person
alone, so another person's invitation never appears, and an invitation that was accepted, withdrawn or renewed, or whose link
lapsed before it was used, is gone from the list. The
field is absent for anyone without one. The invitee sends `access.accept` with that `id`. The Mac's own way to accept comes
in a later slice.

Each logged frame carries its audience, worked out when it is published: a lane's frames go to the owner and the people
holding `all` of the lane's topic, a topic's to the owner and everyone who reads it, `access.changed` to the owner and
the person it is about, and everything else the owner. A frame reaches a socket only while its person can still see what it
is about, live and in a replay, so a person who loses a topic hears nothing more of it and a resume does not replay it.
A stored answer for an Idempotency-Key is asked again under the caller's rights of now, and it is forbidden if they may no
longer see what it did. The session relay answers `-32050` for a lane the person does not hold all of, and the runtime
is asked as that person's id, not as the owner.

Rights are kept in a `topic_grants` table, added by an additive migration: the previous release ignores it. The decisions
and stages part of access is not decided here (C7 and C23).

Teammates reach the hub through the door in [ADR-0051](0051-teammates-reach-the-hub-through-a-door.md). Until that door
ships, only the owner's own network login reaches a live hub.

## Schema floor and rollback

The people migration raises the schema floor. A release unaware of endpoint ownership could interpret a teammate's
device as the owner's. The updater takes an online SQLite backup immediately before migrating the database. A rollback
during probation restores that backup while writes are held. After probation, going back below the floor requires a
confirmed restore. The revocation journal and the journal of removed people survive a restore and are applied at startup.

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

## Access while teammate rights are being built

The existing web app and its data belong to the owner. A member can see their identity and devices, revoke their own
devices, verify their passkey and sign out. The web landing page directs them to Morndo for Mac and lists their own
devices with Revoke; it is the one page a member has, and the six-device refusal points them to it. An invitation
that fails tells the invitee to ask the person who invited them, as they have no signed-in device and no console. The cockpit serves
the member's own workspace identity, and its feed is addressed to the signed-in person. Other cockpit views, commands
and the session relay require the owner until teammate rights ship.

Teammates reach the hub through the door in [ADR-0051](0051-teammates-reach-the-hub-through-a-door.md). Until that door
ships, only the owner's own network login reaches a live hub.

## Schema floor and rollback

The people migration raises the schema floor. A release unaware of endpoint ownership could interpret a teammate's
device as the owner's. The updater takes an online SQLite backup immediately before migrating the database. A rollback
during probation restores that backup while writes are held. After probation, going back below the floor requires a
confirmed restore. The revocation journal and the journal of removed people survive a restore and are applied at startup.

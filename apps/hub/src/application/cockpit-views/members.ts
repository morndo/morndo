import type { MembersView } from "@morndo/cockpit-api";
import type { Person } from "@morndo/domain";
import type { Grant } from "../../adapters/grant-tables.ts";
import type { StoredInvitation } from "../../adapters/store.ts";
import { memberActor, owner } from "./actors.ts";

const iso = (at: number | null): string | null => at === null ? null : new Date(at).toISOString();

export function membersView(
  ownerName: string, people: Person[], pending: Pick<StoredInvitation, "id" | "personId" | "topicId" | "invitedAt">[],
  grants: readonly Grant[] = [],
): MembersView {
  const principal = owner(ownerName);
  const items: MembersView["items"] = [{ person: principal, owner: true, email: null, role: null, invitedAt: null, joinedAt: null, access: [] }];
  const current = new Map(people.filter(person => person.state !== "removed").map(person => [person.id, person]));
  for (const person of current.values()) items.push({
    person: memberActor(person), owner: false, email: person.email, role: person.role,
    invitedAt: iso(person.invitedAt), joinedAt: iso(person.joinedAt),
    access: grants.filter(grant => grant.person === person.id && grant.access !== "none").map(grant => ({ topicId: grant.topic, access: grant.access })),
  });
  const invitations: MembersView["invitations"] = pending.flatMap(invitation => {
    const person = current.get(invitation.personId);
    if (!person) return [];
    return [{
      id: invitation.id, personId: person.id, nameOrEmail: person.email ?? person.name, topicId: invitation.topicId,
      invitedBy: principal, invitedAt: new Date(invitation.invitedAt).toISOString(), state: "pending", acceptedAt: null,
    }];
  });
  return { items, invitations };
}

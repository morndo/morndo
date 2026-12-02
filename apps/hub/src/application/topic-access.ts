// What the owner does with topic access from the cockpit, and what an invitee does to join (S9, H14, H15, H16, H20): set what a
// person holds of a topic, invite someone to one (a link and a code, once), end an invitation or the access it gave, accept an
// invitation. Each effect is one step the command pipeline runs in its own transaction; the line in the topic's record is
// written with it. The view of a topic's access is built here too.
import type { AccessView, ErrorCode, InvitationLink, PendingInvitation } from "@morndo/cockpit-api";
import { OWNER_ID, type Person, type Session, type TopicGrant } from "@morndo/domain";
import { GrantTables, type InvitationRow } from "../adapters/grant-tables.ts";
import type { Store } from "../adapters/store.ts";
import type { InvitationRequest } from "./access-service.ts";
import type { NewEvent } from "./cockpit-feed.ts";
import { memberActor, owner } from "./cockpit-views/actors.ts";
import { stamp } from "./cockpit-views/common.ts";
import type { WorkModel } from "./work-model.ts";

/** The part of the access service these effects need. */
export type PeopleDoor = {
  invitePerson(input: InvitationRequest, by?: Session): { personId: string; secret: string; code: string; invitationId: string; expiresAt: number } | { refused: "passkey" | "active" };
  removePerson(personId: string): boolean;
};

export type AccessEffect =
  | { ok: true; events: NewEvent[]; invitation?: InvitationLink }
  | { ok: false; status: 400 | 403 | 404 | 409; code: ErrorCode; detail: string };

export type TopicAccessOptions = {
  store: Store;
  work: WorkModel;
  door: PeopleDoor;
  now: () => number;
  ownerName: () => string;
  /** The owner's name as anyone else reads it: the office name, or the workspace's own name for a member when none is set, never "You". */
  ownerNameToOthers: () => string;
  /** The page a person opens to join, from the invitation's secret. */
  link: (secret: string) => string;
};

const refuse = (status: 400 | 403 | 404 | 409, code: ErrorCode, detail: string): AccessEffect => ({ ok: false, status, code, detail });
const WORDS: Record<TopicGrant, string> = { all: "work on all of it", view: "see its status", none: "nothing" };

export class TopicAccess {
  readonly #o: TopicAccessOptions;
  readonly grants: GrantTables;

  constructor(o: TopicAccessOptions) {
    this.#o = o;
    this.grants = new GrantTables(o.store);
  }

  /** `access.set`: what one person may do in one topic. The owner's own access is not for the owner to change. */
  set(topicId: string, personId: string, grant: { kind: string; stages?: readonly string[] }): AccessEffect {
    const topic = this.#o.work.topic(topicId);
    if (!topic) return refuse(404, "notFound", "No topic with that id.");
    if (personId === OWNER_ID) return refuse(409, "conflict", "The owner's access cannot change.");
    const person = this.#o.store.person(personId);
    if (!person || person.state === "removed") return refuse(404, "notFound", "No person with that id.");
    if (grant.kind !== "all" && grant.kind !== "view" && grant.kind !== "none") {
      return refuse(400, "badRequest", "A topic has no stages yet, so access by stage is not available. Choose all, view or none.");
    }
    if ((grant.stages?.length ?? 0) > 0) return refuse(400, "badRequest", "Stages are only for access by stage.");
    const at = this.#o.now();
    const before = this.grants.get(topicId, personId);
    // Nothing held and nothing given: nothing changed, so no one is told, and a person with no role on the topic is not told its id.
    if ((before ?? "none") === "none" && grant.kind === "none") return { ok: true, events: [] };
    this.grants.set(topicId, personId, grant.kind, OWNER_ID, at);
    this.#line(topicId, at, before, grant.kind, person);
    return { ok: true, events: this.#changed(topicId, personId) };
  }

  /** `access.invite`: the person is invited with `view` of the topic. Someone already active is told nothing and given nothing. */
  invite(topicId: string, nameOrEmail: string, by: Session): AccessEffect {
    const topic = this.#o.work.topic(topicId);
    if (!topic) return refuse(404, "notFound", "No topic with that id.");
    const typed = nameOrEmail.trim();
    const email = typed.includes("@") ? typed.toLowerCase() : null;
    const name = email === null ? typed : typed.slice(0, typed.indexOf("@")).trim();
    if (name === "" || /\p{Cc}/u.test(typed) || (email !== null && !/^[^\s@]+@[^\s@]+$/u.test(email))) return refuse(400, "badRequest", "Enter a name or an email address.");
    const known = this.#o.store.people().find(person => person.state !== "removed"
      && (email !== null ? person.email === email : person.name.toLowerCase() === name.toLowerCase()));
    if (known?.state === "active") return { ok: true, events: [] };
    const held = known ? this.grants.get(topicId, known.id) : null;
    const made = this.#o.door.invitePerson({
      name: known?.name ?? name.slice(0, 100), email: known?.email ?? email, role: known?.role ?? null, topicId,
    }, by);
    if ("refused" in made) {
      return made.refused === "active" ? { ok: true, events: [] }
        : refuse(403, "step_up_required", "Inviting someone needs a passkey from the last 5 minutes.");
    }
    const at = this.#o.now();
    // A line for each topic the invitation gives something of: a person already pending has none of this one yet.
    if (!known || held === null || held === "none") this.#line(topicId, at, null, "view", this.#o.store.person(made.personId)!, "person.invited");
    return {
      ok: true, events: this.#changed(topicId, made.personId),
      invitation: { invitationId: made.invitationId, url: this.#o.link(made.secret), code: made.code, expiresAt: stamp(made.expiresAt) } as InvitationLink,
    };
  }

  /** `access.revoke`: a pending invitation goes with its person; an accepted one ends the access it gave to its topic. */
  revoke(invitationId: string): AccessEffect {
    const invitation = this.grants.invitation(invitationId);
    const person = invitation ? this.#o.store.person(invitation.personId) : null;
    if (!invitation || invitation.withdrawnAt !== null || !person || person.state === "removed") return refuse(404, "notFound", "No invitation with that id.");
    const at = this.#o.now();
    const events: NewEvent[] = [];
    if (person.state === "invited") {
      const topics = this.#topicsOf(person.id, invitation);
      for (const topic of topics) this.#line(topic, at, this.grants.get(topic, person.id), "none", person, "access.ended", `Withdrew the invitation to ${person.name}.`);
      this.grants.withdraw(invitation.id, at);
      this.#o.door.removePerson(person.id);
      this.grants.clear(person.id);
      for (const topic of topics) events.push(...this.#changed(topic, person.id, false));
      events.push({ type: "members.changed", personId: person.id });
      return { ok: true, events };
    }
    this.grants.withdraw(invitation.id, at);
    if (invitation.topicId !== null && this.#o.work.topic(invitation.topicId)) {
      const before = this.grants.get(invitation.topicId, person.id);
      this.grants.set(invitation.topicId, person.id, "none", OWNER_ID, at);
      this.#line(invitation.topicId, at, before, "none", person);
      events.push(...this.#changed(invitation.topicId, person.id, false));
    }
    events.push({ type: "members.changed", personId: person.id });
    return { ok: true, events };
  }

  /** `access.accept`: the invitee joins. Only their own invitation; a second accept changes nothing. */
  accept(invitationId: string, caller: string): AccessEffect {
    const invitation = this.grants.invitation(invitationId);
    if (!invitation || invitation.withdrawnAt !== null) return refuse(404, "notFound", "No invitation with that id.");
    if (invitation.personId !== caller) return refuse(403, "forbidden", "This invitation belongs to another reader.");
    const person = this.#o.store.person(caller);
    if (!person || person.state === "removed") return refuse(404, "notFound", "No invitation with that id.");
    if (person.state === "active") return { ok: true, events: [] };
    const at = this.#o.now();
    this.#o.store.savePerson({ ...person, state: "active", joinedAt: at });
    const events: NewEvent[] = [];
    for (const grant of this.grants.of(person.id)) {
      if (grant.access === "none" || !this.#o.work.topic(grant.topic)) continue;
      this.#o.work.record({ topic: grant.topic, at, actor: { kind: "person", id: person.id, name: person.name }, kind: "person.joined", text: `${person.name} joined.` });
      events.push(...this.#changed(grant.topic, person.id, false));
    }
    events.push({ type: "members.changed", personId: person.id });
    return { ok: true, events };
  }

  /**
   * The invitations this person holds and can still accept, for their own workspace (contract 1.10.0). Only theirs: the query is by
   * person. The topic is named only while they hold something of it, which is what lets them read its name.
   */
  pendingFor(person: string): PendingInvitation[] {
    return this.#o.store.pendingInvitationsOf(person, this.#o.now()).map(invitation => {
      const topic = invitation.topicId === null ? null : this.#o.work.topic(invitation.topicId);
      const seen = topic !== null && (this.grants.get(topic.id, person) ?? "none") !== "none";
      return {
        id: invitation.id, topicId: seen ? topic.id : null, topicName: seen ? topic.name : null,
        invitedByName: this.#o.ownerNameToOthers(), invitedAt: stamp(invitation.invitedAt),
        ...(invitation.expiresAt === null ? {} : { expiresAt: stamp(invitation.expiresAt) }),
      } as PendingInvitation;
    });
  }

  /** The topic's sharing settings, or null when there is no such topic. */
  view(topicId: string): AccessView | null {
    const topic = this.#o.work.topic(topicId);
    if (!topic) return null;
    const principal = owner(this.#o.ownerName());
    const people = this.#o.store.people().filter(person => person.state !== "removed");
    const held = this.grants.held();
    const members = people.map(person => {
      const mine = held.filter(grant => grant.person === person.id);
      const here = mine.find(grant => grant.topic === topicId)?.access ?? "none";
      return {
        ...(person.email === null ? {} : { email: person.email }),
        owner: false, person: memberActor(person), access: { kind: here, stages: [] }, scope: "",
        otherTopics: mine.filter(grant => grant.topic !== topicId).map(grant => ({ topicId: grant.topic, access: grant.access })),
      };
    });
    const byPerson = new Map<string, Person>(people.map(person => [person.id, person]));
    const invitations = this.grants.invitationsFor(topicId).flatMap(invitation => {
      const person = byPerson.get(invitation.personId);
      if (!person) return [];
      const pending = person.state === "invited";
      return [{
        id: invitation.id, personId: person.id, nameOrEmail: person.email ?? person.name, state: pending ? "pending" as const : "accepted" as const,
        invitedAt: stamp(invitation.invitedAt), acceptedAt: pending || person.joinedAt === null ? null : stamp(person.joinedAt), topicId, invitedBy: principal,
      }];
    });
    return {
      invitations, statusLink: null, topicId, topicName: topic.name,
      people: [{ owner: true, person: principal, access: { kind: "all", stages: [] }, scope: "", otherTopics: [] }, ...members],
    } as AccessView;
  }

  // The topics an invitation touches: the one it was for and any other the person holds something of.
  #topicsOf(person: string, invitation: InvitationRow): string[] {
    const topics = new Set(this.grants.of(person).filter(grant => grant.access !== "none").map(grant => grant.topic));
    if (invitation.topicId !== null) topics.add(invitation.topicId);
    return [...topics].filter(topic => this.#o.work.topic(topic) !== null);
  }

  #changed(topicId: string, personId: string, members = true): NewEvent[] {
    return [
      { type: "access.changed", topicId, personId } as NewEvent,
      { type: "topic.changed", topicId },
      ...(members ? [{ type: "members.changed", personId } as NewEvent] : []),
    ];
  }

  // One line in the topic's record, when what the person holds of it changed.
  #line(topic: string, at: number, before: TopicGrant | null, after: TopicGrant, person: Person, kind?: "person.invited" | "access.ended", text?: string): void {
    const actor = { kind: "person" as const, id: OWNER_ID, name: this.#o.ownerName() };
    if (kind === "person.invited") {
      this.#o.work.record({ topic, at, actor, kind, text: `Invited ${person.name}.` });
      return;
    }
    const had = before !== null && before !== "none";
    if (!had && after === "none") return;
    if (had && after === before) return;
    if (!had) this.#o.work.record({ topic, at, actor, kind: "access.granted", text: `Shared with ${person.name}: ${WORDS[after]}.` });
    else if (after === "none") this.#o.work.record({ topic, at, actor, kind: kind ?? "access.ended", text: text ?? `Ended ${person.name}'s access.` });
    else this.#o.work.record({ topic, at, actor, kind: "access.changed", text: `Changed ${person.name}'s access: ${WORDS[after]}.` });
  }
}

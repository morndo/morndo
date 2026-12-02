// The hub's side of the rights table (S9, H20 to H22): who a person is, what they hold of each topic, and from that who a frame
// is for and who may still hear it. The rules are the domain's (packages/domain/src/rights.ts); this reads the rows they need.
import type { FeedEvent } from "@morndo/cockpit-api";
import {
  OWNER_ID, frameKind, mayHear, readsTopic, rightFor, topicRole, worksTopic,
  type RightsReader, type RightsSubject, type RightsVerdict, type TopicGrant, type TopicRole,
} from "@morndo/domain";
import { GrantTables } from "../adapters/grant-tables.ts";
import type { Store } from "../adapters/store.ts";
import type { NewEvent } from "./cockpit-feed.ts";

const OWNER_READER: RightsReader = { kind: "owner" };

export type CockpitRightsOptions = {
  store: Store;
  /** The topic a lane sits in, by its cockpit id, or null for a lane in none (or one the hub has never heard of). */
  laneTopic: (laneId: string) => string | null;
};

type Named = { type: string; topicId?: string | null; personId?: string | null; laneId?: string; threadId?: string };

export class CockpitRights {
  readonly #store: Store;
  readonly #laneTopic: (laneId: string) => string | null;
  readonly grants: GrantTables;

  constructor(o: CockpitRightsOptions) {
    this.#store = o.store;
    this.#laneTopic = o.laneTopic;
    this.grants = new GrantTables(o.store);
  }

  /** Who the person is to the rights table: the owner, or a member who has or has not accepted. Null for someone removed or unknown. */
  reader(person: string): RightsReader | null {
    if (person === OWNER_ID) return OWNER_READER;
    const row = this.#store.person(person);
    if (!row || row.state === "removed") return null;
    return { kind: "member", invited: row.state === "invited" };
  }

  /** What the person is on a topic. A person the table does not know holds nothing. */
  role(person: string, topic: string): TopicRole {
    const reader = this.reader(person);
    if (!reader) return "none";
    return topicRole(reader, reader.kind === "owner" ? null : this.grants.get(topic, person));
  }

  /** The verdict for a subject that sits in `topic` (null: in none). An unknown person is not found, whatever the subject. */
  verdict(person: string, topic: string | null, subject: RightsSubject): RightsVerdict {
    const reader = this.reader(person);
    if (!reader) return "notFound";
    return rightFor(reader, topic === null ? (reader.kind === "owner" ? "owner" : "none") : this.role(person, topic), subject);
  }

  /** A lane's topic, and the person's role on it: `topic` is null for a lane in none, whose role is the owner's alone. */
  lane(person: string, laneId: string): { topic: string | null; role: TopicRole } {
    const topic = this.#laneTopic(laneId);
    if (topic === null) return { topic, role: this.reader(person)?.kind === "owner" ? "owner" : "none" };
    return { topic, role: this.role(person, topic) };
  }

  /** The topics a person reads, with what they hold; null for the owner, who reads every topic. */
  readable(person: string): ReadonlyMap<string, TopicRole> | null {
    const reader = this.reader(person);
    if (reader?.kind === "owner") return null;
    const held = new Map<string, TopicRole>();
    if (!reader) return held;
    for (const grant of this.grants.of(person)) {
      const role = topicRole(reader, grant.access);
      if (readsTopic(role)) held.set(grant.topic, role);
    }
    return held;
  }

  /** The people a frame is for: the owner, and each active or invited person who may hear it now. */
  audience(event: NewEvent): string[] {
    const named = event as Named;
    const kind = frameKind(named);
    if (kind === "private") return [OWNER_ID];
    const people = new Set<string>([OWNER_ID]);
    if (kind === "access") {
      if (named.personId && this.reader(named.personId)) people.add(named.personId);
      return [...people];
    }
    const topic = kind === "lane" ? this.#topicOfLaneFrame(named) : kind === "topic" ? this.#topicOfTopicFrame(named) : null;
    if (topic === null) return [...people];
    for (const holder of this.grants.holders(topic)) {
      const reader: RightsReader = { kind: "member", invited: holder.state === "invited" };
      if (mayHear(reader, { kind, role: topicRole(reader, holder.access), aboutSelf: false })) people.add(holder.person);
    }
    return [...people];
  }

  /** Whether the person may still hear a frame that was logged for them: what it is about is theirs now. Frames that are the
   * person's own, or that are for no one topic, were decided when they were logged. */
  sees(person: string, frame: FeedEvent): boolean {
    const reader = this.reader(person);
    if (!reader) return false;
    if (reader.kind === "owner") return true;
    const named = frame as unknown as Named;
    const kind = frameKind(named);
    // A frame that is the person's own, or that no one topic scopes, was decided when it was logged: its audience is who it is for.
    if (kind === "private" || kind === "owner") return true;
    if (kind === "access") return mayHear(reader, { kind, role: null, aboutSelf: named.personId === person });
    const topic = kind === "lane" ? this.#topicOfLaneFrame(named) : this.#topicOfTopicFrame(named);
    return mayHear(reader, { kind, role: topic === null ? null : this.role(person, topic), aboutSelf: false });
  }

  /** Whether the person may use a session lane (the relay's read, answer and send), by the lane's cockpit id. */
  mayWorkLane(person: string, laneId: string): boolean {
    const reader = this.reader(person);
    if (!reader) return false;
    if (reader.kind === "owner") return true;                                       // the owner's answer is full whichever topic it is: no roster scan
    const { topic, role } = this.lane(person, laneId);
    return rightFor(reader, role, topic === null ? "relay.unplaced" : "relay.placed") === "full";
  }

  /** Whether the person works a topic: the owner, or a member with all of it who has accepted. */
  worksTopic(person: string, topic: string): boolean { return worksTopic(this.role(person, topic)); }

  /** What a person holds, for the views that name it. */
  grantOf(person: string, topic: string): TopicGrant | null { return this.grants.get(topic, person); }

  #topicOfLaneFrame(event: Named): string | null {
    if (typeof event.topicId === "string") return event.topicId;
    return typeof event.laneId === "string" ? this.#laneTopic(event.laneId) : null;
  }

  #topicOfTopicFrame(event: Named): string | null {
    if (event.type === "thread.changed") return typeof event.threadId === "string" ? event.threadId.slice("topic:".length) : null;
    return typeof event.topicId === "string" ? event.topicId : null;
  }
}

import type Database from "better-sqlite3";
import type { Person, TopicGrant } from "@morndo/domain";
import type { Store } from "./store.ts";

/** One person's grant on one topic. */
export type Grant = { topic: string; person: string; access: TopicGrant; grantedBy: string; grantedAt: number; changedAt: number };
/** A grant with the person who holds it. */
export type Holder = { person: string; access: TopicGrant; state: Person["state"] };
/** An invitation as the cockpit lists it: the person, the topic it is for and where it stands. */
export type InvitationRow = { id: string; personId: string; topicId: string | null; invitedAt: number; withdrawnAt: number | null };

type GrantRow = { topic: string; person: string; access: TopicGrant; granted_by: string; granted_at: number; changed_at: number };

/** The rows of `topic_grants` (migration 42) and the invitations they come with. Nothing here decides who may do what: the
 * domain's rights module does, from what these rows say. */
export class GrantTables {
  readonly #store: Store;
  readonly #statements = new Map<string, Database.Statement>();

  constructor(store: Store) { this.#store = store; }

  // One prepared statement per query: an audience is asked for on every frame.
  #sql(sql: string) {
    let statement = this.#statements.get(sql);
    if (!statement) { statement = this.#store.db.prepare(sql); this.#statements.set(sql, statement); }
    return statement;
  }

  get(topic: string, person: string): TopicGrant | null {
    const row = this.#sql("SELECT access FROM topic_grants WHERE topic = ? AND person = ?").get(topic, person) as { access: TopicGrant } | undefined;
    return row?.access ?? null;
  }

  /** What a person holds, by topic: every row, `none` included. */
  of(person: string): Grant[] {
    return (this.#sql("SELECT * FROM topic_grants WHERE person = ? ORDER BY topic").all(person) as GrantRow[]).map(row => this.#grant(row));
  }

  /** Every grant on a topic with the person's state, for a person who is invited or active. */
  holders(topic: string): Holder[] {
    return this.#sql(`SELECT g.person AS person, g.access AS access, p.state AS state FROM topic_grants g JOIN people p ON p.id = g.person
      WHERE g.topic = ? AND p.state IN ('invited', 'active') ORDER BY g.person`).all(topic) as Holder[];
  }

  /** Every grant of the people who are invited or active, `none` left out. */
  held(): Grant[] {
    return (this.#sql(`SELECT g.* FROM topic_grants g JOIN people p ON p.id = g.person
      WHERE p.state IN ('invited', 'active') AND g.access <> 'none' ORDER BY g.topic, g.person`).all() as GrantRow[]).map(row => this.#grant(row));
  }

  /** Sets the grant, keeping who first gave it and when. */
  set(topic: string, person: string, access: TopicGrant, by: string, at: number): void {
    this.#sql(`INSERT INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (topic, person) DO UPDATE SET access = excluded.access, changed_at = excluded.changed_at`).run(topic, person, access, by, at, at);
  }

  /** Gives `view` where the person holds no row yet; a row that is there, of any kind, stays. True when it was given. */
  viewIfNone(topic: string, person: string, by: string, at: number): boolean {
    return this.#sql(`INSERT OR IGNORE INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at) VALUES (?, ?, 'view', ?, ?, ?)`)
      .run(topic, person, by, at, at).changes > 0;
  }

  invitation(id: string): InvitationRow | null {
    const row = this.#sql("SELECT id, person_id AS personId, topic_id AS topicId, invited_at AS invitedAt, withdrawn_at AS withdrawnAt FROM invitations WHERE id = ?").get(id);
    return (row as InvitationRow | undefined) ?? null;
  }

  /** The invitations for a topic that were not withdrawn, oldest first. */
  invitationsFor(topic: string): InvitationRow[] {
    return this.#sql(`SELECT id, person_id AS personId, topic_id AS topicId, invited_at AS invitedAt, withdrawn_at AS withdrawnAt FROM invitations
      WHERE topic_id = ? AND withdrawn_at IS NULL ORDER BY invited_at, id`).all(topic) as InvitationRow[];
  }

  /** Ends one invitation, leaving the person and their other invitations as they are. */
  withdraw(id: string, at: number): void {
    this.#sql("UPDATE invitations SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL").run(at, id);
  }

  /** Drops a person's grants, for someone who is gone. */
  clear(person: string): void {
    this.#sql("DELETE FROM topic_grants WHERE person = ?").run(person);
  }

  #grant(row: GrantRow): Grant {
    return { topic: row.topic, person: row.person, access: row.access, grantedBy: row.granted_by, grantedAt: row.granted_at, changedAt: row.changed_at };
  }
}

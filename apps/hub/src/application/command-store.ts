// The answers the cockpit's commands gave, kept per person and Idempotency-Key for a day (H3, ADR-0048). A row is `done`
// (the answer, sealed) or `placed` (a lane.file whose create is in doubt: the node it went to and what it asked, sealed, so
// a retry after a restart asks that node again). The body is kept as a keyed digest, never as a plain hash: a copy of the
// database cannot confirm a guessed ask. Nothing here knows what a command means.
import type { Store } from "../adapters/store.ts";
import { SealError, type SealContext } from "../adapters/record-seal.ts";
import { stableCommand, type Placed } from "./session-commands.ts";

export const KEEP_MS = 24 * 3_600_000;

export type CommandRow = {
  person: string; key: string; fingerprint: string; state: "placed" | "done";
  node: string | null; placed: Placed | null;
  /** The answer's status and body. Null while placed, and when the sealed answer can no longer be opened (`unreadable`). */
  status: number | null; answer: unknown; unreadable: boolean;
  at: number; expiresAt: number;
};

type Sql = {
  person: string; key: string; fingerprint: string; state: "placed" | "done"; node: string | null; placed: string | null;
  result: string | null; status: number | null; at: number; expires_at: number;
};

const ctx = (person: string, key: string, column: string): SealContext => ({ table: "cockpit_commands", row: `${person}\u0000${key}`, column });

export class CommandStore {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  /** What a key's command is compared by: the same command, whatever the order of its fields. */
  fingerprint(body: Record<string, unknown>): string {
    return this.#store.seals.hmac(stableCommand(body), "cockpit-command");
  }

  /** The row for this person's key, or null: none, or past its day (which is then gone). */
  get(person: string, key: string, now: number): CommandRow | null {
    const row = this.#store.db.prepare("SELECT * FROM cockpit_commands WHERE person = ? AND key = ?").get(person, key) as Sql | undefined;
    if (!row) return null;
    if (row.expires_at <= now) {
      this.#store.db.prepare("DELETE FROM cockpit_commands WHERE person = ? AND key = ? AND expires_at <= ?").run(person, key, now);
      return null;
    }
    let placed: Placed | null = null;
    let answer: unknown = null;
    let unreadable = false;
    try {
      if (row.placed !== null) placed = JSON.parse(this.#store.seals.open(row.placed, ctx(person, key, "placed"))) as Placed;
      if (row.result !== null) answer = JSON.parse(this.#store.seals.open(row.result, ctx(person, key, "result"))) as unknown;
    } catch (e) {
      if (!(e instanceof SealError)) throw e;
      unreadable = true;
      placed = null;
    }
    return { person, key, fingerprint: row.fingerprint, state: row.state, node: row.node, placed, status: row.status, answer, unreadable, at: row.at, expiresAt: row.expires_at };
  }

  /** A create is in doubt: remember where it went and what it asked. A later place for the same key replaces it. */
  place(o: { person: string; key: string; body: Record<string, unknown>; placed: Placed; at: number }): void {
    const { person, key } = o;
    this.#store.db.prepare(`INSERT INTO cockpit_commands (person, key, fingerprint, state, node, placed, result, status, at, expires_at)
      VALUES (?, ?, ?, 'placed', ?, ?, NULL, NULL, ?, ?)
      ON CONFLICT(person, key) DO UPDATE SET fingerprint = excluded.fingerprint, state = 'placed', node = excluded.node, placed = excluded.placed,
        result = NULL, status = NULL`)
      .run(person, key, this.fingerprint(o.body), o.placed.node, this.#store.seals.seal(JSON.stringify(o.placed), ctx(person, key, "placed")), o.at, o.at + KEEP_MS);
  }

  /** The create is settled without an answer (the node never had it): the key is free again. */
  clearPlaced(person: string, key: string): void {
    this.#store.db.prepare("DELETE FROM cockpit_commands WHERE person = ? AND key = ? AND state = 'placed'").run(person, key);
  }

  /** The command was carried out: its answer is what a repeat of the key gets, for a day. */
  finish(o: { person: string; key: string; body: Record<string, unknown>; status: number; answer: unknown; at: number }): void {
    const { person, key } = o;
    this.#store.db.prepare(`INSERT INTO cockpit_commands (person, key, fingerprint, state, node, placed, result, status, at, expires_at)
      VALUES (?, ?, ?, 'done', NULL, NULL, ?, ?, ?, ?)
      ON CONFLICT(person, key) DO UPDATE SET fingerprint = excluded.fingerprint, state = 'done', node = NULL, placed = NULL,
        result = excluded.result, status = excluded.status, at = excluded.at, expires_at = excluded.expires_at`)
      .run(person, key, this.fingerprint(o.body), this.#store.seals.seal(JSON.stringify(o.answer), ctx(person, key, "result")), o.status, o.at, o.at + KEEP_MS);
  }

  /** Drops what is past its day. The count is what went. */
  sweep(now: number): number {
    return this.#store.db.prepare("DELETE FROM cockpit_commands WHERE expires_at <= ?").run(now).changes;
  }
}

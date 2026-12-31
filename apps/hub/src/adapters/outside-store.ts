import { createHash, randomUUID } from "node:crypto";
import type { OutsideMessage } from "@morndo/domain";
import type { AgentToken, Store } from "./store.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const OUTSIDE_HISTORY_MS = 7 * DAY;
export const OUTSIDE_KEEP_MS = 30 * DAY;

const UNCONFIRMED = "outside.unconfirmed";
type Level = OutsideMessage["level"];
export type OutsideBody = { text: string; from: string; level: Level; key?: string };
type Receipt = { id: string; level: Level; because?: "too_many_now" };
type Stored = { id: string; at: number; level: Level; because: Receipt["because"] | null; body: string };
type Digest = { id: string; lane: string; body: string; target: string };
type Admission = { ok: true; receipt: Receipt } | { ok: false; error: "key_conflict" | "too_many_waiting" };

const messageContext = (id: string) => ({ table: "outside_messages", row: id, column: "body" });
const digestContext = (id: string) => ({ table: "outside_digest", row: id, column: "body" });
const receipt = ({ id, level, because }: Pick<Stored, "id" | "level" | "because">): Receipt =>
  ({ id, level, ...(because === "too_many_now" ? { because } : {}) });

export class OutsideStore {
  #store: Store;

  constructor(store: Store) { this.#store = store; }

  admit({ id: token, name: via }: Pick<AgentToken, "id" | "name">, input: OutsideBody, now: number): Admission {
    const { db, seals } = this.#store;
    return db.transaction((): Admission => {
      const keyHash = input.key === undefined ? null : createHash("sha256").update(input.key).digest("hex");
      if (keyHash !== null) {
        const first = db.prepare("SELECT * FROM outside_messages WHERE token_id = ? AND key_hash = ? AND at > ? ORDER BY at DESC, rowid DESC LIMIT 1")
          .get(token, keyHash, now - OUTSIDE_HISTORY_MS) as Stored | undefined;
        if (first) return this.#open(first).text === input.text
          ? { ok: true, receipt: receipt(first) } : { ok: false, error: "key_conflict" };
      }
      const { waiting, urgent } = db.prepare(`SELECT count(*) FILTER (WHERE state != 'history' AND at > ?) AS waiting,
        count(*) FILTER (WHERE level = 'now' AND at > ?) AS urgent FROM outside_messages WHERE token_id = ? AND at > ?`)
        .get(now - OUTSIDE_KEEP_MS, now - HOUR, token, now - OUTSIDE_KEEP_MS) as { waiting: number; urgent: number };
      if (waiting >= 100) return { ok: false, error: "too_many_waiting" };
      const because = input.level === "now" && urgent >= 6 ? "too_many_now" : null;
      const level = because ? "later" : input.level;
      const id = randomUUID();
      const body = seals.seal(JSON.stringify({ text: input.text, from: input.from, via }), messageContext(id));
      db.prepare("INSERT INTO outside_messages (id, token_id, at, level, because, key_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, token, now, level, because, keyHash, body);
      return { ok: true, receipt: receipt({ id, level, because }) };
    }).immediate();
  }

  history(now: number): OutsideMessage[] {
    return (this.#store.db.prepare("SELECT * FROM outside_messages WHERE at > ? ORDER BY at DESC, rowid DESC")
      .all(now - OUTSIDE_HISTORY_MS) as Stored[]).map(r => this.#open(r));
  }

  message(id: string, now: number): OutsideMessage | null {
    const row = this.#store.db.prepare("SELECT * FROM outside_messages WHERE id = ? AND at > ?")
      .get(id, now - OUTSIDE_HISTORY_MS) as Stored | undefined;
    return row ? this.#open(row) : null;
  }

  #open(row: Stored): OutsideMessage {
    const { text, from, via } = JSON.parse(this.#store.seals.open(row.body, messageContext(row.id))) as Pick<OutsideMessage, "text" | "from" | "via">;
    return { id: row.id, at: row.at, level: row.level, text, from, via };
  }

  // Snapshot once. A restart retries the same sealed text, id and lane, even when more mail has come in.
  next(now: number, due: number, lane: string, format: (items: OutsideMessage[], count: number, unconfirmed: number) => string) {
    const { db, seals } = this.#store;
    return db.transaction(() => {
      const pending = db.prepare("SELECT id, lane, body, target FROM outside_digest WHERE slot = 1").get() as Digest | undefined;
      if (pending) {
        const { id, lane, body, target } = pending;
        return { id, lane, text: seals.open(body, digestContext(id)), target };
      }
      const { count, urgent, oldest } = db.prepare(`SELECT count(*) AS count, count(*) FILTER (WHERE level = 'now') AS urgent,
        min(at) AS oldest FROM outside_messages WHERE state = 'waiting'`).get() as { count: number; urgent: number; oldest: number | null };
      if (oldest === null || (urgent === 0 && oldest > due)) return null;
      const rows = db.prepare("SELECT * FROM outside_messages WHERE state = 'waiting' ORDER BY level DESC, at, rowid LIMIT 10").all() as Stored[];
      const text = format(rows.map(r => this.#open(r)), count, this.#store.setting<number>(UNCONFIRMED) ?? 0);
      const id = `outside:${randomUUID()}`;
      const body = seals.seal(text, digestContext(id));
      db.prepare("INSERT INTO outside_digest (slot, id, lane, oldest_at, message_count, body) VALUES (1, ?, ?, ?, ?, ?)").run(id, lane, oldest, count, body);
      db.prepare("UPDATE outside_messages SET state = 'batched' WHERE state = 'waiting'").run();
      return { id, lane, text, target: "unbound" };
    }).immediate();
  }

  bind(id: string, target: string, now: number): void {
    this.#store.db.prepare("UPDATE outside_digest SET target = ?, bound_at = ? WHERE id = ? AND target = 'unbound'").run(target, now, id);
  }

  release(id: string, target: string): void {
    this.#store.db.prepare("UPDATE outside_digest SET target = 'unbound', bound_at = NULL WHERE id = ? AND target = ?").run(id, target);
  }

  finish(id: string): void {
    const { db } = this.#store;
    db.transaction(() => {
      if (db.prepare("DELETE FROM outside_digest WHERE id = ?").run(id).changes > 0) {
        db.prepare("UPDATE outside_messages SET state = 'history' WHERE state = 'batched'").run();
        // This digest carried every outstanding retirement. An older receipt cannot clear a newer warning.
        if (this.#store.setting<number>(UNCONFIRMED)) this.#store.saveSetting(UNCONFIRMED, 0);
      }
    }).immediate();
  }

  prune(now: number, replayMs: number): number {
    const { db } = this.#store;
    return db.transaction(() => {
      db.prepare("DELETE FROM outside_messages WHERE at <= ?").run(now - OUTSIDE_KEEP_MS);
      // The fleet may have forgotten an old attempted id. Keep the warning for the next digest.
      const retired = db.prepare("DELETE FROM outside_digest WHERE oldest_at <= ? OR bound_at <= ? RETURNING message_count")
        .get(now - OUTSIDE_KEEP_MS, now - replayMs) as { message_count: number } | undefined;
      if (!retired) return 0;
      db.prepare("UPDATE outside_messages SET state = 'history' WHERE state = 'batched'").run();
      this.#store.saveSetting(UNCONFIRMED, (this.#store.setting<number>(UNCONFIRMED) ?? 0) + retired.message_count);
      return retired.message_count;
    }).immediate();
  }
}

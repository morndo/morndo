import { randomUUID } from "node:crypto";
import type { OutsideMessage } from "@morndo/domain";
import { SealError, type SealContext } from "./record-seal.ts";
import type { AgentToken, Store } from "./store.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const OUTSIDE_HISTORY_MS = 7 * DAY;
export const OUTSIDE_KEEP_MS = 30 * DAY;

const UNCONFIRMED = "outside.unconfirmed";
const LAST_HANDOFF = "outside.last_handoff";
const UNREADABLE = "This text can't be read any more.";
type Level = OutsideMessage["level"];
export type OutsideBody = { text: string; from?: string; level: Level; key?: string };
type Receipt = { id: string; level: Level; because?: "too_many_now" };
type Stored = { id: string; at: number; level: Level; because: Receipt["because"] | null; body: string };
type Digest = { id: string; lane: string; text: string; target: string; boundAt: number | null };
type StoredDigest = Omit<Digest, "text" | "boundAt"> & { body: string; oldest_at: number; bound_at: number | null; message_count: number };
type Words = Pick<OutsideMessage, "text" | "from" | "via">;
type Format = (items: OutsideMessage[], count: number, unconfirmed: number) => string;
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
      const key = input.key;
      const keyHash = key === undefined ? null : seals.hmac(key, "outside-key");
      if (key !== undefined) {
        // A post letter remains eligible for retry for the full lifetime of its local history.
        const keep = /^letter:(?:[\da-f]{16}|[\da-f]{48}):(?:[1-9]\d*|discard|notice|filing|external)$/i.test(key) ? OUTSIDE_KEEP_MS : OUTSIDE_HISTORY_MS;
        const first = db.prepare("SELECT * FROM outside_messages WHERE token_id = ? AND key_hash = ? AND at > ? ORDER BY at DESC, rowid DESC LIMIT 1")
          .get(token, keyHash, now - keep) as Stored | undefined;
        if (first) return this.#words(first)?.text === input.text
          ? { ok: true, receipt: receipt(first) } : { ok: false, error: "key_conflict" };
      }
      const { waiting, urgent } = db.prepare(`SELECT count(*) FILTER (WHERE state != 'history' AND at > ?) AS waiting,
        count(*) FILTER (WHERE level = 'now' AND at > ?) AS urgent FROM outside_messages WHERE token_id = ? AND at > ?`)
        .get(now - OUTSIDE_KEEP_MS, now - HOUR, token, now - OUTSIDE_KEEP_MS) as { waiting: number; urgent: number };
      if (waiting >= 100) return { ok: false, error: "too_many_waiting" };
      const because = input.level === "now" && urgent >= 6 ? "too_many_now" : null;
      const level = because ? "later" : input.level;
      const id = randomUUID();
      const body = seals.seal(JSON.stringify({ text: input.text, from: input.from ?? via, via }), messageContext(id));
      db.prepare("INSERT INTO outside_messages (id, token_id, at, level, because, key_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, token, now, level, because, keyHash, body);
      return { ok: true, receipt: receipt({ id, level, because }) };
    }).immediate();
  }

  history(now: number): OutsideMessage[] {
    const since = now - OUTSIDE_HISTORY_MS;
    return (this.#store.db.prepare(`SELECT * FROM outside_messages WHERE (at > ? OR retired_at > ?) AND at > ?
      ORDER BY at DESC, rowid DESC`).all(since, since, now - OUTSIDE_KEEP_MS) as Stored[]).map(r => this.#open(r));
  }

  message(id: string, now: number): OutsideMessage | null {
    const since = now - OUTSIDE_HISTORY_MS;
    const row = this.#store.db.prepare("SELECT * FROM outside_messages WHERE id = ? AND (at > ? OR retired_at > ?) AND at > ?")
      .get(id, since, since, now - OUTSIDE_KEEP_MS) as Stored | undefined;
    return row ? this.#open(row) : null;
  }

  #read(body: string, context: SealContext): string | null {
    try { return this.#store.seals.open(body, context); }
    catch (e) { if (e instanceof SealError) return null; throw e; }
  }

  #words(row: Stored): Words | null {
    const text = this.#read(row.body, messageContext(row.id));
    if (text === null) return null;
    try {
      const words = JSON.parse(text) as Partial<Words> | null;
      if (typeof words?.text === "string" && typeof words.from === "string" && typeof words.via === "string")
        return { text: words.text, from: words.from, via: words.via };
      return null;
    } catch (e) {
      if (e instanceof SyntaxError) return null;
      throw e;
    }
  }

  #open(row: Stored): OutsideMessage {
    const words = this.#words(row) ?? { text: UNREADABLE, from: "unknown sender", via: "unknown sender" };
    return { id: row.id, at: row.at, level: row.level, ...words };
  }

  // Snapshot once. A restart retries the same sealed text, id and lane, even when more mail has come in.
  next(now: number, due: number, replayBefore: number, lane: string, format: Format | null): { digest: Digest | null; retired: number | null } {
    const { db, seals } = this.#store;
    return db.transaction(() => {
      const oldestKept = now - OUTSIDE_KEEP_MS;
      db.prepare("DELETE FROM outside_messages WHERE at <= ?").run(oldestKept);
      const pending = db.prepare("SELECT * FROM outside_digest WHERE slot = 1").get() as StoredDigest | undefined;
      let retired: number | null = null;
      if (pending) {
        const { id, lane: originalLane, body, target, oldest_at, bound_at } = pending;
        const expired = oldest_at <= oldestKept || (bound_at !== null && bound_at <= replayBefore);
        const text = expired ? null : this.#read(body, digestContext(id));
        if (text !== null) return { digest: format ? { id, lane: originalLane, text, target, boundAt: bound_at } : null, retired };
        retired = this.#retire(id, now);
      }
      if (!format) return { digest: null, retired };
      const unconfirmed = this.#store.setting<number>(UNCONFIRMED) ?? 0;
      const { count, urgent, oldest } = db.prepare(`SELECT count(*) AS count, count(*) FILTER (WHERE level = 'now') AS urgent,
        min(at) AS oldest FROM outside_messages WHERE state = 'waiting'`).get() as { count: number; urgent: number; oldest: number | null };
      const regularDue = unconfirmed > 0 || (oldest !== null && oldest <= due);
      const lastHandoff = this.#store.setting<number>(LAST_HANDOFF);
      const paced = lastHandoff !== null && lastHandoff > due;
      if (urgent === 0 && (!regularDue || paced)) return { digest: null, retired };
      const rows = db.prepare("SELECT * FROM outside_messages WHERE state = 'waiting' ORDER BY level DESC, at, rowid LIMIT 10").all() as Stored[];
      const text = format(rows.map(r => this.#open(r)), count, unconfirmed);
      const id = `outside:${randomUUID()}`;
      const body = seals.seal(text, digestContext(id));
      db.prepare("INSERT INTO outside_digest (slot, id, lane, oldest_at, message_count, body) VALUES (1, ?, ?, ?, ?, ?)").run(id, lane, oldest ?? now, count, body);
      db.prepare("UPDATE outside_messages SET state = 'batched' WHERE state = 'waiting'").run();
      return { digest: { id, lane, text, target: "unbound", boundAt: null }, retired };
    }).immediate();
  }

  bind(id: string, target: string, now: number): void {
    const { db } = this.#store;
    db.transaction(() => {
      const bound = db.prepare("UPDATE outside_digest SET target = ?, bound_at = ? WHERE id = ? AND target = 'unbound'")
        .run(target, now, id);
      // Remember the handoff before the reply, even if the fleet takes the digest and the hub stops.
      if (bound.changes > 0) this.#store.saveSetting(LAST_HANDOFF, now);
    }).immediate();
  }

  release(id: string, target: string): void {
    this.#store.db.prepare("UPDATE outside_digest SET target = 'unbound', bound_at = NULL WHERE id = ? AND target = ?").run(id, target);
  }

  retire(id: string, now: number): number | null {
    return this.#store.db.transaction(() => this.#retire(id, now)).immediate();
  }

  #retire(id: string, now: number): number | null {
    const { db } = this.#store;
    const row = db.prepare("DELETE FROM outside_digest WHERE id = ? RETURNING message_count")
      .get(id) as Pick<StoredDigest, "message_count"> | undefined;
    if (!row) return null;
    // These messages leave the queue, and history keeps the ones the warning points to.
    db.prepare("UPDATE outside_messages SET state = 'history', retired_at = ? WHERE state = 'batched'").run(now);
    this.#store.saveSetting(UNCONFIRMED, (this.#store.setting<number>(UNCONFIRMED) ?? 0) + row.message_count);
    return row.message_count;
  }

  finish(id: string): void {
    const { db } = this.#store;
    db.transaction(() => {
      if (db.prepare("DELETE FROM outside_digest WHERE id = ?").run(id).changes > 0) {
        db.prepare("UPDATE outside_messages SET state = 'history' WHERE state = 'batched'").run();
        // A receipt settles the outstanding warning and restores the ordinary 20-minute message deadline.
        this.#store.deleteSetting(UNCONFIRMED);
        this.#store.deleteSetting(LAST_HANDOFF);
      }
    }).immediate();
  }
}

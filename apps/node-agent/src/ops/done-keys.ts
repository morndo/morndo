// Done keys in two phases (spec §5.3, "Idempotency"; ADR-0012 decision 7). `started` is committed before a side effect
// and `done` with its outcome after it, in the agent database. `started` is the one commit there synced to the disk
// (an ordinary NORMAL commit, then the WAL's sync off the event loop, db/wal-sync.ts; the database otherwise runs
// NORMAL, db/open.ts, spec §16.4): it alone must outlive a power loss, a crash of the machine or a disk that fails
// while the machine runs on, because a client may retry to another pane than the first attempt typed into (the hub's
// answers to the manager go by name), where no expectation check can tell. If the disk can't take it, the sync throws
// and nothing is typed (executor.ts). A lost `done` leaves `started`, so a repeat stays uncertain. A refusal before any side effect deletes the key, so a retry acts as if the first attempt
// never came. A repeat of a done key gets the stored outcome; of a started key, `uncertain`; of a key whose hash differs
// (other effect-determining arguments), `uncertain` too: that key's op may have run. The hash covers only what decides
// the effect (EFFECT_FIELDS), never `expect`, so a retry with a refreshed expectation is the same request. Keys are kept
// 7 days (LIMITS.doneKeyTtlMs). Disabled (the test hook noDoneKeys), nothing is recorded or consulted: a repeat acts
// again, the negative control for what the keys prevent.
// The store sequence (spec §5.3; final review I2): the database counts the keyed ops it has started (table store_seq),
// one more in the same transaction that commits each `started`, so the count can never say a `started` was written that
// isn't there, nor miss one that is. It is never lowered here; only a database put back from an older copy goes back.
// Every answer carries it (agent.ts), so the hub can tell such a database from the one its send went to, even when the
// copy kept the store id (cp over the file in place, a VM snapshot). `#seq` is raised only once the sync has made the
// `started` durable, so no answer counts one that a power loss could take back; two starts may finish their syncs out
// of order, so it takes the max.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { LIMITS, type OpName } from "@morndo/protocol";
import { durableSyncOf, type WalSync } from "../db/wal-sync.ts";

export type Prior = { state: "none" } | { state: "started" } | { state: "done"; outcome: unknown } | { state: "mismatch" };
export type KeyStatus = { state: "unknown" } | { state: "started" } | { state: "done"; outcome: unknown };

// JSON with object keys sorted at every level, so the same arguments hash alike however a client ordered them.
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

// What decides each keyed op's effect (plan Contracts, "Behaviour the agent and the fleet agree on"). Never `expect`, a
// timeout or the request id.
export const EFFECT_FIELDS: { readonly [O in OpName]?: readonly string[] } = {
  "pane.send": ["workerId", "text"],
  "lane.start": ["name", "cwd", "account", "resume", "prompt", "permissionMode"],
  "lane.stop": ["name", "workerId", "mode"],
  "worktree.add": ["repo", "name", "base"],
  "file.put": ["upload", "offset"],
  "job.notice": ["id", "lane", "text"],
  "memory.sync": ["version", "part"],
  "connections.priority": ["version", "mode", "order"],
  "connections.role": ["version", "role", "override", "order", "picks", "action"],
  "connections.revoke": ["version", "name"],
  "connections.narrow": ["version", "name", "action", "budget", "deny"],
  "signin.start": ["id", "runtime", "account", "create"],
  "session.create": ["as", "title", "cwd", "engine", "account", "model", "effort", "permissionMode", "prompt", "resume"],
  "session.send": ["sessionId", "text"],
  "session.answer": ["sessionId", "actionId", "answer"],
  "session.interrupt": ["sessionId"],
  "session.stop": ["sessionId", "force"],
  "session.restart": ["sessionId"],
  "session.remove": ["sessionId", "release"],
  "session.setModel": ["sessionId", "model"],
  "session.setPermissionMode": ["sessionId", "mode"],
};

export const argsHash = (op: string, args: unknown): string => {
  const fields = EFFECT_FIELDS[op as OpName];
  const all = (args !== null && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const picked = fields ? Object.fromEntries(fields.map(f => [f, all[f]])) : args;
  return createHash("sha256").update(`${op}\n${stableJson(picked)}`).digest("hex");
};

type Row = { hash: string; state: "started" | "done"; outcome: string | null };

export class DoneKeys {
  #db: Database.Database;
  #now: () => number;
  #disabled: boolean;
  #sync: WalSync;
  #seq: number;                                             // store_seq as last made durable (this agent is its only writer)

  constructor(db: Database.Database, now: () => number = Date.now, o: { disabled?: boolean; walSync?: WalSync } = {}) {
    this.#db = db;
    this.#now = now;
    this.#disabled = o.disabled === true;
    this.#sync = o.walSync ?? durableSyncOf(db);
    this.#seq = (db.prepare("SELECT seq FROM store_seq WHERE one = 1").get() as { seq: number } | undefined)?.seq ?? 0;
  }

  // The store sequence now: how many keyed ops this database has started. Every answer carries it.
  seq(): number { return this.#seq; }

  #row(key: string): Row | undefined {
    if (this.#disabled) return undefined;
    return this.#db.prepare("SELECT hash, state, outcome FROM done_keys WHERE key = ?").get(key) as Row | undefined;
  }

  lookup(key: string, hash: string): Prior {
    const r = this.#row(key);
    if (!r) return { state: "none" };
    if (r.hash !== hash) return { state: "mismatch" };
    if (r.state === "started") return { state: "started" };
    return { state: "done", outcome: r.outcome === null ? null : JSON.parse(r.outcome) as unknown };
  }

  // Phase 1, committed and then synced to the disk before the side effect, with the store sequence one higher in the
  // same transaction. False if the key appeared meanwhile (then the caller answers uncertain, and the sequence is
  // unchanged). A sync that fails takes the `started` row back and throws: the executor answers internal, executed
  // "no", as it does when the commit itself throws, and a retry starts again.
  async start(key: string, hash: string): Promise<boolean> {
    if (this.#disabled) return true;
    if (this.#db.inTransaction) throw new Error("start() commits on its own; it can't be nested in another transaction");
    const seq = this.#db.transaction((): number | null => {
      const fresh = this.#db.prepare("INSERT INTO done_keys (key, hash, state, at) VALUES (?, ?, 'started', ?) ON CONFLICT(key) DO NOTHING")
        .run(key, hash, this.#now()).changes === 1;
      if (!fresh) return null;
      return (this.#db.prepare("UPDATE store_seq SET seq = seq + 1 WHERE one = 1 RETURNING seq").get() as { seq: number }).seq;
    })();
    if (seq === null) return false;                         // another attempt's row: not this call's to sync or take back
    try { await this.#sync(); }
    catch (e) {
      // This call's row is not durable, so it must not stand: a retry would read it and stay uncertain for ever.
      try { this.release(key); } catch { /* the original error stands */ }
      throw e;
    }
    this.#seq = Math.max(this.#seq, seq);                   // only once the sync has made it durable
    return true;
  }

  // Phase 2, after the side effect.
  finish(key: string, outcome: unknown): void {
    if (this.#disabled) return;
    this.#db.prepare("UPDATE done_keys SET state = 'done', outcome = ?, at = ? WHERE key = ?").run(JSON.stringify(outcome), this.#now(), key);
  }

  // A refusal before any side effect: as if the key never came.
  release(key: string): void {
    if (this.#disabled) return;
    this.#db.prepare("DELETE FROM done_keys WHERE key = ? AND state = 'started'").run(key);
  }

  // When a started key was written, so a repeat can settle it once a short wait has passed.
  startedAt(key: string): number | null {
    if (this.#disabled) return null;
    const r = this.#db.prepare("SELECT state, at FROM done_keys WHERE key = ?").get(key) as { state: string; at: number } | undefined;
    return r?.state === "started" ? r.at : null;
  }

  status(key: string): KeyStatus {
    const r = this.#row(key);
    if (!r) return { state: "unknown" };
    if (r.state === "started") return { state: "started" };
    return { state: "done", outcome: r.outcome === null ? null : JSON.parse(r.outcome) as unknown };
  }

  prune(): number {
    return this.#db.prepare("DELETE FROM done_keys WHERE at < ?").run(this.#now() - LIMITS.doneKeyTtlMs).changes;
  }
}

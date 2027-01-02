// Proof of work (board_proofs, migration 28) landing on top of usage detection (migrations 26 and 27). Both ancestors
// claimed 26; usage keeps 26 and 27 and board_proofs takes 28. Every way a database can reach the combined schema must
// end at the same shape with its rows kept: from the release before both (25), from the usage stack alone (27), and
// from nothing. T-430 slice 1 (unbound-reading counters on agent_tokens) comes after both as 29: a database at 28
// with board_proofs, and one at 27, both reach it with their rows kept. 30 adds the Mac app's endpoint columns on
// top of that, and 31 adds the Mac's install id. Real SQLite files in a temp dir, synthetic names.
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, SCHEMA_VERSION, migrate } from "../src/adapters/migrations.ts";
import { Store } from "../src/adapters/store.ts";

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "morndo-proofs-usage-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const version = (db: Database.Database) => db.pragma("user_version", { simple: true }) as number;
const upTo = (n: number) => MIGRATIONS.filter(m => m.version <= n);
// Every object's own SQL, so a missing column or index shows, not only a missing table.
const shape = (db: Database.Database) =>
  (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; sql: string | null }[])
    .map(r => `${r.type} ${r.name}: ${(r.sql ?? "").replace(/\s+/g, " ")}`);
const floor = (db: Database.Database) => db.prepare("SELECT * FROM _morndo_schema").all();

describe("board_proofs (28) on top of usage (26, 27)", () => {
  it("the migration list runs from 1 through the current version without gaps or reused numbers", () => {
    expect(MIGRATIONS.map(m => m.version)).toEqual(Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
    expect(MIGRATIONS.find(m => m.version === 26)?.name).toMatch(/^usage \(S2\)/);
    expect(MIGRATIONS.find(m => m.version === 27)?.name).toMatch(/^usage \(S3\)/);
    expect(MIGRATIONS.find(m => m.version === 28)?.name).toMatch(/^board_proofs/);
    expect(MIGRATIONS.find(m => m.version === 29)?.name).toMatch(/^usage \(T-430/);
    expect(MIGRATIONS.find(m => m.version === 30)?.name).toMatch(/^app devices/);
    expect(MIGRATIONS.find(m => m.version === 31)?.name).toMatch(/^app install id/);
    expect(MIGRATIONS.find(m => m.version === 32)?.name).toMatch(/^manager deliveries/);
    expect(MIGRATIONS.find(m => m.version === 33)?.name).toMatch(/^manager deliveries/);
    expect(MIGRATIONS.find(m => m.version === 34)).toMatchObject({ name: expect.stringMatching(/^cockpit page comments/), compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 35)?.compat).toBe("additive");
    expect(MIGRATIONS.find(m => m.version === 36)?.name).toMatch(/^the record/);
    expect(MIGRATIONS.find(m => m.version === 37)).toMatchObject({ name: expect.stringMatching(/^cockpit commands/), compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 38)).toMatchObject({ name: "topics and their module", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 39)).toMatchObject({ name: "preferences: per person, device and module; pins; recent pages", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 40)).toMatchObject({ name: "people: persons, invitations, and whose each device is", compat: "breaking" });
    expect(MIGRATIONS.find(m => m.version === 41)).toMatchObject({ name: "lanes as records: topic, lead, what was asked", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 42)).toMatchObject({ name: "topic access: grants per person and topic", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 45)).toMatchObject({ name: "closed cockpit lanes by roster id", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 46)).toMatchObject({ name: "session lane states observed by the hub", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 47)).toMatchObject({ name: "answers taken back (E15)", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 52)).toMatchObject({ name: "outside messages and their pending digest", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 53)).toMatchObject({ name: "agent-written cockpit pages", compat: "additive" });
    expect(MIGRATIONS.find(m => m.version === 54)).toMatchObject({ name: "versioned overview sheets", compat: "additive" });
  });

  it("a database at 25 migrates to the current schema and keeps its rows", () => {
    const db = new Database(join(tempDir(), "morndo.db"));
    migrate(db, upTo(25));
    db.prepare("INSERT INTO board_merges (key, repo, sha, at, by) VALUES ('T-1', 'o/r', 'abc1234', 5, 'lane-a')").run();
    expect(version(db)).toBe(25);
    expect(migrate(db)).toEqual({ from: 25, to: SCHEMA_VERSION });
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT key, sha FROM board_merges").all()).toEqual([{ key: "T-1", sha: "abc1234" }]);
    for (const t of ["usage_sources", "usage_notices", "usage_watch", "usage_seats", "lane_accounts", "usage_pool_seats", "board_proofs"]) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t).toBeDefined();
    }
    expect((db.prepare("PRAGMA table_info(agent_tokens)").all() as { name: string }[]).map(c => c.name)).toContain("scopes");
    db.close();
  });

  it("a database written by the usage stack alone (27) migrates to the current schema and keeps its usage rows", () => {
    const db = new Database(join(tempDir(), "morndo.db"));
    migrate(db, upTo(27));
    db.prepare("INSERT INTO usage_seats (account, body) VALUES ('acct-a', '{\"plan\":\"x\"}')").run();
    db.prepare("INSERT INTO lane_accounts (node, lane, account, at, source) VALUES ('n1', 'lane-a', 'acct-a', 7, 'start')").run();
    db.prepare("INSERT INTO agent_tokens (id, name, role, secret_hash, scopes, created_at) VALUES ('t1', 'pool', 'worker', 'h1', 'usage-pool', 1)").run();
    expect(version(db)).toBe(27);
    expect(migrate(db)).toEqual({ from: 27, to: SCHEMA_VERSION });
    expect(db.prepare("SELECT account, body FROM usage_seats").all()).toEqual([{ account: "acct-a", body: "{\"plan\":\"x\"}" }]);
    expect(db.prepare("SELECT lane, source FROM lane_accounts").all()).toEqual([{ lane: "lane-a", source: "start" }]);
    expect(db.prepare("SELECT scopes FROM agent_tokens").all()).toEqual([{ scopes: "usage-pool" }]);
    expect(db.prepare("SELECT count(*) AS n FROM board_proofs").get()).toEqual({ n: 0 });
    db.close();
  });

  it("both upgrade paths and a fresh database end with the same schema and the same floor", () => {
    const fresh = new Database(join(tempDir(), "fresh.db"));
    migrate(fresh);
    const fromToday = new Database(join(tempDir(), "today.db"));
    migrate(fromToday, upTo(25));
    migrate(fromToday);
    const fromUsage = new Database(join(tempDir(), "usage.db"));
    migrate(fromUsage, upTo(27));
    migrate(fromUsage);
    expect(shape(fromToday)).toEqual(shape(fresh));
    expect(shape(fromUsage)).toEqual(shape(fresh));
    expect(floor(fromToday)).toEqual(floor(fresh));
    expect(floor(fromUsage)).toEqual(floor(fresh));
    for (const d of [fresh, fromToday, fromUsage]) d.close();
  });

  it("a database at 28 with board_proofs migrates to the current schema: its proofs and tokens stay, the counters start at 0", () => {
    const db = new Database(join(tempDir(), "morndo.db"));
    migrate(db, upTo(28));
    db.prepare("INSERT INTO board_proofs (key, brief_rev, ref, state, detail, checked_at) VALUES ('T-1', 1, 'o/r@abc1234:ci', 'pending', NULL, 100)").run();
    db.prepare("INSERT INTO agent_tokens (id, name, role, secret_hash, scopes, created_at) VALUES ('t1', 'pool', 'worker', 'h1', 'usage-pool', 1)").run();
    expect(version(db)).toBe(28);
    expect(migrate(db)).toEqual({ from: 28, to: SCHEMA_VERSION });
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT key, ref, state FROM board_proofs").all()).toEqual([{ key: "T-1", ref: "o/r@abc1234:ci", state: "pending" }]);
    expect(db.prepare("SELECT scopes, unbound_count, last_unbound_at FROM agent_tokens").all()).toEqual([{ scopes: "usage-pool", unbound_count: 0, last_unbound_at: null }]);
    expect(migrate(db)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    db.close();
  });

  it("a database at 27 migrates through 28 to the current schema, step by step and in one go, to the same schema", () => {
    const stepped = new Database(join(tempDir(), "stepped.db"));
    migrate(stepped, upTo(27));
    stepped.prepare("INSERT INTO agent_tokens (id, name, role, secret_hash, scopes, created_at) VALUES ('t1', 'lanes', 'worker', 'h1', '', 1)").run();
    expect(migrate(stepped, upTo(28))).toEqual({ from: 27, to: 28 });
    expect(version(stepped)).toBe(28);
    expect(stepped.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_proofs'").get()).toBeDefined();
    expect((stepped.prepare("PRAGMA table_info(agent_tokens)").all() as { name: string }[]).map(c => c.name)).not.toContain("unbound_count");
    expect(migrate(stepped)).toEqual({ from: 28, to: SCHEMA_VERSION });
    const oneGo = new Database(join(tempDir(), "one-go.db"));
    migrate(oneGo, upTo(27));
    migrate(oneGo);
    expect(shape(stepped)).toEqual(shape(oneGo));
    expect(floor(stepped)).toEqual(floor(oneGo));
    expect(stepped.prepare("SELECT id, unbound_count FROM agent_tokens").all()).toEqual([{ id: "t1", unbound_count: 0 }]);
    for (const d of [stepped, oneGo]) d.close();
  });

  it("the Store opens a database at 25 and one at 27 and answers proof reads on both", () => {
    for (const at of [25, 27]) {
      const dir = tempDir();
      const raw = new Database(join(dir, "morndo.db"));
      migrate(raw, upTo(at));
      raw.close();
      const store = new Store(dir);
      store.seedProofs("T-1", 1, ["o/r@abc1234:ci"], 100);
      expect(store.proofResultsOf("T-1", 1), `from ${at}`).toEqual([{ ref: "o/r@abc1234:ci", state: "pending", detail: null, checkedAt: 100 }]);
      store.db.close();
    }
  });
});

it.each([0, 53, 54])("migrates schema %i to the signed-letter floor with its rows intact", from => {
  const db = new Database(join(tempDir(), "letters.db"));
  try {
    if (from > 0) {
      migrate(db, upTo(from));
      db.prepare("INSERT INTO board_merges (key, repo, sha, at, by) VALUES ('T-1', 'o/r', 'abc1234', 5, 'lane-a')").run();
    }
    if (from === 54) db.prepare("INSERT INTO overview_sheets VALUES (3, ?)").run('{"summary":"Sample overview"}');
    expect(migrate(db)).toEqual({ from, to: 57 });
    expect(version(db)).toBe(57);
    expect(floor(db)).toEqual([{ id: 1, floor: 57 }]);
    expect(db.prepare("SELECT key FROM board_merges").all()).toEqual(from === 0 ? [] : [{ key: "T-1" }]);
    expect(db.prepare("SELECT * FROM overview_sheets").all()).toEqual(
      from === 54 ? [{ version: 3, sheet: '{"summary":"Sample overview"}' }] : [],
    );
    expect(db.prepare("PRAGMA table_info(decision_briefs)").all()).toContainEqual(
      expect.objectContaining({ name: "letter_delivery" }),
    );
    expect(() => migrate(db, upTo(56))).toThrow(expect.objectContaining({ name: "DatabaseFromFuture" }));
  } finally { db.close(); }
});

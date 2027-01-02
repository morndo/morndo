// decision_briefs must not reuse migration 18: that number is manager_deliveries on the fleet-clients line (PR #34).
// A database already at 18 has that table and must still gain decision_briefs. Numbers stay unique and contiguous.
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), "morndo-migrate-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const tables = (db: Database.Database) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(r => r.name);

describe("the decision-brief migration", () => {
  it("numbers are unique and each is one more than the one before", () => {
    const versions = MIGRATIONS.map(m => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    versions.forEach((v, i) => expect(v).toBe(i + 1));
  });

  it("a database already at 18, with manager_deliveries, gets decision_briefs", () => {
    const db = new Database(join(tempDir(), "morndo.db"));
    migrate(db, MIGRATIONS.slice(0, 17));
    db.exec(`CREATE TABLE manager_deliveries (
      delivery_id TEXT PRIMARY KEY, kind TEXT NOT NULL, endpoint_id TEXT NOT NULL,
      session_id TEXT NOT NULL, request_id TEXT NOT NULL, queued_at INTEGER NOT NULL,
      state TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    db.pragma("user_version = 18");
    expect(migrate(db)).toEqual({ from: 18, to: MIGRATIONS.length });
    expect(tables(db)).toEqual(expect.arrayContaining(["manager_deliveries", "decision_briefs", "transcriptions"]));
  });
});

it("adds Later while an older hub can still open the database", () => {
  const db = new Database(join(tempDir(), "morndo.db"));
  try {
    const older = MIGRATIONS.slice(0, 47);
    migrate(db, older);
    expect(migrate(db, MIGRATIONS.slice(0, 49))).toEqual({ from: 47, to: 49 });
    db.prepare("INSERT INTO decision_later (ask_id, version, until_at, set_at) VALUES (?, ?, ?, ?)")
      .run("ny-sample", "v123", 7_200_000, 3_600_000);
    expect(migrate(db, older)).toEqual({ from: 49, to: 49 });
    expect(db.prepare("SELECT ask_id FROM decision_later").all()).toEqual([{ ask_id: "ny-sample" }]);
  } finally { db.close(); }
});

it("adds letter receipts to a copy of the v53 store without rewriting a brief or its answer", async () => {
  const dir = tempDir();
  const old = new Database(join(dir, "v53.db"));
  const snapshot = join(dir, "hub.db");
  const saved = JSON.stringify({ at: 100, choice: { kind: "option", key: "A", label: "Approve" } });
  const brief = JSON.stringify({ topic: "Sample trays", headline: "Choose option A for the trays" });
  try {
    migrate(old, MIGRATIONS.filter(step => step.version <= 53));
    old.prepare(`INSERT INTO decision_briefs
      (id, version, asker_kind, asker_name, token_id, filed_by_kind, filed_by_name, brief, state, filed_at)
      VALUES ('d-1', 1, 'manager', 'sample', 'sample-agent', 'manager', 'sample', ?, 'settled', 99)`).run(brief);
    old.prepare("INSERT INTO decisions (escalation_id, at, body) VALUES ('d-1', 100, ?)").run(saved);
    await old.backup(snapshot);
  } finally { old.close(); }
  const db = new Database(snapshot);
  try {
    expect(migrate(db)).toEqual({ from: 53, to: 57 });
    expect(db.prepare("SELECT body FROM decisions WHERE escalation_id = 'd-1'").get()).toEqual({ body: saved });
    expect(db.prepare("SELECT brief, state, letter_delivery FROM decision_briefs WHERE id = 'd-1'").get())
      .toEqual({ brief, state: "settled", letter_delivery: null });
  } finally { db.close(); }
});

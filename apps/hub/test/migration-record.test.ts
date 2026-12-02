// The record's migration (S2): record_entries and seen_marks, additive, and what a database at the feat tip and the
// last release do with it.
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { lintMigrations } from "@morndo/service-kit";
import { MIGRATIONS, migrate, SCHEMA_VERSION } from "../src/adapters/migrations.ts";
import { Store } from "../src/adapters/store.ts";

const RECORD = MIGRATIONS.find(m => m.name.startsWith("the record"));
const FEAT_TIP = 35;                                                         // the schema at the feat tip, before the record's migration
const RELEASE = "6b00f3945b9cba38fb193dc66028253154d0faa0";               // v0.4.0
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

describe("the record's migration", () => {
  it("the record's migration is additive and lints clean", () => {
    expect(RECORD?.name).toBe("the record: lines, seen marks, sealed comment text");
    expect(RECORD?.compat).toBe("additive");
    expect(RECORD?.version).toBeLessThanOrEqual(SCHEMA_VERSION);                  // later slices add their own after it
    expect(lintMigrations(MIGRATIONS)).toEqual([]);
    const db = new Database(":memory:");
    migrate(db);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(t => t.name);
    expect(tables).toEqual(expect.arrayContaining(["record_entries", "seen_marks"]));
    db.close();
  });

  it("the last release opens a database this branch migrated", async () => {
    const fromRelease = (file: string) => execFileSync("git", ["show", `${RELEASE}:${file}`], { encoding: "utf8" });
    dir = mkdtempSync(join(tmpdir(), "morndo-release-runner-"));
    // v0.4.0's own runner and its own migration list, read from the tag (its import of the runner points at the copy).
    writeFileSync(join(dir, "migrate.ts"), fromRelease("packages/service-kit/src/migrate.ts"));
    writeFileSync(join(dir, "migrations.ts"), fromRelease("apps/hub/src/adapters/migrations.ts").replace('"@morndo/service-kit"', '"./migrate.ts"'));
    const old = await import(pathToFileURL(join(dir, "migrations.ts")).href) as { MIGRATIONS: typeof MIGRATIONS; migrate: typeof migrate };
    const known = Math.max(...old.MIGRATIONS.map(item => item.version));
    const db = new Database(":memory:");
    const through = RECORD!.version;
    expect(migrate(db, MIGRATIONS.slice(0, through))).toEqual({ from: 0, to: through });
    const before = JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());
    const floor = db.prepare("SELECT floor FROM _morndo_schema WHERE id = 1").get();
    expect(known).toBeLessThan(through);
    // This branch keeps every migration the release had, as the release wrote it: an edited old one is caught here.
    // The up functions are only turned into their source text to compare, never called, so their `this` does not matter.
    // oxlint-disable-next-line typescript/unbound-method -- source text only, never called
    expect(MIGRATIONS.slice(0, old.MIGRATIONS.length).map(item => [item.version, item.name, item.compat, String(item.up)]))
      // oxlint-disable-next-line typescript/unbound-method -- source text only, never called
      .toEqual(old.MIGRATIONS.map(item => [item.version, item.name, item.compat, String(item.up)]));
    expect(old.migrate(db)).toEqual({ from: through, to: through });
    expect(db.pragma("user_version", { simple: true })).toBe(through);
    expect(JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all())).toBe(before);   // it wrote nothing
    expect(db.prepare("SELECT floor FROM _morndo_schema WHERE id = 1").get()).toEqual(floor);
    db.close();
  });

  it("a database at the feat tip migrates with its rows kept", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-feat-tip-"));
    const old = new Database(join(dir, "morndo.db"));
    expect(migrate(old, MIGRATIONS.slice(0, FEAT_TIP))).toEqual({ from: 0, to: FEAT_TIP });
    old.prepare("INSERT INTO endpoints (id, name, credential_id, public_key, counter, transports, paired_at, paired_with) VALUES ('ep1', 'Sample phone', 'cred-1', x'00', 0, '[]', 1, 'pair-1')").run();
    old.prepare("INSERT INTO cockpit_comments (id, page_key, body) VALUES ('c-1', 'brief', ?)").run(JSON.stringify({ id: "c-1", author: { kind: "person" } }));
    old.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-1', 'c-1', ?)").run(JSON.stringify({ id: "cm-1", author: { kind: "person" }, text: "kept words" }));
    old.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at, body) VALUES ('hub:ep1:r1', 'command', 'ep1', 's1', 'r1', 1, 'queued', 1, 'kept delivery words')").run();
    old.close();
    const store = new Store(dir);
    try {
      expect(store.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(store.db.prepare("SELECT name FROM endpoints").all()).toEqual([{ name: "Sample phone" }]);
      expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_comments").get()).toEqual({ n: 1 });
      expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_comment_messages").get()).toEqual({ n: 1 });
      expect(store.managerDelivery("hub:ep1:r1")?.body).toBe("kept delivery words");
      expect(store.db.prepare("SELECT count(*) AS n FROM record_entries").get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });
});

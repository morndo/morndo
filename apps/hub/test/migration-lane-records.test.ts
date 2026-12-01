import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { lintMigrations, type Migration } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { Store } from "../src/adapters/store.ts";
import { expectAdditiveRollback, releaseRunner } from "./helpers/migration-rollback.ts";

const NAME = "lanes as records: topic, lead, what was asked";
const FEAT_TIP = MIGRATIONS.find(item => item.name === "people: persons, invitations, and whose each device is")!.version;

it("the lanes migration is additive, the last release opens the database, the feat tip migrates", async () => {
  const migration = MIGRATIONS.find(item => item.name === NAME);
  expect(migration?.compat).toBe("additive");
  const version = migration!.version;
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), "morndo-lanes-migration-"));
  const db = new Database(join(dir, "sample.db"));
  try {
    const release = await releaseRunner(dir);
    // Compare the migration bodies as well as their names and compatibility.
    const signature = (item: Migration) => [
      // oxlint-disable-next-line typescript/unbound-method -- read the source, without calling it
      item.version, item.name, item.compat, String(item.up),
    ];
    expect(MIGRATIONS.slice(0, release.MIGRATIONS.length).map(signature)).toEqual(release.MIGRATIONS.map(signature));
    expect(migrate(db, MIGRATIONS.slice(0, FEAT_TIP))).toEqual({ from: 0, to: FEAT_TIP });
    db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES ('sample-project', 'dev', 'project', 'Sample project', 'file', '', 0, 100, 'owner', 'person')`).run();
    const settings = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    settings.run("sample", "1");
    settings.run("cockpit:placement:window:sample-builder", JSON.stringify("sample-project"));
    settings.run("cockpit:placement:session:sample-node.session.00000000-0000-4000-8000-000000000001", JSON.stringify("sample-project"));
    const upgraded = migrate(db, MIGRATIONS.slice(0, version));
    expect(upgraded).toEqual({ from: FEAT_TIP, to: version });
    expect(expectAdditiveRollback(db, MIGRATIONS, NAME, release)).toBe(FEAT_TIP);
    expect(db.prepare("SELECT topic, module FROM lane_records").all()).toEqual([
      { topic: "sample-project", module: "dev" }, { topic: "sample-project", module: "dev" },
    ]);
    expect(db.prepare("SELECT key, value FROM settings ORDER BY key").all()).toEqual([{ key: "sample", value: "1" }]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("the rollback helper uses the release runner when a synthetic list has no breaking entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-lanes-rollback-"));
  const db = new Database(":memory:");
  try {
    const release = await releaseRunner(dir);
    const early: Migration = { version: 1, name: "sample early", compat: "additive", up: handle => handle.exec("CREATE TABLE sample (id INTEGER)") };
    const late: Migration = { version: 2, name: "sample late", compat: "additive", up: handle => handle.exec("CREATE TABLE later (id INTEGER)") };
    const migrations = [early, late];
    migrate(db, migrations);
    // Use the tag's runner with a synthetic older list whose only entry is the first one.
    let opens = 0;
    expect(expectAdditiveRollback(db, migrations, late.name, {
      MIGRATIONS: [early],
      migrate: handle => { opens += 1; return release.migrate(handle, [early]); },
    })).toBeNull();
    expect(opens).toBe(1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

const SESSION = "session:sample-node.session.00000000-0000-4000-8000-000000000001";
function openedStore(dir: string) { return new Store(dir); }

it("a placement an older build writes after the migration is folded into the lane records at the next start, and never replaces a record's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "morndo-lanes-fold-"));
  try {
    let store = openedStore(dir);
    store.db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES (?, 'dev', 'project', ?, 'file', '', 0, 100, 'owner', 'person')`).run("sample-project", "Sample project");
    store.db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES (?, 'dev', 'project', ?, 'file', '', 0, 100, 'owner', 'person')`).run("sample-reports", "Sample reports");
    store.db.prepare("INSERT INTO lane_records (identity, topic, module) VALUES ('window:sample-kept', 'sample-reports', 'dev')").run();
    store.db.prepare("INSERT INTO lane_records (identity, module) VALUES ('window:sample-bare', 'dev')").run();
    const settings = store.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    settings.run("cockpit:placement:window:sample-builder", JSON.stringify("sample-project"));
    settings.run(`cockpit:placement:${SESSION}`, JSON.stringify("sample-project"));
    settings.run("cockpit:placement:window:sample-kept", JSON.stringify("sample-project"));
    settings.run("cockpit:placement:window:sample-bare", JSON.stringify("sample-project"));
    settings.run("cockpit:placement:window:sample-gone", JSON.stringify("no-such-topic"));
    settings.run("sample", "1");
    store.close();
    store = openedStore(dir);
    expect(store.db.prepare("SELECT identity, topic FROM lane_records ORDER BY identity").all()).toEqual([
      { identity: "window:sample-bare", topic: "sample-project" },
      { identity: "window:sample-builder", topic: "sample-project" },
      { identity: "window:sample-kept", topic: "sample-reports" },
      { identity: SESSION, topic: "sample-project" },
    ]);
    expect(store.db.prepare("SELECT key FROM settings WHERE key LIKE 'cockpit:placement:%' ORDER BY key").pluck().all()).toEqual([]);
    expect(store.db.prepare("SELECT value FROM settings WHERE key = 'sample'").pluck().get()).toBe("1");
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

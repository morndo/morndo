import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { lintMigrations } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";

// v0.4.0
const RELEASE = "6b00f3945b9cba38fb193dc66028253154d0faa0";
// The feat tip this slice started from: the migration before it.
const FEAT_TIP = MIGRATIONS.find(item => item.name === "topics and their module")!.version;

it("the prefs migration is additive, the last release opens the database, the feat tip migrates", async () => {
  const migration = MIGRATIONS.find(item => item.name === "preferences: per person, device and module; pins; recent pages");
  expect(migration?.compat).toBe("additive");
  const version = migration!.version;
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const fromRelease = (file: string) => execFileSync("git", ["show", `${RELEASE}:${file}`], { encoding: "utf8" });
  const dir = mkdtempSync(join(tmpdir(), "morndo-prefs-migration-"));
  const db = new Database(join(dir, "sample.db"));
  try {
    expect(migrate(db, MIGRATIONS.slice(0, FEAT_TIP))).toEqual({ from: 0, to: FEAT_TIP });
    db.prepare("INSERT INTO settings (key, value) VALUES ('sample', '1')").run();
    db.prepare("INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind) VALUES ('web-app', 'dev', 'project', 'Web app', 'file', '', 0, 1, 'manager', 'agent')").run();
    const upgraded = migrate(db, MIGRATIONS.slice(0, version));
    expect(upgraded).toEqual({ from: FEAT_TIP, to: version });
    for (const table of ["cockpit_prefs", "cockpit_pins", "cockpit_recent"]) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    expect(db.prepare("SELECT id FROM topics").all(), "the rows of the feat tip are kept").toEqual([{ id: "web-app" }]);
    const snapshot = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const before = snapshot();
    // v0.4.0's own runner and its own migration list, read from the tag (its import of the runner points at the copy).
    const runner = join(dir, "migrate.ts");
    const oldList = join(dir, "migrations.ts");
    writeFileSync(runner, fromRelease("packages/service-kit/src/migrate.ts"));
    writeFileSync(oldList, fromRelease("apps/hub/src/adapters/migrations.ts").replace('"@morndo/service-kit"', '"./migrate.ts"'));
    const old = await import(pathToFileURL(oldList).href) as { MIGRATIONS: typeof MIGRATIONS; migrate: typeof migrate };
    const known = Math.max(...old.MIGRATIONS.map(item => item.version));
    expect(known).toBeLessThan(version);
    // This branch keeps every migration the release had, as the release wrote it: an edited old one is caught here.
    // The up functions are only turned into their source text to compare, never called, so their `this` does not matter.
    // oxlint-disable-next-line typescript/unbound-method -- source text only, never called
    expect(MIGRATIONS.slice(0, old.MIGRATIONS.length).map(item => [item.version, item.name, item.compat, String(item.up)]))
      // oxlint-disable-next-line typescript/unbound-method -- source text only, never called
      .toEqual(old.MIGRATIONS.map(item => [item.version, item.name, item.compat, String(item.up)]));
    expect(old.migrate(db)).toEqual({ from: upgraded.to, to: upgraded.to });
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'sample'").get()).toEqual({ value: "1" });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

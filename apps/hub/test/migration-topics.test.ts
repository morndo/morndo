import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { lintMigrations } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";

const RELEASE = "6b00f3945b9cba38fb193dc66028253154d0faa0";
const FEAT_TIP = MIGRATIONS.find(item => item.name === "cockpit commands: stored answers per person and key")!.version;

it("the topics migration is additive, the last release opens the database, the feat tip migrates", async () => {
  const migration = MIGRATIONS.find(item => item.name === "topics and their module");
  expect(migration?.compat).toBe("additive");
  const version = migration!.version;
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const fromRelease = (file: string) => execFileSync("git", ["show", `${RELEASE}:${file}`], { encoding: "utf8" });
  const list = fromRelease("apps/hub/src/adapters/migrations.ts");
  const known = Math.max(...[...list.matchAll(/^\s+version: (\d+),/gm)].map(match => Number(match[1])));
  const dir = mkdtempSync(join(tmpdir(), "morndo-topics-migration-"));
  const db = new Database(join(dir, "sample.db"));
  try {
    expect(migrate(db, MIGRATIONS.slice(0, FEAT_TIP))).toEqual({ from: 0, to: FEAT_TIP });
    db.prepare("INSERT INTO settings (key, value) VALUES ('sample', '1')").run();
    const upgraded = migrate(db, MIGRATIONS.slice(0, version));
    expect(upgraded).toEqual({ from: FEAT_TIP, to: version });
    expect(db.prepare("SELECT count(*) AS n FROM topics").get()).toEqual({ n: 0 });
    const snapshot = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const before = snapshot();
    const runner = join(dir, "migrate.ts");
    writeFileSync(runner, fromRelease("packages/service-kit/src/migrate.ts"));
    const old = await import(pathToFileURL(runner).href) as { migrate: typeof migrate };
    expect(known).toBeLessThan(version);
    expect(old.migrate(db, MIGRATIONS.slice(0, known))).toEqual({ from: upgraded.to, to: upgraded.to });
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT value FROM settings WHERE key = 'sample'").get()).toEqual({ value: "1" });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

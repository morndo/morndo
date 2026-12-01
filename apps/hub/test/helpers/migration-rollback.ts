import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type Database from "better-sqlite3";
import type { Migration } from "@morndo/service-kit";
import { expect } from "vitest";
import { migrate } from "../../src/adapters/migrations.ts";

type Release = { MIGRATIONS: readonly Migration[]; migrate: typeof migrate };

export async function releaseRunner(dir: string): Promise<Release> {
  const fromRelease = (file: string) => execFileSync("git", ["show", `v0.4.0:${file}`], { encoding: "utf8" });
  const list = join(dir, "migrations.ts");
  writeFileSync(join(dir, "migrate.ts"), fromRelease("packages/service-kit/src/migrate.ts"));
  writeFileSync(list, fromRelease("apps/hub/src/adapters/migrations.ts").replace('"@morndo/service-kit"', '"./migrate.ts"'));
  return await import(pathToFileURL(list).href) as Release;
}

/** H44. The earliest compatible Hub knows the last breaking migration, or is the release when the floor allows it. */
export function expectAdditiveRollback(db: Database.Database, migrations: readonly Migration[], name: string, release: Release) {
  const migration = migrations.find(item => item.name === name);
  expect(migration?.compat).toBe("additive");
  const version = migration!.version;
  const before = migrations.slice(0, version - 1);
  const floor = before.findLast(item => item.compat === "breaking");
  const snapshot = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
  const schema = snapshot();
  const unchanged = { from: version, to: version };
  if (floor && floor.version > release.MIGRATIONS.length) {
    expect(() => release.migrate(db)).toThrow(expect.objectContaining({ name: "DatabaseFromFuture" }));
    expect(migrate(db, before.slice(0, floor.version))).toEqual(unchanged);
  } else {
    expect(release.migrate(db)).toEqual(unchanged);
  }
  expect(snapshot()).toEqual(schema);
  return floor?.version ?? null;
}

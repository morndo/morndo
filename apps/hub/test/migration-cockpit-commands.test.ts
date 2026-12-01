// The cockpit commands migration (S3): the table of stored answers, per person and key. Additive: the last release opens a
// database this branch migrated and ignores the table, and a database at the feat tip the slice started from migrates with
// its rows kept. The migration is found by name; its number is the coordinator's (H45).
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

const NAME = "cockpit commands: stored answers per person and key";
const COMMANDS = MIGRATIONS.find(m => m.name === NAME);
const RELEASE = "6b00f3945b9cba38fb193dc66028253154d0faa0";               // v0.4.0
let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

describe("the cockpit commands migration", () => {
  it("the cockpit commands migration is additive and lints clean", () => {
    expect(COMMANDS?.name).toBe(NAME);
    expect(COMMANDS?.compat).toBe("additive");
    expect(lintMigrations(MIGRATIONS)).toEqual([]);
    const db = new Database(":memory:");
    migrate(db);
    const columns = (db.prepare("SELECT name FROM pragma_table_info('cockpit_commands')").all() as { name: string }[]).map(c => c.name);
    expect(columns).toEqual(expect.arrayContaining(["person", "key", "fingerprint", "state", "node", "result", "status", "at", "expires_at"]));
    expect(db.prepare("SELECT count(*) AS n FROM pragma_index_list('cockpit_commands')").get()).toMatchObject({ n: expect.any(Number) });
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
    const through = COMMANDS!.version;
    expect(migrate(db, MIGRATIONS.slice(0, through))).toEqual({ from: 0, to: through });
    db.prepare("INSERT INTO cockpit_commands (person, key, fingerprint, state, at, expires_at) VALUES ('owner', 'k1', 'f', 'done', 1, 2)").run();
    const before = JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());
    const floor = db.prepare("SELECT floor FROM _morndo_schema WHERE id = 1").get();
    expect(known).toBeLessThan(MIGRATIONS.indexOf(COMMANDS!) + 1);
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
    expect(db.prepare("SELECT count(*) AS n FROM cockpit_commands").get()).toEqual({ n: 1 });                            // and kept the rows
    db.close();
  });

  it("a database at the feat tip migrates with its rows kept", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-feat-tip-"));
    const tip = MIGRATIONS.indexOf(COMMANDS!);                              // the schema the slice started from: everything before it
    expect(tip).toBeGreaterThan(0);
    const old = new Database(join(dir, "morndo.db"));
    expect(migrate(old, MIGRATIONS.slice(0, tip))).toEqual({ from: 0, to: tip });
    old.prepare("INSERT INTO endpoints (id, name, credential_id, public_key, counter, transports, paired_at, paired_with) VALUES ('ep1', 'Sample phone', 'cred-1', x'00', 0, '[]', 1, 'pair-1')").run();
    old.prepare("INSERT INTO cockpit_comments (id, page_key, body) VALUES ('c-1', 'brief', ?)").run(JSON.stringify({ id: "c-1", author: { kind: "person" } }));
    old.prepare("INSERT INTO record_entries (id, at, topic, actor_kind, actor_id, actor_name, kind, text) VALUES ('h1', 1, 't-web', 'person', 'owner', 'Sample Owner', 'lane.filed', 'kept line')").run();
    old.close();
    const store = new Store(dir);
    try {
      expect(store.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(store.db.prepare("SELECT name FROM endpoints").all()).toEqual([{ name: "Sample phone" }]);
      expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_comments").get()).toEqual({ n: 1 });
      expect(store.db.prepare("SELECT count(*) AS n FROM record_entries").get()).toEqual({ n: 1 });
      expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_commands").get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });
});

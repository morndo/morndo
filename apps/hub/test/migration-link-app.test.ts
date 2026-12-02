// S8b's migration: a link request can sign in a Mac (additive): `link_requests.app_device` and `install_id`. The proof is
// H44's: the build that will meet this database first (this branch's runner, with the migrations through the last breaking
// one, since nothing ships before S10) opens it, the last release refuses it as it refuses the people migration that
// precedes it, and a database at the entry before it migrates with its link rows kept. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { lintMigrations, type Migration } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { expectAdditiveRollback, releaseRunner } from "./helpers/migration-rollback.ts";

const NAME = "a link request can sign in a Mac";
const COLLECTION = "Mac link collections await first authenticated use";
const PEOPLE = "people: persons, invitations, and whose each device is";

it("the link migration is additive, the last release opens the database, the entry before it migrates with its link rows kept", async () => {
  const migration = MIGRATIONS.find(item => item.name === NAME);
  expect(migration?.compat).toBe("additive");
  expect(migration?.version).toBe(43);
  const version = migration!.version;
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), "morndo-link-migration-"));
  const db = new Database(join(dir, "sample.db"));
  try {
    const release = await releaseRunner(dir);
    const signature = (item: Migration) => [
      // oxlint-disable-next-line typescript/unbound-method -- read the source, without calling it
      item.version, item.name, item.compat, String(item.up),
    ];
    expect(MIGRATIONS.slice(0, release.MIGRATIONS.length).map(signature)).toEqual(release.MIGRATIONS.map(signature));
    expect(migrate(db, MIGRATIONS.slice(0, version - 1))).toEqual({ from: 0, to: version - 1 });
    db.exec(`INSERT INTO link_requests (id, secret_hash, token_secret_hash, code, created_at, expires_at, state, requester)
      VALUES ('3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f', 'hash-a', 'hash-b', '424242', 100, 900, 'open', '{"login":null}')`);
    const before = db.prepare("SELECT * FROM link_requests").all();

    expect(migrate(db, MIGRATIONS.slice(0, version))).toEqual({ from: version - 1, to: version });
    expect(expectAdditiveRollback(db, MIGRATIONS, NAME, release), "the floor the release owes: the people migration").toBe(
      MIGRATIONS.find(item => item.name === PEOPLE)!.version);
    expect(db.prepare("SELECT * FROM link_requests").all(), "the old row keeps its values; a web request names no Mac").toEqual(
      before.map(row => ({ ...(row as object), app_device: null, install_id: null })));
    const columns = (db.prepare("PRAGMA table_info(link_requests)").all() as { name: string }[]).map(column => column.name);
    expect(columns.slice(-2)).toEqual(["app_device", "install_id"]);
    const collections = MIGRATIONS.find(item => item.name === COLLECTION);
    expect(collections?.compat).toBe("additive");
    expect(collections?.version).toBe(44);
    expect(migrate(db, MIGRATIONS.slice(0, collections!.version))).toEqual({ from: version, to: 44 });
    expect(expectAdditiveRollback(db, MIGRATIONS, COLLECTION, release)).toBe(MIGRATIONS.find(item => item.name === PEOPLE)!.version);
    expect(db.prepare("SELECT * FROM link_requests").all()).toEqual(
      before.map(row => ({ ...(row as object), app_device: null, install_id: null })));
    expect(db.prepare("SELECT * FROM app_link_collections").all()).toEqual([]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

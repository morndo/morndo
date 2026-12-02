// S9's migration: topic grants per person and topic (additive). The proof is H44's: the build that will meet this database
// first (this branch's runner with the migrations through the last breaking one, since nothing ships before S10) opens it, the
// last release refuses it as it refuses the people migration it follows, and a database at the feat tip migrates with its rows
// kept. Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { lintMigrations, type Migration } from "@morndo/service-kit";
import { expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { expectAdditiveRollback, releaseRunner } from "./helpers/migration-rollback.ts";

const NAME = "topic access: grants per person and topic";
const PEOPLE = "people: persons, invitations, and whose each device is";
const FEAT_TIP = "lanes as records: topic, lead, what was asked";

it("the grants migration is additive, the last release opens the database, the feat tip migrates", async () => {
  const migration = MIGRATIONS.find(item => item.name === NAME);
  expect(migration?.compat).toBe("additive");
  expect(MIGRATIONS.find(item => item.version === MIGRATIONS.find(m => m.name === NAME)!.version)?.name, "its own number").toBe(NAME);
  const version = migration!.version;
  const tip = MIGRATIONS.find(item => item.name === FEAT_TIP)!.version;
  expect(version).toBe(tip + 1);
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), "morndo-grants-migration-"));
  const db = new Database(join(dir, "sample.db"));
  try {
    const release = await releaseRunner(dir);
    // The release's own list is this branch's leading migrations, body for body.
    const signature = (item: Migration) => [
      // oxlint-disable-next-line typescript/unbound-method -- read the source, without calling it
      item.version, item.name, item.compat, String(item.up),
    ];
    expect(MIGRATIONS.slice(0, release.MIGRATIONS.length).map(signature)).toEqual(release.MIGRATIONS.map(signature));

    expect(migrate(db, MIGRATIONS.slice(0, tip))).toEqual({ from: 0, to: tip });
    db.exec(`
      INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
        VALUES ('sample-project', 'dev', 'project', 'Sample project', 'file', '', 0, 100, 'owner', 'person'),
               ('sample-notes', 'dev', 'project', 'Sample notes', 'file', '', 0, 100, 'owner', 'person');
      INSERT INTO people (id, name, short_name, email, role, state, invited_at, joined_at, invited_by)
        VALUES ('p-0a1b2c3d4e5f', 'Ada Quill', 'Ada', 'ada@example.test', NULL, 'invited', 200, NULL, 'owner'),
               ('p-1a2b3c4d5e6f', 'Ben Marsh', 'Ben', NULL, NULL, 'removed', 200, NULL, 'owner');
      INSERT INTO pairing_tokens (id, secret_hash, issued_by, issued_at, expires_at, person_id)
        VALUES ('pair-a', 'hash-a', '{"kind":"console"}', 200, 900, 'p-0a1b2c3d4e5f'),
               ('pair-b', 'hash-b', '{"kind":"console"}', 200, 900, 'p-1a2b3c4d5e6f');
      INSERT INTO invitations (id, person_id, token_id, code_hash, topic_id, invited_at)
        VALUES ('invite-a', 'p-0a1b2c3d4e5f', 'pair-a', 'digest-a', 'sample-project', 200),
               ('invite-b', 'p-1a2b3c4d5e6f', 'pair-b', 'digest-b', 'sample-notes', 200);
    `);
    const before = {
      people: db.prepare("SELECT * FROM people ORDER BY id").all(),
      invitations: db.prepare("SELECT * FROM invitations ORDER BY id").all(),
      topics: db.prepare("SELECT id FROM topics ORDER BY id").all(),
    };

    expect(migrate(db, MIGRATIONS.slice(0, version))).toEqual({ from: tip, to: version });
    expect(expectAdditiveRollback(db, MIGRATIONS, NAME, release), "the floor the release owes: the people migration").toBe(
      MIGRATIONS.find(item => item.name === PEOPLE)!.version);
    expect({
      people: db.prepare("SELECT * FROM people ORDER BY id").all(),
      invitations: db.prepare("SELECT * FROM invitations ORDER BY id").all(),
      topics: db.prepare("SELECT id FROM topics ORDER BY id").all(),
    }, "every row the feat tip had is kept").toEqual(before);
    // The one person who still holds a pending invitation to a topic holds view on it; a removed person holds nothing.
    expect(db.prepare("SELECT topic, person, access, granted_by FROM topic_grants ORDER BY topic, person").all()).toEqual([
      { topic: "sample-project", person: "p-0a1b2c3d4e5f", access: "view", granted_by: "owner" },
    ]);
    // The table takes the three kinds and refuses a fourth.
    const grant = db.prepare("INSERT INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at) VALUES (?, ?, ?, 'owner', 300, 300)");
    grant.run("sample-notes", "p-0a1b2c3d4e5f", "all");
    grant.run("sample-notes", "p-1a2b3c4d5e6f", "none");
    expect(() => grant.run("sample-project", "p-1a2b3c4d5e6f", "stages")).toThrow(/CHECK/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

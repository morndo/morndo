import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { lintMigrations, schemaFloor } from "@morndo/service-kit";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";

const PEOPLE = "people: persons, invitations, and whose each device is";
const tip = MIGRATIONS.find(item => item.name === "topics and their module")!.version;
const dirs: string[] = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "morndo-migration-people-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function release(dir: string) {
  const fromTag = (file: string) => execFileSync("git", ["show", `v0.4.0:${file}`], { encoding: "utf8" });
  writeFileSync(join(dir, "migrate.ts"), fromTag("packages/service-kit/src/migrate.ts"));
  const file = join(dir, "migrations.ts");
  writeFileSync(file, fromTag("apps/hub/src/adapters/migrations.ts").replace('"@morndo/service-kit"', '"./migrate.ts"'));
  const old = await import(pathToFileURL(file).href) as { MIGRATIONS: typeof MIGRATIONS; migrate: typeof migrate };
  // oxlint-disable-next-line typescript/unbound-method -- compare the source, without calling it
  const entries = (items: typeof MIGRATIONS) => items.map(item => [item.version, item.name, item.compat, String(item.up)]);
  expect(entries(MIGRATIONS.slice(0, old.MIGRATIONS.length))).toEqual(entries(old.MIGRATIONS));
  return old;
}

function fromTip(db: Database.Database) {
  migrate(db, MIGRATIONS.slice(0, tip));
  db.exec(`
    INSERT INTO pairing_tokens (id, secret_hash, issued_by, issued_at, expires_at) VALUES ('pair-a', 'fake-hash', '{"kind":"console"}', 1, 200);
    INSERT INTO endpoints (id, name, credential_id, public_key, counter, transports, paired_at, paired_with)
      VALUES ('device-a', 'Field phone', 'credential-a', x'01', 1, '[]', 2, 'pair-a');
    INSERT INTO sessions (id, endpoint_id, started_at, last_seen_at, verified_at) VALUES ('session-a', 'device-a', 2, 3, 2);
  `);
}

const rows = (db: Database.Database) => ["pairing_tokens", "endpoints", "sessions"].map(table => db.prepare(`SELECT * FROM ${table}`).all());

it("only people and signed letters raise the schema floor", () => {
  const entry = MIGRATIONS.find(item => item.name === PEOPLE);
  expect(entry?.compat).toBe("breaking");
  expect(MIGRATIONS.filter(item => item.compat !== "additive").map(item => item.name)).toEqual([PEOPLE, "require a hub that protects owner-signed letter decisions", "require the hub that limits access to stored letters"]);
  expect(lintMigrations(MIGRATIONS)).toEqual([]);
  const db = new Database(":memory:");
  try { expect(schemaFloor(db, migrate(db).to)).toBe(57); }
  finally { db.close(); }
});

it("the last release refuses a database this branch migrated", async () => {
  const dir = scratch();
  const old = await release(dir);
  const path = join(dir, "hub.db");
  const writer = new Database(path);
  try { fromTip(writer); migrate(writer); }
  finally { writer.close(); }
  const db = new Database(path, { readonly: true });
  try {
    const before = db.serialize();
    expect(() => old.migrate(db)).toThrow(expect.objectContaining({ name: "DatabaseFromFuture",
      found: MIGRATIONS.length, known: old.MIGRATIONS.length,
      message: expect.stringMatching(/The database is at schema version .* but this hub knows migrations only up to/) }));
    expect(db.serialize()).toEqual(before);
  } finally { db.close(); }
});

it("an online-backup copy taken before the migration opens with the last release, rows kept", async () => {
  const dir = scratch();
  const old = await release(dir);
  const original = new Database(join(dir, "hub.db"));
  const copy = join(dir, "backup.db");
  try {
    original.pragma("journal_mode = WAL");
    fromTip(original);
    const before = rows(original);
    await original.backup(copy);
    migrate(original);
    expect(() => old.migrate(original)).toThrow(expect.objectContaining({ name: "DatabaseFromFuture" }));
    const backup = new Database(copy);
    try {
      expect(old.migrate(backup)).toEqual({ from: tip, to: tip });
      expect(rows(backup)).toEqual(before);
    } finally { backup.close(); }
  } finally { original.close(); }
});

it("a database at the feat tip migrates with every endpoint, session and token kept, all the owner's", () => {
  const db = new Database(":memory:");
  try {
    fromTip(db);
    const before = rows(db);
    const through = MIGRATIONS.find(item => item.name === PEOPLE)?.version ?? tip + 1;
    expect(migrate(db, MIGRATIONS.slice(0, through))).toEqual({ from: tip, to: through });
    const [tokens, devices, sessions] = before;
    expect(rows(db)).toEqual([
      tokens!.map(row => ({ ...row as object, person_id: null })),
      devices!.map(row => ({ ...row as object, person_id: null })),
      sessions,
    ]);
  } finally { db.close(); }
});

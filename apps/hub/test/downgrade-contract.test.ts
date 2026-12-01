// The downgrade contract (§13): the previous runner either opens an additive database or refuses it. This runner
// predates floors, so these checks use the additive prefix and isolate the one-time consequence in §11.1. The
// published release's refusal of the people migration is checked in migration-people.test.ts.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { previousRunner, type PreviousRunner } from "../../../scripts/previous-runner.ts";
import { DatabaseFromFuture, MIGRATIONS, migrate } from "../src/adapters/migrations.ts";

const firstBreaking = MIGRATIONS.findIndex(entry => entry.compat === "breaking");
const additive = firstBreaking < 0 ? MIGRATIONS : MIGRATIONS.slice(0, firstBreaking);
const LATEST = additive.length;
const refuse = (found: number, known: number) => new DatabaseFromFuture(found, known);

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

async function previousRun(): Promise<PreviousRunner> {
  const { migrate, done } = await previousRunner();
  cleanup = done;
  return migrate;
}

describe("the downgrade contract (§13)", () => {
  it("the parent build opens a database at the last additive migration", async () => {
    const db = new Database(":memory:");
    const parent = await previousRun();
    expect(migrate(db, additive)).toEqual({ from: 0, to: LATEST });              // this version migrated it, floor row and all
    expect(db.prepare("SELECT floor FROM _morndo_schema WHERE id = 1").get()).toEqual({ floor: 0 });
    expect(parent(db, additive, refuse)).toEqual({ from: LATEST, to: LATEST });   // the parent build opens, runs nothing
    expect(db.pragma("user_version", { simple: true })).toBe(LATEST);  // as it was: it leaves the floor row alone, unread
    db.close();
  });

  it("a build from before the floors refuses a database above its list, whatever the floor row says (§11.1)", async () => {
    const db = new Database(":memory:");
    const parent = await previousRun();
    expect(migrate(db, additive)).toEqual({ from: 0, to: LATEST });
    const older = additive.slice(0, LATEST - 1);                     // a hub that knows one migration less
    expect(migrate(db, older)).toEqual({ from: LATEST, to: LATEST });  // this runner opens it: the floor (0) allows
    expect(() => parent(db, older, refuse)).toThrow(DatabaseFromFuture);
    expect(() => parent(db, older, refuse)).toThrow(
      new RegExp(`version ${LATEST}, but this hub knows migrations only up to ${LATEST - 1}`),
    );
    expect(db.pragma("user_version", { simple: true })).toBe(LATEST);  // the refusal changed nothing
    db.close();
  });
});

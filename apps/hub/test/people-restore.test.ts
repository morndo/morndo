// S5 review round 2: a removal survives a database restore (RL10's journal rule, for a person). `morndo people remove`
// journals the removal before it writes it, and every start applies the journal, so a database restored from an older
// copy (an update's rollback, or a confirmed restore) does not make the person "invited" again, and their old link and
// code pair nothing. The start here is the console's own: a child process over the data folder, as main.ts runs it.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RevocationJournal } from "@morndo/service-kit";
import type { Passkeys } from "../src/adapters/passkeys.ts";
import { Store } from "../src/adapters/store.ts";
import { AccessService } from "../src/application/access-service.ts";
import { testKeyring } from "./helpers/keyring.ts";

let dir: string;
let store: Store | null;
let now: number;
let nextCred: number;

const fakePasskeys = (): Passkeys => ({
  registrationOptions: async () => ({ challenge: `reg-${Math.random()}` }) as never,
  verifyRegistration: async () =>
    ({ credential: { id: `cred-${++nextCred}`, publicKey: new Uint8Array([1]), counter: 1, transports: [] }, userVerified: true }),
  authenticationOptions: async () => ({ challenge: `auth-${Math.random()}` }) as never,
  verifyAuthentication: async () => ({ userVerified: true, newCounter: 2 }),
});

const console_ = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", join(import.meta.dirname, "../src/main.ts"), ...args], {
  env: { PATH: process.env.PATH, HOME: join(dir, "home"), MORNDO_HOME: dir, MORNDO_RECORD_KEYS: testKeyring(), MORNDO_ORIGIN: "https://hub.example.test" },
  encoding: "utf8", timeout: 20_000,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "morndo-restore-"));
  now = Date.UTC(2026, 11, 1, 8, 0, 0);
  nextCred = 0;
  store = null;
});
afterEach(() => { store?.close(); store = null; rmSync(dir, { recursive: true, force: true }); });

it("a removed person stays removed when the database is restored from a copy taken before the removal", async () => {
  const open = () => { store = new Store(dir); return new AccessService(store, fakePasskeys(), () => now, new RevocationJournal(join(dir, "revoked.log"))); };
  let access = open();
  const owner = access.issueConsoleToken();
  const flow = await access.pairOptions(owner.secret, "Desk");
  if (!("flowId" in flow)) throw new Error("setup");
  await access.pairVerify(flow.flowId, {} as never);
  const invited = access.invitePerson({ name: "Tavi Flint", email: "tavi@example.test", role: null, topicId: null });
  if ("refused" in invited) throw new Error("setup");

  store!.db.pragma("wal_checkpoint(TRUNCATE)");
  const older = join(dir, "morndo.db.old");
  copyFileSync(join(dir, "morndo.db"), older);                       // the backup: Tavi is invited, not yet removed

  const removed = console_("people", "remove", invited.personId);
  expect(removed.status, removed.stderr).toBe(0);
  store!.close();
  copyFileSync(older, join(dir, "morndo.db"));                       // the restore
  for (const side of ["-wal", "-shm"]) rmSync(join(dir, `morndo.db${side}`), { force: true });
  access = open();
  expect(store!.person(invited.personId)?.state, "the restore itself brings the invitation back").toBe("invited");
  expect(access.tokenInfo(invited.secret)).toMatchObject({ personName: "Tavi Flint" });
  store!.close();

  const start = console_("people", "list");                           // the hub's start: the journal is applied
  expect(start.status, start.stderr).toBe(0);
  expect(start.stdout).toMatch(new RegExp(`${invited.personId}  Tavi Flint  removed`));

  access = open();
  expect(store!.person(invited.personId)?.state).toBe("removed");
  expect(access.tokenInfo(invited.secret)).toMatchObject({ refused: expect.stringMatching(/expired|unknown_token/) });
  expect(await access.pairOptions(invited.secret, "Field phone", invited.code)).toEqual({ refused: expect.stringMatching(/expired|unknown_token/) });
  expect(store!.pendingInvitations(now)).toEqual([]);
});

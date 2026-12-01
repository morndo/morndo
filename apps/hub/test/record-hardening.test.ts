// Round 02 of S2: the keyring and the history read, as the fresh review found them lacking. A keyring that is lost stays
// said, two first starts make one key, only the hub makes the keyring, the folder is narrowed, tests and demo hubs keep
// to their own keyring, and the history's days read as the cockpit writes them. Temporary folders only; the real keyring
// path is never opened.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keyring, KeyringMissing, openKeyring } from "../src/adapters/record-keys.ts";
import { Sealer } from "../src/adapters/record-seal.ts";
import { Store } from "../src/adapters/store.ts";
import { AlertsService } from "../src/application/alerts-service.ts";
import { RecordStore, type RecordInput } from "../src/application/record-store.ts";

const ROOT = join(import.meta.dirname, "../../..");
const MAIN = join(import.meta.dirname, "../src/main.ts");
let home = "";
let dir = "";
let keep: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "morndo-hardening-home-"));
  dir = mkdtempSync(join(tmpdir(), "morndo-hardening-data-"));
  keep = process.env.HOME;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (keep === undefined) delete process.env.HOME; else process.env.HOME = keep;
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-30T12:00:00Z");
const mode = (path: string) => statSync(path).mode & 0o777;
const line = (o: Partial<RecordInput> = {}): RecordInput => ({
  at: NOW, topic: "t-web", lane: null, actor: { kind: "person", id: "owner", name: "Sample Owner" },
  kind: "task.moved", text: "Moved Fix login to Web app.", ...o,
});
const stderr = () => {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  return { lines, stop: () => spy.mockRestore() };
};

describe("item 4: a lost keyring stays said until the key is back", () => {
  it("logs one line naming the path and raises the alert at every start while sealed values name a missing key", async () => {
    const ringPath = join(home, "keys", "ring.json");
    let store = new Store(dir, { keys: openKeyring({ path: ringPath }) });
    new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" }).append(line());
    store.close();
    const old = readFileSync(ringPath, "utf8");
    rmSync(ringPath);                                                           // the keyring is lost
    const { raiseKeyringMissing } = await import("../src/application/record-keyring-alert.ts");
    for (const start of ["first", "second"]) {
      const log = stderr();
      store = new Store(dir, { keys: openKeyring({ path: ringPath }) });          // the first start makes a new key; the second finds that file
      log.stop();
      expect(store.keyringLost, start).toBe(true);
      expect(log.lines.filter(l => /keyring/i.test(l) && l.includes(ringPath)), start).toHaveLength(1);
      const pushes: boolean[] = [];
      const alerts = new AlertsService({ onNew: (_a, urgent) => pushes.push(urgent) });
      raiseKeyringMissing(alerts, store, NOW);
      expect(alerts.view().items.map(a => [a.kind, a.detail]), start).toEqual([["record_keyring_missing", { file: "ring.json" }]]);
      expect(pushes, `${start}: pushed`).toEqual([true]);
      store.close();
    }
    rmSync(ringPath);                                                           // the old file is put back
    writeFileSync(ringPath, old, { mode: 0o600 });
    store = new Store(dir, { keys: openKeyring({ path: ringPath }) });
    expect(store.keyringLost).toBe(false);
    store.close();
  });
});

describe("item 6 and 13: the history's days, by calendar date in the workspace's zone, in the cockpit's words", () => {
  let store: Store;
  let clock = NOW;
  let zone = "UTC";
  let records: RecordStore;
  beforeEach(() => { store = new Store(dir); zone = "UTC"; clock = NOW; records = new RecordStore({ store, now: () => clock, timeZone: () => zone }); });
  afterEach(() => store.close());
  const owner = { id: "owner", access: "owner" } as const;
  const read = () => {
    const r = records.history({ topic: "t-web", viewer: owner });
    if (!r.ok) throw new Error(r.detail);
    return r.page;
  };

  it("calls the day before today Yesterday in the first hour after a daylight-saving switch", () => {
    zone = "Europe/Berlin";
    clock = Date.parse("2026-03-29T22:30:00Z");                                  // 00:30 on Monday 30 March, Berlin (the 29th had 23 hours)
    records.append(line({ text: "on the 28th", at: Date.parse("2026-03-28T11:00:00Z") }));
    records.append(line({ text: "on the 29th", at: Date.parse("2026-03-29T11:00:00Z") }));
    records.append(line({ text: "just now", at: Date.parse("2026-03-29T22:10:00Z") }));
    expect(read().days.map(d => d.label)).toEqual(["Today", "Yesterday", "Saturday, 28 March"]);
  });

  it("calls the day after a switch back Yesterday too (a 25-hour day)", () => {
    zone = "Europe/Berlin";
    clock = Date.parse("2026-10-25T23:30:00Z");                                  // 00:30 on Monday 26 October, Berlin (the 25th had 25 hours)
    records.append(line({ text: "on the 24th", at: Date.parse("2026-10-24T10:00:00Z") }));
    records.append(line({ text: "on the 25th", at: Date.parse("2026-10-25T10:00:00Z") }));
    expect(read().days.map(d => d.label)).toEqual(["Yesterday", "Saturday, 24 October"]);
  });

  it("writes older days as the cockpit does, with the year only when it is not this one", () => {
    records.append(line({ text: "b", at: Date.parse("2025-11-14T09:00:00Z") }));
    records.append(line({ text: "a", at: Date.parse("2026-11-13T09:00:00Z") }));
    const page = read();
    expect(page.days.map(d => d.label)).toEqual(["Friday, 13 November", "Friday, 14 November 2025"]);
    expect(page.since).toBe("That is everything since the topic began on 14 November 2025.");
  });

  it("writes since as the stand-in's full sentence", () => {
    records.append(line({ text: "a", at: Date.parse("2026-11-02T09:00:00Z") }));
    expect(read().since).toBe("That is everything since the topic began on 2 November.");
  });
});

describe("item 12: who may read a topic's history", () => {
  it("gives owners and full readers the history, and `view` and stage-only readers none", () => {
    const store = new Store(dir);
    const records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
    records.append(line());
    const read = (access: "owner" | "all" | "stages" | "view") => records.history({ topic: "t-web", viewer: { id: "p", access } });
    expect(read("owner")).toMatchObject({ ok: true });
    expect(read("all")).toMatchObject({ ok: true });
    expect(read("view")).toMatchObject({ ok: false, status: 403 });
    expect(read("stages")).toMatchObject({ ok: false, status: 403 });
    store.close();
  });
});

describe("item 7: two first starts make one key", () => {
  it("lets the loser read the winner's file and use its key", () => {
    const path = join(home, "keys", "ring.json");
    let winner: Keyring | undefined;
    let seen = 0;
    const loser = openKeyring({ path, beforeCreate: () => { seen += 1; winner = openKeyring({ path }); } });   // the other process creates it in between
    expect(seen).toBe(1);
    expect(winner?.created).toBe(true);
    expect(loser.created).toBe(false);                                          // it did not make the file; it read the winner's
    expect(loser.current).toBe(winner?.current);
    const ctx = { table: "record_entries", row: "h1", column: "text" };
    const a = new Sealer(loser).seal("from the loser", ctx);
    const b = new Sealer(winner as Keyring).seal("from the winner", ctx);
    expect(new Sealer(winner as Keyring).open(a, ctx)).toBe("from the loser");
    expect(new Sealer(loser).open(b, ctx)).toBe("from the winner");
    expect(Object.keys((JSON.parse(readFileSync(path, "utf8")) as { keys: object }).keys)).toHaveLength(1);
    expect(readdirSync(dirname(path))).toEqual(["ring.json"]);                  // no half-written file left behind
  });
});

describe("item 8: a test run never opens the real keyring", () => {
  it("refuses the default path under the process's own home when it runs under a test runner", () => {
    const lines: string[] = [];
    const account = { realHome: home };                                         // here a temporary folder stands for the account's home
    expect(() => openKeyring({ ...account, env: { VITEST: "true" }, home, warn: l => lines.push(l) })).toThrow(/test/i);
    expect(existsSync(join(home, ".config"))).toBe(false);                      // nothing created
    expect(openKeyring({ ...account, env: { VITEST: "true" }, home: join(home, "own-home") }).created).toBe(true);   // a test's own HOME has a path of its own
    const named = join(home, "mine", "ring.json");
    expect(openKeyring({ ...account, env: { VITEST: "true", MORNDO_RECORD_KEYS: named } }).path).toBe(named);
    vi.stubEnv("VITEST", "");                                                   // outside a test runner (the guard reads the process too), as before
    expect(openKeyring({ ...account, env: {}, home }).path).toBe(join(home, ".config", "morndo", "record-keys.json"));
  });

  it("gives every hub the e2e and demo harness starts a keyring of its own", () => {
    const office = readFileSync(join(ROOT, "e2e/office.ts"), "utf8");
    expect(office).toMatch(/MORNDO_RECORD_KEYS:\s*join\(FILES/);                 // in the office's own temporary folder, beside no data
    for (const name of readdirSync(join(ROOT, "e2e")).filter(n => n.endsWith(".ts"))) {
      const text = readFileSync(join(ROOT, "e2e", name), "utf8");
      if (!/hub\/src\/main\.ts/.test(text) || name === "office.ts") continue;
      expect(/office\.env|startOffice|buildOffice|MORNDO_RECORD_KEYS/.test(text), `${name} starts a hub without a keyring of its own`).toBe(true);
    }
  });
});

describe("item 9: only the hub makes the keyring", () => {
  it("openKeyring with create off refuses a missing keyring with the path named, and makes nothing", () => {
    const path = join(home, "keys", "ring.json");
    let caught: unknown;
    try { openKeyring({ path, create: false }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(KeyringMissing);
    expect((caught as Error).message).toContain(path);
    expect(existsSync(dirname(path))).toBe(false);
    openKeyring({ path });                                                      // the hub makes it
    expect(openKeyring({ path, create: false }).created).toBe(false);           // and then it opens
  });

  it("a console command (`devices`) finds no keyring and refuses with the path, leaving the data folder's keyring-less state alone", () => {
    const seeded = new Store(dir);                                              // a hub's database
    seeded.close();
    const ring = join(dir, "..", `${basename(dir)}-elsewhere`, "ring.json");           // not under the child's HOME: its log would write "~" for that
    const ran = spawnSync(process.execPath, ["--no-warnings", MAIN, "devices"], {
      env: { PATH: process.env.PATH, HOME: home, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: ring }, encoding: "utf8", timeout: 60_000,
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain(ring);
    expect(existsSync(ring)).toBe(false);
    expect(existsSync(join(home, ".config"))).toBe(false);
  });
});

describe("item 11: the keyring's folder is narrowed like its file", () => {
  it("narrows an existing folder others can read to 0700 and warns with its path", () => {
    const folder = join(home, ".config", "morndo");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o755);                                                   // the agents' token files already live here
    const first: string[] = [];
    const ring = openKeyring({ env: {}, home, warn: l => first.push(l) });
    expect(mode(folder)).toBe(0o700);
    expect(first.filter(l => l.includes(folder))).toHaveLength(1);
    chmodSync(folder, 0o750);
    const again: string[] = [];
    openKeyring({ path: ring.path ?? "", warn: l => again.push(l) });           // an existing keyring in a readable folder too
    expect(mode(folder)).toBe(0o700);
    expect(again.filter(l => l.includes(folder))).toHaveLength(1);
    const quiet: string[] = [];
    openKeyring({ path: ring.path ?? "", warn: l => quiet.push(l) });
    expect(quiet).toEqual([]);                                                  // nothing to say when it is already narrow
  });
});

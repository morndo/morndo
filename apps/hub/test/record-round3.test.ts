// Round 03 of S2: what the second review found. A lost keyring is mended by adding the old keys, never by replacing the
// file; rows an older build wrote are sealed at every start by a flag per row; the alert reaches the push and names no host
// path; a changed value never fails a page; the keyring's folder is narrowed only when it is the hub's own; the one-time
// VACUUM runs only after text was blanked; an unknown word is a usage error. Temporary folders only; the real keyring path is
// never opened.
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor, CommentPageView } from "@morndo/cockpit-api";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { SEALED_NOTICE } from "../src/adapters/record-seal.ts";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { AlertsService } from "../src/application/alerts-service.ts";
import { owner } from "../src/application/cockpit.ts";
import { CockpitComments } from "../src/application/cockpit-comments.ts";
import { raiseKeyringMissing } from "../src/application/record-keyring-alert.ts";
import { RecordStore, type RecordInput } from "../src/application/record-store.ts";
import { runKeyring } from "../src/console/keyring.ts";
import { lateAlertPush } from "../src/application/alert-push.ts";

const ROOT = join(import.meta.dirname, "../../..");
const MAIN = join(import.meta.dirname, "../src/main.ts");
const NOW = Date.parse("2026-11-30T12:00:00Z");
let home = "";
let dir = "";
let keys = "";
const closers: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "morndo-round3-home-"));
  dir = mkdtempSync(join(tmpdir(), "morndo-round3-data-"));
  keys = mkdtempSync(join(tmpdir(), "morndo-round3-keys-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of [home, dir, keys]) rmSync(d, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;
const ringPath = () => join(keys, "ring.json");
const line = (o: Partial<RecordInput> = {}): RecordInput => ({
  at: NOW, topic: "t-web", lane: null, actor: { kind: "person", id: "owner", name: "Sample Owner" },
  kind: "task.moved", text: "Moved Fix login to Web app.", ...o,
});
const OWNER = { id: "owner", access: "owner" } as const;
const person = owner("Sample owner");
const manager: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
const endpoint = endpointId("sample-endpoint");
const caller = {
  session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: NOW, lastSeenAt: NOW, verifiedAt: NOW, endedAt: null, endReason: null },
  endpoint: { id: endpoint, name: "Sample device", credential: { id: "c", publicKey: new Uint8Array([0]), counter: 0, transports: [] }, pairedAt: NOW, pairedWith: "p" as never, lastSeenAt: NOW, revokedAt: null },
} as Authenticated;
const lede = { overnight: [], lede: "The lede reads quietly this morning." } as unknown as CommentPageView;
const wordsTarget = { kind: "words", item: { kind: "briefLine", id: "lede", label: "Lede" }, words: { field: "lede", start: 4, end: 8, quote: "lede" } } as const;
const page = { kind: "brief" } as const;

type Opened = { store: Store; service: CockpitComments; records: RecordStore; delivered: string[] };
function open(o: { ring?: string } = {}): Opened {
  const store = new Store(dir, { keys: openKeyring({ path: o.ring ?? ringPath() }) });
  const delivered: string[] = [];
  const service = new CockpitComments({
    store, now: () => NOW, author: person, page: () => lede, recipient: () => ({ actor: manager, worker: null }),
    deliver: async d => { delivered.push(d.text); return true; }, publish: () => {},
  });
  const records = new RecordStore({ store, now: () => NOW, timeZone: () => "UTC" });
  closers.push(async () => { await service.close(); store.close(); });
  return { store, service, records, delivered };
}
const shut = async () => { await closers.pop()?.(); };
const historyTexts = (records: RecordStore, laneId?: string) => {
  const r = records.history({ topic: "t-web", viewer: OWNER, ...(laneId ? { laneId } : {}) });
  if (!r.ok) throw new Error(r.detail);
  return r.page.days.flatMap(d => d.entries).flatMap(e => (e.kind === "event" ? [e.text] : []));
};
const stderr = () => {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  return { lines, stop: () => spy.mockRestore() };
};
const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};

describe("item 1: a lost keyring is mended by adding the old keys, never by replacing the file", () => {
  it("keeps the old and the new text readable and clears the alert after `keyring add`", async () => {
    let a = open();
    a.records.append(line({ text: "Old line, sealed under the old key." }));
    const made = a.service.command({ type: "comment.create", page, target: wordsTarget, text: "Old comment words." }, "k-old", caller);
    if (!made.ok) throw new Error(made.detail);
    const oldId = made.comment.id;
    await shut();
    const old = join(home, "old-ring.json");
    copyFileSync(ringPath(), old);
    rmSync(ringPath());                                                           // the keyring is lost
    const log = stderr();
    a = open();                                                                   // the hub starts on a new key
    log.stop();
    expect(a.store.keyringLost).toBe(true);
    const said = log.lines.filter(l => /keyring/i.test(l)).join("\n");
    expect(said).toContain("morndo keyring add");                                 // the log line points to the command
    expect(said).not.toMatch(/put the old|put .* back|copy .* back|replace/i);
    a.records.append(line({ text: "New line, sealed under the new key.", at: NOW + 1000 }));
    const second = a.service.command({ type: "comment.create", page, target: wordsTarget, text: "New comment words." }, "k-new", caller);
    if (!second.ok) throw new Error(second.detail);
    const newId = second.comment.id;
    expect(a.service.read(oldId)?.messages.map(m => m.text)).toEqual([SEALED_NOTICE]);
    await shut();

    const run = io();
    expect(runKeyring(["add", old], run.io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(0);
    expect(run.out.join("\n")).toMatch(/added/i);
    const ring = JSON.parse(readFileSync(ringPath(), "utf8")) as { current: string; keys: Record<string, string> };
    const was = JSON.parse(readFileSync(old, "utf8")) as { current: string; keys: Record<string, string> };
    expect(Object.keys(ring.keys)).toHaveLength(2);
    expect(run.out.join("\n")).toContain(was.current);                            // it names what it added (ids, never keys)
    expect(run.out.join("\n")).not.toContain(was.keys[was.current]);
    expect(ring.current).not.toBe(was.current);                                   // the current key stays the new one

    a = open();                                                                   // restart
    expect(a.store.keyringLost).toBe(false);
    expect(a.service.read(oldId)?.messages.map(m => m.text)).toEqual(["Old comment words."]);
    expect(a.service.read(newId)?.messages.map(m => m.text)).toEqual(["New comment words."]);
    expect(historyTexts(a.records).sort()).toEqual(["New line, sealed under the new key.", "Old line, sealed under the old key."]);
    const alerts = new AlertsService();
    expect(raiseKeyringMissing(alerts, a.store, NOW)).toBe(false);
    expect(alerts.view().items).toEqual([]);                                      // the alert is gone
  });

  it("never replaces or drops a current key, refuses an id with other bytes, and writes whole with the file's mode", () => {
    const current = openKeyring({ path: ringPath() });
    const other = join(home, "other.json");
    const oldRing = openKeyring({ path: other });
    chmodSync(ringPath(), 0o640);
    const before = readFileSync(ringPath(), "utf8");
    const same = io();
    expect(runKeyring(["add", ringPath()], same.io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(0);   // its own file: nothing to add
    expect(readFileSync(ringPath(), "utf8")).toBe(before);
    const ran = io();
    expect(runKeyring(["add", other], ran.io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(0);
    const after = JSON.parse(readFileSync(ringPath(), "utf8")) as { current: string; keys: Record<string, string> };
    expect(after.current).toBe(current.current);
    expect(Object.keys(after.keys)).toEqual([current.current, oldRing.current]);
    expect(mode(ringPath())).toBe(0o640);                                         // the file's own mode
    expect(readdirSync(keys)).toEqual(["ring.json"]);                             // no half-written file left
    expect(runKeyring(["add", other], io().io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(0);   // adding again changes nothing
    expect(readFileSync(ringPath(), "utf8")).toBe(JSON.stringify(after) + "\n");
    // an id that exists with different bytes is refused, and nothing is written
    const clash = join(home, "clash.json");
    writeFileSync(clash, JSON.stringify({ current: current.current, keys: { [current.current]: Buffer.alloc(32, 7).toString("base64") } }), { mode: 0o600 });
    const refused = io();
    expect(runKeyring(["add", clash], refused.io, { MORNDO_RECORD_KEYS: ringPath() })).not.toBe(0);
    expect(refused.err.join("\n")).toContain(current.current);
    expect(refused.err.join("\n")).not.toContain(Buffer.alloc(32, 7).toString("base64"));
    expect(JSON.parse(readFileSync(ringPath(), "utf8"))).toEqual(after);
  });

  it("is refused without a current keyring or with an unreadable file, and makes nothing", () => {
    const old = join(home, "old.json");
    openKeyring({ path: old });
    const gone = io();
    expect(runKeyring(["add", old], gone.io, { MORNDO_RECORD_KEYS: ringPath() })).not.toBe(0);
    expect(gone.err.join("\n")).toContain(ringPath());
    expect(existsSync(ringPath())).toBe(false);
    openKeyring({ path: ringPath() });
    writeFileSync(join(home, "bad.json"), "not a keyring");
    expect(runKeyring(["add", join(home, "bad.json")], io().io, { MORNDO_RECORD_KEYS: ringPath() })).not.toBe(0);
    expect(runKeyring(["add"], io().io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(2);
    expect(runKeyring(["bogus"], io().io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(2);
  });

  it("runs as `morndo keyring add` without opening a database", () => {
    const current = openKeyring({ path: ringPath() });
    const old = join(home, "old.json");
    const oldRing = openKeyring({ path: old });
    const ran = spawnSync(process.execPath, ["--no-warnings", MAIN, "keyring", "add", old], {
      env: { PATH: process.env.PATH, HOME: home, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: ringPath() }, encoding: "utf8", timeout: 60_000,
    });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toContain(oldRing.current);
    expect(Object.keys((JSON.parse(readFileSync(ringPath(), "utf8")) as { keys: object }).keys)).toEqual([current.current, oldRing.current]);
    expect(existsSync(join(dir, "morndo.db"))).toBe(false);
  });

  it("is what the web's words and the ADR point to, and nothing tells anyone to replace the file", () => {
    const adr = readFileSync(join(ROOT, "docs/adr/0047-the-hub-keeps-the-record-sealed.md"), "utf8");
    expect(adr).toContain("morndo keyring add");
    expect(adr).not.toMatch(/putting the old file\s+back|put the old file/i);
    const alert = readFileSync(join(ROOT, "apps/web/src/lib/alerts.ts"), "utf8");
    expect(alert).toContain("morndo keyring add");
    expect(alert).not.toMatch(/old file is put back/i);
  });
});

describe("item 2: whether a row is sealed is recorded per row, and every start seals what an older build wrote", () => {
  it("seals a comment, a quote and two deliveries an older build wrote after the one-time pass, and sends the person's words", async () => {
    const first = open();
    const made = first.service.command({ type: "comment.create", page, target: wordsTarget, text: "A sealed one, written by this build." }, "k-1", caller);
    if (!made.ok) throw new Error(made.detail);
    first.store.saveManagerDelivery({ deliveryId: "hub:ep1:r2", kind: "command", escalationId: null, ask: null, choice: null, endpointId: "ep1", sessionId: "s1", requestId: "r2", queuedAt: 1, state: "queued", updatedAt: 1, body: "first words" });
    await shut();
    // the release before runs on the same file: it does not know the flag, and writes in the clear
    const older = new Database(join(dir, "morndo.db"));
    const headOf = (id: string) => ({ id, page, target: wordsTarget, author: person, at: "2026-11-30T10:00:00.000Z", recipient: manager });
    older.prepare("INSERT INTO cockpit_comments (id, page_key, body) VALUES ('c-rolled', 'brief', ?)").run(JSON.stringify(headOf("c-rolled")));
    older.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-rolled', 'c-rolled', ?)").run(JSON.stringify({ id: "cm-rolled", author: person, at: "2026-11-30T10:00:00.000Z", text: "Written during the rollback zebra." }));
    older.prepare("INSERT INTO cockpit_comment_outbox (message_id, endpoint_id, session_id, created_at) VALUES ('cm-rolled', 'sample-endpoint', 'sample-session', ?)").run(NOW);
    older.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at, body) VALUES ('hub:ep1:r1', 'command', 'ep1', 's1', 'r1', 1, 'queued', 1, 'Rolled back words zebra')").run();
    older.prepare("UPDATE manager_deliveries SET body = 'Retried in the clear zebra' WHERE delivery_id = 'hub:ep1:r2'").run();   // a retry of a delivery this build sealed
    older.close();

    const again = open();                                                           // the update is applied again
    expect(again.service.read("c-rolled")?.messages.map(m => m.text)).toEqual(["Written during the rollback zebra."]);
    expect(again.service.read(made.comment.id)?.messages.map(m => m.text)).toEqual(["A sealed one, written by this build."]);
    expect(again.store.managerDelivery("hub:ep1:r1")?.body).toBe("Rolled back words zebra");
    expect(again.store.managerDelivery("hub:ep1:r2")?.body).toBe("Retried in the clear zebra");
    const raw = JSON.stringify([
      again.store.db.prepare("SELECT body FROM cockpit_comment_messages").all(), again.store.db.prepare("SELECT body FROM cockpit_comments").all(),
      again.store.db.prepare("SELECT body FROM manager_deliveries").all(),
    ]);
    expect(raw).not.toContain("zebra");
    await again.service.flush();
    expect(again.delivered.join("\n")).toContain("Written during the rollback zebra.");
    expect(again.delivered.join("\n")).not.toContain(SEALED_NOTICE);
    again.store.db.pragma("wal_checkpoint(TRUNCATE)");
    for (const name of ["morndo.db", "morndo.db-wal"]) if (existsSync(join(dir, name))) expect(readFileSync(join(dir, name)).includes(Buffer.from("zebra"))).toBe(false);
  });

  it("does not seal twice under a missing key (the pass guesses nothing from a value's form)", async () => {
    const first = open();
    const made = first.service.command({ type: "comment.create", page, target: wordsTarget, text: "Sealed under the old key." }, "k-1", caller);
    if (!made.ok) throw new Error(made.detail);
    await shut();
    const old = join(home, "old-ring.json");
    copyFileSync(ringPath(), old);
    rmSync(ringPath());
    const db = new Database(join(dir, "morndo.db"));
    db.prepare("DELETE FROM settings WHERE key = 'record.sealed-earlier-rows'").run();    // a database whose one-time pass never ran
    db.close();
    const lost = open();                                                            // keyring gone: the old value does not open
    expect(lost.store.keyringLost).toBe(true);
    await shut();
    expect(runKeyring(["add", old], io().io, { MORNDO_RECORD_KEYS: ringPath() })).toBe(0);
    const back = open();
    expect(back.service.read(made.comment.id)?.messages.map(m => m.text)).toEqual(["Sealed under the old key."]);
  });
});

describe("item 3: an alert raised during start reaches the push once it is wired", () => {
  it("holds a push told before the wire and sends it when the push is wired", () => {
    const late = lateAlertPush();
    const alerts = new AlertsService({ onNew: (_a, urgent) => late.push(urgent) });
    alerts.raise("record_keyring_missing", { path: "ring.json" }, NOW);
    const sent: boolean[] = [];
    expect(sent).toEqual([]);
    late.wire(urgent => sent.push(urgent));
    expect(sent).toEqual([true]);
    alerts.raise("lane_conflict", { name: "x" }, NOW + 1);                         // after the wire: at once
    expect(sent).toHaveLength(2);
    late.wire(urgent => sent.push(urgent));                                          // wiring again repeats nothing
    expect(sent).toHaveLength(2);
  });

  it("is what main.ts uses for the hub's own alerts", () => {
    const main = readFileSync(MAIN, "utf8");
    expect(main).toContain("lateAlertPush");
    expect(main).not.toMatch(/let alertPush:/);
  });
});

describe("item 4: the history's `since` is true under a lane filter", () => {
  it("names the lane's first date for a filtered page, and the topic's for the whole", () => {
    const { records } = open();
    records.append(line({ text: "topic line", lane: "lane-a", at: Date.parse("2026-11-02T10:00:00Z") }));
    records.append(line({ text: "later lane line", lane: "lane-b", at: Date.parse("2026-11-20T10:00:00Z") }));
    const since = (laneId?: string) => {
      const r = records.history({ topic: "t-web", viewer: OWNER, ...(laneId ? { laneId } : {}) });
      if (!r.ok) throw new Error(r.detail);
      return r.page.since;
    };
    expect(since()).toBe("That is everything since the topic began on 2 November.");
    expect(since("lane-b")).not.toContain("the topic began");
    expect(since("lane-b")).toBe("That is everything on this lane since 20 November.");
  });
});

describe("item 5: domain.md says exactly what holds", () => {
  const rule = (id: string) => readFileSync(join(ROOT, "docs/domain.md"), "utf8").split("\n").find(l => l.startsWith(`| ${id} |`)) ?? "";
  it("RC2 names the text that stays in the clear, and RC6 the digests a rollback must read", () => {
    expect(rule("RC2")).toMatch(/board/i);
    expect(rule("RC2")).toMatch(/clear/i);
    expect(rule("RC6")).toMatch(/audit/i);
    expect(rule("RC6")).toMatch(/sha256|plain/i);
    expect(rule("RC6")).toMatch(/rollback|release/i);
  });
});

describe("item 6: a changed value never fails the history", () => {
  it("reads a samples value that was changed as the notice, and the page lists", () => {
    const { store, records } = open();
    records.append(line({ text: "one", samples: ["sample a"], count: 1 }));
    records.append(line({ text: "two", samples: ["sample b"], count: 1, at: NOW + 1000 }));
    store.db.exec("DROP TRIGGER record_entries_no_rewrite");                         // someone with the file in hand
    const other = store.db.prepare("SELECT samples FROM record_entries WHERE id = 'h2'").get() as { samples: string };
    store.db.prepare("UPDATE record_entries SET samples = ? WHERE id = 'h1'").run(other.samples);   // a value moved to another place
    const r = records.history({ topic: "t-web", viewer: OWNER });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const events = r.page.days.flatMap(d => d.entries).flatMap(e => (e.kind === "event" ? [e] : []));
    expect(events.map(e => e.text).sort()).toEqual(["one", "two"]);
    expect(events.find(e => e.id === "h1")?.samples).toEqual([SEALED_NOTICE]);
    expect(events.find(e => e.id === "h2")?.samples).toEqual(["sample b"]);
  });
});

describe("item 7: the test-run guard reads the process too", () => {
  it("refuses the real home's keyring under vitest even when the env passed in does not say so", () => {
    const account = { realHome: home };
    expect(() => openKeyring({ ...account, env: { MORNDO_HOME: dir }, home })).toThrow(/test/i);
    expect(existsSync(join(home, ".config"))).toBe(false);
    vi.stubEnv("VITEST", "");                                                         // outside a test runner, as before
    expect(openKeyring({ ...account, env: { MORNDO_HOME: dir }, home }).created).toBe(true);
  });
});

describe("item 8: only a folder the hub made is narrowed", () => {
  it("leaves $HOME alone when MORNDO_RECORD_KEYS names a file in it, and says so", () => {
    chmodSync(home, 0o755);
    const lines: string[] = [];
    const path = join(home, "keys.json");
    const ring = openKeyring({ env: { MORNDO_RECORD_KEYS: path, HOME: home }, realHome: join(home, "elsewhere"), warn: l => lines.push(l) });
    expect(ring.path).toBe(path);
    expect(mode(home)).toBe(0o755);                                                   // not narrowed
    expect(lines.filter(l => l.includes(home))).toHaveLength(1);                      // one warning that names the folder
    expect(mode(path)).toBe(0o600);                                                   // the file still is
  });

  it("still narrows a folder it made, and the hub's own ~/.config/morndo", () => {
    const made = join(home, "fresh", "keys");
    openKeyring({ path: join(made, "ring.json") });
    expect(mode(made)).toBe(0o700);
    const own = join(home, ".config", "morndo");
    mkdirSync(own, { recursive: true });
    chmodSync(own, 0o755);
    openKeyring({ env: {}, home, realHome: join(home, "elsewhere") });
    expect(mode(own)).toBe(0o700);
  });
});

describe("item 9: the one-time VACUUM runs only when the pass blanked text", () => {
  const vacuums = () => vi.spyOn(Database.prototype, "exec");
  const ran = (spy: ReturnType<typeof vacuums>) => spy.mock.calls.filter(c => /^\s*VACUUM/i.test(String(c[0]))).length;

  it("starts a v0.4.0-shaped database with no VACUUM", () => {
    const old = new Database(join(dir, "morndo.db"));
    old.pragma("journal_mode = WAL");
    migrate(old, MIGRATIONS.slice(0, 29));                                            // the released schema
    old.close();
    const spy = vacuums();
    const store = new Store(dir, { keys: openKeyring({ path: ringPath() }) });
    expect(ran(spy)).toBe(0);
    store.close();
  });

  it("vacuums once after it blanked text, and not at the next start", async () => {
    const first = open();
    await shut();
    const older = new Database(join(dir, "morndo.db"));
    older.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at, body) VALUES ('hub:ep1:r1', 'command', 'ep1', 's1', 'r1', 1, 'queued', 1, 'Left in the clear')").run();
    older.close();
    void first;
    const spy = vacuums();
    open();
    expect(ran(spy)).toBe(1);
    await shut();
    open();
    expect(ran(spy)).toBe(1);
  });
});

describe("item 10: the alert names the file, not the host's path", () => {
  it("carries the file name only; the hub's log keeps the full path", () => {
    const log = stderr();
    const { store } = (() => { const a = open(); return a; })();
    log.stop();
    expect(store.keyringLost).toBe(false);
    const lost = { keyringLost: true, keyringPath: "/home/sample-user/.config/morndo/record-keys.json" } as Pick<Store, "keyringLost" | "keyringPath">;
    const alerts = new AlertsService();
    expect(raiseKeyringMissing(alerts, lost, NOW)).toBe(true);
    const item = alerts.view().items[0];
    expect(item?.detail).toEqual({ file: "record-keys.json" });
    expect(JSON.stringify(alerts.view())).not.toContain("sample-user");
  });

  it("keeps the full path in the log line of a real lost-keyring start", async () => {
    const a = open();
    a.records.append(line());
    await shut();
    rmSync(ringPath());
    const log = stderr();
    open();
    log.stop();
    expect(log.lines.filter(l => /keyring/i.test(l) && l.includes(ringPath()))).toHaveLength(1);
  });
});

describe("item 11: an unknown first word is a usage error", () => {
  const run = (...argv: string[]) => spawnSync(process.execPath, ["--no-warnings", MAIN, ...argv], {
    env: { PATH: process.env.PATH, HOME: home, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: ringPath() }, encoding: "utf8", timeout: 60_000,
  });
  it("prints the usage on stderr and exits 2, opening nothing", () => {
    const r = run("frobnicate");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("morndo: your agents");
    expect(r.stdout).toBe("");
    expect(existsSync(join(dir, "morndo.db"))).toBe(false);
    expect(existsSync(ringPath())).toBe(false);
  });
  it("still prints the usage and exits 0 when it is asked for", () => {
    for (const word of ["help", "--help", "-h"]) {
      const r = run(word);
      expect(r.status, word).toBe(0);
      expect(r.stdout, word).toContain("morndo: your agents");
    }
  });
});

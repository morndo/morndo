// Round 04 of S2: what the third review found. The one-time VACUUM runs only when the pass sealed or cleared a value that held
// text; the protocol's alert note says what is sent; a plain delivered-message digest is converted at every start by its own
// form; a database an unreleased build of the record made is refused with one plain line; an alert raised during a real start
// reaches a wired push. Temporary folders only; the real keyring path is never opened.
import Database from "better-sqlite3";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createECDH } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { Store, UnreleasedRecordBuild } from "../src/adapters/store.ts";
import { testKeyring } from "./helpers/keyring.ts";

const ROOT = join(import.meta.dirname, "../../..");
const MAIN = join(import.meta.dirname, "../src/main.ts");
let home = "";
let dir = "";
let keys = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "morndo-round4-home-"));
  dir = mkdtempSync(join(tmpdir(), "morndo-round4-data-"));
  keys = mkdtempSync(join(tmpdir(), "morndo-round4-keys-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of [home, dir, keys]) rmSync(d, { recursive: true, force: true });
});
const ringPath = () => join(keys, "ring.json");
const PLAIN = "a".repeat(64);                                     // a plain sha256 hex, as a build from main writes it

function earlierDb(upTo: number): Database.Database {
  const old = new Database(join(dir, "morndo.db"));
  old.pragma("journal_mode = WAL");
  migrate(old, MIGRATIONS.slice(0, upTo));
  return old;
}

describe("item 1: the VACUUM runs only when the pass sealed or cleared a value that held text", () => {
  const vacuums = () => vi.spyOn(Database.prototype, "exec");
  const ran = (spy: ReturnType<typeof vacuums>) => spy.mock.calls.filter(c => /^\s*VACUUM/i.test(String(c[0]))).length;

  it("starts a v0.4.0 database that holds delivered rows (which never held text) with no VACUUM", () => {
    const old = earlierDb(29);                                                      // the released schema: no body column
    old.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at) VALUES ('hub:ep1:r1', 'command', 'ep1', 's1', 'r1', 1, 'delivered', 1)").run();
    old.close();
    const spy = vacuums();
    const store = new Store(dir, { keys: openKeyring({ path: ringPath() }) });
    expect(ran(spy)).toBe(0);
    expect(store.setting("record.vacuum-due")).toBeNull();
    store.close();
  });

  it("still vacuums once for a row an earlier build cleared after it held text (its length is kept)", () => {
    const old = earlierDb(35);
    old.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at, body_len, body_digest) VALUES ('hub:ep1:r1', 'command', 'ep1', 's1', 'r1', 1, 'delivered', 1, 12, ?)").run(PLAIN);
    old.close();
    const spy = vacuums();
    new Store(dir, { keys: openKeyring({ path: ringPath() }) }).close();
    expect(ran(spy)).toBe(1);
  });
});

describe("item 2: the protocol's alert note says what is sent", () => {
  it("names `{ file }` and says keys are added, never replaced", () => {
    const text = readFileSync(join(ROOT, "packages/protocol/src/fleet.ts"), "utf8");
    const note = text.slice(text.indexOf("// record_keyring_missing:"), text.indexOf("export const ALERT_KINDS"));
    expect(note).toContain("detail.file");
    expect(note).toMatch(/added, never replaced/);
    expect(note).not.toMatch(/detail\.path|file to put back/);
  });
});

describe("item 3: a delivered message's plain digest is converted at every start", () => {
  const digests = () => {
    const raw = new Database(join(dir, "morndo.db"));
    const found = raw.prepare("SELECT delivery_id, body_digest FROM manager_deliveries ORDER BY delivery_id").all() as { delivery_id: string; body_digest: string | null }[];
    raw.close();
    return found;
  };
  const insert = (id: string, digest: string) => {
    const raw = new Database(join(dir, "morndo.db"));
    raw.prepare("INSERT INTO manager_deliveries (delivery_id, kind, endpoint_id, session_id, request_id, queued_at, state, updated_at, body_len, body_digest, sealed) VALUES (?, 'command', 'ep1', 's1', ?, 1, 'delivered', 1, 5, ?, 1)").run(id, id, digest);
    raw.close();
  };

  it("converts a plain digest written after the first start (a rollback and an update again), and leaves a converted one alone", () => {
    new Store(dir, { keys: openKeyring({ path: ringPath() }) }).close();            // the first start: nothing to convert, the one-time mark is set
    insert("hub:ep1:a", PLAIN);                                                      // a main-based build delivers a message
    const first = new Store(dir, { keys: openKeyring({ path: ringPath() }) });
    const expected = first.seals.earlier(PLAIN);
    first.close();
    expect(digests()).toEqual([{ delivery_id: "hub:ep1:a", body_digest: expected }]);
    expect(expected).toMatch(/^l1:[0-9a-f]{64}$/);
    new Store(dir, { keys: openKeyring({ path: ringPath() }) }).close();            // converted once, not again
    expect(digests()[0]?.body_digest).toBe(expected);
  });

  it("writes its own digest in a tagged form that a later start leaves as it is", () => {
    const store = new Store(dir, { keys: openKeyring({ path: ringPath() }) });
    store.saveManagerDelivery({ deliveryId: "hub:ep1:b", kind: "command", escalationId: null, ask: null, choice: null, endpointId: "ep1", sessionId: "s1", requestId: "b", queuedAt: 1, state: "sending", updatedAt: 1, body: "made-up words", retry: null, ttlMs: null });
    store.setManagerDeliveryState("hub:ep1:b", "delivered", 2);
    const own = digests()[0]?.body_digest;
    store.close();
    expect(own).toBe(`m1:${new Store(dir, { keys: openKeyring({ path: ringPath() }) }).seals.hmac("made-up words", "delivered")}`);
    expect(digests()[0]?.body_digest).toBe(own);
  });
});

describe("item 4: a database an unreleased build of the record made is refused with one plain line", () => {
  const unreleased = () => {
    const old = earlierDb(36);
    for (const t of ["cockpit_comments", "cockpit_comment_messages", "manager_deliveries"]) old.exec(`ALTER TABLE ${t} DROP COLUMN sealed`);
    old.close();
  };

  it("throws a plain error from the store, never a SQL one, and changes nothing", () => {
    unreleased();
    let caught: unknown;
    try { new Store(dir, { keys: openKeyring({ path: ringPath() }) }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(UnreleasedRecordBuild);
    const said = (caught as Error).message;
    expect(said).toMatch(/unreleased build/);
    expect(said).toMatch(/copy .*before/);
    expect(said).not.toMatch(/no such column|SQLITE/i);
    const raw = new Database(join(dir, "morndo.db"));
    expect(raw.prepare("SELECT count(*) AS n FROM pragma_table_info('manager_deliveries') WHERE name = 'sealed'").get()).toEqual({ n: 0 });
    raw.close();
  });

  it("is what `morndo serve` says: one line, exit 78, no stack", () => {
    unreleased();
    const r = spawnSync(process.execPath, ["--no-warnings", MAIN, "serve"], {
      env: { PATH: process.env.PATH, HOME: home, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: testKeyring(), MORNDO_PORT: "0" }, encoding: "utf8", timeout: 60_000,
    });
    expect(r.status).toBe(78);
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toMatch(/unreleased build/);
    expect(out).not.toMatch(/no such column|SqliteError|\n\s+at /);
  });
});

describe("item 5: an alert raised during a real start reaches a wired push", () => {
  let server: Server | null = null;
  let child: ChildProcess | null = null;
  afterEach(async () => {
    if (child && child.exitCode === null) { child.kill("SIGKILL"); await new Promise(r => child?.once("exit", r)); }
    await new Promise<void>(r => (server ? server.close(() => r()) : r()));
  });

  it("sends a push to a subscribed device when the start finds the keyring lost", async () => {
    const seed = new Store(dir, { keys: openKeyring({ path: join(keys, "seed.json") }) });
    seed.saveSetting("record.key-ids", ["lost-key"]);                                // sealed text names a key the hub's keyring lacks
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const posts: string[] = [];
    server = createServer((req, res) => { posts.push(`${req.method} ${req.url}`); req.resume(); res.statusCode = 201; res.end(); });
    await new Promise<void>(r => server?.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    seed.savePushSubscription("ep-sample", { endpoint: `${origin}/push/sample`, p256dh: ua.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 5).toString("base64url") }, 1);
    seed.close();
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, MORNDO_HOME: dir, MORNDO_RECORD_KEYS: testKeyring(), MORNDO_PORT: "0", MORNDO_PUSH_EXTRA_ORIGINS: origin };
    let out = "";
    child = spawn(process.execPath, ["--no-warnings", MAIN, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { out += d.toString(); });
    const until = Date.now() + 30_000;
    while (posts.length === 0 && Date.now() < until) await new Promise(r => setTimeout(r, 100));
    expect(out).toMatch(/missing a key/);
    expect(posts, out).toEqual(["POST /push/sample"]);
  }, 60_000);
});

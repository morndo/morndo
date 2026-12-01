// Chat text the hub already keeps, sealed (H37): comment text, the quote a comment holds, a reply's dedupe hash, and the
// text of a Manager delivery that is still to be sent. Real SQLite files in a temp dir; made-up people and words.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FleetClient } from "@morndo/fleet-client";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor, CommentPageView } from "@morndo/cockpit-api";
import { fleetDeliveries } from "../src/adapters/fleet-deliveries.ts";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { owner } from "../src/application/cockpit.ts";
import { CockpitComments } from "../src/application/cockpit-comments.ts";
import { ManagerQueue, SENDING_DROP_AFTER_MS } from "../src/application/manager-queue.ts";

const NOW = Date.parse("2026-11-29T06:00:00Z");
const FEAT_TIP = 35;                                                         // the schema at the feat tip, before the record's migration
let dir = "";
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

const person = owner("Sample owner");
const manager: Actor = { ...person, id: "manager", kind: "agent", name: "Manager" };
const endpoint = endpointId("sample-endpoint");
const caller = {
  session: { id: sessionId("sample-session"), endpointId: endpoint, startedAt: NOW, lastSeenAt: NOW, verifiedAt: NOW, endedAt: null, endReason: null },
  endpoint: { id: endpoint, name: "Sample device", credential: { id: "c", publicKey: new Uint8Array([0]), counter: 0, transports: [] }, pairedAt: NOW, pairedWith: "p" as never, lastSeenAt: NOW, revokedAt: null },
} as Authenticated;
const lede = { overnight: [], lede: "The lede reads quietly this morning." } as unknown as CommentPageView;

function open(at: string = dir) {
  if (!at) { dir = mkdtempSync(join(tmpdir(), "morndo-comment-seal-")); at = dir; }
  const store = new Store(at);
  const service = new CockpitComments({
    store, now: () => NOW, author: person, page: () => lede, recipient: () => ({ actor: manager, worker: null }),
    deliver: async () => true, publish: () => {},
  });
  closers.push(async () => { await service.close(); store.close(); });
  return { store, service };
}
const create = (service: CockpitComments) => {
  const made = service.command({
    type: "comment.create", page: { kind: "brief" },
    target: { kind: "words", item: { kind: "briefLine", id: "lede", label: "Lede" }, words: { field: "lede", start: 4, end: 8, quote: "lede" } },
    text: "Please check the zebra sample.",
  }, "create-1", caller);
  if (!made.ok) throw new Error(made.detail);
  return made.comment;
};
const bytesOf = (...names: string[]) => names.map(n => join(dir, n)).filter(existsSync).map(p => readFileSync(p));

describe("comment text", () => {
  it("writes new comment text sealed and reads it back unchanged", () => {
    const { store, service } = open();
    const comment = create(service);
    expect(service.read(comment.id)?.messages.map(m => m.text)).toEqual(["Please check the zebra sample."]);
    expect(service.read(comment.id)?.target).toMatchObject({ kind: "words", words: { quote: "lede" } });
    const message = store.db.prepare("SELECT body FROM cockpit_comment_messages").get() as { body: string };
    const record = JSON.parse(message.body) as { text: string; author: { kind: string } };
    expect(record.text).toMatch(/^s1\./);
    expect(message.body).not.toContain("zebra");
    const head = store.db.prepare("SELECT body FROM cockpit_comments").get() as { body: string };
    const stored = JSON.parse(head.body) as { target: { words: { quote: string } } };
    expect(stored.target.words.quote).toMatch(/^s1\./);                      // the quote is sealed too
    expect(store.db.prepare("SELECT json_extract(body, '$.author.kind') AS kind FROM cockpit_comment_messages").get()).toEqual({ kind: "person" });
    expect(store.db.prepare("SELECT json_extract(body, '$.author.kind') AS kind FROM cockpit_comments").get()).toEqual({ kind: "person" });
    store.db.pragma("wal_checkpoint(PASSIVE)");
    for (const bytes of bytesOf("morndo.db", "morndo.db-wal")) expect(bytes.includes(Buffer.from("zebra"))).toBe(false);
  });

  it("seals and blanks comment rows an earlier build wrote, once", async () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-comment-seal-"));
    const old = new Database(join(dir, "morndo.db"));
    old.pragma("journal_mode = WAL");
    migrate(old, MIGRATIONS.slice(0, FEAT_TIP));                             // a database at the feat tip
    const head = { id: "c-old", page: { kind: "brief" }, target: { kind: "words", item: { kind: "briefLine", id: "lede", label: "Lede" }, words: { field: "lede", start: 4, end: 8, quote: "lede" } }, author: person, at: "2026-11-28T10:00:00.000Z", recipient: manager };
    old.prepare("INSERT INTO cockpit_comments (id, page_key, body, worker_id, worker_name, source_hash, resolved) VALUES ('c-old', 'brief', ?, NULL, NULL, NULL, 0)").run(JSON.stringify(head));
    old.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-1', 'c-old', ?)").run(JSON.stringify({ id: "cm-1", author: person, at: "2026-11-28T10:00:00.000Z", text: "An old zebra comment." }));
    old.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-2', 'c-old', ?)").run(JSON.stringify({ id: "cm-2", author: manager, at: "2026-11-28T10:01:00.000Z", text: "An old zebra answer." }));
    old.close();
    expect(readFileSync(join(dir, "morndo.db")).includes(Buffer.from("zebra")) || bytesOf("morndo.db-wal").some(b => b.includes(Buffer.from("zebra")))).toBe(true);

    let first = open();
    const rows = () => first.store.db.prepare("SELECT body FROM cockpit_comments UNION ALL SELECT body FROM cockpit_comment_messages ORDER BY 1").all() as { body: string }[];
    expect(first.service.read("c-old")?.messages.map(m => m.text)).toEqual(["An old zebra comment.", "An old zebra answer."]);
    expect(first.service.read("c-old")?.target).toMatchObject({ words: { quote: "lede" } });
    const sealed = rows();
    expect(JSON.stringify(sealed)).not.toContain("zebra");
    expect(JSON.stringify(sealed)).not.toContain('"quote":"lede"');
    expect(sealed.every(r => /"(text|quote)":"s1\./.test(r.body))).toBe(true);
    first.store.db.pragma("wal_checkpoint(TRUNCATE)");
    for (const bytes of bytesOf("morndo.db", "morndo.db-wal")) expect(bytes.includes(Buffer.from("zebra"))).toBe(false);   // the plaintext is blanked
    await closers.pop()?.();
    first = open();                                                          // a second start
    expect(rows()).toEqual(sealed);                                          // changes nothing, not one byte of a value
    expect(first.service.read("c-old")?.messages.map(m => m.text)).toEqual(["An old zebra comment.", "An old zebra answer."]);
  });
});

describe("the reply dedupe", () => {
  it("a reply the hub already took is still recognised", () => {
    const { store, service } = open();
    const comment = create(service);
    service.ingest(null, `[reply ${comment.id}] The sample is fine.`, NOW, "turn-1");
    service.ingest(null, `[reply ${comment.id}] The sample is fine.`, NOW, "turn-1");        // read again from the transcript
    expect(service.read(comment.id)?.messages.map(m => m.text)).toEqual(["Please check the zebra sample.", "The sample is fine."]);
    const fingerprints = (store.db.prepare("SELECT fingerprint FROM cockpit_comment_replies").all() as { fingerprint: string }[]).map(r => r.fingerprint);
    expect(fingerprints.length).toBeGreaterThan(0);
    const plain = (...claim: (string | null)[]) => createHash("sha256").update(JSON.stringify(claim)).digest("hex");
    for (const guess of [plain("source", "turn-1", "The sample is fine."), plain(null, "The sample is fine."), plain("sourced", "The sample is fine.")]) {
      expect(fingerprints, "a copy of the database cannot confirm a guessed reply with plain sha256").not.toContain(guess);
    }
    expect(fingerprints.every(f => /^m1:[0-9a-f]{64}$/.test(f))).toBe(true);        // HMAC-SHA256, tagged
  });

  it("keeps recognising a reply an earlier build took, and drops its plain hash", () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-comment-seal-"));
    const old = new Database(join(dir, "morndo.db"));
    migrate(old, MIGRATIONS.slice(0, FEAT_TIP));
    const head = { id: "c-old", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, author: person, at: "2026-11-28T10:00:00.000Z", recipient: manager };
    old.prepare("INSERT INTO cockpit_comments (id, page_key, body) VALUES ('c-old', 'brief', ?)").run(JSON.stringify(head));
    old.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-1', 'c-old', ?)").run(JSON.stringify({ id: "cm-1", author: person, at: "2026-11-28T10:00:00.000Z", text: "Question?" }));
    old.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES ('cm-2', 'c-old', ?)").run(JSON.stringify({ id: "cm-2", author: manager, at: "2026-11-28T10:01:00.000Z", text: "Earlier answer." }));
    const legacy = createHash("sha256").update(JSON.stringify([null, "Earlier answer."])).digest("hex");
    old.prepare("INSERT INTO cockpit_comment_replies VALUES ('c-old', ?)").run(legacy);
    old.close();
    const { store, service } = open();
    expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_comment_replies WHERE fingerprint = ?").get(legacy)).toEqual({ n: 0 });
    service.ingest(null, "[reply c-old] Earlier answer.", NOW, undefined);
    expect(service.read("c-old")?.messages.map(m => m.text)).toEqual(["Question?", "Earlier answer."]);   // not posted twice
  });
});

describe("pending Manager delivery text", () => {
  const SID = "33333333-3333-4333-8333-333333333333";
  function world(answer: () => unknown) {
    const store = new Store(dir);
    const sent: string[] = [];
    const client = {
      lanes: async () => [{ name: "manager", node: "pc", workerId: `pc.session.${SID}`, conflict: false }],
      managerHeld: async () => false,
      sessionOp: async (_node: unknown, _op: unknown, args: { text: string }) => { sent.push(args.text); return answer(); },
      deliver: async () => { throw new Error("the window is not used"); },
      events: () => () => {}, async cancelDelivery() { return null; }, async delivery() { return null; },
      async caps() { return { stickyLanes: ["manager"] }; }, async nodes() { return [{ name: "pc", status: "online" }]; },
    } as unknown as FleetClient;
    let now = NOW;
    const q = new ManagerQueue({ store, deliveries: fleetDeliveries(client), lane: "manager", on: true, now: () => now, pollMs: 60_000 });
    const close = () => { q.stop(); store.close(); };
    return { store, q, sent, close, at: (t: number) => { now = t; } };
  }

  it("pending Manager delivery text is sealed and a restart still sends it", async () => {
    dir = mkdtempSync(join(tmpdir(), "morndo-comment-seal-"));
    const text = "the harbour zebra note";
    const lost = { ok: false, error: { code: "internal", executed: "maybe", message: "the answer was lost" } };
    const first = world(() => lost);
    const put = await first.q.put({ deliveryId: "hub:ep1:r1", kind: "command", escalationId: null, ask: null, choice: null, endpointId: "ep1", sessionId: "s1", requestId: "r1", queuedAt: NOW }, text);
    expect(put).toMatchObject({ ok: false, problem: "uncertain" });
    const raw = first.store.db.prepare("SELECT body FROM manager_deliveries WHERE delivery_id = 'hub:ep1:r1'").get() as { body: string };
    expect(raw.body).toMatch(/^s1\./);
    expect(raw.body).not.toContain("zebra");
    first.store.db.pragma("wal_checkpoint(PASSIVE)");
    for (const bytes of bytesOf("morndo.db", "morndo.db-wal")) expect(bytes.includes(Buffer.from("zebra"))).toBe(false);
    first.close();                                                           // the hub stops
    const second = world(() => ({ ok: true, result: { ok: true } }));       // and starts again
    second.at(NOW + SENDING_DROP_AFTER_MS + 1);
    await second.q.poll();
    expect(second.sent).toEqual([text]);                                     // the text came back intact
    expect(second.store.managerDelivery("hub:ep1:r1")?.state).toBe("delivered");
    second.close();
  });
});

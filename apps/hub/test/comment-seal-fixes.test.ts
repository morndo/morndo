// Round 02 of S2: what the fresh review found about the sealed chat text. Reply dedupe across the upgrade, text that is
// shaped like a sealed value, plaintext left in free pages, and the hashes of a person's words. Real SQLite files in a
// temp dir; made-up people and words; every keyring is a file in the test's own temp folder.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointId, sessionId } from "@morndo/domain";
import type { Actor, CommentPageView } from "@morndo/cockpit-api";
import { MIGRATIONS, migrate } from "../src/adapters/migrations.ts";
import { openKeyring } from "../src/adapters/record-keys.ts";
import { SEALED_NOTICE } from "../src/adapters/record-seal.ts";
import { Store } from "../src/adapters/store.ts";
import type { Authenticated } from "../src/application/access-service.ts";
import { owner } from "../src/application/cockpit.ts";
import { CockpitComments } from "../src/application/cockpit-comments.ts";
import { commandFingerprint } from "../src/application/session-commands.ts";

const NOW = Date.parse("2026-11-29T06:00:00Z");
const FEAT_TIP = 35;
let dir = "";
let keyDir = "";
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const d of [dir, keyDir]) if (d) rmSync(d, { recursive: true, force: true });
  dir = ""; keyDir = "";
});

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

function scratch() {
  if (!dir) { dir = mkdtempSync(join(tmpdir(), "morndo-seal-fixes-")); keyDir = mkdtempSync(join(tmpdir(), "morndo-seal-fixes-keys-")); }
}
const ringPath = () => join(keyDir, "ring.json");
function open(o: { ring?: string } = {}) {
  scratch();
  const keys = openKeyring({ path: o.ring ?? ringPath() });
  const store = new Store(dir, { keys });
  const service = new CockpitComments({
    store, now: () => NOW, author: person, page: () => lede, recipient: () => ({ actor: manager, worker: null }),
    deliver: async () => true, publish: () => {},
  });
  closers.push(async () => { await service.close(); store.close(); });
  return { store, service, keys };
}
const create = (service: CockpitComments, text: string, key: string) => {
  const made = service.command({ type: "comment.create", page, target: wordsTarget, text }, key, caller);
  if (!made.ok) throw new Error(made.detail);
  return made.comment;
};
const plain = (...claim: (string | null)[]) => createHash("sha256").update(JSON.stringify(claim)).digest("hex");
const bytes = (...names: string[]) => names.map(n => join(dir, n)).filter(existsSync).map(p => readFileSync(p));

/** A database an earlier build (the feat tip, migration 35) left. */
function seedEarlier(fill: (db: Database.Database) => void) {
  scratch();
  const old = new Database(join(dir, "morndo.db"));
  old.pragma("journal_mode = WAL");
  migrate(old, MIGRATIONS.slice(0, FEAT_TIP));
  fill(old);
  old.close();
}
const headOf = (id: string) => ({ id, page, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, author: person, at: "2026-11-28T10:00:00.000Z", recipient: manager });
const addHead = (db: Database.Database, id: string) => db.prepare("INSERT INTO cockpit_comments (id, page_key, body) VALUES (?, 'brief', ?)").run(id, JSON.stringify(headOf(id)));
const addMessage = (db: Database.Database, id: string, comment: string, author: Actor, text: string) =>
  db.prepare("INSERT INTO cockpit_comment_messages (id, comment_id, body) VALUES (?, ?, ?)").run(id, comment, JSON.stringify({ id, author, at: "2026-11-28T10:00:00.000Z", text }));

describe("item 1: a reply the hub already took stays recognised, in every form it came in", () => {
  it("keeps one copy of each answer after the transcript is read again", async () => {
    seedEarlier(db => {
      addHead(db, "c-old");
      addMessage(db, "cm-1", "c-old", person, "Question?");
      addMessage(db, "cm-2", "c-old", manager, "Answer A.");                       // taken as "[reply c-old] [to cm-1] Answer A."
      addMessage(db, "cm-3", "c-old", manager, "Answer B.");                       // taken from a transcript turn "turn-7"
      addMessage(db, "cm-4", "c-old", manager, "Answer C.");                       // a bare reply
      addMessage(db, "cm-5", "c-old", manager, "Answer D.");                       // the same words, twice, from two turns
      addMessage(db, "cm-6", "c-old", manager, "Answer D.");
      const add = db.prepare("INSERT INTO cockpit_comment_replies VALUES ('c-old', ?)");
      for (const claim of [
        ["cm-1", "Answer A."],
        ["source", "turn-7", "Answer B."], ["sourced", "Answer B."], [null, "Answer B."],
        [null, "Answer C."],
        ["source", "turn-8", "Answer D."], ["sourced", "Answer D."], [null, "Answer D."], ["source", "turn-9", "Answer D."],
      ] as (string | null)[][]) add.run(plain(...claim));
    });
    const reads = (service: CockpitComments) => {
      service.ingest(null, "[reply c-old] [to cm-1] Answer A.", NOW);
      service.ingest(null, "[reply c-old] Answer B.", NOW, "turn-7");
      service.ingest(null, "[reply c-old] Answer C.", NOW);
      service.ingest(null, "[reply c-old] Answer D.", NOW, "turn-8");
      service.ingest(null, "[reply c-old] Answer D.", NOW, "turn-9");
    };
    const expected = ["Question?", "Answer A.", "Answer B.", "Answer C.", "Answer D.", "Answer D."];
    const first = open();
    reads(first.service);
    expect(first.service.read("c-old")?.messages.map(m => m.text)).toEqual(expected);
    const left = (first.store.db.prepare("SELECT fingerprint FROM cockpit_comment_replies").all() as { fingerprint: string }[]).map(r => r.fingerprint);
    for (const guess of [plain("cm-1", "Answer A."), plain(null, "Answer C."), plain("source", "turn-7", "Answer B.")]) expect(left).not.toContain(guess);
    await closers.pop()?.();
    const second = open();                                                         // another start, the tail read again
    reads(second.service);
    expect(second.service.read("c-old")?.messages.map(m => m.text)).toEqual(expected);
  });
});

describe("item 2: text shaped like a sealed value is sealed like any other", () => {
  const looks = (id: string) => `s1.${id}.${"A".repeat(16)}.${"B".repeat(30)}`;

  it("stores a comment and an agent reply of that shape sealed, reads them back as written, and the page lists", () => {
    const { store, service, keys } = open();
    const first = create(service, "Please check the zebra sample.", "k1");
    const copied = (JSON.parse((store.db.prepare("SELECT body FROM cockpit_comment_messages").get() as { body: string }).body) as { text: string }).text;
    expect(copied).toMatch(/^s1\./);                                               // a value copied out of this very database
    const second = create(service, copied, "k2");
    const unknown = looks("kunknown00000");
    const third = create(service, unknown, "k3");
    const own = looks(keys.current);                                               // this hub's key id, a made-up body
    const fourth = create(service, own, "k4");
    service.ingest(null, `[reply ${first.id}] ${copied}`, NOW);                    // an agent answers with that value too
    service.ingest(null, `[reply ${fourth.id}] ${own}`, NOW + 1);
    const listed = service.list(page);
    expect(listed.items).toHaveLength(4);
    const text = (id: string) => service.read(id)?.messages.map(m => m.text);
    expect(text(first.id)).toEqual(["Please check the zebra sample.", copied]);
    expect(text(second.id)).toEqual([copied]);
    expect(text(third.id)).toEqual([unknown]);
    expect(text(fourth.id)).toEqual([own, own]);
    for (const row of store.db.prepare("SELECT id, body FROM cockpit_comment_messages").all() as { id: string; body: string }[]) {
      const stored = (JSON.parse(row.body) as { text: string }).text;
      expect(store.seals.open(stored, { table: "cockpit_comment_messages", row: row.id, column: "body.text" }), "every stored text opens as sealed").toBeTypeOf("string");
    }
  });

  it("seals an earlier build's row of that shape once, and reads it back as written", async () => {
    const lookalike = looks("kunknown00000");
    seedEarlier(db => { addHead(db, "c-old"); addMessage(db, "cm-1", "c-old", person, lookalike); });
    const first = open();
    expect(first.service.read("c-old")?.messages.map(m => m.text)).toEqual([lookalike]);
    const stored = () => (first.store.db.prepare("SELECT body FROM cockpit_comment_messages").get() as { body: string }).body;
    const once = stored();
    expect(once).not.toBe(JSON.stringify({ id: "cm-1", author: person, at: "2026-11-28T10:00:00.000Z", text: lookalike }));
    await closers.pop()?.();
    const second = open();
    expect((second.store.db.prepare("SELECT body FROM cockpit_comment_messages").get() as { body: string }).body).toBe(once);   // sealed once, not again
    expect(second.service.read("c-old")?.messages.map(m => m.text)).toEqual([lookalike]);
  });

  it("a value that cannot be opened never makes a list or a page throw: it reads as the sealed-key notice", () => {
    const { store, service } = open();
    const one = create(service, "A first note.", "k1");
    create(service, "A second note.", "k2");
    const row = store.db.prepare("SELECT id, body FROM cockpit_comment_messages ORDER BY rowid LIMIT 1").get() as { id: string; body: string };
    const message = JSON.parse(row.body) as { text: string };
    message.text = `${message.text.slice(0, -4)}AAAA`;                               // one value changed in the file
    store.db.prepare("UPDATE cockpit_comment_messages SET body = ? WHERE id = ?").run(JSON.stringify(message), row.id);
    expect(() => service.list(page)).not.toThrow();
    expect(service.read(one.id)?.messages.map(m => m.text)).toEqual([SEALED_NOTICE]);
    expect(service.list(page).items.map(i => i.messages.map(m => m.text)).flat().sort()).toEqual(["A second note.", SEALED_NOTICE].sort());
  });
});

describe("item 3: no readable earlier text in the database file, free pages included", () => {
  it("blanks text an earlier build had already freed, in the file and its write-ahead log", () => {
    const marker = "harbour-zebra-marker";
    seedEarlier(db => {
      db.prepare(`INSERT INTO manager_deliveries (delivery_id, kind, escalation_id, ask, choice, endpoint_id, session_id, request_id, queued_at, state, updated_at, body)
        VALUES ('hub:comment:cm-9', 'command', NULL, NULL, NULL, 'ep1', 's1', 'r1', 1, 'sending', 1, ?)`).run(`Comment on "Outcomes".\n\n${marker} ${"x".repeat(200)}`);
    });
    const old = new Database(join(dir, "morndo.db"));                              // the earlier build delivers it and deletes the text the old way
    old.prepare("UPDATE manager_deliveries SET state = 'delivered', body = NULL, body_len = 10, body_digest = 'abc' WHERE delivery_id = 'hub:comment:cm-9'").run();
    old.close();
    expect(bytes("morndo.db", "morndo.db-wal").some(b => b.includes(Buffer.from(marker))), "the text is in the file before the start").toBe(true);
    const { store } = open();
    store.db.pragma("wal_checkpoint(TRUNCATE)");
    for (const b of bytes("morndo.db", "morndo.db-wal")) expect(b.includes(Buffer.from(marker))).toBe(false);
  });
});

describe("item 10: no hash of a person's words that a copy can confirm by guessing", () => {
  it("keys the comment command's fingerprint and the delivered message's digest", () => {
    const { store, service } = open();
    const command = { type: "comment.create", page, target: wordsTarget, text: "Please check the zebra sample." } as const;
    create(service, command.text, "k1");
    const fingerprint = (store.db.prepare("SELECT fingerprint FROM cockpit_comment_commands WHERE key = 'k1'").get() as { fingerprint: string }).fingerprint;
    expect(fingerprint).not.toBe(commandFingerprint(command));
    expect(fingerprint).not.toContain(commandFingerprint(command));
    const again = service.command(command, "k1", caller);                          // the same key and command still replays
    expect(again.ok).toBe(true);
    expect(service.command({ ...command, text: "Another words." }, "k1", caller)).toMatchObject({ ok: false, status: 422 });
    expect(store.db.prepare("SELECT count(*) AS n FROM cockpit_comments").get()).toEqual({ n: 1 });
    // The delivered message's hash is keyed: the same text under another keyring digests differently, and is no plain sha256.
    const text = "the harbour zebra note";
    const digestUnder = (ring: string, at: string) => {
      const d = mkdtempSync(join(tmpdir(), "morndo-seal-fixes-digest-"));
      closers.push(() => rmSync(d, { recursive: true, force: true }));
      const s = new Store(d, { keys: openKeyring({ path: join(keyDir, ring) }) });
      s.saveManagerDelivery({ deliveryId: at, kind: "command", escalationId: null, ask: null, choice: null, endpointId: "e", sessionId: "s", requestId: at, queuedAt: 1, state: "sending", updatedAt: 1, body: text, retry: null, ttlMs: null });
      s.setManagerDeliveryState(at, "delivered", 2);
      const row = s.db.prepare("SELECT body_digest FROM manager_deliveries WHERE delivery_id = ?").get(at) as { body_digest: string };
      s.close();
      return row.body_digest;
    };
    const one = digestUnder("ring-a.json", "d1");
    const two = digestUnder("ring-b.json", "d2");
    expect(one).toMatch(/^m1:[0-9a-f]{64}$/);
    expect(one).not.toBe(createHash("sha256").update(text).digest("hex"));
    expect(one).not.toBe(two);
  });

  it("keeps an earlier build's saved command replaying, and drops its plain hash", () => {
    const command = { type: "comment.reply", commentId: "c-old", text: "Another zebra sample." } as const;
    seedEarlier(db => {
      addHead(db, "c-old");
      addMessage(db, "cm-1", "c-old", person, "Question?");
      db.prepare("INSERT INTO cockpit_comment_commands VALUES ('k-old', ?, 'c-old', 1, 0, 0)").run(commandFingerprint(command));
    });
    const { store, service } = open();
    expect((store.db.prepare("SELECT fingerprint FROM cockpit_comment_commands").all() as { fingerprint: string }[]).map(r => r.fingerprint)).not.toContain(commandFingerprint(command));
    const replay = service.command(command, "k-old", caller);                       // the same key and command: the saved answer, no new message
    expect(replay.ok).toBe(true);
    expect(service.read("c-old")?.messages.map(m => m.text)).toEqual(["Question?"]);
    expect(service.command({ ...command, text: "Different words." }, "k-old", caller)).toMatchObject({ ok: false, status: 422 });
  });
});

// The record's lines and the history read from them (H32 to H34). Real SQLite files in a temp dir; made-up people.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HistoryPage } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { RecordStore, type RecordInput } from "../src/application/record-store.ts";
import { expectContract } from "./helpers/cockpit.ts";

let dir = "";
let store: Store;
let clock = Date.parse("2026-11-30T12:00:00Z");
let zone = "UTC";
let records: RecordStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "morndo-record-"));
  store = new Store(dir);
  clock = Date.parse("2026-11-30T12:00:00Z");
  zone = "UTC";
  records = new RecordStore({ store, now: () => clock, timeZone: () => zone });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const OWNER = { id: "owner", access: "owner" } as const;
const line = (o: Partial<RecordInput> = {}): RecordInput => ({
  at: clock, topic: "t-web", lane: null, actor: { kind: "person", id: "owner", name: "Sample Owner" },
  kind: "task.moved", text: "Moved Fix login to Web app.", ...o,
});
type Viewer = { id: string; access: "owner" | "all" | "stages" | "view" };
const read = (o: { cursor?: string | null; limit?: number; laneId?: string | null; viewer?: Viewer } = {}) =>
  records.history({ topic: "t-web", viewer: o.viewer ?? OWNER, ...(o.cursor !== undefined ? { cursor: o.cursor } : {}), ...(o.limit !== undefined ? { limit: o.limit } : {}), ...(o.laneId !== undefined ? { laneId: o.laneId } : {}) });
const page = (o: Parameters<typeof read>[0] = {}): HistoryPage => {
  const result = read(o);
  if (!result.ok) throw new Error(`${result.status} ${result.detail}`);
  return expectContract<HistoryPage>("HistoryPage", 200, result.page);
};
const events = (p: HistoryPage) => p.days.flatMap(d => d.entries).flatMap(e => (e.kind === "event" ? [e] : []));
const texts = (p: HistoryPage) => p.days.flatMap(d => d.entries).map(e => (e.kind === "event" ? e.text : "--seen--"));

describe("the record's lines", () => {
  it("appends lines in order and never rewrites them", () => {
    const a = records.append(line({ text: "one" }));
    const b = records.append(line({ text: "two", at: clock + 1000 }));
    const c = records.append(line({ text: "three", at: clock + 2000 }));
    expect([a.id, b.id, c.id]).toEqual(["h1", "h2", "h3"]);
    expect(texts(page())).toEqual(["three", "two", "one"]);
    expect(events(page()).map(e => e.undone)).toEqual([false, false, false]);
    records.undo("h2");                                                   // the one thing that changes
    expect(events(page()).map(e => e.undone)).toEqual([false, true, false]);
    for (const sql of ["UPDATE record_entries SET at = 1", "UPDATE record_entries SET kind = 'lane.filed'", "UPDATE record_entries SET text = 'x'", "DELETE FROM record_entries"]) {
      expect(() => store.db.prepare(sql).run(), sql).toThrow(/append-only/i);
    }
    expect(() => records.append(line({ kind: "task.exploded" as never }))).toThrow();     // a closed list of kinds
  });

  it("keeps no plaintext of a line in the database file, its WAL, or an online-backup copy", async () => {
    const marker = "zebra-marker-7f3a";
    records.append(line({ text: `Moved ${marker} to Web app.`, samples: [`sample ${marker}`], count: 2 }));
    expect(texts(page())[0]).toContain(marker);                            // the read still gives it back
    const copy = join(dir, "copy.db");
    await store.db.backup(copy);
    for (const file of [join(dir, "morndo.db"), join(dir, "morndo.db-wal"), copy]) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file).includes(Buffer.from(marker)), file).toBe(false);
    }
    const raw = store.db.prepare("SELECT text, samples FROM record_entries").get() as { text: string; samples: string };
    expect(raw.text).toMatch(/^s1\./);
    expect(raw.samples).toMatch(/^s1\./);
  });
});

describe("the history read", () => {
  it("serves a topic's history newest first, by day in the workspace's time zone", () => {
    zone = "Pacific/Kiritimati";                                            // UTC+14: its date runs ahead of UTC's
    clock = Date.parse("2026-11-30T20:00:00Z");                             // 10:00 on 1 December there
    records.append(line({ text: "older", at: Date.parse("2026-11-27T08:00:00Z") }));                // 22:00 on 27 November there
    records.append(line({ text: "yesterday there", at: Date.parse("2026-11-30T08:00:00Z") }));      // 22:00 on 30 November there
    records.append(line({ text: "today there", at: Date.parse("2026-11-30T12:00:00Z") }));          // 02:00 on 1 December there
    const p = page();
    expect(p.days.map(d => d.label)).toEqual(["Today", "Yesterday", "Friday, 27 November"]);
    expect(texts(p)).toEqual(["today there", "yesterday there", "older"]);
    expect(p.shown).toBe(3);
    zone = "UTC";                                                           // the same lines, two days in UTC
    expect(page().days.map(d => d.label)).toEqual(["Today", "Friday, 27 November"]);
    expect(read({ viewer: { id: "reader", access: "view" } })).toMatchObject({ ok: false, status: 403 });
  });

  it("pages with a stable cursor while lines arrive", () => {
    for (let i = 1; i <= 5; i += 1) records.append(line({ text: `line ${i}`, at: clock + i * 1000 }));
    const first = page({ limit: 2 });
    expect(texts(first)).toEqual(["line 5", "line 4"]);
    expect(first.nextCursor).not.toBeNull();
    records.append(line({ text: "line 6 arrived", at: clock + 6000 }));
    records.append(line({ text: "line 7 arrived", at: clock + 7000 }));
    const second = page({ limit: 2, cursor: first.nextCursor });
    expect(texts(second)).toEqual(["line 3", "line 2"]);
    const third = page({ limit: 2, cursor: second.nextCursor });
    expect(texts(third)).toEqual(["line 1"]);
    expect(third.nextCursor).toBeNull();
    for (const limit of [0, 101, -1, 1.5]) expect(read({ limit }), String(limit)).toMatchObject({ ok: false, status: 400 });
    expect(read({ cursor: "not a cursor" })).toMatchObject({ ok: false, status: 400 });
    expect(texts(page({ limit: 100 }))).toHaveLength(7);
  });

  it("filters by lane", () => {
    records.append(line({ text: "on lane a", lane: "lane-a" }));
    records.append(line({ text: "on lane b", lane: "lane-b", at: clock + 1 }));
    records.append(line({ text: "on no lane", at: clock + 2 }));
    expect(texts(page({ laneId: "lane-a" }))).toEqual(["on lane a"]);
    expect(events(page({ laneId: "lane-b" }))[0]?.laneId).toBe("lane-b");
    expect(texts(page())).toHaveLength(3);
  });

  it("marks where each reader last looked", () => {
    for (let i = 1; i <= 6; i += 1) records.append(line({ text: `line ${i}`, at: clock + i * 60_000 }));
    const none = page();
    expect(none.seen.at).toBeNull();
    expect(none.newSince).toBe(6);
    expect(texts(none)).not.toContain("--seen--");
    const at = clock + 3.5 * 60_000;                                        // after line 3
    records.markSeen({ person: "owner", topic: "t-web", at });
    const first = page({ limit: 2 });
    expect(first.newSince).toBe(3);                                         // lines 4 to 6, counted across the pages
    expect(texts(first)).toEqual(["line 6", "line 5"]);
    const second = page({ limit: 2, cursor: first.nextCursor });
    expect(second.newSince).toBe(3);
    expect(texts(second)).toEqual(["line 4", "--seen--", "line 3"]);        // the mark sits before the first older line
    expect(second.seen.at).toBe(new Date(at).toISOString());
    const other = page({ viewer: { id: "teammate", access: "all" } });
    expect(other.seen.at).toBeNull();                                       // one person's mark leaves another's alone
    expect(other.newSince).toBe(6);
    records.markSeen({ person: "teammate", topic: "t-web", at: clock + 10 * 60_000 });
    expect(page().seen.at).toBe(new Date(at).toISOString());
    for (let i = 0; i < 600; i += 1) records.markSeen({ person: "owner", topic: `t-${i}`, at: clock + i });
    expect(store.db.prepare("SELECT count(*) AS n FROM seen_marks").get()).toEqual({ n: 602 });   // never pruned
  });
});

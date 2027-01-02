import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Store } from "../src/adapters/store.ts";
import { MIGRATIONS, SCHEMA_VERSION, migrate } from "../src/adapters/migrations.ts";
import { ScheduledBriefs, type BriefFact } from "../src/application/scheduled-briefs.ts";

const dirs: string[] = [];
const stores = new Set<Store>();
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const text = "The sample cover is ready.\n\n## Since the last brief\n- Printed the sample.\n\n## Next\n- Check the [cover](morndo://lane/sample-cover).";
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-test-"));
  dirs.push(dir);
  return dir;
};

function rig(at = "2026-03-29T12:45:00+02:00") {
  let now = Date.parse(at), count = 3;
  let outcome: boolean | Error = true;
  const dir = newDir();
  let store: Store;
  const sent: { id: string; text: string; lane: string }[] = [];
  const events: string[] = [];
  let facts: BriefFact[] = [{ rank: 0, text: "Open: Check the sample cover", link: "morndo://lane/sample-cover" }];
  const open = () => {
    store = new Store(dir);
    stores.add(store);
    return new ScheduledBriefs({
      store, now: () => now, zone: () => "Europe/Berlin", count: () => count,
      lane: "sample-manager", facts: () => facts,
      send: async message => { sent.push(message); if (outcome instanceof Error) throw outcome; return outcome; },
      publish: type => { events.push(type); },
    });
  };
  let service = open();
  return {
    get service() { return service; },
    get store() { return store; },
    dir, sent, events,
    move: (stamp: string) => { now = Date.parse(stamp); },
    outcome: (value: boolean | Error) => { outcome = value; },
    count: (value: number) => { count = value; },
    facts: (value: BriefFact[]) => { facts = value; },
    restart: () => { store.close(); stores.delete(store); service = open(); },
  };
}

it.each([["2026-03-29", "+02:00", "2026-03-28T18:01:00+01:00"], ["2026-10-25", "+01:00", "2026-10-24T18:01:00+02:00"]])(
  "asks once across restart and clock changes on %s",
  async (day, offset, previousDay) => {
    const f = rig(previousDay);
    f.service.start();
    f.move(`${day}T12:49:00${offset}`);
    await f.service.tick();
    f.restart();
    expect(f.sent.map(item => item.id)).toEqual([`brief:${day}T08:00`]);
    f.move(`${day}T12:50:00${offset}`);
    await f.service.tick();
    expect(f.sent.slice(1)).toEqual([expect.objectContaining({
      lane: "sample-manager", text: "[brief-timer] The 13:00 brief is due. Facts: morndo-board brief facts. File it by 13:00: morndo-board brief file <file>. It counts until 17:50.",
    })]);
    f.restart();
    f.count(2);
    await f.service.tick();
    f.count(3);
    await f.service.tick();
    f.move(`${day}T13:01:00${offset}`);
    f.restart();
    await f.service.tick();
    expect(f.sent.map(item => item.id)).toEqual([`brief:${day}T08:00`, `brief:${day}T13:00`]);
    expect(f.service.current()?.state).toBe("waiting");
  },
);

it("asks only after start and catches up the latest still-open slot", async () => {
  const f = rig("2026-03-29T12:52:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(0);
  expect(f.service.current()).toBeNull();
  f.move("2026-03-29T12:40:00+02:00");
  f.service.start();
  f.move("2026-03-29T13:05:00+02:00");
  await f.service.tick();
  expect(f.sent.map(item => item.id)).toEqual(["brief:2026-03-29T13:00"]);
  f.service.stop();
  f.restart();
  f.move("2026-03-29T17:50:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.service.current()).toBeNull();
});

it("makes a quiet edition visible at the slot without asking", async () => {
  const f = rig("2026-03-29T12:40:00+02:00");
  f.facts([]);
  f.service.start();
  f.move("2026-03-29T12:50:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(0);
  expect(f.service.current()?.slot ?? "").not.toContain("13:00");
  f.move("2026-03-29T13:00:00+02:00");
  await f.service.tick();
  expect(f.service.current()).toMatchObject({ state: "quiet", lede: "Nothing new since 08:00." });
  expect(f.events.filter(type => type === "brief.published")).toHaveLength(1);
});

it("files early, publishes once, accepts late updates, dedupes and seals the body", async () => {
  const f = rig("2026-03-29T12:49:00+02:00");
  f.service.start();
  expect(f.service.file(text)).toMatchObject({ ok: false });
  f.move("2026-03-29T12:50:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true, warnings: [expect.stringContaining("line 4")] });
  expect(f.service.current()?.lede ?? "").not.toContain("sample cover");
  f.move("2026-03-29T13:00:00+02:00");
  await f.service.tick();
  expect(f.service.current()).toMatchObject({ state: "here", lede: "The sample cover is ready." });
  f.move("2026-03-29T13:12:00+02:00");
  const changed = text.replace("is ready", "is checked");
  const receipt = f.service.file(changed);
  const eventCount = f.events.length;
  expect(f.service.file(changed)).toEqual(receipt);
  expect(f.events).toHaveLength(eventCount);
  expect(f.events.filter(type => type === "brief.published")).toHaveLength(1);
  f.store.db.pragma("wal_checkpoint(TRUNCATE)");
  expect(readFileSync(join(f.dir, "morndo.db")).includes("The sample cover")).toBe(false);
  f.restart();
  expect(f.service.current()?.lede).toBe("The sample cover is checked.");
  f.move("2026-03-29T17:49:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true, slot: "2026-03-29T13:00" });
  f.move("2026-03-29T17:50:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true, slot: "2026-03-29T18:00" });
});

it.each([
  ["", "line 1"],
  [text.replace("The sample cover is ready.", "word ".repeat(41)), "40 words"],
  [text.replace("The sample cover is ready.", "- The cover is ready."), "line 1"],
  [text.replace("- Printed", "    - Printed"), "line 4"],
  [text.replace("- Printed", "  > Printed"), "line 4"],
  [text.replace("## Next", "## Plans"), "line 6"],
  [text.replace("- Printed", "<b>Printed</b>"), "line 4"],
  [text.replace("- Printed", "- ![Cover](https://sample.example.test/cover)"), "line 4"],
  [text.replace("- Printed the sample.", "| A | B |"), "line 4"],
  [text.replace("morndo://lane/sample-cover", "http://sample.example.test/cover"), "line 7"],
  [text.replace("morndo://lane/sample-cover", "morndo://settings"), "line 7"],
  [text.replace("Printed the sample.", "word ".repeat(201)), "200 words"],
  [text.replace("- Printed the sample.", "- Word.\n".repeat(10)), "ten bullets"],
])("refuses malformed brief %#", (body, detail) => {
  const f = rig("2026-03-29T12:52:00+02:00");
  f.service.start();
  expect(f.service.file(body)).toMatchObject({ ok: false, error: expect.stringContaining(detail) });
});

it("ranks and caps facts, records misses, prunes history and leaves an older hub compatible", async () => {
  const f = rig("2026-03-29T12:52:00+02:00");
  f.service.start();
  f.facts(Array.from({ length: 31 }, (_, i) => ({
    rank: i % 4, text: `Sample ${i}`, link: `morndo://${i % 2 ? "gtm" : "dev"}/topic/sample-${i}`,
  })));
  const facts = f.service.facts();
  expect(facts.lines).toHaveLength(24);
  expect(facts.more).toBe(7);
  expect(facts.lines[0]).toContain("Sample 0");
  expect(facts.lines.join("\n")).toContain("morndo://gtm/");
  f.move("2026-03-29T18:01:00+02:00");
  await f.service.tick();
  expect(f.service.list()).toContainEqual(expect.objectContaining({ slot: "2026-03-29T13:00", state: "unknown" }));
  expect(migrate(f.store.db, MIGRATIONS.filter(m => m.version < 50))).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  f.move("2026-05-01T10:00:00+02:00");
  f.service.prune();
  expect(f.service.list().some(row => row.slot.startsWith("2026-03-29"))).toBe(false);
});

it.each(["13:00", "13:12"])("publishes the first filing at %s", wall => {
  const f = rig("2026-03-29T12:40:00+02:00");
  f.service.start();
  f.move(`2026-03-29T${wall}:00+02:00`);
  expect(f.service.file(text)).toMatchObject({ ok: true, slot: "2026-03-29T13:00" });
  expect(f.service.current()).toMatchObject({ state: "here", filedAt: `2026-03-29T${wall}:00+02:00` });
  expect(f.events.filter(type => type === "brief.published")).toHaveLength(1);
  f.move("2026-03-29T17:50:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true, slot: "2026-03-29T18:00" });
  expect(f.service.read("2026-03-29T13:00")?.filedAt).toBe(`2026-03-29T${wall}:00+02:00`);
});

it("migrates 49 to 50 and an older hub can still read its own records", () => {
  const path = join(newDir(), "sample.db");
  const old = MIGRATIONS.filter(m => m.version < 50);
  let db = new Database(path);
  try {
    expect(migrate(db, old)).toEqual({ from: 0, to: 49 });
    db.prepare("INSERT INTO decision_later (ask_id, version, until_at, set_at) VALUES (?, ?, ?, ?)")
      .run("ny-sample", "sample-version", 100, 50);
    expect(migrate(db, MIGRATIONS.slice(0, 50))).toEqual({ from: 49, to: 50 });
    db.prepare("INSERT INTO brief_editions (slot, due_at) VALUES (?, ?)").run("2026-03-29T13:00", 100);
    db.close();
    db = new Database(path);
    expect(migrate(db, old)).toEqual({ from: 50, to: 50 });
    expect(db.prepare("SELECT ask_id FROM decision_later").all()).toEqual([{ ask_id: "ny-sample" }]);
  } finally { db.close(); }
});

it("a late filing keeps the end of the facts the manager read", () => {
  const f = rig("2026-03-29T12:45:00+02:00");
  f.service.start();
  f.move("2026-03-29T12:52:00+02:00");
  f.service.facts();
  f.move("2026-03-29T13:12:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true });
  f.move("2026-03-29T17:51:00+02:00");
  expect(f.service.facts().since).toBe("2026-03-29T12:52:00+02:00");
});

it("keeps the previous edition through midnight until a new slot is due", async () => {
  const f = rig("2026-03-29T17:49:00+02:00");
  f.service.start();
  f.move("2026-03-29T18:00:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true, slot: "2026-03-29T18:00" });
  f.move("2026-03-30T00:01:00+02:00");
  f.restart();
  expect(f.service.current()).toMatchObject({ slot: "2026-03-29T18:00", state: "here" });
  expect(f.service.list()).toEqual([]);
  f.move("2026-03-30T08:00:00+02:00");
  expect(f.service.current()).toMatchObject({ slot: "2026-03-30T08:00", state: "waiting", lede: "" });
  expect(f.service.list()[0]).toMatchObject({ slot: "2026-03-29T18:00", state: "here" });
});

it("retries a definite non-send after a minute with the same id, even after restart", async () => {
  const f = rig("2026-03-29T12:50:00+02:00");
  f.service.start();
  f.outcome(false);
  await f.service.tick();
  f.restart();
  f.move("2026-03-29T12:50:59+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
  f.move("2026-03-29T12:51:00+02:00");
  f.outcome(true);
  await Promise.all([f.service.tick(), f.service.tick()]);
  f.move("2026-03-29T12:52:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toEqual(expect.objectContaining({ id: f.sent[0]!.id, text: f.sent[0]!.text }));
});

it("never retries an uncertain send after the slot is due", async () => {
  const outcome = new Error("Sample transport did not reply");
  const f = rig("2026-03-29T12:59:00+02:00");
  f.service.start();
  f.outcome(outcome);
  await expect(f.service.tick()).rejects.toThrow(outcome.message);
  f.restart();
  f.move("2026-03-29T13:00:00+02:00");
  await f.service.tick();
  f.move("2026-03-29T13:01:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
});

it("never retries an uncertain send inside the advance window", async () => {
  const f = rig("2026-03-29T12:50:00+02:00");
  f.service.start();
  f.outcome(new Error("Sample transport did not reply"));
  await expect(f.service.tick()).rejects.toThrow();
  f.restart();
  f.move("2026-03-29T12:51:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
});

it("names tomorrow when an evening request counts into the next day", async () => {
  const f = rig("2026-03-29T17:50:00+02:00");
  f.service.start();
  await f.service.tick();
  expect(f.sent[0]?.text).toContain("It counts until tomorrow 07:50.");
});

it.each(["12:57", "13:00", "13:04"])("asks when new facts turn up at %s", async wall => {
  const f = rig("2026-03-29T12:50:00+02:00");
  f.facts([]);
  f.service.start();
  await f.service.tick();
  expect(f.sent).toHaveLength(0);
  f.facts([{ rank: 0, text: "Check the sample", link: "morndo://lane/sample-cover" }]);
  f.move(`2026-03-29T${wall}:00+02:00`);
  await f.service.tick();
  expect(f.sent.map(item => item.id)).toEqual(["brief:2026-03-29T13:00"]);
  if (wall >= "13:00") expect(f.service.current()?.state).toBe("waiting");
});

it("settles only the latest missed slot and stops retrying when it no longer counts", async () => {
  const f = rig("2026-03-29T08:01:00+02:00");
  f.service.start();
  f.restart();
  f.outcome(false);
  f.move("2026-03-29T18:12:00+02:00");
  await f.service.tick();
  f.restart();
  f.move("2026-03-29T18:13:00+02:00");
  await f.service.tick();
  expect(f.sent.map(item => item.id)).toEqual(Array(2).fill("brief:2026-03-29T18:00"));
  f.move("2026-03-30T07:50:00+02:00");
  await f.service.tick();
  expect(f.sent.map(item => item.id)).toEqual([...Array(2).fill("brief:2026-03-29T18:00"), "brief:2026-03-30T08:00"]);
});

it.each([
  ["2026-03-29T08:00:00+02:00", "2026-03-29T13:00:00+02:00", "08:00"],
  ["2026-03-29T18:00:00+02:00", "2026-03-30T08:00:00+02:00", "yesterday 18:00"],
  ["2026-03-27T18:00:00+01:00", "2026-03-30T08:00:00+02:00", "Friday 18:00"],
  ["2026-12-02T08:00:00+01:00", "2026-12-08T08:00:00+01:00", "Wednesday 08:00"],
  ["2026-12-02T08:00:00+01:00", "2026-12-09T08:00:00+01:00", "Wednesday 2 December, 08:00"],
  ["2026-03-27T08:00:00+01:00", "2026-04-03T08:00:00+02:00", "Friday 27 March, 08:00"],
])("labels quiet by an earlier edition's due slot from %s to %s", async (earlier, current, expected) => {
  const f = rig(new Date(Date.parse(earlier) - 5 * 60_000).toISOString());
  f.service.start();
  f.service.facts();
  f.move(earlier);
  expect(f.service.file(text)).toMatchObject({ ok: true });
  f.facts([]);
  f.move(current);
  await f.service.tick();
  expect(f.service.current()).toMatchObject({ state: "quiet", lede: `Nothing new since ${expected}.` });
});

it("keeps a previous schedule's edition only in history", () => {
  const f = rig("2026-03-29T12:50:00+02:00");
  f.service.start();
  f.move("2026-03-29T13:00:00+02:00");
  expect(f.service.file(text)).toMatchObject({ ok: true });
  f.service.stop();
  f.move("2026-03-29T14:00:00+02:00");
  f.service.start();
  expect(f.service.current()).toBeNull();
  expect(f.service.list()[0]).toMatchObject({ slot: "2026-03-29T13:00", state: "here" });
});

it("files fact links without exposing Markdown or addresses from their titles", () => {
  const f = rig("2026-03-29T12:52:00+02:00");
  f.service.start();
  f.facts([
    { rank: 0, text: "Check | sample `copy` ![picture](bad) <tag> \\ sample\u0000\t", link: "morndo://lane/sample-cover" },
    { rank: 1, text: "Read https://sample.example.test and MORndo://lane/elsewhere", link: "morndo://decision/sample-change" },
    { rank: 2, text: " | [ ] ` ", link: "morndo://topic/sample-print" },
  ]);
  const facts = f.service.facts();
  expect(facts.lines).toHaveLength(3);
  expect(f.service.file(`Ready.\n## Since the last brief\n${facts.lines.join("\n")}\n## Next\n- Check it.`)).toMatchObject({ ok: true, warnings: [expect.stringContaining("add a link")] });
});

it("settles quiet at due if the facts clear after a confirmed refusal", async () => {
  const f = rig("2026-03-29T12:59:30+02:00");
  f.service.start();
  f.outcome(false);
  await f.service.tick();
  f.facts([]);
  f.move("2026-03-29T13:00:00+02:00");
  await f.service.tick();
  expect(f.sent).toHaveLength(1);
  expect(f.service.current()?.state).toBe("quiet");
});

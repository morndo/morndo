// What each reader's feed carries (S9, H6, H21): a frame goes to the people it is for, and to a socket only while its person can
// still see what the frame is about, live and in a resume. The first test runs the hub's own commands and reads five feeds; the
// others take the feed and the hub's rights over a store, and time the audiences (A7). Every frame is a contract FeedEvent.
// Synthetic data only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedEvent } from "@morndo/cockpit-api";
import { Store } from "../src/adapters/store.ts";
import { CockpitFeed } from "../src/application/cockpit-feed.ts";
import { CockpitRights } from "../src/application/cockpit-rights.ts";
import { delay, type OpenFeed } from "./helpers/cockpit.ts";
import { PEOPLE, READERS, startRights, T1, T2, T3, type Reader, type Rig } from "./helpers/rights.ts";

let rig: Rig | null = null;
const feeds: OpenFeed[] = [];
const stores: Store[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.ws.terminate();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await rig?.close();
  rig = null;
});

// `type:id` for a frame: the topic, the lane or the person it names.
const label = (frame: FeedEvent) => {
  const named = frame as unknown as { topicId?: string | null; laneId?: string; personId?: string | null; threadId?: string };
  return `${frame.type}:${named.topicId ?? named.laneId ?? named.personId ?? named.threadId ?? ""}${named.topicId && named.personId ? `/${named.personId}` : ""}`;
};
const frames = (feed: OpenFeed) => feed.messages.map(raw => JSON.parse(raw) as FeedEvent).filter(frame => (frame.type as string) !== "feed.reset");

it("a member's feed carries only what the table says", async () => {
  const r = rig = await startRights();
  const { build } = r.lanes;
  const open = new Map<Reader, OpenFeed>();
  for (const who of READERS) { const feed = await r.feed(who, "?after=999999"); feeds.push(feed); open.set(who, feed); }
  await delay(100);
  const seen = new Map<Reader, number>(READERS.map(who => [who, 0]));
  // What each reader heard since the last look, as sorted labels.
  const step = async (who: Reader, body: unknown) => {
    expect((await r.post(who, body)).status, JSON.stringify(body)).toBe(200);
    await delay(150);
    return Object.fromEntries(READERS.map(reader => {
      const all = frames(open.get(reader)!);
      const fresh = all.slice(seen.get(reader)!);
      seen.set(reader, all.length);
      return [reader, fresh.map(label).sort()];
    })) as Record<Reader, string[]>;
  };
  const ben = PEOPLE.ben.id;

  // A lane moves between two topics: its lane frame goes to who holds all of the lane's topic, a topic frame to who reads it.
  expect(await step("owner", { type: "lane.move", laneId: build, topicId: T3 })).toEqual({
    owner: [`lane.changed:${build}`, `topic.changed:${T1}`, `topic.changed:${T3}`].sort(),
    ada: [`lane.changed:${build}`, `topic.changed:${T1}`, `topic.changed:${T3}`].sort(),
    ben: [`topic.changed:${T1}`], cleo: [], dev: [`topic.changed:${T1}`],
  });
  expect(await step("owner", { type: "lane.move", laneId: build, topicId: T1 })).toEqual({
    owner: [`lane.changed:${build}`, `topic.changed:${T1}`, `topic.changed:${T3}`].sort(),
    ada: [`lane.changed:${build}`, `topic.changed:${T1}`, `topic.changed:${T3}`].sort(),
    ben: [`topic.changed:${T1}`], cleo: [], dev: [`topic.changed:${T1}`],
  });

  // A lane filed into the topic is the owner's and ada's; a lane filed bare is the owner's alone.
  const filed = await step("ada", { type: "lane.file", text: "Read the logs.", topicId: T1 });
  expect(filed.owner.map(line => line.split(":")[0]).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["lane.filed", "topic.changed"]);
  expect(filed.ada).toEqual(filed.owner);
  expect([filed.ben, filed.cleo, filed.dev]).toEqual([[`topic.changed:${T1}`], [], [`topic.changed:${T1}`]]);
  const bare = await step("owner", { type: "lane.file", text: "Read the other logs." });
  expect(bare.owner.map(line => line.split(":")[0])).toEqual(["lane.filed"]);
  expect([bare.ada, bare.ben, bare.cleo, bare.dev]).toEqual([[], [], [], []]);

  // access.set: the topic's readers hear topic.changed, the person hears access.changed about themselves, only the owner hears members.changed.
  const set = await step("owner", { type: "access.set", topicId: T1, personId: ben, access: { kind: "view" } });
  expect(set.owner).toEqual([`access.changed:${T1}/${ben}`, `members.changed:${ben}`, `topic.changed:${T1}`].sort());
  expect(set.ben).toEqual([`access.changed:${T1}/${ben}`, `topic.changed:${T1}`].sort());
  expect([set.ada, set.cleo, set.dev]).toEqual([[`topic.changed:${T1}`], [], [`topic.changed:${T1}`]]);
  // cleo is given the second topic: she hears it about herself, and then the topic's own frames
  const given = await step("owner", { type: "access.set", topicId: T2, personId: PEOPLE.cleo.id, access: { kind: "view" } });
  expect(given.cleo).toEqual([`access.changed:${T2}/${PEOPLE.cleo.id}`, `topic.changed:${T2}`].sort());
  expect([given.ada, given.ben, given.dev]).toEqual([[], [], []]);

  // a reader's own view state is theirs alone
  const prefs = await step("ada", { type: "prefs.set", chatMode: "sidebar" });
  expect([prefs.ada, prefs.owner, prefs.ben, prefs.cleo, prefs.dev]).toEqual([["prefs.changed:"], [], [], [], []]);
  const seenMark = await step("ben", { type: "topic.seen", topicId: T1 });
  expect(seenMark.ben).toEqual([`thread.changed:topic:${T1}`, `topic.changed:${T1}`].sort());
  expect([seenMark.owner, seenMark.ada, seenMark.cleo, seenMark.dev]).toEqual([[], [], [], []]);

  for (const [who, feed] of open) expect(feed.invalid, who).toEqual([]);
  // every sequence number a reader heard is the feed's own, in order
  for (const [who, feed] of open) {
    const seqs = frames(feed).map(frame => frame.seq);
    expect(seqs, who).toEqual([...seqs].sort((a, b) => a - b));
  }
});

describe("over a store", () => {
  const T = ["topic-a", "topic-b"] as const;
  const person = (n: number) => `p-${String(n).padStart(12, "0")}`;
  function world(o: { people?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "morndo-feed-roles-"));
    dirs.push(dir);
    const store = new Store(dir);
    stores.push(store);
    const now = Date.parse("2026-12-01T09:00:00Z");
    for (const id of T) {
      store.db.prepare(`INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
        VALUES (?, 'dev', 'project', ?, 'file', '', 0, 100, 'owner', 'person')`).run(id, id);
    }
    const insert = store.db.prepare(`INSERT INTO people (id, name, short_name, email, role, state, invited_at, joined_at, invited_by)
      VALUES (?, ?, ?, NULL, NULL, ?, 1, ?, 'owner')`);
    for (let n = 1; n <= (o.people ?? 3); n++) insert.run(person(n), `Person ${n}`, `P${n}`, "active", 1);
    const grant = (topic: string, who: string, access: string) => store.db.prepare(`INSERT INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at)
      VALUES (?, ?, ?, 'owner', 1, 1) ON CONFLICT (topic, person) DO UPDATE SET access = excluded.access`).run(topic, who, access);
    const lanes = new Map<string, string>();
    const rights = new CockpitRights({ store, laneTopic: id => lanes.get(id) ?? null });
    return { store, rights, grant, lanes, now };
  }

  it("after a member loses a topic, a resume does not replay its frames", () => {
    const w = world();
    const [ada, ben] = [person(1), person(2)];
    w.grant(T[0], ada, "all");
    w.grant(T[0], ben, "view");
    w.lanes.set("lane-1", T[0]);
    const feed = new CockpitFeed(() => w.now, "epoch-north", 1000, (who, frame) => w.rights.sees(who, frame));
    const heard: Record<string, FeedEvent[]> = { [ada]: [], [ben]: [] };
    for (const who of [ada, ben]) feed.listen(who, frame => { heard[who]!.push(frame); });
    const publish = (event: Parameters<CockpitFeed["publish"]>[0][number]) =>
      feed.publish([event], { actor: "owner", audience: next => w.rights.audience(next) });
    publish({ type: "topic.changed", topicId: T[0] });                                  // 1: ada and ben
    publish({ type: "lane.changed", laneId: "lane-1" });                                 // 2: ada
    publish({ type: "access.changed", topicId: T[0], personId: ben });                   // 3: ben, about himself
    expect(heard[ada]!.map(frame => frame.seq)).toEqual([1, 2]);
    expect(heard[ben]!.map(frame => frame.seq)).toEqual([1, 3]);
    const kinds = (r: ReturnType<CockpitFeed["resume"]>) => (r === "reset" ? r : r.map(frame => frame.seq));
    expect(kinds(feed.resume(0, "epoch-north", ben))).toEqual([1, 3]);

    // ben loses the topic: what he missed of it stays missed, and he is still told it was about him
    w.grant(T[0], ben, "none");
    expect(kinds(feed.resume(0, "epoch-north", ben)), "the topic's frame is not replayed").toEqual([3]);
    expect(kinds(feed.resume(0, "epoch-north", ada))).toEqual([1, 2]);
    publish({ type: "topic.changed", topicId: T[0] });                                  // 4: ada only now
    publish({ type: "access.changed", topicId: T[0], personId: ben });                   // 5: ben, about himself
    expect(heard[ada]!.map(frame => frame.seq)).toEqual([1, 2, 4]);
    expect(heard[ben]!.map(frame => frame.seq), "live too: nothing more of the topic").toEqual([1, 3, 5]);
    expect(kinds(feed.resume(3, "epoch-north", ben))).toEqual([5]);

    // a person who is removed hears nothing, and the lane that leaves its topic leaves its audience
    w.store.db.prepare("UPDATE people SET state = 'removed' WHERE id = ?").run(ada);
    expect(kinds(feed.resume(0, "epoch-north", ada))).toEqual([]);
    for (const frame of [...heard[ada]!, ...heard[ben]!]) expect(frame.at).toBe(new Date(w.now).toISOString());
  });

  it("audiences for 200 lanes and 20 people cost under 1 ms per frame", () => {
    const w = world({ people: 20 });
    // twenty people over ten topics' worth of grants: each holds all of some, view of some, and nothing of the rest
    for (let n = 1; n <= 20; n++) {
      for (let t = 0; t < 2; t++) w.grant(T[t]!, person(n), (n + t) % 3 === 0 ? "all" : (n + t) % 3 === 1 ? "view" : "none");
    }
    for (let n = 0; n < 200; n++) w.lanes.set(`lane-${n}`, T[n % 2]!);
    const expected = (topic: string) => ["owner", ...Array.from({ length: 20 }, (_, i) => person(i + 1)).filter(who => w.rights.role(who, topic) === "all")];
    for (const topic of T) expect(expected(topic).length).toBeGreaterThan(3);
    // warm the statements, then time a frame for every lane, five times over
    for (let n = 0; n < 200; n++) w.rights.audience({ type: "lane.changed", laneId: `lane-${n}` });
    const start = performance.now();
    let heard = 0;
    for (let round = 0; round < 5; round++) {
      for (let n = 0; n < 200; n++) {
        const audience = w.rights.audience({ type: "lane.changed", laneId: `lane-${n}` });
        heard += audience.length;
        if (round === 0 && n < 2) expect(audience.sort()).toEqual(expected(T[n % 2]!).sort());
      }
    }
    const each = (performance.now() - start) / 1000;
    expect(heard).toBeGreaterThan(1000);
    expect(each, `${each.toFixed(3)} ms a frame`).toBeLessThan(1);
    // a topic frame and an access frame cost no more
    const topicStart = performance.now();
    for (let n = 0; n < 1000; n++) {
      w.rights.audience({ type: "topic.changed", topicId: T[n % 2]! });
      w.rights.audience({ type: "access.changed", topicId: T[n % 2]!, personId: person(1 + (n % 20)) });
    }
    expect((performance.now() - topicStart) / 2000).toBeLessThan(1);
  });
});

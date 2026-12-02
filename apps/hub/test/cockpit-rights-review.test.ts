// What the fresh review of S9 found (round 02): a history line names only a topic its reader may read, a view reader's health and
// sidebar follow the real lanes, "You" is the reader, a view reader's feed hears a lane's state change as the topic's, a second
// invitation writes its line, an access.set that changes nothing names nothing, a member's terminal lane is theirs, relay keys
// are one person's, and a stored answer is asked again after the lane moved away. Synthetic data only.
import { afterEach, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { CommandResult, FeedEvent, HistoryPage, LaneView, SidebarView, TopicView } from "@morndo/cockpit-api";
import { parseSessionLaneId } from "@morndo/protocol";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { delay, expectContract, type OpenFeed } from "./helpers/cockpit.ts";
import { PEOPLE, startRights, strings, T1, T2, T3, type Name, type Rig } from "./helpers/rights.ts";

let rig: Rig | null = null;
const feeds: OpenFeed[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const feed of feeds.splice(0)) feed.ws.terminate();
  for (const ws of sockets.splice(0)) ws.terminate();
  await rig?.close();
  rig = null;
});

const OFFICE = "North Annex";
const historyOf = async (r: Rig, who: Name, topic: string) => {
  const got = await r.get(who, `/topics/${topic}/history`);
  expect(got.status, `${who} ${topic}`).toBe(200);
  return (got.body as HistoryPage).days.flatMap(day => day.entries.flatMap(entry => (entry.kind === "event" ? [entry.text] : [])));
};
const laneOf = async (r: Rig, who: Name, id: string) => {
  const got = await r.get(who, `/lanes/${id}`);
  return expectContract<LaneView>("LaneView", got.status, got.body);
};
/** Every session of the rig waits for an answer: the lanes of the rig need their owner. */
async function allWait(r: Rig) {
  await expect.poll(() => r.fleet.streams.length).toBeGreaterThan(0);
  for (const stream of r.fleet.streams) stream.onSnapshot({ session: { sessionId: "00000000-0000-4000-8000-000000000001", lastSeq: 1, state: "waiting" }, items: [], pendingActions: [] });
  await r.observation.poll();
}

it("1. a history line names a topic only to a reader of that topic, and the name is chosen when it is read", async () => {
  const r = rig = await startRights();
  // ada holds all of the first topic and none of the second: the owner moves the lane across
  expect((await r.post("owner", { type: "lane.move", laneId: r.lanes.build, topicId: T2 })).status).toBe(200);
  const seen = await historyOf(r, "ada", T1);
  expect(seen.filter(text => text.startsWith("Moved"))).toEqual(["Moved Check the build. to a topic you do not see."]);
  const got = await r.get("ada", `/topics/${T1}/history`);
  expect(strings(got.body).some(text => text.includes("Sample reports") || text.includes(T2))).toBe(false);
  expect((await r.get("ada", `/topics/${T2}`)).status).toBe(404);
  // the owner reads the name, in both topics' history
  expect(await historyOf(r, "owner", T1)).toContain("Moved Check the build. to Sample reports.");
  expect(await historyOf(r, "owner", T2)).toContain("Moved Check the build. to Sample reports.");
  // she is given the second topic: the same stored line now reads with its name
  expect((await r.post("owner", { type: "access.set", topicId: T2, personId: PEOPLE.ada.id, access: { kind: "all" } })).status).toBe(200);
  expect(await historyOf(r, "ada", T1)).toContain("Moved Check the build. to Sample reports.");
  // and a move between topics she holds names the topic
  expect((await r.post("owner", { type: "lane.move", laneId: r.lanes.build, topicId: T3 })).status).toBe(200);
  expect(await historyOf(r, "ada", T2)).toContain("Moved Check the build. to Sample notes.");
});

it("2. a view reader's topic page shows the topic's real health, the same as their sidebar and the owner's page", async () => {
  const r = rig = await startRights();
  await allWait(r);
  const health = async (who: Name) => {
    const got = await r.get(who, `/topics/${T1}`);
    return expectContract<TopicView>("TopicView", got.status, got.body).health;
  };
  const owner = await health("owner");
  expect(owner).toEqual({ state: "warn", word: "Needs you" });
  for (const who of ["ben", "dev"] as const) {
    expect(await health(who), who).toEqual(owner);
    const sidebar = await r.get(who, "/sidebar");
    const group = expectContract<SidebarView>("SidebarView", sidebar.status, sidebar.body).groups.find(row => row.id === T1);
    expect([who, group?.stateWord, group?.lanes]).toEqual([who, "Needs you", []]);
    const page = expectContract<TopicView>("TopicView", 200, (await r.get(who, `/topics/${T1}`)).body);
    expect([who, page.lanes, page.tasks, page.history]).toEqual([who, [], [], null]);
  }
});

it("3. the reader's own person reads You and every other person reads their name", async () => {
  const r = rig = await startRights();
  const ada = PEOPLE.ada;
  // a terminal lane the owner leads, and a lane ada leads
  const ownerLane = ((await r.post("owner", { type: "lane.file", text: "Read the owner logs.", topicId: T1, engine: "pty", leadId: "owner" })).body as CommandResult).laneId!;
  const adaLane = ((await r.post("ada", { type: "lane.file", text: "Read the ada logs.", topicId: T1, leadId: ada.id })).body as CommandResult).laneId!;
  await r.observation.poll();
  await allWait(r);
  const names = async (who: Name) => {
    const sidebar = expectContract<SidebarView>("SidebarView", 200, (await r.get(who, "/sidebar")).body);
    const group = sidebar.groups.find(row => row.id === T1)!;
    const topic = expectContract<TopicView>("TopicView", 200, (await r.get(who, `/topics/${T1}`)).body);
    return {
      sidebar: Object.fromEntries(group.lanes.map(lane => [lane.id, lane.leadName])),
      topic: Object.fromEntries(topic.lanes.map(lane => [lane.id, lane.leadName])),
      own: await laneOf(r, who, ownerLane),
      hers: await laneOf(r, who, adaLane),
      sharedBy: topic.viewer.sharedBy?.shortName ?? null,
    };
  };
  const seenByAda = await names("ada");
  expect(seenByAda.sidebar[ownerLane]).toBe(OFFICE);
  expect(seenByAda.sidebar[adaLane]).toBe("You");
  expect(seenByAda.topic[ownerLane]).toBe(OFFICE);
  expect(seenByAda.topic[adaLane]).toBe("You");
  expect(seenByAda.own.lead).toMatchObject({ id: "owner", shortName: OFFICE });
  expect(seenByAda.own.leadName).toBe(OFFICE);
  expect(seenByAda.hers.lead).toMatchObject({ id: ada.id, shortName: "You" });
  expect(seenByAda.sharedBy).toBe(OFFICE);
  // a waiting lane waits for the owner, who is not the reader
  expect(seenByAda.own.waitsFor).toMatchObject({ id: "owner", shortName: OFFICE });
  expect(seenByAda.hers.waitsFor).toMatchObject({ id: ada.id, shortName: "You" });
  const seenByOwner = await names("owner");
  expect(seenByOwner.sidebar[ownerLane]).toBe("You");
  expect(seenByOwner.sidebar[adaLane]).toBe("Ada");
  expect(seenByOwner.own.lead).toMatchObject({ id: "owner", shortName: "You" });
  expect(seenByOwner.hers.lead).toMatchObject({ id: ada.id, shortName: "Ada" });
  expect(seenByOwner.sharedBy).toBeNull();
});

it("4. a view reader's feed hears the topic change when a lane's state changes, and no lane frame", async () => {
  const r = rig = await startRights();
  const open = new Map<Name, OpenFeed>();
  for (const who of ["owner", "ada", "ben"] as const) { const feed = await r.feed(who, "?after=999999"); feeds.push(feed); open.set(who, feed); }
  await delay(100);
  await allWait(r);
  await delay(200);
  const heard = (who: Name) => open.get(who)!.messages.map(raw => JSON.parse(raw) as FeedEvent)
    .filter(frame => frame.type === "lane.changed" || frame.type === "topic.changed")
    .map(frame => `${frame.type}:${(frame as unknown as { laneId?: string; topicId?: string }).laneId ?? (frame as unknown as { topicId: string }).topicId}`);
  expect(heard("owner")).toEqual(expect.arrayContaining([`lane.changed:${r.lanes.build}`, `topic.changed:${T1}`]));
  expect(heard("ada")).toEqual(expect.arrayContaining([`lane.changed:${r.lanes.build}`, `topic.changed:${T1}`]));
  expect(heard("ben")).toContain(`topic.changed:${T1}`);
  expect(heard("ben").filter(line => line.startsWith("lane.changed"))).toEqual([]);
  // a lane that sits in no topic is the owner's alone
  expect(heard("ben").filter(line => line.includes(T2) || line.includes(T3))).toEqual([]);
});

it("5a. inviting a person who is still pending to a second topic writes that topic's line, as the first did", async () => {
  const r = rig = await startRights();
  const first = await r.post("owner", { type: "access.invite", topicId: T1, nameOrEmail: "Rin Vale" });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect((await historyOf(r, "owner", T1)).filter(text => text.startsWith("Invited"))).toEqual(["Invited Rin Vale."]);
  const second = await r.post("owner", { type: "access.invite", topicId: T2, nameOrEmail: "Rin Vale" });
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect((await historyOf(r, "owner", T2)).filter(text => text.startsWith("Invited"))).toEqual(["Invited Rin Vale."]);
  // asking again for the same topic is not a change
  expect((await r.post("owner", { type: "access.invite", topicId: T2, nameOrEmail: "Rin Vale" })).status).toBe(200);
  expect((await historyOf(r, "owner", T2)).filter(text => text.startsWith("Invited"))).toEqual(["Invited Rin Vale."]);
});

it("5b. access none on a topic the person never held sends them nothing that names it", async () => {
  const r = rig = await startRights();
  const cleo = await r.feed("cleo", "?after=999999");
  feeds.push(cleo);
  await delay(100);
  const set = await r.post("owner", { type: "access.set", topicId: T2, personId: PEOPLE.cleo.id, access: { kind: "none" } });
  expect(set.status).toBe(200);
  await delay(200);
  expect(cleo.messages.filter(raw => raw.includes(T2)), "what cleo was told of the second topic").toEqual([]);
  // the control: a grant that changes something is told to its person
  expect((await r.post("owner", { type: "access.set", topicId: T2, personId: PEOPLE.cleo.id, access: { kind: "view" } })).status).toBe(200);
  await delay(200);
  expect(cleo.messages.some(raw => raw.includes('"access.changed"') && raw.includes(T2))).toBe(true);
});

it("5c. a terminal lane filed by a member is led by that member", async () => {
  const r = rig = await startRights();
  const filed = await r.post("ada", { type: "lane.file", text: "Watch the build.", topicId: T1, engine: "pty" });
  expect(filed.status, JSON.stringify(filed.body)).toBe(200);
  const result = expectContract<CommandResult>("CommandResult", filed.status, filed.body);
  expect(result.receipt?.lead).toMatchObject({ id: PEOPLE.ada.id });
  await r.observation.poll();
  expect((await laneOf(r, "owner", result.laneId!)).lead).toMatchObject({ id: PEOPLE.ada.id, shortName: "Ada" });
  // the owner's own terminal lane stays the owner's
  const mine = await r.post("owner", { type: "lane.file", text: "Watch the owner build.", topicId: T1, engine: "pty" });
  expect(expectContract<CommandResult>("CommandResult", mine.status, mine.body).receipt?.lead).toMatchObject({ id: "owner" });
});

it("6a. a relay write's idempotency key is one person's: two people's one key never collide", async () => {
  const r = rig = await startRights();
  const entry = r.observation.snapshot().workers.find(worker => cockpitLaneId(worker.id) === r.lanes.build)!;
  const sessionId = parseSessionLaneId(entry.id)!.sessionId;
  const connect = async (who: Name) => {
    const ws = await r.hub.socket("/api/cockpit/sessions", r.cookies[who]!);
    sockets.push(ws);
    const replies: { id?: number; error?: unknown }[] = [];
    ws.on("message", data => { replies.push(JSON.parse((Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)).toString("utf8")) as { id?: number }); });
    let n = 0;
    const call = async (method: string, params: Record<string, unknown>) => {
      const id = ++n;
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      for (let waited = 0; waited < 3000; waited += 20) {
        const found = replies.find(reply => reply.id === id);
        if (found) return found;
        await delay(20);
      }
      throw new Error(`no answer to ${method}`);
    };
    await call("initialize", { protocolVersion: "1.0", client: { name: "Morndo", version: "0.0.0-test" } });
    return call;
  };
  const owner = await connect("owner");
  const ada = await connect("ada");
  expect((await owner("session.send", { sessionId, text: "From the owner.", idempotencyKey: "same-key" })).error).toBeUndefined();
  expect((await ada("session.send", { sessionId, text: "From ada.", idempotencyKey: "same-key" })).error).toBeUndefined();
  expect((await ada("session.send", { sessionId, text: "From ada, again.", idempotencyKey: "same-key" })).error).toBeUndefined();
  const keys = (person: string) => r.fleet.calls.filter(call => call.op === "session.send" && call.person === person).map(call => call.key);
  const [ownerKey] = keys("owner");
  const [adaKey, adaAgain] = keys(PEOPLE.ada.id);
  expect(ownerKey).toBeTruthy();
  expect(adaKey, "ada's key is not the owner's").not.toBe(ownerKey);
  expect(adaAgain, "the same person's retry is the same key").toBe(adaKey);
  expect(ownerKey, "the owner's key is the one a retry across the upgrade still finds").toBe(`relayretry:${sessionId}:same-key`);
});

it("6b. a stored answer is asked again against the lane's topic of now: after the lane moves away, the member's retry is 403", async () => {
  const r = rig = await startRights();
  // ada works the first and the third topic; the owner then moves the lane to the second, which she does not hold
  const moved = { type: "lane.move", laneId: r.lanes.build, topicId: T3 };
  const first = await r.post("ada", moved, "moved-away");
  expect(first.status).toBe(200);
  expect((await r.post("owner", { type: "lane.move", laneId: r.lanes.build, topicId: T2 })).status).toBe(200);
  const retry = await r.post("ada", moved, "moved-away");
  expect(retry.status).toBe(403);
  expect(JSON.stringify(retry.body)).not.toContain(r.lanes.build);
});

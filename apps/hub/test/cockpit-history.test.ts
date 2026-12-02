import { afterEach, beforeEach, expect, it } from "vitest";
import type { CommandResult, TopicView } from "@morndo/cockpit-api";
import { expectApiError, expectContract, openFeed, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";
import { history, rosterLane } from "./helpers/lane-records.ts";
import { makeFixtureMember } from "./helpers/people.ts";
import { get, heard, openTopic, send, type Owner } from "./helpers/prefs.ts";

let opened: RosterHub;
let who: Owner;
const topic = "sample-project";
let laneId: string;
beforeEach(async () => {
  opened = await startRosterHub();
  who = { hub: opened.hub, cookie: await signedCookie(opened.hub) };
  await openTopic(who, "Sample project", "dev");
  laneId = (await rosterLane(who, "builder")).id;
  const secret = who.hub.agents.issue("sample-manager", "manager").secret;
  expect((await who.hub.post("/api/agent/lanes/builder/topic", { topicId: topic }, { authorization: `Bearer ${secret}` })).status).toBe(200);
});
afterEach(async () => { await opened.close(); });

it("/topics/{id}/history pages, filters by lane, and is valid", async () => {
  const page = await history(who, topic, "?limit=1");
  expect(page.days.map(day => day.label)).toEqual(["Today"]);
  expect(page.shown).toBe(1);
  expect(page.events[0]).toMatchObject({ laneId });
  expect(page.nextCursor).toBeTruthy();
  const next = await history(who, topic, `?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`);
  expect(next.events[0]).toMatchObject({ laneId: null });
  expect(next.nextCursor).toBeNull();
  const filtered = await history(who, topic, `?laneId=${encodeURIComponent(laneId)}`);
  expect(filtered.events).toEqual(page.events);
  for (const query of ["?limit=0", "?limit=101", "?limit=1.5", "?cursor=bad"]) {
    const read = await get(who, `/topics/${topic}/history${query}`);
    expect(read.status).toBe(400);
    expectApiError(read.status, read.body);
  }
});

it("topic.seen marks the topic for the caller only", async () => {
  const member = await makeFixtureMember(who.hub, "active");
  const ownerFeed = await openFeed(who.hub, "/api/cockpit/feed", who.cookie);
  const memberFeed = await openFeed(who.hub, "/api/cockpit/feed", member.cookie);
  try {
    const result = await send(who, { type: "topic.seen", topicId: topic });
    const answer = expectContract<CommandResult>("CommandResult", result.status, result.body);
    const types = ["topic.changed", "thread.changed"];
    expect(answer.events.map(event => event.type)).toEqual(types);
    expect(await heard(ownerFeed, 2, types)).toEqual(answer.events);
    expect(memberFeed.messages.map(raw => JSON.parse(raw) as { type: string }).filter(frame => frame.type !== "feed.reset")).toEqual([]);
    expect(ownerFeed.invalid).toEqual([]);
    expect(memberFeed.invalid).toEqual([]);
    const page = await history(who, topic);
    expect(page.newSince).toBe(0);
    expect(page.seen.at).not.toBeNull();
    expect(page.days[0]?.entries[0]).toEqual({ kind: "seen" });
    const view = await get(who, `/topics/${topic}`);
    expect(expectContract<TopicView>("TopicView", view.status, view.body).history?.seen).toEqual(page.seen);
    expect(who.hub.store.db.prepare("SELECT person, target FROM seen_marks").all()).toEqual([{ person: "owner", target: `topic:${topic}` }]);
    // a member who holds nothing of the topic does not find it (S9, H22 c)
    expect((await get({ hub: who.hub, cookie: member.cookie }, `/topics/${topic}/history`)).status).toBe(404);
  } finally { ownerFeed.ws.terminate(); memberFeed.ws.terminate(); }
});

it("history of an unknown topic, or a lane outside it, is 404", async () => {
  const outside = (await rosterLane(who, "keeper")).id;
  for (const path of ["/topics/missing-topic/history", `/topics/${topic}/history?laneId=${outside}`]) {
    const read = await get(who, path);
    expect(read.status).toBe(404);
    expectApiError(read.status, read.body);
  }
  const known = await get(who, `/topics/${topic}/history`);
  expect(known.status, "the route serves a known topic").toBe(200);
});

it("history lines are not undoable in phase 1", async () => {
  const page = await history(who, topic);
  expect(page.events).toHaveLength(2);
  expect(page.events.map(event => event.undoable)).toEqual([false, false]);
});

it("history filtered by a lane recorded under another topic is 404", async () => {
  await openTopic(who, "Sample reports", "dev");
  const keeper = await rosterLane(who, "keeper");
  const secret = who.hub.agents.issue("sample-manager", "manager").secret;
  expect((await who.hub.post("/api/agent/lanes/keeper/topic", { topicId: "sample-reports" }, { authorization: `Bearer ${secret}` })).status).toBe(200);
  const read = await get(who, `/topics/${topic}/history?laneId=${encodeURIComponent(keeper.id)}`);
  expect(read.status).toBe(404);
  expectApiError(read.status, read.body);
  expect((await get(who, `/topics/sample-reports/history?laneId=${encodeURIComponent(keeper.id)}`)).status).toBe(200);
});

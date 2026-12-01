import { afterEach, beforeEach, expect, it } from "vitest";
import type { CommandResult, LaneView } from "@morndo/cockpit-api";
import { startInProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";
import { fileLane, history, rosterLane } from "./helpers/lane-records.ts";
import { get, openTopic, send, type Owner } from "./helpers/prefs.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";

let opened: RosterHub;
let who: Owner;
const first = "sample-project";
const second = "sample-reports";

beforeEach(async () => {
  opened = await startRosterHub();
  who = { hub: opened.hub, cookie: await signedCookie(opened.hub) };
  await openTopic(who, "Sample project", "dev");
  await openTopic(who, "Sample reports", "dev");
});
afterEach(async () => { await opened.close(); });

const askMove = (laneId: string, topicId: string) => send(who, { type: "lane.move", laneId, topicId });
async function move(laneId: string, topicId: string) {
  const result = await askMove(laneId, topicId);
  return expectContract<CommandResult>("CommandResult", result.status, result.body);
}
async function placeFixture(name: string) {
  const lane = await rosterLane(who, name);
  const secret = who.hub.agents.issue("sample-manager", "manager").secret;
  expect((await who.hub.post(`/api/agent/lanes/${name}/topic`, { topicId: first }, { authorization: `Bearer ${secret}` })).status).toBe(200);
  return lane;
}

it("lane.move takes an unplaced lane into a topic", async () => {
  const lane = await rosterLane(who, "builder");
  const result = await move(lane.id, first);
  expect(result.events).toEqual([
    expect.objectContaining({ type: "lane.changed", laneId: lane.id }),
    expect.objectContaining({ type: "topic.changed", topicId: first }),
  ]);
  const read = await get(who, `/lanes/${lane.id}`);
  expect(expectContract<LaneView>("LaneView", read.status, read.body).topicId).toBe(first);
  expect((await history(who, first)).events).toEqual(expect.arrayContaining([
    expect.objectContaining({ laneId: lane.id, actor: expect.objectContaining({ id: "owner" }) }),
  ]));
});

it("lane.move between topics writes a line in both and fires both topic.changed", async () => {
  const lane = await placeFixture("builder");
  const result = await move(lane.id, second);
  expect(result.events.filter(event => event.type === "topic.changed").map(event => event.topicId).sort()).toEqual([first, second]);
  for (const id of [first, second]) {
    const page = await history(who, id);
    expect(page.events[0]).toMatchObject({ laneId: lane.id, text: expect.stringMatching(/Moved .*Sample reports/) });
  }
});

it("lane.move of an unknown lane or to an unknown topic is 404; to its own topic changes nothing", async () => {
  const { id } = await placeFixture("builder");
  for (const [laneId, topicId] of [["missing-lane", first], [id, "missing-topic"]] as const) {
    const result = await askMove(laneId, topicId);
    expect.soft(result.status).toBe(404);
    if (result.status === 404) expectApiError(result.status, result.body);
  }
  expect((await move(id, first)).events).toEqual([]);
  expect((await history(who, first)).events.filter(event => event.laneId === id)).toHaveLength(1);
});

it("lane.act stop and restart and lane.undoFile of a placed lane write history lines", async () => {
  const fleet = fakeSessionFleet();
  const hub = await startInProcessHub({ fleetSocket: "/sample/fleet.sock" });
  try {
    const owner = { hub, cookie: await signedCookie(hub) };
    await openTopic(owner, "Sample project", "dev");
    const { receipt: { laneId } } = await fileLane(owner, { topicId: first });
    for (const act of ["stop", "restart"]) {
      const result = await send(owner, { type: "lane.act", laneId, act });
      expectContract<CommandResult>("CommandResult", result.status, result.body);
    }
    const result = await send(owner, { type: "lane.undoFile", laneId });
    expectContract<CommandResult>("CommandResult", result.status, result.body);
    const lines = hub.store.db.prepare("SELECT kind FROM record_entries WHERE lane = ? ORDER BY seq").pluck().all(laneId);
    expect(lines).toEqual(["lane.filed", "lane.stopped", "lane.restarted", "lane.removed"]);
    expect((await history(owner, first)).events.filter(event => event.laneId === laneId)).toHaveLength(4);
  } finally { try { await hub.close(); } finally { fleet.restore(); } }
});

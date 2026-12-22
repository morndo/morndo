import { afterEach, expect, it } from "vitest";
import type { CommandResult, LaneView, ManagerView, SidebarView, TopicView } from "@morndo/cockpit-api";
import { ObservationService } from "../src/application/observation-service.ts";
import { startInProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, pane, rowsIn, signedCookie } from "./helpers/cockpit.ts";
import { localNode, memoryBackend, refusal, type Reply } from "./helpers/fake-fleet.ts";
import { fleetRig, observationFor } from "./helpers/hub-mode.ts";
import { fileLane, history, rosterLane } from "./helpers/lane-records.ts";
import { frames, get, heard, openTopic, send, watch, type Owner } from "./helpers/prefs.ts";
import { startRights } from "./helpers/rights.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const topicId = "sample-project";
const window = "sample-builder";
const stopWindow = { node: "beta", op: "lane.stop", args: { name: window, mode: "kill", workerId: "beta.4567abcd.1" } };
const command = (laneId: string, act = "close") => ({ type: "lane.act", laneId, act });

async function read<T>(owner: Owner, path: string, definition: string): Promise<T> {
  const { status, body } = await get(owner, path);
  return expectContract<T>(definition, status, body);
}

const laneView = (owner: Owner, laneId: string) => read<LaneView>(owner, `/lanes/${laneId}`, "LaneView");

async function observed(owner: Owner) {
  const feed = await watch(owner);
  cleanup.push(() => feed.ws.terminate());
  return feed;
}

function removed(answer: Awaited<ReturnType<typeof send>>, laneId: string) {
  const result = expectContract<CommandResult>("CommandResult", answer.status, answer.body);
  expect(result).toMatchObject({ ok: true, laneId });
  const event = result.events.find(event => event.type === "lane.removed" && event.laneId === laneId);
  expect(event, "closing the lane publishes lane.removed").toBeDefined();
  return event;
}

async function terminalLane(answer: Reply = { ok: true, result: { ok: true } }) {
  const backend = memoryBackend({ "%1": { name: window, cwd: "/sample/build", screen: "$ " } });
  const rig = await fleetRig([
    localNode("alpha", "0123abcd", memoryBackend({})),
    localNode("beta", "4567abcd", backend),
  ]);
  cleanup.push(() => rig.close());
  // Keep the window in inventory even when the stop succeeds, as a stale fleet listing might.
  rig.fleet.intercept("lane.stop", async () => answer);
  const observation = observationFor(rig.ports, { quietAfterMs: 60_000 });
  await observation.poll();
  pane(backend, "%1").screen = "$ check-build\n";
  await observation.poll();
  const hub = await startInProcessHub({ observation, fleetSocket: rig.fleet.socketPath });
  cleanup.push(() => hub.close());
  const owner = { hub, cookie: await signedCookie(hub) };
  await openTopic(owner, "Sample project", "dev");
  const { id } = await rosterLane(owner, window);
  const token = hub.agents.issue("sample-manager", "manager").secret;
  const placed = await hub.post(`/api/agent/lanes/${window}/topic`, { topicId }, { authorization: `Bearer ${token}` });
  expect(placed.status).toBe(200);
  const stopCalls = () => rig.fleet.calls.filter(call => call.op === "lane.stop")
    .map(({ node, op, args }) => ({ node, op, args }));
  return { owner, id, observation, stopCalls };
}

async function sessionLane(state: "running" | "exited" = "running") {
  const fleet = fakeSessionFleet({ node: "alpha" });
  cleanup.push(() => fleet.restore());
  const observation = new ObservationService(memoryBackend({}).tmux, 60_000);
  const hub = await startInProcessHub({ fleetSocket: "/sample/fleet.sock", observation });
  cleanup.push(() => hub.close());
  const owner = { hub, cookie: await signedCookie(hub) };
  const { receipt: { laneId: id } } = await fileLane(owner);
  const sessionId = (await laneView(owner, id)).session!.sessionId;
  await expect.poll(() => fleet.streams.find(stream => stream.sessionId === sessionId)).toBeDefined();
  fleet.streams.find(stream => stream.sessionId === sessionId)?.onSnapshot({
    session: { sessionId, lastSeq: 1, state }, items: [], pendingActions: [],
  });
  await expect.poll(async () => (await laneView(owner, id)).session?.state).toBe(state);
  await observation.poll();
  const before = fleet.calls.length;
  const lifeCalls = () => fleet.calls.slice(before).filter(call => call.op !== "session.get")
    .map(({ node, op, args }) => ({ node, op, args }));
  return { owner, id, sessionId, lifeCalls };
}

async function listing(owner: Owner) {
  const [manager, sidebar, topic] = await Promise.all([
    read<ManagerView>(owner, "/manager", "ManagerView"),
    read<SidebarView>(owner, "/sidebar", "SidebarView"),
    read<TopicView>(owner, `/topics/${topicId}`, "TopicView"),
  ]);
  return {
    manager: manager.lanes.map(lane => lane.id),
    sidebar: [...sidebar.managerLanes, ...sidebar.groups.flatMap(group => group.lanes)].map(lane => lane.id),
    topic: topic.lanes.map(lane => lane.id),
  };
}

it("closing a session lane stops it with force, never removes its files, and sends lane.removed", async () => {
  for (const state of ["running", "exited"] as const) {
    const { owner, id, sessionId, lifeCalls } = await sessionLane(state);
    const feed = await observed(owner);
    const answer = await send(owner, command(id));
    expect.soft(lifeCalls(), state).toEqual(state === "running"
      ? [{ node: "alpha", op: "session.stop", args: { sessionId, force: true } }]
      : []);
    if (answer.status !== 200) {
      expect.soft(answer, state).toMatchObject({ status: 200, body: { ok: true, laneId: id } });
      continue;
    }
    const event = removed(answer, id);
    expect(await heard(feed, 1, ["lane.removed"])).toContainEqual(event);
  }
});

it("closing a terminal lane stops its window on its node with mode kill and sends lane.removed", async () => {
  const { owner, id, stopCalls } = await terminalLane();
  const feed = await observed(owner);
  const answer = await send(owner, command(id));
  expect.soft(stopCalls()).toEqual([stopWindow]);
  const event = removed(answer, id);
  expect(await heard(feed, 1, ["lane.removed"])).toContainEqual(event);
});

it("a closed lane leaves the manager view, the sidebar and its topic's lanes but keeps its history", async () => {
  const { owner, id, observation } = await terminalLane();
  for (const [view, ids] of Object.entries(await listing(owner))) expect(ids, view).toContain(id);
  const before = (await history(owner, topicId)).events.filter(row => row.laneId === id);
  expect(before.length).toBeGreaterThan(0);

  const answer = await send(owner, command(id));
  await observation.poll();
  const after = await listing(owner);
  for (const [view, ids] of Object.entries(after)) expect.soft(ids, view).not.toContain(id);
  expect((await history(owner, topicId)).events).toEqual(expect.arrayContaining(before));
  removed(answer, id);
});

it("closing a lane on an offline node changes nothing and says the node is offline", async () => {
  const { owner, id, stopCalls } = await terminalLane(refusal("node_offline", "the node is not online"));
  const feed = await observed(owner);
  await send(owner, { type: "prefs.set", theme: { id: "moss" } });
  const [beforeFrame] = await heard(feed, 1, ["prefs.changed"]);
  const beforeViews = await listing(owner);
  const beforeHistory = (await history(owner, topicId)).events;
  const commands = rowsIn(owner.hub, "cockpit_commands");
  const laneRecords = owner.hub.store.db.prepare("SELECT * FROM lane_records ORDER BY identity");
  const beforeRecords = laneRecords.all();

  const answer = await send(owner, command(id), "offline-close");
  expectApiError(answer.status, answer.body);
  expect.soft(stopCalls()).toEqual([stopWindow]);
  expect.soft(answer.body).toMatchObject({ detail: "beta is offline, so the lane can't be closed now." });
  expect(rowsIn(owner.hub, "cockpit_commands")).toBe(commands);
  expect(laneRecords.all()).toEqual(beforeRecords);
  expect(await listing(owner)).toEqual(beforeViews);
  expect((await history(owner, topicId)).events).toEqual(beforeHistory);

  // Wait for a later command's frame before checking that the failed close sent none.
  const marker = await send(owner, { type: "prefs.set", theme: { id: "sky" } });
  const result = expectContract<CommandResult>("CommandResult", marker.status, marker.body);
  expect(result.events).toHaveLength(1);
  expect(await heard(feed, 2, ["prefs.changed"])).toContainEqual(result.events[0]);
  expect(frames(feed).filter(frame => frame.seq > beforeFrame!.seq && frame.seq < result.events[0]!.seq)).toEqual([]);
});

it("closing a lane that is already gone on its node still closes it", async () => {
  const { owner, id, stopCalls } = await terminalLane(refusal("no_pane", "no lane of that name on this node"));
  const answer = await send(owner, command(id));
  expect.soft(stopCalls()).toEqual([stopWindow]);
  removed(answer, id);
  expect((await listing(owner)).sidebar).not.toContain(id);
});

it("a member without full access to the lane's topic cannot close it and no op is sent", async () => {
  const rig = await startRights();
  cleanup.push(() => rig.close());
  const id = rig.lanes.build;
  const before = [...rig.fleet.calls];

  const denied = await rig.post("ben", command(id), "member-close");
  expectApiError(403, denied.body);
  expect(denied).toMatchObject({ status: 403, body: { code: "forbidden" } });
  expect(rig.fleet.calls).toEqual(before);

  // The owner can close the same lane, so a blanket refusal cannot satisfy the rights check.
  const readerFeed = await observed(rig.as("ada"));
  const event = removed(await rig.post("owner", command(id), "owner-close"), id);
  expect(await heard(readerFeed, 1, ["lane.removed"])).toContainEqual(event);
});

it("a retried close with the same key stops the lane once", async () => {
  const { owner, id, stopCalls } = await terminalLane();
  const feed = await observed(owner);
  const first = await send(owner, command(id), "retry-close");
  const second = await send(owner, command(id), "retry-close");

  expect.soft(stopCalls()).toEqual([stopWindow]);
  const event = removed(first, id);
  expect(removed(second, id)).toEqual(event);
  expect(await heard(feed, 1, ["lane.removed"])).toEqual([event]);
});

it("stop and restart of a session lane work as before", async () => {
  const { owner, id, sessionId, lifeCalls } = await sessionLane();
  for (const act of ["stop", "restart"]) {
    const { status, body } = await send(owner, command(id, act));
    const result = expectContract<CommandResult>("CommandResult", status, body);
    expect(result).toMatchObject({ ok: true, laneId: id });
    expect(result.events).toEqual([expect.objectContaining({ type: "lane.changed", laneId: id })]);
  }
  expect(lifeCalls()).toEqual(["session.stop", "session.restart"].map(op => ({ node: "alpha", op, args: { sessionId } })));
  expect((await read<SidebarView>(owner, "/sidebar", "SidebarView")).managerLanes.map(lane => lane.id)).toContain(id);
  removed(await send(owner, command(id)), id);
});

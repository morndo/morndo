import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { LaneView, SidebarView, TopicView } from "@morndo/cockpit-api";
import { startInProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, signedCookie, startRosterHub } from "./helpers/cockpit.ts";
import { localNode, memoryBackend } from "./helpers/fake-fleet.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { fleetRig, observationFor } from "./helpers/hub-mode.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";
import { get, openTopic, send, type Owner } from "./helpers/prefs.ts";
import { fileLane, history, rosterLane } from "./helpers/lane-records.ts";
import { AlertsService } from "../src/application/alerts-service.ts";
import { SealError } from "../src/adapters/record-seal.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const socket = "/sample/fleet.sock";
const project = "sample-project";
const asked = "Check the sample queue.\nCount the queued summaries.";
const roster = async () => {
  const opened = await startRosterHub();
  cleanup.push(() => opened.close());
  return { hub: opened.hub, cookie: await signedCookie(opened.hub) };
};
const sessions = async () => {
  const fleet = fakeSessionFleet();
  cleanup.push(() => fleet.restore());
  const observation = new ObservationService(memoryBackend({}).tmux, 60_000);
  const who = await boot(observation);
  return { who, fleet, observation };
};
async function boot(observation: ObservationService, prior?: { image: Buffer; cookie: string }): Promise<Owner> {
  const hub = await startInProcessHub({
    fleetSocket: socket, officeName: "Sample Annex", observation,
    ...(prior ? { seed: dir => writeFileSync(join(dir, "morndo.db"), prior.image) } : {}),
  });
  cleanup.push(() => hub.close());
  return { hub, cookie: prior?.cookie ?? await signedCookie(hub) };
}

async function laneView(who: Owner, laneId: string) {
  const lane = await get(who, `/lanes/${laneId}`);
  return expectContract<LaneView>("LaneView", lane.status, lane.body);
}
function manager(who: Owner) {
  return { authorization: `Bearer ${who.hub.agents.issue("sample-manager", "manager").secret}` };
}
function place(who: Owner, lane: string, headers = manager(who), topicId = project) {
  return who.hub.post(`/api/agent/lanes/${lane}/topic`, { topicId }, headers);
}

it("lane.file with a topicId files the lane under it", async () => {
  const { who, observation } = await sessions();
  await openTopic(who, "Sample project", "dev");
  const { receipt, events } = await fileLane(who, { topicId: project });
  expect.soft(receipt.filedUnder).toEqual({ kind: "topic", id: project });
  expect.soft(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "lane.filed", laneId: receipt.laneId, topicId: project }),
    expect.objectContaining({ type: "topic.changed", topicId: project }),
  ]));
  await observation.poll();
  const sidebar = await get(who, "/sidebar");
  const group = expectContract<SidebarView>("SidebarView", sidebar.status, sidebar.body).groups.find(row => row.id === project);
  expect.soft(group?.lanes.map(lane => lane.id)).toContain(receipt.laneId);
  const read = await get(who, `/topics/${project}`);
  expect(expectContract<TopicView>("TopicView", read.status, read.body).lanes.map(lane => lane.id)).toContain(receipt.laneId);
});

it("lane.file into an unknown topic is 404 and starts nothing; into another module's topic is 400", async () => {
  const { who, fleet } = await sessions();
  await openTopic(who, "Sample launch", "gtm");
  for (const [topicId, status] of [["missing-topic", 404], ["sample-launch", 400]] as const) {
    const read = await send(who, { type: "lane.file", text: asked, topicId });
    expect.soft(read.status, topicId).toBe(status);
    if (read.status === status) expectApiError(status, read.body);
  }
  expect(fleet.creates()).toEqual([]);
});

it("LaneView carries topicId, lead, asked with its source, and waitsFor the lead person when the session waits", async () => {
  const { who, fleet } = await sessions();
  await openTopic(who, "Sample project", "dev");
  const { receipt } = await fileLane(who, { topicId: project, leadId: "owner", text: asked });
  await expect.poll(() => fleet.streams.length).toBeGreaterThan(0);
  expect(fleet.creates()).toHaveLength(1);
  const sid = "00000000-0000-4000-8000-000000000001";
  fleet.streams.at(-1)?.onSnapshot({ session: { sessionId: sid, lastSeq: 1, state: "waiting" }, items: [], pendingActions: [] });
  await expect.poll(async () => (await laneView(who, receipt.laneId)).session?.state).toBe("waiting");
  const lane = await laneView(who, receipt.laneId);
  expect(lane.session?.sessionId).toBe(sid);
  expect(lane).toMatchObject({
    topicId: project, lead: { id: "owner", kind: "person" }, asked,
    askedMeta: { source: expect.stringMatching(/\S/) }, waitsFor: { id: "owner", kind: "person" },
  });
});

it("the asked text is sealed at rest", async () => {
  const { who } = await sessions();
  await openTopic(who, "Sample project", "dev");
  const { receipt } = await fileLane(who, { topicId: project, text: asked });
  const rows = who.hub.store.db.prepare("SELECT asked FROM lane_records").all();
  expect(rows).toEqual([{ asked: expect.stringMatching(/^s1\./) }]);
  expect(JSON.stringify(rows)).not.toContain(asked.split("\n")[0]);
  expect((await laneView(who, receipt.laneId)).asked).toBe(asked);
});

it("a session lane keeps its topic across a hub restart; a tmux lane across its tmux server's restart", async () => {
  const { who } = await sessions();
  await openTopic(who, "Sample project", "dev");
  const { receipt } = await fileLane(who, { topicId: project });
  const image = who.hub.store.db.serialize();
  await cleanup.pop()?.();
  const backend = memoryBackend({ "%1": { name: "sample-builder", cwd: "/sample", screen: "$ " } });
  let node = localNode("sample-node", "0123abcd", backend);
  const rig = await fleetRig([{
    ...node, inventory: () => node.inventory(), handle: (...args) => node.handle(...args),
  }]);
  cleanup.push(() => rig.close());
  const observation = observationFor(rig.ports, { quietAfterMs: 60_000 });
  const restarted = await boot(observation, { image, cookie: who.cookie });
  await observation.poll();
  expect.soft((await laneView(restarted, receipt.laneId)).topicId).toBe(project);
  const oldId = (await rosterLane(restarted, "sample-builder")).id;
  expect((await place(restarted, "sample-builder")).status).toBe(200);
  node = localNode("sample-node", "9876abcd", backend);
  await rig.fleet.setStatus("sample-node", "offline");
  await rig.fleet.setStatus("sample-node", "online");
  await expect.poll(async () => {
    await observation.poll();
    return (await rosterLane(restarted, "sample-builder")).id;
  }).not.toBe(oldId);
  const newId = (await rosterLane(restarted, "sample-builder")).id;
  expect((await laneView(restarted, newId)).topicId).toBe(project);
});

it("the Manager places a lane by name through the agents' door", async () => {
  const who = await roster();
  await openTopic(who, "Sample project", "dev");
  await openTopic(who, "Sample launch", "gtm");
  const worker = { authorization: `Bearer ${who.hub.agents.issue("builder", "worker").secret}` };
  expect((await place(who, "builder", worker)).status).toBe(403);
  expect((await place(who, "builder", manager(who), "sample-launch")).status).toBe(400);
  const lane = await rosterLane(who, "builder");
  expect((await place(who, "builder")).status).toBe(200);
  expect.soft(who.hub.store.db.prepare("SELECT kind FROM record_entries WHERE topic = ? AND lane IS NOT NULL").pluck().all(project)).toEqual(["lane.moved"]);
  expect.soft((await laneView(who, lane.id)).topicId).toBe(project);
  expect((await history(who, project)).events).toEqual(expect.arrayContaining([
    expect.objectContaining({ laneId: lane.id, actor: expect.objectContaining({ kind: "agent", id: "manager" }) }),
  ]));
});

it("a placed lane's board task moving to review writes a history line, and TopicView.tasks lists it", async () => {
  const who = await roster();
  await openTopic(who, "Sample project", "dev");
  const lane = await rosterLane(who, "builder");
  expect((await place(who, "builder")).status).toBe(200);
  const actor = { kind: "worker", name: "builder", token: "sample-worker" } as const;
  const added = who.hub.board.create({ title: "Check the queue", assignee: "builder" }, { kind: "manager", name: "manager", token: "sample-manager" });
  if (!added.ok) throw new Error(added.problem);
  for (const to of ["doing", "review"] as const) expect(who.hub.board.act(added.task.key, { action: "move", to }, actor).ok).toBe(true);
  const read = await get(who, `/topics/${project}`);
  expect(expectContract<TopicView>("TopicView", read.status, read.body).tasks).toEqual([
    expect.objectContaining({ laneId: lane.id, task: "Check the queue" }),
  ]);
  expect.soft(who.hub.store.db.prepare("SELECT count(*) FROM record_entries WHERE topic = ? AND kind = 'task.moved'").pluck().get(project)).toBeGreaterThan(0);
  expect((await history(who, project)).events).toEqual(expect.arrayContaining([
    expect.objectContaining({ laneId: lane.id, text: expect.stringMatching(/review/i), actor: expect.objectContaining({ kind: "agent", name: "builder" }) }),
  ]));
});

async function sampleTask(who: Owner, title: string) {
  const added = who.hub.board.create({ title, assignee: "builder" }, { kind: "manager", name: "manager", token: "sample-manager" });
  if (!added.ok) throw new Error(added.problem);
  return added.task.key;
}
const worker = { kind: "worker", name: "builder", token: "sample-worker" } as const;
const lines = (who: Owner, kind: string) => who.hub.store.db.prepare("SELECT count(*) FROM record_entries WHERE topic = ? AND kind = ?").pluck().get(project, kind) as number;

it("a board move out of doing and out of review writes its history line", async () => {
  const who = await roster();
  await openTopic(who, "Sample project", "dev");
  expect((await place(who, "builder")).status).toBe(200);
  const first = await sampleTask(who, "Check the queue");
  for (const to of ["doing", "blocked"] as const) {
    expect(who.hub.board.act(first, { action: "move", to, ...(to === "blocked" ? { reason: "Waiting on a sample answer." } : {}) }, worker).ok, to).toBe(true);
  }
  expect(lines(who, "task.moved")).toBe(2);
  const second = await sampleTask(who, "Check the reports");
  for (const to of ["doing", "review"] as const) expect(who.hub.board.act(second, { action: "move", to }, worker).ok).toBe(true);
  const before = lines(who, "task.moved");
  const done = who.hub.board.act(second, { action: "move", to: "todo" }, { kind: "manager", name: "manager", token: "sample-manager" });
  expect(done.ok, "a move out of review").toBe(true);
  expect(lines(who, "task.moved")).toBe(before + 1);
});

it("a history line that cannot be written leaves the board move done, writes no line and raises the record alert", async () => {
  const alerts = new AlertsService();
  const opened = await startRosterHub("North Annex", { alerts });
  cleanup.push(() => opened.close());
  const who = { hub: opened.hub, cookie: await signedCookie(opened.hub) };
  await openTopic(who, "Sample project", "dev");
  expect((await place(who, "builder")).status).toBe(200);
  const key = await sampleTask(who, "Check the queue");
  const seal = vi.spyOn(who.hub.store.seals, "seal").mockImplementation(() => { throw new SealError("no-key", "sample missing key"); });
  try {
    expect(who.hub.board.act(key, { action: "move", to: "doing" }, worker).ok).toBe(true);
  } finally { seal.mockRestore(); }
  expect(who.hub.store.task(key)?.status).toBe("doing");
  expect(lines(who, "task.moved")).toBe(0);
  expect(alerts.view().items.map(item => item.kind)).toEqual(["record_keyring_missing"]);
});

it("another failing history write also leaves the board move done and no line", async () => {
  const who = await roster();
  await openTopic(who, "Sample project", "dev");
  expect((await place(who, "builder")).status).toBe(200);
  who.hub.store.db.exec("CREATE TRIGGER sample_refuse BEFORE INSERT ON record_entries WHEN NEW.kind = 'task.moved' BEGIN SELECT RAISE(ABORT, 'sample refusal'); END");
  const key = await sampleTask(who, "Check the queue");
  expect(who.hub.board.act(key, { action: "move", to: "doing" }, worker).ok).toBe(true);
  expect(who.hub.store.task(key)?.status).toBe("doing");
  expect(lines(who, "task.moved")).toBe(0);
});

it("stopping a session lane that has no lane record sets its closing time", async () => {
  const { who } = await sessions();
  const { receipt } = await fileLane(who, {});
  who.hub.store.db.prepare("DELETE FROM lane_records").run();
  expect((await laneView(who, receipt.laneId)).closedAt ?? null).toBeNull();
  const stopped = await send(who, { type: "lane.act", laneId: receipt.laneId, act: "stop" });
  expect(stopped.status).toBe(200);
  expect((await laneView(who, receipt.laneId)).closedAt).toEqual(expect.stringMatching(/^\d{4}-/));
});

it("a leadId is checked with or without a topic", async () => {
  const { who, fleet } = await sessions();
  for (const body of [{ toManager: true }, {}] as const) {
    const read = await send(who, { type: "lane.file", text: asked, leadId: "nobody", ...body });
    expect.soft(read.status, JSON.stringify(body)).toBe(404);
    if (read.status === 404) expectApiError(read.status, read.body);
  }
  expect(fleet.creates()).toEqual([]);
});

it("a keyed lane.file into a topic sent twice gives one record, one history line and the same answer", async () => {
  const { who, fleet } = await sessions();
  await openTopic(who, "Sample project", "dev");
  const one = await send(who, { type: "lane.file", text: asked, topicId: project }, "sample-file-key");
  const two = await send(who, { type: "lane.file", text: asked, topicId: project }, "sample-file-key");
  expect.soft(one.status).toBe(200);
  expect.soft(two).toEqual(one);
  expect(fleet.creates()).toHaveLength(1);
  expect(who.hub.store.db.prepare("SELECT count(*) FROM lane_records").pluck().get()).toBe(1);
  expect(lines(who, "lane.filed")).toBe(1);
});

it("the history of a tmux lane reads under the lane's new id after its tmux server restarts", async () => {
  const backend = memoryBackend({ "%1": { name: "sample-builder", cwd: "/sample", screen: "$ " } });
  let node = localNode("sample-node", "0123abcd", backend);
  const rig = await fleetRig([{ ...node, inventory: () => node.inventory(), handle: (...args) => node.handle(...args) }]);
  cleanup.push(() => rig.close());
  const observation = observationFor(rig.ports, { quietAfterMs: 60_000 });
  const who = await boot(observation);
  await observation.poll();
  await openTopic(who, "Sample project", "dev");
  const oldId = (await rosterLane(who, "sample-builder")).id;
  expect((await place(who, "sample-builder")).status).toBe(200);
  node = localNode("sample-node", "9876abcd", backend);
  await rig.fleet.setStatus("sample-node", "offline");
  await rig.fleet.setStatus("sample-node", "online");
  await expect.poll(async () => { await observation.poll(); return (await rosterLane(who, "sample-builder")).id; }).not.toBe(oldId);
  const newId = (await rosterLane(who, "sample-builder")).id;
  const page = await history(who, project, `?laneId=${encodeURIComponent(newId)}`);
  expect(page.events.map(line => line.laneId)).toEqual([newId]);
  expect((await history(who, project)).events.map(line => line.laneId).filter(id => id !== null)).toEqual([newId]);
});

it("shows a tmux pane's run in the lane view and keeps the lane state independent of run questions", async () => {
  const name = "sample-runner";
  const backend = memoryBackend({ "%1": { name, cwd: "/sample/repo", screen: "$ " } });
  const node = localNode("sample-node", "0123abcd", backend);
  const at = "2026-02-04T12:05:00Z";
  const head = "1234567890abcdef1234567890abcdef12345678";
  const run = {
    slug: "sample-run", updatedAt: at, size: "small",
    steps: [
      { name: "Prepare", state: "done" as const, note: "" },
      { name: "Build", state: "running" as const, note: "Packing the sample" },
      { name: "Publish", state: "todo" as const, note: "" },
      { name: "Export", state: "failed" as const, note: "No output" },
      { name: "Archive", state: "failed" as const, note: "" },
    ],
    checks: [
      { kind: "check" as const, text: "Sample lint", result: "passed", at },
      { kind: "qa" as const, text: "Sample page", result: "looked good", at },
      { kind: "probe" as const, text: "Internal sample", result: "recorded", at },
    ],
    review: { head, at, p0: 0, p1: 1, p2: 2, p3: 0, rounds: 2 },
    finished: null as { at: string; head: string; text: string } | null,
    waiting: 0,
  };
  let includeRun = false;
  let version = 1;
  const inventory = async () => {
    const { panes } = await node.inventory();
    return { invVersion: version, panes: includeRun ? panes.map(p => ({ ...p, run })) : panes };
  };
  const rig = await fleetRig([{
    ...node, inventory,
    handle: async (op, args, key) => op === "inventory.get" ? { ok: true, result: await inventory() } : node.handle(op, args, key),
  }]);
  cleanup.push(() => rig.close());
  const observation = observationFor(rig.ports, { quietAfterMs: 60_000 });
  const who = await boot(observation);
  await observation.poll();
  const id = (await rosterLane(who, name)).id;
  const initial = await laneView(who, id);
  expect(initial).toMatchObject({ session: null, steps: [], doneNote: "", standing: { headline: "", detail: "" } });

  async function publish() {
    version++;
    await rig.fleet.setStatus("sample-node", "offline");
    await rig.fleet.setStatus("sample-node", "online");
    await observation.poll();
    return laneView(who, id);
  }

  includeRun = true;
  run.waiting = 2;
  expect.soft(await publish()).toMatchObject({
    session: null,
    steps: [
      { kind: "ok", text: "Prepare", who: "" },
      { kind: "now", text: "Build", who: "" },
      { kind: "todo", text: "Publish", who: "" },
      { kind: "todo", text: "Export: failed. No output", who: "" },
      { kind: "todo", text: "Archive: failed", who: "" },
      { kind: "todo", text: "Fresh review: 2 rounds, 1 serious finding open", who: "" },
      { kind: "ok", text: "Checked: Sample lint", who: "passed" },
    ],
    doneNote: "",
    standing: { headline: "Build", detail: "Packing the sample. 2 questions open." },
  });

  run.review.p1 = 0;
  run.finished = { at, head, text: "Sample packed." };
  run.waiting = 1;
  const finished = await publish();
  expect.soft(finished).toMatchObject({
    state: initial.state, stateWord: initial.stateWord, waitsFor: initial.waitsFor,
    doneNote: "Done. Sample packed. Reviewed at 1234567.",
    standing: { headline: "Finished", detail: "1 question open." },
  });
  expect.soft(finished.steps[5]).toMatchObject({ kind: "ok", text: "Fresh review: 2 rounds, nothing serious open" });

  run.finished.head = "abcdef1234567890abcdef1234567890abcdef12";
  expect((await publish()).doneNote).toBe("Done. Sample packed.");
});

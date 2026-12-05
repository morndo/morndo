import type { BriefView, CommandResult, LaneView, SessionState, TopicView } from "@morndo/cockpit-api";
import { afterEach, expect, it } from "vitest";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, openFeed, signedCookie } from "./helpers/cockpit.ts";
import { fileLane, history } from "./helpers/lane-records.ts";
import { frames, get, openTopic, send, type Owner } from "./helpers/prefs.ts";
import { addPerson } from "./helpers/rights.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

const START = Date.parse("2026-10-01T07:00:00Z");
const BERLIN_CUT = Date.parse("2026-10-01T16:00:00Z");
const MINUTE = 60_000;
const LAUNCH = "sample-launch";
const DOCS = "sample-docs";
const COVER_QUESTION = "Which cover should we print?";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function coverAsk(at: number) {
  return {
    actionId: "sample-cover-choice", kind: "question", toolName: "AskUserQuestion", requestedAt: new Date(at).toISOString(),
    questions: [{ question: COVER_QUESTION, options: [{ label: "Use blue" }] }],
  };
}

async function start(at = START) {
  let time = at;
  const now = () => time;
  const fleet = fakeSessionFleet();
  cleanup.push(() => fleet.restore());
  const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, MINUTE, now);
  const hub = await startInProcessHub({
    now, observation, fleetSocket: "/sample/fleet.sock", officeName: "Sample Print Room",
    watch: {
      workers: () => observation.snapshot().workers,
      history: () => [], openQuestions: () => [], screen: () => undefined,
    },
  });
  cleanup.push(() => hub.close());
  const owner = { hub, cookie: await signedCookie(hub) };

  async function file(topicId: string, title: string, state: SessionState, pendingActions: ReturnType<typeof coverAsk>[] = []) {
    const { receipt: { laneId } } = await fileLane(owner, { topicId, text: title });
    const read = await get(owner, `/lanes/${laneId}`);
    const lane = expectContract<LaneView>("LaneView", read.status, read.body);
    if (!lane.session) expect.fail(`Fixture lane ${title} has no session`);
    const { sessionId } = lane.session;
    const streamFor = () => fleet.streams.find(stream => stream.sessionId === sessionId);
    await expect.poll(streamFor).toBeDefined();
    const stream = streamFor()!;
    stream.onSnapshot({ session: { sessionId, lastSeq: 1, state }, items: [], pendingActions });
    await observation.poll();
    return { laneId, stream };
  }

  return { owner, file, observation, now, advance: (ms: number) => { time += ms; } };
}

async function brief(who: Owner) {
  const { status, body } = await get(who, "/brief");
  return expectContract<BriefView>("BriefView", status, body);
}

async function topic(who: Owner, id: string) {
  const { status, body } = await get(who, `/topics/${id}`);
  return expectContract<TopicView>("TopicView", status, body);
}

it("the brief lists the reader's topics with their state, lanes in words and latest line", async () => {
  const s = await start();
  await openTopic(s.owner, "Sample docs", "dev");
  await s.file(DOCS, "Review the sample docs", "waiting");
  s.advance(MINUTE);
  await openTopic(s.owner, "Sample launch", "dev");
  await s.file(LAUNCH, "Build the sample preview", "running");
  s.advance(MINUTE);
  await s.file(LAUNCH, "Check the sample labels", "idle");

  expect((await topic(s.owner, DOCS)).health?.state).toBe("warn");
  expect((await topic(s.owner, LAUNCH)).health?.state).toBe("ok");
  const docs = (await history(s.owner, DOCS)).events[0];
  const launch = (await history(s.owner, LAUNCH)).events[0];
  expect(docs?.text).toBe("Filed Review the sample docs.");
  expect(launch?.text).toBe("Filed Check the sample labels.");

  const spend = { amountMinor: 0, currency: "EUR" };
  expect((await brief(s.owner)).topics, "brief topics in health order").toEqual([
    { id: DOCS, name: "Sample docs", state: "warn", progress: "1 lane, 0 at work", verdict: docs!.text, spend },
    { id: LAUNCH, name: "Sample launch", state: "ok", progress: "2 lanes, 1 at work", verdict: launch!.text, spend },
  ]);
});

it("a failed lane and a lane waiting long for an answer burn, with words and the lane as target", async () => {
  const s = await start();
  await openTopic(s.owner, "Sample launch", "dev");
  await openTopic(s.owner, "Sample docs", "dev");
  const waiting = await s.file(DOCS, "Print the sample cover", "waiting", [coverAsk(s.now())]);
  s.advance(45 * MINUTE);
  const failed = await s.file(LAUNCH, "Build the sample package", "failed");

  for (const [laneId, state] of [[waiting.laneId, "waiting"], [failed.laneId, "failed"]]) {
    const { status, body } = await get(s.owner, `/lanes/${laneId}`);
    expect(expectContract<LaneView>("LaneView", status, body).session?.state).toBe(state);
  }
  s.owner.hub.escalations.poll();
  expect(s.owner.hub.escalations.board().items).toContainEqual(expect.objectContaining({
    title: COVER_QUESTION, laneId: waiting.laneId, askedAt: START, status: "open",
  }));

  const burns = (await brief(s.owner)).burns;
  expect(burns, "brief burns for both affected lanes").toHaveLength(2);
  expect(burns).toEqual(expect.arrayContaining([
    expect.objectContaining({
      laneId: failed.laneId, target: { kind: "lane", id: failed.laneId }, topicId: LAUNCH, topicName: "Sample launch",
      title: "Build the sample package", detail: expect.stringMatching(/fail|error/i),
    }),
    expect.objectContaining({
      laneId: waiting.laneId, target: { kind: "lane", id: waiting.laneId }, topicId: DOCS, topicName: "Sample docs",
      title: "Print the sample cover", detail: expect.stringMatching(/wait.*(?:answer|owner|you|cover)|which cover/i),
    }),
  ]));
  expect(Date.parse(burns.find(burn => burn.laneId === waiting.laneId)!.stuckAt)).toBe(START);
  expect(Date.parse(burns.find(burn => burn.laneId === failed.laneId)!.stuckAt)).toBe(s.now());
});

it("overnight lists what happened since 18:00 in the office's zone, newest first", async () => {
  const s = await start(BERLIN_CUT - MINUTE);
  s.owner.hub.store.saveSetting("time_zone", "Europe/Berlin");
  await openTopic(s.owner, "Sample launch", "dev");
  const { laneId: closing } = await s.file(LAUNCH, "Check the old sample proof", "waiting", [coverAsk(s.now())]);
  s.owner.hub.escalations.poll();

  s.advance(2 * MINUTE);
  const filedAt = s.now();
  const finished = await s.file(LAUNCH, "Print the sample proofs", "running");
  s.advance(MINUTE);
  const previous = await brief(s.owner);
  expect(previous.decisions).toEqual([expect.objectContaining({ title: COVER_QUESTION, laneId: closing })]);

  s.advance(MINUTE);
  const finishedAt = s.now();
  finished.stream.onEvent({ seq: 2, at: new Date(finishedAt).toISOString(), event: { type: "state", state: "exited" } });
  await s.observation.poll();
  const lane = await get(s.owner, `/lanes/${finished.laneId}`);
  expect(expectContract<LaneView>("LaneView", lane.status, lane.body).session?.state).toBe("exited");

  s.advance(MINUTE);
  const answeredAt = s.now();
  const answer = await send(s.owner, { type: "decision.approve", decisionId: previous.decisions[0]!.id });
  expect(expectContract<CommandResult>("CommandResult", answer.status, answer.body).ok).toBe(true);
  expect(s.owner.hub.escalations.board().items).toContainEqual(expect.objectContaining({
    title: COVER_QUESTION, laneId: closing, status: "answered", decision: expect.objectContaining({ at: answeredAt }),
  }));

  s.advance(MINUTE);
  const closedAt = s.now();
  const closed = await send(s.owner, { type: "lane.act", act: "close", laneId: closing });
  expect(expectContract<CommandResult>("CommandResult", closed.status, closed.body).events).toContainEqual(
    expect.objectContaining({ type: "lane.removed", laneId: closing }),
  );

  const view = await brief(s.owner);
  expect(view.overnight, "brief overnight rows since 18:00 in Berlin").toMatchObject([
    { laneId: closing, text: expect.stringMatching(/closed/i), undoable: false },
    { laneId: closing, text: expect.stringMatching(/answer|use blue/i), undoable: false },
    { laneId: finished.laneId, text: expect.stringMatching(/finished|completed/i), undoable: false },
    { laneId: finished.laneId, text: expect.stringMatching(/filed/i), undoable: false },
  ]);
  expect(view.overnight.map(row => Date.parse(row.at))).toEqual([closedAt, answeredAt, finishedAt, filedAt]);
  expect(Date.parse(view.overnightSinceAt)).toBe(BERLIN_CUT);
  expect(Date.parse(previous.overnightSinceAt)).toBe(BERLIN_CUT);
});

it("a quiet office has no burns and nothing overnight", async () => {
  const s = await start(BERLIN_CUT - 15 * MINUTE);
  s.owner.hub.store.saveSetting("time_zone", "Europe/Berlin");
  await openTopic(s.owner, "Sample docs", "dev");
  await s.file(DOCS, "Set the sample pages", "running");
  await s.file(DOCS, "Check the sample margins", "idle");
  await s.file(DOCS, "Print the sample cover", "waiting", [coverAsk(s.now())]);
  s.advance(20 * MINUTE);
  s.owner.hub.escalations.poll();
  const view = await brief(s.owner);
  expect(view.burns).toEqual([]);
  expect(view.overnight).toEqual([]);
  expect(view.topics, "the quiet topic is still listed").toMatchObject([{ id: DOCS, name: "Sample docs" }]);
});

it("a member's brief shows only the topics they can see", async () => {
  const { owner } = await start();
  await openTopic(owner, "Sample launch", "dev");
  await openTopic(owner, "Sample docs", "dev");
  const cookie = await addPerson(owner.hub, {
    id: "p-0123456789ab", name: "Mina Example", email: "mina@example.test", state: "active", grants: { [DOCS]: "view" },
  });
  const member = { hub: owner.hub, cookie };
  expect((await topic(member, DOCS)).viewer.role).toBe("view");
  expect((await get(member, `/topics/${LAUNCH}`)).status).toBe(404);

  expect((await brief(member)).topics.map(({ id, name }) => ({ id, name })), "member's visible brief topics").toEqual([
    { id: DOCS, name: "Sample docs" },
  ]);
});

it("a lane change sends brief.changed to the owner", async () => {
  const s = await start();
  await openTopic(s.owner, "Sample launch", "dev");
  const { laneId } = await s.file(LAUNCH, "Run the sample build", "running");
  const feed = await openFeed(s.owner.hub, "/api/cockpit/feed?after=999999", s.owner.cookie);
  cleanup.push(() => feed.ws.terminate());
  await expect.poll(() => feed.messages.map(raw => JSON.parse(raw))).toEqual([{ type: "feed.reset" }]);

  s.advance(MINUTE);
  const stopped = await send(s.owner, { type: "lane.act", act: "stop", laneId });
  const result = expectContract<CommandResult>("CommandResult", stopped.status, stopped.body);
  const laneChange = result.events.find(event => event.type === "lane.changed");
  expect(laneChange).toMatchObject({ laneId });
  await expect.poll(() => frames(feed)).toContainEqual(laneChange);
  await expect.poll(() => frames(feed).filter(frame => frame.type === "brief.changed"), {
    message: "owner feed receives brief.changed after the lane change", timeout: 2_000,
  }).toHaveLength(1);
  expect(feed.invalid).toEqual([]);
});

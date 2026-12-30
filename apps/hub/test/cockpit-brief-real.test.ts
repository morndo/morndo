import type { BriefView, CommandResult, LaneView, SessionState, TopicView } from "@morndo/cockpit-api";
import { afterEach, expect, it } from "vitest";
import { ObservationService } from "../src/application/observation-service.ts";
import { expectContract, signedCookie } from "./helpers/cockpit.ts";
import { fileLane } from "./helpers/lane-records.ts";
import { get, openTopic, send, type Owner } from "./helpers/prefs.ts";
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

function coverAsk(at: number, question = COVER_QUESTION) {
  return {
    actionId: "sample-cover-choice", kind: "question", toolName: "AskUserQuestion", requestedAt: new Date(at).toISOString(),
    questions: [{ question, options: [{ label: "Use blue" }] }],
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

it("the brief lists the reader's topics with their state, lanes in words and health word", async () => {
  const s = await start();
  await openTopic(s.owner, "Sample docs", "dev");
  await s.file(DOCS, "Review the sample docs", "waiting");
  s.advance(MINUTE);
  await openTopic(s.owner, "Sample launch", "dev");
  await s.file(LAUNCH, "Build the sample preview", "running");
  s.advance(MINUTE);
  await s.file(LAUNCH, "Check the sample labels", "idle");

  const docs = (await topic(s.owner, DOCS)).health;
  const launch = (await topic(s.owner, LAUNCH)).health;
  expect(docs?.state).toBe("warn");
  expect(launch?.state).toBe("ok");

  const spend = { amountMinor: 0, currency: "EUR" };
  expect((await brief(s.owner)).topics, "brief topics in health order").toEqual([
    { id: DOCS, name: "Sample docs", state: "warn", progress: "1 lane, 0 at work", verdict: docs!.word, spend },
    { id: LAUNCH, name: "Sample launch", state: "ok", progress: "2 lanes, 1 at work", verdict: launch!.word, spend },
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
  finished.stream.onSnapshot({
    session: { sessionId: finished.stream.sessionId, lastSeq: 2, state: "exited", exit: { at: new Date(finishedAt).toISOString(), code: 0, signal: null } },
    items: [], pendingActions: [],
  });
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
    { laneId: closing, text: `Answered “${COVER_QUESTION}”: Use blue.`, undoable: false },
    { laneId: finished.laneId, text: expect.stringMatching(/finished|completed/i), undoable: false },
    { laneId: finished.laneId, text: expect.stringMatching(/filed/i), undoable: false },
  ]);
  expect(view.overnight.map(row => Date.parse(row.at))).toEqual([closedAt, answeredAt, finishedAt, filedAt]);
  expect(Date.parse(view.overnightSinceAt)).toBe(BERLIN_CUT);
  expect(Date.parse(previous.overnightSinceAt)).toBe(BERLIN_CUT);
});

it("an answer in the owner's own words names the question and never the words", async () => {
  const s = await start(BERLIN_CUT - MINUTE);
  s.owner.hub.store.saveSetting("time_zone", "Europe/Berlin");
  await openTopic(s.owner, "Sample launch", "dev");
  await s.file(LAUNCH, "Check the sample proof", "waiting", [coverAsk(s.now(), "Choose the cover for the sample print run.")]);
  s.owner.hub.escalations.poll();
  const previous = await brief(s.owner);
  const words = "Print the alternate sample cover.";

  s.advance(2 * MINUTE);
  const answer = await send(s.owner, {
    type: "decision.change", decisionId: previous.decisions[0]!.id, text: words,
  });
  expect(expectContract<CommandResult>("CommandResult", answer.status, answer.body).ok).toBe(true);

  const view = await brief(s.owner);
  expect(view.overnight).toHaveLength(1);
  expect(view.overnight[0]!.text).toBe("Answered “Choose the cover for the sample print run”.");
  expect(view.overnight[0]!.text).not.toContain(words);
});

it("a topic without lanes says so, and a reader who may not see its lanes gets no count", async () => {
  const s = await start();
  await openTopic(s.owner, "Sample empty", "dev");
  await openTopic(s.owner, "Sample docs", "dev");
  await s.file(DOCS, "Review the sample docs", "waiting");

  const ownerTopics = (await brief(s.owner)).topics;
  expect(ownerTopics.find(topic => topic.id === "sample-empty")?.progress).toBe("No lanes");
  expect(ownerTopics.find(topic => topic.id === DOCS)?.progress).toBe("1 lane, 0 at work");

  const cookie = await addPerson(s.owner.hub, {
    id: "p-0123456789ab", name: "Mina Example", email: "mina@example.test", state: "active", grants: { [DOCS]: "view" },
  });
  const member = { hub: s.owner.hub, cookie };
  expect((await topic(member, DOCS)).viewer.role).toBe("view");
  expect((await brief(member)).topics).toEqual([
    expect.objectContaining({ id: DOCS, verdict: "Needs you", progress: "" }),
  ]);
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

it("the manager's brief facts span modules and link into both topics", async () => {
  const s = await start(Date.parse("2026-10-01T07:45:00Z"));
  const manager = s.owner.hub.agents.issue("Sample manager", "manager");
  const headers = { authorization: `Bearer ${manager.secret}` };
  const path = s.owner.hub.base + "/api/agent/brief";
  expect((await fetch(path + "/start", { method: "POST", headers })).status).toBe(200);
  s.advance(MINUTE);
  await openTopic(s.owner, "Sample pages", "dev");
  await openTopic(s.owner, "Sample cards", "gtm");
  const pages = await s.file("sample-pages", "Prepare the sample pages", "running");
  expect((await send(s.owner, { type: "module.switch", moduleId: "gtm" })).status).toBe(200);
  const cards = await s.file("sample-cards", "Prepare the sample cards", "running");
  s.advance(MINUTE);
  const reply = await fetch(path + "/facts", { headers });
  expect(reply.status).toBe(200);
  const facts = await reply.json() as { lines: string[] };
  expect(facts.lines).toEqual(expect.arrayContaining([
    expect.stringContaining(`morndo://dev/lane/${pages.laneId}`),
    expect.stringContaining(`morndo://gtm/lane/${cards.laneId}`),
  ]));
});

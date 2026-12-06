import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BriefView, CommandResult, SessionState } from "@morndo/cockpit-api";
import type { ExitInfo } from "@morndo/session-api";
import { afterEach, expect, it } from "vitest";
import { cockpitLaneId } from "../src/application/cockpit-views/common.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { RecordStore } from "../src/application/record-store.ts";
import { expectContract, signedCookie } from "./helpers/cockpit.ts";
import { fileLane, history } from "./helpers/lane-records.ts";
import { get, openTopic, send, type Owner } from "./helpers/prefs.ts";
import { addPerson } from "./helpers/rights.ts";
import { fakeSessionFleet } from "./helpers/session-fleet.ts";
import { startInProcessHub } from "./inprocess-hub.ts";

const TOPIC = "sample-print";
const TOPIC_NAME = "Sample print";
const EVENING = Date.parse("2026-10-01T21:00:00Z");
const EXITED = Date.parse("2026-10-01T22:00:00Z");
const RESTARTED = Date.parse("2026-10-02T04:00:00Z");
const EXIT_TIME = new Date(EXITED).toISOString();
const NODE = "sample-node";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function sampleLane(suffix: string, title: string) {
  const sessionId = `00000000-0000-4000-8000-000000000${suffix}`;
  const workerId = `${NODE}.session.${sessionId}`;
  return { title, sessionId, workerId, laneId: cockpitLaneId(workerId) };
}
type SampleLane = ReturnType<typeof sampleLane>;
const labels = sampleLane("201", "Print the sample labels");
const covers = sampleLane("202", "Print the sample covers");

async function brief(owner: Owner): Promise<BriefView> {
  const { status, body } = await get(owner, "/brief");
  return expectContract<BriefView>("BriefView", status, body);
}

async function fixture(lanes: SampleLane[]) {
  let time = EVENING;
  const now = () => time;
  const fleet = fakeSessionFleet({ node: NODE, sessions: lanes });
  cleanup.push(() => fleet.restore());
  const dir = mkdtempSync(join(tmpdir(), "morndo-brief-exits-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

  async function boot(seed?: (dir: string) => void, cookie?: string) {
    const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 60_000, now);
    const firstStream = fleet.streams.length;
    const hub = await startInProcessHub({ now, observation, ...(seed ? { seed } : {}), fleetSocket: "/sample/fleet.sock" });
    const close = () => hub.close();
    cleanup.push(close);
    const owner = { hub, cookie: cookie ?? await signedCookie(hub) };
    const streamFor = (lane: SampleLane) => {
      const stream = fleet.streams.slice(firstStream).find(stream => stream.sessionId === lane.sessionId);
      if (!stream) throw new Error(`Fixture lane ${lane.title} has no session stream`);
      return stream;
    };
    return {
      owner, poll: () => observation.poll(),
      snapshot(lane: SampleLane, state: SessionState, exit?: ExitInfo, lastSeq = 1) {
        streamFor(lane).onSnapshot({
          session: { sessionId: lane.sessionId, lastSeq, state, exit }, items: [], pendingActions: [],
        });
      },
      finish(lane: SampleLane, exit: Omit<ExitInfo, "at">) {
        const stream = streamFor(lane);
        const at = new Date(now()).toISOString();
        stream.onEvent({ seq: 2, at, event: { type: "exited", ...exit } });
        stream.onEvent({ seq: 3, at, event: { type: "state", state: "exited" } });
      },
      async restart() {
        const database = join(dir, "saved.db");
        linkSync(join(hub.dir, "morndo.db"), database);
        await close();
        cleanup.splice(cleanup.indexOf(close), 1);
        time = RESTARTED;
        const reopened = await boot(target => linkSync(database, join(target, "morndo.db")), owner.cookie);
        expect((await brief(reopened.owner)).overnight).toEqual([]);
        return reopened;
      },
    };
  }

  const first = await boot();
  await openTopic(first.owner, TOPIC_NAME, "dev");
  const place = first.owner.hub.store.db.prepare("INSERT INTO lane_records (identity, cockpit_id, topic, module) VALUES (?, ?, ?, 'dev')");
  for (const lane of lanes) place.run(`session:${lane.workerId}`, lane.laneId, TOPIC);
  return { first, now, setTime: (value: number) => { time = value; } };
}

function exitBurn(lane: SampleLane, detail: string, stuckAt = EXIT_TIME) {
  return {
    laneId: lane.laneId, target: { kind: "lane", id: lane.laneId }, topicId: TOPIC, topicName: TOPIC_NAME,
    title: lane.title, detail, stuckAt,
  };
}

it("lists a clean finish without a burn and distinguishes an exit without a code", async () => {
  const { first, setTime } = await fixture([labels, covers]);
  first.snapshot(labels, "running");
  first.snapshot(covers, "running");
  await first.poll();
  setTime(EXITED);
  first.snapshot(labels, "exited", { at: EXIT_TIME, code: 0, signal: null });
  first.snapshot(covers, "exited", { at: EXIT_TIME, code: null, signal: null });
  await first.poll();

  const { overnight, burns } = await brief(first.owner);
  expect(overnight).toMatchObject([{ laneId: labels.laneId, text: `Finished ${labels.title}.`, at: EXIT_TIME }]);
  expect(burns).toMatchObject([exitBurn(covers, "Ended without an exit code")]);
});

it("keeps crash and signal burns with their original times across a restart", async () => {
  const { first, setTime } = await fixture([labels, covers]);
  first.snapshot(labels, "running");
  first.snapshot(covers, "running");
  await first.poll();
  setTime(EXITED);
  first.finish(labels, { code: 3, signal: null });
  first.finish(covers, { code: null, signal: "SIGKILL" });
  await first.poll();
  const initial = await brief(first.owner);
  expect(initial.overnight).toEqual([]);
  expect(initial.burns).toHaveLength(2);
  expect(initial.burns).toEqual(expect.arrayContaining([
    expect.objectContaining(exitBurn(labels, "Ended with exit code 3")),
    expect.objectContaining(exitBurn(covers, "Ended by SIGKILL")),
  ]));

  const reopened = await first.restart();
  // The roster can list an ended session without a follow that still holds its exit details.
  reopened.snapshot(labels, "exited");
  reopened.snapshot(covers, "exited");
  await reopened.poll();
  const after = await brief(reopened.owner);
  expect(after.overnight).toEqual([]);
  expect(after.burns).toEqual(initial.burns);

  reopened.snapshot(labels, "running");
  await reopened.poll();
  expect((await brief(reopened.owner)).burns).toMatchObject([exitBurn(covers, "Ended by SIGKILL")]);
});

it("keeps an exit after an owner stop out of both lists across a restart", async () => {
  const { first, setTime } = await fixture([labels]);
  first.snapshot(labels, "running");
  await first.poll();
  const stopped = await send(first.owner, { type: "lane.act", act: "stop", laneId: labels.laneId });
  expect(expectContract<CommandResult>("CommandResult", stopped.status, stopped.body).ok).toBe(true);

  setTime(EVENING + 5_000);
  first.finish(labels, { code: null, signal: "SIGTERM" });
  await first.poll();
  expect(await brief(first.owner)).toMatchObject({ overnight: [], burns: [] });

  const reopened = await first.restart();
  reopened.snapshot(labels, "exited");
  await reopened.poll();
  expect(await brief(reopened.owner)).toMatchObject({ overnight: [], burns: [] });

  const { access } = reopened.owner.hub;
  const session = access.authenticate(reopened.owner.cookie, false);
  if (!session) throw new Error("The reopened hub did not accept the owner session");
  const { flowId } = await access.stepUpOptions(session);
  expect(await access.stepUpVerify(session, flowId, { id: session.endpoint.credential.id } as never)).toEqual({ ok: true });
  const restarted = await send(reopened.owner, { type: "lane.act", act: "restart", laneId: labels.laneId });
  expect(expectContract<CommandResult>("CommandResult", restarted.status, restarted.body).ok).toBe(true);
  reopened.snapshot(labels, "running");
  await reopened.poll();
  const failedAgainAt = RESTARTED + 60_000;
  setTime(failedAgainAt);
  reopened.finish(labels, { code: 3, signal: null });
  await reopened.poll();
  expect(await brief(reopened.owner)).toMatchObject({
    overnight: [], burns: [exitBurn(labels, "Ended with exit code 3", new Date(failedAgainAt).toISOString())],
  });
});

it("only reports the crash the hub observed when another lane first appeared already exited", async () => {
  const { first, setTime } = await fixture([labels, covers]);
  first.snapshot(labels, "exited", { at: new Date(EVENING).toISOString(), code: 3, signal: null });
  first.snapshot(covers, "running");
  await first.poll();
  expect(await brief(first.owner)).toMatchObject({ overnight: [], burns: [] });

  setTime(EXITED);
  first.finish(covers, { code: 3, signal: null });
  await first.poll();
  expect(await brief(first.owner)).toMatchObject({
    overnight: [], burns: [exitBurn(covers, "Ended with exit code 3")],
  });
});

it("finds an early filed lane beyond the topic history's 50 newest lines", async () => {
  const { first, now, setTime } = await fixture([]);
  const filed = await fileLane(first.owner, { topicId: TOPIC, text: labels.title });
  setTime(EXITED);
  const records = new RecordStore({ store: first.owner.hub.store, now, timeZone: () => "UTC" });
  for (let i = 0; i < 51; i += 1) {
    records.append({
      at: now(), topic: TOPIC, actor: { kind: "person", id: "owner", name: "Sample owner" },
      kind: "task.moved", text: `Moved sample task ${i}.`,
    });
  }
  const page = await history(first.owner, TOPIC);
  expect(page.shown).toBe(50);
  expect(page.nextCursor).not.toBeNull();
  expect(page.events.every(event => event.text.startsWith("Moved sample task "))).toBe(true);

  const { overnight } = await brief(first.owner);
  expect(overnight).toMatchObject([{
    laneId: filed.receipt.laneId, text: `Filed ${labels.title}.`, at: new Date(EVENING).toISOString(),
  }]);
});

it("updates the burn when a restarted lane crashes again between polls", async () => {
  const { first, setTime } = await fixture([labels]);
  first.snapshot(labels, "running");
  await first.poll();
  const crashedAt = EVENING + 1_000;
  setTime(crashedAt);
  first.finish(labels, { code: 3, signal: null });
  await first.poll();
  expect((await brief(first.owner)).burns).toMatchObject([
    exitBurn(labels, "Ended with exit code 3", new Date(crashedAt).toISOString()),
  ]);
  const restarted = await send(first.owner, { type: "lane.act", act: "restart", laneId: labels.laneId });
  expect(expectContract<CommandResult>("CommandResult", restarted.status, restarted.body).ok).toBe(true);

  first.snapshot(labels, "exited", { at: new Date(crashedAt + 500).toISOString(), code: 1, signal: null }, 6);
  const observedAt = crashedAt + 1_000;
  setTime(observedAt);
  await first.poll();

  expect(await brief(first.owner)).toMatchObject({
    overnight: [], burns: [exitBurn(labels, "Ended with exit code 1", new Date(observedAt).toISOString())],
  });
});

it("reports a later crash when the polls missed the stop and start of a restart", async () => {
  const { first, setTime } = await fixture([labels]);
  first.snapshot(labels, "running");
  await first.poll();
  const restarted = await send(first.owner, { type: "lane.act", act: "restart", laneId: labels.laneId });
  expect(expectContract<CommandResult>("CommandResult", restarted.status, restarted.body).ok).toBe(true);

  setTime(EVENING + 5_000);
  first.finish(labels, { code: null, signal: "SIGTERM" });
  first.snapshot(labels, "starting", undefined, 4);
  first.snapshot(labels, "running", undefined, 5);
  await first.poll();

  const crashedAt = EVENING + 3 * 60 * 60_000;
  setTime(crashedAt);
  first.snapshot(labels, "exited", { at: new Date(crashedAt).toISOString(), code: 1, signal: null }, 7);
  await first.poll();

  expect(await brief(first.owner)).toMatchObject({
    overnight: [], burns: [exitBurn(labels, "Ended with exit code 1", new Date(crashedAt).toISOString())],
  });
});

it("keeps a member's deliberate stop out of both readers' briefs", async () => {
  const { first, setTime } = await fixture([labels]);
  const { hub } = first.owner;
  const cookie = await addPerson(hub, {
    id: "p-202020202020", name: "Rin Sample", email: "rin@example.test", state: "active", grants: { [TOPIC]: "all" },
  });
  const member = { hub, cookie };
  first.snapshot(labels, "running");
  await first.poll();
  const stopped = await send(member, { type: "lane.act", act: "stop", laneId: labels.laneId });
  expect(expectContract<CommandResult>("CommandResult", stopped.status, stopped.body).ok).toBe(true);

  setTime(EVENING + 5_000);
  first.finish(labels, { code: null, signal: "SIGTERM" });
  await first.poll();

  expect(await brief(first.owner)).toMatchObject({ overnight: [], burns: [] });
  expect(await brief(member)).toMatchObject({ overnight: [], burns: [] });
});

it("uses a generic burn detail for a signal outside the allowed format", async () => {
  const { first, setTime } = await fixture([labels]);
  first.snapshot(labels, "running");
  await first.poll();
  setTime(EXITED);
  first.finish(labels, { code: null, signal: "SIGTERM\nSample line" });
  await first.poll();

  expect(await brief(first.owner)).toMatchObject({
    overnight: [], burns: [exitBurn(labels, "Ended by a signal")],
  });
});

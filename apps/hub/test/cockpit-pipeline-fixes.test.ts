// The S3 review's findings, each as a test (comment events, the pipeline's own hold, the key's length bound, a create in
// doubt past its day). The pipeline is built over a store and a scripted fake of the session lanes (helpers/pipeline-boot.ts);
// the comment events go through the in-process hub. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, FeedEvent } from "@morndo/cockpit-api";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectContract, openFeed, readCockpit, signedCookie, waitUntil, type OpenFeed } from "./helpers/cockpit.ts";
import { COMMAND_BODIES } from "./helpers/commands.ts";
import { FILE, KEY, lanesWith, made, MAYBE, OWNER, pipelineRig, SID } from "./helpers/pipeline-boot.ts";

const rig = pipelineRig();
const rows = (store: { db: { prepare(sql: string): { all(): unknown[] } } }) => store.db.prepare("SELECT person, key, state FROM cockpit_commands").all();

describe("a comment command answers the frames it published", () => {
  let hub: InProcessHub | null = null;
  let feed: OpenFeed | null = null;
  afterEach(async () => { feed?.ws.close(); feed = null; await hub?.close(); hub = null; });

  it("comment.create's events are the comment.changed frame the feed carried, with its seq", async () => {
    hub = await startInProcessHub({ observation: new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 1000), officeName: "North Annex" });
    const cookie = await signedCookie(hub);
    feed = await openFeed(hub, "/api/cockpit/feed?after=0", cookie);
    const got = await readCockpit(hub, "/api/cockpit/actions", cookie, {
      method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": "pipeline-comment-1" },
      body: JSON.stringify(COMMAND_BODIES["comment.create"]),
    });
    const result = expectContract<CommandResult>("CommandResult", got.status, got.body);
    const seen = feed;
    await waitUntil(() => seen.messages.some(raw => (JSON.parse(raw) as FeedEvent).type === "comment.changed"), 4000);
    const carried = seen.messages.map(raw => JSON.parse(raw) as FeedEvent).filter(frame => frame.type === "comment.changed");
    expect(carried).toHaveLength(1);
    expect(result.events).toEqual(carried);
  });
});

describe("the pipeline holds on its own, whatever the HTTP check saw", () => {
  it("a lane command that reaches the pipeline while the hold is on answers 503 and runs nothing", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    let held = false;
    const hub = rig.boot(fleet.lanes, { options: { held: () => held } });
    held = true;                                                    // the hold began after the HTTP check let this command in
    const answer = await hub.commands.run(OWNER, FILE, KEY);
    expect(answer).toMatchObject({ status: 503, body: { code: "unavailable", status: 503 }, headers: { "Retry-After": "1" } });
    expect(fleet.calls, "no fleet call").toHaveLength(0);
    expect(rows(hub.store), "no stored row").toEqual([]);
    held = false;
    expect((await hub.commands.run(OWNER, FILE, KEY)).status, "the same key after the hold runs once").toBe(200);
    expect(fleet.calls.filter(call => call.op === "session.create")).toHaveLength(1);
  });

  it("a comment command that reaches the pipeline while the hold is on answers 503 and reaches no comment", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    let reached = 0;
    const comments = { command: () => { reached += 1; return { ok: false, status: 400, code: "badRequest", detail: "unused" }; } };
    const hub = rig.boot(fleet.lanes, { options: { comments: comments as never, commentsReady: () => false } });
    const answer = await hub.commands.run(OWNER, COMMAND_BODIES["comment.create"], KEY);
    expect(answer).toMatchObject({ status: 503, body: { code: "unavailable" }, headers: { "Retry-After": "1" } });
    expect(reached, "the comment service was not asked").toBe(0);
  });
});

describe("an Idempotency-Key has a bound", () => {
  const bound = 200;                                                 // the contract's maxLength for the header

  it("a key longer than the contract allows is 400 naming the bound, and nothing is stored or run", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const hub = rig.boot(fleet.lanes);
    const long = "k".repeat(bound + 1);
    const answer = await hub.commands.run(OWNER, FILE, long);
    expect(answer).toMatchObject({ status: 400, body: { code: "badRequest" } });
    expect(JSON.stringify(answer.body)).toContain(String(bound));
    expect(fleet.calls).toHaveLength(0);
    expect(rows(hub.store)).toEqual([]);
    const huge = await hub.commands.run(OWNER, FILE, "k".repeat(16 * 1024));
    expect(huge.status).toBe(400);
    expect(rows(hub.store)).toEqual([]);
    expect((await hub.commands.run(OWNER, FILE, "k".repeat(bound))).status, "a key of exactly the bound is taken").toBe(200);
  });
});

describe("a create in doubt outlives the day until it is settled", () => {
  it("a lane.file retried after 24 hours and a sweep asks the same node by the same fleet key, and sends no create", async () => {
    let hosts = ["alpha", "beta"];
    const done = { ok: true, result: { state: "done", outcome: { sessionId: SID, laneId: `alpha.session.${SID}` } } } as const;
    const fleet = lanesWith({ hosts: () => hosts, answer: (call, n) => (call.op === "op.status" ? done : n === 1 ? MAYBE : made("alpha")) });
    const first = rig.boot(fleet.lanes);
    expect((await first.commands.run(OWNER, FILE, KEY)).status).toBe(409);
    expect(rows(first.store)).toEqual([{ person: "owner", key: KEY, state: "placed" }]);
    first.stop();
    rig.clock += 25 * 3_600_000;
    hosts = ["beta", "alpha"];                                       // beta is lane.file's pick now
    const second = rig.boot(fleet.lanes);
    expect(second.commands.sweep(), "the sweep keeps a create still in doubt").toBe(0);
    expect(rows(second.store)).toEqual([{ person: "owner", key: KEY, state: "placed" }]);
    const retry = await second.commands.run(OWNER, FILE, KEY);
    expect(retry.status).toBe(200);
    expect(expectContract<CommandResult>("CommandResult", retry.status, retry.body).laneId).toBe(cockpitLaneId(`alpha.session.${SID}`));
    expect(fleet.calls.map(call => call.node), "that node, and no other").toEqual(["alpha", "alpha"]);
    expect(fleet.calls.map(call => call.op)).toEqual(["session.create", "op.status"]);
    expect(fleet.calls[1]?.args).toEqual({ key: `cockpit:${KEY}` });
    expect(rows(second.store), "settled: the row is an answer now, with a day of its own").toEqual([{ person: "owner", key: KEY, state: "done" }]);
  });

  it("an answer past its day still goes with the sweep", async () => {
    const fleet = lanesWith({ answer: () => made("alpha") });
    const hub = rig.boot(fleet.lanes);
    expect((await hub.commands.run(OWNER, FILE, KEY)).status).toBe(200);
    rig.clock += 25 * 3_600_000;
    expect(hub.commands.sweep()).toBe(1);
    expect(rows(hub.store)).toEqual([]);
  });
});

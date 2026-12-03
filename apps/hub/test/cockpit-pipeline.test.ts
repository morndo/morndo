// The command pipeline (S3, H1 to H5): one place validates a body against the contract, takes the step-up, runs the effect
// and answers the receipt and the frames it published. The hub has a session host behind a fake fleet. Synthetic data only.
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, FeedEvent } from "@morndo/cockpit-api";
import { STEP_UP_CHOICES } from "@morndo/domain";
import { ObservationService } from "../src/application/observation-service.ts";
import { SignInService, type SignInFleet } from "../src/application/signin-service.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { expectApiError, expectContract, openFeed, readCockpit, rowsIn, signedCookie, waitUntil, type OpenFeed } from "./helpers/cockpit.ts";
import { CARRIED_OUT, COMMAND_BODIES, VIEW_STATE } from "./helpers/commands.ts";
import { fakeSessionFleet, type SessionFleet } from "./helpers/session-fleet.ts";

let hub: InProcessHub | null = null;
let fleet: SessionFleet | null = null;
let feed: OpenFeed | null = null;
afterEach(async () => {
  feed?.ws.close();
  feed = null;
  await hub?.close();
  hub = null;
  fleet?.restore();
  fleet = null;
});

async function start(o: { now?: () => number; signin?: SignInService } = {}) {
  fleet = fakeSessionFleet();
  const observation = new ObservationService({ listWorkers: async () => [], captureMany: async () => new Map() }, 1000);
  hub = await startInProcessHub({
    observation, fleetSocket: "/sample/fleet.sock", officeName: "North Annex", signin: o.signin ?? null,
    ...(o.now ? { now: o.now } : {}),
  });
  const cookie = await signedCookie(hub);
  return { hub, fleet, cookie };
}

const post = (h: InProcessHub, cookie: string, body: unknown, key: string | null) =>
  readCockpit(h, "/api/cockpit/actions", cookie, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...(key === null ? {} : { "idempotency-key": key }) },
    body: JSON.stringify(body),
  });

const frames = (f: OpenFeed): FeedEvent[] => f.messages.map(raw => JSON.parse(raw) as FeedEvent);

// What a command changed that this hub can show: the fleet's calls, the stored answers, the settings and the audit rows.
function footprint(s: { hub: InProcessHub; fleet: SessionFleet }) {
  const db = s.hub.store.db;
  return {
    calls: s.fleet.calls.length,
    stored: rowsIn(s.hub, "cockpit_commands"),
    settings: db.prepare("SELECT key, value FROM settings ORDER BY key").all(),
    audit: (db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number }).n,
  };
}

describe("the command pipeline answers what it did", () => {
  it("lane.file returns the sign-in target when the selected node is signed out of Claude", async () => {
    const node = "sample-node";
    const looks: { target: string; op: string; args: unknown }[] = [];
    const signin = new SignInService({
      fleet: {
        nodes: async () => [node],
        op: (async (target, op, args) => {
          looks.push({ target, op, args });
          return { ok: true, result: { accounts: [{ name: "main", signedIn: "missing", email: null, plan: null, retired: false }] } };
        }) as SignInFleet["op"],
      },
      now: Date.now,
      audit: () => {},
    });
    const s = await start({ signin });
    const got = await post(s.hub, s.cookie, { type: "lane.file", engine: "claude", text: "Check the queue." }, "pipe-signin-1");

    expect(got.status).toBe(409);
    expectApiError(409, got.body);
    expect(got.body).toMatchObject({
      code: "signInNeeded",
      detail: "Claude isn't signed in on sample-node.",
      signIn: { node, runtime: "claude", account: "main" },
    });
    expect(looks).toEqual([{ target: node, op: "signin.accounts", args: { runtime: "claude" } }]);
    expect(s.fleet.creates()).toEqual([]);
  });

  it("lane.file answers a receipt and the lane.filed frame it published", async () => {
    const s = await start();
    feed = await openFeed(s.hub, "/api/cockpit/feed?after=0", s.cookie);
    const got = await post(s.hub, s.cookie, { type: "lane.file", text: "Check the north annex logs." }, "pipe-file-1");
    const result = expectContract<CommandResult>("CommandResult", got.status, got.body);
    expect(result.ok).toBe(true);
    expect(result.laneId).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    expect(result.receipt).toMatchObject({
      actionId: null, text: "Check the north annex logs.", filedUnder: { kind: "manager", id: null },
      lead: { id: "claude", kind: "agent", name: "Claude" }, chain: false, laneId: result.laneId, groupLaneIds: [],
    });
    expect(result.message).toBeNull();
    const filed = result.events.find(event => event.type === "lane.filed");
    expect(filed).toMatchObject({ type: "lane.filed", laneId: result.laneId, topicId: null, chain: false, scheduleId: null, groupId: null });
    expect(result.events.map(event => event.seq)).toEqual([...result.events.map(event => event.seq)].sort((a, b) => a - b));
    await waitUntil(() => frames(feed!).some(frame => frame.type === "lane.filed"), 2_000);
    expect(frames(feed).find(frame => frame.type === "lane.filed"), "the open feed got the frame the answer names, with its seq").toEqual(filed);
    expect(feed.invalid).toEqual([]);
  });

  it("lane.act stop and lane.undoFile answer their frames", async () => {
    const s = await start();
    feed = await openFeed(s.hub, "/api/cockpit/feed?after=0", s.cookie);
    const opened = await post(s.hub, s.cookie, { type: "lane.file", text: "Check the queue." }, "pipe-act-1");
    const filed = expectContract<CommandResult>("CommandResult", opened.status, opened.body);
    const laneId = filed.laneId!;
    const stopped = await post(s.hub, s.cookie, { type: "lane.act", laneId, act: "stop" }, "pipe-act-2");
    const stop = expectContract<CommandResult>("CommandResult", stopped.status, stopped.body);
    expect(stop).toMatchObject({ ok: true, laneId, receipt: null, message: null });
    expect(stop.events).toEqual([expect.objectContaining({ type: "lane.changed", laneId })]);
    const undone = await post(s.hub, s.cookie, { type: "lane.undoFile", laneId }, "pipe-act-3");
    const undo = expectContract<CommandResult>("CommandResult", undone.status, undone.body);
    expect(undo).toMatchObject({ ok: true, laneId });
    expect(undo.events).toEqual([expect.objectContaining({ type: "lane.removed", laneId })]);
    await waitUntil(() => frames(feed!).some(frame => frame.type === "lane.removed"), 2_000);
    const own = frames(feed).filter(frame => "laneId" in frame && frame.laneId === laneId && (frame.type === "lane.changed" || frame.type === "lane.removed"));
    expect(own.at(-1)).toEqual(undo.events[0]);
    expect(own.find(frame => frame.type === "lane.changed" && frame.seq === stop.events[0]!.seq), "the stop's frame reached the feed").toEqual(stop.events[0]);
    expect(feed.invalid).toEqual([]);
  });

  it("validates every body against the contract before anything runs", async () => {
    const s = await start();
    const before = footprint(s);
    const extra = await post(s.hub, s.cookie, { type: "lane.file", text: "Check the queue.", bogus: 1 }, "pipe-bad-1");
    expect(extra.status).toBe(400);
    expectApiError(400, extra.body);
    expect(extra.body).toMatchObject({ code: "badRequest", errors: [expect.objectContaining({ path: "/bogus" })] });
    const wrong = await post(s.hub, s.cookie, { type: "lane.act", laneId: 5, act: "stop" }, "pipe-bad-2");
    expectApiError(400, wrong.body);
    expect(wrong.body).toMatchObject({ errors: [expect.objectContaining({ path: "/laneId" })] });
    const missing = await post(s.hub, s.cookie, { type: "lane.file" }, "pipe-bad-3");
    expectApiError(400, missing.body);
    expect((missing.body as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
    const unknown = await post(s.hub, s.cookie, { type: "nope" }, "pipe-bad-4");
    expectApiError(400, unknown.body);
    expect(footprint(s)).toEqual(before);
  });

  it("a command the hub does not carry out yet is 400 naming its type, and nothing changes", async () => {
    const s = await start();
    const before = footprint(s);
    const later = Object.entries(COMMAND_BODIES).filter(([type]) => !CARRIED_OUT.has(type));
    expect(later.length).toBeGreaterThan(19);
    for (const [type, body] of later) {
      const got = await post(s.hub, s.cookie, body, `pipe-later-${type}`);
      expect(got.status, type).toBe(400);
      expectApiError(400, got.body);
      expect(got.body, type).toMatchObject({ code: "badRequest", detail: `The hub does not carry out ${type} yet.` });
    }
    expect(footprint(s)).toEqual(before);
  });

  it("a reader's own commands pass a lapsed step-up", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const s = await start({ now: () => now });
    now += STEP_UP_CHOICES["1h"];
    for (const type of VIEW_STATE) {
      const got = await post(s.hub, s.cookie, COMMAND_BODIES[type], `pipe-view-${type}`);
      if (CARRIED_OUT.has(type)) {
        // Carried out (S7): past the window it is the command's own answer (these sample bodies name no pin and no page, so a 404), never the passkey's 403.
        expect({ type, status: got.status }, "past the window a reader's own command is not asked for a passkey").not.toEqual({ type, status: 403 });
        expect(got.body).not.toMatchObject({ code: "step_up_required" });
        expect(got.body).not.toMatchObject({ detail: `The hub does not carry out ${type} yet.` });
        continue;
      }
      expect({ type, status: got.status }, "past the window a reader's own command reaches the not-yet answer").toEqual({ type, status: 400 });
      expect(got.body).toMatchObject({ code: "badRequest", detail: `The hub does not carry out ${type} yet.` });
    }
    const filed = await post(s.hub, s.cookie, { type: "lane.file", text: "Check the queue." }, "pipe-view-lane");
    expect(filed.status).toBe(403);
    expectApiError(403, filed.body);
    expect(filed.body).toMatchObject({ code: "step_up_required" });
    expect(s.fleet.calls).toEqual([]);
  });
});

describe("validating a command body is cheap (A8)", () => {
  it("1,000 validations take under 200 ms", async () => {
    const { validateCommand } = await import("../src/application/cockpit-commands.ts");
    const bodies = [
      { type: "lane.file", text: "Check the north annex logs.", engine: "claude" },
      { type: "lane.act", laneId: "lane-1", act: "stop" },
      { type: "comment.create", page: { kind: "brief" }, target: { kind: "section", sectionId: "outcomes", label: "Outcomes" }, text: "Check the sample." },
      { type: "lane.file", text: "Check the queue.", bogus: 1 },
    ];
    for (const body of bodies) validateCommand(body);                      // compiled once, as the hub's first command does
    const start = performance.now();
    for (let i = 0; i < 1_000; i++) validateCommand(bodies[i % bodies.length]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

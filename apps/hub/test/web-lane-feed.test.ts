import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { SessionInfo } from "@morndo/node-ops";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { ObservationService } from "../src/application/observation-service.ts";
import { waitUntil } from "./helpers/cockpit.ts";
import { startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";
import { frameText } from "./http-crash-fixture.ts";

const node = "quarry";
const sessionId = "b9e33d39-a409-4cef-bfb5-779812f12d4f";
const laneId = `${node}.session.${sessionId}`;
const pane = { id: "%2", name: "riveter", location: "workshop", node, offline: false };
const lane = {
  id: laneId, name: "field-notes", location: "workshop", node, offline: false, conflict: false,
  session: { sessionId, host: node, engine: "claude" as const, state: "idle" as const, pending: 0, asks: [] },
};

type Frame = { t: string; n?: number; epoch?: string; seq?: number; worker?: string };

let hub: InProcessHub;
let observation: ObservationService;
let listed: boolean;
let panes: { id: string; name: string; location: string; node: string; offline: boolean }[];
let known: boolean;
let now: number;
let sockets: WebSocket[];
const HARBOUR = "%91";
const HARBOUR_SESSION = "s-harbour";
const HARBOUR_NOTE = new TextEncoder().encode(`${JSON.stringify({
  type: "user", uuid: "u-harbour", timestamp: "2026-11-30T06:00:00.000Z",
  message: { role: "user", content: "The harbour note is waiting." },
})}\n`);

beforeEach(async () => {
  sockets = [];
  listed = false;
  known = false;
  now = Date.UTC(2026, 10, 30, 6);
  panes = [pane];
  const sessions = { byPane: async () => {
    const out = new Map<string, SessionInfo>();
    if (known) out.set(HARBOUR, { sessionId: HARBOUR_SESSION, name: null, pane: HARBOUR, cwd: "/work/demo", version: null, pid: 1, status: "idle" });
    return out;
  } };
  const transcripts = {
    size: async (sessionId: string) => (sessionId === HARBOUR_SESSION ? HARBOUR_NOTE.length : null),
    read: async (sessionId: string, offset: number, max: number) => (sessionId === HARBOUR_SESSION
      ? { bytes: HARBOUR_NOTE.subarray(offset, offset + max), eof: offset + max >= HARBOUR_NOTE.length }
      : null),
    locate: async () => null,
  };
  observation = new ObservationService({
    listWorkers: async () => panes,
    captureMany: async ids => new Map(ids.filter(id => panes.some(row => row.id === id)).map(id => [id, "$ ready"])),
  }, 1000, () => now, { sessions, transcripts });
  observation.attachSessionLanes({ rows: async () => listed ? [lane] : [] });
  await observation.poll();
  hub = await startInProcessHub({ observation });
});

afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  await hub.close();
});

async function feed(cursor?: { epoch?: string; cursor?: number }) {
  const ws = await hub.socket("/api/feed", await hub.cookie());
  sockets.push(ws);
  const frames: Frame[] = [];
  const closed: number[] = [];
  ws.on("message", raw => frames.push(JSON.parse(frameText(raw)) as Frame));
  ws.on("close", code => closed.push(code));
  const send = (frame: unknown) => ws.send(JSON.stringify(frame));
  send({ t: "hello", ...cursor });
  await waitUntil(() => frames.some(frame => frame.t === "manager"), 2000);
  return { ws, frames, closed, send };
}

describe("a web feed watching a lane", () => {
  // A session lane still cannot be watched here. Any other pane id gets its history at once, empty until a
  // transcript follow is rebuilt.
  it("refuses a watch for a session lane without closing the feed", async () => {
    const worker = laneId;
    listed = true;
    await observation.poll();
    const { ws, frames, closed, send } = await feed();
    const before = frames.length;
    send({ t: "watch", worker });
    send({ t: "ping", n: 1 });
    await waitUntil(() => closed.length > 0 || frames.some(frame => frame.t === "pong" && frame.n === 1), 2000);
    expect(closed, "a refused watch must leave the feed connected").toEqual([]);
    const watchFrames = new Set(["watch.unavailable", "screen", "history"]);
    expect(frames.slice(before).filter(frame => watchFrames.has(frame.t))).toEqual([{ t: "watch.unavailable", worker }]);

    send({ t: "watch", worker: pane.id });
    await waitUntil(() => frames.some(frame => frame.t === "history"), 2000);
    expect(frames).toContainEqual({ t: "history", worker: pane.id, messages: [], session: null });
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("sends an empty history at once for a pane that is never listed and never followed", async () => {
    const { frames, send } = await feed();
    const before = frames.length;
    send({ t: "watch", worker: HARBOUR });
    send({ t: "ping", n: 9 });
    await waitUntil(() => frames.some(frame => frame.t === "pong" && frame.n === 9), 2000);
    const arrived = frames.slice(before).filter(frame => frame.t === "history" || frame.t === "watch.unavailable");
    expect(arrived).toEqual([{ t: "history", worker: HARBOUR, messages: [], session: null }]);
  });

  it("watches a pane the roster has not listed yet, and sends its history once the roster lists it", async () => {
    const { frames, send } = await feed();
    const before = frames.length;
    send({ t: "watch", worker: HARBOUR });
    send({ t: "ping", n: 7 });
    await waitUntil(() => frames.some(frame => frame.t === "pong" && frame.n === 7), 2000);
    expect(frames.slice(before).filter(frame => frame.t === "watch.unavailable")).toEqual([]);
    panes = [...panes, { id: HARBOUR, name: "harbour", location: "workshop", node, offline: false }];
    known = true;
    now += 11_000;
    await observation.poll();
    await waitUntil(() => frames.some(frame => frame.t === "history" && frame.worker === HARBOUR && JSON.stringify(frame).includes("The harbour note is waiting.")), 2000);
    const histories = frames.filter(frame => frame.t === "history" && frame.worker === HARBOUR);
    expect(JSON.stringify(histories.at(-1))).toContain("The harbour note is waiting.");
  });

  it("publishes the cockpit lane id on appearances, resumed events and snapshots", async () => {
    const first = await feed();
    const baseline = first.frames.find(frame => frame.t === "snapshot");
    expect(baseline?.epoch).toBeTypeOf("string");
    expect(baseline?.seq).toBeTypeOf("number");
    if (baseline?.epoch === undefined || baseline.seq === undefined) return;
    listed = true;
    await observation.poll();
    await waitUntil(() => first.frames.some(frame => frame.t === "events"), 2000);

    const identity = { id: laneId, cockpitLaneId: cockpitLaneId(laneId) };
    const appeared = expect.objectContaining({
      body: expect.objectContaining({ type: "WorkerAppeared", worker: expect.objectContaining(identity) }),
    });
    expect(first.frames).toContainEqual(expect.objectContaining({ t: "events", events: expect.arrayContaining([appeared]) }));

    const resumed = await feed({ epoch: baseline.epoch, cursor: baseline.seq });
    expect(resumed.frames).toContainEqual(expect.objectContaining({ t: "events", caughtUp: true, events: expect.arrayContaining([appeared]) }));

    const fresh = await feed();
    expect(fresh.frames).toContainEqual(expect.objectContaining({
      t: "snapshot", workers: expect.arrayContaining([expect.objectContaining(identity), expect.objectContaining({ id: pane.id })]),
    }));
  });
});

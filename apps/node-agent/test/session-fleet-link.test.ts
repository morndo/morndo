// The node's fleet subscriptions belong to the fleet connection that asked for them (review round 01, item 6; D6): its
// end ends them, and a new welcome starts with none, so a fleet the node meets after a reconnect (a control-plane
// rollback to one without session frames, say) is sent no frame for a subscription it never made. Every name here is
// made up.
import { afterEach, describe, expect, it } from "vitest";
import { SessionLanes } from "../../fleet/src/application/session-lanes.ts";
import { wait } from "./helpers.ts";
import { restoreSessionEnv, startSessionAgent, type SessionWorld } from "./session-harness.ts";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  restoreSessionEnv();
});

async function world(): Promise<SessionWorld> {
  const w = await startSessionAgent();
  stops.push(() => w.stop());
  return w;
}

const SESSION_FRAMES = new Set(["ev.session", "ev.session.snapshot", "ev.session.end"]);

describe("the fleet's session subscriptions on the node", () => {
  it("sends a live event that beat the snapshot's answer after the snapshot, and the fleet goes on from it", async () => {
    const w = await world();
    const daemon = w.daemon;
    if (!daemon) throw new Error("no daemon");
    const { sessionId } = await daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    const got: Record<string, unknown>[] = [];
    const hub = {
      readyState: 1, OPEN: 1, bufferedAmount: 0,
      send: (s: string) => got.push(JSON.parse(s) as Record<string, unknown>), on: () => {},
    };
    const lanes = new SessionLanes((_node, message) => { w.fleet.send(message); return true; });
    stops.push(async () => lanes.stop());
    daemon.delayNext("session.subscribe", 300);
    // Push once the daemon subscription is installed and its snapshot is waiting for its reply timer.
    daemon.beforeNext("session.subscribe", () => {
      setImmediate(() => daemon.push(sessionId, { type: "state", state: "running" }));
    });
    const from = w.fleet.received.length;
    const connections = w.fleet.connections();
    lanes.client(hub as never, { t: "sub", node: "pc", sessionId });
    const event = await w.fleet.waitFor(m => m.t === "ev.session", 2000, from);
    const snapshot = await w.fleet.waitFor(m => m.t === "ev.session.snapshot", 2000, from);
    expect(w.fleet.received.findIndex(r => r.msg === snapshot)).toBeLessThan(w.fleet.received.findIndex(r => r.msg === event));
    for (const frame of [snapshot, event]) {
      expect(lanes.fromNode("pc", frame as { t: string }), String(frame.t)).toBe("ok");
    }
    expect(got.filter(m => m.t === "snapshot")).toHaveLength(1);
    const later = w.fleet.received.length;
    daemon.push(sessionId, { type: "state", state: "idle" });
    lanes.fromNode("pc", await w.fleet.waitFor(m => m.t === "ev.session", 2000, later) as { t: string });
    expect(got.filter(m => m.t === "ev").map(m => m.seq)).toEqual([1, 2]);
    expect(w.fleet.live()).toBe(true);
    expect(w.fleet.connections()).toBe(connections);
  });

  it("end with the connection that asked for them, and a new welcome starts with none", async () => {
    const w = await world();
    if (!w.daemon) throw new Error("no daemon");
    const made = await w.daemon.direct("session.create", { title: "notes", cwd: w.work, engine: "claude" }) as { sessionId: string };
    w.fleet.send({ t: "session.sub", subId: "sub-old", sessionId: made.sessionId, credit: 8 });
    await w.fleet.waitFor(m => m.t === "ev.session.snapshot" && m.subId === "sub-old", 3000);
    const conns = w.fleet.connections();
    w.fleet.closeAgent(1012, "the fleet restarts");
    await w.fleet.whenReady(() => w.fleet.connections() > conns && w.fleet.live());
    const from = w.fleet.received.length;
    await w.fleet.waitFor(m => m.t === "ev.health" || m.t === "ev.inventory", 3000, from);
    w.daemon.push(made.sessionId, { type: "state", state: "running" });
    await wait(400);
    const stale = w.fleet.received.slice(from).map(r => r.msg).filter(m => SESSION_FRAMES.has(String(m.t)));
    expect(stale, "nothing for a subscription the new connection never made").toEqual([]);
    // the new connection subscribes on its own, and is served
    w.fleet.send({ t: "session.sub", subId: "sub-new", sessionId: made.sessionId, credit: 8 });
    await w.fleet.waitFor(m => m.t === "ev.session.snapshot" && m.subId === "sub-new", 3000, from);
    w.daemon.push(made.sessionId, { type: "state", state: "idle" });
    await w.fleet.waitFor(m => m.t === "ev.session" && m.subId === "sub-new", 3000, from);
    const after = w.fleet.received.slice(from).map(r => r.msg).filter(m => SESSION_FRAMES.has(String(m.t)) && m.subId !== "sub-new");
    expect(after, "every frame since is the new subscription's").toEqual([]);
  });
});

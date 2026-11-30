// The node's fleet subscriptions belong to the fleet connection that asked for them (review round 01, item 6; D6): its
// end ends them, and a new welcome starts with none, so a fleet the node meets after a reconnect (a control-plane
// rollback to one without session frames, say) is sent no frame for a subscription it never made. Every name here is
// made up.
import { afterEach, describe, expect, it } from "vitest";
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

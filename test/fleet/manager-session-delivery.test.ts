// A delivery to the Manager, and so a lane-event batch (those call the same post), goes by session.send
// once the name is a session. While the name is not a single claimant after that, nothing is pasted.
// A row already delivered that way is not pasted again when the name is a window. A new row is.
import { describe, expect, it, vi } from "vitest";
import { client } from "../../apps/fleet/test/helpers/socket-client.ts";
import { startTestFleet } from "../../apps/fleet/test/helpers/fleet.ts";

const SID = "44444444-4444-4444-8444-444444444444";
const LANE = `pc.session.${SID}`;
const SESSION = {
  sessionId: SID, laneId: LANE, title: "manager", engine: "claude", cwd: "/work/manager",
  state: "idle", pendingActions: 0, createdAt: "2026-11-28T12:00:00.000Z",
};
const PANE = { workerId: "pc.3fa2c1d0.1", window: "manager", cwd: "/work/manager", status: "idle" as const, pid: 4 };

describe("a delivery to a Manager session", () => {
  it("uses session.send, holds the name while it is not one claimant, and does not paste a delivered row", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc");
    const http = client(fleet.config.socketPath);
    const reply = agent.answer.bind(agent);
    agent.answer = req => {
      if (req.op !== "lane.deliver") return reply(req);
      const args = req.args as { id: string; target: { lane: string } };
      return { ok: true, result: { delivery: { id: args.id, node: "pc", target: args.target, state: "queued", queuedAt: 1, notAfter: 2 } } };
    };
    agent.inventory([PANE]);
    await vi.waitFor(() => expect(fleet.lanes.list().some(l => l.name === "manager")).toBe(true));
    agent.send({ v: 1, t: "ev.inventory", invVersion: ++agent.invVersion, panes: [], sessions: [SESSION] });
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager")).toMatchObject({ kind: "ok", workerId: LANE }));

    const posted = await http.post("/v1/deliveries", { id: "hub:m4-send", lane: "manager", text: "the morning note" });
    expect(agent.reqs.map(r => r.op)).toContain("session.send");
    expect(agent.reqs.some(r => r.op === "lane.deliver")).toBe(false);
    expect(posted?.body).toMatchObject({ ok: true, delivery: { id: "hub:m4-send", state: "delivered" } });
    const send = agent.reqs.find(r => r.op === "session.send");
    expect(send?.args).toMatchObject({ as: { personId: "owner" }, sessionId: SID, text: "the morning note" });

    agent.send({ v: 1, t: "ev.inventory", invVersion: ++agent.invVersion, panes: [], sessions: [] });
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager").kind).toBe("none"));
    const beforeHold = agent.reqs.length;
    const held = await http.post("/v1/deliveries", { id: "hub:m4-held", lane: "manager", text: "while it switches" });
    expect(agent.reqs.slice(beforeHold).some(r => r.op === "lane.deliver")).toBe(false);
    expect(held?.body).toMatchObject({ ok: false, error: { code: "uncertain", executed: "maybe" } });

    agent.inventory([PANE]);
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager")).toMatchObject({ kind: "ok", workerId: PANE.workerId }));
    const beforePaste = agent.reqs.length;
    const again = await http.post("/v1/deliveries", { id: "hub:m4-send", lane: "manager", text: "the morning note" });
    expect(agent.reqs.slice(beforePaste).some(r => r.op === "lane.deliver")).toBe(false);
    expect(again?.body).toMatchObject({ ok: true, delivery: { id: "hub:m4-send", state: "delivered" } });
    const fresh = await http.post("/v1/deliveries", { id: "hub:m4-fresh", lane: "manager", text: "for the window" });
    expect(fresh?.body).toMatchObject({ ok: true });
    expect(agent.reqs.slice(beforePaste).some(r => r.op === "lane.deliver")).toBe(true);
  });
});

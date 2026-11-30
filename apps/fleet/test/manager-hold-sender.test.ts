// The manager hold survives a fleet restart, expires, and covers the pane's id. A worker cannot deliver
// into a session lane. A lane-event batch is credited to the system. Delivered ids and names age out.
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { LIMITS } from "@morndo/protocol";
import { client } from "./helpers/socket-client.ts";
import { startTestFleet } from "./helpers/fleet.ts";
import { nodeQueue } from "./helpers/node-queue.ts";
import { tempDir } from "./helpers/temp.ts";

const SID = "44444444-4444-4444-8444-444444444444";
const LANE = `pc.session.${SID}`;
const PANE = { workerId: "pc.3fa2c1d0.1", window: "manager", cwd: "/work/manager", status: "idle" as const, pid: 4 };
const SESSION = {
  sessionId: SID, laneId: LANE, title: "harbor", engine: "claude", cwd: "/work/harbor",
  state: "idle", pendingActions: 0, createdAt: "2026-11-28T12:00:00.000Z",
};
describe("the manager hold", () => {
  it("survives a restart, covers the pane id, and ends when its limit has passed", async () => {
    const dir = tempDir();
    const before = await startTestFleet({ dir });
    const agent = await before.online("pc");
    nodeQueue(agent);
    agent.inventory([PANE]);
    await vi.waitFor(() => expect(before.lanes.resolve("manager")).toMatchObject({ kind: "ok", workerId: PANE.workerId }));
    const http = client(before.config.socketPath);
    expect((await http.post("/v1/manager-hold/manager", { held: true }))?.body).toEqual({ held: true });
    const byId = await http.post("/v1/deliveries", { id: "hub:by-pane", workerId: PANE.workerId, text: "while it switches" });
    expect(byId?.body).toMatchObject({ ok: false, error: { code: "uncertain", executed: "maybe" } });
    expect(agent.reqs.some(r => r.op === "lane.deliver")).toBe(false);
    await before.close();

    const after = await startTestFleet({ dir });
    await vi.waitFor(async () => {
      expect((await client(after.config.socketPath).get("/v1/manager-hold/manager"))?.body).toEqual({ held: true });
    });
    await after.close();

    const db = new Database(join(dir, "fleet.db"));
    db.prepare("UPDATE manager_holds SET until_ms = ?").run(1);
    db.close();
    const expired = await startTestFleet({ dir });
    await vi.waitFor(async () => {
      expect((await client(expired.config.socketPath).get("/v1/manager-hold/manager"))?.body).toEqual({ held: false });
    });
  });
});

describe("who a session delivery is from", () => {
  it("refuses a worker delivery into a session lane and credits a lane-event batch to the system", async () => {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, protectedLanes: ["manager"], startNodes: ["pc"] } } });
    const agent = await fleet.online("pc");
    agent.send({ v: 1, t: "ev.inventory", invVersion: 2, panes: [], sessions: [SESSION] });
    await vi.waitFor(() => expect(fleet.lanes.resolve("harbor")).toMatchObject({ kind: "ok", workerId: LANE }));
    const worker = client(workerPath, { "x-morndo-client": "lanes" });
    const refused = await worker.post("/v1/deliveries", { id: "lanes:into-session", lane: "harbor", text: "from the worker" });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "session.send")).toBe(false);

    const batch = await fleet.deliveries.post({ id: "fleet:lane-events:1", lane: "harbor", text: "the batch" }, "fleet");
    expect(batch).toMatchObject({ ok: true, delivery: { state: "delivered" } });
    const send = agent.reqs.find(r => r.op === "session.send");
    expect(send?.args).toMatchObject({ as: { personId: "system" }, sessionId: SID, text: "the batch" });
  });

  it("refuses session.remove release except from the switch command", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.remove"] });
    const owner = client(fleet.config.socketPath, { "x-morndo-client": "hub" });
    const refused = await owner.post("/v1/op", {
      node: "pc", op: "session.remove",
      args: { as: { personId: "owner" }, sessionId: SID, release: true },
      key: "hub:release-1",
    });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "session.remove")).toBe(false);

    const node = client(fleet.config.socketPath, { "x-morndo-client": "node" });
    const forged = await node.post("/v1/op", {
      node: "pc", op: "session.remove",
      args: { as: { personId: "owner" }, sessionId: SID, release: true },
      key: `node:manager-release-${SID}-trip`,
    });
    expect(forged?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "session.remove")).toBe(false);
  });
});

describe("delivered ids and names", () => {
  it("are forgotten once they are older than the keep window", async () => {
    let now = 1_700_000_000_000;
    const fleet = await startTestFleet({ now: () => now });
    const agent = await fleet.online("pc");
    agent.inventory([PANE]);
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager")).toMatchObject({ kind: "ok" }));
    agent.send({ v: 1, t: "ev.inventory", invVersion: ++agent.invVersion, panes: [], sessions: [{ ...SESSION, title: "manager", laneId: LANE }] });
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager")).toMatchObject({ kind: "ok", workerId: LANE }));
    const http = client(fleet.config.socketPath);
    const first = await http.post("/v1/deliveries", { id: "hub:aged", lane: "manager", text: "the morning note" });
    expect(first?.body).toMatchObject({ ok: true, delivery: { state: "delivered" } });
    expect(agent.reqs.filter(r => r.op === "session.send")).toHaveLength(1);
    now += LIMITS.deliveryKeepMs + 1;
    const again = await http.post("/v1/deliveries", { id: "hub:aged", lane: "manager", text: "the morning note" });
    expect(again?.body).toMatchObject({ ok: true });
    expect(agent.reqs.filter(r => r.op === "session.send")).toHaveLength(2);
    now += LIMITS.deliveryKeepMs + 1;

    agent.send({ v: 1, t: "ev.inventory", invVersion: ++agent.invVersion, panes: [], sessions: [] });
    await vi.waitFor(() => expect(fleet.lanes.resolve("manager").kind).toBe("none"));
    const fresh = await http.post("/v1/deliveries", { id: "hub:after-keep", lane: "manager", text: "for the window" });
    expect(fresh?.body).not.toMatchObject({ ok: false, error: { code: "uncertain" } });
  });
});

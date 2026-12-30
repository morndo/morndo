// The worker-scoped client socket (T-440): a second Unix socket beside the owner's, for callers that reach the control
// plane's fleet through a forward. It serves the same routes, but refuses what only the owner (or a client on the control
// plane) may do: place a lane or a worktree on a node outside `startNodes`, type or deliver into a protected lane, stop one,
// revoke a node, move a Rollout, change a connection's policy, push memory. The owner socket keeps everything, and the
// negative controls here show the same calls still work on it, so a refusal is the scope's and not a broken fixture.
import { statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startTestFleet, type TestFleet } from "./helpers/fleet.ts";
import type { FakeAgent } from "./helpers/fake-agent.ts";
import { deliveryOf, nodeQueue } from "./helpers/node-queue.ts";
import { client } from "./helpers/socket-client.ts";
import { tempDir } from "./helpers/temp.ts";
import type { FleetOptions } from "../src/serve.ts";

const ALLOW_ALL = { updater: () => true, principal: () => true };

type World = { fleet: TestFleet; ctl: FakeAgent; pc: FakeAgent; srv: FakeAgent; owner: ReturnType<typeof client>; worker: ReturnType<typeof client>; workerPath: string };

// ctl runs the manager (protected) and an ordinary lane; pc and edge each run one lane.
async function world(o: FleetOptions = {}, ws: { protectedLanes?: string[] } = { protectedLanes: ["manager"] }): Promise<World> {
  const dir = tempDir();
  const workerPath = join(dir, "s", "w.sock");
  const fleet = await startTestFleet({
    dir, rolloutAuthority: ALLOW_ALL, ...o,
    config: { workerSocket: { path: workerPath, ...ws, startNodes: ["pc", "edge"] } },
  });
  const ctl = await fleet.online("ctl");
  const pc = await fleet.online("pc");
  const srv = await fleet.online("edge");
  for (const a of [ctl, pc, srv]) nodeQueue(a);
  ctl.inventory([{ workerId: "ctl.3fa2c1d0.0", window: "manager", cwd: "/work", status: "idle", pid: 100 }, { workerId: "ctl.3fa2c1d0.1", window: "worker-a", cwd: "/work", status: "idle", pid: 100 }]);
  pc.inventory([{ workerId: "pc.3fa2c1d0.0", window: "pc-lane", cwd: "/work/pc-lane-dir", status: "idle", pid: 100 }]);
  srv.inventory([{ workerId: "edge.3fa2c1d0.0", window: "srv-lane", cwd: "/work", status: "idle", pid: 100 }]);
  await vi.waitFor(() => expect(fleet.lanes.list()).toHaveLength(4));
  return { fleet, ctl, pc, srv, owner: client(fleet.config.socketPath, { "x-morndo-client": "lanes" }), worker: client(workerPath, { "x-morndo-client": "lanes" }), workerPath };
}

const sent = (a: FakeAgent, ...ops: string[]) => a.reqs.filter(r => ops.includes(r.op));
const refused = (r: { status: number; body: unknown } | null) => {
  expect(r?.status).toBe(200);
  expect(r?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no", message: expect.stringContaining("worker socket") }, store: null, storeSeq: null });
};
const op = (target: Record<string, string>, name: string, args: Record<string, unknown> = {}, key?: string) => ({ ...target, op: name, args, ...(key ? { key } : {}) });
const audit = (w: World) => w.fleet.audit.recent(500);

describe("worker socket: what a forwarded caller is refused", () => {
  it("worker socket: lane.start on a node outside startNodes is refused and never sent", async () => {
    const w = await world();
    for (const node of ["ctl", "mac"]) {
      refused(await w.worker.post("/v1/op", op({ node }, "lane.start", { name: "intruder", cwd: "/work" }, "lanes:s1")));
    }
    refused(await w.worker.post("/v1/op", op({ lane: "worker-a" }, "lane.start", { name: "intruder", cwd: "/work" }, "lanes:s2")));
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.1" }, "lane.start", { name: "intruder", cwd: "/work" }, "lanes:s3")));
    expect(sent(w.ctl, "lane.start")).toHaveLength(0);
  });

  it("worker socket: lane.start of a protected lane name is refused", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ node: "pc" }, "lane.start", { name: "manager", cwd: "/work" }, "lanes:s4")));
    expect(sent(w.pc, "lane.start")).toHaveLength(0);
  });

  it("worker socket: worktree.add and file.put outside startNodes are refused", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "worktree.add", { repo: "/work/r", name: "x", base: "main" }, "lanes:w1")));
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "file.put", { upload: "u1", offset: 0, bytes: "AA==", final: true, name: "a.txt" }, "lanes:w2")));
    expect(sent(w.ctl, "worktree.add", "file.put")).toHaveLength(0);
  });

  it("worker socket: pane.keys and pane.send into a protected lane are refused by lane, worker ID, args.workerId and expect.window", async () => {
    const w = await world();
    const manager = "ctl.3fa2c1d0.0";
    for (const name of ["pane.keys", "pane.send"] as const) {
      const body = name === "pane.keys" ? { data: "x" } : { text: "x" };
      const key = name === "pane.send" ? "lanes:k1" : undefined;
      refused(await w.worker.post("/v1/op", op({ lane: "manager" }, name, body, key)));
      refused(await w.worker.post("/v1/op", op({ workerId: manager }, name, body, key)));
      refused(await w.worker.post("/v1/op", op({ node: "ctl" }, name, { ...body, workerId: manager }, key)));
      refused(await w.worker.post("/v1/op", op({ node: "ctl" }, name, { ...body, workerId: "ctl.3fa2c1d0.1", expect: { server: "3fa2c1d0", window: "manager" } }, key)));
    }
    expect(sent(w.ctl, "pane.keys", "pane.send")).toHaveLength(0);
  });

  it("worker socket: pane.keys into a pane no inventory lists is refused", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.9" }, "pane.keys", { data: "x" })));
    expect(sent(w.ctl, "pane.keys")).toHaveLength(0);
  });

  it("worker socket: two windows named manager are both protected, by their worker IDs too", async () => {
    const w = await world();
    w.ctl.inventory([{ workerId: "ctl.3fa2c1d0.0", window: "manager", cwd: "/a", status: "idle", pid: 100 }, { workerId: "ctl.3fa2c1d0.5", window: "manager", cwd: "/b", status: "idle", pid: 100 }, { workerId: "ctl.3fa2c1d0.1", window: "worker-a", cwd: "/work", status: "idle", pid: 100 }]);
    await vi.waitFor(() => expect(w.fleet.lanes.get("manager")?.conflict).toBe(true));
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.5" }, "pane.keys", { data: "x" })));
    expect(sent(w.ctl, "pane.keys")).toHaveLength(0);
  });

  it("worker socket: a delivery to a protected lane is refused, by lane and by worker ID; cancelling one is refused", async () => {
    const w = await world();
    for (const target of [{ lane: "manager" }, { workerId: "ctl.3fa2c1d0.0" }]) {
      const r = await w.worker.post("/v1/deliveries", { id: `lanes:d-${Object.keys(target)[0]}`, text: "hi", ...target });
      expect(r?.status).toBe(200);
      expect(r?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    }
    expect(sent(w.ctl, "lane.deliver")).toHaveLength(0);
    // a delivery the owner socket made to the manager: the worker socket cannot cancel it, the owner socket can
    const made = await w.owner.post("/v1/deliveries", { id: "lanes:d-owner", lane: "manager", text: "hi" });
    expect(made?.body).toMatchObject({ ok: true });
    const cancelled = await w.worker.post("/v1/deliveries/lanes%3Ad-owner/cancel");
    expect(cancelled?.body).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    expect(sent(w.ctl, "delivery.cancel")).toHaveLength(0);
  });

  it("worker socket: lane.stop of a protected lane is refused", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "lane.stop", { name: "manager" }, "lanes:t1")));
    expect(sent(w.ctl, "lane.stop")).toHaveLength(0);
  });

  // The name alone does not tell: two windows have it, so it resolves to no one lane. The worker ID picks the manager.
  it("worker socket: lane.stop by the worker ID of a protected lane is refused, also once it shares another lane's name", async () => {
    const w = await world();
    w.pc.inventory([{ workerId: "pc.3fa2c1d0.7", window: "manager", cwd: "/work", status: "idle", pid: 100 }]);
    await vi.waitFor(() => expect(w.fleet.lanes.get("manager")?.conflict).toBe(true));
    w.pc.inventory([{ workerId: "pc.3fa2c1d0.7", window: "twin", cwd: "/work", status: "idle", pid: 100 }, { workerId: "pc.3fa2c1d0.8", window: "twin", cwd: "/work", status: "idle", pid: 100 }]);
    await vi.waitFor(() => expect(w.fleet.lanes.get("twin")?.conflict).toBe(true));
    refused(await w.worker.post("/v1/op", op({ node: "pc" }, "lane.stop", { name: "twin", workerId: "pc.3fa2c1d0.7", mode: "kill" }, "lanes:t3")));
    refused(await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.7" }, "lane.stop", { name: "twin", mode: "kill" }, "lanes:t4")));
    expect(sent(w.pc, "lane.stop")).toHaveLength(0);
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "lane.stop", { name: "twin", workerId: "pc.3fa2c1d0.8", mode: "kill" }, "lanes:t5")))?.body).toMatchObject({ ok: true });
  });

  it("worker socket: node revoke is refused and the node stays", async () => {
    const w = await world();
    const r = await w.worker.post("/v1/nodes/edge/revoke");
    expect(r?.status).toBe(403);
    expect(r?.body).toMatchObject({ error: "not_allowed", message: expect.stringContaining("worker socket") });
    expect(w.fleet.nodes.list().find(n => n.name === "edge")?.revokedAt).toBeNull();
  });

  it("worker socket: rollout committed, halt and resume and update.apply are refused even when the authority would say yes", async () => {
    const w = await world();
    for (const [path, body] of [["committed", { version: "1.2.3" }], ["halt", { version: "1.2.3", machine: "pc", reason: "x" }], ["resume", { version: "1.2.3" }]] as const) {
      const r = await w.worker.post(`/v1/rollout/${path}`, body);
      expect(r?.status, path).toBe(403);
      expect(r?.body, path).toMatchObject({ error: "not_allowed", message: expect.stringContaining("worker socket") });
    }
    expect(w.fleet.rollouts.latest()).toBeNull();
    refused(await w.worker.post("/v1/op", op({ node: "pc" }, "update.apply", { version: "1.2.3" }, "hub:u1")));
    expect(sent(w.pc, "update.apply")).toHaveLength(0);
  });

  it("worker socket: connections.*, memory.sync are refused", async () => {
    const w = await world();
    for (const name of ["connections.priority", "connections.role", "connections.revoke", "connections.narrow", "memory.sync"]) {
      refused(await w.worker.post("/v1/op", op({ node: "pc" }, name, {}, "hub:c1")));
    }
    expect(sent(w.pc, "connections.priority", "connections.role", "connections.revoke", "connections.narrow", "memory.sync")).toHaveLength(0);
  });

  it("worker socket: writes to a lane on a node outside startNodes are refused even when the lane is not protected", async () => {
    const w = await world();
    const ctlLane = "ctl.3fa2c1d0.1";
    refused(await w.worker.post("/v1/op", op({ lane: "worker-a" }, "pane.send", { text: "x" }, "lanes:n1")));
    refused(await w.worker.post("/v1/op", op({ lane: "worker-a" }, "pane.keys", { data: "x" })));
    refused(await w.worker.post("/v1/op", op({ workerId: ctlLane }, "pane.keys", { data: "x" })));
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "pane.send", { text: "x", workerId: ctlLane, expect: { server: "3fa2c1d0", window: "worker-a" } }, "lanes:n2")));
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "lane.stop", { name: "worker-a" }, "lanes:n3")));
    refused(await w.worker.post("/v1/op", op({ lane: "worker-a" }, "lane.stop", { name: "worker-a" }, "lanes:n4")));
    for (const target of [{ lane: "worker-a" }, { workerId: ctlLane }]) {
      const r = await w.worker.post("/v1/deliveries", { id: `lanes:n-${Object.keys(target)[0]}`, text: "x", ...target });
      expect(r?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    }
    expect(sent(w.ctl, "pane.send", "pane.keys", "lane.stop", "lane.deliver")).toHaveLength(0);
  });

  it("worker socket: a protected lane on a startNode, a renamed one and an unlisted one are refused too", async () => {
    const w = await world();
    w.pc.inventory([{ workerId: "pc.3fa2c1d0.0", window: "pc-lane", cwd: "/work", status: "idle", pid: 100 }, { workerId: "pc.3fa2c1d0.7", window: "manager", cwd: "/work", status: "idle", pid: 100 }]);
    w.ctl.inventory([{ workerId: "ctl.3fa2c1d0.0", window: "boss", cwd: "/work", status: "idle", pid: 100 }, { workerId: "ctl.3fa2c1d0.1", window: "worker-a", cwd: "/work", status: "idle", pid: 100 }]);
    await vi.waitFor(() => expect(w.fleet.lanes.get("boss")?.node).toBe("ctl"));
    refused(await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.7" }, "pane.keys", { data: "x" })));
    refused(await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.send", { text: "x" }, "lanes:r1")));
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.0" }, "pane.keys", { data: "x" })));       // renamed: its node is not a startNode
    refused(await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.8" }, "pane.keys", { data: "x" })));       // a pane no inventory lists, on a startNode
    refused(await w.worker.post("/v1/op", op({ node: "pc" }, "lane.stop", { name: "manager" }, "lanes:r2")));
    expect(sent(w.pc, "pane.keys", "pane.send", "lane.stop")).toHaveLength(0);
    expect(sent(w.ctl, "pane.keys")).toHaveLength(0);
  });

  it("worker socket: protectedLanes adds to the defaults; [] or another name does not unprotect the manager", async () => {
    for (const protectedLanes of [[], ["x"]]) {
      const w = await world({}, { protectedLanes });
      refused(await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.send", { text: "x" }, "lanes:u1")));
      refused(await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.capture", { lines: 5 })));
      const r = await w.worker.post("/v1/deliveries", { id: "lanes:u2", lane: "manager", text: "x" });
      expect(r?.body).toMatchObject({ ok: false, error: { code: "not_allowed" } });
      expect(sent(w.ctl, "pane.send", "pane.capture", "lane.deliver")).toHaveLength(0);
      await w.fleet.close();
    }
  });

  it("worker socket: a protected pane cannot be peeked: capture, frame, captureMany (filtered), transcripts", async () => {
    const w = await world();
    const manager = "ctl.3fa2c1d0.0";
    refused(await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.capture", { lines: 20 })));
    refused(await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.frame")));
    refused(await w.worker.post("/v1/op", op({ workerId: manager }, "pane.capture", { lines: 20 })));
    refused(await w.worker.post("/v1/op", op({ workerId: manager }, "pane.frame")));
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.9" }, "pane.capture", { lines: 20 })));      // listed in no inventory
    for (const name of ["transcript.size", "transcript.read", "transcript.locate"]) {
      const args = name === "transcript.size" ? { sessionId: "11111111-1111-4111-8111-111111111111" }
        : name === "transcript.read" ? { sessionId: "11111111-1111-4111-8111-111111111111", offset: 0, max: 100 }
        : { sessionId: "11111111-1111-4111-8111-111111111111", needle: "x" };
      refused(await w.worker.post("/v1/op", op({ node: "ctl" }, name, args)));
    }
    expect(sent(w.ctl, "pane.capture", "pane.frame", "transcript.size", "transcript.read", "transcript.locate")).toHaveLength(0);
    // captureMany keeps the panes the worker may see and drops the others before anything is sent
    const many = await w.worker.post("/v1/op", op({ node: "ctl" }, "pane.captureMany", { workerIds: [manager, "ctl.3fa2c1d0.1", "ctl.3fa2c1d0.9"] }));
    expect(many?.body).toMatchObject({ ok: true });
    expect(sent(w.ctl, "pane.captureMany").map(r => r.args)).toEqual([{ workerIds: ["ctl.3fa2c1d0.1"] }]);
  });

  it("worker socket: files and worktrees of a node outside startNodes are refused, the files route too", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "file.stat", { path: "/data/u/.cfg/x" })));
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "file.get", { path: "/data/u/.cfg/x", offset: 0, max: 100 })));
    refused(await w.worker.post("/v1/op", op({ node: "ctl" }, "worktree.list", { repo: "/work/r" })));
    const r = await w.worker.get("/v1/files/ctl/%2Fdata%2Fu%2F.cfg%2Fx");
    expect(r?.status).toBe(403);
    expect(r?.body).toMatchObject({ error: "not_allowed", message: expect.stringContaining("worker socket") });
    expect(sent(w.ctl, "file.stat", "file.get", "worktree.list")).toHaveLength(0);
  });

  it("worker socket: job.noticeResult is the hub's op and is refused, on every node", async () => {
    const w = await world();
    for (const node of ["pc", "ctl"]) refused(await w.worker.post("/v1/op", op({ node }, "job.noticeResult", { id: "job-1", notice: "commented" })));
    expect(sent(w.pc, "job.noticeResult")).toHaveLength(0);
  });

  it("worker socket: lane.start by lane and by worker ID is judged on the resolved node", async () => {
    const w = await world();
    refused(await w.worker.post("/v1/op", op({ lane: "worker-a" }, "lane.start", { name: "n1", cwd: "/work" }, "lanes:ls1")));
    refused(await w.worker.post("/v1/op", op({ workerId: "ctl.3fa2c1d0.1" }, "lane.start", { name: "n2", cwd: "/work" }, "lanes:ls2")));
    refused(await w.worker.post("/v1/op", op({ lane: "no-such-lane" }, "lane.start", { name: "n3", cwd: "/work" }, "lanes:ls3")));
    expect((await w.worker.post("/v1/op", op({ lane: "pc-lane" }, "lane.start", { name: "n4", cwd: "/work" }, "lanes:ls4")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ workerId: "edge.3fa2c1d0.0" }, "lane.start", { name: "n5", cwd: "/work" }, "lanes:ls5")))?.body).toMatchObject({ ok: true });
    expect(sent(w.ctl, "lane.start")).toHaveLength(0);
  });

  it("worker socket: every refusal is audited as actor worker, without text or args", async () => {
    const w = await world();
    await w.worker.post("/v1/op", op({ lane: "manager" }, "pane.send", { text: "SECRET-TEXT" }, "lanes:a1"));
    await w.worker.post("/v1/op", op({ node: "ctl" }, "lane.start", { name: "intruder", cwd: "/secret/cwd" }, "lanes:a2"));
    await w.worker.post("/v1/nodes/edge/revoke");
    await w.worker.post("/v1/rollout/halt", { version: "1.2.3", machine: "pc", reason: "SECRET-REASON" });
    const rows = audit(w).filter(r => r.actor === "worker" && r.action === "refused");
    expect(rows.map(r => String(r.detail.what)).sort((a, b) => a.localeCompare(b))).toEqual(["node.revoke", "op.lane.start", "op.pane.send", "rollout.halt"]);
    for (const r of rows) expect(r.detail).toMatchObject({ client: "lanes", reason: expect.any(String) });
    const all = JSON.stringify(audit(w));
    expect(all).not.toContain("SECRET-TEXT");
    expect(all).not.toContain("SECRET-REASON");
    expect(all).not.toContain("/secret/cwd");
  });
});

describe("worker socket: transcripts of any lane", () => {
  // `morndo lanes peek --lines N` on a pane without scrollback asks for the end of the lane's transcript with
  // transcript.size and transcript.read on the lane's node, over whatever socket it was given. The worker socket closes
  // both for every node, protected lane or not (it lists neither: any op not listed is closed); the owner's socket sends them.
  it("worker socket: transcript.size and transcript.read are refused on a start node and a lane that is not protected; the owner socket sends them", async () => {
    const w = await world();
    const session = "11111111-1111-4111-8111-111111111111";
    for (const node of ["pc", "edge", "ctl"]) {
      refused(await w.worker.post("/v1/op", op({ node }, "transcript.size", { sessionId: session })));
      refused(await w.worker.post("/v1/op", op({ node }, "transcript.read", { sessionId: session, offset: 0, max: 100 })));
    }
    expect(sent(w.pc, "transcript.size", "transcript.read")).toHaveLength(0);
    expect(sent(w.srv, "transcript.size", "transcript.read")).toHaveLength(0);
    expect(sent(w.ctl, "transcript.size", "transcript.read")).toHaveLength(0);
    expect((await w.owner.post("/v1/op", op({ node: "pc" }, "transcript.size", { sessionId: session })))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ node: "pc" }, "transcript.read", { sessionId: session, offset: 0, max: 100 })))?.body).toMatchObject({ ok: true });
    expect(sent(w.pc, "transcript.size", "transcript.read")).toHaveLength(2);
  });
});

describe("worker socket: what a forwarded caller still does", () => {
  it("worker socket: reads, peeks of lanes that are not protected and the events stream work", async () => {
    const w = await world();
    expect((await w.worker.get("/v1/caps"))?.status).toBe(200);
    expect((await w.worker.get("/v1/lanes"))?.body).toHaveLength(4);
    expect((await w.worker.get("/v1/nodes"))?.status).toBe(200);
    expect((await w.worker.get("/v1/alerts"))?.status).toBe(200);
    expect((await w.worker.get("/v1/jobs"))?.status).toBe(200);
    expect((await w.worker.get("/v1/rollout"))?.status).toBe(200);
    expect((await w.worker.post("/v1/op", op({ node: "ctl" }, "inventory.get")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ lane: "worker-a" }, "pane.frame")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ lane: "worker-a" }, "pane.capture", { lines: 20 })))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ lane: "pc-lane" }, "pane.capture", { lines: 20 })))?.body).toMatchObject({ ok: true });
    expect(sent(w.ctl, "pane.frame", "pane.capture")).toHaveLength(2);
    const events = await w.worker.events();
    await events.when(() => events.received.some(e => e.t === "status"));
    events.close();
  });

  it("worker socket: files and worktrees are read on startNodes only", async () => {
    const w = await world();
    for (const node of ["pc", "edge"]) {
      expect((await w.worker.post("/v1/op", op({ node }, "file.stat", { path: "/work/a.txt" })))?.body, node).toMatchObject({ ok: true });
      expect((await w.worker.post("/v1/op", op({ node }, "worktree.list", { repo: "/work/r" })))?.body, node).toMatchObject({ ok: true });
    }
    expect((await w.worker.get("/v1/files/pc/%2Fwork%2Fa.txt"))?.status).not.toBe(403);
  });

  it("worker socket: lane.start, worktree.add on a startNodes node work and are audited as actor worker", async () => {
    const w = await world();
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "lane.start", { name: "new-pc", cwd: "/work" }, "lanes:o1")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ node: "edge" }, "lane.start", { name: "new-srv", cwd: "/work" }, "lanes:o2")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "worktree.add", { repo: "/work/r", name: "wt", base: "main" }, "lanes:o3")))?.body).toMatchObject({ ok: true });
    expect(sent(w.pc, "lane.start", "worktree.add")).toHaveLength(2);
    expect(sent(w.srv, "lane.start")).toHaveLength(1);
    const rows = audit(w).filter(r => r.action === "op.lane.start" || r.action === "op.worktree.add");
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.actor).toBe("worker");
  });

  it("worker socket: pane.send, pane.keys, a delivery and lane.stop work on lanes of startNodes that are not protected", async () => {
    const w = await world();
    expect((await w.worker.post("/v1/op", op({ lane: "pc-lane" }, "pane.send", { text: "hi" }, "lanes:p1")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ lane: "srv-lane" }, "pane.keys", { data: "x" })))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.0" }, "pane.send", { text: "hi", expect: { server: "3fa2c1d0", window: "pc-lane" } }, "lanes:p2")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/deliveries", { id: "lanes:dd1", lane: "pc-lane", text: "hi" }))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/deliveries", { id: "lanes:dd2", workerId: "edge.3fa2c1d0.0", text: "hi" }))?.body).toMatchObject({ ok: true });
    expect(sent(w.pc, "pane.send", "lane.deliver")).toHaveLength(3);
    expect(sent(w.srv, "pane.keys", "lane.deliver")).toHaveLength(2);
    const cancelled = await w.worker.post("/v1/deliveries/lanes%3Add1/cancel");
    expect(cancelled?.status).toBe(200);
    expect(cancelled?.body).not.toMatchObject({ error: { code: "not_allowed" } });
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "lane.stop", { name: "pc-lane" }, "lanes:t2")))?.body).toMatchObject({ ok: true });
  });

  it("worker socket: job.cancel works (the job mirror and the lane token still judge it)", async () => {
    const w = await world();
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "job.cancel", { id: "nope", token: "t" })))?.body).toMatchObject({ ok: false, error: { code: "denied" } });
  });
});

const SID = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";
const pane = (workerId: string, window: string, extra: Record<string, unknown> = {}) => ({ workerId, window, cwd: "/work", status: "idle" as const, pid: 100, ...extra });

describe("worker socket: a protected lane's words, identity and files", () => {
  it("worker socket: inventory.get and the events stream show a protected pane without its words", async () => {
    const w = await world();
    const run = { slug: "sample-run", updatedAt: "2026-02-04T12:05:00Z", size: "small",
      steps: [], checks: [], review: null, finished: null, waiting: 0 };
    const panes = [pane("ctl.3fa2c1d0.0", "manager", { topic: "the owner's words", lastPrompt: "a private prompt", title: "private title", sessionId: SID, sessionName: "private name", run }),
      pane("ctl.3fa2c1d0.1", "worker-a", { topic: "fine to show", sessionId: SID2, run })];
    const prev = w.ctl.answer;
    w.ctl.answer = req => (req.op === "inventory.get" ? { ok: true, result: { panes, invVersion: 9 } } : prev(req));
    w.ctl.inventory(panes);
    await vi.waitFor(() => expect(w.fleet.connections.latest("ctl").inventory?.panes.find(p => p.window === "manager")?.topic).toBe("the owner's words"));
    const seen = (r: { body: unknown } | null) => ((r ? r.body : {}) as { result: { panes: Record<string, unknown>[] } }).result.panes;
    const asWorker = seen(await w.worker.post("/v1/op", op({ node: "ctl" }, "inventory.get")));
    expect(asWorker.find(p => p.window === "manager")).toEqual({ workerId: "ctl.3fa2c1d0.0", window: "manager", cwd: "", status: "idle", pid: 100 });
    expect(asWorker.find(p => p.window === "worker-a")).toMatchObject({ topic: "fine to show", sessionId: SID2, run });
    const asOwner = seen(await w.owner.post("/v1/op", op({ node: "ctl" }, "inventory.get")));
    expect(asOwner.find(p => p.window === "manager")).toMatchObject({ topic: "the owner's words", lastPrompt: "a private prompt", sessionId: SID, run });
    // the events stream: the snapshot a new client gets, and the next inventory event
    for (const [who, client2, hidden] of [["worker", w.worker, true], ["owner", w.owner, false]] as const) {
      const events = await client2.events();
      await events.when(() => events.received.some(e => e.t === "inventory" && e.node === "ctl"));
      const inventoryPanes = (e: { body: unknown } | undefined) => ((e ? e.body : {}) as { panes: Record<string, unknown>[] }).panes;
      const manager = inventoryPanes(events.received.find(e => e.t === "inventory" && e.node === "ctl")).find(p => p.window === "manager");
      expect(manager?.topic === undefined, who).toBe(hidden);
      expect(manager?.lastPrompt === undefined, who).toBe(hidden);
      expect(manager?.sessionId === undefined, who).toBe(hidden);
      expect(manager?.run, who).toEqual(hidden ? undefined : run);
      w.ctl.inventory([...panes, pane("ctl.3fa2c1d0.2", "late", { topic: "later" })]);
      await events.when(() => events.received.filter(e => e.t === "inventory" && e.node === "ctl").length >= 2);
      const next = inventoryPanes(events.received.filter(e => e.t === "inventory" && e.node === "ctl").at(-1)).find(p => p.window === "manager");
      expect(next?.title === undefined, who).toBe(hidden);
      expect(next?.run, who).toEqual(hidden ? undefined : run);
      events.close();
    }
    expect(JSON.stringify(await w.worker.get("/v1/lanes"))).not.toContain("the owner's words");
  });

  it("worker socket: a protected pane that was renamed is still protected, by its identity", async () => {
    const w = await world({}, { protectedLanes: ["pc-lane"] });
    w.pc.inventory([pane("pc.3fa2c1d0.0", "renamed", { sessionId: SID })]);
    await vi.waitFor(() => expect(w.fleet.lanes.get("renamed")?.node).toBe("pc"));
    refused(await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.0" }, "pane.keys", { data: "x" })));
    refused(await w.worker.post("/v1/op", op({ lane: "renamed" }, "pane.send", { text: "x" }, "lanes:id1")));
    refused(await w.worker.post("/v1/op", op({ workerId: "pc.3fa2c1d0.0" }, "pane.capture", { lines: 5 })));
    refused(await w.worker.post("/v1/op", op({ lane: "renamed" }, "pane.frame")));
    const d = await w.worker.post("/v1/deliveries", { id: "lanes:id2", workerId: "pc.3fa2c1d0.0", text: "x" });
    expect(d?.body).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const d2 = await w.worker.post("/v1/deliveries", { id: "lanes:id3", lane: "renamed", text: "x" });
    expect(d2?.body).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const many = await w.worker.post("/v1/op", op({ node: "pc" }, "pane.captureMany", { workerIds: ["pc.3fa2c1d0.0"] }));
    expect(many?.body).toMatchObject({ ok: true });
    expect(sent(w.pc, "pane.captureMany").map(r => r.args)).toEqual([{ workerIds: [] }]);
    expect(sent(w.pc, "pane.keys", "pane.send", "pane.capture", "pane.frame", "lane.deliver")).toHaveLength(0);
  });

  it("worker socket: files of a protected lane's session, project directory and working directory are refused on a startNode", async () => {
    const w = await world({}, { protectedLanes: ["pc-lane"] });
    w.pc.inventory([pane("pc.3fa2c1d0.0", "pc-lane", { cwd: "/work/pcl", sessionId: SID })]);
    const stat = (path: string) => w.worker.post("/v1/op", op({ node: "pc" }, "file.stat", { path }));
    await vi.waitFor(async () => refused(await stat("/work/pcl/notes.txt")));
    refused(await stat(`/data/u/.cfg/projects/-work-pcl/old.jsonl`));
    refused(await stat(`/data/u/.cfg/${SID}.jsonl`));
    refused(await w.worker.post("/v1/op", op({ node: "pc" }, "file.get", { path: "/work/pcl/../pcl/n.txt", offset: 0, max: 10 })));
    expect((await stat("/work/other/a.txt"))?.body).toMatchObject({ ok: true });
    expect((await stat("/work/pclx/a.txt"))?.body).toMatchObject({ ok: true });
    const route = (path: string) => w.worker.get(`/v1/files/pc/${encodeURIComponent(path)}`);
    expect((await route("/work/pcl/notes.txt"))?.status).toBe(403);
    expect((await route(`/data/u/.cfg/projects/-work-pcl/${SID}.jsonl`))?.status).toBe(403);
    expect((await route("/work/other/a.txt"))?.status).not.toBe(403);
    expect(sent(w.pc, "file.stat", "file.get").map(r => (r.args as { path: string }).path)).toEqual(["/work/other/a.txt", "/work/pclx/a.txt", "/work/other/a.txt", "/work/other/a.txt"]);   // the last two: the files route sends file.stat, then file.get
  });

  it("worker socket: a delivery by a protected lane name is refused on a startNode", async () => {
    const w = await world({}, { protectedLanes: ["pc-lane"] });
    const r = await w.worker.post("/v1/deliveries", { id: "lanes:g1", lane: "pc-lane", text: "x" });
    expect(r?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(sent(w.pc, "lane.deliver")).toHaveLength(0);
    expect((await w.worker.post("/v1/deliveries", { id: "lanes:g2", lane: "srv-lane", text: "x" }))?.body).toMatchObject({ ok: true });
  });

  it("worker socket: args.workerId naming a protected pane is refused even when the target is an ordinary lane", async () => {
    const w = await world({}, { protectedLanes: ["pc-lane"] });
    refused(await w.worker.post("/v1/op", op({ lane: "srv-lane" }, "pane.send", { text: "x", workerId: "pc.3fa2c1d0.0" }, "lanes:g3")));
    expect(sent(w.srv, "pane.send")).toHaveLength(0);
    expect(sent(w.pc, "pane.send")).toHaveLength(0);
  });

  it("worker socket: expect.window naming a protected lane is refused even when the pane is an ordinary one", async () => {
    const w = await world({}, { protectedLanes: ["pc-lane"] });
    refused(await w.worker.post("/v1/op", op({ workerId: "edge.3fa2c1d0.0" }, "pane.send", { text: "x", expect: { server: "3fa2c1d0", window: "pc-lane" } }, "lanes:g4")));
    expect(sent(w.srv, "pane.send")).toHaveLength(0);
  });
});

describe("worker socket: deliveries, usage and alerts of a protected lane", () => {
  const stash = { at: 5, since: 4, chars: 7, copy: "/tmp/draft-copy" };
  const one = (r: { body: unknown } | null) => ((r ? r.body : {}) as { delivery: Record<string, unknown> }).delivery;

  it("worker socket: a protected lane's deliveries show no session and no stashed draft, in the list, by id, in the events and in the alerts", async () => {
    const w = await world();
    expect((await w.owner.post("/v1/deliveries", { id: "lanes:sm", lane: "manager", text: "x" }))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/deliveries", { id: "lanes:sp", lane: "pc-lane", text: "x" }))?.body).toMatchObject({ ok: true });
    const events = await w.worker.events();
    const ownerEvents = await w.owner.events();
    w.ctl.delivery(deliveryOf("ctl", "lanes:sm", { target: { lane: "manager" }, state: "typed", sessionId: SID, stashed: stash }));
    w.pc.delivery(deliveryOf("pc", "lanes:sp", { target: { lane: "pc-lane" }, state: "typed", sessionId: SID2, stashed: stash }));
    await vi.waitFor(async () => expect(one(await w.owner.get("/v1/deliveries/lanes%3Asm")).sessionId).toBe(SID));
    await vi.waitFor(async () => expect(one(await w.owner.get("/v1/deliveries/lanes%3Asp")).sessionId).toBe(SID2));
    // by id
    expect(one(await w.worker.get("/v1/deliveries/lanes%3Asm"))).toMatchObject({ id: "lanes:sm", state: "typed", target: { lane: "manager" } });
    expect(one(await w.worker.get("/v1/deliveries/lanes%3Asm")).sessionId).toBeUndefined();
    expect(one(await w.worker.get("/v1/deliveries/lanes%3Asm")).stashed).toBeUndefined();
    expect(one(await w.worker.get("/v1/deliveries/lanes%3Asp"))).toMatchObject({ sessionId: SID2, stashed: stash });
    // the list
    const got = await w.worker.get("/v1/deliveries");
    const list = ((got ? got.body : {}) as { deliveries: Record<string, unknown>[] }).deliveries;
    expect(list.find(d => d.id === "lanes:sm")).toMatchObject({ state: "typed" });
    expect(list.find(d => d.id === "lanes:sm")?.sessionId).toBeUndefined();
    expect(list.find(d => d.id === "lanes:sm")?.stashed).toBeUndefined();
    expect(list.find(d => d.id === "lanes:sp")).toMatchObject({ sessionId: SID2, stashed: stash });
    // the events stream
    const inEvents = (e: { body: unknown }) => e.body as Record<string, unknown>;
    await events.when(() => events.received.some(e => e.t === "delivery" && inEvents(e).id === "lanes:sm" && inEvents(e).state === "typed")
      && events.received.some(e => e.t === "delivery" && inEvents(e).id === "lanes:sp" && inEvents(e).state === "typed"));
    await ownerEvents.when(() => ownerEvents.received.some(e => e.t === "delivery" && inEvents(e).id === "lanes:sm" && inEvents(e).state === "typed"));
    const seen = (id: string) => events.received.filter(e => e.t === "delivery" && inEvents(e).id === id).map(inEvents).at(-1) ?? {};
    expect(seen("lanes:sm").sessionId).toBeUndefined();
    expect(seen("lanes:sm").stashed).toBeUndefined();
    expect(seen("lanes:sp")).toMatchObject({ sessionId: SID2, stashed: stash });
    expect(ownerEvents.received.filter(e => e.t === "delivery" && inEvents(e).id === "lanes:sm").map(inEvents).at(-1)).toMatchObject({ sessionId: SID, stashed: stash });
    // the alert the stash raised: the copy's path is the lane's, so it stays with the owner
    const alertsOf = async (c: typeof w.worker) => {
      const r = await c.get("/v1/alerts");
      return ((r ? r.body : []) as { kind: string; detail: Record<string, unknown> }[]).filter(a => a.kind === "draft_stashed");
    };
    expect((await alertsOf(w.owner)).map(a => a.detail.copy)).toEqual(["/tmp/draft-copy", "/tmp/draft-copy"]);
    const shown = await alertsOf(w.worker);
    expect(shown.find(a => a.detail.id === "lanes:sm")?.detail.copy).toBeUndefined();
    expect(shown.find(a => a.detail.id === "lanes:sp")?.detail.copy).toBe("/tmp/draft-copy");
    await events.when(() => events.received.some(e => e.t === "alert" && (inEvents(e).kind === "draft_stashed")));
    const alertEvents = events.received.filter(e => e.t === "alert" && inEvents(e).kind === "draft_stashed").map(e => (inEvents(e).detail as Record<string, unknown>));
    expect(alertEvents.find(d => d.id === "lanes:sm")?.copy).toBeUndefined();
    events.close();
    ownerEvents.close();
  });

  it("worker socket: the account a protected lane was started with is not in the usage events; another lane's is", async () => {
    const w = await world({}, { protectedLanes: ["secret-lane"] });
    const events = await w.worker.events();
    const ownerEvents = await w.owner.events();
    expect((await w.owner.post("/v1/op", op({ node: "pc" }, "lane.start", { name: "secret-lane", cwd: "/work", account: "acct-secret" }, "lanes:ua1")))?.body).toMatchObject({ ok: true });
    expect((await w.worker.post("/v1/op", op({ node: "pc" }, "lane.start", { name: "open-lane", cwd: "/work", account: "acct-open" }, "lanes:ua2")))?.body).toMatchObject({ ok: true });
    const usage = (e: { t: string; body: unknown }) => e.t === "usage" ? (e.body as { lane?: string; account?: string }) : null;
    await ownerEvents.when(() => ownerEvents.received.filter(e => usage(e)?.lane === "secret-lane" || usage(e)?.lane === "open-lane").length === 2);
    await events.when(() => events.received.some(e => usage(e)?.lane === "open-lane"));
    expect(events.received.filter(e => e.t === "usage").map(e => usage(e)?.account)).toEqual(["acct-open"]);
    expect(JSON.stringify(events.received)).not.toContain("acct-secret");
    expect(JSON.stringify(ownerEvents.received)).toContain("acct-secret");
    events.close();
    ownerEvents.close();
  });
});

describe("owner socket: nothing is taken away", () => {
  it("owner socket: the ops the worker socket refuses still work", async () => {
    const w = await world();
    expect((await w.owner.post("/v1/op", op({ node: "ctl" }, "lane.start", { name: "on-cp", cwd: "/work" }, "lanes:c1")))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ lane: "manager" }, "pane.keys", { data: "x" })))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ lane: "manager" }, "pane.send", { text: "x" }, "lanes:c2")))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ node: "ctl" }, "lane.stop", { name: "worker-a" }, "lanes:c3")))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/deliveries", { id: "lanes:c4", lane: "manager", text: "hi" }))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ lane: "manager" }, "pane.capture", { lines: 5 })))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ node: "ctl" }, "file.stat", { path: "/work/a" })))?.body).toMatchObject({ ok: true });
    expect((await w.owner.post("/v1/op", op({ node: "pc" }, "job.noticeResult", { id: "nope", notice: "commented" })))?.body).toMatchObject({ ok: false, error: { code: "denied" } });
    expect((await w.owner.get("/v1/files/ctl/%2Fwork%2Fa"))?.status).not.toBe(403);
    expect((await w.owner.post("/v1/rollout/halt", { version: "1.2.3", machine: "pc", reason: "x" }))?.status).toBe(200);
    const apply = await w.owner.post("/v1/op", op({ node: "pc" }, "update.apply", { version: "1.2.3" }, "hub:u2"));
    expect(JSON.stringify(apply?.body)).not.toContain("worker socket");
    expect((await w.owner.post("/v1/nodes/edge/revoke"))?.body).toMatchObject({ ok: true, revoked: true });
  });

  it("owner socket: audit actor stays client", async () => {
    const w = await world();
    await w.owner.post("/v1/op", op({ node: "ctl" }, "lane.start", { name: "on-cp", cwd: "/work" }, "lanes:c5"));
    const row = audit(w).find(r => r.action === "op.lane.start");
    expect(row?.actor).toBe("client");
    expect(audit(w).some(r => r.actor === "worker")).toBe(false);
  });
});

describe("worker socket: the socket itself", () => {
  it("worker socket: mode 0600 beside the owner socket, removed on close; the owner path is unchanged", async () => {
    const w = await world();
    expect(statSync(w.workerPath).mode & 0o777).toBe(0o600);
    expect(statSync(w.workerPath).isSocket()).toBe(true);
    expect(w.fleet.config.socketPath).toBe(join(w.fleet.dir, "s", "f.sock"));
    expect(existsSync(w.fleet.config.socketPath)).toBe(true);
    await w.fleet.close();
    expect(existsSync(w.workerPath)).toBe(false);
    expect(existsSync(w.fleet.config.socketPath)).toBe(false);
  });

  it("worker socket: without a workerSocket setting the socket sits beside the owner's, and everything starts closed", async () => {
    const fleet = await startTestFleet();
    const path = join(fleet.dir, "s", "fleet-worker.sock");
    expect(existsSync(path)).toBe(true);
    await fleet.online("pc");
    refused(await client(path).post("/v1/op", op({ node: "pc" }, "lane.start", { name: "x", cwd: "/work" }, "lanes:z1")));
    expect((await client(path).get("/v1/caps"))?.status).toBe(200);
  });
});

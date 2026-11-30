// The protected release is not a caller's name or key. A worker cannot read a hold or deliver into one.
// Only a protected name can be held, a second hold does not extend the first, and an expired row is pruned
// while the fleet is running.
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { HOLD_LIMIT_MS } from "../src/application/deliveries.ts";
import { client } from "./helpers/socket-client.ts";
import { startTestFleet } from "./helpers/fleet.ts";
import { tempDir } from "./helpers/temp.ts";

const SID = "44444444-4444-4444-8444-444444444444";

describe("who may release, hold, or start", () => {
  it("refuses a release from a caller that names itself node and picks the switch's key", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.remove"] });
    const forged = client(fleet.config.socketPath, { "x-morndo-client": "node" });
    const refused = await forged.post("/v1/op", {
      node: "pc", op: "session.remove",
      args: { as: { personId: "owner" }, sessionId: SID, release: true },
      key: `node:manager-release-${SID}-trip`,
    });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "session.remove")).toBe(false);
    await fleet.close();
  });

  it("forwards a worker's account when the node's launch is not a plain one", async () => {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, protectedLanes: ["manager"], startNodes: ["pc"] } } });
    const agent = await fleet.online("pc", { caps: ["lanes", "lane.start"] });
    const worker = client(workerPath, { "x-morndo-client": "lanes" });
    const sent = await worker.post("/v1/op", {
      node: "pc", op: "lane.start",
      args: { name: "notes", cwd: "/work/harbor", account: "harbor" },
      key: "lanes:start-templated",
    });
    expect(sent?.body).toMatchObject({ ok: true });
    expect(agent.reqs.some(r => r.op === "lane.start" && (r.args as { account?: string }).account === "harbor")).toBe(true);
    await fleet.close();
  });

  it("refuses a worker's account on a plain launch, and lets the owner name one", async () => {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, protectedLanes: ["manager"], startNodes: ["pc"] } } });
    const agent = await fleet.online("pc", { caps: ["lanes", "lane.start", "plain-launch"] });
    const worker = client(workerPath, { "x-morndo-client": "lanes" });
    const refused = await worker.post("/v1/op", {
      node: "pc", op: "lane.start",
      args: { name: "notes", cwd: "/work/harbor", account: "harbor" },
      key: "lanes:start-account",
    });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "bad_args", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "lane.start")).toBe(false);
    const owner = client(fleet.config.socketPath);
    const allowed = await owner.post("/v1/op", {
      node: "pc", op: "lane.start",
      args: { name: "notes", cwd: "/work/harbor", account: "harbor" },
      key: "node:start-account",
    });
    expect(allowed?.body).toMatchObject({ ok: true });
    expect(agent.reqs.some(r => r.op === "lane.start" && (r.args as { account?: string }).account === "harbor")).toBe(true);
    await fleet.close();
  });

  it("refuses a worker's permission mode, and lets the owner name one", async () => {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, protectedLanes: ["manager"], startNodes: ["pc"] } } });
    const agent = await fleet.online("pc", { caps: ["lanes", "lane.start", "plain-launch"] });
    const worker = client(workerPath, { "x-morndo-client": "lanes" });
    const refused = await worker.post("/v1/op", {
      node: "pc", op: "lane.start",
      args: { name: "notes", cwd: "/work/harbor", permissionMode: "bypassPermissions" },
      key: "lanes:start-mode",
    });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "bad_args", executed: "no" } });
    expect(agent.reqs.some(r => r.op === "lane.start")).toBe(false);
    const owner = client(fleet.config.socketPath);
    const allowed = await owner.post("/v1/op", {
      node: "pc", op: "lane.start",
      args: { name: "notes", cwd: "/work/harbor", permissionMode: "acceptEdits" },
      key: "node:start-mode",
    });
    expect(allowed?.body).toMatchObject({ ok: true });
    expect(agent.reqs.some(r => r.op === "lane.start" && (r.args as { permissionMode?: string }).permissionMode === "acceptEdits")).toBe(true);
    await fleet.close();
  });

  it("hides a hold from the worker socket and refuses a worker delivery into a held protected lane", async () => {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, protectedLanes: ["manager"], startNodes: ["pc"] } } });
    const owner = client(fleet.config.socketPath);
    expect((await owner.post("/v1/manager-hold/manager", { held: true }))?.body).toEqual({ held: true });
    const worker = client(workerPath, { "x-morndo-client": "lanes" });
    const read = await worker.get("/v1/manager-hold/manager");
    expect(read?.status).toBe(404);
    expect(read?.body).not.toMatchObject({ held: true });
    const posted = await worker.post("/v1/deliveries", { id: "lanes:held", lane: "manager", text: "while it switches" });
    expect(posted?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no" } });
    expect(JSON.stringify(posted?.body)).not.toContain("queue is held");
    await fleet.close();
  });

  it("holds only a protected name, keeps the first limit, and prunes an expired row while running", async () => {
    let now = 1_700_000_000_000;
    const dir = tempDir();
    const fleet = await startTestFleet({ dir, now: () => now });
    const http = client(fleet.config.socketPath);
    const other = await http.post("/v1/manager-hold/harbor", { held: true });
    expect(other?.body).toEqual({ held: false });
    expect((await http.get("/v1/manager-hold/harbor"))?.body).toEqual({ held: false });
    expect((await http.post("/v1/manager-hold/manager", { held: true }))?.body).toEqual({ held: true });
    const db = new Database(join(dir, "fleet.db"));
    const until = () => (db.prepare("SELECT until_ms FROM manager_holds WHERE lane = ?").get("manager") as { until_ms: number } | undefined)?.until_ms;
    const first = until();
    expect(first).toBe(now + HOLD_LIMIT_MS);
    now += 60 * 60_000;
    expect((await http.post("/v1/manager-hold/manager", { held: true }))?.body).toEqual({ held: true });
    expect(until()).toBe(first);
    now = (first ?? 0) + 1;
    fleet.deliveries.prune();
    expect(until()).toBeUndefined();
    expect((await http.get("/v1/manager-hold/manager"))?.body).toEqual({ held: false });
    db.close();
    await fleet.close();
  });
});

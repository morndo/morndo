// Fleet-side review of the session lanes: one answer's parts, a subscription that keeps its credit and its snapshot,
// a result that keeps every action field, and a worker that does not see a protected session.
import { describe, expect, it, vi } from "vitest";
import { LIMITS, OP_RESULTS, parseBody } from "@morndo/protocol";
import { PartAssembler } from "../src/application/parts.ts";
import { SessionLanes } from "../src/application/session-lanes.ts";
import { redactEvent, type Hide } from "../src/application/worker-scope.ts";
import { SIDE_EFFECT_OPS } from "../src/application/requests.ts";
import { startTestFleet } from "./helpers/fleet.ts";
import { client } from "./helpers/socket-client.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

function socket(): { sent: Record<string, unknown>[]; ws: { readyState: number; OPEN: number; bufferedAmount: number; isPaused: boolean; send(s: string): void; on(ev: string, fn: () => void): void } } {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: 1, OPEN: 1, bufferedAmount: 0, isPaused: false,
    send: (s: string) => { sent.push(JSON.parse(s) as Record<string, unknown>); },
    on: () => {},
  };
  return { sent, ws };
}

describe("session.sub", () => {
  it("delivers the event at fromSeq and spends a credit on it", () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((node, m) => { sent.push({ node, ...(m as unknown as Record<string, unknown>) }); return true; });
    const a = socket();
    a.ws.bufferedAmount = 1;
    lanes.client(a.ws as never, { t: "sub", node: "pc", sessionId: SID, fromSeq: 5 });
    for (let seq = 5; seq <= 12; seq++) lanes.fromNode("pc", { t: "ev.session", subId: subId(sent), seq, event: { type: "state", seq } });
    expect(a.sent.filter(m => m.t === "ev").map(m => m.seq)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    expect(sent.some(m => m.t === "session.credit")).toBe(true);
  });

  it("gives a client that joins an open subscription the snapshot", () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const first = socket();
    const second = socket();
    lanes.client(first.ws as never, { t: "sub", node: "pc", sessionId: SID });
    const id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 3 } } });
    lanes.client(second.ws as never, { t: "sub", node: "pc", sessionId: SID });
    expect(second.sent.some(m => m.t === "snapshot")).toBe(true);
    expect(sent.filter(m => m.t === "session.sub")).toHaveLength(1);
  });

  it("drops a node subscription ended by resync, so the next client subscribes again", () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const first = socket();
    lanes.client(first.ws as never, { t: "sub", node: "pc", sessionId: SID });
    lanes.fromNode("pc", { t: "ev.session.end", subId: subId(sent), reason: "resync" });
    const second = socket();
    lanes.client(second.ws as never, { t: "sub", node: "pc", sessionId: SID });
    expect(sent.filter(m => m.t === "session.sub")).toHaveLength(2);
  });

  it("does not send a session.sub for a bad id, a fractional fromSeq, or a node that did not name sessions", () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; }, undefined, node => node === "pc");
    const a = socket();
    expect(lanes.client(a.ws as never, { t: "sub", node: "pc", sessionId: "a b" })).toBe(false);
    expect(lanes.client(a.ws as never, { t: "sub", node: "a\nb", sessionId: "c" })).toBe(false);
    expect(lanes.client(a.ws as never, { t: "sub", node: "pc", sessionId: SID, fromSeq: 1.5 })).toBe(false);
    expect(lanes.client(a.ws as never, { t: "sub", node: "pc", sessionId: SID, fromSeq: -1 })).toBe(false);
    lanes.client(a.ws as never, { t: "sub", node: "old", sessionId: SID });
    expect(sent.filter(m => m.t === "session.sub")).toEqual([]);
  });
});

function subId(sent: Record<string, unknown>[]): string {
  const sub = sent.find(m => m.t === "session.sub");
  return typeof sub?.subId === "string" ? sub.subId : "";
}

describe("part frames", () => {
  it("closes when too many distinct parts are pending, even if they carry no bytes", () => {
    const reasons: string[] = [];
    const parts = new PartAssembler(() => {}, reason => { reasons.push(reason); });
    for (let i = 0; i < LIMITS.partPendingMax + 1; i++) parts.push({ id: `p${i}`, n: 0, of: 2, data: "" });
    expect(reasons.length).toBeGreaterThan(0);
    parts.stop();
  });

  it("closes a connection that sends them faster than a large result needs", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions"] });
    for (let i = 0; i < 200; i++) {
      try { agent.send({ v: 1, t: "part", id: `flood-${i}`, n: 0, of: 2, data: "" }); }
      catch { break; }
    }
    const closed = await agent.closed;
    expect(closed.code).toBe(1008);
  });
});

describe("a session op's answer", () => {
  it("keeps every field of a session.action", () => {
    const action = {
      actionId: "act-1", kind: "tool", input: { cmd: "ls" }, inputSha256: "abc",
      toolName: "bash", title: "run", requestedAt: "2026-11-28T00:00:00.000Z",
    };
    const parsed = parseBody(OP_RESULTS["session.action"], { action });
    expect(parsed?.action).toMatchObject(action);
  });

  it("treats session.input and session.resize as side effects, so a lost answer is not executed no", () => {
    expect(SIDE_EFFECT_OPS.has("session.input")).toBe(true);
    expect(SIDE_EFFECT_OPS.has("session.resize")).toBe(true);
  });
});

describe("the worker's inventory", () => {
  it("drops the title, folder and state of a protected session", () => {
    const hide: Hide = { lane: name => name === "notes", worker: () => false, session: () => false };
    const event = redactEvent({
      t: "inventory", node: "pc",
      body: {
        panes: [], invVersion: 2,
        sessions: [{ sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", cwd: "/work/notes", state: "waiting", engine: "claude", pendingActions: 1, createdAt: "2026-11-28T00:00:00.000Z", account: "ada", model: "sonnet" }],
      },
    }, hide);
    if (event === null) throw new Error("the inventory was dropped");
    const body = event.body as { sessions?: Record<string, unknown>[] };
    const sessions = body.sessions ?? [];
    const row = sessions[0];
    expect(row).toMatchObject({ sessionId: SID, title: "", cwd: "", state: "" });
    expect(row && "account" in row).toBe(false);
    expect(row && "model" in row).toBe(false);
  });
});


describe("an offline node's session op", () => {
  it("answers node_offline", async () => {
    const fleet = await startTestFleet();
    const res = await client(fleet.config.socketPath).post("/v1/op", { node: "pc", op: "session.list", args: { as: { personId: "ada-lane" } } });
    expect(res?.body).toMatchObject({ ok: false, error: { code: "node_offline" } });
  });

  it("keeps sessions on the inventory a client reads when it connects", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions"] });
    const session = { sessionId: SID, laneId: `pc.session.${SID}`, title: "notes", engine: "claude", cwd: "/work/notes", state: "idle", pendingActions: 0, createdAt: "2026-11-28T00:00:00.000Z" };
    agent.send({ v: 1, t: "ev.inventory", invVersion: 2, panes: [], sessions: [session] });
    await vi.waitFor(() => expect(fleet.connections.latest("pc").inventory).toMatchObject({ sessions: [session] }));
  });
});

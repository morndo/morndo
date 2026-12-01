// Session lanes at the fleet (ADR-0046, D3, D4, D6–D8). The scripted agent is a peer of today's fleet, so a frame
// the fleet does not know closes the socket at once. These tests fail on that, or on POST /v1/op answering
// `unknown op`, before any wait of their own.
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { LIMITS } from "@morndo/protocol";
import { socketRequest } from "../src/adapters/socket-request.ts";
import { startTestFleet, type TestFleet } from "./helpers/fleet.ts";
import { health, validResult, type FakeAgent } from "./helpers/fake-agent.ts";
import { client } from "./helpers/socket-client.ts";
import { tempDir } from "./helpers/temp.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const ADA = "ada-lane";
const CAPS = ["sessions", "session.create", "session.list", "session.send", "session.item", "parts"];

type OpBody = { ok?: boolean; error?: { code?: string; executed?: string; message?: string }; result?: unknown };

async function post(fleet: TestFleet, body: unknown): Promise<OpBody> {
  const res = await client(fleet.config.socketPath).post("/v1/op", body);
  if (!res) throw new Error("the fleet did not answer POST /v1/op");
  return res.body as OpBody;
}

function frames(agent: FakeAgent): Record<string, unknown>[] {
  return [...agent.inbox, ...agent.refused].map(m => m as Record<string, unknown>);
}

function openSessions(socketPath: string): Promise<{ ws: WebSocket; received: Record<string, unknown>[]; send(msg: unknown): void; close(): void }> {
  const ws = new WebSocket(`ws+unix:${socketPath}:/v1/sessions`);
  const received: Record<string, unknown>[] = [];
  ws.on("message", raw => {
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
      received.push(JSON.parse(text) as Record<string, unknown>);
    } catch { /* a frame that is not JSON is the fleet's to refuse */ }
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("WS /v1/sessions did not open: no response")); }, 3000);
    const fail = (message: string) => { clearTimeout(timer); ws.terminate(); reject(new Error(message)); };
    ws.once("open", () => {
      clearTimeout(timer);
      resolve({ ws, received, send: msg => ws.send(JSON.stringify(msg)), close: () => ws.terminate() });
    });
    ws.once("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => fail(`WS /v1/sessions did not open: ${res.statusCode} ${Buffer.concat(chunks).toString("utf8")}`));
    });
    ws.on("error", () => {});
  });
}

describe("session ops on the fleet", () => {
  it("names parts on the welcome", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc");
    expect((agent.welcome as { caps?: string[] } | null)?.caps).toEqual(expect.arrayContaining(["parts"]));
  });

  it("routes a session op to a node whose hello names sessions and that op", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    agent.answer = req => req.op === "session.list"
      ? { ok: true, result: { sessions: [] } }
      : { ok: true, result: validResult(req.op, "pc") };
    const body = await post(fleet, { node: "pc", op: "session.list", args: { as: { personId: ADA } } });
    expect(body).toMatchObject({ ok: true });
    expect(agent.reqs.map(r => ({ op: r.op, args: r.args }))).toEqual([
      { op: "session.list", args: { as: { personId: ADA } } },
    ]);
  });

  it("refuses a session op with unknown_op when the hello does not name sessions", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["inventory.get"] });
    const body = await post(fleet, { node: "pc", op: "session.list", args: { as: { personId: ADA } } });
    expect(body).toMatchObject({ ok: false, error: { code: "unknown_op", executed: "no" } });
    expect(agent.reqs.filter(r => r.op === "session.list")).toHaveLength(0);
  });

  it("refuses a session op the hello does not name, even when it names sessions", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["sessions", "session.list"] });
    const body = await post(fleet, { node: "pc", op: "session.create", args: { as: { personId: ADA }, title: "notes", cwd: "/work/notes", engine: "claude" }, key: "hub:create" });
    expect(body).toMatchObject({ ok: false, error: { code: "unknown_op", executed: "no" } });
    expect(agent.reqs.filter(r => r.op === "session.create")).toHaveLength(0);
  });

  it("refuses a session title a tmux lane already has", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    agent.inventory([{ workerId: "pc.3fa2c1d0.1", window: "notes", cwd: "/work/notes", status: "idle", pid: 4 }]);
    await vi.waitFor(() => expect(fleet.lanes.list().some(l => l.name === "notes")).toBe(true));
    const body = await post(fleet, { node: "pc", op: "session.create", args: { as: { personId: ADA }, title: "notes", cwd: "/work/notes", engine: "claude" }, key: "hub:taken" });
    expect(body).toMatchObject({ ok: false, error: { code: "name_taken", executed: "no" } });
    expect(agent.reqs.filter(r => r.op === "session.create")).toHaveLength(0);
  });

  it("refuses a session title another session lane already has", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    agent.send({
      v: 1, t: "ev.inventory", invVersion: 2, panes: [],
      sessions: [{
        sessionId: SID, laneId: `pc.session.${SID}`, title: "diary", engine: "claude", cwd: "/work/diary",
        state: "idle", pendingActions: 0, createdAt: "2026-11-28T12:00:00.000Z",
      }],
    });
    const end = Date.now() + 300;
    while (Date.now() < end && !fleet.lanes.list().some(l => l.name === "diary")) await delay(20);
    const body = await post(fleet, { node: "pc", op: "session.create", args: { as: { personId: ADA }, title: "diary", cwd: "/work/other", engine: "claude" }, key: "hub:diary" });
    expect(body).toMatchObject({ ok: false, error: { code: "name_taken", executed: "no" } });
    expect(agent.reqs.filter(r => r.op === "session.create")).toHaveLength(0);
  });

  it("refuses a session title that is empty, too long, or has a control character, and does not call it an unknown op", async () => {
    const fleet = await startTestFleet();
    await fleet.online("pc", { caps: CAPS });
    for (const title of ["", "n".repeat(201), "a\u0001b"]) {
      const body = await post(fleet, { node: "pc", op: "session.create", args: { as: { personId: ADA }, title, cwd: "/work/notes", engine: "claude" }, key: `hub:title-${title.length}` });
      expect(body.error?.code).toBe("bad_args");
      expect(body.error?.message?.includes("unknown op")).toBe(false);
    }
  });

  it("refuses a session.send whose frame would exceed the budget, and does not send it", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const body = await post(fleet, {
      node: "pc", op: "session.send", key: "hub:big",
      args: { as: { personId: ADA }, sessionId: SID, text: "x".repeat(600_000) },
    });
    expect(body).toMatchObject({ ok: false, error: { code: "too_large", executed: "no" } });
    expect(agent.reqs.filter(r => r.op === "session.send")).toHaveLength(0);
    expect(Buffer.byteLength(JSON.stringify({ text: "x".repeat(600_000) }))).toBeGreaterThan(LIMITS.maxMessageBytes);
  });

  it("keeps ev.session outside the inventory and health rate limit", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    agent.send({ v: 1, t: "ev.session", subId: "sub-1", seq: 1, event: { type: "state", state: "idle" } });
    const closed = await Promise.race([agent.closed.then(c => c.code), delay(1000).then(() => null)]);
    expect(closed).toBeNull();
    for (let seq = 2; seq <= 70; seq++) agent.send({ v: 1, t: "ev.session", subId: "sub-1", seq, event: { type: "state", state: "idle" } });
    const after = await Promise.race([agent.closed.then(c => c.code), delay(200).then(() => null)]);
    expect(after).toBeNull();
  });

  it("reassembles part frames in order and accepts another frame between them", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["parts"] });
    const text = JSON.stringify({ v: 1, t: "ev.health", health: health() });
    const mid = Math.floor(text.length / 2);
    agent.send({ v: 1, t: "part", id: "m1", n: 0, of: 2, data: text.slice(0, mid) });
    await Promise.race([agent.closed, delay(100)]);
    expect(agent.open).toBe(true);
    agent.health();
    agent.send({ v: 1, t: "part", id: "m1", n: 1, of: 2, data: text.slice(mid) });
    await delay(100);
    expect(agent.open).toBe(true);
  });

  it("closes 1008 when a part arrives out of order", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["parts"] });
    agent.send({ v: 1, t: "part", id: "m1", n: 1, of: 2, data: "x" });
    const closed = await agent.closed;
    expect(closed.code).toBe(1008);
  });

  it("closes 1008 when reassembled parts exceed 32 MiB", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: ["parts"] });
    agent.send({ v: 1, t: "part", id: "m-big", n: 0, of: 200, data: "x" });
    await Promise.race([agent.closed, delay(100)]);
    expect(agent.open).toBe(true);
    const slice = "x".repeat(400_000);
    let bytes = 1;
    for (let n = 1; bytes <= (32 << 20) && agent.open; n++) {
      agent.send({ v: 1, t: "part", id: "m-big", n, of: 200, data: slice });
      bytes += slice.length;
    }
    expect((await agent.closed).code).toBe(1008);
  });

  it("answers timeout when part frames of a response do not finish within 30s", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: [...CAPS] });
    agent.answer = () => "never";
    const pending = socketRequest(fleet.config.socketPath, "POST", "/v1/op", {
      node: "pc", op: "session.item", key: "hub:item", timeoutMs: 60_000,
      args: { as: { personId: ADA }, sessionId: SID, itemId: "item-1" },
    }, 45_000);
    const early = await Promise.race([
      pending.then(r => ({ via: "http" as const, body: r?.body })),
      agent.next(m => (m.t === "req" && m.op === "session.item" ? m : undefined), 500).then(m => ({ via: "req" as const, id: m && "id" in m ? m.id : "" })),
    ]);
    expect(early.via).toBe("req");
    if (early.via !== "req") return;
    agent.send({ v: 1, t: "part", id: early.id, n: 0, of: 2, data: "{" });
    await delay(100);
    expect(agent.open).toBe(true);
    const answered = await pending;
    expect(answered?.body).toMatchObject({ ok: false, error: { code: "timeout" } });
  }, 50_000);
});

describe("the session subscription socket", () => {
  it("fans one node subscription out to every client subscribed to that session", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const a = await openSessions(fleet.config.socketPath);
    const b = await openSessions(fleet.config.socketPath);
    a.send({ t: "sub", node: "pc", sessionId: SID });
    b.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub" && m.sessionId === SID);
      if (!sub) await delay(20);
    }
    expect(sub, "the fleet did not send session.sub").toMatchObject({ t: "session.sub", sessionId: SID });
    expect(frames(agent).filter(m => m.t === "session.sub" && m.sessionId === SID)).toHaveLength(1);
    const subId = String(sub?.subId);
    agent.send({ v: 1, t: "ev.session.snapshot", subId, snapshot: { title: "notes" } });
    agent.send({ v: 1, t: "ev.session", subId, seq: 1, event: { type: "state", state: "running" } });
    const seen = async (sock: { received: Record<string, unknown>[] }) => {
      const until = Date.now() + 2000;
      while (Date.now() < until && !sock.received.some(m => m.t === "ev" && m.seq === 1)) await delay(20);
    };
    await seen(a);
    await seen(b);
    expect(a.received.filter(m => m.t === "ev").map(m => m.seq)).toEqual([1]);
    expect(b.received.filter(m => m.t === "ev").map(m => m.seq)).toEqual([1]);
    a.close();
    b.close();
  });

  // Hub relay round 05's ruling: the daemon's time for each event reaches every client, live and in a joiner's replay.
  it("passes each event's daemon time to its clients, and to a joiner caught up from the ring", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const a = await openSessions(fleet.config.socketPath);
    a.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub" && m.sessionId === SID);
      if (!sub) await delay(20);
    }
    const subId = String(sub?.subId);
    const at = "2026-11-29T06:12:30.123Z";
    agent.send({ v: 1, t: "ev.session.snapshot", subId, snapshot: { session: { lastSeq: 0 } } });
    agent.send({ v: 1, t: "ev.session", subId, seq: 1, event: { type: "state", state: "running" }, at });
    agent.send({ v: 1, t: "ev.session", subId, seq: 2, event: { type: "state", state: "idle" } });
    const until = Date.now() + 2000;
    while (Date.now() < until && !a.received.some(m => m.t === "ev" && m.seq === 2)) await delay(20);
    const b = await openSessions(fleet.config.socketPath);
    b.send({ t: "sub", node: "pc", sessionId: SID, fromSeq: 1 });
    const later = Date.now() + 2000;
    while (Date.now() < later && !b.received.some(m => m.t === "ev" && m.seq === 2)) await delay(20);
    const times = (sock: { received: Record<string, unknown>[] }) => sock.received.filter(m => m.t === "ev").map(m => ({ seq: m.seq, at: m.at ?? null }));
    expect({ live: times(a), joiner: times(b) }).toEqual({
      live: [{ seq: 1, at }, { seq: 2, at: null }],
      joiner: [{ seq: 1, at }, { seq: 2, at: null }],
    });
    a.close();
    b.close();
  });

  it("grants the node more credit as its clients drain", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const sock = await openSessions(fleet.config.socketPath);
    sock.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub");
      if (!sub) await delay(20);
    }
    const credit = Number(sub?.credit);
    expect(credit).toBeGreaterThan(0);
    expect(credit).toBeLessThanOrEqual(32);
    for (let seq = 1; seq <= credit; seq++) agent.send({ v: 1, t: "ev.session", subId: sub?.subId, seq, event: { type: "state", state: "idle" } });
    const until = Date.now() + 2000;
    while (Date.now() < until && sock.received.filter(m => m.t === "ev").length < credit) await delay(20);
    expect(sock.received.filter(m => m.t === "ev")).toHaveLength(credit);
    const credited = frames(agent).some(m => m.t === "session.credit");
    expect(credited).toBe(true);
    sock.close();
  });

  it("ends a client with more than 8 MiB buffered and keeps granting credit to the others", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const fast = await openSessions(fleet.config.socketPath);
    const slow = await openSessions(fleet.config.socketPath);
    fast.send({ t: "sub", node: "pc", sessionId: SID });
    slow.send({ t: "sub", node: "pc", sessionId: SID });
    const joined = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < joined && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub");
      if (!sub) await delay(20);
    }
    // Stop the slow client at the TCP socket. ws.pause() would only set this process's isPaused flag, which
    // production never sees; the fleet has to notice the bytes it cannot write.
    const paused = (slow.ws as WebSocket & { _socket?: Socket })._socket;
    if (!paused) throw new Error("the session socket has no underlying socket");
    paused.pause();
    const pad = "z".repeat(64 * 1024);
    const granted = () => frames(agent).filter(m => m.t === "session.credit").reduce((n, m) => n + Number(m.n ?? 0), 0);
    const evs = (sock: { received: Record<string, unknown>[] }) => sock.received.filter(m => m.t === "ev");
    let budget = Number(sub?.credit ?? 0);
    let seq = 0;
    const target = 160;
    const until = Date.now() + 12000;
    while (Date.now() < until && seq < target) {
      if (seq >= budget) {
        const have = granted();
        while (Date.now() < until && (evs(fast).length < seq || granted() === have)) await delay(10);
        if (granted() === have) break;
        budget += granted() - have;
      }
      seq += 1;
      agent.send({ v: 1, t: "ev.session", subId: sub?.subId, seq, event: { type: "note", text: pad } });
    }
    await delay(250);
    paused.resume();
    const saw = Date.now() + 2000;
    while (Date.now() < saw && !slow.received.some(m => m.t === "end" && m.reason === "resync")) await delay(20);
    expect(slow.received.filter(m => m.t === "end")).toEqual([expect.objectContaining({ t: "end", reason: "resync" })]);
    const caught = Date.now() + 2000;
    while (Date.now() < caught && evs(fast).length < seq) await delay(20);
    expect(evs(fast).map(m => m.seq)).toEqual(Array.from({ length: seq }, (_, i) => i + 1));
    expect(frames(agent).some(m => m.t === "session.credit")).toBe(true);
    fast.close();
    slow.close();
  });

  it("resubscribes from the last delivered seq plus one and drops a duplicate", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const sock = await openSessions(fleet.config.socketPath);
    sock.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub");
      if (!sub) await delay(20);
    }
    const subId = sub?.subId;
    for (const seq of [1, 2, 3]) agent.send({ v: 1, t: "ev.session", subId, seq, event: { type: "state", state: "running" } });
    await delay(200);
    agent.terminate();
    const again = await agent.connect({ caps: CAPS });
    expect(again.ok).toBe(true);
    const resubEnd = Date.now() + 2000;
    let resub: Record<string, unknown> | undefined;
    while (Date.now() < resubEnd && !resub) {
      resub = frames(agent).find(m => m.t === "session.sub" && m.fromSeq !== undefined);
      if (!resub) await delay(20);
    }
    expect(resub).toMatchObject({ t: "session.sub", sessionId: SID, fromSeq: 4 });
    agent.send({ v: 1, t: "ev.session", subId: resub?.subId, seq: 3, event: { type: "state", state: "running" } });
    agent.send({ v: 1, t: "ev.session", subId: resub?.subId, seq: 4, event: { type: "state", state: "idle" } });
    await delay(200);
    expect(sock.received.filter(m => m.t === "ev").map(m => m.seq)).toEqual([1, 2, 3, 4]);
    sock.close();
  });

  it("ends only the subscription when a node sends a session event past the credit it was granted", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const sock = await openSessions(fleet.config.socketPath);
    sock.send({ t: "sub", node: "pc", sessionId: SID });
    const end = Date.now() + 2000;
    let sub: Record<string, unknown> | undefined;
    while (Date.now() < end && !sub) {
      sub = frames(agent).find(m => m.t === "session.sub");
      if (!sub) await delay(20);
    }
    const credit = Number(sub?.credit);
    expect(credit).toBeGreaterThan(0);
    // The client is not given a turn to read, and each event is too big for the socket to absorb, so nothing
    // drains and the grant on session.sub is the only one the node holds.
    const pad = "z".repeat(96 * 1024);
    for (let seq = 1; seq <= credit; seq++) {
      agent.send({ v: 1, t: "ev.session", subId: sub?.subId, seq, event: { type: "note", text: pad } });
    }
    agent.send({ v: 1, t: "ev.session", subId: sub?.subId, seq: credit + 1, event: { type: "state", state: "idle" } });
    await vi.waitFor(() => expect(sock.received).toContainEqual({ t: "end", node: "pc", sessionId: SID, reason: "resync" }));
    expect(agent.open).toBe(true);
    sock.close();
  });

  it("accepts a live event before a snapshot and keeps other subscriptions open after a duplicate snapshot", async () => {
    const fleet = await startTestFleet();
    const agent = await fleet.online("pc", { caps: CAPS });
    const sock = await openSessions(fleet.config.socketPath);
    try {
      const other = "another-session";
      for (const sessionId of [SID, other]) sock.send({ t: "sub", node: "pc", sessionId });
      const subId = async (sessionId: string) => await vi.waitFor(() => {
        const sub = frames(agent).find(m => m.t === "session.sub" && m.sessionId === sessionId);
        expect(sub).toBeDefined();
        return String(sub?.subId);
      });
      const first = await subId(SID);
      const second = await subId(other);
      const push = (id: string, seq: number) => agent.send({ v: 1, t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } });
      const snapshot = { v: 1, t: "ev.session.snapshot", subId: first, snapshot: { session: { lastSeq: 2 } } };
      push(first, 1);
      agent.send(snapshot);
      push(first, 2);
      push(first, 3);
      await vi.waitFor(() => expect(sock.received.filter(m => m.sessionId === SID).map(m => m.seq ?? m.t)).toEqual([1, "snapshot", 3]));
      agent.send(snapshot);
      push(second, 1);
      await vi.waitFor(() => expect(sock.received).toEqual(expect.arrayContaining([
        { t: "end", node: "pc", sessionId: SID, reason: "resync" },
        expect.objectContaining({ t: "ev", sessionId: other, seq: 1 }),
      ])));
      expect(agent.open).toBe(true);
    } finally {
      sock.close();
    }
  });
});

describe("the worker socket", () => {
  async function workerFleet() {
    const dir = tempDir();
    const workerPath = join(dir, "s", "w.sock");
    const fleet = await startTestFleet({ dir, config: { workerSocket: { path: workerPath, startNodes: ["pc"] } } });
    const agent = await fleet.online("pc", { caps: CAPS });
    return { fleet, agent, workerPath };
  }

  it("refuses a session op on the worker socket and still routes it on the owner socket", async () => {
    const { fleet, agent, workerPath } = await workerFleet();
    const worker = client(workerPath);
    const refused = await worker.post("/v1/op", { node: "pc", op: "session.list", args: { as: { personId: ADA } } });
    expect(refused?.body).toMatchObject({ ok: false, error: { code: "not_allowed", executed: "no", message: expect.stringContaining("worker socket") } });
    expect(agent.reqs.filter(r => r.op === "session.list")).toHaveLength(0);
    agent.answer = req => req.op === "session.list" ? { ok: true, result: { sessions: [] } } : { ok: true, result: validResult(req.op, "pc") };
    const owner = await post(fleet, { node: "pc", op: "session.list", args: { as: { personId: ADA } } });
    expect(owner).toMatchObject({ ok: true });
  });

  it("refuses /v1/sessions on the worker socket", async () => {
    const { workerPath } = await workerFleet();
    await expect(openSessions(workerPath)).rejects.toThrow(/worker socket/);
  });
});

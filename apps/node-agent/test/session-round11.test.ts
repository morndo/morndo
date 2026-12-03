// The last review: the turn-end hook carries the status line, a replay is skipped by seq, a credit does not
// revive an ended subscription, a session the daemon no longer has ends with removed, a daemon that stops
// answering does not hold the inventory, live sessions are capped, and policy gates session data.
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, Health } from "@morndo/protocol";
import { EventLoops } from "../src/events.ts";
import type { Inventory } from "../src/ops/inventory.ts";
import { SessionDaemon, sessionsPermitted } from "../src/sessions/daemon.ts";
import { claudeStubPath } from "./helpers.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };
const CTX = { ready: (): null => null, remainingMs: () => 4000 };

type Rpc = { id: number; method: string; params: Record<string, unknown>; socket: Socket };

const dirs: string[] = [];
const stops: (() => Promise<void>)[] = [];
const saved = process.env.MORNDO_SESSIOND_SOCKET;
const savedPath = process.env.PATH;
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.MORNDO_SESSIOND_SOCKET;
  else process.env.MORNDO_SESSIOND_SOCKET = saved;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "s11-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

function reply(socket: Socket, id: number, result: unknown): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function refuse(socket: Socket, id: number, code: number, message: string): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function notify(socket: Socket, method: string, params: unknown): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

function scripted(on: (call: Rpc) => void): Promise<{ path: string; named(name: string): Socket | undefined; close(): Promise<void> }> {
  const dir = scratch();
  const path = join(dir, "sessiond.sock");
  const names = new Map<Socket, string>();
  const server = createServer(socket => {
    socket.on("error", () => {});
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      let nl = buf.indexOf(0x0a);
      while (nl >= 0) {
        const line = buf.subarray(0, nl).toString("utf8");
        buf = buf.subarray(nl + 1);
        nl = buf.indexOf(0x0a);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown };
        const params = msg.params && typeof msg.params === "object" ? msg.params as Record<string, unknown> : {};
        const id = typeof msg.id === "number" ? msg.id : null;
        if (msg.method === "initialize" && id !== null) {
          const client = params.client && typeof params.client === "object" ? params.client as { name?: unknown } : {};
          if (typeof client.name === "string") names.set(socket, client.name);
          reply(socket, id, { protocolVersion: "1.3.0", server: { version: "9.9.9" } });
          continue;
        }
        if (id === null || typeof msg.method !== "string") continue;
        on({ id, method: msg.method, params, socket });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({
      path,
      named: name => [...names.entries()].find(([, n]) => n === name)?.[0],
      close: () => new Promise(r => server.close(() => r())),
    }));
  });
}

function daemonAt(path: string, extra: { protected?: string[]; reads?: boolean } = {}): SessionDaemon {
  process.env.MORNDO_SESSIOND_SOCKET = path;
  const home = scratch();
  process.env.PATH = claudeStubPath(join(home, "bin"));
  const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(home, "state"), log: { warn() {} }, ...extra });
  stops.push(async () => { daemon.stop(); });
  return daemon;
}

async function connected(daemon: SessionDaemon): Promise<void> {
  daemon.watch();
  await until(() => daemon.health()?.state === "up");
}

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(15);
  }
  throw new Error("timed out");
}

const summary = (id: string, extra: Record<string, unknown> = {}) => ({
  sessionId: id, title: "notes", engine: "claude", cwd: "/work/notes", state: "idle", pendingActions: 0,
  createdAt: "2026-11-28T12:00:00.000Z", ...extra,
});

describe("a session lane's turn end", () => {
  it("spools the status line, the first line and the session id, including a non-ASCII result", async () => {
    const hooks: { path: string; body: unknown }[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: summary(SID) } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({
      spool: { append: e => { hooks.push({ path: e.path, body: e.body }); return { ok: true, seq: hooks.length }; } },
      kick: () => {}, emit: () => {}, pulse: () => {}, now: () => 1,
    });
    await connected(daemon);
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    const result = "STATUS: DONE — 完了";
    notify(sock, "session.event", { sessionId: SID, seq: 1, event: { type: "turn.completed", result } });
    await until(() => hooks.length > 0);
    expect(hooks).toEqual([{
      path: "/hook/stop",
      body: { last_assistant_message: result, session_id: SID, sessionLane: true },
    }]);
  });
});

describe("lane events across a resubscribe", () => {
  it("counts an open action once when a live event arrives before the replay floor is known", async () => {
    const hooks: { path: string; body: unknown }[] = [];
    let pending: Rpc | undefined;
    const rig = await scripted(call => {
      if (call.method === "session.get") { pending = call; return; }
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "replay", nextSeq: 1 });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({
      spool: { append: e => { hooks.push({ path: e.path, body: e.body }); return { ok: true, seq: hooks.length }; } },
      kick: () => {}, emit: () => {}, pulse: () => {}, now: () => 1,
    });
    const sub = { v: 1 as const, t: "session.sub" as const, subId: "sub-1", sessionId: SID, credit: 8, fromSeq: 1 };
    const subscribed = daemon.onFleet(sub);
    await until(() => pending !== undefined);
    const get = pending;
    if (!get) return;
    notify(get.socket, "session.event", { sessionId: SID, seq: 1, event: { type: "action.requested" } });
    for (let seq = 2; seq <= 2002; seq++) {
      notify(get.socket, "session.event", { sessionId: SID, seq, event: { type: "note", text: "x" } });
    }
    reply(get.socket, get.id, { session: summary(SID, { lastSeq: 2003 }) });
    await subscribed;
    notify(get.socket, "session.event", { sessionId: SID, seq: 1, event: { type: "action.requested" } });
    notify(get.socket, "session.event", { sessionId: SID, seq: 2004, event: { type: "action.resolved" } });
    await until(() => hooks.some(h => h.path === "/lane" && (h.body as { event?: string }).event === "answered"));
    const needs = hooks.filter(h => h.path === "/lane" && (h.body as { event?: string }).event === "needs_input");
    const answered = hooks.filter(h => h.path === "/lane" && (h.body as { event?: string }).event === "answered");
    expect(needs).toHaveLength(1);
    expect(answered).toHaveLength(1);
  });
});

describe("a credit for an ended subscription", () => {
  it("does not revive it, so the new link still subscribes", async () => {
    const subscribed: Socket[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: [summary(SID)] });
      else if (call.method === "session.subscribe") {
        subscribed.push(call.socket);
        reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: { lastSeq: 0, pendingActions: 0 } } });
      } else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    await connected(daemon);
    await daemon.summaries();
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8 });
    await until(() => subscribed.length >= 1);
    const first = rig.named("morndo-node");
    if (!first) throw new Error("no node link");
    first.destroy();
    await until(() => daemon.health()?.state === "down");
    await daemon.onFleet({ v: 1, t: "session.credit", subId: "sub-1", n: 8 });
    await until(() => daemon.health()?.state === "up", 3000);
    const before = subscribed.length;
    await daemon.summaries();
    await until(() => subscribed.length > before);
    expect(subscribed.length).toBeGreaterThan(before);
  });
});

describe("a session the daemon no longer has", () => {
  it("ends the subscription with removed", async () => {
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") refuse(call.socket, call.id, -32001, "no such session");
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    const ends: AgentMessage[] = [];
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { ends.push(m); }, pulse: () => {}, now: () => 1 });
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8 });
    await until(() => ends.some(m => m.t === "ev.session.end"));
    expect(ends.filter(m => m.t === "ev.session.end")).toEqual([
      expect.objectContaining({ t: "ev.session.end", subId: "sub-1", reason: "removed" }),
    ]);
  });
});

describe("a daemon that stops answering", () => {
  it("sends the inventory on time, with the last sessions marked stuck", async () => {
    let lists = 0;
    const rig = await scripted(call => {
      if (call.method === "session.list") {
        lists += 1;
        if (lists === 1) reply(call.socket, call.id, { sessions: [summary(SID, { title: "notes" })] });
        return;
      }
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: summary(SID) } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    await connected(daemon);
    const first = await daemon.summaries();
    expect(first.map(r => r.sessionId)).toEqual([SID]);
    const started = Date.now();
    const second = await daemon.summaries();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(daemon.health()).toMatchObject({ state: "stuck" });
    expect(second).toEqual([expect.objectContaining({ sessionId: SID, state: "stuck" })]);
    const frames: AgentMessage[] = [];
    const loops = new EventLoops({
      inventory: { refresh: async () => ({ invVersion: 4, stamp: null, panes: [{ window: "builder" }], lanes: [], rows: [] }) } as unknown as Inventory,
      send: m => { frames.push(m); return true; },
      health: async () => ({ sessiond: daemon.health() }) as Health,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      pollMs: 50,
      sessions: async () => {
        const sessions = await daemon.summaries();
        const omitted = daemon.sessionsOmitted();
        return omitted > 0 ? { sessions, omitted } : sessions;
      },
    });
    stops.push(async () => { loops.stop(); });
    loops.online();
    await until(() => frames.some(m => m.t === "ev.inventory"), 2000);
    const inventory = frames.find(m => m.t === "ev.inventory");
    expect(inventory).toMatchObject({ t: "ev.inventory", panes: [{ window: "builder" }] });
    if (inventory?.t === "ev.inventory") {
      expect(inventory.sessions).toEqual([expect.objectContaining({ state: "stuck" })]);
    }
  });
});

describe("the inventory of live sessions", () => {
  it("lists sessions that have not ended, newest activity first, and says how many it left out", async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 1200; i++) {
      const id = `sess-${String(i).padStart(4, "0")}`;
      rows.push(summary(id, {
        title: i % 2 === 0 ? "notes" : "build",
        cwd: `/${"n".repeat(180)}`,
        state: i < 3 ? "exited" : "idle",
        createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
      }));
    }
    const rig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: rows });
      else if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: { lastSeq: 0 } } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: () => {}, pulse: () => {}, now: () => Date.parse("2026-11-29T00:00:00.000Z") });
    await connected(daemon);
    const listed = await daemon.summaries();
    expect(listed.some(r => r.state === "exited" || r.state === "failed")).toBe(false);
    expect(daemon.sessionsOmitted()).toBeGreaterThan(0);
    expect(listed.length + daemon.sessionsOmitted()).toBe(1197);
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    const quiet = listed[listed.length - 1];
    if (!quiet) throw new Error("no row");
    notify(sock, "session.event", { sessionId: quiet.sessionId, seq: 1, event: { type: "note" } });
    await delay(20);
    const again = await daemon.summaries();
    expect(again[0]?.sessionId).toBe(quiet.sessionId);
    const frames: AgentMessage[] = [];
    const loops = new EventLoops({
      inventory: { refresh: async () => ({ invVersion: 1, stamp: null, panes: [], lanes: [], rows: [] }) } as unknown as Inventory,
      send: m => { frames.push(m); return true; },
      health: async () => ({}) as Health,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      sessions: async () => ({ sessions: again, omitted: daemon.sessionsOmitted() }),
    });
    loops.online();
    await until(() => frames.some(m => m.t === "ev.inventory"));
    const inventory = frames.find(m => m.t === "ev.inventory");
    if (inventory?.t !== "ev.inventory") throw new Error("no inventory");
    expect(inventory.sessionsOmitted).toBe(daemon.sessionsOmitted());
    loops.stop();
  });
});

describe("policy around session data", () => {
  it("treats session reads as the gate, and protects stop, remove, setModel and setPermissionMode", async () => {
    expect(sessionsPermitted(["session.send"])).toBe(false);
    expect(sessionsPermitted(["session.list"])).toBe(true);
    expect(sessionsPermitted([])).toBe(false);
    const rig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: [summary(SID, { title: "manager" }), summary("sess-open", { title: "notes" })] });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const quiet = daemonAt(rig.path, { reads: false });
    expect(await quiet.summaries()).toEqual([]);
    const ends: AgentMessage[] = [];
    quiet.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { ends.push(m); }, pulse: () => {}, now: () => 1 });
    await quiet.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8 });
    expect(ends).toEqual([]);
    const heldRig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: [summary(SID, { title: "manager" })] });
      else reply(call.socket, call.id, { ok: true, session: summary(SID, { title: "manager" }) });
    });
    stops.push(() => heldRig.close());
    const held = daemonAt(heldRig.path, { protected: ["manager"] });
    const list = held.ops()["session.list"];
    if (!list || list.kind !== "read") throw new Error("session.list");
    await list.run({ as: AS });
    const stop = held.ops()["session.stop"];
    const remove = held.ops()["session.remove"];
    const model = held.ops()["session.setModel"];
    const mode = held.ops()["session.setPermissionMode"];
    if (!stop || stop.kind !== "effect" || !remove || remove.kind !== "effect" || !model || model.kind !== "effect" || !mode || mode.kind !== "effect") throw new Error("effect");
    const denied = await stop.run({ as: AS, sessionId: SID }, CTX);
    expect(denied).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(await remove.run({ as: AS, sessionId: SID }, CTX)).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(await model.run({ as: AS, sessionId: SID, model: "sonnet-test" }, CTX)).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(await mode.run({ as: AS, sessionId: SID, mode: "default" }, CTX)).toMatchObject({ ok: false, error: { code: "denied" } });
  });
});

// Hub relay R5a: a session the person stopped stays a lane, exited and restartable, until it is removed. The inventory
// lists live sessions first, then the ones that ended, most recent first, within its frame cap; a removed one never.
describe("the inventory of ended sessions", () => {
  it("lists an ended session after the live ones, and a removed one no more", async () => {
    const LIVE = "sess-live";
    const DONE = "sess-done";
    const FAILED = "sess-failed";
    let rows = [
      summary(DONE, { title: "done", state: "exited", createdAt: "2026-11-28T13:00:00.000Z" }),
      summary(LIVE, { title: "live", state: "idle", createdAt: "2026-11-28T11:00:00.000Z" }),
      summary(FAILED, { title: "failed", state: "failed", createdAt: "2026-11-28T12:00:00.000Z" }),
    ];
    const rig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: rows });
      else if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: { lastSeq: 0 } } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    const ends: AgentMessage[] = [];
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { ends.push(m); }, pulse: () => {}, now: () => 1 });
    await connected(daemon);
    const listed = await daemon.summaries();
    expect(listed.map(r => [r.sessionId, r.state])).toEqual([[LIVE, "idle"], [DONE, "exited"], [FAILED, "failed"]]);
    expect(daemon.sessionsOmitted()).toBe(0);
    // A client follows the exited lane (the hub's relay). Removing the session ends that subscription, and the
    // session leaves the inventory.
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-done", sessionId: DONE, credit: 8 });
    await until(() => ends.some(m => m.t === "ev.session.snapshot"));
    rows = rows.filter(r => r.sessionId !== DONE);
    const after = await daemon.summaries();
    expect(after.map(r => r.sessionId)).toEqual([LIVE, FAILED]);
    expect(ends.filter(m => m.t === "ev.session.end")).toEqual([
      expect.objectContaining({ t: "ev.session.end", subId: "sub-done", reason: "removed" }),
    ]);
  });

  it("keeps a live session ahead of an ended one when only one fits", async () => {
    const rows: Record<string, unknown>[] = [];
    // Each row is about 1.1 KB, so about 180 fit the cap: the 400 live ones fill it, and no ended one is listed.
    for (let i = 0; i < 400; i++) rows.push(summary(`live-${i}`, { title: "live", cwd: `/${"l".repeat(900)}`, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
    rows.push(summary("ended-new", { title: "ended", state: "exited", cwd: `/${"e".repeat(900)}`, createdAt: new Date(Date.UTC(2027, 0, 1)).toISOString() }));
    const rig = await scripted(call => {
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: rows });
      else if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: { lastSeq: 0 } } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    await connected(daemon);
    const listed = await daemon.summaries();
    expect(listed.some(r => r.sessionId === "ended-new")).toBe(false);
    expect(listed.every(r => r.state === "idle")).toBe(true);
    // What was left out is the live sessions that did not fit; an ended one past the cap is no longer recent.
    expect(listed.length + daemon.sessionsOmitted()).toBe(400);
  });
});

// Hub relay round 05's ruling: the daemon's time for each event goes to the fleet with the event.
describe("an event's time", () => {
  it("passes the daemon's time on with each event, and none that does not read as a time", async () => {
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: { lastSeq: 0 } } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    const sent: AgentMessage[] = [];
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { sent.push(m); }, pulse: () => {}, now: () => 1 });
    await connected(daemon);
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8 });
    await until(() => sent.some(m => m.t === "ev.session.snapshot"));
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    const at = "2026-11-29T06:12:30.123Z";
    notify(sock, "session.event", { sessionId: SID, seq: 1, at, event: { type: "state", state: "running" } });
    notify(sock, "session.event", { sessionId: SID, seq: 2, at: "not a time", event: { type: "state", state: "idle" } });
    await until(() => sent.filter(m => m.t === "ev.session").length === 2);
    const events = sent.flatMap(m => (m.t === "ev.session" ? [{ seq: m.seq, at: m.at ?? null, has: "at" in m }] : []));
    expect(events).toEqual([{ seq: 1, at, has: true }, { seq: 2, at: null, has: false }]);
  });
});

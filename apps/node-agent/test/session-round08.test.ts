// The second review: a character split across reads, a replay that must not report a past turn, two open
// requests, a model the frame cannot carry, a login shell, and a session the daemon removes.
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { LIMITS, type AgentMessage, type OpArgs } from "@morndo/protocol";
import { ALL_OPS } from "../src/config.ts";
import { openAgentDb, type AgentDb } from "../src/db/open.ts";
import { DoneKeys } from "../src/ops/done-keys.ts";
import { OpExecutor, type OpTable } from "../src/ops/executor.ts";
import { SessionDaemon } from "../src/sessions/daemon.ts";
import { captureLog, claudeStubPath, tempHome } from "./helpers.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };

type Rpc = { id: number; method: string; params: Record<string, unknown>; socket: Socket };

const dirs: string[] = [];
const stops: (() => Promise<void>)[] = [];
const saved = {
  socket: process.env.MORNDO_SESSIOND_SOCKET,
  shell: process.env.SHELL,
  path: process.env.PATH,
};
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (saved.socket === undefined) delete process.env.MORNDO_SESSIOND_SOCKET;
  else process.env.MORNDO_SESSIOND_SOCKET = saved.socket;
  if (saved.shell === undefined) delete process.env.SHELL;
  else process.env.SHELL = saved.shell;
  if (saved.path === undefined) delete process.env.PATH;
  else process.env.PATH = saved.path;
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "s8-")));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

const CTX = { ready: (): null => null, remainingMs: () => 4000 };

function op<O extends "session.list" | "session.item" | "session.create" | "session.remove">(daemon: SessionDaemon, name: O) {
  const entry = daemon.ops()[name];
  if (!entry) throw new Error(`${name} is not on this node`);
  return entry;
}

function reply(socket: Socket, id: number, result: unknown): void {
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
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

function daemonAt(path: string): SessionDaemon {
  process.env.MORNDO_SESSIOND_SOCKET = path;
  const home = scratch();
  process.env.PATH = claudeStubPath(join(home, "bin"));
  const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(home, "state"), log: { warn() {} } });
  stops.push(async () => { daemon.stop(); });
  return daemon;
}

async function until(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(15);
  }
  throw new Error("timed out");
}

const summary = (extra: Record<string, unknown> = {}) => ({
  sessionId: SID, title: "notes", engine: "claude", cwd: "/work/notes", state: "idle", pendingActions: 0,
  createdAt: "2026-11-28T12:00:00.000Z", ...extra,
});

describe("a daemon line split inside a character", () => {
  it("delivers the whole item when umlauts, quotes and an emoji are cut across reads", async () => {
    const unit = "ä“😀";
    const text = unit.repeat(75_000);
    expect(Buffer.byteLength(text)).toBeGreaterThan(600_000);
    let item: Rpc | undefined;
    const rig = await scripted(call => {
      if (call.method === "session.item") item = call;
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    const itemOp = op(daemon, "session.item");
    if (itemOp.kind !== "read") throw new Error("session.item");
    const pending = itemOp.run({ as: AS, sessionId: SID, itemId: "item-1" });
    await until(() => item !== undefined);
    const call = item;
    if (!call) return;
    const line = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { item: { itemId: "item-1", kind: "user", text } } })}\n`);
    let cut = 1;
    for (let i = 0; i < line.length - 3; i++) if (line[i] === 0xf0 && line[i + 1] === 0x9f) { cut = i + 1; break; }
    expect(line[cut - 1]).toBe(0xf0);
    call.socket.write(line.subarray(0, cut));
    await delay(30);
    call.socket.write(line.subarray(cut));
    const result = await pending;
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const body = result.result.item as { text?: string };
    expect(body.text).toBe(text);
  });
});

describe("one session field cannot sink the inventory", () => {
  it("cuts a model the frame cannot carry, and keeps the account and the wait the daemon named", async () => {
    const model = `${"m".repeat(140)}\u0001${"m".repeat(20)}`;
    const waiting = "w".repeat(250);
    const rig = await scripted(call => {
      if (call.method === "session.create") reply(call.socket, call.id, { session: summary() });
      else if (call.method === "session.list") reply(call.socket, call.id, { sessions: [summary({ model, waitingSince: waiting })] });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    const cwd = scratch();
    const create = op(daemon, "session.create");
    if (create.kind !== "effect") throw new Error("session.create");
    const created = await create.run({ as: AS, title: "notes", cwd, engine: "claude", account: "main" }, CTX);
    expect(created.ok).toBe(true);
    const list = op(daemon, "session.list");
    if (list.kind !== "read") throw new Error("session.list");
    const listed = await list.run({ as: AS });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const row = listed.result.sessions[0];
    expect(row?.model?.length).toBe(128);
    expect(row?.model?.includes("\u0001")).toBe(false);
    expect(row?.account).toBe("main");
    expect(row?.waitingSince?.length).toBe(200);
  });
});

describe("lane events from the live stream", () => {
  it("does not report a turn that arrived as a replay", async () => {
    const hooks: { body: unknown }[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.get") reply(call.socket, call.id, { session: summary({ lastSeq: 10 }) });
      else if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "replay", nextSeq: 4 });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({
      spool: { append: e => { hooks.push({ body: e.body }); return { ok: true, seq: hooks.length }; } },
      kick: () => {}, emit: () => {}, pulse: () => {}, now: () => 1,
    });
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8, fromSeq: 4 });
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    notify(sock, "session.event", { sessionId: SID, seq: 6, event: { type: "action.requested" } });
    notify(sock, "session.event", { sessionId: SID, seq: 12, event: { type: "action.requested" } });
    await delay(80);
    const needs = hooks.filter(h => (h.body as { event?: string }).event === "needs_input");
    expect(needs).toHaveLength(1);
  });

  it("reads two open requests as answered only when both are", async () => {
    const hooks: { body: unknown }[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") {
        reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: summary({ lastSeq: 0, pendingActions: 0 }) } });
      } else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({
      spool: { append: e => { hooks.push({ body: e.body }); return { ok: true, seq: hooks.length }; } },
      kick: () => {}, emit: () => {}, pulse: () => {}, now: () => 1,
    });
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8 });
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    const event = (seq: number, type: string) => notify(sock, "session.event", { sessionId: SID, seq, event: { type } });
    event(1, "action.requested");
    event(2, "action.requested");
    event(3, "action.resolved");
    await delay(80);
    const body = (h: { body: unknown }) => (h.body as { event?: string }).event;
    expect(hooks.map(body)).toEqual(["needs_input"]);
    event(4, "action.resolved");
    await delay(40);
    expect(hooks.map(body)).toEqual(["needs_input", "answered"]);
  });

  it("does not subscribe again while a fleet replay is still open", async () => {
    const methods: string[] = [];
    const rig = await scripted(call => {
      methods.push(call.method);
      if (call.method === "session.list") reply(call.socket, call.id, { sessions: [summary()] });
      else if (call.method === "session.get") reply(call.socket, call.id, { session: summary({ lastSeq: 9 }) });
      else if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "replay", nextSeq: 5 });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 8, fromSeq: 5 });
    await daemon.summaries();
    await delay(80);
    expect(methods.filter(m => m === "session.subscribe")).toHaveLength(1);
  });
});

describe("a terminal lane", () => {
  it("starts the login shell at the size the client asks for", async () => {
    process.env.SHELL = "/bin/zsh";
    let pty: { command?: string[]; cols?: number; rows?: number } | undefined;
    const rig = await scripted(call => {
      if (call.method === "session.create") {
        pty = (call.params.pty ?? undefined) as typeof pty;
        reply(call.socket, call.id, { session: summary({ engine: "pty" }) });
      } else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    const cwd = scratch();
    const args = { as: AS, title: "shell", cwd, engine: "pty" as const, cols: 120, rows: 40 };
    const create = op(daemon, "session.create");
    if (create.kind !== "effect") throw new Error("session.create");
    const created = await create.run(args as OpArgs["session.create"], CTX);
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect(pty?.command).toEqual(["/bin/zsh", "-l"]);
    expect(pty?.cols).toBe(120);
    expect(pty?.rows).toBe(40);
  });
});

describe("a session the daemon removes", () => {
  it("ends the subscription with removed", async () => {
    const emitted: AgentMessage[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: summary() } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { emitted.push(m); }, pulse: () => {}, now: () => 1 });
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 4 });
    const remove = op(daemon, "session.remove");
    if (remove.kind !== "effect") throw new Error("session.remove");
    const removed = await remove.run({ as: AS, sessionId: SID }, CTX);
    expect(removed.ok).toBe(true);
    expect(emitted).toContainEqual(expect.objectContaining({ t: "ev.session.end", subId: "sub-1", reason: "removed" }));
  });
});

describe("morndo-node is not a person", () => {
  it("refuses the id before it dials", async () => {
    process.env.MORNDO_SESSIOND_SOCKET = join(scratch(), "missing.sock");
    const home = scratch();
    const daemon = new SessionDaemon({ node: "pc", home, stateDir: join(home, "state"), log: { warn() {} } });
    const list = op(daemon, "session.list");
    if (list.kind !== "read") throw new Error("session.list");
    const listed = await list.run({ as: { personId: "morndo-node" } });
    expect(listed.ok).toBe(false);
    if (listed.ok) return;
    expect(listed.error.code).toBe("bad_args");
  });
});

describe("session.action is a read", () => {
  it("returns the whole action again, input included, when the same key is sent twice", async () => {
    const home = tempHome();
    dirs.push(home.home);
    const dbs: { adb: AgentDb; cleanup: () => void }[] = [];
    const adb = openAgentDb(join(home.home, "agent.db"));
    dbs.push({ adb, cleanup: home.cleanup });
    stops.push(async () => { adb.close(); home.cleanup(); });
    let calls = 0;
    const action = {
      actionId: "act-1", kind: "tool", input: { cmd: "ls notes" }, inputSha256: "abc",
      toolName: "bash", title: "run", requestedAt: "2026-11-28T00:00:00.000Z",
    };
    const rig = await scripted(call => {
      if (call.method === "session.action") { calls += 1; reply(call.socket, call.id, { action }); }
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    const doneKeys = new DoneKeys(adb.db, Date.now);
    const ex = new OpExecutor({
      ops: daemon.ops() as unknown as OpTable, allowed: new Set(ALL_OPS), doneKeys, invVersion: () => 1, log: captureLog().log,
    });
    const args = { as: AS, sessionId: SID, actionId: "act-1" };
    const first = await ex.handle({ id: "r1", op: "session.action", args, key: "hub:act", timeoutMs: 4000 });
    const again = await ex.handle({ id: "r2", op: "session.action", args, key: "hub:act", timeoutMs: 4000 });
    expect(again.ok && again.result).toMatchObject({ action: { input: { cmd: "ls notes" } } });
    expect(first.ok && first.result).toMatchObject({ action: { input: { cmd: "ls notes" } } });
    expect(calls).toBe(2);
    expect(doneKeys.status("hub:act").state).toBe("unknown");
  });
});

describe("a subscription with no credit left", () => {
  it("ends with resync once the held events pass the buffer, before the count does", async () => {
    const emitted: AgentMessage[] = [];
    const rig = await scripted(call => {
      if (call.method === "session.subscribe") reply(call.socket, call.id, { mode: "snapshot", snapshot: { session: summary({ lastSeq: 0 }) } });
      else reply(call.socket, call.id, { ok: true });
    });
    stops.push(() => rig.close());
    const daemon = daemonAt(rig.path);
    daemon.attach({ spool: { append: () => ({ ok: true, seq: 1 }) }, kick: () => {}, emit: m => { emitted.push(m); }, pulse: () => {}, now: () => 1 });
    daemon.watch();
    await until(() => daemon.health()?.state === "up");
    await daemon.onFleet({ v: 1, t: "session.sub", subId: "sub-1", sessionId: SID, credit: 0 });
    const sock = rig.named("morndo-node");
    if (!sock) throw new Error("no node link");
    const pad = "z".repeat(1024 * 1024);
    let seq = 0;
    while (seq < 20 && !emitted.some(m => m.t === "ev.session.end")) {
      seq += 1;
      notify(sock, "session.event", { sessionId: SID, seq, event: { type: "note", text: pad } });
      await delay(10);
    }
    await until(() => emitted.some(m => m.t === "ev.session.end"));
    expect(emitted).toContainEqual(expect.objectContaining({ t: "ev.session.end", subId: "sub-1", reason: "resync" }));
    expect(seq).toBeLessThan(2000);
    expect(emitted.filter(m => m.t === "ev.session")).toEqual([]);
    const one = Buffer.byteLength(JSON.stringify({ type: "note", text: pad }));
    expect(one * seq).toBeGreaterThan(LIMITS.eventsBufferBytes);
  });
});

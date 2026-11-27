import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { start } from "../src/main.ts";
import { World } from "../src/world.ts";

type Call = { method: string; params: Record<string, unknown>; id: unknown };
type Result = { result?: Record<string, unknown>; error?: { code: number } };
type Notice = { method: string; params: { sessionId: string; seq?: number; event?: Record<string, unknown> } };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function daemon() {
  const dir = await mkdtemp(join(tmpdir(), "relay-test-"));
  const socketPath = join(dir, "session.sock");
  const cwd = join(dir, "lanes");
  const calls: (Call & { by: string })[] = [];
  const sockets = new Set<Socket>();
  const listeners = new Map<Socket, Set<string>>();
  const states = new Map<string, string>();
  let historyReply: (() => void) | undefined;
  let deferHistory = false;
  const send = (socket: Socket, message: object) => socket.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let seq = 0;
  const notice = (sessionId: string, event: Record<string, unknown>) => {
    const next = ++seq;
    for (const [socket, ids] of listeners) {
      if (ids.has(sessionId)) send(socket, { method: "session.event", params: { sessionId, seq: next, event } });
    }
    return next;
  };
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    const subscribed = new Set<string>();
    listeners.set(socket, subscribed);
    socket.once("close", () => { sockets.delete(socket); listeners.delete(socket); });
    let by = "uninitialized";
    const lines = createInterface({ input: socket });
    lines.on("error", () => socket.destroy());
    lines.on("line", line => {
      const call = JSON.parse(line) as Call;
      const { id, method, params } = call;
      const sessionId = String(params.sessionId);
      if (method === "initialize") by = (params.client as { name: string }).name;
      calls.push({ ...call, by });
      const reply = (result: object) => send(socket, { id, result });
      switch (method) {
        case "initialize": reply({ protocolVersion: "1.1.0" }); break;
        case "session.create": {
          const sessionId = randomUUID();
          states.set(sessionId, "running");
          reply({ session: { sessionId, engine: params.engine, state: "running", lastSeq: seq } });
          break;
        }
        case "session.subscribe":
          subscribed.add(sessionId);
          reply({ mode: "snapshot", nextSeq: seq + 1, snapshot: { session: { state: states.get(sessionId) }, pendingActions: [] } });
          break;
        case "session.unsubscribe":
          subscribed.delete(sessionId);
          reply({});
          break;
        case "session.stop":
        case "session.restart": {
          const state = method === "session.stop" ? "exited" : "running";
          states.set(sessionId, state);
          reply({ session: { sessionId, state } });
          notice(sessionId, { type: "state", state });
          break;
        }
        case "session.history":
          if (deferHistory) historyReply = () => reply({ items: ["private answer"] });
          else reply({ items: [] });
          break;
        case "session.answer":
          reply({});
          notice(sessionId, { type: "action.resolved", by });
          break;
        default: reply({});
      }
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return {
    socketPath, cwd, calls, notice,
    resync(sessionId: string) {
      for (const [socket, ids] of listeners) {
        if (ids.delete(sessionId)) send(socket, { method: "session.resync", params: { sessionId, lastSeq: seq } });
      }
    },
    deferHistory() { deferHistory = true; },
    replyToHistory() { historyReply?.(); },
  };
}

async function cockpit(host?: { socketPath: string; cwd: string }) {
  const hub = await start("gtm", 0, undefined, host);
  cleanup.push(hub.close);
  const base = `http://127.0.0.1:${hub.port}/api/cockpit`;
  return {
    async act(command: object, person?: string) {
      const response = await fetch(base + "/actions" + (person ? `?as=${person}` : ""), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
      });
      const result = await response.json() as { laneId: string };
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    },
    async lane(id: string, person?: string) {
      const response = await fetch(base + `/lanes/${id}` + (person ? `?as=${person}` : ""));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        session: { sessionId: string; host: string; engine: string; state: string } | null;
        stateWord: string; standing: { headline: string }; acts: { id: string }[];
      }>;
    },
    async relay(person = "mara-lind") {
      const ws = new WebSocket(base.replace("http:", "ws:") + `/sessions?as=${person}`);
      cleanup.push(() => ws.terminate());
      await once(ws, "open");
      const notices: Notice[] = [];
      const pending = new Map<number, (reply: Result) => void>();
      ws.on("message", data => {
        if (!Buffer.isBuffer(data)) throw new Error("Expected a WebSocket buffer");
        const frame = JSON.parse(data.toString()) as Notice & Result & { id: number };
        if (frame.method) notices.push(frame);
        else pending.get(frame.id)?.(frame);
      });
      let serial = 0;
      async function call(method: string, params: Record<string, unknown> = {}): Promise<Result> {
        const id = ++serial;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 1500);
          pending.set(id, frame => { clearTimeout(timer); pending.delete(id); resolve(frame); });
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });
      }
      const initialization = await call("initialize", { protocolVersion: "1.0", client: { name: "made-up-client", version: "1" } });
      return { call, initialization, notices };
    },
  };
}

const ask = "Review the spare labels";
const filing = { type: "lane.file", topicId: "content", text: ask };
const grant = (personId: string, kind: string, topicId = "content", stages: string[] = []) =>
  ({ type: "access.set", personId, topicId, access: { kind, stages } });

it("maps a Claude lane to a private working directory and follows state without a relay reader", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session).toMatchObject({ engine: "claude", host: "local", state: "running" });
  const { session } = await hub.lane(laneId);
  const sessionId = session!.sessionId;
  const created = host.calls.find(call => call.method === "session.create");
  expect(created?.params.cwd).toBe(join(host.cwd, laneId));
  expect(basename(String(created?.params.cwd))).toBe(laneId);
  expect((await stat(join(host.cwd, laneId))).isDirectory()).toBe(true);
  expect(host.calls.filter(call => call.method === "session.send").map(call => call.params)).toEqual([{ sessionId, text: ask }]);

  const { laneId: agentLane } = await hub.act({ type: "skill.run", skill: "weekly-summary", text: "Summarise the label stock" });
  await expect.poll(async () => (await hub.lane(agentLane)).session).toMatchObject({ engine: "claude" });

  host.notice(sessionId, { type: "state", state: "waiting" });
  await expect.poll(async () => (await hub.lane(laneId)).stateWord).toBe("Waits for you");
  expect(host.calls.find(call => call.method === "session.subscribe")?.by).toBe("cockpit-standin");
});

it("checks owner, full, view and no-access rights on every call and notice, and credits the person", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  const params = { sessionId };
  await hub.act(grant("lea-brandt", "all"));
  const [owner, full, view, none] = await Promise.all([
    hub.relay(), hub.relay("lea-brandt"), hub.relay("tom-ahrens"), hub.relay("jonas-falk"),
  ]);
  for (const worker of [owner, full]) {
    expect((await worker.call("session.subscribe", params)).result).toBeDefined();
  }
  for (const watcher of [view, none]) {
    for (const method of ["session.get", "session.subscribe", "session.answer", "session.unsubscribe", "session.setModel"]) {
      expect((await watcher.call(method, params)).error?.code).toBe(-32050);
    }
  }
  expect((await full.call("session.answer", { ...params, actionId: "sample-choice", answer: { kind: "deny" } })).result).toBeDefined();
  await expect.poll(() => owner.notices.at(-1)?.params.event?.by).toBe("lea-brandt");
  await expect.poll(() => full.notices.at(-1)?.params.event?.by).toBe("lea-brandt");
  expect((await full.call("session.send", { ...params, text: "Check the next label" })).result).toBeDefined();
  expect((await full.call("session.interrupt", params)).result).toBeDefined();
  for (const method of ["session.send", "session.interrupt"]) {
    expect(host.calls.findLast(call => call.method === method)?.by).toBe("lea-brandt");
  }
  expect((await owner.call("session.typo", params)).error?.code).toBe(-32601);

  host.deferHistory();
  const inFlight = full.call("session.history", params);
  await expect.poll(() => host.calls.some(call => call.method === "session.history")).toBe(true);
  await hub.act(grant("lea-brandt", "view"));
  host.replyToHistory();
  expect((await inFlight).error?.code).toBe(-32050);
  const seq = host.notice(sessionId, { type: "state", state: "idle" });
  await expect.poll(() => owner.notices.at(-1)?.params.seq).toBe(seq);
  expect((await full.call("session.get", params)).error?.code).toBe(-32050);
  expect(full.notices.some(event => event.params.seq === seq)).toBe(false);
  expect(view.notices).toEqual([]);
  expect(none.notices).toEqual([]);

  host.resync(sessionId);
  await expect.poll(() => owner.notices.at(-1)?.method).toBe("session.resync");
  expect(full.notices.some(event => event.method === "session.resync")).toBe(false);
});

it("admits a stage worker only for lanes in a granted stage", () => {
  const world = new World("gtm");
  const session = { sessionId: "example-session", engine: "claude", host: "local", state: "running" } as const;
  world.updateLaneSession("brand-list", session);
  world.act(grant("lea-brandt", "stages", "partnerships", ["Brands"]) as Parameters<World["act"]>[0]);
  expect(world.canUseLaneSession("brand-list", session.sessionId, "lea-brandt")).toBe(true);
  world.act(grant("lea-brandt", "stages", "partnerships", ["Calls"]) as Parameters<World["act"]>[0]);
  expect(world.canUseLaneSession("brand-list", session.sessionId, "lea-brandt")).toBe(false);
});

it("files without an agent host and answers initialize with the host error", async () => {
  const hub = await cockpit();
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  const lane = await hub.lane(laneId);
  expect(lane.session).toBeNull();
  expect(lane.standing.headline).toMatch(/no agent host/i);
  expect((await hub.relay()).initialization.error?.code).toBe(-32051);
});

it("opens a terminal in the fallback login shell and offers stop, then restart", async () => {
  vi.stubEnv("SHELL", undefined);
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "pty" });
  await expect.poll(async () => (await hub.lane(laneId)).session).toMatchObject({ engine: "pty", state: "running" });
  const { session, acts } = await hub.lane(laneId);
  const sessionId = session!.sessionId;
  expect(host.calls.find(call => call.method === "session.create")?.params.pty).toEqual({
    command: ["/bin/sh", "-l"], cols: 120, rows: 32,
  });
  expect(host.calls.some(call => call.method === "session.send")).toBe(false);
  expect(acts.map(act => act.id)).toContain("stop");
  const owner = await hub.relay();
  expect((await owner.call("session.input", { sessionId, data: "YWJj" })).result).toBeDefined();
  expect((await owner.call("session.resize", { sessionId, cols: 90, rows: 24 })).result).toBeDefined();
  await hub.act({ type: "lane.act", laneId, act: "stop" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("exited");
  expect((await hub.lane(laneId)).acts.map(act => act.id)).toContain("restart");
  await hub.act({ type: "lane.act", laneId, act: "restart" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("running");
});

it.each(["SIGINT", "SIGTERM"] as const)("force-stops its live session on %s", async signal => {
  const host = await daemon();
  const child = spawn(process.execPath, [
    "apps/cockpit-standin/src/main.ts", "--sessiond-socket", host.socketPath, "--session-cwd", host.cwd,
  ], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exit;
  });
  let port: string | undefined;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => { port ??= /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1]; });
  await expect.poll(() => port, { timeout: 7000 }).toBeDefined();
  const base = `http://127.0.0.1:${port}/api/cockpit`;
  const response = await fetch(base + "/actions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...filing, engine: "claude" }),
  });
  const { laneId } = await response.json() as { laneId: string };
  const id = async () => {
    const lane = await fetch(base + `/lanes/${laneId}`);
    return (await lane.json() as { session?: { sessionId: string } }).session?.sessionId;
  };
  await expect.poll(id, { timeout: 5000 }).toBeDefined();
  const sessionId = await id();
  child.kill(signal);
  expect(await exit).toEqual([0, null]);
  expect(host.calls.filter(call => call.method === "session.stop").map(call => call.params)).toEqual([{ sessionId, force: true }]);
});

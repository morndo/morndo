import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { clearTimeout, setTimeout } from "node:timers";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { start } from "../src/main.ts";
import { World } from "../src/world.ts";

type Call = { method: string; params: Record<string, unknown>; id: unknown };
type Result = { result?: Record<string, unknown>; error?: { code: number } };
type Notice = { method: string; params: { sessionId: string; seq?: number; event?: Record<string, unknown> } };

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function daemon(options: { deferCreate?: boolean; deferInitializeFor?: string; holdRestart?: boolean; itemText?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "relay-test-"));
  const socketPath = join(dir, "session.sock");
  const cwd = join(dir, "lanes");
  const calls: (Call & { by: string })[] = [];
  const sockets = new Set<Socket>();
  const listeners = new Map<Socket, Set<string>>();
  const states = new Map<string, string>();
  let createReply: (() => void) | undefined;
  let initializeReply: (() => void) | undefined;
  let historyReply: (() => void) | undefined;
  let restartReply: (() => void) | undefined;
  let restartingOn: Socket | undefined;
  const historyReceived = Promise.withResolvers<void>();
  const restartReceived = Promise.withResolvers<() => void>();
  let deferHistory = false;
  const send = (socket: Socket, message: object) => socket.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  let seq = 0;
  const notice = (sessionId: string, event: Record<string, unknown>) => {
    if (event.type === "state" && typeof event.state === "string") states.set(sessionId, event.state);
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
        case "initialize": {
          const initialized = () => reply({ protocolVersion: "1.1.0" });
          if (by === options.deferInitializeFor) initializeReply = initialized;
          else initialized();
          break;
        }
        case "session.create": {
          const sessionId = randomUUID();
          const created = () => {
            states.set(sessionId, "running");
            reply({ session: { sessionId, engine: params.engine, state: "running", lastSeq: seq } });
          };
          if (options.deferCreate) createReply = created;
          else created();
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
        case "session.stop": {
          // The real daemon queues same-session calls on the same connection until restart replies.
          if (restartingOn === socket) break;
          reply({ session: { sessionId, state: "exited" } });
          notice(sessionId, { type: "state", state: "exited" });
          restartReply?.();
          break;
        }
        case "session.restart": {
          if (options.holdRestart) {
            restartingOn = socket;
            restartReply = () => {
              restartingOn = undefined;
              restartReply = undefined;
              reply({ session: { sessionId, state: states.get(sessionId) } });
            };
            restartReceived.resolve(() => notice(sessionId, { type: "state", state: "starting" }));
          } else {
            reply({ session: { sessionId, state: "running" } });
            notice(sessionId, { type: "state", state: "running" });
          }
          break;
        }
        case "session.get":
          reply({ session: { sessionId, state: states.get(sessionId) } });
          break;
        case "session.item":
          reply({ item: { itemId: params.itemId, text: options.itemText } });
          break;
        case "session.history":
          historyReceived.resolve();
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
    dropConnections() { for (const socket of sockets) socket.destroy(); },
    replyToCreate() { createReply?.(); },
    replyToInitialize() { initializeReply?.(); },
    resync(sessionId: string) {
      for (const [socket, ids] of listeners) {
        if (ids.delete(sessionId)) send(socket, { method: "session.resync", params: { sessionId, lastSeq: seq } });
      }
    },
    deferHistory() { deferHistory = true; },
    historyReceived: historyReceived.promise,
    replyToHistory() { historyReply?.(); },
    async publishRestart() { (await restartReceived.promise)(); },
    finishRestart() { restartReply?.(); },
  };
}

async function cockpit(host?: { socketPath: string; cwd: string; allowTerminalLanes?: boolean }, managerSession?: string) {
  const hub = await start("gtm", 0, undefined, host, managerSession ? { managerSession } : undefined);
  cleanup.push(hub.close);
  const base = `http://127.0.0.1:${hub.port}/api/cockpit`;
  const post = (command: object, person?: string) => fetch(base + "/actions" + (person ? `?as=${person}` : ""), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  });
  return {
    post,
    get(path: string) { return fetch(base + path); },
    async act(command: object, person?: string) {
      const response = await post(command, person);
      const result = await response.json() as { laneId: string };
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    },
    async lane(id: string, person?: string) {
      const response = await fetch(base + `/lanes/${id}` + (person ? `?as=${person}` : ""));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        session: { sessionId: string; host: string; engine: string; state: string } | null;
        state: string; stateWord: string; closedAt: string | null;
        standing: { headline: string }; waitsFor: { id: string } | null; acts: { id: string }[];
      }>;
    },
    async relay(person = "mara-lind", initialize = true) {
      const ws = new WebSocket(base.replace("http:", "ws:") + `/sessions?as=${person}`);
      cleanup.push(() => ws.terminate());
      await once(ws, "open");
      const notices: Notice[] = [];
      const closed = once(ws, "close") as Promise<[number, Buffer]>;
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
      const handshake = () => call("initialize", { protocolVersion: "1.0", client: { name: "made-up-client", version: "1" } });
      const initialization = initialize ? await handshake() : {};
      return { call, handshake, initialization, notices, closed };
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

it("keeps a Manager send waiting until the session returns its exact echo", async () => {
  const host = await daemon();
  const hub = await cockpit(host, "Watch the orchard");
  const sidebar = await (await hub.get("/sidebar")).json() as { manager: { laneId: string } };
  const id = sidebar.manager.laneId;
  await expect.poll(async () => (await hub.lane(id)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(id)).session!.sessionId;
  const owner = await hub.relay();
  expect((await owner.call("session.subscribe", { sessionId })).result).toBeDefined();
  const text = "Check the spruce gate.";
  const response = await hub.post({ type: "message.send", threadId: "manager", text });
  const result = await response.json() as { message: { id: string; delivery: { state: string; echoId: string | null; receiptTag?: string } } };
  expect(response.status).toBe(200);
  expect(result.message.delivery).toMatchObject({ state: "waiting", echoId: null, receiptTag: expect.any(String) });
  const marked = `${text} ⟨m:${result.message.delivery.receiptTag}⟩`;
  const sends = () => host.calls.filter(call => call.method === "session.send" && call.params.text === marked);
  await expect.poll(sends).toHaveLength(1);
  const call = sends()[0]!;
  expect(call.params).toEqual({ sessionId, text: marked });
  const messages = async () => (await (await hub.get("/threads/manager")).json() as { messages: { id: string; text: string; delivery?: object }[] }).messages;
  const delivery = async () => (await messages()).find(row => row.id === result.message.id)?.delivery;
  expect(await delivery()).toMatchObject({ state: "waiting", echoId: null });
  host.notice(sessionId, { type: "item.completed", item: {
    kind: "user", itemId: "orchard-other", by: call.by, text,
  } });
  await expect.poll(() => owner.notices.at(-1)?.params.event?.item).toMatchObject({ itemId: "orchard-other", text });
  expect(await delivery()).toMatchObject({ state: "waiting", echoId: null });
  host.notice(sessionId, { type: "item.completed", item: {
    kind: "user", itemId: "spruce-echo", by: call.by, text: call.params.text,
  } });
  await expect.poll(delivery).toMatchObject({ state: "arrived", echoId: "spruce-echo" });
  await expect.poll(() => owner.notices.at(-1)?.params.event?.item).toMatchObject({
    itemId: "spruce-echo", text, managerReceiptTag: result.message.delivery.receiptTag,
  });
  expect((await messages()).filter(row => row.text === text).map(row => row.id)).toEqual([result.message.id]);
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
    for (const method of ["session.get", "session.subscribe", "session.action", "session.answer", "session.unsubscribe", "session.setModel"]) {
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

it("passes a full worker's action lookup and plan approval fingerprint to the daemon", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  await hub.act(grant("lea-brandt", "all"));
  const worker = await hub.relay("lea-brandt");
  const action = { sessionId, actionId: "sample-plan" };
  expect((await worker.call("session.action", action)).result).toBeDefined();
  const approval = { ...action, answer: { kind: "approvePlan", inputSha256: "a".repeat(64) } };
  expect((await worker.call("session.answer", approval)).result).toBeDefined();
  expect(host.calls.filter(call => call.by === "lea-brandt").slice(1).map(call => [call.method, call.params])).toEqual([
    ["session.action", action], ["session.answer", approval],
  ]);
});

it("ends a quiet subscription at revocation and lets the worker explicitly subscribe again", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  await hub.act(grant("lea-brandt", "all"));
  const worker = await hub.relay("lea-brandt");
  await worker.call("session.subscribe", { sessionId });
  await hub.act(grant("lea-brandt", "view"));
  const revoked = { method: "session.unsubscribed", params: { sessionId, reason: "forbidden" } };
  await expect.poll(() => worker.notices).toMatchObject([revoked]);
  await expect.poll(() => host.calls.filter(call => call.method === "session.unsubscribe" && call.by === "lea-brandt")).toHaveLength(1);
  await hub.act(grant("lea-brandt", "all"));
  const missed = host.notice(sessionId, { type: "state", state: "waiting" });
  await worker.call("session.get", { sessionId });
  expect(worker.notices).toHaveLength(1);
  await worker.call("session.subscribe", { sessionId });
  const next = host.notice(sessionId, { type: "state", state: "idle" });
  await expect.poll(() => worker.notices.at(-1)?.params.seq).toBe(next);
  expect(worker.notices.some(notice => notice.params.seq === missed)).toBe(false);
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

it("answers repeated initialize requests when the configured Unix socket is absent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relay-no-host-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const hub = await cockpit({ socketPath: join(dir, "absent.sock"), cwd: dir });
  const relay = await hub.relay(undefined, false);
  for (let i = 0; i < 2; i++) expect((await relay.handshake()).error?.code).toBe(-32051);
});

it("times out only the slow call and ignores its late reply on the same connection", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  const relay = await hub.relay();
  await relay.call("session.subscribe", { sessionId });
  host.deferHistory();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const slow = relay.call("session.history", { sessionId });
  await host.historyReceived;
  await vi.advanceTimersByTimeAsync(32_000);
  expect((await slow).error).toMatchObject({ code: -32603, message: expect.stringMatching(/timed out/i) });
  vi.useRealTimers();
  host.replyToHistory();
  expect((await relay.call("session.get", { sessionId })).result).toBeDefined();
  const next = host.notice(sessionId, { type: "state", state: "waiting" });
  await expect.poll(() => relay.notices.at(-1)?.params.seq).toBe(next);
  expect(host.calls.filter(call => call.method === "initialize" && call.by === "mara-lind")).toHaveLength(1);
});

it.each([false, true])("carries out Stop behind a held Restart (starting was published: %s)", async starting => {
  const host = await daemon({ holdRestart: true });
  const hub = await cockpit(host);
  cleanup.push(() => host.finishRestart());
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("running");
  const act = (act: string) => hub.act({ type: "lane.act", laneId, act });
  await act("stop");
  await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("exited");
  await act("restart");
  try {
    if (!starting) await act("stop");
    await host.publishRestart();
    if (starting) {
      await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("starting");
      await act("stop");
    }
    await expect.poll(async () => (await hub.lane(laneId)).session?.state).toBe("exited");
    expect(host.calls.filter(call => call.method === "session.stop").at(-1)?.params.force).toBe(true);
  } finally {
    host.finishRestart();
  }
});

it("opens a terminal in the fallback login shell and offers stop, then restart", async () => {
  vi.stubEnv("SHELL", undefined);
  const host = await daemon();
  const hub = await cockpit({ ...host, allowTerminalLanes: true });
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
  const stopped = await hub.lane(laneId);
  expect(stopped).toMatchObject({ state: "idle", stateWord: "Stopped", closedAt: null });
  expect(stopped.acts.map(act => act.id)).toContain("restart");
  const manager = await hub.get("/manager");
  expect(await manager.text()).toContain(laneId);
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


it.each([false, true])("undoing a filed lane force-stops its session (create in flight: %s)", async deferCreate => {
  const host = await daemon({ deferCreate });
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(() => host.calls.some(call => call.method === "session.create")).toBe(true);
  if (!deferCreate) await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();

  await hub.act({ type: "lane.undoFile", laneId });
  expect((await hub.get(`/lanes/${laneId}`)).status).toBe(404);
  if (deferCreate) host.replyToCreate();
  await expect.poll(() => host.calls.find(call => call.method === "session.stop")?.params.force).toBe(true);
  if (deferCreate) expect(host.calls.some(call => call.method === "session.send")).toBe(false);
  await hub.act({ type: "agentAction.redo", actionId: `file-${laneId}` });
  await expect.poll(() => hub.lane(laneId)).toMatchObject({ stateWord: "Stopped", session: { state: "exited" } });
  expect(host.calls.filter(call => call.method === "session.create")).toHaveLength(1);
});

it("refuses terminal filing before creating any lane when a host is configured without the opt-in", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const before = await (await hub.get("/sidebar")).json();
  const refused = await hub.post({ ...filing, engine: "pty" });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toMatch(/terminal/i);
  expect(await (await hub.get("/sidebar")).json()).toEqual(before);
  expect(host.calls).toEqual([]);
});

it("names the eligible person leading a waiting session and falls back to the owner when their access drops", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const topicId = "partnerships";
  const managerWaits = async () => {
    const manager = await (await hub.get("/manager")).json() as { summary: string };
    return Number(/(\d+) wait for you/.exec(manager.summary)?.[1] ?? 0);
  };
  const before = await managerWaits();
  await hub.act(grant("lea-brandt", "all", topicId));
  const { laneId } = await hub.act({ ...filing, topicId, leadId: "lea-brandt", engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  host.notice((await hub.lane(laneId)).session!.sessionId, { type: "state", state: "waiting" });
  await expect.poll(() => hub.lane(laneId)).toMatchObject({ stateWord: "Waits for Lea", waitsFor: { id: "lea-brandt" } });
  expect(await hub.lane(laneId, "lea-brandt")).toMatchObject({ stateWord: "Waits for you", waitsFor: { id: "lea-brandt" } });
  expect(await managerWaits()).toBe(before);

  await hub.act(grant("lea-brandt", "view", topicId));
  expect(await hub.lane(laneId)).toMatchObject({ stateWord: "Waits for you", waitsFor: { id: "mara-lind" } });
  expect(await managerWaits()).toBe(before + 1);
});

it("answers pipelined calls in order behind initialize and keeps the person's identity", async () => {
  const host = await daemon({ deferInitializeFor: "mara-lind" });
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  const relay = await hub.relay("mara-lind", false);
  const ready = relay.handshake();
  const replies = Promise.all([ready, relay.call("session.subscribe", { sessionId }), relay.call("session.get", { sessionId })]);
  await expect.poll(() => host.calls.some(call => call.method === "initialize" && call.by === "mara-lind")).toBe(true);
  host.replyToInitialize();
  expect(await replies).toEqual([
    { jsonrpc: "2.0", id: 1, result: { protocolVersion: "1.1.0" } },
    { jsonrpc: "2.0", id: 2, result: expect.objectContaining({ mode: "snapshot" }) },
    { jsonrpc: "2.0", id: 3, result: { session: { sessionId, state: "running" } } },
  ]);
  expect(host.calls.filter(call => call.by === "mara-lind").map(call => call.method)).toEqual(["initialize", "session.subscribe", "session.get"]);
});

it("forwards a large reply, an event larger than the daemon's request limit and the next notice", async () => {
  const itemText = "x".repeat(2 * 1024 * 1024) + "é";
  const host = await daemon({ itemText });
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  const relay = await hub.relay();
  expect((await relay.call("session.subscribe", { sessionId })).result).toBeDefined();
  const result = await relay.call("session.item", { sessionId, itemId: "sample-item" });
  expect(result.result?.item).toMatchObject({ itemId: "sample-item", text: itemText });
  const input = "x".repeat(17 * 1024 * 1024) + "界";
  const seq = host.notice(sessionId, { type: "action.requested", action: { input: { content: input } } });
  host.notice(sessionId, { type: "state", state: "waiting" });
  await expect.poll(() => relay.notices.length, { timeout: 5000 }).toBe(2);
  expect(relay.notices[0]?.params.seq).toBe(seq);
  expect(relay.notices[0]?.params.event?.action).toMatchObject({ input: { content: input } });
  expect(relay.notices[1]?.params.seq).toBe(seq + 1);
});

it("closes an idle subscriber with 1012 when its upstream goes away", async () => {
  const host = await daemon();
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  const relay = await hub.relay();
  expect((await relay.call("session.subscribe", { sessionId })).result).toBeDefined();
  let closed: number | undefined;
  void relay.closed.then(([code]) => { closed = code; });
  host.dropConnections();
  await expect.poll(() => closed).toBe(1012);
  expect((await relay.closed)[1].toString()).toMatch(/reconnect/i);
});


it("checks rights again before dispatching calls queued behind initialize", async () => {
  const host = await daemon({ deferInitializeFor: "lea-brandt" });
  const hub = await cockpit(host);
  const { laneId } = await hub.act({ ...filing, engine: "claude" });
  await expect.poll(async () => (await hub.lane(laneId)).session?.sessionId).toBeDefined();
  const sessionId = (await hub.lane(laneId)).session!.sessionId;
  await hub.act(grant("lea-brandt", "all"));

  const relay = await hub.relay("lea-brandt", false);
  const initialized = relay.handshake();
  const history = relay.call("session.history", { sessionId });
  await expect.poll(() => host.calls.some(call => call.method === "initialize" && call.by === "lea-brandt")).toBe(true);
  await hub.act(grant("lea-brandt", "view"));
  host.replyToInitialize();
  expect((await initialized).result).toBeDefined();
  expect((await history).error?.code).toBe(-32050);
  expect(host.calls.some(call => call.method === "session.history")).toBe(false);
});

it("presents the Manager as a session lane when asked, listed as manager beside the lanes it keeps", async () => {
  const host = await daemon();
  const hub = await start("gtm", 0, undefined, host, { managerSession: "SCENARIO question" });
  cleanup.push(hub.close);
  const base = `http://127.0.0.1:${hub.port}/api/cockpit`;
  const sidebar = await (await fetch(`${base}/sidebar`)).json() as { manager?: { laneId: string; kind: string }; managerLanes: { id: string; title: string }[] };
  expect(sidebar.manager?.kind, JSON.stringify(sidebar.manager)).toBe("session");
  expect(sidebar.managerLanes.some(lane => lane.id === sidebar.manager?.laneId), "the Manager's lane is not another lane in the list").toBe(false);
  await expect.poll(async () => {
    const lane = await (await fetch(`${base}/lanes/${sidebar.manager!.laneId}`)).json() as { session: { engine: string } | null };
    return lane.session?.engine;
  }).toBe("claude");
  expect(host.calls.find(call => call.method === "session.send")?.params.text).toBe("SCENARIO question");
});

it("leaves the Manager a window when no session lane is asked for", async () => {
  const hub = await start("gtm", 0);
  cleanup.push(hub.close);
  const sidebar = await (await fetch(`http://127.0.0.1:${hub.port}/api/cockpit/sidebar`)).json() as { manager?: unknown; managerLanes: { title: string }[] };
  expect(sidebar.manager).toBeUndefined();
  expect(sidebar.managerLanes.some(lane => lane.title === "manager")).toBe(false);
});

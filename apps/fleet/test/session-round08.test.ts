// The second review, on the fleet: a late joiner on a real socket, credit as clients drain, a title that
// only matches once it is trimmed, and a node that no longer speaks sessions.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { Router } from "../src/application/router.ts";
import { SessionLanes } from "../src/application/session-lanes.ts";
import type { Connections } from "../src/application/connections.ts";
import type { LaneRegistry } from "../src/application/lane-registry.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const AS = { personId: "ada-lane" };

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close().catch(() => {});
});

type Sock = { sent: Record<string, unknown>[]; ws: { readyState: number; OPEN: number; bufferedAmount: number; isPaused: boolean; send(s: string): void; on(ev: string, fn: () => void): void } };

function socket(): Sock {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: 1, OPEN: 1, bufferedAmount: 0, isPaused: false,
    send: (s: string) => { sent.push(JSON.parse(s) as Record<string, unknown>); },
    on: () => {},
  };
  return { sent, ws };
}

function subId(sent: Record<string, unknown>[]): string {
  const sub = sent.find(m => m.t === "session.sub");
  return typeof sub?.subId === "string" ? sub.subId : "";
}

function openSockets(): Promise<{ port: number; close(): Promise<void>; connect(): Promise<{ client: WebSocket; server: WebSocket }> }> {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => {
      const port = (http.address() as AddressInfo).port;
      resolve({
        port,
        close: () => new Promise<void>(done => {
          let finished = false;
          const end = () => { if (!finished) { finished = true; done(); } };
          for (const ws of wss.clients) ws.terminate();
          wss.close();
          http.close(() => end());
          setTimeout(end, 200);
        }),
        connect: () => new Promise((res, rej) => {
          const client = new WebSocket(`ws://127.0.0.1:${port}`);
          const timer = setTimeout(() => rej(new Error("no socket")), 2000);
          const finish = (server: WebSocket) => {
            clearTimeout(timer);
            client.on("error", () => {});
            server.on("error", () => {});
            res({ client, server });
          };
          wss.once("connection", server => {
            if (client.readyState === WebSocket.OPEN) finish(server);
            else client.once("open", () => finish(server));
          });
        }),
      });
    });
  });
}

function messages(ws: WebSocket): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  ws.on("message", raw => {
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
    out.push(JSON.parse(text) as Record<string, unknown>);
  });
  return out;
}

describe("a client that joins a subscription already open", () => {
  it("sees the open action and the events since the snapshot, on a real socket", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const a = await gate.connect();
    const gotA = messages(a.client);
    lanes.client(a.server, { t: "sub", node: "pc", sessionId: SID });
    const id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 3, pendingActions: 0 } } });
    for (let seq = 4; seq <= 10; seq++) {
      const event = seq === 6 ? { type: "action.requested", actionId: "act-1" } : { type: "state", state: "idle" };
      lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event });
    }
    const b = await gate.connect();
    const gotB = messages(b.client);
    lanes.client(b.server, { t: "sub", node: "pc", sessionId: SID });
    await delay(50);
    lanes.fromNode("pc", { t: "ev.session", subId: id, seq: 11, event: { type: "state", state: "idle" } });
    await delay(50);
    const seqs = gotB.filter(m => m.t === "ev").map(m => m.seq);
    expect(seqs).toEqual(expect.arrayContaining([4, 5, 6, 7, 8, 9, 10, 11]));
    const open = gotB.find(m => m.t === "ev" && m.seq === 6);
    expect(open?.event).toMatchObject({ type: "action.requested" });
    expect(gotA.filter(m => m.t === "ev").map(m => m.seq)).toEqual(expect.arrayContaining([6, 11]));
    a.client.close();
    b.client.close();
  });

  it("replays a late joiner from its own fromSeq, on a real socket", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const a = await gate.connect();
    lanes.client(a.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 4 });
    const id = subId(sent);
    for (let seq = 4; seq <= 10; seq++) lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } });
    const b = await gate.connect();
    const gotB = messages(b.client);
    lanes.client(b.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 6 });
    await delay(50);
    const seqs = gotB.filter(m => m.t === "ev").map(m => m.seq);
    expect(seqs).toContain(6);
    expect(seqs).not.toContain(4);
    a.client.close();
    b.client.close();
  });
});

describe("credit follows the clients that keep up", () => {
  it("does not grant more while a client is still buffering", async () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const behind = socket();
    behind.ws.bufferedAmount = 4096;
    lanes.client(behind.ws as never, { t: "sub", node: "pc", sessionId: SID });
    const id = subId(sent);
    for (let seq = 1; seq <= 8; seq++) lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } });
    expect(sent.some(m => m.t === "session.credit")).toBe(false);
    behind.ws.bufferedAmount = 0;
    await delay(40);
    expect(sent.some(m => m.t === "session.credit")).toBe(true);
  });
});

describe("a node that reconnects without sessions", () => {
  it("ends the subscription on the fleet and sends the node nothing", () => {
    const sent: Record<string, unknown>[] = [];
    let speaks = true;
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; }, undefined, () => speaks);
    const a = socket();
    lanes.client(a.ws as never, { t: "sub", node: "pc", sessionId: SID });
    speaks = false;
    lanes.welcome("pc");
    expect(sent.filter(m => m.t === "session.unsub")).toEqual([]);
    expect(a.sent).toContainEqual(expect.objectContaining({ t: "end", reason: "resync" }));
    speaks = true;
    const b = socket();
    lanes.client(b.ws as never, { t: "sub", node: "pc", sessionId: SID });
    speaks = false;
    lanes.client(b.ws as never, { t: "unsub", node: "pc", sessionId: SID });
    expect(sent.filter(m => m.t === "session.unsub")).toEqual([]);
  });
});

describe("a title and a person", () => {
  it("treats a trailing space as the lane that is already registered", async () => {
    const asked: string[] = [];
    const connections = {
      status: () => "online" as const,
      capsOf: () => ["sessions", "session.create", "session.list"],
      request: async (_node: string, op: string) => { asked.push(op); return { ok: true as const, result: {}, invVersion: 0, store: null, storeSeq: null }; },
    };
    const lanes = { get: (name: string) => (name === "notes" ? { name: "notes", node: "pc", workerId: "pc.aaaaaaaa.1", conflict: false } : null) };
    const router = new Router({
      connections: connections as unknown as Connections,
      lanes: lanes as unknown as LaneRegistry,
      audit: { record() {} } as never,
    });
    const out = await router.op({ node: "pc" }, "session.create", {
      as: AS, title: "notes ", cwd: "/work/notes", engine: "claude",
    }, { key: "hub:notes" });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe("name_taken");
    expect(asked).toEqual([]);
  });

  it("refuses morndo-node as a person", async () => {
    const asked: string[] = [];
    const connections = {
      status: () => "online" as const,
      capsOf: () => ["sessions", "session.list"],
      request: async (_node: string, op: string) => { asked.push(op); return { ok: true as const, result: { sessions: [] }, invVersion: 0, store: null, storeSeq: null }; },
    };
    const router = new Router({
      connections: connections as unknown as Connections,
      lanes: { get: () => null } as unknown as LaneRegistry,
      audit: { record() {} } as never,
    });
    const out = await router.op({ node: "pc" }, "session.list", { as: { personId: "morndo-node" } });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe("bad_args");
    expect(asked).toEqual([]);
  });
});

describe("the fleet service module", () => {
  it("does not import the test WebSocket patch", () => {
    const src = readFileSync(new URL("../src/serve.ts", import.meta.url), "utf8");
    expect(src.includes("same-process-frames")).toBe(false);
    expect(src.includes("peerIsPaused")).toBe(false);
  });
});

// Catch-up has to be a continuous sequence, and it has to fit in the buffer a client is allowed to hold.
// A ring that drops its front, or that keeps more than eventsBufferBytes, leaves a joiner with a gap or a flood.
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { LIMITS } from "@morndo/protocol";
import { SessionLanes } from "../src/application/session-lanes.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close().catch(() => {});
});

type Gate = {
  close(): Promise<void>;
  connect(): Promise<{ client: WebSocket; server: WebSocket }>;
};

function openSockets(): Promise<Gate> {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => {
      resolve({
        close: () => new Promise<void>(done => {
          let finished = false;
          const end = () => { if (!finished) { finished = true; done(); } };
          for (const ws of wss.clients) ws.terminate();
          wss.close();
          http.close(() => end());
          setTimeout(end, 200);
        }),
        connect: () => new Promise((res, rej) => {
          const client = new WebSocket(`ws://127.0.0.1:${(http.address() as AddressInfo).port}`);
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

function subId(sent: Record<string, unknown>[]): string {
  const sub = [...sent].reverse().find(m => m.t === "session.sub");
  return typeof sub?.subId === "string" ? sub.subId : "";
}

// Missing sequence numbers after the snapshot the joiner was given, or after fromSeq when there is no snapshot.
// A duplicate is reported as itself, so a replay that sends one event twice fails the same check.
function holes(received: Record<string, unknown>[], fromSeq: number): number[] {
  const snaps = received.filter(m => m.t === "snapshot");
  const snap = snaps.at(-1);
  const session = (snap?.snapshot as { session?: { lastSeq?: unknown } } | undefined)?.session;
  const floor = typeof session?.lastSeq === "number" ? session.lastSeq : fromSeq - 1;
  const seqs = received.filter(m => m.t === "ev").map(m => Number(m.seq)).sort((a, b) => a - b);
  const missing: number[] = [];
  const seen = new Set<number>();
  for (const seq of seqs) {
    if (seen.has(seq)) missing.push(seq);
    seen.add(seq);
  }
  const unique = [...seen].sort((a, b) => a - b);
  if (unique.length === 0) return [floor + 1];
  if (unique[0]! > floor + 1) for (let s = floor + 1; s < unique[0]!; s++) missing.push(s);
  for (let i = 1; i < unique.length; i++) {
    for (let s = unique[i - 1]! + 1; s < unique[i]!; s++) missing.push(s);
  }
  return missing;
}

function mockSocket(bufferedAmount = 0): { ws: { readyState: number; OPEN: number; bufferedAmount: number; isPaused: boolean; send(s: string): void; on(ev: string, fn: () => void): void } } {
  return {
    ws: {
      readyState: 1, OPEN: 1, bufferedAmount, isPaused: false,
      send: () => {},
      on: () => {},
    },
  };
}

describe("credit follows a client that has drained", () => {
  it("grants while another client of the same session is still buffering", () => {
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const fast = mockSocket(0);
    const slow = mockSocket(4096);
    lanes.client(fast.ws as never, { t: "sub", node: "pc", sessionId: SID });
    lanes.client(slow.ws as never, { t: "sub", node: "pc", sessionId: SID });
    const id = subId(sent);
    const credit = Number(sent.find(m => m.t === "session.sub")?.credit ?? 0);
    for (let seq = 1; seq <= credit; seq++) lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } });
    expect(sent.some(m => m.t === "session.credit")).toBe(true);
  });
});

describe("a joiner after the ring has dropped its front", () => {
  it("gets every seq after its start once more than 2000 events have passed the snapshot", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const reader = await gate.connect();
    messages(reader.client);
    lanes.client(reader.server, { t: "sub", node: "pc", sessionId: SID });
    let id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 0 } } });
    const total = 2001;
    for (let seq = 1; seq <= total; seq++) {
      if (lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } }) === "close") {
        await delay(40);
        id = subId(sent);
        expect(lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } })).toBe("ok");
      }
    }
    const plain = await gate.connect();
    const old = await gate.connect();
    const gotPlain = messages(plain.client);
    const gotOld = messages(old.client);
    lanes.client(plain.server, { t: "sub", node: "pc", sessionId: SID });
    lanes.client(old.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 1 });
    const subs = sent.filter(m => m.t === "session.sub");
    const fresh = subs.at(-1);
    if (subs.length > 1 && fresh) {
      lanes.fromNode("pc", { t: "ev.session.snapshot", subId: fresh.subId, snapshot: { session: { lastSeq: total } } });
      lanes.fromNode("pc", { t: "ev.session", subId: fresh.subId, seq: total + 1, event: { type: "state", state: "idle" } });
    }
    await delay(80);
    expect(holes(gotPlain, 0)).toEqual([]);
    expect(holes(gotOld, 1)).toEqual([]);
    expect(gotPlain.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
    expect(gotOld.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
    reader.client.close();
    plain.client.close();
    old.client.close();
  });

  it("keeps a catch-up inside the buffer when the events are past the byte bound", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const reader = await gate.connect();
    const gotReader = messages(reader.client);
    lanes.client(reader.server, { t: "sub", node: "pc", sessionId: SID });
    let id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 0 } } });
    const credit = Number(sent.find(m => m.t === "session.sub")?.credit ?? 0);
    const pad = "z".repeat(256 * 1024);
    const total = 40;
    let budget = credit;
    const granted = () => sent.filter(m => m.t === "session.credit").reduce((n, m) => n + Number(m.n ?? 0), 0);
    for (let seq = 1; seq <= total; seq++) {
      if (seq > budget) {
        const have = granted();
        const drain = Date.now() + 1000;
        while (Date.now() < drain && gotReader.filter(m => m.t === "ev").length < seq - 1) await delay(5);
        const wait = Date.now() + 1000;
        while (Date.now() < wait && granted() === have) await delay(5);
        expect(granted()).toBeGreaterThan(have);
        budget += granted() - have;
      }
      const result = lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "note", text: pad } });
      expect(result).toBe("ok");
      id = subId(sent);
    }
    const plain = await gate.connect();
    const old = await gate.connect();
    const plainSock = (plain.client as WebSocket & { _socket?: Socket })._socket;
    const oldSock = (old.client as WebSocket & { _socket?: Socket })._socket;
    if (!plainSock || !oldSock) throw new Error("the joiner socket has no underlying socket");
    plainSock.pause();
    oldSock.pause();
    const gotPlain = messages(plain.client);
    const gotOld = messages(old.client);
    lanes.client(plain.server, { t: "sub", node: "pc", sessionId: SID });
    lanes.client(old.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 1 });
    expect(plain.server.bufferedAmount).toBeLessThanOrEqual(LIMITS.eventsBufferBytes);
    expect(old.server.bufferedAmount).toBeLessThanOrEqual(LIMITS.eventsBufferBytes);
    const subs = sent.filter(m => m.t === "session.sub");
    const fresh = subs.at(-1);
    if (subs.length > 1 && fresh) {
      lanes.fromNode("pc", { t: "ev.session.snapshot", subId: fresh.subId, snapshot: { session: { lastSeq: total } } });
      lanes.fromNode("pc", { t: "ev.session", subId: fresh.subId, seq: total + 1, event: { type: "state", state: "idle" } });
    }
    plainSock.resume();
    oldSock.resume();
    await delay(200);
    expect(holes(gotPlain, 0)).toEqual([]);
    expect(holes(gotOld, 1)).toEqual([]);
    expect(gotPlain.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
    expect(gotOld.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
    reader.client.close();
    plain.client.close();
    old.client.close();
  });
});

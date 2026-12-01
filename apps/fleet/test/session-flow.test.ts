// Catch-up has to be a continuous sequence, and it has to fit in the buffer a client is allowed to hold.
// A ring that drops its front, or that keeps more than eventsBufferBytes, leaves a joiner with a gap or a flood.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    const id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 0 } } });
    const total = 2001;
    const granted = () => sent.reduce((sum, m) => sum + Number(m.credit ?? m.n ?? 0), 0);
    for (let seq = 1; seq <= total; seq++) {
      if (seq > granted()) await vi.waitFor(() => expect(granted()).toBeGreaterThanOrEqual(seq));
      lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "state", state: "idle" } });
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

  it("keeps a catch-up inside the buffer when the events are past the byte bound", () => {
    // The grant follows bufferedAmount, which a test sets itself. A loopback buffer's size never decides
    // whether the next credit arrives, and the bytes a joiner would be written are counted here.
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const written: { who: string; bytes: number; msg: Record<string, unknown> }[] = [];
    const open = () => mockSocket(0).ws as WebSocket & { send(s: string): void };
    const track = (who: string, ws: { send(s: string): void }) => {
      const orig = ws.send.bind(ws);
      ws.send = (s: string) => {
        written.push({ who, bytes: Buffer.byteLength(s), msg: JSON.parse(s) as Record<string, unknown> });
        orig(s);
      };
      return ws as unknown as WebSocket;
    };
    const reader = track("reader", open());
    lanes.client(reader, { t: "sub", node: "pc", sessionId: SID });
    let id = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 0 } } });
    const pad = "z".repeat(256 * 1024);
    const total = 40;
    for (let seq = 1; seq <= total; seq++) {
      const result = lanes.fromNode("pc", { t: "ev.session", subId: id, seq, event: { type: "note", text: pad } });
      expect(result).toBe("ok");
      id = subId(sent);
    }
    const plain = track("plain", open());
    const old = track("old", open());
    lanes.client(plain, { t: "sub", node: "pc", sessionId: SID });
    lanes.client(old, { t: "sub", node: "pc", sessionId: SID, fromSeq: 1 });
    const plainBytes = written.filter(w => w.who === "plain").reduce((n, w) => n + w.bytes, 0);
    const oldBytes = written.filter(w => w.who === "old").reduce((n, w) => n + w.bytes, 0);
    expect(plainBytes).toBeLessThanOrEqual(LIMITS.eventsBufferBytes);
    expect(oldBytes).toBeLessThanOrEqual(LIMITS.eventsBufferBytes);
    const subs = sent.filter(m => m.t === "session.sub");
    const fresh = subs.at(-1);
    expect(subs.length).toBeGreaterThan(1);
    expect(fresh).not.toHaveProperty("fromSeq");
    if (fresh) {
      lanes.fromNode("pc", { t: "ev.session.snapshot", subId: fresh.subId, snapshot: { session: { lastSeq: total } } });
      lanes.fromNode("pc", { t: "ev.session", subId: fresh.subId, seq: total + 1, event: { type: "state", state: "idle" } });
    }
    const gotPlain = written.filter(w => w.who === "plain").map(w => w.msg);
    const gotOld = written.filter(w => w.who === "old").map(w => w.msg);
    expect(holes(gotPlain, 0)).toEqual([]);
    expect(holes(gotOld, 1)).toEqual([]);
    expect(gotPlain.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
    expect(gotOld.filter(m => m.t === "ev").map(m => m.seq)).toContain(total + 1);
  });
});

describe("a viewer without fromSeq", () => {
  it("gets a current snapshot when the open subscription was resumed with fromSeq", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const first = await gate.connect();
    const gotFirst = messages(first.client);
    lanes.client(first.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 50 });
    const resumed = subId(sent);
    expect(sent.find(m => m.t === "session.sub")).toMatchObject({ fromSeq: 50 });
    lanes.fromNode("pc", { t: "ev.session", subId: resumed, seq: 50, event: { type: "state", state: "idle" } });
    lanes.fromNode("pc", { t: "ev.session", subId: resumed, seq: 51, event: { type: "state", state: "idle" } });
    const second = await gate.connect();
    const gotSecond = messages(second.client);
    lanes.client(second.server, { t: "sub", node: "pc", sessionId: SID });
    const asked = sent.filter(m => m.t === "session.sub");
    const fresh = asked.at(-1);
    expect(asked.length).toBe(2);
    expect(fresh).not.toHaveProperty("fromSeq");
    if (!fresh) return;
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: fresh.subId, snapshot: { session: { lastSeq: 51, title: "ノート" } } });
    lanes.fromNode("pc", { t: "ev.session", subId: fresh.subId, seq: 52, event: { type: "state", state: "running" } });
    await delay(40);
    expect(gotSecond.some(m => m.t === "snapshot")).toBe(true);
    expect(holes(gotSecond, 0)).toEqual([]);
    expect(gotSecond.filter(m => m.t === "ev").map(m => m.seq)).toEqual([52]);
    expect(gotFirst.filter(m => m.t === "ev").map(m => m.seq)).toEqual([50, 51, 52]);
    first.client.close();
    second.client.close();
  });

  it("still gets a snapshot when a refresh meets a daemon restart", async () => {
    const gate = await openSockets();
    closes.push(() => gate.close());
    const sent: Record<string, unknown>[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; });
    const first = await gate.connect();
    messages(first.client);
    lanes.client(first.server, { t: "sub", node: "pc", sessionId: SID, fromSeq: 15 });
    lanes.fromNode("pc", { t: "ev.session", subId: subId(sent), seq: 15, event: { type: "state", state: "idle" } });
    const during = await gate.connect();
    const gotDuring = messages(during.client);
    lanes.client(during.server, { t: "sub", node: "pc", sessionId: SID });
    expect(subId(sent) === sent[0]?.subId).toBe(false);
    expect(lanes.fromNode("pc", { t: "ev.session.end", subId: subId(sent), reason: "daemon_restart" })).toBe("ok");
    lanes.daemonUp("pc");
    const again = sent.filter(m => m.t === "session.sub");
    expect(again.at(-1)).not.toHaveProperty("fromSeq");
    const joiner = await gate.connect();
    const gotJoiner = messages(joiner.client);
    lanes.client(joiner.server, { t: "sub", node: "pc", sessionId: SID });
    const fresh = subId(sent);
    lanes.fromNode("pc", { t: "ev.session.snapshot", subId: fresh, snapshot: { session: { lastSeq: 16, title: "notes" } } });
    lanes.fromNode("pc", { t: "ev.session", subId: fresh, seq: 17, event: { type: "state", state: "idle" } });
    await delay(40);
    expect(gotDuring.some(m => m.t === "snapshot")).toBe(true);
    expect(gotJoiner.some(m => m.t === "snapshot")).toBe(true);
    expect(holes(gotJoiner, 0)).toEqual([]);
    expect(gotJoiner.filter(m => m.t === "ev").map(m => m.seq)).toEqual([17]);
    first.client.close();
    during.client.close();
    joiner.client.close();
  });

  it("ends a subscription for a second snapshot and ignores frames for the ended subscription", () => {
    const sent: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    const lanes = new SessionLanes((_node, m) => { sent.push(m as unknown as Record<string, unknown>); return true; }, undefined, why => warnings.push(why));
    const ws = mockSocket(0).ws;
    lanes.client(ws as never, { t: "sub", node: "pc", sessionId: SID });
    const id = subId(sent);
    expect(lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 1 } } })).toBe("ok");
    expect(lanes.fromNode("pc", { t: "ev.session.snapshot", subId: id, snapshot: { session: { lastSeq: 1 } } })).toBe("ok");
    expect(sent.at(-1)).toMatchObject({ t: "session.unsub", subId: id });
    expect(warnings).toEqual([expect.stringContaining("a second snapshot")]);
    const other = mockSocket(0).ws;
    lanes.client(other as never, { t: "sub", node: "pc", sessionId: "other-session" });
    const endId = subId(sent);
    expect(lanes.fromNode("pc", { t: "ev.session.end", subId: endId, reason: "removed" })).toBe("ok");
    expect(lanes.fromNode("pc", { t: "ev.session.end", subId: endId, reason: "removed" })).toBe("ok");
  });
});

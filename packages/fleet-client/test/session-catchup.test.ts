// A snapshot that names the session's lastSeq is the floor a reconnect subscribes from. Events at or below it
// are not handed again. `removed` ends the stream instead of subscribing forever.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { FleetClient } from "../src/fleet-client.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

type Sub = { t?: string; fromSeq?: number };

function serve(onSub: (ws: WebSocket, msg: Sub, n: number) => void): Promise<{ path: string; subs: Sub[]; close(): Promise<void> }> {
  const dir = mkdtempSync(join("/tmp", "fc-"));
  const path = join(dir, "s.sock");
  const subs: Sub[] = [];
  const sockets = new Set<WebSocket>();
  const http: Server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  let connections = 0;
  http.on("upgrade", (req, socket, head) => {
    if (req.url !== "/v1/sessions") { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", ws => {
    connections += 1;
    const n = connections;
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", raw => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
      const msg = JSON.parse(text) as Sub;
      subs.push(msg);
      if (msg.t === "sub") onSub(ws, msg, n);
    });
  });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(path, () => resolve({
      path, subs,
      close: () => new Promise(done => {
        for (const ws of sockets) ws.terminate();
        wss.close();
        http.close(() => { rmSync(dir, { recursive: true, force: true }); done(); });
      }),
    }));
  });
}

const ev = (seq: number) => JSON.stringify({ t: "ev", node: "pc", sessionId: SID, seq, event: { type: "state", state: "idle" } });

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

describe("a session stream after a snapshot", () => {
  it("does not hand events a mid-stream snapshot already holds", async () => {
    const srv = await serve((ws, _msg, n) => {
      if (n === 1) {
        ws.send(JSON.stringify({ t: "snapshot", node: "pc", sessionId: SID, snapshot: { session: { lastSeq: 10, title: "ノート" } } }));
        ws.close();
        return;
      }
      ws.send(ev(8));
      ws.send(ev(9));
      ws.send(ev(10));
      ws.send(ev(11));
    });
    open.push(srv);
    const seen: number[] = [];
    const handle = new FleetClient(srv.path).sessions({
      node: "pc", sessionId: SID,
      onSnapshot: () => {},
      onEvent: row => { seen.push(row.seq); },
      onEnd: () => {},
    });
    try {
      const end = Date.now() + 4000;
      while (Date.now() < end && seen[0] !== 11) await delay(20);
      expect(srv.subs.map(s => s.fromSeq)).toEqual([undefined, 11]);
      expect(seen).toEqual([11]);
    } finally {
      handle.close();
    }
  });

  // Hub relay round 05's ruling: the daemon's time for an event is handed on with it. A fleet from before it sends none.
  it("hands on each event's daemon time, and none for an event that came without one", async () => {
    const at = "2026-11-29T06:12:30.123Z";
    const srv = await serve(ws => {
      ws.send(JSON.stringify({ t: "snapshot", node: "pc", sessionId: SID, snapshot: { session: { lastSeq: 0 } } }));
      ws.send(JSON.stringify({ t: "ev", node: "pc", sessionId: SID, seq: 1, event: { type: "state", state: "running" }, at }));
      ws.send(ev(2));
    });
    open.push(srv);
    const seen: { seq: number; at: string | null; has: boolean }[] = [];
    const handle = new FleetClient(srv.path).sessions({
      node: "pc", sessionId: SID,
      onSnapshot: () => {},
      onEvent: row => { seen.push({ seq: row.seq, at: row.at ?? null, has: "at" in row }); },
      onEnd: () => {},
    });
    try {
      const end = Date.now() + 4000;
      while (Date.now() < end && seen.length < 2) await delay(20);
      expect(seen).toEqual([{ seq: 1, at, has: true }, { seq: 2, at: null, has: false }]);
    } finally {
      handle.close();
    }
  });

  it("does not subscribe again after the daemon says the session is gone", async () => {
    const srv = await serve((ws, _msg, n) => {
      if (n === 1) ws.send(JSON.stringify({ t: "end", node: "pc", sessionId: SID, reason: "removed" }));
    });
    open.push(srv);
    const reasons: string[] = [];
    const handle = new FleetClient(srv.path).sessions({
      node: "pc", sessionId: SID,
      onSnapshot: () => {},
      onEvent: () => {},
      onEnd: end => { reasons.push(end.reason); },
    });
    try {
      const end = Date.now() + 2000;
      while (Date.now() < end && reasons.length === 0) await delay(20);
      await delay(1200);
      expect(reasons).toEqual(["removed"]);
      expect(srv.subs).toHaveLength(1);
    } finally {
      handle.close();
    }
  });
});

// Hub relay R1: a frame the daemon sends whole reaches the relay whole. One event can be as large as one message from
// its node (LIMITS.partMessageBytes, 32 MiB), a tool's whole input; the events socket's 8 MiB cap would close the
// stream on it, and every reconnect would ask for that event again.
describe("a large session event", () => {
  it("hands on an event bigger than the events socket's frames, whole", async () => {
    const big = "y".repeat(12 * 1024 * 1024);
    const srv = await serve(ws => {
      ws.send(JSON.stringify({ t: "snapshot", node: "pc", sessionId: SID, snapshot: { session: { lastSeq: 0 } } }));
      ws.send(JSON.stringify({ t: "ev", node: "pc", sessionId: SID, seq: 1, event: { type: "action.requested", action: { input: { content: big } } } }));
    });
    open.push(srv);
    const sizes: number[] = [];
    const handle = new FleetClient(srv.path).sessions({
      node: "pc", sessionId: SID,
      onSnapshot: () => {},
      onEvent: row => {
        const action = (row.event as { action?: { input?: { content?: string } } }).action;
        sizes.push(action?.input?.content?.length ?? 0);
      },
      onEnd: () => {},
    });
    try {
      const end = Date.now() + 8000;
      while (Date.now() < end && sizes.length === 0) await delay(20);
      expect({ sizes, subscribes: srv.subs.length }).toEqual({ sizes: [big.length], subscribes: 1 });
    } finally {
      handle.close();
    }
  });
});

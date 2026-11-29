// FleetClient's session calls (ADR-0046, D10). The server below is the fleet's socket as the client will speak it.
// Both tests fail first because sessionOp and sessions are not on the client yet.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { FleetClient } from "../src/fleet-client.ts";

const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const STORE = "6b4e1a20-7c3d-4f5a-9b8e-1d2c3b4a5960";

type Sub = { t?: string; node?: string; sessionId?: string; fromSeq?: number };

type Script = {
  path: string;
  posts: unknown[];
  subs: Sub[];
  close(): Promise<void>;
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const ANSWER = {
  ok: true,
  result: { ok: true, sessionId: SID, laneId: `pc.session.${SID}` },
  store: STORE,
  storeSeq: 1,
  invVersion: 1,
};

function scripted(): Promise<Script> {
  const dir = mkdtempSync(join("/tmp", "fc-"));
  const path = join(dir, "s.sock");
  const posts: unknown[] = [];
  const subs: Sub[] = [];
  const sockets = new Set<WebSocket>();
  const http: Server = createServer((req, res) => {
    void (async () => {
      const text = await readBody(req);
      if (req.method === "POST" && req.url === "/v1/op") {
        posts.push(text ? JSON.parse(text) as unknown : null);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(ANSWER));
        return;
      }
      res.writeHead(404);
      res.end();
    })().catch(() => { res.writeHead(500); res.end(); });
  });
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
      if (n === 1 && msg.t === "sub") {
        ws.send(JSON.stringify({ t: "snapshot", node: msg.node, sessionId: msg.sessionId, snapshot: { title: "notes" } }));
        ws.send(JSON.stringify({ t: "ev", node: msg.node, sessionId: msg.sessionId, seq: 7, event: { type: "state", state: "idle" } }));
        ws.close();
      }
    });
  });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(path, () => {
      http.off("error", reject);
      resolve({
        path, posts, subs,
        close: () => new Promise(done => {
          for (const ws of sockets) ws.terminate();
          wss.close();
          http.close(() => { rmSync(dir, { recursive: true, force: true }); done(); });
        }),
      });
    });
  });
}

const open: Script[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

type SessionOp = (this: FleetClient, target: { node: string }, op: string, args: unknown, opts: { personId: string; key?: string }) => Promise<unknown>;
type Sessions = (this: FleetClient, o: {
  node: string; sessionId: string; fromSeq?: number;
  onSnapshot: (snapshot: unknown) => void;
  onEvent: (ev: { seq: number; event: unknown }) => void;
  onEnd: (end: { reason: string }) => void;
}) => { close(): void; lastSeq(): number | null };

describe("FleetClient session lanes", () => {
  it("sends sessionOp as the person given in the options, ahead of any person in the arguments", async () => {
    const srv = await scripted();
    open.push(srv);
    const client = new FleetClient(srv.path);
    const sessionOp = (client as { sessionOp?: SessionOp }).sessionOp;
    expect(typeof sessionOp).toBe("function");
    if (!sessionOp) return;
    await sessionOp.call(client, { node: "pc" }, "session.create", {
      as: { personId: "bea-cole" }, title: "notes", cwd: "/work/notes", engine: "claude",
    }, { personId: "ada-lane", key: "hub:ada" });
    expect(srv.posts).toEqual([expect.objectContaining({
      node: "pc", op: "session.create", key: "hub:ada",
      args: expect.objectContaining({ as: { personId: "ada-lane" }, title: "notes" }),
    })]);
  });

  it("resubscribes sessions() from the last event seq plus one", async () => {
    const srv = await scripted();
    open.push(srv);
    const client = new FleetClient(srv.path);
    const sessions = (client as { sessions?: Sessions }).sessions;
    expect(typeof sessions).toBe("function");
    if (!sessions) return;
    const seen: number[] = [];
    const handle = sessions.call(client, {
      node: "pc", sessionId: SID,
      onSnapshot: () => {},
      onEvent: ev => { seen.push(ev.seq); },
      onEnd: () => {},
    });
    try {
      const end = Date.now() + 8000;
      while (Date.now() < end && !srv.subs.some(s => s.fromSeq === 8)) await delay(50);
      expect(srv.subs.map(s => s.fromSeq)).toEqual([undefined, 8]);
      expect(handle.lastSeq()).toBe(7);
      expect(seen).toEqual([7]);
    } finally {
      handle.close();
    }
  });
});

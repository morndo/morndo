// A tap between the hub and a real morndo-fleet's client socket. Every request and WebSocket frame goes to the real
// fleet and its real answer comes back unchanged: the tap decides nothing. It records what the hub sent (each /v1/op
// with its key and person, each delivery, each /v1/sessions stream and its sub frames) and what the fleet answered, so
// a test can say "the fleet refused this op" or "the hub opened three subscriptions" from what really crossed the
// socket. `down()` takes the socket away, as a fleet that has not started yet; `up()` brings it back.
import { mkdirSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";

export type TappedOp = {
  op: string;
  node: string | null;
  key: string | null;
  personId: string | null;
  args: Record<string, unknown>;
  status: number;
  answer: unknown;
};

export type TappedDelivery = { id: string; lane: string | null; text: string; status: number; answer: unknown };

export type TappedStream = {
  path: string;
  open: boolean;
  subs: { sessionId: string; fromSeq: number | null }[];
  received: { t: string; seq: number | null; reason: string | null }[];
};

export type FleetTap = {
  socketPath: string;
  ops: TappedOp[];
  deliveries: TappedDelivery[];
  streams: TappedStream[];
  /** Streams on WS /v1/sessions whose sub frames name this session. */
  sessionStreams(sessionId: string): TappedStream[];
  opsOf(name: string): TappedOp[];
  /** Forget what was recorded so far. Streams still open stay listed. */
  reset(): void;
  up(): Promise<void>;
  down(): Promise<void>;
  close(): Promise<void>;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const LARGE = 64 << 20;

function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

function parse(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

// A close code ws may send on: the rest (1005, 1006, 1015) only say how a socket ended.
const sendable = (code: number) => (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);

export async function startFleetTap(upstream: string, socketPath: string, o: { down?: boolean } = {}): Promise<FleetTap> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  const ops: TappedOp[] = [];
  const deliveries: TappedDelivery[] = [];
  const streams: TappedStream[] = [];
  const sockets = new Set<Socket>();
  const pairs = new Set<{ client: WebSocket; fleet: WebSocket }>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: LARGE });
  let server: Server | null = null;

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = new URL(req.url ?? "/", "http://fleet").pathname;
      const sent = req.method === "POST" ? parse(body.toString("utf8")) : null;
      const out = request({ socketPath: upstream, method: req.method, path: req.url, headers: req.headers }, answer => {
        const back: Buffer[] = [];
        answer.on("data", (c: Buffer) => back.push(c));
        answer.on("end", () => {
          const data = Buffer.concat(back);
          const status = answer.statusCode ?? 0;
          const value = parse(data.toString("utf8"));
          if (req.method === "POST" && path === "/v1/op" && isRecord(sent)) {
            const args = isRecord(sent.args) ? sent.args : {};
            const as = isRecord(args.as) ? args.as : {};
            ops.push({
              op: text(sent.op) ?? "", node: text(sent.node), key: text(sent.key), personId: text(as.personId), args, status, answer: value,
            });
          }
          if (req.method === "POST" && path === "/v1/deliveries" && isRecord(sent)) {
            deliveries.push({ id: text(sent.id) ?? "", lane: text(sent.lane), text: text(sent.text) ?? "", status, answer: value });
          }
          res.writeHead(status, answer.headers);
          res.end(data);
        });
        answer.on("error", () => res.destroy());
      });
      out.on("error", () => res.destroy());
      out.end(body);
    });
  };

  const onUpgrade = (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    wss.handleUpgrade(req, socket, head, client => {
      const path = new URL(req.url ?? "/", "http://fleet").pathname;
      const stream: TappedStream = { path, open: true, subs: [], received: [] };
      streams.push(stream);
      const headers: Record<string, string> = {};
      const named = req.headers["x-morndo-client"];
      if (typeof named === "string") headers["x-morndo-client"] = named;
      const fleet = new WebSocket(`ws://fleet${req.url ?? "/"}`, { headers, maxPayload: LARGE, createConnection: () => createConnection(upstream) });
      const pair = { client, fleet };
      pairs.add(pair);
      const queued: string[] = [];
      const end = () => {
        stream.open = false;
        pairs.delete(pair);
      };
      client.on("message", raw => {
        const line = utf8(raw);
        const value = parse(line);
        if (isRecord(value) && value.t === "sub" && typeof value.sessionId === "string") {
          stream.subs.push({ sessionId: value.sessionId, fromSeq: typeof value.fromSeq === "number" ? value.fromSeq : null });
        }
        if (fleet.readyState === WebSocket.OPEN) fleet.send(line);
        else queued.push(line);
      });
      fleet.on("open", () => { for (const line of queued.splice(0)) fleet.send(line); });
      fleet.on("message", raw => {
        const line = utf8(raw);
        const value = parse(line);
        if (isRecord(value) && typeof value.t === "string") {
          stream.received.push({ t: value.t, seq: typeof value.seq === "number" ? value.seq : null, reason: text(value.reason) });
        }
        if (client.readyState === WebSocket.OPEN) client.send(line);
      });
      client.on("close", code => {
        end();
        if (fleet.readyState === WebSocket.OPEN && sendable(code)) fleet.close(code);
        else fleet.terminate();
      });
      fleet.on("close", code => {
        end();
        if (client.readyState === WebSocket.OPEN && sendable(code)) client.close(code);
        else client.terminate();
      });
      client.on("error", () => client.terminate());
      fleet.on("error", () => { end(); client.terminate(); });
    });
  };

  const tap: FleetTap = {
    socketPath, ops, deliveries, streams,
    sessionStreams: sessionId => streams.filter(s => s.path === "/v1/sessions" && s.subs.some(sub => sub.sessionId === sessionId)),
    opsOf: name => ops.filter(op => op.op === name),
    reset() {
      ops.splice(0);
      deliveries.splice(0);
      const open = streams.filter(stream => stream.open);
      streams.splice(0, streams.length, ...open);
    },
    async up() {
      if (server) return;
      rmSync(socketPath, { force: true });
      const next = createServer(onRequest);
      next.on("connection", socket => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      next.on("upgrade", (req, socket, head) => onUpgrade(req, socket as Socket, head));
      await new Promise<void>((resolve, reject) => {
        next.once("error", reject);
        next.listen(socketPath, () => { next.off("error", reject); resolve(); });
      });
      server = next;
    },
    async down() {
      const was = server;
      server = null;
      for (const pair of [...pairs]) { pair.client.terminate(); pair.fleet.terminate(); }
      pairs.clear();
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
      if (was) await new Promise<void>(resolve => was.close(() => resolve()));
      rmSync(socketPath, { force: true });
    },
    async close() {
      await tap.down();
      wss.close();
    },
  };
  if (!o.down) await tap.up();
  return tap;
}

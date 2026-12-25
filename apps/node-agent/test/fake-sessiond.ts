// An in-process stand-in for morndo-sessiond (ADR-0046): newline-delimited JSON-RPC on a Unix socket, the same shape
// the cockpit stand-in's tests speak. One process, no binary. `by` on each call is the initialize client name, which
// is what action.resolved reports.
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { ClaudeReadiness } from "@morndo/protocol";

export type DaemonCall = { method: string; params: Record<string, unknown>; id: number | null; by: string };

type Session = {
  sessionId: string;
  title: string;
  engine: string;
  cwd: string;
  state: string;
  createdAt: string;
  params: Record<string, unknown>;
  events: { seq: number; at: string; event: Record<string, unknown> }[];
};

type Conn = { socket: Socket; name: string };

export type FakeSessiond = {
  socketPath: string;
  calls: DaemonCall[];
  /** The calls carried out. A repeat of a key the fake has seen (protocol 1.5 and later) is answered, not carried out. */
  acted: DaemonCall[];
  dials: number;
  version: string;
  itemText: string;
  /** Bytes of padding in a subscribe snapshot, so a test can push the snapshot over one fleet frame. */
  snapshotBytes: number;
  resyncOnSubscribe: boolean;
  openNames(): string[];
  names(): string[];
  direct(method: string, params: Record<string, unknown>, by?: string): Promise<unknown>;
  failNext(method: string, error: { code: number; message: string }): void;
  dropNext(method: string): void;
  /** The next call of `method` is carried out, then the connection drops before its reply. */
  dropAfterNext(method: string): void;
  /** The next call of `method` is never answered (and never carried out). */
  stallNext(method: string): void;
  /** The next call of `method` is carried out and never answered. */
  swallowNext(method: string): void;
  /** The next call of `method` is carried out at once and answered after `ms`. */
  delayNext(method: string, ms: number): void;
  /** Runs before the next call of `method` is answered, refused or dropped, with its params. */
  beforeNext(method: string, f: (params: Record<string, unknown>) => void): void;
  push(sessionId: string, event: Record<string, unknown>): number;
  /** The next subscribe's answer and then this event leave in one write, so the node reads both at once. */
  joinNextSubscribe(event: Record<string, unknown>): void;
  close(): Promise<void>;
};

const PROTOCOL = "1.3.0";
// From this protocol on, the acting calls take an idempotency key: a repeat answers the first outcome.
const KEYED = /^1\.(?:[5-9]|\d{2,})\./;

function write(socket: Socket, value: unknown) {
  socket.write(`${JSON.stringify(value)}\n`);
}

function info(s: Session) {
  return {
    sessionId: s.sessionId, title: s.title, engine: s.engine, cwd: s.cwd, state: s.state,
    pendingActions: 0, createdAt: s.createdAt, lastSeq: s.events.at(-1)?.seq ?? 0,
  };
}

export async function startFakeSessiond(socketPath: string, o: {
  refuse?: boolean; version?: string; protocol?: string; engineStatus?: () => ClaudeReadiness;
} = {}): Promise<FakeSessiond> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });
  const version = o.version ?? "9.9.9-test";
  const protocol = o.protocol ?? PROTOCOL;
  const keyed = KEYED.test(protocol);
  const calls: DaemonCall[] = [];
  const acted: DaemonCall[] = [];
  const names: string[] = [];
  const conns = new Set<Conn>();
  const sessions = new Map<string, Session>();
  const subscribers = new Map<string, Set<Socket>>();
  const fail = new Map<string, { code: number; message: string }>();
  const drop = new Set<string>();
  const dropAfter = new Set<string>();
  const stall = new Set<string>();
  const swallow = new Set<string>();
  const delay = new Map<string, number>();
  // Outcomes by method and key, kept as the daemon keeps them: the first answer to a key is every repeat's answer.
  const outcomes = new Map<string, unknown>();
  const before = new Map<string, (params: Record<string, unknown>) => void>();
  let dials = 0;
  let closed = false;
  let afterReply: (() => void) | null = null;
  let joined: Record<string, unknown> | null = null;
  let server!: Server;
  const api: FakeSessiond = {
    socketPath, calls, acted, get dials() { return dials; }, set dials(n) { dials = n; }, version,
    itemText: "hello from the session", snapshotBytes: 0, resyncOnSubscribe: false,
    openNames: () => [...conns].filter(c => !c.socket.destroyed).map(c => c.name),
    names: () => [...names],
    direct: (method, params, by) => rpc(socketPath, method, params, by),
    failNext: (method, error) => { fail.set(method, error); },
    dropNext: method => { drop.add(method); },
    dropAfterNext: method => { dropAfter.add(method); },
    stallNext: method => { stall.add(method); },
    swallowNext: method => { swallow.add(method); },
    delayNext: (method, ms) => { delay.set(method, ms); },
    beforeNext: (method, f) => { before.set(method, f); },
    push(sessionId, event) {
      const s = sessions.get(sessionId);
      if (!s) throw new Error(`no session ${sessionId}`);
      const seq = (s.events.at(-1)?.seq ?? 0) + 1;
      const row = { seq, at: new Date().toISOString(), event };
      s.events.push(row);
      if (event.type === "state" && typeof event.state === "string") s.state = event.state;
      for (const socket of subscribers.get(sessionId) ?? []) {
        write(socket, { jsonrpc: "2.0", method: "session.event", params: { sessionId, ...row } });
      }
      return seq;
    },
    joinNextSubscribe: event => { joined = event; },
    close: () => new Promise(resolve => {
      if (closed) { resolve(); return; }
      closed = true;
      for (const c of conns) c.socket.destroy();
      server.close(() => { rmSync(dirname(socketPath), { recursive: true, force: true }); resolve(); });
    }),
  };

  server = createServer(socket => {
    dials += 1;
    if (o.refuse) { socket.destroy(); return; }
    const conn: Conn = { socket, name: "" };
    conns.add(conn);
    let buf = "";
    socket.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) handle(conn, line);
        nl = buf.indexOf("\n");
      }
    });
    socket.on("close", () => {
      conns.delete(conn);
      for (const set of subscribers.values()) set.delete(socket);
    });
    socket.on("error", () => { socket.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  return api;

  function handle(conn: Conn, line: string) {
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try { msg = JSON.parse(line) as typeof msg; } catch { return; }
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params as Record<string, unknown> : {};
    const id = typeof msg.id === "number" ? msg.id : null;
    if (method === "initialize") {
      const client = params.client as { name?: unknown } | undefined;
      conn.name = typeof client?.name === "string" ? client.name : "";
      names.push(conn.name);
    }
    const call = { method, params, id, by: conn.name };
    calls.push(call);
    if (id === null) return;
    const first = before.get(method);
    if (first) { before.delete(method); first(params); }
    // A repeat of a key the fake has carried out: the first outcome, and nothing is done again.
    const keyName = keyed && typeof params.idempotencyKey === "string" ? `${method}\n${params.idempotencyKey}` : null;
    if (keyName !== null && outcomes.has(keyName)) { write(conn.socket, { jsonrpc: "2.0", id, result: outcomes.get(keyName) }); return; }
    if (stall.delete(method)) return;
    if (drop.delete(method)) { conn.socket.destroy(); return; }
    if (dropAfter.delete(method)) { carry(conn, call, keyName); conn.socket.destroy(); return; }
    const error = fail.get(method);
    if (error) { fail.delete(method); write(conn.socket, { jsonrpc: "2.0", id, error }); return; }
    if (method === "engine.status" && !o.engineStatus) {
      write(conn.socket, { jsonrpc: "2.0", id, error: { code: -32601, message: "there is no method engine.status" } });
      return;
    }
    afterReply = null;
    const result = carry(conn, call, keyName);
    if (swallow.delete(method)) return;
    if (method === "session.subscribe" && joined && !(result instanceof Error)) {
      const event = joined;
      joined = null;
      conn.socket.cork();
      answer(conn, id, result);
      api.push(String(params.sessionId), event);
      conn.socket.uncork();
      return;
    }
    const wait = delay.get(method);
    if (wait !== undefined) {
      delay.delete(method);
      setTimeout(() => { if (!conn.socket.destroyed) answer(conn, id, result); }, wait);
      return;
    }
    answer(conn, id, result);
  }

  function carry(conn: Conn, call: DaemonCall, keyName: string | null): unknown {
    const result = dispatch(conn, call.method, call.params);
    acted.push(call);
    if (keyName !== null && !(result instanceof Error)) outcomes.set(keyName, result);
    return result;
  }

  function answer(conn: Conn, id: number, result: unknown) {
    if (result instanceof Error) write(conn.socket, { jsonrpc: "2.0", id, error: { code: -32602, message: result.message } });
    else {
      write(conn.socket, { jsonrpc: "2.0", id, result });
      const follow = afterReply as (() => void) | null;
      afterReply = null;
      follow?.();
    }
  }

  function dispatch(conn: Conn, method: string, params: Record<string, unknown>): unknown {
    if (method === "initialize") {
      return { protocolVersion: protocol, engines: ["claude", "pty"], server: { name: "morndo-sessiond", version } };
    }
    if (method === "engine.status") return { readiness: params.engine === "claude" ? o.engineStatus?.() : "unknown" };
    if (method === "session.list") return { sessions: [...sessions.values()].map(info) };
    if (method === "session.create") {
      const session: Session = {
        sessionId: randomUUID(), title: typeof params.title === "string" ? params.title : "", engine: typeof params.engine === "string" ? params.engine : "claude",
        cwd: typeof params.cwd === "string" ? params.cwd : "", state: "idle", createdAt: new Date().toISOString(), params, events: [],
      };
      sessions.set(session.sessionId, session);
      return info(session);
    }
    if (method === "session.get") {
      const s = sessions.get(String(params.sessionId));
      if (!s) return new Error("no such session");
      return info(s);
    }
    if (method === "session.history") {
      const text = api.itemText.length > 65_536 ? api.itemText.slice(0, 65_536) : api.itemText;
      return {
        items: [{ itemId: "item-1", kind: "user", text, truncated: api.itemText.length > 65_536 }],
        more: false,
      };
    }
    if (method === "session.item") {
      return { item: { itemId: String(params.itemId), kind: "user", text: api.itemText, truncated: false } };
    }
    if (method === "session.subscribe") {
      const sessionId = String(params.sessionId);
      const s = sessions.get(sessionId);
      if (!s) return new Error("no such session");
      if (api.resyncOnSubscribe) {
        write(conn.socket, { jsonrpc: "2.0", method: "session.resync", params: { sessionId, lastSeq: s.events.at(-1)?.seq ?? 0 } });
        return new Error("replay unavailable");
      }
      const set = subscribers.get(sessionId) ?? new Set<Socket>();
      set.add(conn.socket);
      subscribers.set(sessionId, set);
      // As the daemon does: a seq past the log's end cannot be replayed from, so it is answered with a snapshot.
      const from = typeof params.fromSeq === "number" && params.fromSeq <= (s.events.at(-1)?.seq ?? 0) + 1 ? params.fromSeq : null;
      if (from !== null) {
        afterReply = () => {
          for (const row of s.events) if (row.seq >= from) write(conn.socket, { jsonrpc: "2.0", method: "session.event", params: { sessionId, ...row } });
        };
        return { mode: "replay", nextSeq: from };
      }
      const pad = api.snapshotBytes > 0 ? "x".repeat(api.snapshotBytes) : "";
      return {
        mode: "snapshot", nextSeq: (s.events.at(-1)?.seq ?? 0) + 1,
        snapshot: {
          session: info(s), pendingActions: [],
          items: pad ? [{ itemId: "snap", kind: "user", text: pad, truncated: false }] : [],
        },
      };
    }
    if (method === "session.unsubscribe") {
      subscribers.get(String(params.sessionId))?.delete(conn.socket);
      return {};
    }
    if (method.startsWith("session.")) return {};
    return new Error(`unknown method ${method}`);
  }
}

function rpc(socketPath: string, method: string, params: Record<string, unknown>, by = "probe"): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`session daemon: no answer to ${method}`)); }, 3000);
    const finish = (fn: () => void) => { clearTimeout(timer); sock.destroy(); fn(); };
    sock.on("data", chunk => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (msg.id === 2) {
            finish(() => (msg.error ? reject(new Error(msg.error.message ?? "rpc error")) : resolve(msg.result)));
            return;
          }
        } catch { /* a partial line already waited for its newline */ }
        nl = buf.indexOf("\n");
      }
    });
    sock.on("error", e => finish(() => reject(e)));
    sock.on("connect", () => {
      write(sock, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, client: { name: by, version: "test" } } });
      write(sock, { jsonrpc: "2.0", id: 2, method, params });
    });
  });
}

// The Mac app's session socket, one JSON-RPC text frame per message, over the fleet (ADR-0046).
// The stand-in's method set. create, list, stop, restart and remove are not on this socket.
// A person's `by` is the principal's display name; the fleet still hears the id `owner`.
import type { WebSocket, RawData } from "ws";
import type { CockpitSessions } from "../application/cockpit-sessions.ts";

const OUTPUT_LIMIT = 32 * 1024 * 1024;
const MAX_PENDING = 128;
const NO_HOST = -32051;
const FORBIDDEN = -32050;
const RESTART = "The session host restarted. Reconnect to resume.";
const METHODS = new Set([
  "session.get", "session.subscribe", "session.unsubscribe", "session.history", "session.item", "session.action",
  "session.send", "session.answer", "session.interrupt", "session.input", "session.resize",
  "session.setModel", "session.setPermissionMode",
]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

// The id `owner` is the fleet's person. The app shows the workspace's name for that person.
function present(value: unknown, name: string): unknown {
  if (Array.isArray(value)) return value.map(item => present(item, name));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = key === "by" && item === "owner" ? name : present(item, name);
  return out;
}

function lastSeq(snapshot: unknown): number {
  if (!isRecord(snapshot) || !isRecord(snapshot.session) || typeof snapshot.session.lastSeq !== "number") return 0;
  return snapshot.session.lastSeq;
}

type Sub = { node: string; close(): void; ended: boolean };

/** Serve one cockpit session socket. Returns the function that drops it. */
export function relayCockpitSessions(ws: WebSocket, hub: CockpitSessions): () => void {
  const subs = new Map<string, Sub>();
  let ready = false;
  let handshake: Promise<boolean> | null = null;
  let waiting = 0;
  const send = (line: string) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > OUTPUT_LIMIT) { ws.close(1013, "Reconnect to resume"); return; }
    ws.send(line);
  };
  const reply = (frame: unknown) => send(JSON.stringify(frame));
  const fail = (id: unknown, code: number, message: string) => reply({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  const endSub = (sessionId: string) => {
    const sub = subs.get(sessionId);
    if (!sub || sub.ended) return;
    sub.ended = true;
    sub.close();
    subs.delete(sessionId);
    send(JSON.stringify({ jsonrpc: "2.0", method: "session.unsubscribed", params: { sessionId, reason: "forbidden" } }));
  };
  const stopGone = hub.onGone(sessionId => endSub(sessionId));
  const stopHost = hub.onHostDown(node => {
    const touched = [...subs.values()].some(sub => sub.node === node);
    if (subs.size === 0 || touched) ws.close(1012, RESTART);
  });

  const forward = (id: unknown, hasId: boolean, method: string, params: Record<string, unknown>) => {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const live = hub.live(sessionId);
    if (!live) { if (hasId) fail(id, FORBIDDEN, "This person cannot use that session."); return; }
    if (method === "session.unsubscribe") {
      subs.get(sessionId)?.close();
      subs.delete(sessionId);
      if (hasId) reply({ jsonrpc: "2.0", id, result: { ok: true } });
      return;
    }
    if (method === "session.subscribe") {
      const sub = hub.watch(live.node, sessionId, {
        snapshot: snapshot => {
          if (!hub.live(sessionId)) { endSub(sessionId); if (hasId) fail(id, FORBIDDEN, "This person cannot use that session."); return; }
          if (hasId) reply({
            jsonrpc: "2.0", id,
            result: { mode: "snapshot", snapshot: present(snapshot, hub.displayName), nextSeq: lastSeq(snapshot) + 1 },
          });
        },
        event: event => {
          if (!hub.live(sessionId)) { endSub(sessionId); return; }
          send(JSON.stringify({ jsonrpc: "2.0", method: "session.event", params: present(event, hub.displayName) }));
        },
        end: reason => {
          if (reason === "removed" || !hub.live(sessionId)) endSub(sessionId);
          else if (reason === "resync") ws.close(1012, RESTART);
        },
      });
      subs.set(sessionId, { node: live.node, close: () => sub.close(), ended: false });
      return;
    }
    void hub.call(live.node, method, params).then(value => {
      if (!hub.live(sessionId)) { endSub(sessionId); if (hasId) fail(id, FORBIDDEN, "This person cannot use that session."); return; }
      if (!hasId) return;
      if (isRecord(value) && value.ok === true && "result" in value) reply({ jsonrpc: "2.0", id, result: present(value.result, hub.displayName) });
      else {
        const code = isRecord(value) && isRecord(value.error) && isRecord(value.error.detail) && typeof value.error.detail.rpcCode === "number"
          ? value.error.detail.rpcCode : -32000;
        const message = isRecord(value) && isRecord(value.error) && typeof value.error.message === "string" ? value.error.message : "The session host refused.";
        fail(id, code, message);
      }
    }).catch(() => { if (hasId) fail(id, NO_HOST, "No session host is connected."); });
  };

  ws.on("message", (data, binary) => {
    if (binary || (typeof data !== "string" && !Buffer.isBuffer(data) && !(data instanceof ArrayBuffer) && !Array.isArray(data))) {
      fail(null, -32600, "Use a JSON-RPC text frame.");
      return;
    }
    let value: unknown;
    try { value = JSON.parse(utf8(data)) as unknown; } catch { fail(null, -32700, "The frame is not JSON."); return; }
    if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
      fail(null, -32600, "The frame must contain one JSON-RPC 2.0 request.");
      return;
    }
    const method = value.method;
    const id = value.id ?? null;
    const hasId = Object.hasOwn(value, "id");
    const error = (code: number, message: string) => { if (hasId) fail(id, code, message); };
    if (method !== "initialize" && !METHODS.has(method)) { error(-32601, "Unknown method."); return; }
    if (value.params != null && !isRecord(value.params)) { error(-32602, "params must be an object."); return; }
    const params = isRecord(value.params) ? value.params : {};
    if (method === "initialize") {
      const version = isRecord(params.client) ? params.client.version : undefined;
      if (typeof params.protocolVersion !== "string" || typeof version !== "string") {
        error(-32602, "initialize needs a protocol version and a client version.");
        return;
      }
      handshake = hub.hostUp().then(up => {
        if (!up) { if (hasId) fail(id, NO_HOST, "No session host is connected."); return false; }
        if (hasId) reply({ jsonrpc: "2.0", id, result: { protocolVersion: "1.0", engines: ["claude", "pty"], server: { name: "Morndo", version } } });
        ready = true;
        return true;
      }).catch(() => { if (hasId) fail(id, NO_HOST, "No session host is connected."); return false; });
      return;
    }
    const go = () => forward(id, hasId, method, params);
    if (ready) { go(); return; }
    if (!handshake) { error(-32600, "Initialize the connection before calling session methods."); return; }
    if (waiting >= MAX_PENDING) { error(-32603, "Too many outstanding session calls."); return; }
    waiting += 1;
    void handshake.then(ok => {
      waiting -= 1;
      if (ok) go();
      else error(NO_HOST, "No session host is connected.");
    });
  });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => {
    stopGone();
    stopHost();
    for (const sub of subs.values()) sub.close();
    subs.clear();
  });
  return () => { if (ws.readyState === ws.OPEN) ws.close(); };
}

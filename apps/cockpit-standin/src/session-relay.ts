import type { InitializeParams, Request, Response } from "@morndo/session-api";
import type { WebSocket } from "ws";
import { NO_HOST, rpcError, SESSION_OUTPUT_LIMIT, SessionRpc } from "./session-rpc.ts";

const MAX_PENDING = 128;
const SESSION_METHODS = new Set([
  "session.get", "session.subscribe", "session.unsubscribe", "session.history", "session.item",
  "session.send", "session.answer", "session.interrupt", "session.input", "session.resize",
  "session.setModel", "session.setPermissionMode",
]);

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Relay one person's session calls over a dedicated, person-attributed daemon connection. */
export function relaySessions(client: WebSocket, path: string | undefined, person: string, mayWork: (id: string) => boolean): void {
  const subscriptions = new Map<string, { active: boolean }>();
  const end = (sessionId: string) => {
    subscriptions.delete(sessionId);
    upstream?.call("session.unsubscribe", { sessionId }, () => {});
  };
  const send = (line: string) => {
    if (client.readyState !== client.OPEN) return;
    if (client.bufferedAmount > SESSION_OUTPUT_LIMIT) {
      client.close(1013, "Reconnect to resume");
      return;
    }
    client.send(line);
  };
  const upstream = path ? new SessionRpc(path, (notice, line) => {
    const { sessionId } = notice.params;
    if (!subscriptions.get(sessionId)?.active) return;
    if (!mayWork(sessionId)) { end(sessionId); return; }
    if (notice.method === "session.resync") subscriptions.delete(sessionId);
    send(line);
  }, {
    maxPending: MAX_PENDING,
    onDisconnect: () => client.close(1012, "The session host restarted. Reconnect to resume."),
  }) : null;

  client.once("close", () => upstream?.close());
  client.on("error", () => client.terminate());

  let initialized = false;
  let handshake: Promise<boolean> | undefined;
  let waiting = 0;
  client.on("message", (data, binary) => {
    const reply = (frame: Response) => send(JSON.stringify(frame));
    const fail = (id: Response["id"], code: number, message: string) => reply(rpcError(id, { code, message }));
    let value: unknown;
    if (binary || !Buffer.isBuffer(data)) { fail(null, -32600, "Use a JSON-RPC text frame."); return; }
    try { value = JSON.parse(data.toString()) as unknown; } catch { fail(null, -32700, "The frame is not JSON."); return; }
    if (!object(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string"
      || (value.id != null && typeof value.id !== "string" && !Number.isSafeInteger(value.id))) {
      fail(null, -32600, "The frame must contain one JSON-RPC 2.0 request.");
      return;
    }
    const { method } = value;
    const id = value.id as Request["id"];
    const hasId = Object.hasOwn(value, "id");
    const error = (code: number, message: string) => { if (hasId) fail(id, code, message); };
    const forbidden = () => error(-32050, "This person cannot use that session.");
    if (method !== "initialize" && !SESSION_METHODS.has(method)) { error(-32601, "Unknown method."); return; }
    if (value.params != null && !object(value.params)) { error(-32602, "params must be an object."); return; }
    const params = (value.params ?? {}) as NonNullable<Request["params"]>;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (method !== "initialize" && (!sessionId || !mayWork(sessionId))) { forbidden(); return; }
    if (!upstream || upstream.closed) { if (hasId) reply(rpcError(id, NO_HOST)); return; }
    if (method === "initialize") {
      const protocolVersion = params.protocolVersion;
      const version = object(params.client) ? params.client.version : undefined;
      if (typeof protocolVersion !== "string" || typeof version !== "string") {
        error(-32602, "initialize needs a protocol version and a client version.");
        return;
      }
      const identity = { protocolVersion, client: { name: person, version } } satisfies InitializeParams;
      handshake = new Promise(resolve => {
        upstream.call(method, { ...identity }, frame => {
          if (!frame.error) initialized = true;
          if (hasId) reply({ ...frame, id: id ?? null });
          resolve(initialized);
        });
      });
      return;
    }

    const forward = () => {
      if (client.readyState !== client.OPEN) return;
      // A queued call must still be allowed when it is sent to the daemon.
      if (!mayWork(sessionId)) { forbidden(); return; }
      const subscription = method === "session.subscribe" ? { active: false } : undefined;
      if (subscription) subscriptions.set(sessionId, subscription);
      if (method === "session.unsubscribe") subscriptions.delete(sessionId);
      upstream.call(method, params, frame => {
        const isLatest = subscription && subscriptions.get(sessionId) === subscription;
        // An in-flight response may also contain session data, including a subscription snapshot.
        if (!mayWork(sessionId)) {
          if (isLatest) end(sessionId);
          forbidden();
          return;
        }
        if (isLatest) {
          if (frame.error) subscriptions.delete(sessionId);
          else subscription.active = true;
        }
        if (hasId) reply({ ...frame, id: id ?? null });
      });
    };
    const notInitialized = () => error(-32600, "Initialize the connection before calling session methods.");
    if (initialized) forward();
    else if (!handshake) notInitialized();
    else if (waiting >= MAX_PENDING) error(-32603, "Too many outstanding session calls.");
    else {
      waiting++;
      void handshake.then(ready => {
        waiting--;
        if (ready) forward();
        else notInitialized();
      });
    }
  });
}

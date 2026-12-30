import type { InitializeParams, Request, Response } from "@morndo/session-api";
import type { WebSocket } from "ws";
import { NO_HOST, rpcError, SESSION_OUTPUT_LIMIT, SessionRpc } from "./session-rpc.ts";

const MAX_PENDING = 128;
const SESSION_METHODS = new Set([
  "session.get", "session.subscribe", "session.unsubscribe", "session.history", "session.item", "session.action",
  "session.send", "session.answer", "session.interrupt", "session.input", "session.resize",
  "session.setModel", "session.setPermissionMode",
]);

/** What the hub's relay refuses for a step-up (its `mayAct`): everything that acts on or types into a session. */
const ACTING_METHODS = new Set([
  "session.send", "session.answer", "session.interrupt", "session.input", "session.resize", "session.setModel", "session.setPermissionMode",
]);
const STEP_UP = -32052;

type Subscription = { active: boolean; established: boolean; revoked: boolean; version: number };

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Relay one person's session calls over a dedicated, person-attributed daemon connection. */
export function relaySessions(
  client: WebSocket, path: string | undefined, person: string, mayWork: (id: string) => boolean,
  /** The auth mode's test control: while it holds, acting calls are refused for a step-up, as the hub refuses them. */
  needsStepUp?: () => boolean,
  managerFrame?: (sessionId: string, frame: unknown) => unknown,
): () => void {
  const subscriptions = new Map<string, Subscription>();
  let upstream: SessionRpc | undefined;
  const end = (sessionId: string) => {
    subscriptions.delete(sessionId);
    upstream?.unsubscribe(sessionId);
  };
  const send = (line: string) => {
    if (client.readyState !== client.OPEN) return;
    if (client.bufferedAmount > SESSION_OUTPUT_LIMIT) {
      client.close(1013, "Reconnect to resume");
      return;
    }
    client.send(line);
  };
  const revoke = (sessionId: string) => {
    const subscription = subscriptions.get(sessionId);
    if (!subscription) return;
    subscription.revoked = true;
    end(sessionId);
    if (subscription.established) {
      send(JSON.stringify({ jsonrpc: "2.0", method: "session.unsubscribed", params: { sessionId, reason: "forbidden" } }));
    }
  };
  const connect = (socketPath: string) => new SessionRpc(socketPath, (notice, line) => {
    const { sessionId } = notice.params;
    const subscription = subscriptions.get(sessionId);
    if (!subscription) return;
    if (!mayWork(sessionId)) { revoke(sessionId); return; }
    if (!subscription.active) return;
    if (notice.method === "session.resync") subscriptions.delete(sessionId);
    send(managerFrame ? JSON.stringify(managerFrame(sessionId, notice)) : line);
  }, {
    maxPending: MAX_PENDING,
    onDisconnect: () => client.close(1012, "The session host restarted. Reconnect to resume."),
  });

  client.once("close", () => upstream?.close());
  client.on("error", () => client.terminate());

  let initialized = false;
  let handshake: Promise<boolean> | undefined;
  let waiting = 0;
  client.on("message", (data, binary) => {
    const reply = (frame: Response, sessionId?: string) => send(JSON.stringify(sessionId && managerFrame ? managerFrame(sessionId, frame) : frame));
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
    if (needsStepUp?.() && ACTING_METHODS.has(method)) {
      if (hasId) reply({ jsonrpc: "2.0", id: id ?? null, error: { code: STEP_UP, message: "This needs a fresh passkey.", data: { code: "step_up_required" } } });
      return;
    }
    const forbidden = () => error(-32050, "This person cannot use that session.");
    if (method !== "initialize" && !SESSION_METHODS.has(method)) { error(-32601, "Unknown method."); return; }
    if (value.params != null && !object(value.params)) { error(-32602, "params must be an object."); return; }
    const params = (value.params ?? {}) as NonNullable<Request["params"]>;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (method !== "initialize" && (!sessionId || !mayWork(sessionId))) { forbidden(); return; }
    const noHost = () => { if (hasId) reply(rpcError(id, NO_HOST)); };
    if (!path) { noHost(); return; }
    if (method === "initialize") {
      const protocolVersion = params.protocolVersion;
      const version = object(params.client) ? params.client.version : undefined;
      if (typeof protocolVersion !== "string" || typeof version !== "string") {
        error(-32602, "initialize needs a protocol version and a client version.");
        return;
      }
      if (!upstream || upstream.closed) upstream = connect(path);
      const transport = upstream;
      const identity = { protocolVersion, client: { name: person, version } } satisfies InitializeParams;
      handshake = new Promise(resolve => {
        transport.call(method, { ...identity }, frame => {
          if (!frame.error) initialized = true;
          if (hasId) reply({ ...frame, id: id ?? null });
          resolve(initialized);
        });
      });
      return;
    }

    const transport = upstream;
    const forward = () => {
      if (client.readyState !== client.OPEN) return;
      // A queued call must still be allowed when it is sent to the daemon.
      if (!mayWork(sessionId)) { forbidden(); return; }
      if (!transport || transport.closed) { noHost(); return; }
      const subscription = method === "session.subscribe"
        ? subscriptions.get(sessionId) ?? { active: false, established: false, revoked: false, version: 0 }
        : undefined;
      const version = subscription && ++subscription.version;
      if (subscription) {
        subscription.active = false;
        subscriptions.set(sessionId, subscription);
      }
      if (method === "session.unsubscribe") subscriptions.delete(sessionId);
      transport.call(method, params, frame => {
        // An in-flight response may also contain session data, including a subscription snapshot.
        const allowed = mayWork(sessionId);
        if (!allowed) revoke(sessionId);
        if (subscription?.revoked || !allowed) {
          forbidden();
          return;
        }
        if (subscription && subscriptions.get(sessionId) === subscription) {
          if (!frame.error) subscription.established = true;
          if (version === subscription.version) {
            if (frame.error) end(sessionId);
            else subscription.active = true;
          }
        }
        if (hasId) reply({ ...frame, id: id ?? null }, sessionId);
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
        else if (transport?.closed) noHost();
        else notInitialized();
      });
    }
  });
  return () => {
    for (const sessionId of subscriptions.keys()) {
      if (!mayWork(sessionId)) revoke(sessionId);
    }
  };
}

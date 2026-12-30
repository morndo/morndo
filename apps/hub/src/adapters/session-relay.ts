// The Mac app's session relay (ADR-0046; hub relay R1..R4, R1a..R1c): one JSON-RPC 2.0 message per WebSocket text
// frame, the stand-in's method set and error codes, over the hub's session lanes. create, list, stop, restart and
// remove are not on this socket: lane life goes through cockpit commands.
// - An op is the caller's own person: `owner` for the owner whatever name initialize gave (R2), a member's person id for a member
//   (A6). A member reaches a session only while the lane it belongs to is in a topic they hold all of; otherwise -32050, as for
//   a lane the roster does not show (S9, the rights table).
// - A session is readable and workable only while the roster shows its lane: checked before the fleet is asked, on the
//   reply and on every event; otherwise -32050, and the fleet is not asked. A lane that leaves sends one
//   session.unsubscribed (forbidden) (R3).
// - Events go out as the protocol's envelope, {sessionId, seq, at, event}; a subscribe with fromSeq is a replay from
//   what the hub holds, else a snapshot (R1b; session-follow.ts). Subscribing again on the same socket ends the
//   earlier subscription.
// - Automatic request IDs are scoped to this connection (R1a). A caller that supplies an idempotencyKey can recover
//   the same write on another connection, so its fleet key is scoped to the session.
// - Every op that acts passes the step-up rule POST /actions applies, terminal input under the terminal's 5-minute
//   window (R1c); the caller's device session is checked on every message and at every ping, and one that expired,
//   signed out or was revoked closes the socket 4401. A client that misses a ping is dropped.
// - While the hub is held for an update, a write frame (send, answer, interrupt, input, resize, model, permission mode)
//   answers -32053 with data.code "unavailable" and is not forwarded; reads, subscriptions and events go on (RL9).
// - Every frame passes the relay's redaction (view-redact.ts).
import { createHash, randomBytes } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import { OWNER_ID } from "@morndo/domain";
import type { Authenticated } from "../application/access-service.ts";
import type { Attached, Envelope, SubscribeResult } from "../application/session-follow.ts";
import { restoreSessionAnswer } from "../application/session-asks.ts";
import type { OpOutcome, SessionLanes } from "../application/session-lanes.ts";
import { redactSessionFrame } from "./view-redact.ts";

const OUTPUT_LIMIT = 32 * 1024 * 1024;
const MAX_PENDING = 128;               // calls written before initialize has answered
const MAX_IN_FLIGHT = 256;             // calls waiting on the fleet once it has
const MAX_SUBSCRIPTIONS = 256;
const OP_TIMEOUT_MS = 20_000;          // under the Mac core's 30 s call timeout
const FORBIDDEN = -32050;
const NO_HOST = -32051;
const STEP_UP = -32052;
const UPDATING = -32053;
const RESTART = "The session host restarted. Reconnect to resume.";
const CANNOT = "This person cannot use that session.";

const READS = new Set(["session.get", "session.history", "session.item", "session.action"]);
// Writes the fleet keys (KEYED_OPS). session.input and session.resize are keystrokes: never keyed, never retried.
const KEYED = new Set(["session.send", "session.answer", "session.interrupt", "session.setModel", "session.setPermissionMode"]);
const KEYSTROKES = new Set(["session.input", "session.resize"]);
const METHODS = new Set([...READS, ...KEYED, ...KEYSTROKES, "session.subscribe", "session.unsubscribe"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function utf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

/** The client's request id as the last part of a fleet key: printable ASCII the fleet takes, or a digest of it. */
export function requestPart(id: unknown): string {
  if (typeof id === "number" && Number.isSafeInteger(id)) return String(id);
  if (typeof id === "string" && /^[\x21-\x7e]{1,64}$/.test(id)) return id;
  if (id === undefined || id === null) return `n${randomBytes(8).toString("hex")}`;
  return `h${createHash("sha256").update(JSON.stringify(id)).digest("hex").slice(0, 32)}`;
}

/** A relay write's fleet key (R1a, round 05's ruling): relay:<session id>:<connection id>:<request id>. */
export function relayKey(sessionId: string, connection: string, id: unknown): string {
  return `relay:${sessionId}:${connection}:${requestPart(id)}`;
}

/** A client's own key, one person's: the owner's stays `relayretry:<session>:<key>` (a retry across the upgrade still finds it), another
 * person's is a digest of their id and the key in a namespace of its own, so two people's one key never meet. */
function retryKey(sessionId: string, key: string, person: string = OWNER_ID): string {
  if (person !== OWNER_ID) return `relayretryperson:${sessionId}:${requestPart([person, key])}`;
  if (/^[\x21-\x7e]{1,64}$/.test(key)) return `relayretry:${sessionId}:${key}`;
  // Keep the digests in their own namespace so a caller's literal key cannot alias one.
  return `relayretryhash:${sessionId}:${requestPart(key)}`;
}

export type RelayCaller = {
  /** The caller's device session now, or null once it ended (expired, signed out, revoked). `use` keeps it awake. */
  check(use: boolean): Authenticated | null;
  /** Whether this session may act now; `terminal`: input to a terminal, under the terminal's own window. */
  mayAct(who: Authenticated, terminal: boolean): boolean;
  /** Whether this person may use the session of the lane with this cockpit id, now (S9). Without it, anyone who got in may. */
  mayUse?(who: Authenticated, laneId: string): boolean;
};

export type RelayOptions = {
  lanes: SessionLanes | null;
  caller: RelayCaller;
  /** The heartbeat and the caller's re-check: the cockpit's ping interval. */
  pingMs: number;
  /** The hub's version, on initialize. */
  version: string;
  /** Whether the hub is held for an update (hub RL9): a write frame then answers -32053 and is not forwarded. */
  held?: () => boolean;
  /** Counts a write in flight for the updater's drain (hub RL9, H7): called when a write is forwarded, and the function it
   * returns when the host has answered it, failed it or timed out, whether or not the socket is still open. */
  begin?: (method: string) => () => void;
  receiptForItem?: (sessionId: string, item: Record<string, unknown>) => string | undefined;
};

type Sub = { node: string; id: unknown; hasId: boolean; live: boolean; attached: Attached | null };

/** Serve one relay socket. `close` ends it from outside (a revoked device: 4401). */
export function relayCockpitSessions(ws: WebSocket, o: RelayOptions): { close(code: number, reason: string): void } {
  const lanes = o.lanes;
  const connection = randomBytes(6).toString("hex");
  const subs = new Map<string, Sub>();
  let state: "new" | "opening" | "ready" | "refused" = "new";
  let handshake: Promise<boolean> | null = null;
  let queued = 0;
  let inFlight = 0;
  let alive = true;
  let closed = false;
  // The caller as the last check found them: every message and every beat checks, so this is as current as the socket.
  let known: Authenticated | null = null;

  const send = (frame: unknown, sessionId?: string) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > OUTPUT_LIMIT) { shut(1013, "Reconnect to resume"); return; }
    try { ws.send(JSON.stringify(redactSessionFrame(frame, sessionId === undefined ? undefined : item => o.receiptForItem?.(sessionId, item)))); }
    catch { ws.terminate(); }
  };
  const reply = (id: unknown, result: unknown, sessionId?: string) => send({ jsonrpc: "2.0", id: id ?? null, result }, sessionId);
  const fail = (id: unknown, code: number, message: string, data?: unknown) =>
    send({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
  const endSubs = () => {
    for (const sub of subs.values()) sub.attached?.detach();
    subs.clear();
  };
  const shut = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    endSubs();
    try { ws.close(code, reason); } catch { ws.terminate(); }
  };

  // A session the person may use now: the roster shows its lane, and the person holds the lane's topic (S9).
  const allowed = (from: SessionLanes, sessionId: string): boolean => {
    const lane = from.lane(sessionId);
    if (!lane) return false;
    if (!o.caller.mayUse) return true;
    return known !== null && o.caller.mayUse(known, lane.laneId);
  };

  // A lane that left: one forbidden notice to a subscription that was answered, -32050 to one still waiting (R3).
  const stopGone = lanes?.onGone(sessionId => {
    const sub = subs.get(sessionId);
    if (!sub) return;
    subs.delete(sessionId);
    sub.attached?.detach();
    if (sub.live) send({ jsonrpc: "2.0", method: "session.unsubscribed", params: { sessionId, reason: "forbidden" } });
    else if (sub.hasId) fail(sub.id, FORBIDDEN, CANNOT);
  }) ?? (() => {});
  // R4: the node's daemon left up. The app takes a fresh snapshot on 1012.
  const stopHost = lanes?.onHostDown(node => {
    if (subs.size === 0 || [...subs.values()].some(sub => sub.node === node)) shut(1012, RESTART);
  }) ?? (() => {});

  // The heartbeat, and the caller's re-check at each beat (R1c).
  const beat = setInterval(() => {
    if (closed || ws.readyState !== ws.OPEN) return;
    known = o.caller.check(false);
    if (!known) { shut(4401, "session ended"); return; }
    if (!alive) { closed = true; endSubs(); ws.terminate(); return; }
    alive = false;
    try { ws.ping(); } catch { /* the socket is going away */ }
  }, o.pingMs);
  beat.unref?.();
  ws.on("pong", () => { alive = true; });

  const subscribe = (from: SessionLanes, id: unknown, hasId: boolean, sessionId: string, node: string, params: Record<string, unknown>) => {
    const raw = params.fromSeq;
    if (raw !== undefined && raw !== null && !(typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0)) {
      if (hasId) fail(id, -32602, "fromSeq must be a sequence number.");
      return;
    }
    const earlier = subs.get(sessionId);
    if (earlier) {
      // The same socket subscribes again: the earlier subscription ends, and nothing more reaches it.
      subs.delete(sessionId);
      earlier.attached?.detach();
      if (!earlier.live && earlier.hasId) fail(earlier.id, -32000, "Another subscribe to this session replaced this one.");
    } else if (subs.size >= MAX_SUBSCRIPTIONS) {
      if (hasId) fail(id, -32603, "Too many subscriptions on this connection.");
      return;
    }
    const sub: Sub = { node, id, hasId, live: false, attached: null };
    subs.set(sessionId, sub);
    const current = () => subs.get(sessionId) === sub && !closed;
    const fromSeq = typeof raw === "number" ? Math.max(1, raw) : null;
    const attached = from.subscribe(sessionId, fromSeq, {
      answer: (result: SubscribeResult) => {
        if (!current()) return;
        sub.live = true;
        if (hasId) reply(id, result.mode === "snapshot"
          ? { mode: "snapshot", snapshot: result.snapshot, nextSeq: result.nextSeq }
          : { mode: "replay", nextSeq: result.nextSeq }, sessionId);
      },
      event: (envelope: Envelope) => {
        // R3, on every event: a lane the roster no longer shows sends nothing more (its notice comes from onGone). A person who lost
        // the lane's topic is told once that it is forbidden, and the subscription ends (S9).
        if (!current()) return;
        if (!allowed(from, sessionId)) {
          if (from.lane(sessionId)) {
            subs.delete(sessionId);
            sub.attached?.detach();
            send({ jsonrpc: "2.0", method: "session.unsubscribed", params: { sessionId, reason: "forbidden" } });
          }
          return;
        }
        send({ jsonrpc: "2.0", method: "session.event", params: envelope }, sessionId);
      },
      resync: (lastSeq: number) => {
        if (!current()) return;
        subs.delete(sessionId);
        send({ jsonrpc: "2.0", method: "session.resync", params: { sessionId, lastSeq } });
      },
      fail: (code: number, message: string) => {
        if (!current()) return;
        subs.delete(sessionId);
        if (hasId) fail(id, code, message);
      },
    });
    // The follow writes the answer and the replay before subscribe returns. A socket closed while it did (over its
    // output limit) ended this subscription before it had its handle: it is detached here, or the follow would keep
    // it, and the socket under it, for good (round 07).
    if (current()) sub.attached = attached;
    else attached.detach();
  };

  const forward = (from: SessionLanes, id: unknown, hasId: boolean, method: string, sessionId: string, node: string, params: Record<string, unknown>) => {
    if (inFlight >= MAX_IN_FLIGHT) { if (hasId) fail(id, -32603, "Too many outstanding session calls."); return; }
    const keyed = KEYED.has(method);
    const { idempotencyKey, ...args } = params;
    if (keyed && idempotencyKey !== undefined && typeof idempotencyKey !== "string") {
      if (hasId) fail(id, -32602, "idempotencyKey must be a string.");
      return;
    }
    const person = known?.person;
    const key = !keyed ? undefined
      : typeof idempotencyKey === "string" ? retryKey(sessionId, idempotencyKey, person)
      : relayKey(sessionId, connection, hasId ? id : undefined);
    inFlight += 1;
    // A write forwarded before an update's hold began is counted until its answer, so the drain waits for it. The end
    // is idempotent, and every settle path below runs it.
    const counted = KEYED.has(method) || KEYSTROKES.has(method) ? o.begin?.(method) : undefined;
    void from.op(node, method, args, { ...(key === undefined ? {} : { key }), timeoutMs: OP_TIMEOUT_MS, ...(person === undefined ? {} : { person }) }).then((out: OpOutcome) => {
      inFlight -= 1;
      counted?.();
      if (closed) return;
      // R3: the lane may have left while the op was out, or the person lost its topic. Its answer is not delivered as data.
      if (!allowed(from, sessionId)) { if (hasId) fail(id, FORBIDDEN, CANNOT); return; }
      if (!hasId) return;
      if (out.ok && method === "session.get") {
        // The protocol's {session: SessionInfo}: the daemon's own record, which the node passes on under `session`.
        const whole = isRecord(out.result) && isRecord(out.result.session) ? out.result.session : null;
        if (whole) reply(id, { session: whole });
        else fail(id, -32603, "The session host did not send the session.");
        return;
      }
      if (out.ok) { reply(id, out.result, method === "session.history" || method === "session.item" ? sessionId : undefined); return; }
      if (out.rpcCode !== null) { fail(id, out.rpcCode, out.message); return; }
      if (out.executed === "maybe") {
        fail(id, -32000, "The session host may have done this and did not say. Look at the session before you try again.", { executed: "maybe" });
        return;
      }
      if (out.code === "unavailable" || out.code === "node_offline" || out.code === "timeout") { fail(id, NO_HOST, "No session host is connected."); return; }
      fail(id, -32000, out.message);
    }, () => { inFlight -= 1; counted?.(); if (hasId) fail(id, NO_HOST, "No session host is connected."); });
  };

  const dispatch = (id: unknown, hasId: boolean, method: string, given: Record<string, unknown>) => {
    if (closed) return;
    if (!lanes) { if (hasId) fail(id, NO_HOST, "No session host is connected."); return; }
    let params = given;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const lane = lanes.lane(sessionId);
    if (!lane) { if (hasId) fail(id, FORBIDDEN, CANNOT); return; }
    if (method === "session.unsubscribe") {
      const sub = subs.get(sessionId);
      subs.delete(sessionId);
      sub?.attached?.detach();
      if (sub && !sub.live && sub.hasId) fail(sub.id, -32000, "The subscription was ended before it was answered.");
      if (hasId) reply(id, {});
      return;
    }
    // S9: a lane the person does not hold is refused as a lane the roster does not show, before a step-up is asked of them or the host is.
    if (!allowed(lanes, sessionId)) { if (hasId) fail(id, FORBIDDEN, CANNOT); return; }
    if (KEYED.has(method) || KEYSTROKES.has(method)) {
      const who = o.caller.check(false);
      if (!who) { shut(4401, "session ended"); return; }
      // RL9: an updating hub takes no write. Nothing was forwarded, so the client sends the same call again.
      if (o.held?.()) {
        if (hasId) fail(id, UPDATING, "The hub is updating. Send it again in a second.", { code: "unavailable" });
        return;
      }
      if (!o.caller.mayAct(who, method === "session.input")) {
        if (hasId) fail(id, STEP_UP, "This needs a fresh passkey. Confirm it in Morndo and try again.", { code: "step_up_required" });
        return;
      }
    }
    if (method === "session.subscribe") { subscribe(lanes, id, hasId, sessionId, lane.node, params); return; }
    // The client only has the redacted question and choice text. Put an answer back to the runtime's originals
    // before it is forwarded, and refuse a collision here so nothing is guessed (web slice W4).
    if (method === "session.answer") {
      const actionId = typeof params.actionId === "string" ? params.actionId : "";
      const ask = lanes.openAsk(sessionId, actionId);
      if (ask) {
        const restored = restoreSessionAnswer(ask, params.answer);
        if (!restored.ok) { if (hasId) fail(id, -32602, restored.message); return; }
        params = { ...params, answer: restored.answer };
      }
    }
    forward(lanes, id, hasId, method, sessionId, lane.node, params);
  };

  ws.on("message", (data, binary) => {
    if (closed) return;
    if (binary) { fail(null, -32600, "Use a JSON-RPC text frame."); return; }
    let value: unknown;
    try { value = JSON.parse(utf8(data)) as unknown; } catch { fail(null, -32700, "The frame is not JSON."); return; }
    if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string") {
      fail(null, -32600, "The frame must contain one JSON-RPC 2.0 request.");
      return;
    }
    const method = value.method;
    const hasId = Object.hasOwn(value, "id");
    const id = hasId ? value.id ?? null : null;
    const error = (code: number, message: string) => { if (hasId) fail(id, code, message); };
    // R1c: the caller's device session, on every message. A write the person makes keeps it awake.
    known = o.caller.check(KEYED.has(method) || KEYSTROKES.has(method));
    if (!known) { shut(4401, "session ended"); return; }
    if (method !== "initialize" && !METHODS.has(method)) { error(-32601, "Unknown method."); return; }
    if (value.params != null && !isRecord(value.params)) { error(-32602, "params must be an object."); return; }
    const params = isRecord(value.params) ? value.params : {};
    if (method === "initialize") {
      const version = isRecord(params.client) ? params.client.version : undefined;
      if (typeof params.protocolVersion !== "string" || typeof version !== "string") {
        error(-32602, "initialize needs a protocol version and a client version.");
        return;
      }
      if (state === "opening" || state === "ready") { error(-32600, "This connection is initialized already."); return; }
      state = "opening";
      handshake = (lanes ? lanes.hostUp() : Promise.resolve(false)).then(up => {
        if (closed) return false;
        if (!up) { state = "refused"; error(NO_HOST, "No session host is connected."); return false; }
        state = "ready";
        if (hasId) reply(id, { protocolVersion: "1.0", idempotencyKeys: true, engines: ["claude", "pty"], server: { name: "Morndo", version: o.version } });
        return true;
      }, () => { state = "refused"; error(NO_HOST, "No session host is connected."); return false; });
      return;
    }
    if (state === "ready") { dispatch(id, hasId, method, params); return; }
    if (state !== "opening" || !handshake) { error(-32600, "Initialize the connection before calling session methods."); return; }
    if (queued >= MAX_PENDING) { error(-32603, "Too many outstanding session calls."); return; }
    queued += 1;
    void handshake.then(ok => {
      queued -= 1;
      if (closed) return;
      if (ok) dispatch(id, hasId, method, params);
      else error(NO_HOST, "No session host is connected.");
    });
  });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => {
    closed = true;
    clearInterval(beat);
    stopGone();
    stopHost();
    endSubs();
  });
  try { ws.ping(); } catch { /* the socket is going away */ }
  return { close: (code, reason) => shut(code, reason) };
}

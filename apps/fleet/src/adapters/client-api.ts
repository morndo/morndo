// The client API (spec 5.6): HTTP and WebSocket on a Unix socket only, for the hub, kira and `lanes`. A second socket
// beside it (workerSocket, fleet-worker.sock) serves the same routes to a caller that reaches the fleet through a forward, and refuses what that scope may not do. Every route is
// under /v<N>/ with N the current or the previous API version; GET /v1/caps lists them.
//   GET  /v1/caps                      { api: number[], stickyLanes: string[] }
//   GET  /v1/nodes                     [{ name, status, health, agent }]
//   POST /v1/nodes/<name>/revoke       closes the node's connection, drops its lanes (the console's `node revoke`)
//   GET  /v1/lanes                     [{ name, node, workerId, conflict }]
//   GET  /v1/lanes/<lane name>         one lane; the name URL-encoded as one path segment
//   GET  /v1/manager-hold/<lane>       { held }: the switch is holding that lane's queue
//   POST /v1/manager-hold/<lane>       { held: boolean } → { held }; the worker socket refuses it
//   GET  /v1/alerts                    Alert[]: the latest 500, oldest first
//   GET  /v1/jobs                      { jobs, stale } filtered by node, lane and state; stale while a named node is offline
//   GET  /v1/jobs/<node>/<id>         { job, stale } or 404. A job is the pair (node, id).
//   POST /v1/op                        { workerId | node | lane, op, args, key?, timeoutMs? } → the outcome, always as
//                                      { ok, result, invVersion, store, storeSeq } or { ok: false, error: OpError, store,
//                                      storeSeq } (store and storeSeq null when nothing was sent; storeSeq null from an
//                                      agent that sends none; 415: not JSON). The client names itself in
//                                      x-morndo-client (a-z, at most 16), for the audit of side-effecting ops.
//                                      lane.deliver and delivery.cancel are refused here (400 bad_args): a delivery goes
//                                      through /v1/deliveries, which routes sticky names and keeps the mirror.
//   GET  /v1/files/<node>/<ref|path>   the file, streamed; the ref or path URL-encoded as one path segment
//   POST /v1/deliveries                { id, lane | workerId, text, ttlMs? } → { ok: true, delivery } or { ok: false, error }:
//                                      200 for every outcome, a refusal included, as /v1/op; 400 (bad_args) for a body
//                                      that doesn't fit, lane.deliver's own rules included; 415 not JSON, 413 over the
//                                      limit (fleet clients spec §8; reconciliation ruling 3)
//   GET  /v1/deliveries/<id>           { delivery, stale } from the mirror, or 404; the id URL-encoded as one segment
//   GET  /v1/deliveries?lane=&state=   { deliveries: (Delivery & { stale })[] }: the newest 1000 of the last 7 days, oldest first
//   POST /v1/deliveries/<id>/cancel    { ok: true, delivery } or { ok: false, error }; 404 { error: "no_such_delivery" } for
//                                      an id the fleet doesn't know
//   GET  /v1/lane-events?since=<seq>   { events: LaneEvent[] }: after seq (0 when absent), oldest first, at most 1000
//   GET  /v1/lane-watch                { lanes: LaneWatchEntry[] }: each
//                                      lane's last turn as the lane watch holds it (reliable lanes §3.2, the brief)
//   GET  /v1/runs                      { runs: RunView[] }: each lane's Run, by lane (ADR-0032, runs.ts)
//   GET  /v1/rollout                   { controlPlane: { version, commit }, rollout: RolloutWire | null } (updates §7)
//   POST /v1/rollout/committed         { version, soakMinutes? } → { ok: true, rollout }; 409 not_allowed for a
//                                      Version the control plane doesn't run itself
//   POST /v1/rollout/halt              { version, machine, reason } → { ok: true, rollout }
//   POST /v1/rollout/resume            { version } → { ok: true, rollout }; 409 not_halted when nothing is halted
//   WS   /v1/events                    { t: "inventory" | "health" | "status" | "conflict" | "alert" | "delivery" | "lane" | "job" | "run" | "rollout" | "usage", node, body };
//                                      a client more than eventsBufferBytes behind is closed with 1013 (it reconnects
//                                      and gets the current state first)
// The path is split on "/" before any segment is decoded, so a name or path holding "/" (as %2F) stays one segment
// (Review Focus 1). Over a Unix socket the server listens with node:http's listen(path)
// (https://nodejs.org/docs/latest-v24.x/api/net.html#serverlistenpath-backlog-callback, read 2026-10-06).
import { chmodSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CLIENT_API, JobsQuerySchema, LIMITS, NODE_NAME, parseBody, parseWorkerId, type DeliveryState, type JobView, type JobsQuery, type Pane, type PrincipalAsk } from "@morndo/protocol";
import { Flight, productStamp } from "@morndo/service-kit";
import type { Connections } from "../application/connections.ts";
import type { SessionLanes } from "../application/session-lanes.ts";
import type { Deliveries } from "../application/deliveries.ts";
import type { LaneEvents } from "../application/lane-events.ts";
import type { LaneWatch } from "../application/lane-watch.ts";
import type { EventHub, FleetEvent } from "../application/events.ts";
import type { JobMirror } from "../application/job-mirror.ts";
import type { LaneRegistry } from "../application/lane-registry.ts";
import { SIDE_EFFECT_OPS, opError, type Outcome } from "../application/requests.ts";
import type { Router, Target } from "../application/router.ts";
import type { ProtectedIdentity } from "../application/protected-identity.ts";
import { redactAlert, redactDelivery, redactEvent, redactPanes, visibleLaneEvents, visibleLaneWatch, visibleRuns, workerDeliveryCancelVerdict, workerDeliveryVerdict, workerOpVerdict, type Hide, type WorkerLook, type WorkerScope } from "../application/worker-scope.ts";
import type { Rollouts } from "../application/rollouts.ts";
import type { Runs } from "../application/runs.ts";
import type { Audit } from "./audit.ts";
import { parseDeliveryBody } from "./delivery-body.ts";
import { streamFile } from "./files-route.ts";
import type { Logger } from "./log.ts";
import type { NodesStore } from "./nodes-store.ts";
import { parseOpBody } from "./op-body.ts";
import { parseRolloutBody } from "./rollout-body.ts";
import { clearStaleSocket, prepareSocketDir } from "./socket-dir.ts";
import { SCHEMA_VERSION } from "./migrations.ts";

export const API_VERSIONS = [CLIENT_API - 1, CLIENT_API].filter(v => v >= 1);
// How long a stopping service lets the requests it is answering finish before it closes every connection left (B6 S1).
// The ops in flight are answered at once (Connections.stop() settles them first); this bounds a file still streaming.
export const CLOSE_DRAIN_MS = 2000;

const isHold = (v: unknown): boolean | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as { held?: unknown }).held === "boolean"
    ? (v as { held: boolean }).held : null;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export type ClientApiDeps = {
  router: Router; connections: Connections; lanes: LaneRegistry; nodes: NodesStore; audit: Audit; events: EventHub; jobs: JobMirror; log: Logger;
  sessionLanes: SessionLanes;
  deliveries: Deliveries; laneEvents: Pick<LaneEvents, "since">; laneWatch?: Pick<LaneWatch, "view">; runs?: Pick<Runs, "view">;
  rollouts: Pick<Rollouts, "committed" | "halt" | "resume" | "latest" | "controlPlane" | "aboveControlPlane" | "nodesAhead">;
  rolloutAuthority: RolloutAuthority;
  eventsBufferBytes?: number;
  updates?: { schema?: number; held: () => boolean; flight: Flight };
  // The worker socket, when the service opens one. Its scope is decided here; the lookups come from the lane registry,
  // and the identity is what the fleet remembers of a protected lane after a rename.
  worker?: { socketPath: string; scope: WorkerScope; identity: ProtectedIdentity };
};
export type ClientApi = { close(): Promise<void> };

// The socket that accepted the request. The worker kind carries its policy, so a worker request cannot run without one.
type Scope = { kind: "owner" } | { kind: "worker"; policy: WorkerScope };

// Who may move a Rollout forward (review of #107, finding 3). `updater`: the control plane's updater reporting its
// commit or halt. `principal`: the owner's resume and update.apply, through the hub — one request, one signed
// assertion for exactly its ask (updates §5.4), the x-morndo-principal header, checked by the authority the
// config's pinned principalKey builds (adapters/principal-check.ts); the ask is this request's own, so a proof for
// another machine or Version opens nothing. A halt through a route stays closed (a lane could pre-halt a Version
// nothing could resume yet): the rollbacks that halt come by the internal paths, a node's health and the control
// plane's updater state file. No check, no.
export type RolloutAuthority = { updater(req: IncomingMessage): boolean; principal(req: IncomingMessage, ask: PrincipalAsk): boolean };
export const CLOSED_ROLLOUT_AUTHORITY: RolloutAuthority = { updater: () => false, principal: () => false };

const CLIENT = /^[a-z]{1,16}$/;
// The node agent's hello names this when its launch command has no `{account}` (config.ts, PLAIN_LAUNCH_CAP).
const PLAIN_LAUNCH = "plain-launch";
// The client that asks, as it names itself; anything else is "unknown" (the socket is the owner's anyway, spec 8).
const clientOf = (req: IncomingMessage): string => {
  const h = req.headers["x-morndo-client"];
  return typeof h === "string" && CLIENT.test(h) ? h : "unknown";
};

const STATES: ReadonlySet<string> = new Set<DeliveryState>(["queued", "typed", "held", "delivered", "uncertain", "given_up"]);
// The query of a request's URL (after "?"), decoded.
const queryOf = (url: string | undefined): URLSearchParams => new URL(url ?? "/", "http://fleet").searchParams;

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

// A body that isn't JSON, by its content type or its content, is 415 (RFC 9110 §15.5.16: the format problem "might be
// due to the request's indicated Content-Type ... or as a result of inspecting the data directly", read 2026-10-06);
// one over LIMITS.maxPayload is 413.
async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "send the body as JSON, with content-type application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > LIMITS.maxPayload) throw new HttpError(413, `the body is over ${LIMITS.maxPayload} bytes`);
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; } catch { throw new HttpError(415, "the body is not JSON"); }
}

function jobsQuery(url: string | undefined): JobsQuery {
  const params = new URL(url ?? "/", "http://fleet").searchParams;
  const raw: Record<string, string> = {};
  for (const key of ["node", "lane", "state"] as const) {
    const value = params.get(key);
    if (value) raw[key] = value;
  }
  const parsed = parseBody(JobsQuerySchema, raw);
  if (!parsed) throw new HttpError(400, "bad query");
  return parsed;
}

// The route's segments after the version, each decoded once; null when the version isn't one this service speaks.
function segments(url: string | undefined): string[] | null {
  const raw = (url ?? "/").split("?")[0] ?? "/";
  let parts: string[];
  try { parts = raw.split("/").slice(1).map(s => decodeURIComponent(s)); } catch { throw new HttpError(400, "bad URL encoding"); }
  const version = /^v(\d+)$/.exec(parts[0] ?? "");
  if (!version || !API_VERSIONS.includes(Number(version[1]))) return null;
  return parts.slice(1);
}

// Cancel follows the job. A lane or a worker still reaches the node that owns that id; the token stays in the
// args, and only that token's lane may cancel, which the owning node checks.
function jobOwner(d: ClientApiDeps, id: string, target: { node: string } | { lane: string } | { workerId: string }): JobView | null {
  if ("node" in target) return d.jobs.get(target.node, id);
  const rows = d.jobs.find(id);
  if ("lane" in target) {
    const named = rows.filter(job => job.lane === target.lane);
    if (named.length === 1) return named[0] ?? null;
    const lane = d.lanes.get(target.lane);
    if (lane && !lane.conflict) {
      const on = rows.filter(job => job.node === lane.node);
      if (on.length === 1) return on[0] ?? null;
    }
    return null;
  }
  const ref = parseWorkerId(target.workerId);
  if (!ref) return null;
  const on = rows.filter(job => job.node === ref.node);
  if (on.length === 1) return on[0] ?? null;
  return rows.length === 1 ? rows[0] ?? null : null;
}

export async function startClientApi(socketPath: string, d: ClientApiDeps): Promise<ClientApi> {
  prepareSocketDir(socketPath);
  await clearStaleSocket(socketPath);
  const eventsBufferBytes = d.eventsBufferBytes ?? LIMITS.eventsBufferBytes;

  const flight = d.updates?.flight ?? new Flight();
  const held = d.updates?.held ?? (() => false);
  const schema = d.updates?.schema ?? SCHEMA_VERSION;
  // A hold still allows a revocation, a narrowing, a lane stop and a job cancel (RL9). Every other side effect is refused before it is sent.
  const allowedWhileHeld = new Set(["connections.revoke", "connections.narrow", "lane.stop", "job.cancel"]);
  function heldRefusal(op: Parameters<Router["op"]>[1]): { status: number; outcome: Outcome } | null {
    if (held() && SIDE_EFFECT_OPS.has(op) && !allowedWhileHeld.has(op)) {
      return { status: 503, outcome: { ok: false, error: opError("updating", "the fleet is not taking new work while it updates"), store: null, storeSeq: null } };
    }
    return null;
  }
  async function runOp(target: Parameters<Router["op"]>[0], op: Parameters<Router["op"]>[1], args: Parameters<Router["op"]>[2], o: Parameters<Router["op"]>[3]): Promise<{ status: number; outcome: Outcome }> {
    const refusal = heldRefusal(op);
    if (refusal) return refusal;
    const end = SIDE_EFFECT_OPS.has(op) ? flight.begin({ kind: op, id: o?.key ?? op }) : null;
    try { return { status: 200, outcome: await d.router.op(target, op, args, o) }; }
    finally { end?.(); }
  }
  const answerOp = (res: ServerResponse, ran: { status: number; outcome: Outcome }) =>
    json(res, ran.status, ran.outcome, ran.status === 503 ? { "Retry-After": "1" } : {});

  // Lookups for the worker policy come from the lane registry and from what the fleet remembers of a protected lane.
  // The policy itself rides on the request's scope. The owner socket never asks these.
  const look: WorkerLook = {
    nameOfWorker: id => d.lanes.nameOfWorker(id),
    nodeOfLane: name => { const r = d.lanes.resolve(name); return r.kind === "ok" ? r.node : null; },
    workerOfLane: name => { const r = d.lanes.resolve(name); return r.kind === "ok" ? r.workerId : null; },
    isProtectedWorker: id => {
      const name = d.lanes.nameOfWorker(id);
      return (name !== null && (d.worker?.scope.protectedLanes.has(name) ?? false)) || (d.worker?.identity.hasWorker(id) ?? false);
    },
    isProtectedPath: (node, path) => d.worker?.identity.isProtectedPath(node, path) ?? false,
  };
  const hide: Hide = {
    lane: name => {
      if (name === null || d.worker === undefined) return false;
      if (d.worker.scope.protectedLanes.has(name)) return true;
      const id = look.workerOfLane(name);
      return id !== null && look.isProtectedWorker(id);
    },
    worker: id => look.isProtectedWorker(id),
    session: id => d.worker?.identity.hasSession(id) ?? false,
  };
  // One refusal, one audit row. A fleet.db that won't take it is logged and never changes the answer already decided.
  function noteRefused(what: string, node: string | null, reason: string, req: IncomingMessage): void {
    const detail = { what, reason, client: clientOf(req) };
    try { d.audit.record("worker", "refused", node, detail); }
    catch (e) { d.log.error(`audit: refused ${what} on ${node ?? "?"} could not be recorded (fleet.db busy or full?): ${JSON.stringify(detail)}`, e); }
  }
  const targetNode = (target: Target): string | null => "node" in target ? target.node : "workerId" in target ? (parseWorkerId(target.workerId)?.node ?? null) : look.nodeOfLane(target.lane);
  const asked = (req: IncomingMessage, b: { key?: string; timeoutMs?: number }, scope: Scope) => ({
    client: clientOf(req), ...(scope.kind === "worker" ? { actor: "worker" } : {}),
    ...(b.key === undefined ? {} : { key: b.key }), ...(b.timeoutMs === undefined ? {} : { timeoutMs: b.timeoutMs }),
  });

  async function route(req: IncomingMessage, res: ServerResponse, s: string[], scope: Scope): Promise<void> {
    const method = req.method ?? "GET";
    const [first, second, third] = s;
    if (method === "GET" && s.length === 1 && first === "health") {
      return json(res, 200, { ...productStamp(), schema, ready: true, held: held(), inFlight: flight.list() });
    }
    if (method === "GET" && s.length === 1 && first === "caps") return json(res, 200, { api: API_VERSIONS, stickyLanes: d.deliveries.stickyLanes });
    if (method === "GET" && s.length === 1 && first === "nodes") return json(res, 200, d.connections.list());
    if (method === "POST" && s.length === 3 && first === "nodes" && third === "revoke") {
      const name = second ?? "";
      if (!NODE_NAME.test(name)) throw new HttpError(400, "not a node name");
      if (scope.kind === "worker") {
        const message = "revoking a node is not allowed on the worker socket";
        noteRefused("node.revoke", name, message, req);
        return json(res, 403, { error: "not_allowed", message });
      }
      const revoked = d.nodes.revoke(name);
      if (revoked) d.audit.record("client", "node.revoke", name, { client: clientOf(req) });
      d.connections.revoke(name);                                     // closes it, and its lanes go (serve.ts)
      return json(res, 200, { ok: true, revoked });
    }
    if (method === "GET" && s.length === 1 && first === "lanes") return json(res, 200, d.lanes.list());
    if (method === "GET" && s.length === 2 && first === "lanes") {
      const lane = d.lanes.get(second ?? "");
      return lane ? json(res, 200, lane) : json(res, 404, { error: "no_such_lane" });
    }
    if (s.length === 2 && first === "manager-hold") {
      const lane = second ?? "";
      if (!lane || lane.length > 200) throw new HttpError(400, "not a lane name");
      if (method === "GET") {
        if (scope.kind === "worker") return json(res, 404, { error: "no_such_lane" });
        return json(res, 200, { held: d.deliveries.holding(lane) });
      }
      if (method === "POST") {
        if (scope.kind === "worker") {
          const message = "holding the manager queue is not allowed on the worker socket";
          noteRefused("manager.hold", null, message, req);
          return json(res, 403, { error: "not_allowed", message });
        }
        let body: unknown;
        try { body = await readJson(req); }
        catch (e) {
          if (!(e instanceof HttpError)) throw e;
          return json(res, e.status, { error: e.message });
        }
        const held = isHold(body);
        if (held === null) throw new HttpError(400, "held must be true or false");
        if (held) return json(res, 200, { held: d.deliveries.hold(lane) });
        d.deliveries.release(lane);
        return json(res, 200, { held: false });
      }
    }
    if (method === "GET" && s.length === 1 && first === "alerts") {
      const alerts = d.audit.recentAlerts();
      return json(res, 200, scope.kind === "worker" ? alerts.map(a => redactAlert(a, hide)) : alerts);
    }
    if (method === "GET" && s.length === 1 && first === "jobs") {
      const q = jobsQuery(req.url);
      const jobs = d.jobs.list(q);
      const nodes = jobs.map(job => job.node);
      if (q.node !== undefined) nodes.push(q.node);
      return json(res, 200, { jobs, stale: d.jobs.stale(nodes) });
    }
    if (method === "GET" && s.length === 3 && first === "jobs") {
      const job = d.jobs.get(second ?? "", third ?? "");
      return job ? json(res, 200, { job, stale: d.jobs.stale([job.node]) }) : json(res, 404, { error: "no_such_job" });
    }
    if (method === "POST" && s.length === 1 && first === "op") {
      // Every answer here has the op's shape, refusals of the body included: clients read the body, not the status.
      let body: unknown;
      try { body = await readJson(req); }
      catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return json(res, e.status, { ok: false, error: opError(e.status === 413 ? "too_large" : "bad_args", e.message), store: null, storeSeq: null });
      }
      const parsed = parseOpBody(body);
      if (!parsed.ok) return json(res, 400, { ok: false, error: opError("bad_args", parsed.message), store: null, storeSeq: null });
      const b = parsed.body;
      let args = b.args;
      if (scope.kind === "worker") {
        if (b.op === "lane.start") {
          // A plain launch refuses a worker's account (the widening that sets the account's config dir). A launch
          // whose command has `{account}` still takes the account as a word. The owner names one on either.
          // permissionMode is the owner's and the local switch's. A worker cannot add that flag.
          const start = b.args as { account?: unknown; role?: unknown; engine?: unknown; permissionMode?: unknown };
          if (typeof start.permissionMode === "string" && start.permissionMode !== "") {
            const message = "an op can add nothing else";
            noteRefused("op.lane.start", targetNode(b.target), message, req);
            return json(res, 200, { ok: false, error: opError("bad_args", message), store: null, storeSeq: null });
          }
          const plain = typeof start.role !== "string" && typeof start.engine !== "string";
          const node = targetNode(b.target);
          const account = start.account;
          if (plain && node !== null && d.connections.capsOf(node).includes(PLAIN_LAUNCH)
            && typeof account === "string" && account !== "" && account !== "main") {
            const message = "an op can add nothing else";
            noteRefused("op.lane.start", node, message, req);
            return json(res, 200, { ok: false, error: opError("bad_args", message), store: null, storeSeq: null });
          }
        }
        const verdict = workerOpVerdict(scope.policy, { target: b.target, op: b.op, args: b.args }, look);
        if (!verdict.ok) {
          noteRefused(`op.${b.op}`, targetNode(b.target), verdict.reason, req);
          return json(res, 200, { ok: false, error: opError("not_allowed", verdict.reason), store: null, storeSeq: null });
        }
        if (verdict.args) args = verdict.args;
      }
      if (b.op === "update.apply") {
        // The proof is for exactly this ask (§5.4) — one node, one Version. args' shape the router checks only
        // after this gate, so a version that is not a string here is simply an ask no honest proof names.
        const ask: PrincipalAsk = { op: "update.apply", version: typeof b.args.version === "string" ? b.args.version : "" };
        if ("node" in b.target) ask.node = b.target.node;
        if (!d.rolloutAuthority.principal(req, ask)) {
          return json(res, 200, { ok: false, error: opError("not_allowed", "update.apply is the principal's: it carries the hub's signed assertion (x-morndo-principal, updates §5.4) for exactly this node and Version, which the fleet cannot check here: refused"), store: null, storeSeq: null });
        }
      }
      // A sign-in's start and its code (ADR-0039) are the principal's too: the hub's signed assertion for exactly this node
      // and sign-in id, so the owner socket alone cannot start one or send a code (the passkey is checked at the hub).
      if (b.op === "signin.start" || b.op === "signin.code") {
        const ask: PrincipalAsk = { op: b.op, signin: typeof b.args.id === "string" ? b.args.id : "" };
        if ("node" in b.target) ask.node = b.target.node;
        if (!d.rolloutAuthority.principal(req, ask)) {
          return json(res, 200, { ok: false, error: opError("not_allowed", `${b.op} is the principal's: it carries the hub's signed assertion (x-morndo-principal, ADR-0039) for exactly this node and sign-in, which the fleet cannot check here: refused`), store: null, storeSeq: null });
        }
      }
      // Carrying an API key (ADR-0052) is the principal's too: the hub's signed assertion for exactly this node, and for
      // keys.accept exactly this transfer id. The owner socket alone cannot read the key-transport key or accept a transfer.
      if (b.op === "keys.transport" || b.op === "keys.accept") {
        const ask: PrincipalAsk = { op: b.op };
        if ("node" in b.target) ask.node = b.target.node;
        if (b.op === "keys.accept") ask.transfer = typeof b.args.id === "string" ? b.args.id : "";
        if (!d.rolloutAuthority.principal(req, ask)) {
          const bound = b.op === "keys.accept" ? "node and transfer" : "node";
          return json(res, 200, { ok: false, error: opError("not_allowed", `${b.op} is the principal's: it carries the hub's signed assertion (x-morndo-principal, ADR-0052) for exactly this ${bound}, which the fleet cannot check here: refused`), store: null, storeSeq: null });
        }
      }
      if (b.op === "lane.deliver" || b.op === "delivery.cancel") {
        return json(res, 400, { ok: false, error: opError("bad_args", `${b.op} is not sent as an op: use /v1/deliveries`), store: null, storeSeq: null });
      }
      // Releasing a session ends the protected manager. The switch command does it on this machine, through
      // the session daemon. No caller of this API may, whatever name or key it sends.
      if (b.op === "session.remove" && b.args.release === true) {
        return json(res, 200, { ok: false, error: opError("not_allowed", "releasing a session is the switch command's, on the manager's own machine"), store: null, storeSeq: null });
      }
      // Cancel follows the job, not the node the caller named. The token stays in the args the owning node checks.
      if (b.op === "job.noticeResult") {
        const id = typeof b.args.id === "string" ? b.args.id : "";
        const notice = b.args.notice === "commented" || b.args.notice === "given_up" ? b.args.notice : null;
        const node = "node" in b.target ? b.target.node : "";
        if (!notice || !node) return json(res, 200, { ok: false, error: opError("bad_args", "missing"), store: null, storeSeq: null });
        const refusal = heldRefusal(b.op);
        if (refusal) return answerOp(res, refusal);
        const stored = d.jobs.report(node, id, notice);
        if (!stored) return json(res, 200, { ok: false, error: opError("denied", "missing"), store: null, storeSeq: null });
        const ran = await runOp({ node: stored.node }, b.op, { id, notice }, asked(req, b, scope));
        if (ran.outcome.ok) d.jobs.holdNotice(stored.node, stored.id, notice);
        return answerOp(res, ran);
      }
      if (b.op === "job.cancel") {
        const id = typeof b.args.id === "string" ? b.args.id : "";
        const owned = jobOwner(d, id, b.target);
        if (!owned) return json(res, 200, { ok: false, error: opError("denied", "missing"), store: null, storeSeq: null });
        return answerOp(res, await runOp({ node: owned.node }, b.op, args, asked(req, b, scope)));
      }
      const ran = await runOp(b.target, b.op, args, asked(req, b, scope));
      if (scope.kind === "worker" && b.op === "inventory.get") return answerOp(res, { status: ran.status, outcome: shownInventory(ran.outcome) });
      return answerOp(res, ran);
    }
    if (method === "GET" && s.length === 3 && first === "files") {
      const node = second ?? "";
      if (scope.kind === "worker" && !scope.policy.startNodes.has(node)) {
        const message = "reading a file is not allowed on the worker socket: that node is not one the worker socket may read";
        noteRefused("files", node, message, req);
        return json(res, 403, { error: "not_allowed", message });
      }
      const filePath = third ?? "";
      if (scope.kind === "worker" && look.isProtectedPath(node, filePath)) {
        const message = "reading a file is not allowed on the worker socket: that path belongs to a protected lane";
        noteRefused("files", node, message, req);
        return json(res, 403, { error: "not_allowed", message });
      }
      return streamFile(res, d.router, node, filePath);
    }
    if (method === "GET" && s.length === 1 && first === "lane-events") {
      const since = queryOf(req.url).get("since") ?? "0";
      if (!/^\d{1,15}$/.test(since)) throw new HttpError(400, "since must be a lane event's seq (a whole number, 0 for the oldest kept)");
      const events = d.laneEvents.since(Number(since));
      return json(res, 200, { events: scope.kind === "worker" ? visibleLaneEvents(events, hide) : events });
    }
    if (method === "GET" && s.length === 1 && first === "lane-watch") {
      const lanes = d.laneWatch?.view() ?? [];
      return json(res, 200, { lanes: scope.kind === "worker" ? visibleLaneWatch(lanes, hide) : lanes });
    }
    if (method === "GET" && s.length === 1 && first === "runs") {
      const runs = d.runs?.view() ?? [];
      return json(res, 200, { runs: scope.kind === "worker" ? visibleRuns(runs, hide) : runs });
    }
    // The Rollout the fleet carries (updates §7): reads answer however the fleet stands; the writes share the ops'
    // hold refusal (RL9) — nothing moves while the fleet updates itself.
    if (method === "GET" && s.length === 1 && first === "rollout") {
      return json(res, 200, {
        controlPlane: d.rollouts.controlPlane(), rollout: d.rollouts.latest(), aboveControlPlane: d.rollouts.aboveControlPlane(),
        nodesAhead: d.rollouts.nodesAhead(d.connections.list()),
      });
    }
    if (method === "POST" && s.length === 2 && first === "rollout" && (second === "committed" || second === "halt" || second === "resume")) {
      if (scope.kind === "worker") {
        const message = `rollout ${second} is not allowed on the worker socket`;
        noteRefused(`rollout.${second}`, null, message, req);
        return json(res, 403, { error: "not_allowed", message });
      }
      if (held()) return json(res, 503, { error: "updating", message: "the fleet is not taking new work while it updates" }, { "Retry-After": "1" });
      let body: unknown;
      try { body = await readJson(req); }
      catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return json(res, e.status, { error: e.message });
      }
      const parsed = parseRolloutBody(second, body);
      if (!parsed.ok) throw new HttpError(400, parsed.message);
      if (parsed.kind === "committed" && !d.rolloutAuthority.updater(req))
        return json(res, 403, { error: "not_allowed", message: "only the control plane's updater commits a Rollout, and the fleet cannot check it yet: refused" });
      if (parsed.kind === "halt" && !d.rolloutAuthority.updater(req))
        return json(res, 403, { error: "not_allowed", message: "a halt comes from a machine's own rollback (its health, or the control plane's updater) or the principal, which the fleet cannot check here yet: refused" });
      if (parsed.kind === "resume" && !d.rolloutAuthority.principal(req, { op: "rollout.resume", version: parsed.version }))
        return json(res, 403, { error: "not_allowed", message: "a resume is the principal's: it carries the hub's signed assertion (x-morndo-principal, updates §5.4) for exactly this Version, which the fleet cannot check here: refused" });
      if (parsed.kind === "committed") {
        const r = d.rollouts.committed(parsed.version, parsed.soakMinutes);
        if (!r.ok) return json(res, 409, { error: r.refused, message: r.message });
        d.audit.record("client", "rollout.committed", null, { version: parsed.version, client: clientOf(req) });
        return json(res, 200, { ok: true, rollout: r.rollout });
      }
      if (parsed.kind === "halt") {
        const r = d.rollouts.halt(parsed.version, parsed.machine, parsed.reason);
        if (r.changed) d.audit.record("client", "rollout.halted", null, { version: parsed.version, client: clientOf(req) });
        return json(res, 200, { ok: true, rollout: r.rollout });
      }
      const r = d.rollouts.resume(parsed.version);
      if (!r.ok) return json(res, 409, { error: r.refused, message: r.message });
      d.audit.record("client", "rollout.resumed", null, { version: parsed.version, client: clientOf(req) });
      return json(res, 200, { ok: true, rollout: r.rollout });
    }
    if (method === "POST" && s.length === 1 && first === "deliveries") {
      let body: unknown;
      try { body = await readJson(req); }
      catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return json(res, e.status, { ok: false, error: opError(e.status === 413 ? "too_large" : "bad_args", e.message) });
      }
      const parsed = parseDeliveryBody(body);
      if (!parsed.ok) return json(res, 400, { ok: false, error: opError("bad_args", parsed.message) });
      if (scope.kind === "worker") {
        const verdict = workerDeliveryVerdict(scope.policy, parsed.body, look);
        if (!verdict.ok) {
          const node = "workerId" in parsed.body ? (parseWorkerId(parsed.body.workerId)?.node ?? null) : look.nodeOfLane(parsed.body.lane);
          noteRefused("delivery.post", node, verdict.reason, req);
          return json(res, 200, { ok: false, error: opError("not_allowed", verdict.reason) });
        }
        return json(res, 200, await d.deliveries.post(parsed.body, clientOf(req), "worker"));
      }
      return json(res, 200, await d.deliveries.post(parsed.body, clientOf(req)));
    }
    if (method === "GET" && s.length === 1 && first === "deliveries") {
      const q = queryOf(req.url);
      const lane = q.get("lane") || undefined;
      const state = q.get("state") || undefined;
      if (state !== undefined && !STATES.has(state)) throw new HttpError(400, `state must be one of ${[...STATES].join(", ")}`);
      const deliveries = d.deliveries.list({ ...(lane === undefined ? {} : { lane }), ...(state === undefined ? {} : { state: state as DeliveryState }) });
      return json(res, 200, { deliveries: scope.kind === "worker" ? deliveries.map(x => redactDelivery(x, hide)) : deliveries });
    }
    if (method === "GET" && s.length === 2 && first === "deliveries") {
      const one = d.deliveries.get(second ?? "");
      if (!one) return json(res, 404, { error: "no_such_delivery" });
      return json(res, 200, scope.kind === "worker" ? { ...one, delivery: redactDelivery(one.delivery, hide) } : one);
    }
    if (method === "POST" && s.length === 3 && first === "deliveries" && third === "cancel") {
      if (scope.kind === "worker") {
        const one = d.deliveries.get(second ?? "");
        if (!one) return json(res, 404, { error: "no_such_delivery" });
        const verdict = workerDeliveryCancelVerdict(scope.policy, one.delivery.target, look);
        if (!verdict.ok) {
          noteRefused("delivery.cancel", one.delivery.node, verdict.reason, req);
          return json(res, 200, { ok: false, error: opError("not_allowed", verdict.reason) });
        }
        const answer = await d.deliveries.cancel(second ?? "", clientOf(req), "worker");
        return answer ? json(res, 200, answer) : json(res, 404, { error: "no_such_delivery" });
      }
      const answer = await d.deliveries.cancel(second ?? "", clientOf(req));
      return answer ? json(res, 200, answer) : json(res, 404, { error: "no_such_delivery" });
    }
    throw new HttpError(404, "no such route");
  }

  // Each request is handled to its end here, with its own catch, so the promise is dropped on purpose.
  async function handle(req: IncomingMessage, res: ServerResponse, scope: Scope) {
    try {
      const s = segments(req.url);
      if (s === null) return json(res, 404, { error: "unsupported_api", api: API_VERSIONS });
      await route(req, res, s, scope);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) d.log.error(`client API: ${req.method ?? "?"} failed`, e);
      if (!res.headersSent) json(res, status, { error: status === 500 ? "internal error" : (e as Error).message });
      else res.destroy();
    }
  }

  // WS /v1/events: every registered node's status first, then each online node's latest inventory and health, the jobs
  // and every lane's Run, the owner's changes snapshots, then each event as it happens. A client that doesn't read keeps its events in our memory (ws's bufferedAmount): past
  // eventsBufferBytes it is closed with 1013 and unsubscribed, and gets the current state again when it reconnects.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const sessionWss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxMessageBytes });
  const clients = new Set<WebSocket>();
  const sessionClients = new Set<WebSocket>();
  // An inventory answer the worker socket may show: remember the panes, then drop a protected lane's words. The outcome's
  // store and storeSeq stay; only result.panes changes.
  function shownInventory(outcome: Outcome): Outcome {
    if (!outcome.ok || d.worker === undefined) return outcome;
    const result = outcome.result;
    if (typeof result !== "object" || result === null || !("panes" in result) || !Array.isArray(result.panes)) return outcome;
    const panes = result.panes as Pane[];
    d.worker.identity.observe(panes);
    return { ...outcome, result: { ...result, panes: redactPanes(panes, hide) } };
  }
  // A live event for a worker socket: remember an inventory's panes, then redact. Null is an event that socket does not see.
  function workerEvent(e: FleetEvent): FleetEvent | null {
    if (e.t === "changes") return null;
    if (e.t === "inventory" && d.worker !== undefined) {
      const body = e.body;
      if (typeof body === "object" && body !== null) {
        if ("panes" in body && Array.isArray(body.panes)) d.worker.identity.observe(body.panes as Pane[]);
        if ("sessions" in body && Array.isArray(body.sessions)) d.worker.identity.observeSessions(e.node, body.sessions);
      }
    }
    return redactEvent(e, hide);
  }
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, scope: Scope) => {
    socket.on("error", () => socket.destroy());
    let s: string[] | null;
    try { s = segments(req.url); } catch { s = null; }
    if (!s || s.length !== 1 || (s[0] !== "events" && s[0] !== "sessions")) { socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
    if (s[0] === "sessions") {
      if (scope.kind === "worker") {
        const body = "the worker socket is closed to sessions\n";
        socket.write(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        socket.end();
        return;
      }
      sessionWss.handleUpgrade(req, socket, head, ws => {
        sessionClients.add(ws);
        ws.on("message", raw => {
          const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : Array.isArray(raw) ? Buffer.concat(raw).toString("utf8") : Buffer.from(raw).toString("utf8");
          let value: unknown;
          try { value = JSON.parse(text); } catch { ws.close(1003, "bad message"); return; }
          if (!d.sessionLanes.client(ws, value)) ws.close(1003, "bad message");
        });
        ws.on("error", e => d.log.warn(`sessions socket: ${e.message}`));
        ws.on("close", () => sessionClients.delete(ws));
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      clients.add(ws);
      let unsubscribe = () => {};
      const send = (e: FleetEvent) => {
        if (ws.readyState !== ws.OPEN) return;
        const event = scope.kind === "worker" ? workerEvent(e) : e;
        if (event === null) return;
        if (ws.bufferedAmount > eventsBufferBytes) {
          unsubscribe();
          d.log.warn(`events socket: a client is ${ws.bufferedAmount} bytes behind; closing it (1013)`);
          ws.close(1013, "too far behind; reconnect for the current state");
          return;
        }
        ws.send(JSON.stringify(event));
      };
      const nodes = d.connections.list();
      for (const n of nodes) send({ t: "status", node: n.name, body: { status: n.status } });
      for (const n of nodes.filter(x => x.status === "online")) {
        const latest = d.connections.latest(n.name);
        if (latest.inventory) send({ t: "inventory", node: n.name, body: latest.inventory });
        if (latest.health) send({ t: "health", node: n.name, body: latest.health });
      }
      for (const job of d.jobs.snapshot()) send({ t: "job", node: job.node, body: job });
      for (const run of d.runs?.view() ?? []) send({ t: "run", node: run.node, body: run });
      if (scope.kind === "owner") {
        for (const { node, changes } of d.nodes.changes()) send({ t: "changes", node, body: changes });
      }
      unsubscribe = d.events.subscribe(send);
      ws.on("error", e => d.log.warn(`events socket: ${e.message}`));
      ws.on("close", () => { clients.delete(ws); unsubscribe(); });
    });
  };

  // One HTTP server per socket (the owner, and the worker when configured). They share the events clients.
  const sockets: { server: Server; path: string }[] = [];
  async function listen(path: string, scope: Scope): Promise<void> {
    prepareSocketDir(path);
    await clearStaleSocket(path);
    const server = createServer((req, res) => void handle(req, res, scope));
    server.on("upgrade", (req, socket, head) => onUpgrade(req, socket, head, scope));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, () => { server.off("error", reject); resolve(); });
      });
    } catch (e) {
      server.close();
      try { unlinkSync(path); } catch { /* not listening */ }
      throw e;
    }
    chmodSync(path, 0o600);
    sockets.push({ server, path });
  }
  // server.close() stops accepting and closes the idle connections; one still answering (a POST /v1/op whose outcome
  // Connections.stop() has just settled) keeps its socket until its reply is written, so the client gets the outcome
  // and its store instead of "socket hang up", and is closed as soon as it is idle again (closeIdleConnections, every
  // 20 ms). Whatever is still open after CLOSE_DRAIN_MS is closed then by closeAllConnections(), which takes "active
  // connections connected to this server which are sending a request or waiting for a response" too, called after
  // server.close() as the docs recommend (https://nodejs.org/docs/latest-v24.x/api/http.html#servercloseallconnections,
  // read 2026-10-07). Both sockets close, and both socket files go.
  const close = () => new Promise<void>(resolve => {
    for (const ws of clients) ws.terminate();
    for (const ws of sessionClients) ws.terminate();
    wss.close();
    sessionWss.close();
    d.sessionLanes.stop();
    if (sockets.length === 0) { resolve(); return; }
    let left = sockets.length;
    for (const { server, path } of sockets) {
      const reap = setInterval(() => server.closeIdleConnections(), 20);
      const drain = setTimeout(() => server.closeAllConnections(), CLOSE_DRAIN_MS);
      server.close(() => {
        clearInterval(reap);
        clearTimeout(drain);
        try { unlinkSync(path); } catch { /* already gone */ }
        if (--left === 0) resolve();
      });
      server.closeIdleConnections();
    }
  });
  try {
    await listen(socketPath, { kind: "owner" });
    if (d.worker) await listen(d.worker.socketPath, { kind: "worker", policy: d.worker.scope });
  } catch (e) {
    await close();
    throw e;
  }
  return { close };
}

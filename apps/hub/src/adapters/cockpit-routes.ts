// HTTP for /api/cockpit/. The views are built in application/cockpit.ts. This file matches the path
// and refuses what the hub does not do. The cockpit tests check the answer against the contract.
import { hostname } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mayCommand, type AccessPolicy, type RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "../application/ports.ts";
import type { CommandOutcome } from "../application/session-commands.ts";
import { commentPageFromQuery, isCommentCommand, validate, type CommentCommand, type ErrorCode } from "@morndo/cockpit-api";
import type { Authenticated } from "../application/access-service.ts";
import type { CockpitComments } from "../application/cockpit-comments.ts";
import {
  COCKPIT_CONTRACT_VERSION, briefView, cockpitLaneId, cockpitProblem, decisionsView, laneView, modelsView, officeNameOf, openAskCount, principalName, sidebarView, skillsView,
  timeZoneOf, workspaceView,
} from "../application/cockpit.ts";
import { log } from "./log.ts";
import { redactFeed } from "./view-redact.ts";

export type CockpitHttp = {
  caller: () => Authenticated | null;
  originOk: boolean;
  policy: () => AccessPolicy;
  officeName: string | null;
  timeZone: () => unknown;
  now: () => number;
  lanes: () => readonly RosterEntry[];
  sessionOf: (id: string) => SessionLaneListing | null;
  /** A session lane the roster does not show yet (one lane.file opened a moment ago), by its cockpit id. */
  sessionLane?: (id: string) => { entry: RosterEntry; session: SessionLaneListing } | null;
  managerWindow: string;
  asks: () => readonly { status: string }[];
  headers: Record<string, string>;
  command: (body: Record<string, unknown>, key: string | null) => Promise<CommandOutcome>;
  comments: CockpitComments;
  commentWritesReady: () => boolean;
};

/** Answers a cockpit request. A command runs after this returns its promise, which settles when the answer is written, so
 * the hub's in-flight count (and the updater's drain behind it) covers the whole command. */
export function handleCockpit(req: IncomingMessage, res: ServerResponse, path: string, http: CockpitHttp): void | Promise<void> {
  const failed = (error: unknown) => {
    log.error("cockpit request failed", error);
    if (!res.headersSent) refuse(res, http.headers, 500, "internal", "The cockpit could not finish the request.");
  };
  try {
    const running = serve(req, res, path, http);
    if (running) return running.catch(failed);
  } catch (error) {
    failed(error);
  }
}

export function writeCockpitError(
  res: ServerResponse, headers: Record<string, string>, status: number, code: ErrorCode, detail: string, extra: Record<string, string> = {},
): void {
  refuse(res, { ...headers, ...extra }, status, code, detail);
}

function serve(req: IncomingMessage, res: ServerResponse, path: string, http: CockpitHttp): void | Promise<void> {
  const who = http.caller();
  if (!who) {
    refuse(res, http.headers, 401, "unauthorized", "Sign in again to open the cockpit.");
    return;
  }
  const url = new URL(req.url ?? "/", "http://hub");
  if (url.searchParams.has("as")) {
    refuse(res, http.headers, 400, "badRequest", "The hub has one principal and does not act as someone else.");
    return;
  }
  const method = req.method ?? "GET";
  // A cookie is an ambient credential. A browser write from another origin must not ride it. GET stays open:
  // the Mac app sends no Origin, and /api checks Origin on a state change.
  if (method !== "GET" && method !== "HEAD" && !http.originOk) {
    refuse(res, http.headers, 403, "forbidden", "This request's Origin is not the hub.");
    return;
  }
  const parts = segmentsOf(path);
  if (parts === null) {
    refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
    return;
  }
  const place = officeNameOf(http.officeName, hostname());
  const person = principalName(http.officeName);
  const zone = timeZoneOf(http.timeZone());
  if (parts[0] === "comments" && parts.length <= 2) {
    if (method !== "GET" && method !== "HEAD") return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for comments.");
    const id = parts[1];
    if (id !== undefined) {
      const thread = http.comments.read(id);
      if (!thread) return refuse(res, http.headers, 404, "notFound", "No comment with that id.");
      return send(res, http.headers, 200, thread);
    }
    const page = commentPageFromQuery(url.searchParams);
    if (!page) return refuse(res, http.headers, 400, "badRequest", "Choose a page for the comments.");
    return send(res, http.headers, 200, http.comments.list(page));
  }
  if (parts.length === 1) return one(req, res, http, method, parts[0] ?? "", place, person, zone, who);
  if (parts.length === 2) return two(res, http, method, parts[0] ?? "", parts[1] ?? "", person);
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

function one(
  req: IncomingMessage, res: ServerResponse, http: CockpitHttp, method: string, head: string, place: string, person: string, zone: string,
  who: Authenticated,
): void | Promise<void> {
  const read = method === "GET" || method === "HEAD";
  if (head === "workspace") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the workspace.");
    return send(res, http.headers, 200, workspaceView({ officeName: place, ownerName: person, timezone: zone }));
  }
  if (head === "sidebar") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the sidebar.");
    return send(res, http.headers, 200, sidebarView(http.lanes(), http.managerWindow, id => http.sessionOf(id)));
  }
  if (head === "brief") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the brief.");
    return send(res, http.headers, 200, briefView(openAskCount(http.asks()), http.now()));
  }
  if (head === "decisions") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for decisions.");
    return send(res, http.headers, 200, decisionsView());
  }
  if (head === "models") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for models.");
    return send(res, http.headers, 200, modelsView());
  }
  if (head === "skills") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for skills.");
    return send(res, http.headers, 200, skillsView());
  }
  if (head === "actions") {
    if (method !== "POST") return refuse(res, http.headers, 405, "methodNotAllowed", "Use POST for a command.");
    if (!mayCommand(who.session, http.now(), http.policy())) {
      req.resume();
      return refuse(res, http.headers, 403, "step_up_required", "This command needs a fresh passkey.");
    }
    return runAction(req, res, http, who);
  }
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

function two(res: ServerResponse, http: CockpitHttp, method: string, head: string, id: string, office: string): void {
  const read = method === "GET" || method === "HEAD";
  if (head === "lanes") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a lane.");
    const lane = http.lanes().find(entry => cockpitLaneId(entry.id) === id);
    if (lane) return send(res, http.headers, 200, laneView(lane, office, http.sessionOf(lane.id)));
    // A lane lane.file opened is served before the next poll puts it on the roster (round 07).
    const filed = http.sessionLane?.(id) ?? null;
    if (filed) return send(res, http.headers, 200, laneView(filed.entry, office, filed.session));
    return refuse(res, http.headers, 404, "notFound", "No lane with that id.");
  }
  if (head === "decisions") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a decision.");
    return refuse(res, http.headers, 404, "notFound", "No decision with that id.");
  }
  if (head === "threads") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a thread.");
    return refuse(res, http.headers, 404, "notFound", "No thread with that id.");
  }
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

function segmentsOf(path: string): string[] | null {
  const root = "/api/cockpit";
  if (path !== root && !path.startsWith(`${root}/`)) return null;
  const decoded: string[] = [];
  for (const part of path.slice(root.length).split("/")) {
    if (part.length === 0) continue;
    let text: string;
    try { text = decodeURIComponent(part); } catch { return null; }
    if (text.includes("/") || text.includes("\0")) return null;
    decoded.push(text);
  }
  return decoded;
}

const SESSION_COMMANDS = new Set(["lane.file", "lane.act", "lane.undoFile"]);

async function runAction(req: IncomingMessage, res: ServerResponse, http: CockpitHttp, who: Authenticated): Promise<void> {
  try {
    const read = await readJson(req);
    if (!read.ok) {
      // The caller's to fix, not the hub's failure. A body past the cap is answered first, and the connection closes
      // once the rest of it has been read and dropped (round 07).
      refuse(res, read.status === 413 ? { ...http.headers, Connection: "close" } : http.headers, read.status, read.code, read.detail);
      return;
    }
    const body = read.value;
    const type = isRecord(body) && typeof body.type === "string" ? body.type : "";
    const key = headerText(req, "idempotency-key");
    if (isCommentCommand(type)) {
      if (!http.commentWritesReady()) return refuse(res, { ...http.headers, "Retry-After": "1" }, 503, "unavailable", "The hub is updating.");
      const command = validate<CommentCommand>("Command", body);
      if (!command.ok) {
        return refuse(res, http.headers, 400, "badRequest", "The comment command is invalid.");
      }
      const result = http.comments.command(command.value, key, who);
      if (!result.ok) return refuse(res, http.headers, result.status, result.code, result.detail);
      return send(res, http.headers, 200, { ok: true, comment: result.comment, events: [], receipt: null, laneId: null, message: null });
    }
    if (!SESSION_COMMANDS.has(type)) {
      refuse(res, http.headers, 400, "badRequest", "The hub does not carry out cockpit commands yet.");
      return;
    }
    const done = await http.command(body as Record<string, unknown>, key);
    // The contract's CommandResult (R7a). lane.file names the lane it opened; the hub keeps no receipt or events here.
    if (done.ok) send(res, http.headers, 200, { receipt: null, ok: true, events: [], laneId: done.laneId, message: null });
    else refuse(res, http.headers, done.status, done.code, done.detail);
  } catch (error) {
    log.error("cockpit command failed", error);
    if (!res.headersSent) refuse(res, http.headers, 500, "internal", "The cockpit could not finish the request.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headerText(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : null;
}

const BODY_MAX = 1_000_000;
// What of a body past the cap is still read (and dropped) so its answer reaches the caller; past that, it is cut off.
const DRAIN_MAX = 8 * 1024 * 1024;

type Read = { ok: true; value: unknown } | { ok: false; status: 400 | 413; code: "badRequest" | "payloadTooLarge"; detail: string };

function readJson(req: IncomingMessage): Promise<Read> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (over) {
        if (size > BODY_MAX + DRAIN_MAX) req.destroy();
        return;
      }
      if (size > BODY_MAX) {
        over = true;
        chunks.length = 0;
        resolve({ ok: false, status: 413, code: "payloadTooLarge", detail: "The command is larger than the hub takes." });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over) return;
      if (chunks.length === 0) { resolve({ ok: true, value: {} }); return; }
      try { resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }); }
      catch { resolve({ ok: false, status: 400, code: "badRequest", detail: "The command is not JSON." }); }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, headers: Record<string, string>, status: number, body: unknown): void {
  write(res, headers, status, body);
}

function refuse(res: ServerResponse, headers: Record<string, string>, status: number, code: ErrorCode, detail: string): void {
  write(res, headers, status, cockpitProblem(status, code, detail));
}

function write(res: ServerResponse, headers: Record<string, string>, status: number, body: unknown): void {
  res.writeHead(status, {
    ...headers,
    "Content-Type": status >= 400 ? "application/problem+json; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "cockpit-contract": COCKPIT_CONTRACT_VERSION,
  });
  res.end(JSON.stringify(redactFeed(body)));
}

import type { ScheduledBriefs } from "../application/scheduled-briefs.ts";
// HTTP for /api/cockpit/. The views are built in application/cockpit-views/. This file matches the path
// and refuses what the hub does not do. The cockpit tests check the answer against the contract.
import { hostname } from "node:os";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { commentPageFromQuery, type AccessView, type AccountsView, type DecisionView, type ErrorCode, type LaneView, type ManagerView, type MembersView, type OverviewView, type SidebarView, type SignInState, type ThreadView, type TopicView, type UsageView, type WorkspaceView } from "@morndo/cockpit-api";
import { rightFor, type RightsReader, type RightsVerdict } from "@morndo/domain";
import type { PersonSession } from "../application/access-service.ts";
import { validDeviceId, type CockpitPrefs } from "../application/cockpit-prefs.ts";
import type { CockpitComments } from "../application/cockpit-comments.ts";
import type { CockpitRights } from "../application/cockpit-rights.ts";
import type { Answer } from "../application/cockpit-commands.ts";
import type { LaterFor } from "../application/cockpit-views/decisions.ts";
import type { EscalationView } from "../application/escalation-service.ts";
import {
  COCKPIT_CONTRACT_VERSION, briefView, cockpitProblem, decisionsView, modelsView, officeNameOf, skillsView,
  workspaceView,
} from "../application/cockpit.ts";
import { eveningCut, type BriefFacts } from "../application/cockpit-views/brief.ts";
import type { workViews } from "../application/cockpit-views/work.ts";
import { OWNER_ID } from "../application/cockpit-views/actors.ts";
import { apiKeyRules } from "../application/api-keys.ts";
import { emptyPullsView, type PullsReadView } from "../application/cockpit-views/pulls.ts";
import { draftsView } from "../application/cockpit-views/lists.ts";
import { settingsView } from "../application/cockpit-views/settings.ts";
import { log } from "./log.ts";
import { isManagerThread } from "../application/manager-chat.ts";
import type { PageStore } from "./page-store.ts";
import { PAGE_SLUG } from "@morndo/protocol";
import { redactResponse } from "./view-redact.ts";

export type CockpitHttp = {
  caller: () => PersonSession | null;
  originOk: boolean;
  officeName: string | null;
  timeZone: () => string;
  now: () => number;
  actor: (personId: string) => WorkspaceView["me"] | null;
  /** The invitations this person holds and has not accepted: their own, and no one else's. */
  invitations: (personId: string) => NonNullable<WorkspaceView["me"]["pendingInvitations"]>;
  members: () => MembersView;
  accounts: () => AccountsView;
  usage: () => UsageView;
  overview: (person: string) => OverviewView | null;
  pulls: () => PullsReadView;
  /** Who may read what (S9): the table's verdict for each view, from the caller's own grants. */
  rights: CockpitRights;
  /** A topic's sharing settings, for the owner. */
  access: (topicId: string) => AccessView | null;
  /** The person this caller is: their own. Their preferences, pins, recent pages and module are theirs alone. */
  person: (who: PersonSession) => string;
  /** The reader's own preferences, pins, recent pages and module (application/cockpit-prefs.ts). */
  prefs: CockpitPrefs;
  sidebar: (person: string) => SidebarView;
  topic: (id: string, person: string) => TopicView | null;
  history: ReturnType<typeof workViews>["history"];
  manager: () => ManagerView;
  hasLaneThread: (id: string) => boolean;
  readThread: (id: string, cursor: string | null, limit: number | null) => Promise<ThreadView | null>;
  /** A lane as `person` reads it: their own person is "You". */
  lane: (id: string, person: string) => LaneView | null;
  signIn: (id: string) => Promise<SignInState | null>;
  asks: () => readonly EscalationView[];
  scheduled: ScheduledBriefs;
  pages: PageStore;
  later?: () => LaterFor;
  /** The topics, lanes and history the reader may see, by the topic page's own rule. */
  briefFacts: (person: string, since: number) => BriefFacts;
  decisionPicture: (id: string, picture: string) => { mime: string; bytes: Uint8Array } | null;
  decision: (id: string) => DecisionView | null;
  headers: Record<string, string>;
  /** The command pipeline (application/cockpit-commands.ts): the body as read, the caller, the Idempotency-Key. */
  command: (who: PersonSession, body: unknown, key: string | null) => Promise<Answer>;
  comments: CockpitComments;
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
  const method = req.method ?? "GET";
  const reader = http.rights.reader(http.person(who));
  if (!reader) return refuse(res, http.headers, 401, "unauthorized", "Sign in again to open the cockpit.");
  const url = new URL(req.url ?? "/", "http://hub");
  if (url.searchParams.has("as")) {
    refuse(res, http.headers, 400, "badRequest", "The hub does not act as someone else.");
    return;
  }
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
  const place = officeNameOf(http.officeName, who.person === OWNER_ID ? hostname() : "Morndo");
  // What only the owner reads: refused before any lookup, so a member learns nothing of what is there (H22 c).
  if (reader.kind !== "owner" && (parts[0] === "pages" || parts[0] === "comments" || parts[0] === "briefs" || (parts.length === 3 && parts[0] === "topics" && parts[2] === "access")
    || (parts.length === 1 && OWNER_VIEWS.has(parts[0] ?? "")))) {
    return refuse(res, http.headers, 403, "forbidden", "This is the owner's.");
  }
  if (parts.length === 4 && parts[0] === "decisions" && parts[2] === "pictures") {
    if (method !== "GET" && method !== "HEAD") return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET or HEAD for a picture.");
    const file = reader.kind === "owner" ? http.decisionPicture(parts[1]!, parts[3]!) : null;
    if (!file) return refuse(res, http.headers, 404, "notFound", "No such decision picture.");
    res.writeHead(200, {
      ...http.headers, "cockpit-contract": COCKPIT_CONTRACT_VERSION,
      "Content-Type": file.mime, "Content-Length": file.bytes.length, "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    res.end(method === "HEAD" ? undefined : file.bytes);
    return;
  }
  if (parts[0] === "pages" && parts.length <= 2) {
    if (method !== "GET") {
      // The response body for HEAD is suppressed by the HTTP server.
      const headers = { ...http.headers, Allow: "GET" };
      return refuse(res, headers, 405, "methodNotAllowed", "Use GET for pages.");
    }
    const slug = parts[1];
    if (slug === undefined) return send(res, http.headers, 200, http.pages.list(http.now()));
    const page = PAGE_SLUG.test(slug) && (slug !== "letters" || who.person === OWNER_ID) ? http.pages.read(slug, http.now()) : null;
    if (!page) return refuse(res, http.headers, 404, "notFound", "No page with that slug.");
    if ("error" in page) return refuse(res, http.headers, 400, "badRequest", "This page can't be read any more.");
    return write(res, http.headers, 200, page, `/api/cockpit/pages/${slug}`);
  }
  if (parts[0] === "briefs" && parts.length <= 2) {
    if (method !== "GET" && method !== "HEAD") return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for earlier briefs.");
    const slot = parts[1];
    if (slot === undefined) return send(res, http.headers, 200, { items: http.scheduled.list() });
    const row = http.scheduled.read(slot);
    return row ? send(res, http.headers, 200, row) : refuse(res, http.headers, 404, "notFound", "There is no brief for that time.");
  }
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
  if (parts.length === 1) return one(req, res, http, method, parts[0] ?? "", place, who, reader);
  if (parts.length === 2) return two(res, http, method, parts[0] ?? "", parts[1] ?? "", http.person(who), reader, url.searchParams);
  if (parts.length === 3 && parts[0] === "topics" && parts[2] === "access") {
    if (method !== "GET" && method !== "HEAD") return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a topic's access.");
    const view = http.access(parts[1]!);
    return view ? send(res, http.headers, 200, view) : refuse(res, http.headers, 404, "notFound", "No topic with that id.");
  }
  if (parts.length === 3 && parts[0] === "topics" && parts[2] === "history") {
    if (method !== "GET" && method !== "HEAD") return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for history.");
    const rawLimit = url.searchParams.get("limit");
    const cursor = url.searchParams.get("cursor");
    if (rawLimit !== null && !/^\d+$/.test(rawLimit)) return refuse(res, http.headers, 400, "badRequest", "limit must be a whole number from 1 to 100.");
    if (cursor !== null && !/^[a-zA-Z0-9_-]{1,24}$/.test(cursor)) return refuse(res, http.headers, 400, "badRequest", "This cursor is not one this history gave.");
    const result = http.history(parts[1]!, http.person(who), {
      ...(rawLimit === null ? {} : { limit: Number(rawLimit) }), cursor, laneId: url.searchParams.get("laneId"),
    });
    if (!result.ok) return refuse(res, http.headers, result.status, result.code, result.detail);
    return send(res, http.headers, 200, result.page);
  }
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

// The views only the owner reads. A member is refused before the view is built.
const OWNER_VIEWS: ReadonlySet<string> = new Set(["members", "manager", "skills", "accounts", "usage", "api-keys"]);

function one(
  req: IncomingMessage, res: ServerResponse, http: CockpitHttp, method: string, head: string, place: string,
  who: PersonSession, reader: RightsReader,
): void | Promise<void> {
  const read = method === "GET" || method === "HEAD";
  if (head === "workspace" || head === "settings") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", `Use GET for ${head === "workspace" ? "the workspace" : "settings"}.`);
    // The layout of one device: `?deviceId=`, 1 to 200 characters. Without it, the reader's own default.
    const query = new URL(req.url ?? "/", "http://hub").searchParams;
    const device = query.get("deviceId");
    if (device !== null && !validDeviceId(device)) return refuse(res, http.headers, 400, "badRequest", "The deviceId has 1 to 200 characters.");
    const reader = http.person(who);
    const prefs = http.prefs.preferences(reader, device);
    const module = http.prefs.moduleOf(reader);
    if (head === "settings") return send(res, http.headers, 200, settingsView(prefs, module));
    const me = http.actor(reader);
    if (!me) return refuse(res, http.headers, 401, "unauthorized", "Sign in again to open the cockpit.");
    const pending = http.invitations(reader);
    return send(res, http.headers, 200, workspaceView({ officeName: place, me: pending.length === 0 ? me : { ...me, pendingInvitations: pending }, timezone: http.timeZone(), module, prefs }));
  }
  if (head === "members") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for members.");
    return send(res, http.headers, 200, http.members());
  }
  if (head === "accounts" || head === "usage") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", `Use GET for ${head}.`);
    return send(res, http.headers, 200, http[head]());
  }
  if (head === "recent") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for recent pages.");
    return send(res, http.headers, 200, http.prefs.recent(http.person(who)));
  }
  if (head === "sidebar") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the sidebar.");
    return send(res, http.headers, 200, http.sidebar(http.person(who)));
  }
  if (head === "manager") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the Manager.");
    return send(res, http.headers, 200, http.manager());
  }
  if (head === "pulls") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for pulls.");
    return send(res, http.headers, 200, reader.kind === "owner" ? http.pulls() : emptyPullsView);
  }
  if (head === "drafts") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for drafts.");
    return send(res, http.headers, 200, draftsView());
  }
  if (head === "brief") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for the brief.");
    const now = http.now();
    const asks = reader.kind === "owner" ? http.asks() : [];
    const view = briefView(asks, now, http.briefFacts(http.person(who), eveningCut(now, http.timeZone())), http.later?.());
    if (reader.kind !== "owner") return send(res, http.headers, 200, { ...view, written: null, lede: "Nothing waits for you." });
    const next = http.scheduled.next();
    return send(res, http.headers, 200, { ...view, written: http.scheduled.current(), ...(next && { nextBriefAt: next }) });
  }
  if (head === "overview") {
    if (!read) return refuse(res, { ...http.headers, Allow: "GET, HEAD, PUT" }, 405, "methodNotAllowed", "Use GET to read the overview.");
    return sendOverview(req, res, http.headers, http.overview(http.person(who)));
  }
  if (head === "decisions") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for decisions.");
    return send(res, http.headers, 200, decisionsView(reader.kind === "owner" ? http.asks() : [], http.later?.()));
  }
  if (head === "models") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for models.");
    return send(res, http.headers, 200, modelsView());
  }
  if (head === "skills") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for skills.");
    return send(res, http.headers, 200, skillsView());
  }
  if (head === "api-keys") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for API key rules.");
    return send(res, http.headers, 200, apiKeyRules());
  }
  if (head === "actions") {
    if (method !== "POST") return refuse(res, http.headers, 405, "methodNotAllowed", "Use POST for a command.");
    return runAction(req, res, http, who);
  }
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

function two(res: ServerResponse, http: CockpitHttp, method: string, head: string, id: string, person: string, reader: RightsReader, query: URLSearchParams): void | Promise<void> {
  const read = method === "GET" || method === "HEAD";
  if (head === "signins") {
    if (reader.kind !== "owner") return refuse(res, http.headers, 404, "notFound", "No sign-in with that id.");
    if (!read) return refuse(res, { ...http.headers, Allow: "GET, HEAD" }, 405, "methodNotAllowed", "Use GET for a sign-in.");
    return http.signIn(id).then(view => {
      if (view) return send(res, http.headers, 200, view);
      return refuse(res, http.headers, 404, "notFound", "No sign-in with that id.");
    });
  }
  if (head === "lanes") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a lane.");
    // A lane in a topic is read by who holds all of it; one in none is the owner's. A lane the reader has no role on is not found.
    const held = http.rights.lane(person, id);
    const verdict = rightFor(reader, held.role, held.topic === null ? "lane.unplaced" : "lane.placed");
    if (verdict !== "full") return refused(res, http, verdict, "lane");
    const lane = http.lane(id, person);
    if (lane) return send(res, http.headers, 200, lane);
    return refuse(res, http.headers, 404, "notFound", "No lane with that id.");
  }
  if (head === "topics") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a topic.");
    const topic = http.topic(id, person);
    if (topic) return send(res, http.headers, 200, topic);
    return refuse(res, http.headers, 404, "notFound", "No topic with that id.");
  }
  if (head === "decisions") {
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a decision.");
    const view = reader.kind === "owner" ? http.decision(id) : null;
    if (view) return send(res, http.headers, 200, view);
    return refuse(res, http.headers, 404, "notFound", "No decision with that id.");
  }
  if (head === "threads") {
    if (reader.kind !== "owner" || (!isManagerThread(id) && !http.hasLaneThread(id))) return refuse(res, http.headers, 404, "notFound", "No thread with that id.");
    if (!read) return refuse(res, http.headers, 405, "methodNotAllowed", "Use GET for a thread.");
    const cursor = query.get("cursor"), limit = query.get("limit");
    if (cursor !== null && (cursor.length === 0 || cursor.length > 400) || limit !== null && !/^(?:[1-9][0-9]?|100)$/.test(limit)) {
      return refuse(res, http.headers, 400, "badRequest", "Choose a valid thread page.");
    }
    return http.readThread(id, cursor, limit === null ? null : Number(limit)).then(view => {
      if (view) return send(res, http.headers, 200, view);
      return refuse(res, http.headers, 400, "badRequest", "This thread page is no longer available.");
    });
  }
  refuse(res, http.headers, 404, "notFound", "No such cockpit route.");
}

// A verdict that is not the whole view: not found for what the reader has no role on, forbidden for what they may read and not use.
function refused(res: ServerResponse, http: CockpitHttp, verdict: RightsVerdict, what: string): void {
  if (verdict === "notFound") return refuse(res, http.headers, 404, "notFound", `No ${what} with that id.`);
  return refuse(res, http.headers, 403, "forbidden", "This is outside this reader's access.");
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

// The body is read here, and everything after it is the pipeline's: validation, the hold, the passkey, idempotency, rights,
// the effect (application/cockpit-commands.ts). A command is read before any of those, so a refusal is answered in full.
async function runAction(req: IncomingMessage, res: ServerResponse, http: CockpitHttp, who: PersonSession): Promise<void> {
  try {
    const read = await readCockpitJson(req);
    if (!read.ok) {
      // The caller's to fix, not the hub's failure. A body past the cap is answered first, and the connection closes
      // once the rest of it has been read and dropped (round 07).
      refuse(res, read.status === 413 ? { ...http.headers, Connection: "close" } : http.headers, read.status, read.code, read.detail);
      return;
    }
    const answer = await http.command(who, read.value, headerText(req, "idempotency-key"));
    write(res, { ...http.headers, ...answer.headers }, answer.status, answer.body);
  } catch (error) {
    log.error("cockpit command failed", error);
    if (!res.headersSent) refuse(res, http.headers, 500, "internal", "The cockpit could not finish the request.");
  }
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

export function readCockpitJson(req: IncomingMessage, max = BODY_MAX, subject = "command", strictUtf8 = false): Promise<Read> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (over) {
        if (size > max + DRAIN_MAX) req.destroy();
        return;
      }
      if (size > max) {
        over = true;
        chunks.length = 0;
        resolve({ ok: false, status: 413, code: "payloadTooLarge", detail: `The ${subject} is larger than the hub takes.` });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over) return;
      if (chunks.length === 0) { resolve({ ok: true, value: {} }); return; }
      try {
        const bytes = Buffer.concat(chunks);
        const text = strictUtf8 ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes.toString("utf8");
        resolve({ ok: true, value: JSON.parse(text) as unknown });
      } catch {
        resolve({ ok: false, status: 400, code: "badRequest", detail: `The ${subject} is not JSON.` });
      }
    });
    req.on("error", reject);
  });
}

export function sendOverview(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>, view: OverviewView | null): void {
  if (!view) return refuse(res, headers, 500, "internal", "The latest overview could not be read.");
  const body = JSON.stringify(redactResponse("", view));
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  const matches = req.headers["if-none-match"]?.split(",").some(tag => {
    const value = tag.trim();
    return value === "*" || value.replace(/^W\//, "") === etag;
  });
  res.writeHead(matches ? 304 : 200, {
    ...headers,
    "Cache-Control": "private, no-cache",
    "cockpit-contract": COCKPIT_CONTRACT_VERSION,
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
    Vary: "Authorization, Cookie",
  });
  res.end(matches || req.method === "HEAD" ? undefined : body);
}

function send(res: ServerResponse, headers: Record<string, string>, status: number, body: unknown): void {
  write(res, headers, status, body);
}

function refuse(res: ServerResponse, headers: Record<string, string>, status: number, code: ErrorCode, detail: string): void {
  write(res, headers, status, cockpitProblem(status, code, detail));
}

function write(res: ServerResponse, headers: Record<string, string>, status: number, body: unknown, path = ""): void {
  res.writeHead(status, {
    ...headers,
    "Content-Type": status >= 400 ? "application/problem+json; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "cockpit-contract": COCKPIT_CONTRACT_VERSION,
  });
  res.end(JSON.stringify(redactResponse(path, body)));
}

export { write as writeCockpitJson };

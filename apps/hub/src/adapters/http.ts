import {
  ManagerChat, managerThreads, managerMessageCount, MANAGER_PAGE_ENTRIES,
  MANAGER_PAGE_MESSAGES, SESSION_MANAGER_POINTER, isManagerThread, lastLaneRead, rememberLaneRead, refuseUnread, SESSION_LANE_POINTER, type ChatLane,
} from "../application/manager-chat.ts";
// HTTP + WebSocket adapter. Translates requests into application-service calls; holds no domain rules itself.
// Hardening per ADR-0004: Origin checks on every state change and upgrade, __Host- cookie, proxy identity gate,
// CSP with hashes of the app's inline scripts, small bodies, rate limits on the passkey endpoints.
import { createHash, randomUUID } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { hostname } from "node:os";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CONTROL_FRESHNESS_MS, CONVERSATION_CAP, LONGEST_SESSION_MS, STAY_CHOICES, STEP_UP_CHOICES, formatFingerprint, mayCommand, type AccountUsage, type BoardActor, type FeedEvent, type Transcription } from "@morndo/domain";
import { Flight, HoldWatch, productStamp } from "@morndo/service-kit";
import { catchUp } from "../application/catchup.ts";
import { chats, digest } from "../application/chats.ts";
import { CockpitFeed, COCKPIT_PING_MS, COCKPIT_SOCKETS_PER_DEVICE, offerCockpitFrame, sidebarWorkerIds } from "../application/cockpit-feed.ts";
import { appSheetFlow, appSheetRequest } from "../application/app-signin.ts";
import { COCKPIT_CONTRACT_VERSION, OWNER_ID, briefView, cockpitErrorCode, cockpitLaneId, cockpitProblem, decisionsView, laneView, officeNameOf, owner, principalName } from "../application/cockpit.ts";
import { hubTimeZone } from "../application/time-zone.ts";
import { accountViews, watchAccountViews } from "../application/cockpit-views/accounts.ts";
import { managerActor, memberActor } from "../application/cockpit-views/actors.ts";
import { eveningCut } from "../application/cockpit-views/brief.ts";
import { laterEvents } from "@morndo/cockpit-api";
import { ScheduledBriefs } from "../application/scheduled-briefs.ts";
import { scheduledFacts } from "../application/scheduled-brief-facts.ts";
import { OUTSIDE_PASS_MS, outsideBody, type OutsideInbox } from "../application/outside-inbox.ts";
import { OutsideStore } from "./outside-store.ts";
import { pageInput } from "./page-input.ts";
import { PageStore } from "./page-store.ts";
import { OverviewStore } from "./overview-store.ts";
import { overviewInput } from "../application/overview-input.ts";
import type { DeliverText } from "../application/board-inbox.ts";
import { fleetDeliveries } from "./fleet-deliveries.ts";
import { DecisionLater } from "../application/decision-later.ts";
import { askForDecision, decisionIdOf, openAskCount, watchDecisions } from "../application/cockpit-views/decisions.ts";
import { membersView } from "../application/cockpit-views/members.ts";
import { pullsView, type ChangesSource, type PullsReadView } from "../application/cockpit-views/pulls.ts";
import { draftsView } from "../application/cockpit-views/lists.ts";
import { laneLead } from "../application/cockpit-views/lane.ts";
import { watchLaneTasks } from "../application/lane-board-watch.ts";
import { raiseRecordKeyMissing } from "../application/record-keyring-alert.ts";
import { SealError } from "./record-seal.ts";
import { workViews } from "../application/cockpit-views/work.ts";
import { WorkModel, isModule, placementEvents } from "../application/work-model.ts";
import { TopicWatch } from "../application/topic-watch.ts";
import { CockpitCommands } from "../application/cockpit-commands.ts";
import { CockpitPrefs } from "../application/cockpit-prefs.ts";
import { CockpitRights } from "../application/cockpit-rights.ts";
import { TopicAccess } from "../application/topic-access.ts";
import { CockpitComments } from "../application/cockpit-comments.ts";
import { cockpitKey, SessionCommands } from "../application/session-commands.ts";
import { SessionLanes } from "../application/session-lanes.ts";
import { FleetClient } from "@morndo/fleet-client";
import { apiKeyFleet } from "./api-key-fleet.ts";
import { principalSigner } from "./principal-signer.ts";
import { commentItemSource, overviewForTopics, OVERVIEW_MAX_BYTES, validate, type AccountItem, type AppLinkCollect, type AppLinkRequest, type CommentPage, type CommentPageView, type ErrorCode, type Event } from "@morndo/cockpit-api";
import { handleCockpit, readCockpitJson, sendOverview, writeCockpitError, writeCockpitJson } from "./cockpit-routes.ts";
import { readSignIn } from "../application/cockpit-signin.ts";
import { relayCockpitSessions } from "./session-relay.ts";
import type { PresenceService } from "../application/presence-service.ts";
import type { Config } from "../config.ts";
import { IDENTITY_PROOF_PREFIX, identityProver, type HubIdentity } from "./identity.ts";
import type { Store } from "./store.ts";
import type { AccessService, Authenticated, PersonSession } from "../application/access-service.ts";
import type { ObservationService, OlderResult } from "../application/observation-service.ts";
import type { SendResult, SteeringService } from "../application/steering-service.ts";
import type { EscalationService } from "../application/escalation-service.ts";
import type { RemoteService, Viewer } from "../application/remote-service.ts";
import type { ReadingService } from "../application/reading-service.ts";
import type { NotificationService } from "../application/notification-service.ts";
import { queuedCommand, type ManagerQueue } from "../application/manager-queue.ts";
import type { EnginesService } from "../application/engines-service.ts";
import type { ConnectionsPageService } from "../application/connections-page.ts";
import type { BoardService } from "../application/board-service.ts";
import type { ProofService } from "../application/proof-service.ts";
import type { AgentAccess } from "../application/agent-access.ts";
import type { JobsService } from "../application/jobs-service.ts";
import type { AlertsService } from "../application/alerts-service.ts";
import type { UsageService } from "../application/usage-service.ts";
import type { TranscriptionService } from "../application/transcription-service.ts";
import type { BriefService, Filing } from "../application/brief-service.ts";
import type { MemoryService } from "../application/memory-service.ts";
import type { SignInService } from "../application/signin-service.ts";
import type { UpdatesCommandOutcome, UpdatesService } from "../application/updates-service.ts";
import { BRIEF_TEMPLATE } from "./brief-template.ts";
import { bridgeDesktop } from "./rfb.ts";
import { servingHeaders, type Files } from "./files.ts";
import type { Inbox } from "./uploads.ts";
import { LANE_NAME, MAX_UPLOAD_BYTES, unreachable, workerId } from "@morndo/domain";
import {
  AGENT_PAGES_PATH, PAGE_SLUG, AnswerBody, AppPairVerifyBody, AppStepUpBody, AppStepUpVerifyBody, AppTokenBody, BoardActionBody, BoardCreateBody, CancelBody, ClientFeedFrames, ClientTerminalFrames, EnginesSaveBody, IdentityProveBody,
  LinkDecisionBody, LIMITS as PROTO_LIMITS, MemoryInvalidateBody, MemoryRememberBody, NarrowCommand, PairCheckBody, PairOptionsBody, PasskeyVerifyBody, PolicyBody, PriorityCommand, PushSubscriptionBody,
  RevokeCommand, RoleCommand, RequestSignInBody, SendBody, SignInCodeBody, StartSignInBody, TranscriptionCancelBody, TranscriptionCreateBody, UPLOAD_NAME_HEADER, UpdatesApplyBody, UpdatesResumeBody, UpdatesRollbackBody, UsageForgetBody, UsageLeaseBody, UsageLimitBody, UsagePoolBody, UsageReadingsBody, UsageReportBody, UsageSeatClearBody,
  decode, isSessionLaneId, isWorkerOrLegacyId, parseBody, parseSessionLaneId, type CommandKind, type FrameOf, type Output, type Schema,
} from "@morndo/protocol";
import { log } from "./log.ts";
import { configuredRelay, runRelay } from "./relay.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import { redactFeed, redactResponse } from "./view-redact.ts";
import { RateLimiter, takeAll, type BucketConfig, type Taken } from "./rate-limit.ts";

const COOKIE = "__Host-morndo";
const COCKPIT_OVERVIEW = "/api/cockpit/overview";
const AGENT_OVERVIEW = "/api/agent/overview";
const DEVICE_REVOKE = /^\/api\/devices\/([\w-]{1,64})\/revoke$/;

// A member answers a Mac's link request (S8b) with the same page as the owner; the handler refuses any other kind.
const LINK_ANSWER = /^\/api\/link\/[0-9a-f-]{36}\/(details|approve|deny)$/;

function memberWebRoute(method: string, path: string): boolean {
  if (method === "GET") return [
    "/api/me", "/api/devices", "/api/pair/app/options", "/api/pair/app/step-up/options",
  ].includes(path) || LINK_ANSWER.exec(path)?.[1] === "details";
  return method === "POST" && (DEVICE_REVOKE.test(path) || LINK_ANSWER.exec(path)?.[1] === "approve" || LINK_ANSWER.exec(path)?.[1] === "deny" || [
    "/api/logout", "/api/stepup/options", "/api/stepup/verify",
    "/api/pair/app/verify", "/api/pair/app/step-up/verify",
  ].includes(path));
}
const MAX_BODY = 64 * 1024;
// A Note's own limits are characters (MEMORY_LIMITS): 20,000 of them can be 120 KB as JSON that escapes every character
// (\uXXXX), so a Note's body gets room for that, and no more.
const MEMORY_MAX_BODY = 160 * 1024;
// A send's text is at most PROTO_LIMITS.maxMessageText characters, each one escaped \uXXXX in JSON (the same reasoning
// as MEMORY_MAX_BODY), plus the body's other fields.
const SEND_MAX_BODY = PROTO_LIMITS.maxMessageText * 6 + 16 * 1024;
// The terminal view's frames: asked every 80 ms; while they are unavailable, at most every 2 s (streamTerminal).
const FRAME_POLL_MS = 80;
const FRAME_BACKOFF_MAX_MS = 2000;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2", ".webp": "image/webp",
};

class HttpError extends Error {
  status: number;
  headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) { super(message); this.status = status; this.headers = headers; }
}

// Rate limits (ADR-0008, A6): token buckets, refused with 429 and Retry-After in whole seconds, rounded up.
export type Limits = Record<"passkeyPerCaller" | "passkeyGlobal" | "commands" | "uploads" | "feedFrames" | "linkRequests" | "linkPolls" | "engineReads" | "agentCalls" | "agentRefusals" | "transcriptions", BucketConfig>;
export const LIMITS: Limits = {
  passkeyPerCaller: { capacity: 10, refillPerSecond: 1 / 6 },      // pairing and login: 10 at once, then 10 a minute per caller
  passkeyGlobal: { capacity: 60, refillPerSecond: 1 },             // and a looser ceiling for everyone together
  commands: { capacity: 30, refillPerSecond: 0.5 },                // sends and answers: 30 at once, then 30 a minute per Endpoint
  uploads: { capacity: 60, refillPerSecond: 1 },                   // images: 60 a minute per Endpoint, as before
  feedFrames: { capacity: 100, refillPerSecond: 20 },              // the app sends a few a minute; a flood closes with 1008
  // Phase E: Link requests are unauthenticated: 5 at once per caller, then one a minute (and at most 3 open, AC11);
  // a waiting device asks every 2 s for up to 10 minutes.
  linkRequests: { capacity: 5, refillPerSecond: 1 / 60 },
  linkPolls: { capacity: 60, refillPerSecond: 1 },
  // ADR-0013: a look at the Engines page runs the engine CLI 3 + N times: 10 at once, then 10 a minute per Endpoint, in
  // its own bucket, so reloading it never spends the commands a device answers and sends with.
  engineReads: { capacity: 10, refillPerSecond: 1 / 6 },
  // ADR-0015: the agents' board calls, per token (a lane lists the board often, and one worker token may serve many
  // lanes), and refused ones per caller address, so a guessed token is slow to try.
  agentCalls: { capacity: 120, refillPerSecond: 2 },
  agentRefusals: { capacity: 20, refillPerSecond: 1 / 6 },
  // ADR-0021: an ask costs a probe and a queue slot behind runs that hold half the cores: 30 at once, then 30 a
  // minute per Endpoint, as commands are. Spent whatever the plugin answers, so a looping client spends its own
  // bucket and not the machine's queue alone (the queue cap is the second door).
  transcriptions: { capacity: 30, refillPerSecond: 0.5 },
};
const limited = (t: Taken) => {
  if (!t.ok) throw new HttpError(429, "rate_limited", { "Retry-After": String(t.retryAfterSeconds) });
};

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

// The file's own name, percent-encoded so a quote or a newline in it can't become another header. Empty when the
// client didn't send one (an image paste): the inbox then accepts an image by its bytes alone.
function uploadName(req: IncomingMessage): string {
  const raw = req.headers[UPLOAD_NAME_HEADER];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) return "";
  try { return decodeURIComponent(v).slice(0, 200); }
  catch { return ""; }
}

// A raw body up to `max` bytes (a file the principal pastes); more is refused while it streams.
async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "too_big");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

// A JSON body decoded with its protocol schema (ADR-0008, A2): 400 "bad_request" before any service sees it.
async function readBody<S extends Schema>(req: IncomingMessage, schema: S, max = MAX_BODY): Promise<Output<S>> {
  const v = parseBody(schema, await readJson(req, max));
  if (v === null) throw new HttpError(400, "bad_request");
  return v;
}

async function readJson(req: IncomingMessage, max = MAX_BODY, strictUtf8 = false): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const body = Buffer.concat(chunks);
    const text = strictUtf8 ? new TextDecoder("utf-8", { fatal: true }).decode(body) : body.toString("utf8");
    const v = JSON.parse(text || "{}");
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

// SvelteKit's static build bootstraps with an inline script; allow exactly that script by hash, nothing else inline.
function cspFor(html: string): string {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash("sha256").update(m[1] ?? "").digest("base64")}'`);
  return [
    "default-src 'self'", `script-src 'self' ${hashes.join(" ")}`.trim(), "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "connect-src 'self'", "font-src 'self'", "manifest-src 'self'", "worker-src 'self'",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'",
  ].join("; ");
}

// One URL path segment, percent-decoded once (the URL's pathname keeps the escapes it came with), or null: a malformed
// escape (decodeURIComponent throws a URIError) or a segment that decodes to "/" or "\0", which would be another path
// once joined. A path is split into its segments first and never decoded whole: decoding it whole turned a stray "%"
// into a URIError, a 500 (GET /%, and every signed-in request that got as far as the send route, /api/workers/%/send
// among them), and an escaped "/" into a separator.
function decodeSegment(segment: string): string | null {
  let s: string;
  try { s = decodeURIComponent(segment); } catch { return null; }
  return s.includes("/") || s.includes("\0") ? null : s;
}

// A worker id from one URL path segment (the app sends encodeURIComponent(id), so "%1" travels as "%251"): the fleet's
// `<node>.<server>.<pane>` or a legacy `%N` (packages/protocol worker-id.ts), else null.
export function workerIdFromSegment(segment: string): string | null {
  const id = decodeSegment(segment);
  return id !== null && isWorkerOrLegacyId(id) ? id : null;
}

// The web uses the cockpit id for its lane URL and the worker id for the roster and board.
function webWorker<T extends { id: string }>(worker: T): T & { cockpitLaneId?: string } {
  return isSessionLaneId(worker.id) ? { ...worker, cockpitLaneId: cockpitLaneId(worker.id) } : worker;
}

function webFeedEvent(event: FeedEvent) {
  return event.body.type === "WorkerAppeared" ? { ...event, body: { ...event.body, worker: webWorker(event.body.worker) } } : event;
}

function transcriptionView(row: Transcription) {
  return {
    id: row.id, recording: row.recording, language: row.language, state: row.state,
    position: row.position, reason: row.reason, outcome: row.outcome, problem: row.problem, text: row.text,
  };
}

// 127.0.0.1, ::1, and IPv4-mapped ::ffff:127.0.0.1. A missing address is not this machine.
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const host = address.split("%")[0] ?? "";
  if (host === "127.0.0.1" || host === "::1") return true;
  return host === "::ffff:127.0.0.1";
}

// Full version, schema and in-flight only for a session, or for this machine before any proxy identity.
// A missing identity header is not enough: a tagged device or a public request gets ready only.
export function healthDetail(opts: { remoteAddress: string | undefined; proxyLogin: string | undefined; authenticated: boolean }): "full" | "ready" {
  if (opts.authenticated) return "full";
  const viaProxy = typeof opts.proxyLogin === "string" && opts.proxyLogin.length > 0;
  if (!viaProxy && isLoopbackAddress(opts.remoteAddress)) return "full";
  return "ready";
}

export function startHttp(p: {
  relay?: import("../application/relay.ts").Relay | null;
  relayAgents?: AgentAccess;
  config: Config; identity: HubIdentity; access: AccessService; observation: ObservationService; steering: SteeringService; escalations: EscalationService;
  remote: RemoteService; store: Store; files?: Files | null; inbox?: Inbox | null; limits?: Limits; now?: () => number; heartbeatMs?: number; cockpitPingMs?: number;
  reading?: ReadingService | null;
  updates?: { schema?: number; holdPath?: string; now?: () => number };
  presence?: PresenceService | null;                                        // ADR-0011: his last activity per device
  laterTimers?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
  /** In the process, wait for the first observation and escalation reads before calling a period quiet. */
  deferBriefSchedule?: boolean;
  push?: { publicKey: Buffer; notifications: NotificationService } | null;   // web push (phase F); null: off
  engines?: EnginesService | null;                                          // ADR-0013: the Engines page; null: not connected
  updatesService?: UpdatesService | null;                                   // updates §8.1 (PR 6c): every machine's Version; null: no fleet and no CLI
  connections?: ConnectionsPageService | null;                              // ADR-0018: LLM connections; null: no home set
  outsideInbox?: OutsideInbox;
  outside?: boolean;                                              // the hub has a fleet to take outside messages
  board?: { service: BoardService; agents: AgentAccess; proof?: ProofService } | null;   // ADR-0015: the board (proof: ADR-0035, B13; absent: briefs are not seeded); null: off
  usage?: UsageService | null;                                              // ADR-0016: the accounts' usage; null: off
  queue?: ManagerQueue | null;                                              // the manager's delivery queue (fleet-clients §9.1); null without a fleet
  changes?: ChangesSource;
  jobs?: JobsService | null;                                                // the fleet's job mirror; null: off
  alerts?: AlertsService | null;                                            // the fleet's alerts in the app; null: no fleet
  transcription?: TranscriptionService | null;                              // ADR-0021; null: the plugin is not wired
  briefs?: BriefService | null;                                             // ADR-0023: decision briefs; null: off
  memory?: { service: MemoryService; agents: AgentAccess } | null;          // ADR-0031: Memory's agent door, board or not; null: off
  signin?: SignInService | null;                                            // ADR-0039: sign-in from the app; null: no fleet
}) {
  const { config, identity, access, observation, steering, escalations, remote } = p;
  const files = p.files ?? null;
  const inbox = p.inbox ?? null;
  const limits = p.limits ?? LIMITS;
  const clock = p.now ?? Date.now;
  // Session lanes over the fleet (ADR-0046): the roster's session lanes, their follows, the relay and the three lane
  // commands. Their start waits a moment for the fleet's first inventory, and then retries on its own: a fleet that
  // is late (a boot, a restart) is served once it answers.
  const sessionLanes = config.fleetSocket ? new SessionLanes({
    client: new FleetClient(config.fleetSocket, { log }), now: clock, managerWindow: config.managerWindow,
    onLine: (lane, line) => {
      if (line.role === "agent") ingestCommentText(lane.laneId, lane.title, line.text, line.at, line.id);
      if (lane.title === config.managerWindow) managerChat.observeSession(line);
    },
  }) : null;
  let laneAccounts: () => readonly AccountItem[] = () => [];
  const sessionCommands = sessionLanes ? new SessionCommands(sessionLanes, clock, () => laneAccounts()) : null;
  const timeZone = () => hubTimeZone(p.store).zone;
  const work = new WorkModel(p.store, clock, timeZone);
  const sessionsReady = sessionLanes ? sessionLanes.start() : Promise.resolve();
  if (sessionLanes) {
    observation.attachSessionLanes({
      rows: async () => {
        const rows = await sessionLanes.rows();
        try {
          work.lanes.observeSessionStates(rows, clock(), node => sessionLanes.isHost(node));
        } catch (error) {
          log.error("could not keep session lane states", error);
        }
        return rows;
      },
    });
    escalations.bindSessions(sessionLanes);
  }
  // A lane lane.file opened a moment ago, before the next poll puts it on the roster (round 07).
  const filedLane = (id: string) => {
    const row = sessionLanes?.filedRow(id);
    if (!row) return null;
    return {
      entry: {
        id: workerId(row.id), name: row.name, location: row.location, node: row.node, offline: row.offline,
        state: "quiet" as const, changedAt: clock(), title: null, lastMessageAt: null, needsYou: row.session.pending > 0 || row.session.state === "waiting", waitingOn: null,
      },
      session: row.session,
    };
  };
  const cockpitLane = (id: string) => {
    if (work.lanes.closed(id)) return null;
    const entry = observation.snapshot().workers.find(entry => cockpitLaneId(entry.id) === id);
    return entry ? { entry, session: observation.sessionOf(entry.id) } : filedLane(id);
  };
  const buckets = {
    passkeyPerCaller: new RateLimiter(limits.passkeyPerCaller, clock), passkeyGlobal: new RateLimiter(limits.passkeyGlobal, clock),
    commands: new RateLimiter(limits.commands, clock), uploads: new RateLimiter(limits.uploads, clock), feedFrames: new RateLimiter(limits.feedFrames, clock),
    linkRequests: new RateLimiter(limits.linkRequests, clock), linkPolls: new RateLimiter(limits.linkPolls, clock),
    engineReads: new RateLimiter(limits.engineReads, clock),
    agentCalls: new RateLimiter(limits.agentCalls, clock), agentRefusals: new RateLimiter(limits.agentRefusals, clock),
    transcriptions: new RateLimiter(limits.transcriptions, clock),
  };
  const appLinkCancels = new RateLimiter(limits.linkPolls, clock);
  // The proxy check and its consumers use the same verified login. Direct callers are identified by their address.
  const proxyLogin = (req: IncomingMessage): string | null => {
    if (!config.requireProxyIdentity) return null;
    const login = req.headers["tailscale-user-login"];
    if (typeof login !== "string" || !login || (config.principalLogin && login !== config.principalLogin)) return null;
    return login;
  };
  const callerOf = (req: IncomingMessage) => {
    const login = proxyLogin(req);
    return login ? `login:${login}` : `addr:${req.socket.remoteAddress ?? "?"}`;
  };
  const microphone = () => p.transcription?.allowsMicrophone() ? "microphone=(self)" : "microphone=()";
  const flight = new Flight();
  const watch = new HoldWatch({
    path: p.updates?.holdPath ?? join(config.dataDir, "hold.json"),
    service: "hub",
    ...(p.updates?.now ? { now: p.updates.now } : {}),
    onStale: message => log.warn(message),
  });
  watch.start();
  let draining = false;
  const heldNow = () => watch.held || draining;
  const configured = !!config.relayUrl || !!p.relay;
  const relay = p.relay ?? (config.relayUrl
    ? configuredRelay(p.store, config.dataDir, config.relayUrl, message => log.warn(message))
    : null);
  relay?.attach(heldNow, () => flight.begin({ kind: "relay", id: "poll" }));
  const stopRelay = relay && !p.relay ? runRelay(relay) : null;
  const schemaVersion = p.updates?.schema ?? SCHEMA_VERSION;
  // A write, other than a revocation, a narrowing or a sign-in, is refused while hold.json names the hub (RL9).
  const refusesWhenHeld = (method: string, path: string) => {
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
    if (path === "/api/relay/stop" || path === "/api/agent/relay/stop") return false;
    if (path.startsWith(AGENT_PAGES_PATH + "/")) return true;
    if (path.endsWith("/revoke") || path.endsWith("/narrow")) return false;
    if (path.startsWith("/api/cockpit/auth/link/") && path.endsWith("/cancel")) return false;
    // Every cockpit write is held: a command acts on nodes now, and an upload and a sign-in (the sheet's registration,
    // the token exchange, the link routes) create a file or a device. They answer 503 `unavailable` as an ApiError (the
    // catch below), and are counted in flight while they run. A step-up and a sign-out are not held: a sign-out is a
    // revocation, and the Mac's step-up is the same ceremony as the web's, which a hold already lets through.
    if (path === COCKPIT_OVERVIEW && method === "PUT") return true;
    if (path === "/api/cockpit/actions" || path === "/api/cockpit/uploads" || path === "/api/cockpit/auth/sheet"
      || path === "/api/cockpit/auth/token" || path.startsWith("/api/cockpit/auth/link")) return true;
    if (path.startsWith("/api/pair/app/step-up/")) return false;
    if (path === "/api/cockpit" || path.startsWith("/api/cockpit/")) return false;
    if (path === "/api/login/options" || path === "/api/login/verify" || path === "/api/logout") return false;
    if (path.startsWith("/api/stepup/") || path.startsWith("/api/identity")) return false;
    return true;
  };

  // HSTS (RFC 6797) only for an https origin: a browser ignores it over http (§7.2), and a localhost dev hub must not
  // pin a name. max-age only: includeSubDomains would speak for every other name under the host's domain.
  const hsts: Record<string, string> = config.origin.startsWith("https:") ? { "Strict-Transport-Security": "max-age=31536000" } : {};
  const secureHeaders = () => ({
    ...hsts,
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": `camera=(), ${microphone()}, geolocation=(), payment=()`,
  });

  const proxyOk = (req: IncomingMessage) => !config.requireProxyIdentity || proxyLogin(req) !== null;
  const originOk = (req: IncomingMessage) => req.headers.origin === config.origin;
  // A check the app makes on its own (a poll, not the principal acting) says so, and doesn't keep the Session from
  // going idle (AC5; review M3).
  const auth = (req: IncomingMessage) => access.authenticate(cookieValue(req, COOKIE), req.headers["x-morndo-background"] !== "1");
  // A bearer is the Mac app's device token. Present, it is the only credential: a bad one does not fall back to a
  // cookie. Absent, the device cookie is the caller. A background read does not keep either session awake.
  const presentedBearer = (req: IncomingMessage): string | undefined => {
    const header = req.headers.authorization;
    if (header === undefined) return undefined;
    const raw = Array.isArray(header) ? header[0] ?? "" : header;
    return /^Bearer\s+(\S+)\s*$/i.exec(raw)?.[1] ?? "";
  };
  const cockpitCaller = (req: IncomingMessage, use = req.headers["x-morndo-background"] !== "1", activateAppLink = true) => {
    const bearer = presentedBearer(req);
    if (bearer !== undefined) return access.authenticate(bearer, use, activateAppLink);
    return access.authenticate(cookieValue(req, COOKIE), use);
  };
  // A session gets the full check. So does a request that never passed a proxy and whose socket is loopback.
  // A missing identity header is not loopback: a tagged device or a public request gets ready only (design section 6.4).
  function health(req: IncomingMessage, res: ServerResponse) {
    const caller = auth(req);
    if (caller && caller.person !== OWNER_ID) return json(res, 403, { error: "forbidden" });
    const login = req.headers["tailscale-user-login"];
    const detail = healthDetail({
      remoteAddress: req.socket.remoteAddress,
      proxyLogin: typeof login === "string" ? login : undefined,
      authenticated: caller !== null,
    });
    if (detail === "ready") return json(res, 200, { ready: true });
    return json(res, 200, { ...productStamp(), schema: schemaVersion, ready: true, held: watch.held, inFlight: flight.list() });
  }

  // Every JSON body, including GET /api/escalations and an answer, is redacted here (ADR-0018 §6.2). Each names the
  // database's store (RL10, §11.5), so a device can stamp each Command with the hub store it saw before its first
  // attempt and a restored hub — another store — answers it uncertain instead of typing it twice.
  const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}, path = "") => {
    res.writeHead(status, { ...secureHeaders(), "Content-Type": "application/json", "Cache-Control": "no-store", "Morndo-Store": p.store.storeId, ...extra });
    res.end(JSON.stringify(redactResponse(path, body)));
  };
  const setCookie = (secret: string) =>
    `${COOKIE}=${secret}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(LONGEST_SESSION_MS / 1000)}`;   // the hub enforces the policy's real limits
  const clearCookie = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  // A send's answer, to a worker or to the manager by its role: a repeat of one already typed or queued is 200 with where
  // it stands; a refusal is 403 (a fresh passkey first), 404 (no such window) or 409.
  const sent = (res: ServerResponse, r: SendResult) => {
    if (r.ok) return json(res, 200, r);
    if (r.problem === "duplicate") return json(res, 200, { error: "duplicate", ok: true, at: r.at, ...(r.delivery ? { delivery: r.delivery } : {}) });
    return json(res, r.problem === "step_up" ? 403 : r.problem === "no_pane" ? 404 : 409, { error: r.problem });
  };

  // The owner's list says whose each device is when it is not the owner's: a teammate's "iPhone" must not look like theirs.
  const deviceView = (a: Authenticated | null) => (e: ReturnType<AccessService["devices"]>[number]) => ({
    id: e.id, name: e.name, kind: e.kind === "app" ? "app" : "phone",
    ...(e.personId !== undefined && a?.person === OWNER_ID ? { person: { id: e.personId, name: p.store.person(e.personId)?.name ?? e.personId } } : {}),
    approvedBy: e.kind === "app" ? (p.store.endpointByCredential(e.credential.id)?.name ?? null) : null,
    pairedAt: e.pairedAt, lastSeenAt: e.lastSeenAt, revokedAt: e.revokedAt, current: a?.endpoint.id === e.id,
  });

  // A cockpit answer the routes below write themselves, with the contract's headers.
  const cockpitAnswer = (res: ServerResponse, body: unknown) => {
    res.writeHead(200, {
      ...secureHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "cockpit-contract": COCKPIT_CONTRACT_VERSION,
    });
    res.end(JSON.stringify(body));
  };

  // The hub proves its identity key for the Mac's nonce before anything carries the Mac's token (S8 amendment, H50):
  // no cookie, bearer or Origin is asked for. It is a look, not a passkey ceremony, so it spends the caller's poll
  // bucket, as the pairing page's look at its link does, and never the passkey attempts. A read: served while held.
  const proveIdentity = identityProver(identity, config.origin);
  const cockpitIdentity = (req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    limited(buckets.linkPolls.take(callerOf(req)));
    const query = new URL(req.url ?? "/", "http://hub").searchParams;
    if (query.has("as")) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub does not act as someone else.");
      return;
    }
    const raw = query.get("nonce") ?? "";
    const nonce = /^[A-Za-z0-9_-]+$/.test(raw) ? Buffer.from(raw, "base64url") : Buffer.alloc(0);
    if (nonce.length < 16 || nonce.length > 64) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The nonce is 16 to 64 random bytes, base64url.");
      return;
    }
    cockpitAnswer(res, proveIdentity(nonce));
  };

  // The Mac registers its sheet before it opens it (S8 amendment, H53), with no token, on the connection that passed the
  // identity check. A browser sends an Origin on every POST, so any Origin is refused: a page's script cannot register a
  // challenge here. Each registration is a passkey attempt for the buckets, the device cap answers before any sheet
  // opens, and a hold holds it (refusesWhenHeld). The page's address carries only the flow.
  const registerAppSheet = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.origin !== undefined) {
      req.resume();
      writeCockpitError(res, secureHeaders(), 403, "forbidden", "Only the Mac app registers its sign-in, and it sends no Origin.");
      return;
    }
    if (new URL(req.url ?? "/", "http://hub").searchParams.has("as")) {
      req.resume();
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub does not act as someone else.");
      return;
    }
    limited(takeAll([[buckets.passkeyPerCaller, callerOf(req)], [buckets.passkeyGlobal, "all"]]));
    let body: unknown = null;
    try { body = await readJson(req); }
    catch (e) { if (!(e instanceof HttpError) || e.status === 413) throw e; }
    const registration = appSheetRequest(body);
    if (!registration) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The registration needs an S256 challenge, a state and the Mac's name.");
      return;
    }
    const registered = access.registerAppSheet(registration);
    if ("refused" in registered) {
      writeCockpitError(res, secureHeaders(), 409, "limitReached", "Six devices are paired already. Revoke one first under Devices.");
      return;
    }
    cockpitAnswer(res, {
      url: `${config.origin}/pair/app?${new URLSearchParams({ flow: registered.flow }).toString()}`,
      expiresAt: new Date(registered.expiresAt).toISOString(),
    });
  };

  // The Mac asks to be signed in by a link (S8b, H23): no token, no passkey of its own. The answer is what it shows, a
  // code and the address a signed-in device opens (the Mac appends `&k=`, its key for the identity proof, to the
  // fragment). It is limited as a web device's request is, shares its three open places, and a hold holds it.
  const startAppLink = async (req: IncomingMessage, res: ServerResponse) => {
    if (new URL(req.url ?? "/", "http://hub").searchParams.has("as")) {
      req.resume();
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub does not act as someone else.");
      return;
    }
    limited(takeAll([[buckets.linkRequests, callerOf(req)], [buckets.passkeyGlobal, "all"]]));
    let body: unknown = null;
    try { body = await readJson(req); }
    catch (e) { if (!(e instanceof HttpError) || e.status === 413) throw e; }
    const asked = validate<AppLinkRequest>("AppLinkRequest", body);
    const device = asked.ok ? asked.value.deviceName.trim().slice(0, 40) : "";
    if (!asked.ok || device.length === 0) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The link sign-in needs the Mac's name.");
      return;
    }
    const installId = (asked.value.installId ?? "").trim();
    const started = access.requestLink(proxyLogin(req)?.slice(0, 200) ?? null, { device, installId: installId.length > 0 ? installId : null });
    if ("refused" in started) {
      writeCockpitError(res, secureHeaders(), 409, "limitReached", "Three sign-ins are waiting already. Finish or wait for one, then try again.");
      return;
    }
    cockpitAnswer(res, {
      linkId: started.requestId, secret: started.secret, code: started.code,
      url: `${config.origin}/link#r=${started.requestId}`, expiresAt: new Date(started.expiresAt).toISOString(),
    });
  };
  // The Mac's secret authorizes both collecting its approval and ending its request.
  const answerAppLink = async (req: IncomingMessage, res: ServerResponse, id: string, cancel: boolean) => {
    limited((cancel ? appLinkCancels : buckets.linkPolls).take(callerOf(req)));
    if (new URL(req.url ?? "/", "http://hub").searchParams.has("as")) {
      req.resume();
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub does not act as someone else.");
      return;
    }
    let body: unknown = null;
    try { body = await readJson(req); }
    catch (e) { if (!(e instanceof HttpError) || e.status === 413) throw e; }
    const asked = validate<AppLinkCollect>("AppLinkCollect", body);
    if (!asked.ok) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "Send the secret from the start of the link sign-in.");
      return;
    }
    if (cancel) {
      const ended = access.cancelLink(id, asked.value.secret, true);
      if (!ended) writeCockpitError(res, secureHeaders(), 404, "notFound", "No link sign-in with that id and secret.");
      else if ("refused" in ended) writeCockpitError(res, secureHeaders(), 409, "conflict", "This link sign-in has ended.");
      else cockpitAnswer(res, { state: "cancelled", token: null });
      return;
    }
    const got = access.collectAppLink(id, asked.value.secret);
    if (!got) {
      writeCockpitError(res, secureHeaders(), 404, "notFound", "No link sign-in with that id and secret.");   // unknown and a wrong secret look the same
      return;
    }
    cockpitAnswer(res, got.state === "approved"
      ? { state: "approved", token: got.token, ...(got.identity ? { identity: got.identity } : {}) }
      : { state: got.state, token: null });
  };

  // The one-time code is exchanged here and nowhere else. The token is written into this response and into no log.
  // A refusal spends the same bucket a guessed agent token spends. The bucket is looked at before the code is tried.
  const exchangeAppToken = async (req: IncomingMessage, res: ServerResponse) => {
    limited(buckets.agentRefusals.peek(callerOf(req)));
    const body = await readBody(req, AppTokenBody);
    const traded = access.exchangeAppCode({
      code: body.code, codeVerifier: body.codeVerifier, deviceName: body.deviceName,
      ...(body.installId !== undefined ? { installId: body.installId } : {}),
    });
    if (traded.ok) {
      const body = JSON.stringify({ token: traded.token, endpointId: traded.endpointId, policy: traded.policy });
      res.writeHead(200, {
        ...secureHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "cockpit-contract": COCKPIT_CONTRACT_VERSION,
      });
      res.end(body);
      return;
    }
    const taken = buckets.agentRefusals.take(callerOf(req));
    if (!taken.ok) throw new HttpError(429, "rate_limited", { "Retry-After": String(taken.retryAfterSeconds) });
    if (traded.reason === "too_many_endpoints") {
      // A member has one web page, and it lists their own devices (ADR-0049): that is where they revoke one.
      writeCockpitError(res, secureHeaders(), 409, "limitReached", traded.member
        ? "Six devices are paired already. Revoke one first on the Morndo web page you signed in on, under Devices."
        : "Six devices are paired already. Revoke one first under Devices.");
      return;
    }
    writeCockpitError(res, secureHeaders(), 400, "badRequest", "The sign-in code was refused.");
  };
  // The page opens the callback itself. A fetch cannot follow a redirect to a custom scheme, and the code must not
  // pass through the response redactor.
  const writeCallback = (res: ServerResponse, callback: string) => {
    res.writeHead(200, { ...secureHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ callback }));
  };
  // Bearer only, with the cockpit caller's refusals: a cookie, a foreign Origin, or ?as= does not start a step-up.
  const startAppStepUp = async (req: IncomingMessage, res: ServerResponse) => {
    const requestUrl = new URL(req.url ?? "/", "http://hub");
    const header = presentedBearer(req);
    const use = req.headers["x-morndo-background"] !== "1";
    const caller = header !== undefined
      ? access.authenticate(header, use, !requestUrl.searchParams.has("as"))
      : access.authenticate(cookieValue(req, COOKIE), use);
    if (!caller) {
      writeCockpitError(res, secureHeaders(), 401, "unauthorized", "Sign in again to open the cockpit.");
      return;
    }
    if (requestUrl.searchParams.has("as")) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub has one principal and does not act as someone else.");
      return;
    }
    if (header === undefined && req.headers.origin !== config.origin) {
      writeCockpitError(res, secureHeaders(), 403, "forbidden", "This request's Origin is not the hub.");
      return;
    }
    if (header === undefined || header === "") {
      writeCockpitError(res, secureHeaders(), 401, "unauthorized", "Sign in again to open the cockpit.");
      return;
    }
    const body = await readBody(req, AppStepUpBody);
    const started = await access.startAppStepUp(caller, body.state);
    if ("refused" in started) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The step-up could not start.");
      return;
    }
    const url = `${config.origin}/step-up/app?${new URLSearchParams({ flow: started.flowId, state: body.state }).toString()}`;
    res.writeHead(200, {
      ...secureHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "cockpit-contract": COCKPIT_CONTRACT_VERSION,
    });
    res.end(JSON.stringify({ url }));
  };

  // The Mac's own sign-out. The bearer only: a cookie never signs the app out (the web signs itself out on its own page).
  // It revokes the caller's app endpoint, journal first, which closes its sockets with 4401; an ended session answers ok
  // again. The answer never carries the token, and nothing here logs it.
  const signOutApp = (req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    const header = presentedBearer(req);
    if (header === undefined || header === "") {
      writeCockpitError(res, secureHeaders(), 401, "unauthorized", "Sign out from the Mac app, with its own sign-in.");
      return;
    }
    if (new URL(req.url ?? "/", "http://hub").searchParams.has("as")) {
      writeCockpitError(res, secureHeaders(), 400, "badRequest", "The hub has one principal and does not act as someone else.");
      return;
    }
    const ended = access.signOutApp(header);
    if (ended === "unknown") {
      writeCockpitError(res, secureHeaders(), 401, "unauthorized", "Sign in again to open the cockpit.");
      return;
    }
    if (ended === "not_app") {
      writeCockpitError(res, secureHeaders(), 403, "forbidden", "Only the Mac app signs out here.");
      return;
    }
    res.writeHead(200, {
      ...secureHeaders(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "cockpit-contract": COCKPIT_CONTRACT_VERSION,
    });
    res.end(JSON.stringify({ ok: true }));
  };

  // ADR-0015: the agents' side of the board. No cookie, no Origin, no proxy identity: a bearer token issued from the
  // console is the whole identity (agent-access.ts), and a worker token says which lane it acts as (X-Morndo-Lane).
  // A refusal spends the caller's refusal bucket; a call spends the token's.
  const boardProblemStatus = (problem: string) =>
    problem === "unknown" ? 404 : problem === "step_up" ? 403 : problem === "not_allowed" || problem === "not_yours" ? 403 : problem === "changed" || problem === "one_doing" || problem === "same" || problem === "not_live" || problem === "proof_not_green" || problem === "too_many" || problem === "no_commit" ? 409 : 400;
  const boardAnswer = (res: ServerResponse, r: ReturnType<BoardService["act"]>) =>
    r.ok ? json(res, 200, { task: r.task, event: r.event }) : json(res, boardProblemStatus(r.problem), { error: r.problem, ...(r.other ? { other: r.other } : {}), ...(r.from ? { from: r.from } : {}), ...(r.detail ? { detail: r.detail } : {}) });

  // An updates command's answer (updates §8.1): 403 a step-up too old, 409 the refusal with the fleet's own words
  // (its code when the fleet refused), 503 what couldn't be asked. The routes stay thin (round 2, R4): every look
  // and every gate is the service's, so a refused command never costs a round trip first. A rollback that needs
  // §11.4's word answers 409 with what it would drop (review round 1), so the screen can ask for the word.
  const updatesAnswer = (res: ServerResponse, r: UpdatesCommandOutcome) => {
    if (r.ok) return json(res, 200, { ok: true });
    const status = r.problem === "step_up" ? 403 : r.problem === "unavailable" ? 503 : 409;
    const error = r.problem === "refused" ? r.code : r.problem;
    if (r.problem === "step_up") return json(res, status, { error });
    return json(res, status, r.problem === "needs_word" ? { error, message: r.message, restores: r.restores } : { error, message: r.message });
  };

  // ADR-0023: file, restate, list and close a decision brief. Same door as the board (a bearer token, no cookie).
  const briefStatus = (problem: string) =>
    problem === "unknown" ? 404 : problem === "not_allowed" ? 403 : problem === "ref_taken" || problem === "too_many_open" || problem === "letter_immutable" ? 409 : 400;
  async function readBriefBody(req: IncomingMessage): Promise<Filing> {
    const type = req.headers["content-type"] ?? "";
    if (type.split(";")[0]?.trim().toLowerCase() === "application/vnd.morndo.brief+json") {
      const raw = await readRaw(req, 12 * 1024 * 1024);
      try {
        const envelope = JSON.parse(raw.toString("utf8"));
        if (!envelope || typeof envelope !== "object" || Object.keys(envelope).length !== 2) throw new Error();
        const { brief, pictures } = envelope;
        if (!brief || typeof brief !== "object" || Object.keys(brief).length !== 1) throw new Error();
        if (!pictures || typeof pictures !== "object" || Array.isArray(pictures)) throw new Error();
        if (typeof brief.markdown === "string") return { kind: "markdown", text: brief.markdown, pictures };
        if (Object.hasOwn(brief, "json")) return { kind: "json", value: brief.json, pictures };
      } catch { throw new HttpError(400, "send a brief and its pictures"); }
      throw new HttpError(400, "send a brief and its pictures");
    }
    if (type.startsWith("text/markdown")) return { kind: "markdown", text: (await readRaw(req, MAX_BODY)).toString("utf8") };
    if (type.startsWith("application/json")) return { kind: "json", value: await readJson(req) };
    throw new HttpError(415, "send markdown or JSON");
  }
  function briefAnswer(res: ServerResponse, r: { ok: false; problem: string } | { ok: "filed"; id: string; version: number; warnings: unknown[] } | { ok: "dry"; warnings: unknown[] } | { ok: "refused"; problems: unknown[] } | { ok: true }) {
    if (r.ok === "filed") return json(res, 201, { id: r.id, version: r.version, warnings: r.warnings });
    if (r.ok === "dry") return json(res, 200, { dry: true, warnings: r.warnings });
    if (r.ok === "refused") return json(res, 422, { error: "brief_refused", problems: r.problems, warnings: [] });
    if (r.ok === true) return json(res, 200, r);
    return json(res, briefStatus(r.problem), { error: r.problem });
  }
  async function agentDecisions(req: IncomingMessage, res: ServerResponse, path: string, method: string, actor: Parameters<BriefService["file"]>[1]) {
    const briefs = p.briefs;
    if (!briefs) return json(res, 404, { error: "briefs_off" });
    const q = new URL(req.url ?? "/", "http://hub").searchParams;
    if (path === "/api/agent/decisions/template" && method === "GET") {
      res.writeHead(200, { ...secureHeaders(), "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" });
      res.end(BRIEF_TEMPLATE);
      return;
    }
    if (path === "/api/agent/decisions" && method === "GET") {
      if (q.get("capabilities") === "1") return json(res, 200, { postBridgeDecisionVersion: 5 });
      const letterTopic = q.get("letter_topic");
      if (letterTopic !== null) return json(res, 200, { filing: briefs.firstLetterFiling(actor, letterTopic) });
      const listed = briefs.list(actor, { open: q.get("open") === "1", drafts: q.get("drafts") === "1" });
      return listed.ok ? json(res, 200, { requests: listed.requests }) : json(res, briefStatus(listed.problem), { error: listed.problem });
    }
    if (path === "/api/agent/decisions" && method === "POST") return briefAnswer(res, briefs.file(await readBriefBody(req), actor, q.get("dry") === "1", q.get("again")));
    const download = /^\/api\/agent\/decisions\/([A-Za-z0-9_-]{1,32})\/pictures\/([1-4])$/.exec(path);
    if (download && method === "GET") {
      const picture = briefs.picture(actor, download[1]!, Number(download[2]));
      if (!picture) return json(res, 404, { error: "unknown" });
      res.writeHead(200, { ...secureHeaders(), "X-Content-Type-Options": "nosniff", "Content-Type": picture.mime, "X-Picture-Id": picture.id,
        "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox" });
      res.end(picture.bytes);
      return;
    }
    const one = /^\/api\/agent\/decisions\/([A-Za-z0-9_-]{1,32})(?:\/(withdraw|settle|forward|decline|letter-delivery))?$/.exec(path);
    if (!one) throw new HttpError(404, "no such route");
    const id = one[1] ?? "";
    const action = one[2];
    if (!action && method === "GET") {
      const shown = briefs.show(actor, id);
      return shown.ok ? json(res, 200, { request: shown.request }) : json(res, briefStatus(shown.problem), { error: shown.problem });
    }
    if (!action && method === "PUT") return briefAnswer(res, briefs.restate(id, await readBriefBody(req), actor, q.get("dry") === "1"));
    if (method !== "POST" || !action) throw new HttpError(404, "no such route");
    if (action === "forward") return briefAnswer(res, briefs.forward(actor, id, q.get("again")));
    const body = await readJson(req);
    if (action === "letter-delivery") return briefAnswer(res, briefs.reportLetter(actor, id, body));
    if (action === "decline") return briefAnswer(res, briefs.decline(actor, id, typeof body.why === "string" ? body.why : ""));
    if (action === "withdraw") return briefAnswer(res, briefs.withdraw(actor, id, typeof body.why === "string" ? body.why : ""));
    return briefAnswer(res, briefs.settle(actor, id, typeof body.note === "string" ? body.note : null));
  }

  // Who an agent call is from (agent-access.ts), or null once the refusal is answered. Each call spends the token's
  // bucket; a refusal the caller's.
  function agentBearer(req: IncomingMessage): string | null {
    const auth = req.headers.authorization;
    return typeof auth === "string" && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : null;
  }

  function agentCaller(req: IncomingMessage, res: ServerResponse, agents: AgentAccess, managerOnly = false, tokenName = false,
    refuse: (status: number, error: string) => void = (status, error) => json(res, status, { error })) {
    const laneHeader = req.headers["x-morndo-lane"];
    // A caller that has spent its refusals is turned away before any token is looked up (guessing costs nothing).
    limited(buckets.agentRefusals.peek(callerOf(req)));
    const who = agents.authenticate(agentBearer(req), typeof laneHeader === "string" ? laneHeader : null, tokenName);
    if (!who.ok) {
      // A token that isn't one spends the caller's refusals; a real token without its lane is that token's own
      // misconfiguration, charged to the token, so the answer stays "which lane?" rather than "too many calls".
      if (who.token) limited(buckets.agentCalls.take(who.token.id));
      else limited(buckets.agentRefusals.take(callerOf(req)));
      const badLane = who.refused === "lane_needed" || who.refused === "bad_name";
      if (managerOnly && badLane) refuse(403, "manager only");
      else refuse(badLane ? 400 : 401, who.refused);
      return null;
    }
    limited(buckets.agentCalls.take(who.token.id));
    if (managerOnly && who.token.role !== "manager") {
      refuse(403, "manager only");
      return null;
    }
    return who;
  }

  // ADR-0031: Memory's side of the agent door (docs/design/memory/README.md, "Agent door"), on the board's tokens and
  // buckets, whether the board is on or off. Provenance is the token and the lane it names (M3), never the body.
  const memoryStatus = (problem: string) =>
    problem === "not_found" ? 404 : problem === "not_principal" || problem === "not_yours" ? 403
      : problem === "invalidated" || problem.startsWith("already_") || problem === "mismatch" ? 409 : 400;
  const memoryAnswer = (res: ServerResponse, r: ReturnType<MemoryService["note"]>, status = 200) =>
    r.ok ? json(res, status, { note: r.note }) : json(res, memoryStatus(r.problem), { error: r.problem });
  async function agentMemory(req: IncomingMessage, res: ServerResponse, path: string, method: string, service: MemoryService, actor: BoardActor) {
    if (path === "/api/agent/memory/search" && method === "GET") {
      const q = new URL(req.url ?? "/", "http://hub").searchParams;
      const found = service.search({ q: q.get("q"), scope: q.get("scope"), kind: q.get("kind"), limit: q.get("limit") });
      return found.ok ? json(res, 200, { notes: found.notes }) : json(res, 400, { error: found.problem });
    }
    if (path === "/api/agent/memory/notes" && method === "POST") return memoryAnswer(res, service.remember(actor, await readBody(req, MemoryRememberBody, MEMORY_MAX_BODY)), 201);
    const one = /^\/api\/agent\/memory\/notes\/(N-\d{1,9})(\/invalidate)?$/.exec(path);
    if (one && !one[2] && method === "GET") return memoryAnswer(res, service.note(actor, one[1] ?? ""));
    if (one && one[2] && method === "POST") return memoryAnswer(res, service.invalidate(actor, one[1] ?? "", (await readBody(req, MemoryInvalidateBody)).reason));
    throw new HttpError(404, "no such route");
  }

  const outside = new OutsideStore(p.store);
  const pages = new PageStore(p.store);
  const agentAccess = p.board?.agents ?? p.memory?.agents ?? p.relayAgents;

  function overviewTopicReader(person: string): ((id: string) => boolean) | null {
    const topics = rights.readable(person);
    return topics === null ? null : id => topics.has(id) && work.topic(id) !== null;
  }

  function publishOverviewChange(topicIds: readonly string[]) {
    const recheck = (person: string) => {
      const canRead = overviewTopicReader(person);
      return canRead === null || topicIds.some(canRead);
    };
    const audience = [OWNER_ID, ...p.store.people().filter(person => person.state !== "removed" && recheck(person.id)).map(person => person.id)];
    cockpitFeed.publish([{ type: "overview.changed" }], { actor: OWNER_ID, audience, recheck });
  }

  async function managerOverview(req: IncomingMessage, res: ServerResponse, method: string) {
    const headers = secureHeaders();
    const refuse = (status: number) => writeCockpitError(res, headers, status, cockpitErrorCode(status),
      status === 401 ? "Supply the Manager's agent token." : "Use the Manager's own agent token.");
    if (!agentAccess) return refuse(401);
    const who = agentCaller(req, res, agentAccess, true, false, refuse);
    if (!who) return;
    if (who.token.scopes.length) return refuse(403);
    if (method !== "PUT") return sendOverview(req, res, headers, overview.read());

    const params = new URL(req.url ?? "/", "http://hub").searchParams;
    const dry = params.get("dry") === "1";
    if (params.size && (!dry || params.size !== 1)) {
      return writeCockpitError(res, headers, 400, "badRequest", "Use dry=1 to validate without saving.");
    }
    if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return writeCockpitError(res, headers, 415, "unsupportedMediaType", "Send the overview as JSON.");
    }
    // Allow room for the expectedVersion envelope, while enforcing the sheet's own UTF-8 limit below.
    const read = await readCockpitJson(req, OVERVIEW_MAX_BYTES + 1024, "overview request", true);
    if (!read.ok) {
      return writeCockpitError(res, headers, read.status, read.code, read.detail, read.status === 413 ? { Connection: "close" } : {});
    }
    const token = p.store.agentToken(who.token.id);
    if (!token || token.revokedAt !== null) return refuse(401);
    const input = overviewInput(read.value);
    if (input.status === 413) return writeCockpitError(res, headers, 413, "payloadTooLarge", "The sheet exceeds 256 KiB.");
    if (input.status === 422) {
      return writeCockpitJson(res, headers, 422, {
        ...cockpitProblem(422, "badRequest", "An overview field is invalid."), errors: [input.error],
      });
    }
    if (dry) return writeCockpitJson(res, headers, 200, { version: overview.version() + 1 });
    const saved = overview.put(input.expectedVersion, input.json);
    if (!saved) {
      return writeCockpitJson(res, headers, 409, {
        ...cockpitProblem(409, "conflict", "The overview changed. Read the current sheet before pushing again."),
        errors: [{ path: "/expectedVersion", message: "The version is stale." }],
      });
    }
    // The frame carries no sheet details. Each signed-in reader fetches their own view.
    const projects = [...(saved.previous?.projects ?? []), ...input.sheet.projects];
    publishOverviewChange(projects.flatMap(project => project.topicId === null ? [] : [project.topicId]));
    return writeCockpitJson(res, headers, 200, { version: saved.version });
  }
  const agentIdentity = (res: ServerResponse, who: NonNullable<ReturnType<typeof agentCaller>>) =>
    json(res, 200, { actor: who.actor, token: { id: who.token.id, name: who.token.name, role: who.token.role, scopes: who.token.scopes } });

  async function agentOutside(req: IncomingMessage, res: ServerResponse, method: string) {
    if (!agentAccess) return json(res, 404, { error: "board_off" });
    const who = agentCaller(req, res, agentAccess, false, true);
    if (!who) return;
    if (method === "GET") {
      if (who.token.role !== "manager") return json(res, 403, { error: "not_allowed" });
      const id = new URL(req.url ?? "/", "http://hub").searchParams.get("id");
      if (id === null) return json(res, 200, { messages: outside.history(clock()) });
      const message = outside.message(id, clock());
      return message ? json(res, 200, { message }) : json(res, 404, { error: "outside_unknown" });
    }
    if (!p.outside) return json(res, 503, { error: "no_manager_queue" });
    const body = outsideBody(await readJson(req, 32 * 1024, true));
    if (!body) return json(res, 400, { error: "bad_request" });
    const admitted = outside.admit(who.token, body, clock());
    if (admitted.ok) return json(res, 200, admitted.receipt);
    if (admitted.error === "key_conflict") return json(res, 409, { error: admitted.error });
    return json(res, 429, { error: admitted.error }, { "Retry-After": "300" });
  }

  async function agentPages(req: IncomingMessage, res: ServerResponse, path: string, method: string) {
    if (!agentAccess) return json(res, 404, { error: "board_off" });
    const who = agentCaller(req, res, agentAccess);
    if (!who) return;
    if (who.actor.kind === "principal" || who.token.scopes.includes("outside")) return json(res, 403, { error: "not_allowed" });
    const noStore = { "Cache-Control": "no-store" };
    if (path === AGENT_PAGES_PATH && method === "GET") return json(res, 200, pages.list(clock()), noStore);
    if (path === AGENT_PAGES_PATH && method === "POST") {
      const input = await pageInput(req);
      if ("error" in input) {
        return json(res, input.status, { error: input.error }, input.close ? { ...noStore, Connection: "close" } : noStore);
      }
      if (input.slug === "letters" && !who.token.scopes.includes("post-bridge")) return json(res, 403, { error: "not_allowed" }, noStore);
      const result = pages.put(who.actor, input, clock());
      if ("error" in result) return json(res, result.error === "not_yours" ? 403 : 409, { error: result.error }, noStore);
      pageChanged(input.slug);
      return json(res, result.created ? 201 : 200, result.page, noStore);
    }
    if (path !== AGENT_PAGES_PATH && method === "DELETE") {
      const slug = path.slice(AGENT_PAGES_PATH.length + 1);
      if (!PAGE_SLUG.test(slug)) return json(res, 400, { error: "bad_slug" }, noStore);
      const error = pages.remove(who.actor, slug, clock());
      if (error) return json(res, error === "not_yours" ? 403 : 404, { error }, noStore);
      pageChanged(slug);
      return json(res, 200, { removed: true }, noStore);
    }
    return json(res, 405, { error: "method_not_allowed" }, { ...noStore, Allow: path === AGENT_PAGES_PATH ? "GET, POST" : "DELETE" });
  }

  async function agentApi(req: IncomingMessage, res: ServerResponse, path: string) {
    const method = req.method ?? "GET";
    if (path === "/api/agent/outside" && (method === "GET" || method === "POST")) return agentOutside(req, res, method);
    if (path === AGENT_PAGES_PATH || path.startsWith(AGENT_PAGES_PATH + "/")) return agentPages(req, res, path, method);
    if (path.startsWith("/api/agent/memory/")) {
      if (!p.memory) return json(res, 404, { error: "memory_off" });
      const who = agentCaller(req, res, p.memory.agents);
      return who ? agentMemory(req, res, path, method, p.memory.service, who.actor) : undefined;
    }
    if (!p.board) return json(res, 404, { error: "board_off" });
    const topicPath = /^\/api\/agent\/topics(?:\/([a-z0-9][a-z0-9-]{0,199}))?$/.exec(path);
    const placementPath = /^\/api\/agent\/lanes\/([^/]+)\/topic$/.exec(path);
    const briefAction = /^\/api\/agent\/brief\/(start|stop|facts|file)$/.exec(path)?.[1];
    if (briefAction) {
      if (!agentCaller(req, res, p.board.agents, true)) return;
      if (briefAction === "facts" && method === "GET") return json(res, 200, scheduled.facts());
      if (method !== "POST" || briefAction === "facts") throw new HttpError(405, "Use GET for facts or POST to change the brief.");
      if (briefAction === "file") {
        if (!(req.headers["content-type"] ?? "").startsWith("text/markdown")) throw new HttpError(415, "Send Markdown.");
        const result = scheduled.file((await readRaw(req, 16_384)).toString("utf8"));
        return json(res, result.ok ? 200 : 422, result);
      }
      if (briefAction === "start") scheduled.start();
      else scheduled.stop();
      void tickBriefs();
      return json(res, 200, { ok: true, running: briefAction === "start" });
    }
    const who = agentCaller(req, res, p.board.agents, Boolean(topicPath || placementPath));
    if (!who) return;
    if (topicPath) {
      const id = topicPath[1];
      if (method === "GET" && id === undefined) {
        const module = new URL(req.url ?? "/", "http://hub").searchParams.get("module");
        if (module !== null && !isModule(module)) throw new HttpError(400, "Choose module dev or gtm.");
        return json(res, 200, { topics: work.list(module ?? undefined) });
      }
      if (method !== "POST") throw new HttpError(405, "Use POST to change a topic.");
      const body = await readJson(req);
      const result = id === undefined ? work.open(body, manager) : work.rename(id, body, manager);
      if (!result.ok) throw new HttpError(result.status, result.detail);
      publishWork([{ type: "topic.changed", topicId: result.id }]);
      return json(res, id === undefined ? 201 : 200, { id: result.id });
    }
    if (placementPath) {
      if (method !== "POST") throw new HttpError(405, "Use POST to place a lane.");
      let name: string;
      try { name = decodeURIComponent(placementPath[1]!); }
      catch { throw new HttpError(400, "Invalid lane name."); }
      const { topicId } = await readJson(req);
      if (typeof topicId !== "string" || !/^[a-z0-9][a-z0-9-]{0,199}$/.test(topicId)) throw new HttpError(400, "Choose a topic id.");
      if (name === config.managerWindow) throw new HttpError(400, "The Manager belongs to the workspace.");
      const { lane, ambiguous } = observation.laneNamed(name);
      if (!lane) throw new HttpError(404, "No lane with that name.");
      if (ambiguous) throw new HttpError(409, "More than one lane has that name.");
      const result = work.place(lane, topicId, manager, laneLead(observation.sessionOf(lane.id), ownerToOthers));
      if (!result.ok) throw new HttpError(result.status, result.detail);
      if (result.changed) cockpitFeed.publish(placementEvents(cockpitLaneId(lane.id), topicId, result), { actor: OWNER_ID, audience: event => rights.audience(event) });
      return json(res, 200, { id: topicId });
    }
    const { service } = p.board;
    if (path === "/api/agent/whoami" && method === "GET") return agentIdentity(res, who);
    if (path === "/api/agent/comments" && method === "POST") {
      const { text } = await readJson(req);
      if (heldNow()) throw new HttpError(503, "updating", { "Retry-After": "1" });
      if (typeof text !== "string" || !text.isWellFormed()) return json(res, 400, { error: "bad_request" });
      flushHeldCommentReplies();
      if (who.actor.kind === "manager") comments.ingest(null, text, clock());
      if (who.actor.kind === "worker" && who.token.name === who.actor.name && who.actor.name !== config.managerWindow) {
        const name = who.actor.name;
        const lane = observation.snapshot().workers.filter(lane => lane.name === name);
        if (lane.length === 1 && lane[0] && !observation.conflicted(lane[0].id)) comments.ingest(lane[0].id, text, clock());
      }
      return json(res, 200, { ok: true });
    }
    if (path.startsWith("/api/agent/decisions")) return agentDecisions(req, res, path, method, who.actor);
    if (path === "/api/agent/usage/mine" && method === "GET") {
      // This read uses the lane header for both roles. Board actions use the manager's fixed actor name.
      const lane = req.headers["x-morndo-lane"]?.toString().trim();
      if (!lane) return json(res, 400, { error: "lane_needed" });
      if (!LANE_NAME.test(lane)) return json(res, 400, { error: "bad_name" });
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      if (observation.laneNamed(lane).ambiguous) return json(res, 200, { known: false, reason: "ambiguous", windows: [] });
      const account = req.headers["x-morndo-account"];
      const session = req.headers["x-morndo-session"];
      return json(res, 200, p.usage.mine(lane, typeof account === "string" ? account : null, typeof session === "string" ? session : null, agentBearer(req)!));
    }
    // A job grant (ADR-0017 §6). The body names the lane, the class and a directory hash. It has no command.
    if (path === "/api/agent/jobs/grant" && method === "POST") {
      const body = await readJson(req);
      if ("command" in body || "argv" in body) throw new HttpError(400, "bad_request");
      const lane = typeof body.lane === "string" ? body.lane : "";
      if (who.actor.kind === "principal" || lane !== who.actor.name) return json(res, 403, { error: "not_yours" });
      return json(res, 200, { ok: true, lane: who.actor.name, hash: who.token.secretHash });
    }
    // ADR-0016: a session's status-line report, for the account X-Morndo-Account names (none: the default account).
    if (path === "/api/agent/usage" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      const accountHeader = req.headers["x-morndo-account"];
      const r = p.usage.report(await readBody(req, UsageReportBody), typeof accountHeader === "string" ? accountHeader : null, who.actor);
      return r.ok ? json(res, 200, { account: r.account }) : json(res, 400, { error: r.problem });
    }
    // A usage reading a source posts (U14): the windows it can see now, or the one reason it cannot. The status line
    // has its own route above; a reading that names it is refused.
    if (path === "/api/agent/usage/readings" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      // A plain worker token is counted once per reading it posts that is accepted (warn, the default) or refused for
      // want of the scope (enforce, which stores nothing). A body the hub cannot read is not counted.
      const unbound = who.token.role !== "manager" && !who.token.scopes.includes("usage-pool");
      if (unbound && (p.config.usageReadingsGate ?? "warn") === "enforce") {
        p.board.agents.noteUnbound(who.token.id);
        return json(res, 403, { error: "scope_required", message: "usage readings need a manager token or a worker token with the usage-pool scope (morndo agent-token new <name> --role worker --scope usage-pool)" });
      }
      const accountHeader = req.headers["x-morndo-account"];
      const r = p.usage.reading(await readBody(req, UsageReadingsBody), typeof accountHeader === "string" ? accountHeader : null, who.actor);
      if (unbound && r.ok) p.board.agents.noteUnbound(who.token.id);
      return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { error: r.problem });
    }
    if (path === "/api/agent/signins/request" && method === "POST") {
      if (!p.signin) return json(res, 404, { error: "signin_off" });
      const body = await readBody(req, RequestSignInBody);
      const by = who.actor.kind === "principal" ? "principal" : who.actor.name;
      const r = p.signin.request(body, by);
      if (!r.ok) return json(res, r.problem === "too_many_cards" ? 429 : 400, { error: r.problem });
      return json(res, 200, r);
    }
    // A node's ask for a lease before a rationed read (S5, plan 4.4, U16): granted with an opaque id and its expiry,
    // fresh with the capture time the caller may use instead of spawning, or denied with one reason and a wait. The
    // answer leaks nothing else — not which node holds a live lease, not why a reading is fresh. The route is a
    // manager's or the pool's (fix round 2026-10-24, finding 1, the limit route's rule): a worker token without the
    // usage-pool scope is refused, and the lease granted is bound to the asking token's id.
    if (path === "/api/agent/usage/lease" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      if (who.token.role !== "manager" && !who.token.scopes.includes("usage-pool")) return json(res, 403, { error: "not_allowed" });
      const body = await readBody(req, UsageLeaseBody);
      const g = p.usage.leases.grant(body.account, body.source, body.node ?? null, who.token.id);
      if (g.status === "granted") return json(res, 200, { status: "granted", lease_id: g.id, expires_at: Math.floor(g.expiresAt / 1000) });
      if (g.status === "fresh") return json(res, 200, { status: "fresh", captured_at: Math.floor(g.capturedAt / 1000) });
      return json(res, 200, { status: "denied", reason: g.reason, retry_after_s: Math.ceil(g.retryAfterMs / 1000) });
    }
    // A seat's limit hit as any source reports it (U9). The reply says only that it was taken: the agent door leaks
    // nothing of the seat or any state. The route is a manager's or the pool's (PR #127, finding 2): a manager-role
    // token, or one holding the usage-pool scope. A worker token without the scope stays refused — a lane's own
    // failures reach the hub through the fleet tap, which needs no token.
    if (path === "/api/agent/usage/limit" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      if (who.token.role !== "manager" && !who.token.scopes.includes("usage-pool")) return json(res, 403, { error: "not_allowed" });
      const body = await readBody(req, UsageLimitBody);
      const accountHeader = req.headers["x-morndo-account"];
      const account = body.account ?? (typeof accountHeader === "string" ? accountHeader : null);
      const r = p.usage.noteLimit({
        account,
        kind: body.kind,
        backAt: typeof body.back_at === "number" ? body.back_at * 1000 : null,
        by: body.by,
        at: typeof body.at === "number" ? body.at * 1000 : null,
        fix: body.fix, hint: body.hint,
      });
      return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { error: r.problem });
    }
    // The pool's own word on a seat (U15): a token with the usage-pool scope only — a role is not the scope, so the
    // manager's token is refused without it too. The reply says only that it was taken.
    if (path === "/api/agent/usage/pool" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      if (!who.token.scopes.includes("usage-pool")) return json(res, 403, { error: "scope_required" });
      const body = await readBody(req, UsagePoolBody);
      const r = p.usage.poolSeat({
        account: body.account, action: body.action,
        ...(body.state === undefined ? {} : { state: body.state }),
        why: body.why ?? null,
        backAt: typeof body.back_at === "number" ? body.back_at * 1000 : null,
        at: typeof body.at === "number" ? body.at * 1000 : null,
        by: body.by,
      });
      return r.ok ? json(res, 200, { ok: true }) : json(res, 400, { error: r.problem });
    }
    if (path === "/api/agent/board" && method === "GET") {
      // ADR-0035 step 4: the agents' board read carries each task in review's proof line beside the board itself; the
      // principal's own routes answer without it.
      const v = service.view();
      return json(res, 200, { ...v, ...(p.board.proof ? { proof: p.board.proof.lines(v.tasks) } : {}) });
    }
    if (path === "/api/agent/board/tasks" && method === "POST") return boardAnswer(res, service.create(await readBody(req, BoardCreateBody), who.actor));
    const task = /^\/api\/agent\/board\/tasks\/(T-\d{1,9})$/.exec(path);
    if (task && method === "GET") {
      const t = service.task(task[1] ?? "");
      return t ? json(res, 200, { ...t, ...(p.board.proof ? { proof: p.board.proof.view(task[1] ?? "") } : {}) }) : json(res, 404, { error: "unknown" });
    }
    if (task && method === "POST") {
      const body = await readBody(req, BoardActionBody);
      // B13 (ADR-0035): a brief is filed through the proof service, which seeds its references as rows to check; every
      // other action is the board's own. Without the service wired, a brief is the board's alone.
      if (body.action === "brief" && p.board.proof) return boardAnswer(res, await p.board.proof.file(task[1] ?? "", body.brief, who.actor));
      return boardAnswer(res, await service.actChecked(task[1] ?? "", body, who.actor));
    }
    throw new HttpError(404, "no such route");
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string) {
    const method = req.method ?? "GET";
    if (path === COCKPIT_OVERVIEW && method === "PUT") return managerOverview(req, res, method);
    if (path === AGENT_OVERVIEW && (method === "GET" || method === "HEAD")) return managerOverview(req, res, method);
    if (path.startsWith("/api/agent/relay/")) {

      if (!relay || method !== "POST") return json(res, 404, { error: "not_found" });
      if (path === "/api/agent/relay/stop" && p.relayAgents) {
        const who = agentCaller(req, res, p.relayAgents, true);
        if (!who) return;
        relay.stop("manager");
        void relay.tick();
        return json(res, 200, { ok: true });
      }
      limited(buckets.agentRefusals.peek(callerOf(req)));
      if (req.headers.cookie || !relay.accepts(agentBearer(req) ?? "")) {
        limited(buckets.agentRefusals.take(callerOf(req)));
        return json(res, 401, { error: "unknown_token" });
      }
      limited(buckets.agentCalls.take("relay-asker"));
      const body = await readJson(req, 8192);
      if (typeof body.talk !== "string") return json(res, 400, { error: "bad_request" });
      try {
        if (path === "/api/agent/relay/may" && typeof body.step === "string")
          return json(res, 200, { yes: relay.may(body.talk, body.step) });
        if (path === "/api/agent/relay/submit") return json(res, 200, relay.submit(body.talk, body.question));
        if (path === "/api/agent/relay/status") return json(res, 200, relay.status(body.talk));
      } catch { return json(res, 409, { error: "refused" }); }
      return json(res, 404, {error:"not_found"});
    }
    if (path.startsWith("/api/agent/")) return agentApi(req, res, path);
    // Reads stay ahead of the Origin rule: the Mac app sends no Origin. A cookie write is checked inside
    // handleCockpit. Errors here are ApiError, so they never fall through to the web's `{error}` body.
    if (path === "/api/cockpit" || path.startsWith("/api/cockpit/")) {
      if (path === "/api/cockpit/identity" && method === "GET") return cockpitIdentity(req, res);
      if (path === "/api/cockpit/auth/sheet" && method === "POST") return registerAppSheet(req, res);
      if (path === "/api/cockpit/auth/token" && method === "POST") return exchangeAppToken(req, res);
      if (path === "/api/cockpit/auth/link" && method === "POST") return startAppLink(req, res);
      const appLink = method === "POST" ? /^\/api\/cockpit\/auth\/link\/([^/]{1,100})\/(collect|cancel)$/.exec(path) : null;
      if (appLink) return answerAppLink(req, res, appLink[1] ?? "", appLink[2] === "cancel");
      if (path === "/api/cockpit/auth/step-up" && method === "POST") return startAppStepUp(req, res);
      if (path === "/api/cockpit/auth/sign-out" && method === "POST") return signOutApp(req, res);
      const chatFile = /^\/api\/cockpit\/files\/([0-9a-f]{32})$/.exec(path);
      if (chatFile && (method === "GET" || method === "HEAD")) {
        const caller = cockpitCaller(req);
        if (!caller || caller.person !== OWNER_ID) {
          const status = caller ? 404 : 401;
          return json(res, status, cockpitProblem(status, caller ? "notFound" : "unauthorized", "The file could not be opened."));
        }
        return serveFile(res, method, chatFile[1]!, true);
      }
      return handleCockpit(req, res, path, {
        caller: () => cockpitCaller(req),
        originOk: presentedBearer(req) !== undefined || originOk(req),
        officeName: config.officeName,
        timeZone,
        now: clock,
        actor: selfActor,
        invitations: person => topicAccess.pendingFor(person),
        members: () => membersView(principal.name, p.store.people(), p.store.pendingInvitations(clock()), rights.grants.held()),
        accounts: () => readAccountViews().accounts,
        usage: () => readAccountViews().usage,
        overview: person => {
          const view = overview.read();
          const canRead = overviewTopicReader(person);
          return canRead === null ? view : overviewForTopics(view, canRead);
        },
        pulls: readPulls,
        rights,
        access: topicId => topicAccess.view(topicId),
        person: who => cockpitPersonOf(who),
        prefs: cockpitPrefs,
        sidebar: officeViews.sidebar,
        topic: officeViews.topic,
        history: officeViews.history,
        manager: officeViews.manager,
        hasLaneThread: id => !!threadLane(id), readThread,
        lane: cockpitLaneView,
        signIn: id => readSignIn(p.signin, id),
        command: async (who, body, key) => {
          const answer = await cockpitCommands.run(who, body, key);
          if (answer.status === 200 && who.person === OWNER_ID && body && typeof body === "object"
            && "briefsPerDay" in body) void tickBriefs();
          return answer;
        },
        scheduled,
        pages,
        comments,
        asks: () => escalations.board().items,
        later: () => decisionLater.read(),
        briefFacts: officeViews.briefFacts,
        decision: cockpitDecisions.read,
        decisionPicture: (id, picture) => {
          const ref = cockpitDecisions.picture(id, picture);
          return ref && p.store.briefPicture(ref.id, ref.version, picture);
        },
        headers: secureHeaders(),
      });
    }
    if (method !== "GET" && method !== "HEAD" && !originOk(req)) throw new HttpError(403, "origin not allowed");

    if (path === "/api/identity" && method === "GET") {
      return json(res, 200, { fingerprint: identity.fingerprint, display: formatFingerprint(identity.fingerprint), publicKey: identity.publicKeyRaw.toString("base64url") }, {}, path);
    }
    if (path === "/api/identity/prove" && method === "POST") {
      const nonce = Buffer.from((await readBody(req, IdentityProveBody)).nonce, "base64url");
      if (nonce.length < 16 || nonce.length > 64) throw new HttpError(400, "nonce must be 16-64 bytes");
      const signature = identity.sign(Buffer.concat([Buffer.from(IDENTITY_PROOF_PREFIX), nonce]));
      return json(res, 200, { signature: signature.toString("base64url") }, {}, path);
    }
    const a = auth(req);
    if (a && a.person !== OWNER_ID && !memberWebRoute(method, path)) return json(res, 403, { error: "forbidden" });
    // The pairing page's look at its link isn't a passkey ceremony: it is limited like a poll (below), so loading the
    // page doesn't spend the passkey attempts (a wrong typed code still does, on /api/pair/options).
    if ((path.startsWith("/api/pair/") && path !== "/api/pair/check") || path.startsWith("/api/login/")) {
      // The caller's own bucket and the shared ceiling together: one caller spending its attempts never spends anyone
      // else's, and a refusal by the ceiling never spends the caller's own (review L6).
      limited(takeAll([[buckets.passkeyPerCaller, callerOf(req)], [buckets.passkeyGlobal, "all"]]));
    }
    if (path === "/api/pair/check" && method === "POST") {
      limited(buckets.linkPolls.take(callerOf(req)));
      const r = access.tokenInfo((await readBody(req, PairCheckBody)).token);
      if ("refused" in r) return json(res, 400, { error: r.refused }, {}, path);
      const { personName, ...token } = r;
      const invitation = personName === undefined ? undefined : { personName, workspaceName: config.officeName ?? "Morndo" };
      return json(res, 200, { ...token, invitation }, {}, path);
    }
    // Phase E (AC11): a device not yet paired asks to be added, then asks with its own secret whether it was.
    if (path === "/api/link" && method === "POST") {
      limited(takeAll([[buckets.linkRequests, callerOf(req)], [buckets.passkeyGlobal, "all"]]));
      const r = access.requestLink(proxyLogin(req)?.slice(0, 200) ?? null);
      return "refused" in r ? json(res, 409, { error: r.refused }) : json(res, 200, r);
    }
    const link = /^\/api\/link\/([0-9a-f-]{36})(?:\/(details|approve|deny|cancel))?$/.exec(path);
    if (link && (!link[2] || link[2] === "cancel") && (method === "GET" || link[2] === "cancel")) {
      limited(buckets.linkPolls.take(callerOf(req)));
      const secret = req.headers["x-morndo-link-secret"];
      if (typeof secret !== "string") return json(res, 404, { error: "unknown" });
      if (link[2] === "cancel") {
        if (method !== "POST") throw new HttpError(405, "method not allowed");
        const c = access.cancelLink(link[1] ?? "", secret);
        return !c ? json(res, 404, { error: "unknown" }) : "ok" in c ? json(res, 200, c) : json(res, 409, { error: c.refused });
      }
      const r = access.collectLink(link[1] ?? "", secret);
      return r ? json(res, 200, r) : json(res, 404, { error: "unknown" });     // unknown and a wrong secret look the same
    }
    if (path === "/api/pair/options" && method === "POST") {
      const body = await readBody(req, PairOptionsBody);
      const r = await access.pairOptions(body.token, (body.name ?? "").slice(0, 40), body.code ?? null);
      return "refused" in r ? json(res, 400, { error: r.refused }, {}, path) : json(res, 200, r, {}, path);
    }
    if (path === "/api/pair/verify" && method === "POST") {
      const body = await readBody(req, PasskeyVerifyBody);
      const r = await access.pairVerify(body.flowId, body.response as never);
      if ("refused" in r) return json(res, 400, { error: r.refused });
      return json(res, 200, { endpoint: { id: r.endpoint.id, name: r.endpoint.name }, fingerprint: identity.fingerprint }, { "Set-Cookie": setCookie(r.cookieSecret) }, path);
    }
    // The sheet's page sends its flow and nothing else (H53): a challenge, a state or a name in its address is refused,
    // so whoever served the page cannot bind the code. The answer names the Mac and the state the Mac registered, for the
    // page's heading and its Cancel; like the callback, it does not pass through the response redactor, which could
    // blank a random state.
    if (path === "/api/pair/app/options" && method === "GET") {
      const flow = appSheetFlow(new URL(req.url ?? "/", "http://hub").searchParams);
      if (!flow) throw new HttpError(400, "bad_request");
      const offered = await access.appPairOptions(flow);
      if ("refused" in offered) return json(res, 400, { error: offered.refused }, {}, path);
      res.writeHead(200, { ...secureHeaders(), "Content-Type": "application/json", "Cache-Control": "no-store", "Morndo-Store": p.store.storeId });
      res.end(JSON.stringify(offered));
      return;
    }
    if (path === "/api/pair/app/verify" && method === "POST") {
      const body = await readBody(req, AppPairVerifyBody);
      const issued = await access.issueAppCode({ flowId: body.flowId, response: body.response as unknown as AuthenticationResponseJSON });
      if ("refused" in issued) return json(res, 400, { error: issued.refused }, {}, path);
      writeCallback(res, issued.callback);
      return;
    }
    if (path === "/api/pair/app/step-up/options" && method === "GET") {
      const flow = new URL(req.url ?? "/", "http://hub").searchParams.get("flow") ?? "";
      const offered = access.appStepUpOptions(flow);
      return "refused" in offered ? json(res, 400, { error: offered.refused }, {}, path) : json(res, 200, offered, {}, path);
    }
    if (path === "/api/pair/app/step-up/verify" && method === "POST") {
      const body = await readBody(req, AppStepUpVerifyBody);
      const verified = await access.verifyAppStepUp(body.flow, body.response as unknown as AuthenticationResponseJSON);
      if ("refused" in verified) return json(res, 400, { error: verified.refused }, {}, path);
      writeCallback(res, verified.callback);
      return;
    }
    if (path === "/api/login/options" && method === "POST") return json(res, 200, await access.loginOptions(), {}, path);
    if (path === "/api/login/verify" && method === "POST") {
      const body = await readBody(req, PasskeyVerifyBody);
      const r = await access.loginVerify(body.flowId, body.response as never);
      if ("refused" in r) return json(res, 401, { error: r.refused }, {}, path);
      return json(res, 200, { endpoint: { id: r.endpoint.id, name: r.endpoint.name } }, { "Set-Cookie": setCookie(r.cookieSecret) }, path);
    }

    if (!a) return json(res, 401, { error: "signed_out" }, { "Set-Cookie": clearCookie });
    if (relay && (path === "/api/relay" || path.startsWith("/api/relay/"))) {
      if (a.person !== OWNER_ID || req.headers.authorization) return json(res, 403, {error:"forbidden"});
      if (method === "GET" && path === "/api/relay") return json(res, 200, relay.view(), {}, path);
      if (method !== "POST") return json(res, 404, {error:"not_found"});
      if (path !== "/api/relay/stop") limited(buckets.commands.take(a.endpoint.id));
      const body = await readJson(req, 2048);
      try {
        if (path === "/api/relay/stop") {
          relay.stop("owner");
          void relay.tick();
        } else if (path === "/api/relay/start") {
          if (!mayCommand(a.session, clock(), access.policy()) || clock() < a.session.verifiedAt ||
              clock() - a.session.verifiedAt >= CONTROL_FRESHNESS_MS)
            return json(res,403,{error:"step_up"});
          return json(res, 200, relay.start(body.stop));
        } else if (path === "/api/relay/tap") {
          if (body.action === "send") {
            if (!mayCommand(a.session, clock(), access.policy())) return json(res,403,{error:"step_up"});
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              const refreshed = await Promise.race([
                relay.refreshForTap().catch(() => false),
                new Promise<false>((resolve) => {
                  timeout = setTimeout(() => resolve(false), 2500);
                }),
              ]);
              if (!refreshed) return json(res, 503, { error: "relay_unreachable" });
            } finally {
              clearTimeout(timeout);
            }
            const current = auth(req);
            if (!current) return json(res, 401, { error: "signed_out" }, { "Set-Cookie": clearCookie });
            if (current.person !== OWNER_ID) return json(res, 403, { error: "forbidden" });
            if (!mayCommand(current.session, clock(), access.policy())) return json(res, 403, { error: "step_up" });
          }
          const error = relay.tap(body);
          if (error) return json(res, 409, { error });
          if (body.action === "drop") void relay.refreshForTap().catch(() => {});
        } else if (path === "/api/relay/rate" && typeof body.talk === "string") relay.rate(body.talk,body.useful);
        else return json(res,404,{error:"not_found"});
        return json(res,200,{ok:true});
      } catch {
        return json(res, 409, { error: path === "/api/relay/tap" ? "already_answered" : "state_changed" });
      }
    }
    if (path === "/api/me" && method === "GET") {
      const person = selfActor(a.person);
      if (!person) return json(res, 401, { error: "signed_out" }, { "Set-Cookie": clearCookie });
      const me = {
        person,
        endpoint: { id: a.endpoint.id, name: a.endpoint.name, pairedAt: a.endpoint.pairedAt },
        session: { startedAt: a.session.startedAt, verifiedAt: a.session.verifiedAt },
        policy: access.policy(),
      };
      if (a.person !== OWNER_ID) return json(res, 200, { ...me, office: config.officeName ?? "Morndo" });
      await p.transcription?.refresh();
      return json(res, 200, {
        ...me,
        office: config.officeName ?? hostname(),
        desktop: remote.desktop() !== null,
        // The links follow the probe, not merely whether MORNDO_ENGINES is set: a missing or too-old CLI hides them.
        engines: p.engines ? (await p.engines.ready().then(why => why === null, () => false)) : false,
        relay: configured,
        connections: p.connections != null,
        transcription: p.transcription ? p.transcription.me() : false,
        // The Updates screen (updates §8.2): this hub has it when it runs with a fleet. Said here so no page probes
        // /api/updates for a 404 (CI's web e2e: every page logged it as a console error, review of #114).
        updates: p.updatesService != null,
      });
    }
    if (path === "/api/logout" && method === "POST") {
      access.signOut(a.session);
      return json(res, 200, { ok: true }, { "Set-Cookie": clearCookie });
    }
    if (path === "/api/devices" && method === "GET") return json(res, 200, access.devices(a.person).map(deviceView(a)));
    // Phase F (N4): the hub's VAPID key for the browser to subscribe with, and this device's one subscription.
    if (path === "/api/push/key" && method === "GET") {
      if (!p.push) return json(res, 404, { error: "push_off" });
      return json(res, 200, { key: p.push.publicKey.toString("base64url"), subscribed: p.push.notifications.subscribed(a.endpoint.id) }, {}, path);
    }
    if (path === "/api/push/subscription" && (method === "POST" || method === "DELETE")) {
      if (!p.push) return json(res, 404, { error: "push_off" });
      if (method === "DELETE") { p.push.notifications.unsubscribe(a.endpoint.id); return json(res, 200, { ok: true }); }
      const body = await readBody(req, PushSubscriptionBody);
      const r = p.push.notifications.subscribe(a.endpoint.id, { endpoint: body.endpoint, p256dh: body.keys.p256dh, auth: body.keys.auth });
      return "ok" in r ? json(res, 200, r) : json(res, 400, { error: r.refused });
    }
    // Phase E (AC10): "Add a device" here: a pairing token this Endpoint issues, after a fresh passkey check.
    if (path === "/api/devices/add" && method === "POST") {
      const r = access.issueEndpointToken(a);
      if (!("refused" in r)) return json(res, 200, r);
      return json(res, r.refused === "step_up" ? 403 : r.refused === "ended" ? 401 : 409, { error: r.refused });
    }
    const added = /^\/api\/devices\/add\/([0-9a-f-]{36})(\/cancel)?$/.exec(path);
    if (added && !added[2] && method === "GET") {
      const r = access.addedWith(a, added[1] ?? "");
      return r ? json(res, 200, r) : json(res, 404, { error: "unknown" });
    }
    if (added?.[2] && method === "POST") {
      const r = access.withdrawEndpointToken(a, added[1] ?? "");
      return r === "not_yours" ? json(res, 409, { error: r }) : json(res, 200, { withdrawn: r === "withdrawn" });
    }
    // A member answers only a Mac's request: a web device's approval pairs as the owner (ADR-0049), so for a member any
    // other request is as good as unknown. The page names the Mac and the person it would sign in, as the Devices list does.
    if ((link?.[2] === "details" || link?.[2] === "approve" || link?.[2] === "deny") && a && a.person !== OWNER_ID && !access.isAppLink(link[1] ?? "")) {
      return json(res, 404, { error: "unknown" });
    }
    if (link?.[2] === "details" && method === "GET") {
      const r = access.linkDetails(link[1] ?? "");
      if (!r) return json(res, 404, { error: "unknown" });
      const personName = a?.person === OWNER_ID ? principal.name : (a?.person ? p.store.person(a.person)?.name : undefined) ?? principal.name;
      return json(res, 200, r.app ? { ...r, app: { ...r.app, personName } } : r);
    }
    if ((link?.[2] === "approve" || link?.[2] === "deny") && method === "POST") {
      const body = await readBody(req, LinkDecisionBody);
      const identity = body.fingerprint && body.proof ? { pinned: body.fingerprint, proof: body.proof } : null;
      const r = access.decideLink(a, link[1] ?? "", link[2] === "approve", identity, body.code ?? null);
      if ("ok" in r) return json(res, 200, r);
      return json(res, r.refused === "step_up" ? 403 : r.refused === "unknown" ? 404 : r.refused === "ended" ? 401 : r.refused === "no_identity" || r.refused === "code_needed" ? 400 : 409, { error: r.refused });
    }
    if (path === "/api/policy" && method === "GET") {
      return json(res, 200, { policy: access.policy(), choices: { stay: Object.keys(STAY_CHOICES), stepUp: Object.keys(STEP_UP_CHOICES) } });
    }
    if (path === "/api/policy" && method === "POST") {
      const body = await readBody(req, PolicyBody);
      const r = access.setPolicy(a, { stay: body.stay, stepUp: body.stepUp } as never);
      return "refused" in r ? json(res, r.refused === "step_up" ? 403 : 400, { error: r.refused }) : json(res, 200, r);
    }
    if (path === "/api/stepup/options" && method === "POST") return json(res, 200, await access.stepUpOptions(a), {}, path);
    if (path === "/api/stepup/verify" && method === "POST") {
      const body = await readBody(req, PasskeyVerifyBody);
      const r = await access.stepUpVerify(a, body.flowId, body.response as never);
      return "refused" in r ? json(res, 401, { error: r.refused }, {}, path) : json(res, 200, r, {}, path);
    }
    // Sending into a worker, named by its worker id or a legacy pane id (one segment, percent-decoded once). Any other
    // segment is no route; a %N a fleet hub doesn't hold reaches steering and is no pane, as an older app's outbox
    // expects (ADR-0012).
    const send = /^\/api\/workers\/([^/]+)\/send$/.exec(path);
    const sendTo = send ? workerIdFromSegment(send[1] ?? "") : null;
    if (send && sendTo === null) throw new HttpError(404, "no such route");
    if (sendTo !== null && method === "POST") {
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, SendBody, SEND_MAX_BODY);
      return sent(res, await steering.send(a, sendTo, body.text, body.requestId, body.uploads ?? [], body.seen, body.name, body.createdAt, body.again === true, body.hubStore));
    }
    // The manager by its role: its window, or, while it has none, the fleet's queue for its sticky lane (steering).
    if (path === "/api/manager/send" && method === "POST") {
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, SendBody, SEND_MAX_BODY);
      return sent(res, await steering.sendToManager(a, body.text, body.requestId, body.uploads ?? [], body.createdAt, body.again === true, body.hubStore));
    }
    // The principal's cancel of one of his messages to the manager still waiting in the fleet's queue (ruling 83; spec
    // §9.1): 200 with where it stands now (given up, cancelled), 409 only when it is too late (already typed), 404 for
    // no such message of his. A refusal that is not too late (the node offline, a timeout, busy) is 503: the app keeps
    // Cancel, and a later try can still withdraw it.
    if (path === "/api/manager/cancel" && method === "POST") {
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, CancelBody);
      const r = await steering.cancel(a, body.requestId);
      if (r.ok) return json(res, 200, r);
      const status = r.problem === "unknown" ? 404 : r.problem === "already_typed" ? 409 : 503;
      return json(res, status, { error: r.problem });
    }
    // A file an agent sent or the principal attached: the hub's copy, by id only (files.ts), never as a page of this origin.
    const file = /^\/api\/files\/([0-9a-f]{32})$/.exec(path);
    if (file && (method === "GET" || method === "HEAD")) {
      return serveFile(res, method, file[1]!, new URL(req.url ?? "/", "http://hub").searchParams.get("download") === "1");
    }
    // An image the principal pasted or attached (S1): saved for a worker to open; sending it is a separate Command.
    if (path === "/api/uploads" && method === "POST") {
      if (!inbox) throw new HttpError(404, "no such route");
      limited(buckets.uploads.take(a.endpoint.id));
      await p.transcription?.refresh();
      const r = await inbox.save(await readRaw(req, MAX_UPLOAD_BYTES), a.endpoint.id, uploadName(req), p.transcription?.capability());
      if (!r.ok) {
        if (r.error === "too_many") return json(res, 503, { error: r.error }, { "Retry-After": "60" });
        return json(res, r.error === "too_big" ? 413 : 415, { error: r.error });
      }
      return json(res, 200, { id: r.value.id, name: r.value.path.split("/").pop(), size: r.value.size, mime: r.value.mime });
    }
    const tx = /^\/api\/transcriptions(?:\/([A-Za-z0-9][A-Za-z0-9:_-]{0,199})(\/cancel)?)?$/.exec(path);
    if (tx && (method === "GET" || method === "POST")) {
      if (!p.transcription) return json(res, 404, { error: "transcription_off" });
      await p.transcription.refresh();
      const id = tx[1];
      if (!id && method === "POST") {
        limited(buckets.transcriptions.take(a.endpoint.id));
        if (!p.transcription.allowsMicrophone()) return json(res, 404, { error: "transcription_off" });
        const body = await readBody(req, TranscriptionCreateBody);
        // The endpoint is part of the ask: an upload another device made is not this caller's recording (S2).
        const created = await p.transcription.request({ ...body, caller: { endpointId: a.endpoint.id } });
        if (!created.ok) {
          if (created.error === "unreadable") return json(res, 404, { error: created.error });
          // The live-row cap is the whole machine's queue, not this caller's bucket (that one is already 429).
          // 503 is a temporary overload. Retry-After matches the queue's minute sweep, so a client waits
          // instead of treating the body as a malformed request.
          if (created.error === "too_many") return json(res, 503, { error: created.error }, { "Retry-After": "60" });
          return json(res, 400, { error: created.error });
        }
        return json(res, 200, transcriptionView(created.value));
      }
      // A row that exists still answers with the plugin gone: its text stays readable (design §6). An unknown id with
      // no ready plugin is the feature being off, not a missing row.
      const off = () => !p.transcription?.capability().present;
      if (id && !tx[2] && method === "GET") {
        const row = p.transcription.get(id, { endpointId: a.endpoint.id });
        return row ? json(res, 200, transcriptionView(row)) : off()
          ? json(res, 404, { error: "transcription_off" })
          : json(res, 404, { error: "unknown" });
      }
      if (id && tx[2] === "/cancel" && method === "POST") {
        await readBody(req, TranscriptionCancelBody);
        const cancelled = p.transcription.cancel(id, { endpointId: a.endpoint.id });
        return cancelled.ok ? json(res, 200, transcriptionView(cancelled.value)) : off()
          ? json(res, 404, { error: "transcription_off" })
          : json(res, 404, { error: "unknown" });
      }
    }
    if (path === "/api/escalations" && method === "GET") return json(res, 200, escalations.seenBy(a.endpoint.id));
    const answer = /^\/api\/escalations\/([A-Za-z0-9_-]{1,80})\/answer$/.exec(path);
    if (answer && method === "POST") {
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, AnswerBody);
      const choice = "key" in body ? { kind: "option" as const, key: body.key } : { kind: "words" as const, text: body.text };
      const r = await escalations.answer(a, answer[1] ?? "", choice, body.requestId, body.seen);
      if (r.ok) return json(res, 200, r);
      const status = r.problem === "step_up" ? 403 : r.problem === "unknown" || r.problem === "no_pane" ? 404 : 409;
      return json(res, status, { error: r.problem, item: r.item, ...(r.rpcCode === undefined ? {} : { rpcCode: r.rpcCode }), ...(r.message === undefined ? {} : { message: r.message }) });
    }
    // ADR-0013: which provider and model does each role's work. Reading is a look; saving is a Command (AC7) and goes
    // through the engine layer's CLI. 503 with its words when the CLI can't answer.
    if (path === "/api/engines" && (method === "GET" || method === "POST")) {
      if (!p.engines) return json(res, 404, { error: "engines_off" });
      if (method === "GET") {
        // A look runs the CLI 3 + N times: its own bucket, never the commands' (verify round, finding 3).
        limited(buckets.engineReads.take(a.endpoint.id));
        const r = await p.engines.view();
        return r.ok ? json(res, 200, r.view) : json(res, 503, { error: r.problem, message: r.message });
      }
      limited(buckets.commands.take(a.endpoint.id));
      const r = await p.engines.save(a, await readBody(req, EnginesSaveBody));
      if (r.ok) return json(res, 200, r.view);
      const { ok: _, problem, ...rest } = r;
      const status = problem === "step_up" ? 403 : problem === "changed" || problem === "refused" ? 409 : problem === "unavailable" || problem === "unsupported" ? 503 : 400;
      return json(res, status, { error: problem, ...rest });
    }
    // ADR-0018: the LLM connections page. A role save goes through the connections routing service. Widening needs step-up.
    if (path === "/api/connections" && method === "GET") {
      if (!p.connections) return json(res, 404, { error: "connections_off" });
      limited(buckets.engineReads.take(a.endpoint.id));
      return json(res, 200, await p.connections.view());
    }
    const connectionCommand = /^\/api\/connections\/(priority|role|revoke|narrow)$/.exec(path);
    if (connectionCommand && method === "POST") {
      if (!p.connections) return json(res, 404, { error: "connections_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const kind = connectionCommand[1] as CommandKind;
      const schema = kind === "priority" ? PriorityCommand : kind === "role" ? RoleCommand : kind === "revoke" ? RevokeCommand : NarrowCommand;
      const result = await p.connections.run(a, kind, await readBody(req, schema));
      if (result.ok) return json(res, 200, result.view);
      const status = result.problem === "step_up" ? 403 : result.problem === "conflict" ? 409 : 400;
      return json(res, status, { error: result.problem });
    }
    // Updates §8.1 (PR 6c): the owner's one screen over every machine's Version. Reading is a look; each command is
    // a Command (AC7), the fleet's refusal 409 with the fleet's own words, what can't be asked 503.
    if (path === "/api/updates" && method === "GET") {
      if (!p.updatesService) return json(res, 404, { error: "updates_off" });
      limited(buckets.engineReads.take(a.endpoint.id));
      return json(res, 200, await p.updatesService.view());
    }
    if (path === "/api/updates/apply" && method === "POST") {
      if (!p.updatesService) return json(res, 404, { error: "updates_off" });
      limited(buckets.commands.take(a.endpoint.id));
      // Thin on purpose (round 2, R4): the service gates the command before any look — the unknown-machine check
      // rides behind it, on the fleet's own node list alone — so a stale step-up answers without a round trip.
      const body = await readBody(req, UpdatesApplyBody);
      return updatesAnswer(res, await p.updatesService.apply(a, body.machine, body.version));
    }
    if (path === "/api/updates/rollback" && method === "POST") {
      if (!p.updatesService) return json(res, 404, { error: "updates_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, UpdatesRollbackBody);
      return updatesAnswer(res, await p.updatesService.rollback(a, body.machine, body.word));
    }
    if (path === "/api/updates/resume" && method === "POST") {
      if (!p.updatesService) return json(res, 404, { error: "updates_off" });
      limited(buckets.commands.take(a.endpoint.id));
      return updatesAnswer(res, await p.updatesService.resume(a, (await readBody(req, UpdatesResumeBody)).version));
    }
    // ADR-0016: the accounts' usage, a look.
    if (path === "/api/usage" && method === "GET") return p.usage ? json(res, 200, p.usage.view()) : json(res, 404, { error: "usage_off" });
    // The principal's own forget of a usage source (AT-23): the account, and the source to drop; without a source,
    // the whole account. A Command like the others: limited, and the principal's session only.
    if (path === "/api/usage/forget" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, UsageForgetBody);
      return json(res, 200, { forgotten: p.usage.forget(body.account, body.source, body.node) });
    }
    // The principal looked at usage (S5, AT-45): marks every account somebody now wants read — the same demand a
    // feed hello raises. A Command like the forget above, limited the same; the reads themselves stay leased.
    if (path === "/api/usage/look" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      limited(buckets.commands.take(a.endpoint.id));
      p.usage.look();
      return json(res, 200, { ok: true });
    }
    // The principal's own clear of a seat (U17): the pool's word or the hub's derived one, or both. A Command like
    // the others: limited, and the principal's session only — an agent token never reaches here.
    if (path === "/api/usage/seat/clear" && method === "POST") {
      if (!p.usage) return json(res, 404, { error: "usage_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const body = await readBody(req, UsageSeatClearBody);
      return json(res, 200, { cleared: p.usage.clearSeat(body.account, body.owner) });
    }
    // The fleet's job mirror: the list and the counts beside each node. A look.
    if (path === "/api/jobs" && method === "GET") {
      if (!p.jobs) return json(res, 404, { error: "jobs_off" });
      const q = new URL(req.url ?? "/", "http://hub").searchParams;
      if (q.get("hidden") === "1" || q.has("before")) return json(res, 200, p.jobs.page(q.get("before")));
      return json(res, 200, p.jobs.view());
    }
    // ADR-0031 (M8): the console's one-time approval code, minted in the app for one Note that waits. A Command under
    // step-up, like the approval itself; the code is said once here and never logged or stored but its hash — the
    // console spends it (`morndo memory approve <id>`, the code read from stdin). No body to read. Not an agent route: only a session
    // reaches it (the agents' door has no such path).
    const approvalCode = /^\/api\/memory\/notes\/(N-\d{1,9})\/approval-code$/.exec(path);
    if (approvalCode && method === "POST") {
      if (!p.memory) return json(res, 404, { error: "memory_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const r = p.memory.service.issueApprovalCode(a, approvalCode[1] ?? "");
      if (r.ok) return json(res, 200, { code: r.code, expiresAt: r.expiresAt });
      return json(res, r.problem === "step_up" ? 403 : r.problem === "not_found" ? 404 : 409, { error: r.problem });
    }
    // ADR-0039: sign an agent CLI account in from the app. Reads are looks; start, code and cancel are Commands under step-up.
    const signinStatus = (problem: string) => problem === "step_up" ? 403 : problem === "not_found" ? 404 : 409;
    // Without a fleet there is nothing to sign in: the Engines page reads no nodes and no cards (never a 404 it would log).
    if (path === "/api/signins/nodes" && method === "GET") {
      return json(res, 200, { nodes: p.signin ? await p.signin.nodes() : [] });
    }
    if (path === "/api/signins/cards" && method === "GET") {
      return json(res, 200, { cards: p.signin ? p.signin.cards() : [] });
    }
    if (path === "/api/signins/accounts" && method === "GET") {
      if (!p.signin) return json(res, 404, { error: "signin_off" });
      limited(buckets.engineReads.take(a.endpoint.id));
      const q = new URL(req.url ?? "/", "http://hub").searchParams;
      const runtime = q.get("runtime");
      const node = q.get("node") ?? "";
      if (runtime !== "claude" && runtime !== "cursor") return json(res, 400, { error: "bad_runtime" });
      const r = await p.signin.accounts(node, runtime);
      return r.ok ? json(res, 200, r.view) : json(res, signinStatus(r.problem), { error: r.problem });
    }
    if (path === "/api/signins" && method === "POST") {
      if (!p.signin) return json(res, 404, { error: "signin_off" });
      limited(buckets.commands.take(a.endpoint.id));
      const r = await p.signin.start(a, await readBody(req, StartSignInBody));
      return r.ok ? json(res, 200, r.view) : json(res, signinStatus(r.problem), { error: r.problem });
    }
    const signinOne = /^\/api\/signins\/(si-[A-Za-z0-9_-]{1,64})(?:\/(code|cancel))?$/.exec(path);
    if (signinOne) {
      if (!p.signin) return json(res, 404, { error: "signin_off" });
      const id = signinOne[1] ?? "";
      const action = signinOne[2];
      if (!action && method === "GET") {
        const r = await p.signin.view(id);
        return r.ok ? json(res, 200, r.view) : json(res, 404, { error: r.problem });
      }
      if (action === "code" && method === "POST") {
        limited(buckets.commands.take(a.endpoint.id));
        const r = await p.signin.code(a, id, await readBody(req, SignInCodeBody));
        return r.ok ? json(res, 200, r.view) : json(res, signinStatus(r.problem), { error: r.problem });
      }
      if (action === "cancel" && method === "POST") {
        limited(buckets.commands.take(a.endpoint.id));
        const r = await p.signin.cancel(a, id);
        return r.ok ? json(res, 200, r.view) : json(res, signinStatus(r.problem), { error: r.problem });
      }
    }
    // ADR-0015: the board. Reading is a look; a change is a Command (AC7).
    if (path.startsWith("/api/board")) {
      if (!p.board) return json(res, 404, { error: "board_off" });
      const { service } = p.board;
      if (path === "/api/board" && method === "GET") return json(res, 200, service.view());
      const task = /^\/api\/board\/tasks\/(T-\d{1,9})$/.exec(path);
      if (task && method === "GET") {
        const t = service.task(task[1] ?? "");
        return t ? json(res, 200, { ...t, ...(p.board.proof ? { proof: p.board.proof.view(task[1] ?? "") } : {}) }) : json(res, 404, { error: "unknown" });
      }
      if ((path === "/api/board/tasks" || task) && method === "POST") {
        limited(buckets.commands.take(a.endpoint.id));
        const actor = service.principal(a);
        if ("problem" in actor) return json(res, 403, { error: actor.problem });
        if (task) {
          const body = await readBody(req, BoardActionBody);
          if (body.action === "brief" && p.board.proof) return boardAnswer(res, await p.board.proof.file(task[1] ?? "", body.brief, actor));
          return boardAnswer(res, await service.actChecked(task[1] ?? "", body, actor));
        }
        return boardAnswer(res, service.create(await readBody(req, BoardCreateBody), actor));
      }
      throw new HttpError(404, "no such route");
    }
    const revoke = DEVICE_REVOKE.exec(path);
    if (revoke && method === "POST") {
      const done = access.revokeFrom(a, revoke[1] ?? "");
      if (typeof done === "object") return json(res, 403, { error: done.refused });
      const self = revoke[1] === a.endpoint.id;
      return json(res, done ? 200 : 404, { ok: done }, self ? { "Set-Cookie": clearCookie } : {});
    }
    throw new HttpError(404, "no such route");
  }

  let cachedIndex: { html: string; csp: string; file: string; mtimeMs: number } | null = null;
  async function staticFile(req: IncomingMessage, res: ServerResponse, path: string) {
    const root = normalize(config.webDir);
    // Each segment decoded on its own (decodeSegment); a path with one that doesn't decode is no file, and the app shell
    // answers it, as any path the app doesn't know.
    const segments = path.split("/").map(decodeSegment);
    const candidate = segments.every((s): s is string => s !== null) ? normalize(join(root, ...segments)) : null;
    const inside = candidate !== null && (candidate === root || candidate.startsWith(root + sep));
    const isFile = inside && existsSync(candidate) && statSync(candidate).isFile();
    if (isFile && extname(candidate) !== ".html") {
      const immutable = path.startsWith("/_app/immutable/");
      res.writeHead(200, {
        ...secureHeaders(), "Content-Type": TYPES[extname(candidate)] ?? "application/octet-stream",
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        ...(path === "/service-worker.js" ? { "Service-Worker-Allowed": "/" } : {}),
      });
      return res.end(req.method === "HEAD" ? undefined : readFileSync(candidate));
    }
    // Every page is the app shell (SPA fallback); its CSP allows exactly its own inline bootstrap. Read again after a
    // rebuild, so the shell never points at assets the build replaced.
    // The document's Permissions-Policy is what gates the microphone. It is served from the last probe, and a
    // refresh runs behind the response so a slow probe never holds the page. The next document sees what it found.
    // A probe that throws is logged here: a dropped rejection is an unhandledRejection, and that exits the hub.
    void p.transcription?.refresh()?.catch(e => log.warn("transcription: probe failed", e));
    const file = ["200.html", "index.html"].map(f => join(root, f)).find(f => existsSync(f));
    if (!file) throw new HttpError(503, "web app not built: run `npm run build`");
    const mtimeMs = statSync(file).mtimeMs;
    if (!cachedIndex || cachedIndex.file !== file || cachedIndex.mtimeMs !== mtimeMs) {
      const html = readFileSync(file, "utf8");
      cachedIndex = { html, csp: cspFor(html), file, mtimeMs };
    }
    res.writeHead(200, { ...secureHeaders(), "Content-Type": TYPES[".html"] ?? "text/html", "Cache-Control": "no-cache", "Content-Security-Policy": cachedIndex.csp });
    res.end(req.method === "HEAD" ? undefined : cachedIndex.html);
  }

  // Every request is handled to the end here (its own catch), so the promise is dropped on purpose.
  const server = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse) {
    let path = "";
    try {
      path = new URL(req.url ?? "/", "http://hub").pathname;
      const method = req.method ?? "GET";
      const managerOverviewWrite = path === COCKPIT_OVERVIEW && method === "PUT";
      const managerOverviewRead = path === AGENT_OVERVIEW && (method === "GET" || method === "HEAD");
      // Apply the outside allowlist before dispatch, including relay and routes whose services are off.
      const bearer = path.startsWith("/api/agent/") ? agentBearer(req) : null;
      if (bearer && agentAccess && !managerOverviewRead) {
        limited(buckets.agentRefusals.peek(callerOf(req)));
        if (agentAccess.outsideOnly(bearer)) {
          if (path === "/api/agent/whoami" && method === "GET") {
            const who = agentCaller(req, res, agentAccess);
            return who ? agentIdentity(res, who) : undefined;
          }
          if (path !== "/api/agent/outside" || method !== "POST") return json(res, 403, { error: "not_allowed" });
        }
      }
      if (!relay && /^(?:\/relay|\/api\/(?:agent\/)?relay)(?:\/|$)/.test(path)) {
        if (!configured) return json(res, 404, { error: "not_found" });
        if (path.startsWith("/api/")) return json(res, 503, { error: "relay_setup" });
      }
      if (path === "/api/health" && (req.method === "GET" || req.method === "HEAD")) return health(req, res);
      // The agents' routes carry their own identity (a bearer token), and a lane on another node reaches the hub through
      // the proxy as a tagged device, with no identity header (ADR-0012 decision 4).
      if (!path.startsWith("/api/agent/") && !managerOverviewWrite && !proxyOk(req)) throw new HttpError(403, "not from the principal's network identity");
      if (path.startsWith("/api/")) {
        const heldWrite = refusesWhenHeld(method, path);
        if (heldWrite && heldNow()) {
          const caller = path.startsWith("/api/cockpit/") ? cockpitCaller(req, false, false)
            : access.authenticate(cookieValue(req, COOKIE), false);
          if (caller && caller.person !== OWNER_ID && !path.startsWith("/api/cockpit/") && !memberWebRoute(method, path)) {
            throw new HttpError(403, "forbidden");
          }
          throw new HttpError(503, "updating", { "Retry-After": "1" });
        }
        const end = heldWrite ? flight.begin({ kind: "http", id: `${method} ${path}` }) : null;
        try { return await api(req, res, path); }
        finally { end?.(); }
      }
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
      if (/^\/relay\/?$/.test(path)) {
        const session = auth(req);
        if (session && session.person !== OWNER_ID) return json(res, 403, { error: "forbidden" });
      }
      await staticFile(req, res, path);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log.error(`${req.method ?? "?"} request failed`, e);            // no URL: it may be what failed to parse
      if (!res.headersSent && (path === "/api/cockpit" || path.startsWith("/api/cockpit/") || path === AGENT_OVERVIEW)) {
        const detail = status === 500 ? "The cockpit could not finish the request." : (e instanceof Error ? e.message : "The cockpit could not finish the request.");
        const extra = e instanceof HttpError ? e.headers : {};
        writeCockpitError(res, secureHeaders(), status, cockpitErrorCode(status), detail, extra);
        return;
      }
      if (!res.headersSent) json(res, status, { error: status === 500 ? "internal error" : (e as Error).message }, e instanceof HttpError ? e.headers : {});
      else res.end();
    }
  }

  // ---- live feed over WebSocket (ws README: noServer + authenticate in "upgrade"; ping/pong heartbeat)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  // The session relay carries a session.action whole. The feed's 16 KiB cap would close it. Its 101 carries the
  // hub's Date and the contract version, as every cockpit answer does.
  const relayWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  relayWss.on("headers", headers => { headers.push(`Date: ${new Date(clock()).toUTCString()}`, `cockpit-contract: ${COCKPIT_CONTRACT_VERSION}`); });
  type Conn = { id: string; ws: WebSocket; auth: Authenticated; cookie: string; watching: string | null; alive: boolean };
  const conns = new Set<Conn>();
  // Beside /api/feed. A missing Origin is allowed: the Mac app sends none, and a browser always sends one on a
  // WebSocket, so a page on another origin is still refused. A ping on connect, then one every 30s. A socket that
  // misses the previous ping is terminated, the same way /api/feed is.
  // Who may read what, and so for whom a frame is and whom it still reaches (S9). A lane's topic is the roster's record of it, or
  // the one a lane that has left it kept.
  const laneTopicOf = (id: string): string | null => {
    const closed = work.lanes.closed(id);
    if (closed) return closed.topic;
    const lane = cockpitLane(id);
    if (lane && officeViews.placeable(lane.entry)) return work.lanes.get(lane.entry)?.topic ?? null;
    return work.lanes.topicOfCockpitId(id);
  };
  const rights = new CockpitRights({ store: p.store, laneTopic: laneTopicOf });
  const forWhom = (event: Event) => rights.audience(event);
  const cockpitFeed = new CockpitFeed(clock, undefined, undefined, (person, frame) => rights.sees(person, frame));
  const overview = new OverviewStore(p.store);
  const pageChanged = (slug: string) => {
    cockpitFeed.publish([{ type: "page.changed", slug }], { actor: OWNER_ID, audience: [OWNER_ID] });
  };
  const sweepPages = () => {
    if (heldNow()) return;
    try { for (const slug of pages.expire(clock())) pageChanged(slug); }
    catch (error) { log.error("could not expire pages", error); }
  };
  const pageSweep = setInterval(sweepPages, 60_000).unref();
  sweepPages();
  const publishDecisions = (events: Event[]) => {
    cockpitFeed.publish(events, { actor: OWNER_ID, audience: [OWNER_ID] });
  };
  const decisionLater = new DecisionLater(p.store, clock, rows =>
    publishDecisions(laterEvents(rows.map(row => decisionIdOf({ id: row.ask_id, version: row.version })))), p.laterTimers);
  const cockpitDecisions = watchDecisions(escalations, clock, publishDecisions, decisionLater);
  const readAccountViews = (usage?: readonly AccountUsage[]) => accountViews({
    now: clock(), nodes: p.signin?.latestAccounts() ?? [], usage: usage ?? p.usage?.view().accounts ?? [],
    statusLineUsage: account => p.usage?.statusLineUsage(account),
    laneRecords: p.store.laneAccounts(),
    lanes: observation.snapshot().workers
      .filter(worker => !worker.offline && !observation.conflicted(worker.id) && !work.lanes.closed(cockpitLaneId(worker.id)))
      .map(worker => ({
        node: worker.node, name: worker.name,
        engine: observation.sessionOf(worker.id)?.engine ?? observation.session(worker.id)?.engine,
      })),
    passedWindows: account => p.usage?.passedWindows(account) ?? { fiveHour: null, sevenDay: null },
  });
  laneAccounts = () => readAccountViews().laneAccounts;
  const cockpitAccounts = watchAccountViews(readAccountViews, () => {
    cockpitFeed.publish([{ type: "usage.changed" }], { actor: OWNER_ID, audience: [OWNER_ID] });
  });
  let stopAccountWatch: (() => void) | undefined;
  const accountsChanged = (usage?: readonly AccountUsage[]) => {
    if (!stopAccountWatch) return;
    try { cockpitAccounts.changed(usage); }
    catch (error) { log.error("cockpit usage feed failed", error); }
  };
  const startWatchingAccounts = () => {
    if (stopAccountWatch || (!p.signin && !p.usage)) return;
    const stopPolls = p.signin?.subscribeAccounts(accountsChanged);
    const stopUsage = p.usage?.subscribe(view => accountsChanged(view.accounts));
    stopAccountWatch = () => {
      stopPolls?.();
      stopUsage?.();
      cockpitAccounts.stop();
      stopAccountWatch = undefined;
    };
    try { cockpitAccounts.start(); }
    catch (error) { log.error("cockpit usage feed failed", error); }
  };
  const cockpitPingMs = p.cockpitPingMs ?? COCKPIT_PING_MS;
  type CockpitConn = { ws: WebSocket; endpointId: string; person: string; alive: boolean; stop: () => void };
  const cockpitConns = new Set<CockpitConn>();
  const principal = owner(principalName(config.officeName));
  // The owner as everyone else reads them: the office name, or "Morndo" when none is set, never "You" (that is only the reader
  // themself). It is what the views, a lane's lead and the history lines the owner makes carry.
  const ownerToOthers = officeNameOf(config.officeName, "Morndo");
  const selfActor = (personId: string) => {
    if (personId === OWNER_ID) return principal;
    const person = p.store.person(personId);
    return person && person.state !== "removed" ? memberActor(person, true) : null;
  };
  let peopleHead = p.store.auditHead();
  const peopleSweep = setInterval(() => {
    try {
      const through = p.store.auditHead();
      if (through === peopleHead) return;
      const changes = p.store.peopleChanges(peopleHead, through);
      peopleHead = through;
      for (const change of changes) {
        if (change.type === "PersonRemoved") {
          for (const conn of cockpitConns) if (conn.person === change.personId) conn.ws.close(4401, "person removed");
        }
        cockpitFeed.publish([{ type: "members.changed", personId: change.personId }], { actor: OWNER_ID, audience: [OWNER_ID] });
      }
    } catch (error) { log.error("could not read people changes", error); }
  }, 1000).unref();
  const manager = managerActor();
  // A reader's own preferences, pins, recent pages and module: by the person each command and view is for, the caller's own.
  const cockpitPersonOf = (who: PersonSession): string => who.person;
  const cockpitPrefs = new CockpitPrefs({
    store: p.store, now: clock, laneTitle: id => cockpitLaneView(id)?.title ?? null, rights,
    decisionsOpen: person => person === OWNER_ID ? openAskCount(escalations.board().items, decisionLater.read()) : 0,
  });
  const officeViews = workViews({
    work, prefs: cockpitPrefs, rights, people: id => p.store.person(id), ownerName: ownerToOthers, managerWindow: config.managerWindow,
    question: id => observation.openQuestions(id)[0]?.text,
    roster: () => observation.snapshot().workers, sessionOf: id => observation.sessionOf(id),
    laneOf: id => cockpitLane(id)?.entry ?? null,
    conflicted: id => observation.conflicted(id),
    tasks: () => [...p.store.tasksInProgress(), ...p.store.tasksIn("review")],
  });
  const deliverBrief = config.fleetSocket
    ? fleetDeliveries(new FleetClient(config.fleetSocket, { log }), clock)
    : null;
  const sendBrief: DeliverText = async message => {
    if (heldNow() || !deliverBrief) return false;
    const id = `hub:${message.id}`;
    const outcome = await deliverBrief.deliver({ ...message, id });
    if (outcome.ok) return true;
    if ("refused" in outcome || deliverBrief.unstored?.(id)) return false;
    throw new Error("The fleet did not confirm the brief request.");
  };
  const scheduled = new ScheduledBriefs({
    store: p.store, now: clock, zone: timeZone, count: () => cockpitPrefs.preferences(OWNER_ID).briefsPerDay,
    lane: config.managerWindow, send: sendBrief,
    facts: (since, now) => scheduledFacts(
      officeViews.briefFacts(OWNER_ID, since, true), escalations.board().items, decisionLater.read(), since, now, timeZone(),
      topicId => work.topic(topicId)?.module,
    ),
    publish: type => publishDecisions([{ type }]),
  });
  let briefBoundary: ReturnType<typeof setTimeout> | undefined;
  let briefClockStarted = !p.deferBriefSchedule;
  const briefPassFailed = (error: unknown) => {
    // The pass sends only the clock notice. It never gives edition copy to the transport or to the logger.
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
    log.error(`scheduled brief pass failed: ${detail}`);
  };
  const armBriefs = () => {
    clearTimeout(briefBoundary);
    if (draining || !briefClockStarted) return;
    try {
      const next = scheduled.nextCheck();
      if (next !== null) briefBoundary = setTimeout(() => { void tickBriefs(); }, Math.max(1, next - clock())).unref();
    } catch (error) {
      briefPassFailed(error);
    }
  };
  const tickBriefs = () => {
    if (draining || !briefClockStarted) return;
    const pass = scheduled.tick().catch(briefPassFailed);
    armBriefs();
    return pass.finally(armBriefs);
  };
  const briefTimer = setInterval(() => { void tickBriefs(); }, 60_000).unref();
  // A topic the console wrote from its own process reaches the feed too (it publishes nothing itself).
  const topicWatch = new TopicWatch(p.store, work);
  const publishWork = (events: Event[]) => {
    topicWatch.refresh();
    cockpitFeed.publish(events, { actor: OWNER_ID, audience: forWhom });
  };
  const topicSweep = setInterval(() => {
    try {
      const ids = topicWatch.changed();
      if (ids.length) cockpitFeed.publish(ids.map(topicId => ({ type: "topic.changed" as const, topicId })), { actor: OWNER_ID, audience: forWhom });
    } catch (error) { log.error("could not look for topics the console wrote", error); }
  }, 1000).unref();
  let recordKeyAlerted = false;
  const stopLaneTasks = p.board ? watchLaneTasks({
    board: p.board.service, work, ownerName: ownerToOthers,
    namedLane: name => {
      const lanes = observation.snapshot().workers.filter(lane => lane.name === name);
      const lane = lanes.length === 1 ? lanes[0] : null;
      return lane && officeViews.placeable(lane) ? lane : null;
    },
    publish: topicId => cockpitFeed.publish([{ type: "topic.changed", topicId }], { actor: OWNER_ID, audience: forWhom }),
    // The move has been made; only its history line is missed. A missing record key is the same alert a start raises, once.
    missed: (error, task) => {
      log.error(`could not write the history line for the move of task ${task}; the move was made`, error);
      if (p.alerts && !recordKeyAlerted && (p.store.keyringLost || (error instanceof SealError && error.reason === "no-key"))) {
        recordKeyAlerted = true;
        raiseRecordKeyMissing(p.alerts, p.store, Date.now());
      }
    },
  }) : null;
  function cockpitLaneView(id: string, viewer: string = OWNER_ID) {
    const lane = cockpitLane(id);
    if (!lane) return null;
    const record = officeViews.placeable(lane.entry) ? work.lanes.view(lane.entry) : undefined;
    const run = observation.runOf(lane.entry.id);
    return laneView(lane.entry, ownerToOthers, lane.session, {
      ...(run ? { run } : {}),
      topicId: record?.topicId ?? null, manager: lane.entry.name === config.managerWindow, ...(record && { record }), people: personId => p.store.person(personId), viewer,
    });
  }
  const managerDestination = { actor: manager, worker: null };
  const namedManager = () => {
    const lanes = observation.snapshot().workers.filter(lane => lane.name === config.managerWindow);
    return lanes.length === 1 && lanes[0] && !observation.conflicted(lanes[0].id) ? lanes[0] : undefined;
  };
  let managerChange: NodeJS.Immediate | null = null;
  const changedThreads = new Set<string>();
  const forcedReads = new Set<string>();
  const threadsChanged = (...threads: string[]) => {
    if (draining) return;
    for (const id of threads) changedThreads.add(id);
    if (managerChange !== null) return;
    managerChange = setImmediate(() => {
      managerChange = null;
      const ids = [...changedThreads].filter(id => isManagerThread(id) || forcedReads.has(id) || activeLane(id)?.opened);
      changedThreads.clear();
      forcedReads.clear();
      if (ids.length) cockpitFeed.publish(ids.map(threadId => ({ type: "thread.changed", threadId })), { actor: OWNER_ID, audience: [OWNER_ID] });
    }).unref();
  };
  // Session refusals must reach a composer that outlived its ten-minute page.
  const reread = (id: string) => {
    forcedReads.add(id);
    threadsChanged(id);
  };
  const managerChanged = () => threadsChanged(...managerThreads);
  function serveFile(res: ServerResponse, method: string, id: string, download: boolean) {
    const file = files?.get(id);
    if (!file) return json(res, 404, { error: "no_such_file" });
    res.writeHead(200, { ...secureHeaders(), ...servingHeaders(file.meta, download) });
    if (method === "HEAD") return res.end();
    createReadStream(file.file).on("error", () => res.destroy()).pipe(res);
  }

  const managerChat = new ManagerChat({
    store: p.store, queue: p.queue, now: clock, changed: managerChanged,
    attachmentURL: fileId => `${config.origin}/api/files/${encodeURIComponent(fileId)}`,
    sendToManager: (caller, text, key, uploads, receipt) => {
      const lane = namedManager();
      const session = lane && parseSessionLaneId(lane.id);
      const target = session && lane ? {
        id: lane.id,
        send: async (words: string, receiptKey: string): Promise<SendResult> => {
          const sent = await sessionLanes?.op(session.node, "session.send", { sessionId: session.sessionId, text: words },
            { key: cockpitKey(receiptKey, caller.person), person: caller.person });
          if (sent?.ok) return { ok: true, at: clock() };
          if (sent?.executed === "maybe" || sent?.code === "uncertain") return { ok: false, problem: "uncertain" };
          if (sent?.code === "node_offline" || sent?.code === "unavailable") return { ok: false, problem: "node_offline" };
          return { ok: false, problem: sent?.code === "denied" ? "denied" : "no_pane" };
        },
      } : undefined;
      return steering.sendToManager(caller, text, key, uploads, undefined, false, undefined, { receipt, ...(target ? { session: target } : {}) });
    },
  });
  const stopManagerQueue = p.queue?.subscribe(change => {
    if (change.row.kind === "command") managerChat.queueChanged(change);
  });
  const windowManager = () => {
    const lane = namedManager();
    return lane && !parseSessionLaneId(lane.id) ? lane.id : null;
  };
  const threadLane = (id: string) => {
    if (!id.startsWith("lane:") || work.lanes.closed(id.slice(5))) return null;
    const entry = observation.snapshot().workers.find(w => cockpitLaneId(w.id) === id.slice(5));
    return entry && entry.name !== config.managerWindow ? entry : null;
  };
  // Only an owner GET extends the page and its feed subscription. Sends share in-flight receipts
  // even when the owner has yet to open the thread.
  type OpenLane = {
    chat: ManagerChat;
    worker: string;
    place: ChatLane;
    opened: boolean;
    expires: number;
    timer: NodeJS.Timeout;
  };
  const openLanes = new Map<string, OpenLane>();
  const forget = (id: string, open: OpenLane) => {
    clearTimeout(open.timer);
    open.chat.stop();
    if (open.opened && open.worker !== windowManager()) observation.dropThreadPage(open.worker);
    openLanes.delete(id);
  };
  const activeLane = (id: string) => {
    const open = openLanes.get(id);
    if (!open || (open.opened && clock() < open.expires)) return open;
    // A waiting receipt uses the existing transcript listener, never a kept page or a feed lease.
    if (open.opened) {
      open.opened = false;
      if (open.worker !== windowManager()) observation.dropThreadPage(open.worker);
    }
    if (open.chat.waitingForEcho) return open;
    forget(id, open);
    return undefined;
  };
  const laneChat = (id: string, entry: NonNullable<ReturnType<typeof threadLane>>, reading: boolean, session: string | null) => {
    const worker = entry.id;
    let open = activeLane(id);
    const place = { id: id.slice(5), name: entry.name, session };
    // A rename changes the paste target's name, but the same conversation keeps its original deadline.
    const retained = open?.opened && open.place.session === session ? open.expires : undefined;
    if (open && (open.place.name !== place.name || open.place.session !== place.session)) {
      forget(id, open);
      open = undefined;
    }
    if (open && !reading) return open.chat;
    const chat = open?.chat ?? new ManagerChat({
      lane: place, store: p.store, queue: null, now: clock,
      changed: () => { if (activeLane(id)?.opened) threadsChanged(id); },
      attachmentURL: fileId => `${config.origin}/api/files/${encodeURIComponent(fileId)}`,
      sendToManager: async (caller, text, key, uploads, receipt) => {
        const current = threadLane(id);
        if (!current || current.offline) return { ok: false, problem: "node_offline" };
        if (observation.conflicted(worker)) return { ok: false, problem: "lane_conflict" };
        if (!place.session) return { ok: false, problem: "session_changed" };
        const result = await steering.send(caller, worker, text, key, uploads, undefined, place.name, undefined, false, undefined, receipt, place.session);
        if (!result.ok && result.problem === "session_changed") reread(id);
        return result;
      },
    });
    if (open) clearTimeout(open.timer);
    const expires = reading || retained === undefined ? clock() + 10 * 60_000 : retained;
    const timer = setTimeout(() => {
      const current = openLanes.get(id);
      if (current?.timer === timer) activeLane(id);
    }, expires - clock()).unref();
    openLanes.set(id, { worker, place, chat, opened: reading || retained !== undefined, expires, timer });
    return chat;
  };
  const readThread = async (id: string, cursor: string | null, limit: number | null): Promise<ReturnType<ManagerChat["view"]> | null> => {
    const lane = isManagerThread(id) ? null : threadLane(id);
    if (!lane && !isManagerThread(id)) return null;
    const manager = namedManager();
    const worker = lane ? lane.id : windowManager();
    const session = worker ? observation.session(worker)?.sessionId ?? null : null;
    const chat = lane ? laneChat(id, lane, true, session) : managerChat;
    const managerSub = manager ? "Your chief of staff. It knows every topic and every lane." : "The Manager is not running.";
    const laneSub = lane?.offline ? "This agent is offline. Try again when it reconnects." : null;
    const sub = lane ? laneSub : managerSub;
    const count = Math.min(limit ?? MANAGER_PAGE_MESSAGES, MANAGER_PAGE_MESSAGES);
    if (lane && parseSessionLaneId(lane.id)) return cursor === null ? chat.view(id, [], SESSION_LANE_POINTER, null, false) : null;
    if (!worker || !session) {
      if (lane) return cursor === null ? chat.view(id, [], sub, null, true, count) : null;
      if (cursor !== null) return null;
      const sessionManager = manager && parseSessionLaneId(manager.id);
      if (sessionManager && id === "general") return chat.view(id, [], SESSION_MANAGER_POINTER, null, false);
      return chat.view(id, [], sub, null, true, count, !!sessionManager);
    }
    const conversation = lane ? id : worker;
    const encode = (before: string | undefined) => before ? Buffer.from(JSON.stringify([conversation, session, before])).toString("base64url") : null;
    let page: OlderResult & { before?: string };
    let loaded = true;
    if (cursor === null) {
      const tail = await observation.managerTail(worker, MANAGER_PAGE_ENTRIES, MANAGER_PAGE_MESSAGES, managerMessageCount);
      if (observation.session(worker)?.sessionId !== session) return readThread(id, null, limit);
      loaded = tail.transcript !== "unavailable";
      page = tail;
    } else {
      try {
        const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== conversation || decoded[1] !== session || typeof decoded[2] !== "string") return null;
        const older = await observation.older(worker, decoded[2], MANAGER_PAGE_ENTRIES);
        if (older.missing) return null;
        page = older;
      } catch { return null; }
    }
    let entries = page.messages;
    let done = page.done;
    const emptyAnchor = page.before;
    let earlierBudget = MANAGER_PAGE_ENTRIES - entries.length;
    let words = entries.reduce((sum, entry) => sum + managerMessageCount(entry), 0);
    while (cursor !== null && !done && words <= count && earlierBudget > 0) {
      const before = entries[0]?.id ?? emptyAnchor;
      if (!before) break;
      const older = await observation.older(worker, before, earlierBudget);
      if (older.missing || !older.messages.length) break;
      entries = [...older.messages, ...entries];
      done = older.done;
      words += older.messages.reduce((sum, entry) => sum + managerMessageCount(entry), 0);
      earlierBudget -= older.messages.length;
    }
    if (lane && (observation.session(worker)?.sessionId !== session || threadLane(id)?.name !== lane.name)) return null;
    const reserve = cursor === null ? Math.min(count - 1, chat.pendingRows(entries)) : 0;
    let first = entries.length;
    let shown = 0;
    while (first > 0) {
      const entry = entries[first - 1]!;
      const wordsInEntry = managerMessageCount(entry);
      if (shown + wordsInEntry > count - reserve && first < entries.length) break;
      shown += wordsInEntry;
      first--;
    }
    const kept = entries.slice(first);
    const subtitle = lane && !loaded && !lane.offline
      ? "This agent’s conversation could not be loaded yet. Try again in a moment." : sub;
    const view = chat.view(id, kept, subtitle, done && first === 0 ? null : encode(kept[0]?.id ?? emptyAnchor), cursor === null, count);
    if (lane && cursor === null && loaded) rememberLaneRead(p.store, id.slice(5), session, clock());
    return view;
  };
  let previousManager = namedManager()?.id ?? null;
  let previousWindowSession = previousManager ? observation.session(previousManager)?.sessionId ?? null : null;
  const heldReplies: { workerId: string | null; text: string; at: number; source: string; laneId: string; priorWindow: boolean }[] = [];
  function ingestCommentText(id: string, name: string, text: string, at: number, messageId: string) {
    if (!text.includes("[reply ")) return;
    const isManager = name === config.managerWindow;
    const peers = isManager ? observation.snapshot().workers.filter(lane => lane.name === name && lane.id !== id) : [];
    // During the handoff the old window and the new session can both appear under the Manager name.
    // Read the one window, requiring its thread to have a prior window delivery.
    const priorWindow = isManager && !parseSessionLaneId(id) && peers.length > 0 && peers.every(lane => parseSessionLaneId(lane.id));
    if (!priorWindow && (observation.conflicted(id) || peers.length > 0)) return;
    const reply = { workerId: isManager ? null : id, text, at, source: JSON.stringify([id, messageId]), laneId: id, priorWindow };
    if (heldNow()) {
      if (!draining) heldReplies.push(reply);
      return;
    }
    flushHeldCommentReplies();
    ingestReply(reply);
  }
  function ingestReply(reply: (typeof heldReplies)[number]) {
    try { comments.ingest(reply.workerId, reply.text, reply.at, reply.source, reply.laneId, reply.priorWindow); }
    catch (error) { log.error("could not ingest a comment reply", error); }
  }
  function flushHeldCommentReplies() {
    for (const reply of heldReplies.splice(0)) ingestReply(reply);
  }
  function commentPage(page: CommentPage): CommentPageView | undefined {
    if (page.kind === "brief") {
      const now = clock();
      const zone = timeZone();
      return briefView(escalations.board().items, now, officeViews.briefFacts(OWNER_ID, eveningCut(now, zone)), decisionLater.read());
    }
    if (page.kind === "decisions") return decisionsView(escalations.board().items, decisionLater.read());
    if (page.kind === "topic") return officeViews.topic(page.id, OWNER_ID) ?? undefined;
    if (page.kind === "manager") return officeViews.manager();
    if (page.kind === "drafts") return draftsView();
    if (page.kind === "lane") return cockpitLaneView(page.id) ?? undefined;
  }
  const comments = new CockpitComments({
    store: p.store, now: clock, author: principal,
    anchorsReady: () => observation.completeLook,
    currentPage: page => {
      if (page.kind !== "decision") return page;
      const found = askForDecision(escalations.board().items, page.id);
      return found ? { ...page, id: page.id.replace(/--v[0-9a-f]+$/, `--${found.ask.version}`) } : page;
    },
    openDecision: (page, target) => {
      const id = page.kind === "decision" ? page.id : target.kind !== "section" && target.item.kind === "decision" ? target.item.id : null;
      return id !== null && askForDecision(escalations.board().items, id)?.ask.status === "open";
    },
    page: page => redactFeed(commentPage(page)) as CommentPageView | undefined,
    // The lane an item sits on gets its comment, whoever leads the lane; the Manager only when no lane works on it.
    recipient: (page, target, override) => {
      if (override === "manager") return managerDestination;
      const item = target.kind === "section" ? undefined : commentItemSource(commentPage(page), target.item);
      const id = override ?? item?.laneId ?? (page.kind === "lane" && target.kind !== "section" ? page.id : undefined);
      if (id === undefined) return managerDestination;
      const lane = cockpitLane(id);
      if (!lane || observation.conflicted(lane.entry.id)) return;
      if (lane.session?.engine === "pty") return override ? undefined : managerDestination;
      if (lane.entry.name === config.managerWindow) return managerDestination;
      const lead = laneView(lane.entry, ownerToOthers, lane.session).lead;
      const name = lead.kind === "agent" ? lead.name : lane.entry.name;
      return { actor: { ...lead, id, kind: "agent", name, shortName: name }, worker: { id: lane.entry.id, name: lane.entry.name } };
    },
    deliver: async delivery => {
      if (heldNow()) return false;
      const { id, worker, text, endpointId, sessionId, createdAt, directManagerId, bindManager, expiresAt } = delivery;
      const ttlMs = Math.floor(expiresAt - clock());
      const expired = ttlMs < 1;
      const queue = p.queue;
      // The Manager's window queue. The outbox owns the retry: a put in doubt is put again here, with the same delivery
      // id, until the fleet stores it or reports it done. The queue's own poll leaves a comment's row to this.
      const attempt = queue?.idFor(id.startsWith("hub:") ? id.slice(4) : id) ?? id;     // the next id once an attempt was given up
      const queued = queue?.row(attempt);
      if (!worker && !directManagerId && queue && (queue.on || queued)) {
        const to = { workerId: namedManager()?.id ?? `lane:${config.managerWindow}` };
        const view = queue.view(attempt);
        // Delivered (or the node cannot say: uncertain, which is never typed again). A row given up or cancelled is not
        // delivered: `attempt` is then the next one, and has no row yet.
        if (view?.state === "delivered" || view?.state === "uncertain" || queued?.retry === "session") return to;
        if (expired && queued) {
          if (!view && queued.commentTarget === "unbound") {
            queue.forget(attempt);                                         // no transport was selected
            return false;
          }
          // A send to the Manager's session cannot be withdrawn, and its answer was lost: past its day the thread says
          // it may have arrived, and the row is closed (the node cannot say).
          if (parseSessionLaneId(queued.commentTarget ?? "")) {
            queue.settleUnconfirmed(attempt);
            return "unconfirmed";
          }
          // Older queue entries can have a longer TTL. A missing fleet mirror, a busy node or a lost answer
          // does not establish that the node has given up. Keep following the exact attempt until it settles.
          const cancelled = await queue.cancel(attempt, true);
          // The fleet's "unknown" means it never stored the entry: not delivered, the row closed, no further cancel.
          if (!cancelled.ok && cancelled.problem === "unknown") {
            queue.forget(attempt);
            return false;
          }
          const settled = queue.view(attempt);
          if (settled?.state === "given_up") return false;
          if (settled?.state === "delivered" || settled?.state === "uncertain") return to;
          return "handed";
        }
        if (view) return "handed";
        if (!queue.on) { if (queued) return false; }                         // an earlier try is in doubt: wait for it
        else {
          if (expired) return false;
          const result = await queue.put({
            deliveryId: attempt, kind: "command", escalationId: null, ask: null, choice: null,
            endpointId, sessionId, requestId: id, queuedAt: createdAt,
            commentTarget: "unbound",
          }, text, ttlMs);
          if (!result.ok) return false;
          return result.view.state === "delivered" || result.view.state === "uncertain" ? to : "handed";
        }
      }
      // Past the outbox's day nothing is sent now: the thread says it was not delivered.
      if (expired) return false;
      const lane = worker ? cockpitLane(cockpitLaneId(worker.id))?.entry : namedManager();
      if (!lane || lane.offline || observation.conflicted(lane.id)) return false;
      if (worker && (lane.id !== worker.id || lane.name !== worker.name)) return false;
      if (directManagerId && lane.id !== directManagerId) return false;
      const firstDirectManager = !worker && !directManagerId;
      if (firstDirectManager) bindManager(lane.id);
      const session = parseSessionLaneId(lane.id);
      if (session) {
        const sent = await sessionLanes?.op(session.node, "session.send", { sessionId: session.sessionId, text }, { key: id });
        if (firstDirectManager && (!sent || (!sent.ok && sent.executed === "no"))) bindManager(null);
        return sent?.ok === true && { workerId: lane.id };
      }
      const result = await steering.sendComment(lane.id, lane.name, id, text, { endpointId, sessionId }, createdAt);
      if (firstDirectManager && !result.ok && !p.store.send(id)) bindManager(null);
      return result.ok || result.problem === "duplicate";
    },
    publish: event => { cockpitFeed.publish([event], { actor: OWNER_ID, audience: [OWNER_ID] }); },
    startDelivery: () => heldNow() ? null : flight.begin({ kind: "comments", id: "comment delivery" }),
  });
  // What the owner does with topic access, and what an invitee does to join (S9). The invitation's link is the pairing page with
  // the secret in the fragment, which a browser never sends to the hub, and the hub's fingerprint for the app to check.
  const topicAccess = new TopicAccess({
    store: p.store, work, door: access, now: clock, ownerName: () => ownerToOthers, ownerNameToOthers: () => ownerToOthers,
    link: secret => `${config.origin}/pair#t=${secret}&f=${identity.fingerprint}&i=1`,
  });
  // The cockpit's one command pipeline (ADR-0048): the answers it keeps are swept every hour, and past their day on each command.
  const cockpitCommands = new CockpitCommands({
    store: p.store, now: clock, sessions: sessionCommands, signin: p.signin ?? null,
    apiKeys: config.fleetSocket ? apiKeyFleet(new FleetClient(config.fleetSocket), principalSigner(identity)) : null,
    comments, feed: cockpitFeed, prefs: cockpitPrefs, work, rights, access: topicAccess,
    escalations, decisionLater, managerChat,
    laneChat: async (command, key) => {
      const id = command.threadId;
      const previous = (openLanes.get(id)?.chat ?? managerChat).replayLane(command, key);
      if (previous) return previous;
      const entry = threadLane(id);
      if (!entry || parseSessionLaneId(entry.id)) return null;
      const laneId = id.slice(5);
      const refused = () => {
        reread(id);
        return refuseUnread(p.store, laneId, command.retryMessageId);
      };
      const live = entry.offline || observation.conflicted(entry.id) ? null : await observation.currentSession(entry.id);
      // Check the owner's latest read after the await. A different device can open a newer page meanwhile.
      const current = threadLane(id);
      if (!current || parseSessionLaneId(current.id)) return null;
      const readSession = lastLaneRead(p.store, laneId, clock());
      const known = observation.session(current.id)?.sessionId;
      if (!readSession || (known && known !== readSession)) return refused();
      // An unavailable window only records a definite failure, even with no inventory after a restart.
      if (!current.offline && !observation.conflicted(current.id) && (!known || live !== readSession)) return refused();
      return laneChat(id, current, false, readSession);
    },
    laneAvailabilityChanged: () => accountsChanged(),
    lane: id => {
      const lane = cockpitLane(id);
      return lane ? { identity: lane.entry, lead: laneLead(lane.session, ownerToOthers), placeable: officeViews.placeable(lane.entry), node: lane.entry.node } : null;
    },
    held: heldNow, begin: item => flight.begin(item), ownerName: () => ownerToOthers,
    mayAct: caller => mayCommand(caller.session, clock(), access.policy()),
    log: line => log.info(line),
    commentsReady: () => {
      if (heldNow()) return false;
      flushHeldCommentReplies();
      return true;
    },
  });
  const commandSweep = setInterval(() => {
    try { cockpitCommands.sweep(); }
    catch (error) { log.error("could not sweep the stored cockpit commands", error); }
  }, 3_600_000).unref();
  const commentRetry = setInterval(() => {
    if (heldNow()) return;
    flushHeldCommentReplies();
    try { comments.refreshAnchors(); }
    catch (error) { log.error("could not refresh comment anchors", error); }
    void comments.flush();
  }, 1000).unref();
  // The session relay's sockets, a kind of their own: the cockpit feed's frames never reach them (R1b).
  type RelayConn = { ws: WebSocket; endpointId: string; close: (code: number, reason: string) => void };
  const relayConns = new Set<RelayConn>();
  // A device's cockpit sockets, the feed's and the relay's together.
  const cockpitSockets = (endpointId: string) => {
    let open = 0;
    for (const conn of cockpitConns) if (conn.endpointId === endpointId) open += 1;
    for (const conn of relayConns) if (conn.endpointId === endpointId) open += 1;
    return open;
  };
  // A refused cockpit upgrade answers as every cockpit route does (map R10, L12; R1b): the hub's Date, the contract
  // version and an ApiError of its status.
  const refuseCockpitUpgrade = (socket: Duplex, status: number, code: ErrorCode, detail: string, headers: string[] = []) => {
    const body = JSON.stringify(cockpitProblem(status, code, detail));
    socket.end([
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}`, `Date: ${new Date(clock()).toUTCString()}`, `cockpit-contract: ${COCKPIT_CONTRACT_VERSION}`, ...headers,
      "Content-Type: application/problem+json; charset=utf-8", "Cache-Control: no-store", `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close",
      "", body,
    ].join("\r\n"));
  };
  function readPulls(): PullsReadView {
    return pullsView(p.changes?.list() ?? [], observation.snapshot().workers);
  }

  const pullItems = () => new Map(readPulls().items.map(item => [item.id, JSON.stringify(redactFeed(item))]));
  let previousPulls = pullItems();
  function pullsChanged(): void {
    const next = pullItems();
    const ids = new Set([...previousPulls.keys(), ...next.keys()]);
    const changed = [...ids].filter(id => previousPulls.get(id) !== next.get(id));
    // A changed timestamp can move the same rendered item without changing any of its fields.
    if (changed.length === 0) {
      const priorOrder = [...previousPulls.keys()];
      changed.push(...[...next.keys()].filter((id, i) => id !== priorOrder[i]));
    }
    previousPulls = next;
    cockpitFeed.publish(changed.map(pullId => ({ type: "pull.changed", pullId })), { actor: OWNER_ID, audience: [OWNER_ID] });
  }
  const stopPulls = p.changes?.subscribe(pullsChanged);

  const stopCockpitRoster = observation.subscribe({
    events: (events) => {
      try {
        const id = namedManager()?.id ?? null;
        const session = id ? observation.session(id)?.sessionId ?? null : null;
        if (id !== previousManager || session !== previousWindowSession) managerChanged();
        previousManager = id;
        previousWindowSession = session;
        for (const { body } of events) {
          if (body.type === "WorkerAppeared") work.lanes.paneAppeared(body.worker.id);
        }
        if (stopAccountWatch && events.some(({ body }) => body.type === "WorkerAppeared" || body.type === "WorkerGone"
          || body.type === "WorkerOfflineChanged" || body.type === "WorkerRenamed")) accountsChanged();
        if (p.changes && events.some(({ body }) => body.type === "WorkerAppeared" || body.type === "WorkerGone" || body.type === "WorkerRenamed")) pullsChanged();
        const ids = sidebarWorkerIds(events).filter(id => !work.lanes.closed(cockpitLaneId(id)));
        if (ids.length === 0) return;
        cockpitFeed.lanes(ids, forWhom);
        // A lane's state is part of its topic's health: a reader who sees the topic and not its lanes hears the topic change.
        const topics = new Set<string>();
        for (const id of ids) {
          const topic = laneTopicOf(cockpitLaneId(id));
          if (topic !== null) topics.add(topic);
        }
        if (topics.size) cockpitFeed.publish([...topics].map(topicId => ({ type: "topic.changed" as const, topicId })), { actor: "", audience: forWhom });
      } catch (error) {
        log.error("cockpit feed failed", error);
      }
    },
    screen: () => {},
    messages: () => {},
    history: () => {},
    transcript: (id, messages) => {
      if (id === windowManager()) {
        if (!messages.length) return;
        managerChat.observe(messages);
        managerChanged();
      } else {
        const thread = "lane:" + cockpitLaneId(id);
        const open = activeLane(thread);
        if (open) {
          if (open.place.session === observation.session(id)?.sessionId) {
            open.chat.observe(messages);
            if (!open.opened && !open.chat.waitingForEcho) forget(thread, open);
          }
          // A replacement session needs a refresh too, but cannot settle the previous one's receipts.
          if (open.opened) threadsChanged(thread);
        }
      }
      const lane = observation.snapshot().workers.find(worker => worker.id === id);
      if (!lane) return;
      for (const message of messages) {
        if (message.author.kind === "agent" && message.kind === "text") ingestCommentText(id, lane.name, message.text, message.at, message.id);
      }
    },
    watchesAttachments: id => id === windowManager() || !!activeLane("lane:" + cockpitLaneId(id))?.opened,
    attachments: id => {
      if (id === windowManager()) managerChanged();
      else threadsChanged("lane:" + cockpitLaneId(id));
    },
    watching: windowManager,
  });

  server.on("upgrade", (req, socket, head) => {
    const deny = (code: number, text: string) => { socket.write(`HTTP/1.1 ${code} ${text}\r\n\r\n`); socket.destroy(); };
    socket.on("error", () => socket.destroy());
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://hub"); } catch { return deny(400, "Bad Request"); }   // e.g. "//[": a throw here would end the hub
    if (url.pathname === "/api/terminal" || url.pathname === "/api/desktop") {
      if (heldNow()) {
        const caller = access.authenticate(cookieValue(req, COOKIE), false);
        return caller && caller.person !== OWNER_ID ? deny(403, "Forbidden") : deny(503, "Service Unavailable");
      }
      return upgradeRemote(req, socket, head, url, deny);
    }
    if (url.pathname === "/api/cockpit/feed") {
      if (!proxyOk(req)) return deny(403, "Forbidden");
      const bearer = presentedBearer(req);
      const use = req.headers["x-morndo-background"] !== "1";
      const secret = bearer !== undefined ? bearer : (cookieValue(req, COOKIE) ?? "");
      const who = bearer !== undefined ? access.authenticate(bearer, use, !url.searchParams.has("as")) : access.authenticate(secret, use);
      if (!who) {
        const problem = JSON.stringify(cockpitProblem(401, "unauthorized", "Sign in again to open the cockpit."));
        socket.end(`HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(problem)}\r\nconnection: close\r\n\r\n${problem}`);
        return;
      }
      if (url.searchParams.has("as")) return deny(400, "Bad Request");
      if (bearer === undefined && req.headers.origin !== undefined && req.headers.origin !== config.origin) return deny(403, "Forbidden");
      if (cockpitSockets(who.endpoint.id) >= COCKPIT_SOCKETS_PER_DEVICE) return deny(429, "Too Many Requests");
      const raw = url.searchParams.get("after");
      const after = raw !== null && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      const epoch = url.searchParams.get("epoch");
      return wss.handleUpgrade(req, socket, head, ws => {
        const conn: CockpitConn = { ws, endpointId: who.endpoint.id, person: who.person, alive: true, stop: () => {} };
        const every = setInterval(() => {
          if (ws.readyState !== ws.OPEN) return;
          if (!access.authenticate(secret, false)) { ws.close(4401, "session ended"); return; }
          if (!conn.alive) { ws.terminate(); return; }
          conn.alive = false;
          ws.ping();
        }, cockpitPingMs);
        every.unref();
        conn.stop = () => clearInterval(every);
        cockpitConns.add(conn);
        const person = who.person;
        const hear = cockpitFeed.listen(person, frame => offerCockpitFrame(ws, JSON.stringify(redactFeed(frame))));
        const drop = () => {
          conn.stop();
          hear();
          cockpitConns.delete(conn);
          if (person === OWNER_ID && ![...cockpitConns].some(other => other.person === OWNER_ID)) stopAccountWatch?.();
        };
        ws.on("pong", () => { conn.alive = true; });
        ws.on("close", drop);
        ws.on("error", () => ws.terminate());
        ws.ping();
        try {
          const resumed = cockpitFeed.resume(after, epoch, person);
          if (resumed === "reset") offerCockpitFrame(ws, JSON.stringify({ type: "feed.reset" }));
          else for (const event of resumed) offerCockpitFrame(ws, JSON.stringify(redactFeed(event)));
        } catch { /* the socket is going away */ }
        if (person === OWNER_ID) startWatchingAccounts();
      });
    }
    // The session relay (ADR-0046; hub relay R1..R4, R1a..R1c). A bearer is the Mac's device token and needs no Origin;
    // a cookie needs this hub's Origin, and one with none is refused. A background upgrade keeps no session awake.
    if (url.pathname === "/api/cockpit/sessions") {
      if (!proxyOk(req)) return refuseCockpitUpgrade(socket, 403, "forbidden", "Open the cockpit through the hub's own address.");
      // A held hub takes the relay (H7: relay reads stay open): its reads and subscriptions go on, and a write frame
      // answers -32053 (session-relay.ts). A write forwarded before the hold is counted in flight below.
      const bearer = presentedBearer(req);
      const use = req.headers["x-morndo-background"] !== "1";
      const secret = bearer !== undefined ? bearer : (cookieValue(req, COOKIE) ?? "");
      const who = access.authenticate(secret, use, bearer !== undefined && !url.searchParams.has("as"));
      if (!who) return refuseCockpitUpgrade(socket, 401, "unauthorized", "Sign in again to open the cockpit.");
      if (url.searchParams.has("as")) return refuseCockpitUpgrade(socket, 400, "badRequest", "The hub has one principal and does not act as someone else.");
      if (bearer === undefined && req.headers.origin !== config.origin) return refuseCockpitUpgrade(socket, 403, "forbidden", "This request's Origin is not the hub.");
      if (cockpitSockets(who.endpoint.id) >= COCKPIT_SOCKETS_PER_DEVICE) return refuseCockpitUpgrade(socket, 429, "rateLimited", "This device has too many cockpit sockets open.");
      return relayWss.handleUpgrade(req, socket, head, ws => {
        const relay = relayCockpitSessions(ws, {
          lanes: sessionLanes, pingMs: cockpitPingMs, version: productStamp().version, held: heldNow,
          receiptForItem: (sessionId, item) => who.person === OWNER_ID && sessionLanes?.lane(sessionId)?.title === config.managerWindow
            ? managerChat.relayReceipt(item) : undefined,
          begin: method => flight.begin({ kind: "relay", id: method }),
          caller: {
            check: touch => access.authenticate(secret, touch),
            // S9: a member reaches the sessions of the lanes of the topics they hold all of, and no others.
            mayUse: (a, laneId) => {
              const id = cockpitLaneId(laneId);
              return !work.lanes.closed(id) && rights.mayWorkLane(a.person ?? OWNER_ID, id);
            },
            // R1c: the step-up rule POST /actions applies; terminal input also needs a passkey within the terminal's
            // window (AC9).
            mayAct: (a, terminal) => mayCommand(a.session, clock(), access.policy()) && (!terminal || clock() - a.session.verifiedAt < CONTROL_FRESHNESS_MS),
          },
        });
        const conn: RelayConn = { ws, endpointId: who.endpoint.id, close: (code, reason) => relay.close(code, reason) };
        relayConns.add(conn);
        ws.on("close", () => { relayConns.delete(conn); });
      });
    }
    if (url.pathname !== "/api/feed") return deny(404, "Not Found");
    if (!proxyOk(req) || !originOk(req)) return deny(403, "Forbidden");
    const cookie = cookieValue(req, COOKIE) ?? "";
    const a = access.authenticate(cookie);
    if (!a) return deny(401, "Unauthorized");
    if (a.person !== OWNER_ID) return deny(403, "Forbidden");
    wss.handleUpgrade(req, socket, head, ws => {
      const conn: Conn = { id: randomUUID(), ws, auth: a, cookie, watching: null, alive: true };
      conns.add(conn);
      // Transcript and screen views blank API-key shapes on the way out (ADR-0018 §6.2). The terminal socket does not.
      const send = (m: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(redactFeed(m))); };
      const sendHistory = (worker: string, messages = observation.history(worker)) => {
        const info = observation.session(worker);
        send({ t: "history", worker, messages, session: info ? { name: info.name, cwd: info.cwd, version: info.version } : null });
      };
      const unsubscribe = observation.subscribe({
        events: events => send({ t: "events", events: events.map(webFeedEvent) }),
        screen: (worker, text, at) => send({ t: "screen", worker, text, at }),
        messages: (worker, messages) => send({ t: "messages", worker, messages }),
        history: (worker, messages) => sendHistory(worker, messages),
        attachments: (worker, message, attachments) => send({ t: "attachments", worker, message, attachments }),
        // Whether the fleet answers, each time that changes (fleet core §7); the app shows "Fleet unavailable".
        fleet: status => send({ t: "fleet", available: status === "ok" }),
        watching: () => conn.watching,
      });
      // Each connection hears where every Decision stands for its own endpoint: "here" only for the device whose
      // request accepted it (seenBy), never the hub-level record.
      const unsubscribeBoard = escalations.subscribe(board => send({ t: "decisions", ...escalations.seenBy(conn.auth.endpoint.id, board) }));
      const unsubscribeTasks = p.board?.service.subscribe(b => send({ t: "board", ...b })) ?? (() => false);
      const unsubscribeUsage = p.usage?.subscribe(v => send({ t: "usage", ...v })) ?? (() => false);
      // Where this device's messages to the manager stand in the fleet's queue (fleet-clients §9.1): each change, by
      // request id; never another device's.
      const unsubscribeQueue = p.queue?.subscribe(c => {
        if (c.row.kind === "command" && c.row.endpointId === conn.auth.endpoint.id) send({ t: "deliveries", items: [queuedCommand(c.row, c.view)] });
      }) ?? (() => false);
      const unsubscribeJobs = p.jobs?.subscribe(v => send({ t: "jobs", ...v })) ?? (() => false);
      const unsubscribeAlerts = p.alerts?.subscribe(items => send({ t: "alerts", items })) ?? (() => false);
      // Older pages, one at a time per connection (fleet core §3.1): each waits for the one before it.
      let olderDone: Promise<void> = Promise.resolve();
      // Read marks and mute (phase D): every change, from any device, to every feed.
      const unsubscribeReading = p.reading?.subscribe(e => send(e)) ?? (() => false);
      // ws closes the socket itself on a bad frame (too big, invalid UTF-8, unknown opcode), then emits 'error';
      // without a listener that emit would end the hub. Logged without the payload.
      ws.on("error", e => log.warn(`feed socket: ${e.message}`));
      ws.on("pong", () => { conn.alive = true; });
      ws.on("close", () => { conns.delete(conn); unsubscribe(); unsubscribeBoard(); unsubscribeTasks(); unsubscribeUsage(); unsubscribeJobs(); unsubscribeAlerts(); unsubscribeQueue(); unsubscribeReading(); p.push?.notifications.left(conn.id); p.presence?.left(conn.id); });
      // Every frame is decoded (ADR-0008, A2): malformed closes with 1003, a type this hub doesn't know is ignored.
      ws.on("message", raw => {
        if (!buckets.feedFrames.take(conn.id).ok) return ws.close(1008, "too many messages");
        const d = decode(ClientFeedFrames, raw);
        if (d.kind === "malformed") return ws.close(1003, "bad message");
        if (d.kind === "unknown") return;
        const m = d.frame;
        // A frame's own work can throw (read marks, mute and seen links write to the database, which can be busy): the
        // connection closes and the app reconnects, never an uncaught exception that ends the hub (whole-branch review L5).
        try { onFeedFrame(m); }
        catch (e) { log.error(`feed socket: a ${m.t} frame failed, closing`, e); ws.close(1011, "internal error"); }
      });
      // What the read models of catch-up, the chat list and the digest read: the roster, each history, the marks, mute.
      const feedSources = () => ({
        workers: () => observation.snapshot().workers.map(w => ({ id: w.id as string, name: w.name })),
        history: (id: string) => observation.history(id, CONVERSATION_CAP),
        reads: () => p.reading?.state().reads ?? {},
        muted: () => p.reading?.state().muted ?? [],
      });
      const onFeedFrame = (m: FrameOf<typeof ClientFeedFrames>) => {
        switch (m.t) {
          case "hello": {
            const r = m.epoch !== undefined && m.cursor !== undefined ? observation.feed.since(m.epoch, m.cursor) : { kind: "resync" as const };
            if (r.kind === "events") send({ t: "events", events: r.events.map(webFeedEvent), caughtUp: true });
            else {
              const { workers, ...snapshot } = observation.snapshot();
              send({ t: "snapshot", ...snapshot, workers: workers.map(webWorker) });
            }
            send({ t: "fleet", available: observation.fleet() === "ok" });   // a resumed feed may have missed a change
            send({ t: "decisions", ...escalations.seenBy(conn.auth.endpoint.id) });
            if (p.board) send({ t: "board", ...p.board.service.view() });   // ADR-0015: whole, after every hello
            if (p.usage) send({ t: "usage", ...p.usage.view() });           // ADR-0016: every account, after every hello
            p.usage?.look();                                                // S5 (AT-45): somebody is looking — mark the demand
            if (p.queue) send({ t: "deliveries", items: p.queue.commandsOf(conn.auth.endpoint.id) });   // all of the last day
            send({ t: "manager", queue: steering.managerQueue });           // whether a message waits for it while it has no window
            if (p.alerts) send({ t: "alerts", ...p.alerts.view() });        // the fleet's latest alerts, after every hello
            if (p.jobs) send({ t: "jobs", ...p.jobs.view() });               // the fleet mirror, after every hello
            if (p.reading) send(p.reading.state());           // all marks and mutes: they may have moved while away
            if (p.reading) send({ t: "caught_up", at: p.reading.caughtUpAt() });   // ADR-0009, C7
            for (const l of access.unseenLinks(conn.auth.endpoint.id)) send({ t: "linked", ...l });   // AC13, while away
            if (m.layout && p.presence) p.presence.hello(conn.id, conn.auth.endpoint.id, m.layout);
            if (p.presence) send({ t: "presence", elsewhere: p.presence.elsewhere(conn.auth.endpoint.id, conn.id) });   // ADR-0011, H4
            break;
          }
          case "read":
            p.reading?.read(m.conversation, m.at);
            break;
          case "mute":
            p.reading?.mute(m.conversation, m.muted);
            break;
          case "linked_seen":
            access.seeLinks(conn.auth.endpoint.id, m.at);
            break;
          case "older": {
            // Read from the transcript, which may be on another node: async, so outside this handler's try. A page that
            // fails is answered as missing (the app says it couldn't load it), and nothing here may reject unhandled:
            // exitOnCrash would end the hub (ADR-0008, A5).
            const { worker, before } = m;
            olderDone = olderDone
              .then(() => observation.older(worker, before))
              .catch((e: unknown): OlderResult => {
                log.warn(`feed socket: older page of ${worker} failed`, e);
                return { messages: [], done: false, missing: true };
              })
              .then(page => send({ t: "older", worker, before, messages: page.messages, done: page.done, ...(page.missing ? { missing: true } : {}) }))
              .catch((e: unknown) => { log.error("feed socket: answering an older page failed, closing", e); ws.close(1011, "internal error"); });
            break;
          }
          case "details": {
            const info = observation.session(m.worker);
            send({ t: "details", worker: m.worker, session: info ? { name: info.name, cwd: info.cwd, version: info.version } : null });
            break;
          }
          case "watch": {
            conn.watching = null;
            const { worker } = m;
            if (worker === null) break;
            // A session lane has no pane this feed can show. Every other well-formed pane id is watched, and its
            // history goes out at once, empty when this hub does not know the pane.
            if (isSessionLaneId(worker)) {
              send({ t: "watch.unavailable", worker });
              break;
            }
            conn.watching = worker;
            const text = observation.screen(worker);
            if (text !== undefined) send({ t: "screen", worker, text, at: Date.now() });
            sendHistory(worker);
            break;
          }
          // Catch-up (ADR-0009): what is new since the Read marks, for every conversation or the one asked for (C5);
          // and the end of a run (C7). Neither moves a mark or touches an Escalation (C6).
          case "catchup": {
            const conversations = catchUp(feedSources(), m.worker);
            send({ t: "catchup", ...(m.worker ? { only: m.worker } : {}), conversations });
            break;
          }
          case "caught_up":
            p.reading?.caughtUp(m.at);
            break;
          case "ping":
            send({ t: "pong", n: m.n });                     // the app's liveness check (ADR-0008, phase B)
            break;
          case "visible":
            p.push?.notifications.attending(conn.id, m.v);   // N3: while he is attending on a device, no push goes
            p.presence?.attending(conn.id, conn.auth.endpoint.id, m.v);   // H4: when he was last active on this device
            break;
          // ADR-0011: the chat list (H1), the digest since he left (H5), and when he was last active elsewhere (H4).
          // Read only, as catch-up: no mark moves, no Escalation is touched.
          case "chats":
            send({ t: "chats", chats: chats(feedSources()) });
            break;
          case "digest":
            send({ t: "digest", since: m.since, conversations: digest(feedSources(), m.since) });
            break;
          case "presence":
            send({ t: "presence", elsewhere: p.presence?.elsewhere(conn.auth.endpoint.id, conn.id) ?? null });
            break;
          default:
            unreachable(m);
        }
      };
    });
  });

  // ---- watching and controlling a worker's terminal or the desktop (AC9), each on its own WebSocket
  const remoteWss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  type RemoteConn = { ws: WebSocket; viewer: Viewer; cookie: string; lapsed: boolean; alive: boolean; stop: () => void };
  const remoteConns = new Set<RemoteConn>();
  // `use`: the principal acted on this connection (terminal keys), as opposed to the hub's own sweep (AC5 idle).
  const holds = (c: RemoteConn, use = true) => {
    const h = remote.holds(c.viewer, access.authenticate(c.cookie, use));
    if (h === "ended") c.ws.close(4401, "session ended");
    else if (h === "lapsed") { c.lapsed = true; c.ws.close(4403, "control lapsed"); }
    return h === "ok";
  };

  function upgradeRemote(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer, url: URL, deny: (code: number, text: string) => void) {
    if (!proxyOk(req) || !originOk(req)) return deny(403, "Forbidden");
    const cookie = cookieValue(req, COOKIE) ?? "";
    const a = access.authenticate(cookie);
    if (!a) return deny(401, "Unauthorized");
    if (a.person !== OWNER_ID) return deny(403, "Forbidden");
    const control = url.searchParams.get("control") === "1";
    const target = url.pathname === "/api/desktop" ? { kind: "desktop" as const } : { kind: "terminal" as const, workerId: url.searchParams.get("pane") ?? "" };
    const r = remote.open(a, target, control);
    if (!r.ok) return deny(r.refused === "step_up" ? 403 : r.refused === "ended" ? 401 : 404, r.refused);
    remoteWss.handleUpgrade(req, socket, head, ws => {
      const conn: RemoteConn = { ws, viewer: r.viewer, cookie, lapsed: false, alive: true, stop: () => {} };
      remoteConns.add(conn);
      ws.on("pong", () => { conn.alive = true; });
      // Anything the browser sends proves it's there too: a pong can wait behind megabytes of desktop frames on a slow
      // link (review L5).
      ws.on("message", () => { conn.alive = true; });
      ws.on("error", e => log.warn(`${target.kind} socket: ${e.message}`));   // as on the feed: ws closes it itself
      ws.on("close", () => { remoteConns.delete(conn); conn.stop(); remote.closed(conn.viewer, conn.lapsed ? "lapsed" : "released"); });
      const desktop = remote.desktop();
      if (target.kind === "desktop" && desktop) void bridgeDesktop(ws, desktop, control, why => { if (why !== "browser left") log.warn(`desktop: ${why}`); }, use => holds(conn, use));
      else if (target.kind === "terminal") conn.stop = streamTerminal(conn, target.workerId);
    });
  }

  // Frames of one pane while it changes (polled every 80 ms, sent only when different); keys only under control.
  // While its frames are unavailable (its fleet node offline or slow, the fleet unreachable), the view asks less often:
  // 160 ms after the first such answer, twice as long after each one more, at most every 2 s; the first frame that comes
  // back puts it back to every tick at once, and keys typed through ask at once too (the follow-up to final review M5:
  // an open view asked an offline node every 80 ms).
  function streamTerminal(conn: RemoteConn, pane: string): () => void {
    const { ws } = conn;
    let last = "";
    let busy = false;
    let stopped = false;
    let backoff = 0;                                         // ms between asks while unavailable; 0: every tick
    let askAt = 0;                                           // performance.now() before which a tick doesn't ask
    const send = (m: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
    // Both run outside any caller that would catch: a throw here would be an unhandled rejection, which ends the hub
    // (ADR-0008, A5). A failed frame closes this connection (1011); failed keys are reported on it. A frame that is only
    // unavailable for now (a fleet node offline or slow, the fleet unreachable) keeps it open; a pane gone closes it (4404).
    const tick = async (now = false) => {
      if (busy || stopped) return;
      if (!now && performance.now() < askAt) return;      // backing off: its node couldn't answer a moment ago
      busy = true;
      try {
        const f = await remote.terminal.frame(pane);
        if (f === "unavailable") {                         // its node can't answer now: kept open, asked again later (M5)
          backoff = Math.min(backoff === 0 ? FRAME_POLL_MS * 2 : backoff * 2, FRAME_BACKOFF_MAX_MS);
          askAt = performance.now() + backoff;
          return;
        }
        backoff = 0;
        askAt = 0;
        if (!f) { ws.close(4404, "pane gone"); return; }
        const json = JSON.stringify(f);
        if (json !== last) { last = json; send({ t: "frame", ...f }); }
      } catch (e) {
        log.warn(`terminal ${pane}: frame failed, closing`, e);
        stopped = true;
        ws.close(1011, "terminal unavailable");
      } finally { busy = false; }
    };
    const onKeys = async (raw: unknown) => {
      const d = decode(ClientTerminalFrames, raw);
      if (d.kind === "malformed") return ws.close(1003, "bad message");
      if (d.kind === "unknown") return;
      const m = d.frame;
      if (!conn.viewer.grant) return ws.close(4403, "keys need control");
      if (!holds(conn)) return;
      // "uncertain": the node may have typed them (the connection dropped while they were out), so the app says "may have
      // been typed", never "refused" (fleet core §3.1); keystrokes are never retried.
      let typed: boolean | "uncertain" = false;
      try { typed = await remote.terminal.keys(pane, m.data); }
      catch (e) { log.warn(`terminal ${pane}: keys failed`, e); }
      if (typed === "uncertain") send({ t: "error", error: "keys_uncertain" });
      else if (!typed) send({ t: "error", error: "keys_refused" });
      setTimeout(() => void tick(typed === true), 25);
    };
    send({ t: "mode", control: conn.viewer.grant !== null });
    void tick();
    const timer = setInterval(() => void tick(), FRAME_POLL_MS);
    // One key message at a time, in the order they came: each is its own tmux command, and two at once land out of
    // order on a busy machine ("echo" typed as "ehco", seen on 2 CPUs).
    let keysDone: Promise<void> = Promise.resolve();
    ws.on("message", raw => {
      keysDone = keysDone.then(() => onKeys(raw)).catch((e: unknown) => { log.error(`terminal ${pane}: message handler failed`, e); ws.close(1011, "internal error"); });
    });
    return () => { stopped = true; clearInterval(timer); };
  }
  const remoteSweep = setInterval(() => { for (const c of remoteConns) holds(c, false); }, 5000);

  // Heartbeat, and re-check each connection's session so expiry and revocation from the console also cut it. Every
  // socket is pinged, the terminal's and the desktop's too (ADR-0008, phase B): one that didn't answer the previous
  // ping is gone (a phone that slept, a dropped network) and is terminated rather than streamed into.
  const sweep = setInterval(() => {
    try { p.store.expirePendingAppLinks(clock()); }
    catch (error) { log.error("could not expire pending Mac links", error); }
    for (const c of conns) {
      if (!access.authenticate(c.cookie, false)) { c.ws.close(4401, "session ended"); continue; }
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
    for (const c of remoteConns) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }, p.heartbeatMs ?? 15_000);
  // AC13: a device added from an Endpoint or a Link request: every live feed is told.
  access.onLinked(e => { for (const c of conns) if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(redactFeed({ t: "linked", ...e }))); });
  access.onRevoked(id => {
    for (const c of conns) if (c.auth.endpoint.id === id) c.ws.close(4401, "device revoked");
    for (const c of cockpitConns) if (c.endpointId === id) c.ws.close(4401, "device revoked");
    for (const c of relayConns) if (c.endpointId === id) c.close(4401, "device revoked");
    for (const c of remoteConns) holds(c, false);           // AC4: its terminal and desktop connections end too
  });

  const outsidePass = () => {
    void p.outsideInbox?.tick(() => {
      if (draining || watch.refresh().kind === "held") return null;
      return flight.begin({ kind: "outside", id: "outside digest" });
    }).catch((e: unknown) => log.error("outside: the pass failed", e));
  };
  const outsideTimer = p.outsideInbox ? setInterval(outsidePass, OUTSIDE_PASS_MS).unref() : undefined;
  outsidePass();

  const listening = new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const ready = Promise.all([listening, sessionsReady]).then(() => undefined);
  server.listen(config.port, "127.0.0.1");
  void sessionsReady.then(() => { if (!draining) return tickBriefs(); }).catch(() => {});
  return {
    server,
    ready,
    flight,
    startBriefSchedule: () => { briefClockStarted = true; void tickBriefs(); },
    idle: (timeoutMs = 10_000) => { draining = true; return flight.idle(timeoutMs); },
    close: () => new Promise<void>(resolve => {
      draining = true;
      const stopped = stopRelay?.();
      watch.stop();
      clearInterval(outsideTimer);
      clearInterval(pageSweep);
      stopCockpitRoster();
      stopPulls?.();
      stopManagerQueue?.();
      managerChat.stop();
      for (const [id, open] of openLanes) forget(id, open);
      if (managerChange) clearImmediate(managerChange);
      cockpitDecisions.stop();
      decisionLater.stop();
      briefClockStarted = false;
      clearInterval(briefTimer);
      clearTimeout(briefBoundary);
      stopAccountWatch?.();
      stopLaneTasks?.();
      clearInterval(commentRetry);
      clearInterval(topicSweep);
      clearInterval(peopleSweep);
      clearInterval(commandSweep);
      clearInterval(sweep); clearInterval(remoteSweep);
      for (const c of conns) c.ws.terminate();
      for (const c of cockpitConns) { c.stop(); c.ws.terminate(); }
      cockpitConns.clear();
      for (const c of relayConns) c.ws.terminate();
      relayConns.clear();
      for (const c of remoteConns) c.ws.terminate();
      sessionLanes?.stop();
      wss.close(); relayWss.close(); remoteWss.close(); server.close(() => { void Promise.all([comments.close(), stopped, p.outsideInbox?.idle()]).then(() => resolve()); });
      // close() alone waits for a connection that hasn't sent its request yet (a browser's preconnect) until Node's
      // 60 s header timeout, so stopping the service hung a minute; at shutdown every connection goes
      // (https://nodejs.org/api/http.html#servercloseallconnections, Node 18.2+).
      server.closeAllConnections();
    }),
  };
}

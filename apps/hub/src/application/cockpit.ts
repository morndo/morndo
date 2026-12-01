// Cockpit views from the hub's own records. The router only chooses a route and sends what these return.
import { createHash } from "node:crypto";
import type {
  ApiError, BriefView, DecisionQueueView, ErrorCode, LaneSession, LaneState, LaneView, ModelsView, SidebarView, SkillsView, WorkspaceView,
} from "@morndo/cockpit-api";
import type { RosterEntry } from "@morndo/domain";
import type { SessionLaneListing } from "./ports.ts";

// The schema's x-contract-version. The cockpit tests compare an answer with the package. This process does not read the schema file.
export const COCKPIT_CONTRACT_VERSION = "1.7.0";

const ID_MAX = 200;
const HASH_HEX = 8;

// Lowercased, every character outside the cockpit id alphabet becomes a dash, then a short hash of the
// original worker id. The hash keeps two worker ids apart when their slugs match, and the hash stays on
// the end so a very long worker id still fits in 200 characters.
export function cockpitLaneId(workerId: string): string {
  const slug = workerId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  const hash = createHash("sha256").update(workerId).digest("hex").slice(0, HASH_HEX);
  const tail = `-${hash}`;
  const head = (slug.length > 0 ? slug : "l").slice(0, ID_MAX - tail.length).replace(/^-+/, "") || "l";
  return `${head}${tail}`;
}

// The roster only. Offline wins over an open ask, and an open ask wins over a working pane.
export function stateWord(lane: { offline: boolean; needsYou: boolean; state: "active" | "quiet" }): "offline" | "needs you" | "working" | "idle" {
  if (lane.offline) return "offline";
  if (lane.needsYou) return "needs you";
  if (lane.state === "active") return "working";
  return "idle";
}

export function laneState(lane: { offline: boolean; needsYou: boolean; state: "active" | "quiet" }): LaneState {
  if (lane.offline) return "parked";
  // "warn" is the waiting mark the Mac app draws. "next" is "Up next", which that mark is not.
  if (lane.needsYou) return "warn";
  if (lane.state === "active") return "ok";
  return "idle";
}

export function lede(openAsks: number): string {
  if (!Number.isInteger(openAsks) || openAsks <= 0) return "Nothing waits for you in Morndo on the web.";
  if (openAsks === 1) return "1 question waits for you in Morndo on the web.";
  return `${openAsks} questions wait for you in Morndo on the web.`;
}

export function openAskCount(items: readonly { status: string }[]): number {
  let n = 0;
  for (const item of items) if (item.status === "open") n += 1;
  return n;
}

export function officeNameOf(configured: string | null, host: string): string {
  const name = configured?.trim() ?? "";
  return name.length > 0 ? name : host;
}

// The principal's name on the workspace. The configured office name, or You when none is set. Never the host name.
export function principalName(configured: string | null): string {
  const name = configured?.trim() ?? "";
  return name.length > 0 ? name : "You";
}

// The time_zone setting, or UTC when it is missing or blank.
export function timeZoneOf(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "UTC";
}

const TITLES: Record<ErrorCode, string> = {
  badRequest: "Bad request",
  notFound: "Not found",
  forbidden: "Forbidden",
  conflict: "Conflict",
  limitReached: "Limit reached",
  skillDisabled: "Skill disabled",
  unsupportedMediaType: "Unsupported media type",
  payloadTooLarge: "Payload too large",
  methodNotAllowed: "Method not allowed",
  internal: "Internal error",
  idempotencyKeyReused: "Idempotency key reused",
  rateLimited: "Too many requests",
  unauthorized: "Unauthorized",
  step_up_required: "Step up required",
  unavailable: "Unavailable",
};

export function cockpitErrorCode(status: number): ErrorCode {
  if (status === 400) return "badRequest";
  if (status === 404) return "notFound";
  if (status === 405) return "methodNotAllowed";
  if (status === 409) return "conflict";
  if (status === 429) return "rateLimited";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 503) return "unavailable";
  return "internal";
}

export function cockpitProblem(status: number, code: ErrorCode, detail: string): ApiError {
  return {
    type: `urn:morndo:cockpit:problem:${code}`,
    title: status === 401 ? "Unauthorized" : TITLES[code],
    status,
    detail,
    code,
    errors: [],
  };
}

/** The person id of the hub's owner, the one person until members come. */
export const OWNER_ID = "owner";

export function owner(name: string) {
  return {
    id: OWNER_ID,
    name,
    shortName: "You",
    kind: "person" as const,
    avatar: null,
    role: null,
    state: null,
    word: null,
    text: null,
    skill: null,
    engine: null,
    record: null,
  };
}

// A Claude Code lane is led by the agent. A PTY lane and a tmux lane stay the owner's.
function claudeAgent() {
  return {
    id: "claude",
    name: "Claude",
    shortName: "Claude",
    kind: "agent" as const,
    avatar: null,
    role: null,
    state: null,
    word: null,
    text: null,
    skill: null,
    engine: "Claude Code",
    record: null,
  };
}

function leadOf(session: SessionLaneListing | null, ownerName: string) {
  return leadForEngine(session?.engine ?? null, ownerName);
}

/** Who leads a lane that runs on this engine: Claude on a Claude Code lane, the owner on a terminal or a window. */
export function leadForEngine(engine: "claude" | "pty" | null, ownerName: string) {
  return engine === "claude" ? claudeAgent() : owner(ownerName);
}

// Ink is the contract's default theme. Glass is unset, so the ink default is 25.
const INK = { id: "ink" as const, name: "Ink", strength: 0, glass: null, effectiveGlass: 25 };

export function workspaceView(input: { officeName: string; ownerName: string; timezone: string }): WorkspaceView {
  return {
    contractVersion: COCKPIT_CONTRACT_VERSION,
    chatMode: "floating",
    timezone: input.timezone,
    layout: { sidebarWidth: 280, chatWidth: 400 },
    me: owner(input.ownerName),
    module: { id: "dev", name: "Development", icon: "dev", kindWord: "dev" },
    modules: [{ id: "dev", name: "Development", summary: "Lanes on this machine.", here: true }],
    workspace: { id: "office", name: input.officeName, theme: INK },
  };
}

// The manager has its own row. Its tmux window is not another lane under that row.
export function sidebarView(
  lanes: readonly RosterEntry[], managerWindow = "manager", sessionOf: (id: string) => SessionLaneListing | null = () => null,
): SidebarView {
  // The Manager is the one lane named so. Two claimants (a conflict) say nothing: which one is the Manager can't be told.
  const named = lanes.filter(lane => lane.name === managerWindow);
  const only = named.length === 1 ? named[0] : undefined;
  const manager = only === undefined ? {} : { manager: { laneId: cockpitLaneId(only.id), kind: sessionOf(only.id) === null ? "window" as const : "session" as const } };
  return {
    kindWord: "dev",
    pinLimit: 0,
    groups: [],
    pins: [],
    pinnable: [],
    ...manager,
    managerLanes: lanes.filter(lane => lane.name !== managerWindow).map(lane => ({
      id: cockpitLaneId(lane.id),
      title: lane.name,
      state: laneState(lane),
      stateWord: stateWord(lane),
      leadName: sessionOf(lane.id)?.engine === "claude" ? "Claude" : "You",
      fresh: false,
    })),
  };
}

function stamp(ms: number): string {
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

function laneSession(session: SessionLaneListing): LaneSession {
  return { engine: session.engine, host: session.host, sessionId: session.sessionId, state: session.state };
}

// A tmux lane has no session record, so session is null. A session lane that needs you waits for the principal.
export function laneView(lane: RosterEntry, ownerName: string, session: SessionLaneListing | null = null): LaneView {
  const lead = leadOf(session, ownerName);
  return {
    id: cockpitLaneId(lane.id),
    title: lane.name,
    state: laneState(lane),
    stateWord: stateWord(lane),
    lead,
    leadName: lead.shortName,
    session: session === null ? null : laneSession(session),
    topicId: null,
    decisionId: null,
    model: null,
    groupId: null,
    scheduleId: null,
    attachment: null,
    tries: null,
    waitsFor: session !== null && lane.needsYou ? owner(ownerName) : null,
    handover: null,
    reminder: null,
    after: null,
    afterNext: null,
    afterNextAt: null,
    next: null,
    nextAt: null,
    closedAt: null,
    approveLabel: null,
    ask: null,
    delay: null,
    recommendation: null,
    short: null,
    shortAfter: null,
    yours: null,
    waitsOnResource: null,
    acts: [],
    steps: [],
    checks: [],
    crew: [],
    made: [],
    thumbs: [],
    asked: "",
    doneNote: "",
    status: "",
    chain: false,
    fresh: false,
    standing: { headline: "", detail: "" },
    askedMeta: { source: "", note: null },
    openedAt: stamp(lane.changedAt),
  };
}

const NO_ARTWORK = { src: "", glass: "", position: "", index: 0, total: 0, title: "", manner: "", alt: "", credit: "" };

// Asks are counted in the lede. They are not decisions, so the decide list stays empty.
// The hub has no brief clock, so the three timestamps are this moment.
export function briefView(openAsks: number, now: number): BriefView {
  const at = stamp(now);
  return {
    lede: lede(openAsks),
    decisions: [],
    openCount: 0,
    minutes: 0,
    topics: [],
    overnight: [],
    burns: [],
    settledBurns: [],
    sharedTopics: [],
    spend: null,
    edition: null,
    inWorks: null,
    burnsSub: null,
    drafts: { count: 0, text: "", detail: "" },
    title: "",
    cadence: "",
    artwork: NO_ARTWORK,
    at,
    nextBriefAt: at,
    overnightSinceAt: at,
  };
}

export function decisionsView(): DecisionQueueView {
  return { items: [], open: 0, total: 0 };
}

export function modelsView(): ModelsView {
  return { items: [] };
}

export function skillsView(): SkillsView {
  return { intro: "", builtIn: 0, skills: [], connections: [], connected: 0, guardrails: [], rulesNote: null };
}

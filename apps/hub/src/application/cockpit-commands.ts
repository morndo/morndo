import { isLetterApproval } from "@morndo/domain";
import { isManagerThread, type ManagerChat } from "./manager-chat.ts";
// The cockpit's one command pipeline (H2, ADR-0048). Every command goes through the same steps, in this order, so no command
// built later can skip one: validate the body against the contract, the update hold, the passkey window, a command the
// hub does not carry out yet, rights, idempotency (the answer kept for this person's key), the effect, the frames it
// published, the answer. The answer is stored with the key in the same step, so a repeat of the key gets it.
// - A command that acts on work, people or an outside system needs a fresh passkey. A reader's own view state (their
//   preferences, pins, recent pages, last-seen marks, "since" lines, module) needs a valid session only (H5).
// - The comment commands keep their own stored table and are the owner's (H3): they are routed from here, after the same
//   validation, hold and passkey steps.
// - The frames a command published are the answer's `events`: the ones its caller may see, with the sequence numbers the
//   feed gave them (H4).
// - Rights (S9, H21): each command meets the rights table (packages/domain/src/rights.ts) before anything is looked up or done:
//   a topic or lane the caller has no role on is not found (404), one they may read and not use is forbidden (403). A stored
//   answer is asked again under the caller's rights of now before it is replayed (H3).
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Command, CommandResult, ErrorCode, FeedEvent, FieldError, InvitationLink, ModuleId, Receipt } from "@morndo/cockpit-api";
import { rightFor, type Choice, type RightsVerdict, type TopicRole } from "@morndo/domain";
import { commandErrors, isCommentCommand, type CommentCommand } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import type { Authenticated } from "./access-service.ts";
import { CommandStore, type CommandRow } from "./command-store.ts";
import type { CockpitComments } from "./cockpit-comments.ts";
import type { Staged } from "./cockpit-feed.ts";
import { CockpitPrefs, PREFS_COMMANDS, type PrefsCommand } from "./cockpit-prefs.ts";
import { CockpitRights } from "./cockpit-rights.ts";
import { isSignInCommand, runSignIn, type SignInCommand } from "./cockpit-signin.ts";
import { API_KEY_FRESH, API_KEY_OWNER, apiKeyPasskeyFresh, isApiKeyCommand, runApiKey, type ApiKeyCommand, type ApiKeyFleet } from "./api-keys.ts";
import { cockpitKey, laneTitle, type Placed, type PlacedState, type SessionCommands } from "./session-commands.ts";
import type { SignInService } from "./signin-service.ts";
import type { TopicAccess } from "./topic-access.ts";
import type { EscalationService } from "./escalation-service.ts";
import { memberActor } from "./cockpit-views/actors.ts";
import { laterEvents } from "@morndo/cockpit-api";
import type { DecisionLater } from "./decision-later.ts";
import { askForDecision, recommendedOption } from "./cockpit-views/decisions.ts";
import { cockpitLaneId, cockpitProblem, leadForEngine, owner, OWNER_ID } from "./cockpit.ts";
import { hubTimeZone } from "./time-zone.ts";
import type { CockpitFeed, NewEvent } from "./cockpit-feed.ts";
import type { LaneIdentity } from "./lane-records.ts";
import type { RecordInput } from "./record-store.ts";
import { WorkModel, placementEvents } from "./work-model.ts";

/** Who asks: the device's session, its endpoint, and the person it speaks for (the owner, until members come). */
export type Caller = Authenticated & { person: string };
/** What the route writes: a status and a body (a CommandResult, or an ApiError), and any header the answer carries. */
export type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type LocalEffect = { ok: true; events: NewEvent[]; laneId?: string; invitation?: InvitationLink } | { ok: false; status: number; code: ErrorCode; detail: string };
type Filing = { module: ModuleId; topic: string | null; lead: Receipt["lead"]; asked: string };

const updateHold = (): Answer => ({
  ...problem(503, "unavailable", "The hub is updating. Send the same request again in a second."),
  headers: { "Retry-After": "1" },
});

// A reader's own view state: a valid session is enough, no fresh passkey (H5). So is accepting one's own invitation: the passkey
// that paired the device is the person's, and a pairing carries no step-up credit (AC12) for the invitee to have.
const VIEW_STATE = new Set(["prefs.set", "pin.add", "pin.remove", "pin.move", "recent.visit", "topic.seen", "since.edit", "module.switch", "access.accept", "decision.later", "decision.bringBack"]);
// Topic access (S9): the owner's four commands, and the invitee's one.
const ACCESS_COMMANDS = new Set(["access.set", "access.invite", "access.revoke", "access.accept"]);
// The fleet's lane commands. Sign-in, comments, topic access and a reader's own state have their own effects below.
const SESSION_COMMANDS = new Set(["lane.file", "lane.act", "lane.undoFile"]);
const DECISION_COMMANDS = new Set(["decision.approve", "decision.choose", "decision.decline", "decision.change", "decision.undo"]);
type DecisionCommand = Extract<Command, { type: "decision.approve" | "decision.choose" | "decision.decline" | "decision.change" | "decision.undo" }>;
const isDecisionCommand = (command: Command): command is DecisionCommand => DECISION_COMMANDS.has(command.type);
type LaterCommand = Extract<Command, { type: "decision.later" | "decision.bringBack" }>;
const STALE_DECISION = "That question changed. Read it again.";
const SWEEP_EVERY_MS = 60_000;

const problem = (status: number, code: ErrorCode, detail: string, errors: FieldError[] = []): Answer => ({ status, body: { ...cockpitProblem(status, code, detail), errors } });
// The longest Idempotency-Key the contract allows (the header's maxLength in cockpit.openapi.json).
const KEY_MAX = 200;
const reused = () => problem(409, "idempotencyKeyReused", "This Idempotency-Key was used for another command.");

function withoutSignInLink(result: CommandResult): CommandResult {
  return result.signIn ? { ...result, signIn: { ...result.signIn, link: null, userCode: null } } : result;
}

// What is allowed in a command, by type: the schema's own list, read once, to name a field the contract does not have.
let fields: Map<string, Set<string>> | null = null;
function fieldsOf(type: string): Set<string> | null {
  try {
    if (fields === null) {
      const root = dirname(createRequire(import.meta.url).resolve("@morndo/cockpit-api"));
      const schema = JSON.parse(readFileSync(join(root, "../schema/cockpit.schema.json"), "utf8")) as { $defs?: { Command?: { oneOf?: { properties?: Record<string, { const?: unknown }> }[] } } };
      fields = new Map();
      for (const variant of schema.$defs?.Command?.oneOf ?? []) {
        const name = variant.properties?.type?.const;
        if (typeof name === "string") fields.set(name, new Set(Object.keys(variant.properties ?? {})));
      }
    }
    return fields.get(type) ?? null;
  } catch {
    return null;
  }
}

function fieldErrors(body: unknown, messages: readonly string[]): FieldError[] {
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const known = typeof record.type === "string" ? fieldsOf(record.type) : null;
  const out: FieldError[] = [];
  for (const text of messages) {
    if (text === "must NOT have additional properties" && known) {
      const unknown = Object.keys(record).filter(name => !known.has(name));
      if (unknown.length > 0) { for (const name of unknown) out.push({ path: `/${name}`, message: "is not a field of this command" }); continue; }
    }
    const at = /^(\/\S*) (.*)$/.exec(text);
    out.push(at ? { path: at[1] ?? "", message: at[2] ?? text } : { path: "", message: text });
  }
  return out;
}

/** The body against the contract's Command (the variant its `type` names): a command, or the fields that are wrong, by JSON Pointer. */
export function validateCommand(body: unknown): { ok: true; value: Command } | { ok: false; errors: FieldError[] } {
  const messages = commandErrors(body);
  if (messages.length === 0) return { ok: true, value: body as Command };
  return { ok: false, errors: fieldErrors(body, messages) };
}

export type CockpitCommandsOptions = {
  store: Store;
  now: () => number;
  /** Null when the hub has no fleet: a lane command is then refused as having no session host. */
  sessions: SessionCommands | null;
  escalations?: Pick<EscalationService, "board" | "answer" | "takeBack"> & Partial<Pick<EscalationService, "poll">>;
  decisionLater?: DecisionLater;
  managerChat?: Pick<ManagerChat, "send">;
  laneChat?: (command: Extract<Command, { type: "message.send" }>, key: string | null) => Promise<ManagerChat | Answer | null>;
  signin?: SignInService | null;
  /** Null when the hub has no fleet: an API-key command is then reported as not having reached a node. */
  apiKeys?: ApiKeyFleet | null;
  laneAvailabilityChanged?: () => void;
  /** Null when comments are not wired (a test of the pipeline alone). */
  comments: CockpitComments | null;
  feed: CockpitFeed;
  /** The update hold (H7): while true, a command is 503 `unavailable` and nothing runs. */
  held: () => boolean;
  /** Counts a command in flight until the returned function is called, so the updater's drain waits for it. */
  begin: (item: { kind: string; id: string }) => () => void;
  /** Whether this caller's passkey is fresh enough to act (AC7). */
  mayAct: (caller: Caller) => boolean;
  ownerName: () => string;
  /** Before a comment command: false while the hub is held; otherwise it also sends the replies held meanwhile. */
  commentsReady: () => boolean;
  /** One line for the hub's log (no command text in it). */
  log?: (line: string) => void;
  /** The reader's own state service, when the hub has wired it to its roster (lane pages); otherwise one over the same store with no lanes. */
  prefs?: CockpitPrefs;
  work?: WorkModel;
  /** A roster lane by its cockpit id, with its normal lead and whether placement is available. */
  lane?: (id: string) => { identity: LaneIdentity; lead: Receipt["lead"]; placeable: boolean; node?: string } | null;
  /** Who may do what (S9). Without it, one over this store whose lanes are the ones `lane` finds. */
  rights?: CockpitRights;
  /** The effects of the access commands. Without it the hub does not carry them out. */
  access?: TopicAccess;
};

export class CockpitCommands {
  readonly #o: CockpitCommandsOptions;
  readonly #commands: CommandStore;
  readonly #work: WorkModel;
  /** Who may do what, and for whom a frame is (S9). */
  readonly rights: CockpitRights;
  /** A reader's preferences, pins, recent pages and module (S7). */
  readonly prefs: CockpitPrefs;
  readonly #running = new Map<string, { print: string; answer: Promise<Answer> }>();
  readonly #laneOperations = new Map<string, Promise<Answer>>();
  #swept = 0;

  constructor(o: CockpitCommandsOptions) {
    this.#o = o;
    this.#work = o.work ?? new WorkModel(o.store, o.now, () => hubTimeZone(o.store).zone);
    this.#commands = new CommandStore(o.store, person => o.log?.(`a create in doubt for ${person} was dropped after 7 days; its retry is a new command`));
    this.rights = o.rights ?? new CockpitRights({
      store: o.store, laneTopic: id => {
        const closed = this.#work.lanes.closed(id);
        if (closed) return closed.topic;
        const lane = o.lane?.(id);
        return lane ? this.#work.lanes.get(lane.identity)?.topic ?? null : null;
      },
    });
    this.prefs = o.prefs ?? new CockpitPrefs({ store: o.store, now: o.now });
  }

  /** Drops the answers past their day. The count is what went. */
  sweep(): number {
    this.#swept = this.#o.now();
    return this.#commands.sweep(this.#swept);
  }

  async run(caller: Caller, raw: unknown, key: string | null): Promise<Answer> {
    if (this.#o.now() - this.#swept >= SWEEP_EVERY_MS) this.sweep();
    const checked = validateCommand(raw);
    if (!checked.ok) return problem(400, "badRequest", "The command is not valid.", checked.errors);
    if (key !== null && key.length > KEY_MAX) return problem(400, "badRequest", `The Idempotency-Key is longer than ${KEY_MAX} characters.`);
    const command = checked.value;
    const body = command as Record<string, unknown>;
    const type = command.type;
    if (this.#o.held()) return updateHold();
    if (!VIEW_STATE.has(type) && !this.#o.mayAct(caller)) return problem(403, "step_up_required", "This command needs a fresh passkey.");
    if (command.type === "message.send" && caller.person === OWNER_ID && (isManagerThread(command.threadId) || command.threadId.startsWith("lane:"))) {
      const manager = isManagerThread(command.threadId);
      if (command.recipientId != null || command.stage != null) return problem(400, "badRequest", manager ? "This thread sends to the Manager." : "This thread sends to one agent.");
      const end = this.#o.begin({ kind: "cockpit", id: type });
      try {
        const chat = manager ? this.#o.managerChat : await this.#o.laneChat?.(command, key);
        if (!chat) return problem(400, "badRequest", "This thread cannot receive messages.");
        if ("status" in chat) return chat;
        return await chat.send(caller, command, key);
      } finally { end(); }
    }
    const comment = isCommentCommand(type);
    const own = PREFS_COMMANDS.has(type);
    const access = ACCESS_COMMANDS.has(type) && this.#o.access !== undefined;
    const signIn = isSignInCommand(command);
    const apiKey = isApiKeyCommand(command);
    const decision = isDecisionCommand(command);
    const escalations = this.#o.escalations;
    if ((command.type === "decision.later" || command.type === "decision.bringBack") && escalations && this.#o.decisionLater) {
      const later = this.#o.decisionLater;
      const result = await this.#localEffect(caller, body, key, true,
        () => this.#later(escalations, later, command), () => escalations.poll?.());
      if (result.status === 200) later.reconcile(escalations.board().items);
      return result;
    }
    if (signIn && caller.person !== OWNER_ID) return problem(403, "forbidden", "Only the owner can sign in a CLI account.");
    if (apiKey && caller.person !== OWNER_ID) return problem(403, "forbidden", API_KEY_OWNER);
    if (!signIn && !apiKey && !(decision && escalations) && !comment && !own && !access && type !== "lane.move" && type !== "topic.seen" && !SESSION_COMMANDS.has(type)) return problem(400, "badRequest", `The hub does not carry out ${type} yet.`);
    // Rights come after the key's own lookup, so a stored answer is asked again under the rights of now and says 403 (H3), and a new
    // command meets them before it looks anything up.
    if (comment) {
      const refusal = this.#rights(caller, type, body);
      return refusal ?? this.#comment(caller, checked.value as CommentCommand, body, key);
    }
    if (access) return this.#localEffect(caller, body, key, false, () => this.#access(caller, checked.value));
    if (own) return this.#localEffect(caller, body, key, true, () => this.prefs.apply(caller.person, checked.value as PrefsCommand));
    if (checked.value.type === "topic.seen") {
      const { topicId } = checked.value;
      return this.#localEffect(caller, body, key, true, () => this.#work.seen(topicId, caller.person)
        ? { ok: true, events: [{ type: "topic.changed", topicId }, { type: "thread.changed", threadId: `topic:${topicId}` }] }
        : { ok: false, status: 404, code: "notFound", detail: "No topic with that id." });
    }
    if (checked.value.type === "lane.move") {
      const { laneId, topicId } = checked.value;
      return this.#localEffect(caller, body, key, false, () => this.#move(caller, laneId, topicId));
    }
    const given = key === null || key === "" ? null : key;
    const print = this.#commands.fingerprint(body);
    const effect = (prior: CommandRow | null = null) => {
      if (signIn) return this.#signIn(caller, command, body, given);
      if (apiKey) return this.#apiKey(caller, command, body, given);
      if (decision && escalations) return this.#decide(caller, escalations, command, body, given);
      if (command.type === "lane.act" || command.type === "lane.undoFile") {
        return this.#runLaneOperation(command.laneId, () => {
          if (this.#o.held()) return updateHold();
          return this.#rights(caller, type, body) ?? this.#effect(caller, body, given, print, prior);
        });
      }
      return this.#effect(caller, body, given, print, prior);
    };
    if (given === null) return this.#rights(caller, type, body) ?? effect();
    const slot = `${caller.person}\u0000${given}`;
    const seen = this.#seen(caller, given, body);
    if ("answer" in seen) return seen.answer;
    const running = this.#running.get(slot);
    if (running) {
      if (running.print !== print) return reused();
      const answer = await running.answer;
      // An overlapping retry also gets the redacted answer, even though the first request is still in flight.
      return signIn && answer.status === 200 ? { ...answer, body: withoutSignInLink(answer.body as CommandResult) } : answer;
    }
    const refusal = this.#rights(caller, type, body);
    if (refusal) return refusal;
    const answer = effect(seen.row);
    this.#running.set(slot, { print, answer });
    try { return await answer; }
    finally { this.#running.delete(slot); }
  }

  // Rights (H21): the table, before any lookup the command would make. A record the caller has no role on is not found, so no id
  // tells what exists; one they may read but not use is forbidden (H22 c). The owner's own are the pipeline's other steps.
  #rights(caller: Caller, type: string, body: Record<string, unknown>): Answer | null {
    const person = caller.person;
    const reader = this.rights.reader(person);
    if (!reader) return problem(403, "forbidden", "This person is no longer in the workspace.");
    if ((DECISION_COMMANDS.has(type) || type === "decision.later" || type === "decision.bringBack") && reader.kind !== "owner") return problem(404, "notFound", "No decision with that id.");
    const role: TopicRole = reader.kind === "owner" ? "owner" : "none";
    const answer = (verdict: RightsVerdict, what: "topic" | "lane"): Answer | null => {
      if (verdict === "full" || verdict === "own") return null;
      if (verdict === "notFound") return problem(404, "notFound", `No ${what} with that id.`);
      return problem(403, "forbidden", "This reader may not do that here.");
    };
    const topicRole = (topic: string) => this.rights.role(person, topic);
    const lane = (id: unknown): Answer | null => {
      const held = typeof id === "string" ? this.rights.lane(person, id) : { topic: null, role };
      return answer(rightFor(reader, held.role, held.topic === null ? "lane.unplaced" : "lane.command"), "lane");
    };
    if (PREFS_COMMANDS.has(type)) return answer(rightFor(reader, role, "state.own"), "topic");
    if (type === "topic.seen") return answer(rightFor(reader, topicRole(String(body.topicId)), "topic.seen"), "topic");
    if (type === "lane.file") {
      const topic = body.toManager !== true && typeof body.topicId === "string" ? body.topicId : null;
      return topic === null ? answer(rightFor(reader, role, "lane.file.bare"), "topic") : answer(rightFor(reader, topicRole(topic), "lane.command"), "topic");
    }
    if (type === "lane.move") return lane(body.laneId) ?? answer(rightFor(reader, topicRole(String(body.topicId)), "lane.command"), "topic");
    if (type === "lane.act" || type === "lane.undoFile") {
      const refusal = lane(body.laneId);
      if (refusal || body.act !== "close" || reader.kind === "owner" || typeof body.laneId !== "string") return refusal;
      const closed = this.#work.lanes.closed(body.laneId);
      const live = closed ? null : this.#o.lane?.(body.laneId);
      const record = live?.placeable ? this.#work.lanes.get(live.identity) : null;
      const leadId = closed?.lead_id ?? (record?.lead_kind === "person" ? record.lead_id : null);
      return leadId === person ? null : problem(403, "forbidden", "Only the lane's lead or the owner can close it.");
    }
    if (isCommentCommand(type) || type === "access.set" || type === "access.invite" || type === "access.revoke") return answer(rightFor(reader, role, "access.admin"), "topic");
    return null;
  }

  // A close and a later lifecycle command must see the same order at the node and in the hub's lane records.
  async #runLaneOperation(id: string, run: () => Answer | Promise<Answer>): Promise<Answer> {
    const prior = this.#laneOperations.get(id);
    const pending = prior ? prior.then(run, run) : Promise.resolve(run());
    this.#laneOperations.set(id, pending);
    try { return await pending; }
    finally { if (this.#laneOperations.get(id) === pending) this.#laneOperations.delete(id); }
  }

  // A stored answer is asked again under the rights of now (H3): the same command must still be the caller's to run, and every frame
  // the answer lists must still be one they may hear. The owner's own are theirs whatever else changes.
  #reauthorized(caller: Caller, body: Record<string, unknown>, stored: unknown): Answer | null {
    if (caller.person === OWNER_ID) return null;
    const lost = problem(403, "forbidden", "This reader no longer has access to what this command did.");
    if (this.#rights(caller, String(body.type), body)) return lost;
    const events = typeof stored === "object" && stored !== null && Array.isArray((stored as { events?: unknown }).events) ? (stored as { events: unknown[] }).events : [];
    for (const frame of events) if (!this.rights.sees(caller.person, frame as FeedEvent)) return lost;
    return null;
  }

  // The one lookup of a person's key, for every command: a row for another command or body is idempotencyKeyReused, a row sealed
  // under a key the keyring lacks is "use a new key", the same command's answer is replayed (frames included), and a create in
  // doubt (or no row) is for the caller to carry on.
  #seen(caller: Caller, key: string, body: Record<string, unknown>): { answer: Answer } | { row: CommandRow | null } {
    const row = this.#commands.get(caller.person, key, this.#o.now());
    if (!row) return { row: null };
    // The stored fingerprint is compared under the key it was made under: a hub that lost that key cannot say whether this
    // is the same command, and says so rather than run it again (ADR-0048). With the key back, the comparison is exact.
    const same = this.#commands.compare(row, body);
    if (same === "unknown" || (same === "same" && row.unreadable)) return { answer: problem(409, "conflict", "This key's answer was sealed with a key this hub does not have. Use a new key.") };
    if (same === "other") return { answer: reused() };
    // The same command again: what it answered then, to a caller who may still have it (H3). A create in doubt is retried by the caller.
    if (row.state === "done") return { answer: this.#reauthorized(caller, body, row.answer) ?? { status: row.status ?? 200, body: row.answer } };
    return { row };
  }

  // Local writes and the key's answer share a transaction. The frames go out after commit, with the caller-only
  // audience for view state, including topic.seen (H5).
  async #localEffect(
    caller: Caller, body: Record<string, unknown>, key: string | null, onlyCaller: boolean, effect: () => LocalEffect, refresh?: () => void,
  ): Promise<Answer> {
    if (key !== null && key !== "") {
      const running = this.#running.get(`${caller.person}\u0000${key}`);
      if (running) await running.answer.catch(() => undefined);
      const seen = this.#seen(caller, key, body);
      if ("answer" in seen) return seen.answer;
    }
    const refusal = this.#rights(caller, String(body.type), body);
    if (refusal) return refusal;
    refresh?.();
    // The frames are numbered inside the transaction and sent after it commits: a command that fails (the effect, the
    // sealing of the answer, the commit) sends nothing and uses no sequence number. The answer lists the frames it sent.
    const staged: { frames: Staged | null } = { frames: null };
    const answer = this.#o.store.db.transaction((): Answer => {
      const result = effect();
      if (!result.ok) return problem(result.status, result.code, result.detail);
      const frames = this.#o.feed.stage(result.events, onlyCaller
        ? { actor: caller.person, audience: [caller.person], private: true }
        : { actor: caller.person, audience: event => this.rights.audience(event) });
      // The answer lists the frames the caller may hear. What it keeps for the key has no invitation link: the hub keeps only hashes of it.
      const kept = { receipt: null, ok: true, events: frames.entries.filter(entry => entry.to.has(caller.person)).map(entry => entry.frame), laneId: result.laneId ?? null, message: null } satisfies CommandResult;
      const answer: Answer = { status: 200, body: result.invitation ? { ...kept, invitation: result.invitation } : kept };
      if (key !== null && key !== "") this.#commands.finish({ person: caller.person, key, body, status: 200, answer: kept, at: this.#o.now() });
      staged.frames = frames;
      return answer;
    }).immediate();
    if (staged.frames !== null) this.#o.feed.release(staged.frames);
    return answer;
  }

  #move(caller: Caller, laneId: string, topicId: string): LocalEffect {
    const lane = this.#o.lane?.(laneId);
    if (!lane) return { ok: false, status: 404, code: "notFound", detail: "No lane with that id." };
    if (!lane.placeable) return { ok: false, status: 400, code: "badRequest", detail: "This lane cannot be placed." };
    const placed = this.#work.place(lane.identity, topicId, this.#actor(caller), lane.lead);
    if (!placed.ok) return { ...placed, code: placed.status === 404 ? "notFound" : "badRequest" };
    return { ok: true, laneId, events: placementEvents(laneId, topicId, placed) };
  }

  // The topic access commands (S9), each in the transaction the caller's key and frames share.
  #access(caller: Caller, command: Command): LocalEffect {
    const access = this.#o.access;
    if (!access) return { ok: false, status: 400, code: "badRequest", detail: `The hub does not carry out ${command.type} yet.` };
    if (command.type === "access.set") return access.set(command.topicId, command.personId, { kind: String(command.access.kind), ...(command.access.stages ? { stages: command.access.stages } : {}) });
    if (command.type === "access.invite") return access.invite(command.topicId, command.nameOrEmail, caller.session);
    if (command.type === "access.revoke") return access.revoke(command.invitationId);
    if (command.type === "access.accept") return access.accept(command.invitationId, caller.person);
    return { ok: false, status: 400, code: "badRequest", detail: `The hub does not carry out ${command.type} yet.` };
  }

  /** Who the caller is in a line of a topic's record and on a receipt. */
  #actor(caller: Caller) {
    if (caller.person === OWNER_ID) return owner(this.#o.ownerName());
    const person = this.#o.store.person(caller.person);
    return person ? memberActor(person) : { ...owner(this.#o.ownerName()), id: caller.person, shortName: caller.person };
  }

  async #comment(caller: Caller, command: CommentCommand, body: Record<string, unknown>, key: string | null): Promise<Answer> {
    if (!this.#o.comments) return problem(400, "badRequest", "This hub does not take comments.");
    if (!this.#o.commentsReady()) return { ...problem(503, "unavailable", "The hub is updating."), headers: { "Retry-After": "1" } };
    // The same key and command again: the answer given then, with the frames it listed. The comment service keeps the
    // comment and its own key; what is kept here is this answer, so a repeat is the same answer (ADR-0048, decision 3).
    if (key !== null && key !== "") {
      // The in-flight check every command makes: a key whose lane command is still running has no row yet, so this one
      // waits for it and then answers as the stored row says (the same body its answer, another command idempotencyKeyReused).
      const running = this.#running.get(`${caller.person}\u0000${key}`);
      if (running) await running.answer.catch(() => undefined);
      const seen = this.#seen(caller, key, body);
      if ("answer" in seen) return seen.answer;
    }
    // The comment service publishes its own frames, in this call (it does not wait): the answer lists the ones the caller may hear.
    const heard: FeedEvent[] = [];
    const stop = this.#o.feed.listen(caller.person, frame => { heard.push(frame); });
    let result: ReturnType<CockpitComments["command"]>;
    try { result = this.#o.comments.command(command, key, caller); } finally { stop(); }
    if (!result.ok) return problem(result.status, result.code, result.detail);
    const answer: Answer = { status: 200, body: { ok: true, comment: result.comment, events: heard, receipt: null, laneId: null, message: null } };
    if (key !== null && key !== "") this.#commands.finish({ person: caller.person, key, body, status: 200, answer: answer.body, at: this.#o.now() });
    return answer;
  }

  async #apiKey(caller: Caller, command: ApiKeyCommand, body: Record<string, unknown>, key: string | null): Promise<Answer> {
    if (!apiKeyPasskeyFresh(caller.session.verifiedAt, this.#o.now())) return problem(403, "step_up_required", API_KEY_FRESH);
    const end = this.#o.begin({ kind: "cockpit", id: command.type });
    try {
      const outcome = await runApiKey(this.#o.apiKeys ?? null, command);
      if (outcome.ok && "outcome" in outcome.apiKey && outcome.apiKey.outcome === "accepted") {
        // Best effort: the key is stored either way, and the ten-minute sweep shows it when this read fails. A
        // failure here must not turn an accepted transfer into an error the owner would answer by sending again.
        await this.#o.signin?.readApiKeyAccounts(outcome.apiKey.node).catch(() => undefined);
      }
      const answer: Answer = outcome.ok
        ? { status: 200, body: { ok: true, events: [], receipt: null, laneId: null, message: null, apiKey: outcome.apiKey } }
        : problem(409, "conflict", outcome.detail);
      // The stored answer is the outcome (and the last four), never the transfer. A refusal or a lost transfer is stored
      // too, so the same Idempotency-Key does not send the bytes again.
      if (key !== null && key !== "") this.#commands.finish({ person: caller.person, key, body, status: answer.status, answer: answer.body, at: this.#o.now() });
      return answer;
    } finally { end(); }
  }

  async #signIn(caller: Caller, command: SignInCommand, body: Record<string, unknown>, key: string | null): Promise<Answer> {
    const end = this.#o.begin({ kind: "cockpit", id: command.type });
    try {
      const result = await runSignIn(this.#o.signin, caller, command);
      if (!result.ok) return problem(result.status, result.code, result.detail);
      const answer = {
        ok: true, signIn: result.state, events: [], receipt: null, laneId: null, message: null,
      } satisfies CommandResult;
      if (key !== null) {
        this.#commands.finish({ person: caller.person, key, body, status: 200, answer: withoutSignInLink(answer), at: this.#o.now() });
      }
      return { status: 200, body: answer };
    } finally { end(); }
  }

  #later(escalations: NonNullable<CockpitCommandsOptions["escalations"]>, later: DecisionLater, command: LaterCommand): LocalEffect {
    const found = askForDecision(escalations.board().items, command.decisionId);
    if (!found) return { ok: false, status: 404, code: "notFound", detail: "No decision with that id." };
    if (found.seen !== found.ask.version) return { ok: false, status: 409, code: "conflict", detail: STALE_DECISION };
    if (found.ask.status !== "open" || found.ask.decision !== null || (found.ask.answerable !== null && found.ask.answerable !== "on_screen")) {
      return { ok: false, status: 409, code: "conflict", detail: "This decision is no longer open." };
    }
    if (command.type === "decision.bringBack") {
      return { ok: true, events: laterEvents(later.remove(found.ask.id) ? [command.decisionId] : []) };
    }
    if (!later.set(found.ask, command.choice)) {
      return { ok: false, status: 409, code: "conflict", detail: "That time is no longer available." };
    }
    return { ok: true, events: laterEvents([command.decisionId]) };
  }

  async #decide(caller: Caller, escalations: NonNullable<CockpitCommandsOptions["escalations"]>, command: DecisionCommand, body: Record<string, unknown>, key: string | null): Promise<Answer> {
    const found = askForDecision(escalations.board().items, command.decisionId);
    if (!found) return problem(404, "notFound", "No decision with that id.");
    const { ask, seen } = found;
    const changed = () => problem(409, "conflict", STALE_DECISION);
    if (seen !== ask.version) return changed();
    if (command.type === "decision.undo") return this.#takeBack(caller, escalations, ask.id, seen, command, body, key);
    if (command.type === "decision.decline") return problem(409, "conflict", "Answer it with Approve or in your own words.");
    if (ask.answerBy === "screen") return problem(409, "conflict", "Answer this on the asker's screen.");

    let choice: Choice;
    if (command.type === "decision.change") {
      choice = { kind: "words", text: command.text };
    } else if (command.type === "decision.choose") {
      if (!ask.options.some(option => option.key === command.option)) return problem(409, "conflict", "This question has no such option. Read it again.");
      choice = { kind: "option", key: command.option, ...(isLetterApproval(command.letterApproval) ? { letterApproval: command.letterApproval } : {}) };
    } else {
      const option = recommendedOption(ask);
      if (!option) return problem(409, "conflict", "This question is answered in your own words.");
      choice = { kind: "option", key: option.key };
    }

    const end = this.#o.begin({ kind: "cockpit", id: command.type });
    // Board notifications also cover answers from other surfaces. Take only the transition for this decision and its brief.
    const events: FeedEvent[] = [];
    const stop = this.#o.feed.listen(caller.person, frame => {
      if (frame.type === "decision.changed" && frame.decisionId === command.decisionId && frame.state !== "open") events.push(frame);
      if (frame.type === "brief.changed" && events.at(-1)?.type === "decision.changed") events.push(frame);
    });
    try {
      const result = await escalations.answer(caller, ask.id, choice, cockpitKey(key, caller.person), seen);
      if (!result.ok) {
        if (result.problem === "letter_signature_required" || result.problem === "letter_approval_mismatch") {
          return problem(409, result.problem, result.message ?? "Sign this letter in Morndo on your Mac");
        }
        if (result.problem === "step_up") return problem(403, "step_up_required", "This command needs a fresh passkey.");
        if (result.problem === "changed" || (result.item && result.item.version !== seen)) return changed();
        if (result.problem === "unknown" || result.problem === "no_pane") return problem(404, "notFound", result.message ?? "This decision is no longer available.");
        if (result.problem === "uncertain" || result.problem === "answer_in_doubt") {
          return problem(409, "conflict", result.message ?? "An answer may already be on its way. Check the asker's screen before answering again.");
        }
        return problem(409, "conflict", result.message ?? "The hub did not accept the answer.");
      }
      const answer = { ok: true, events, receipt: null, laneId: null, message: null } satisfies CommandResult;
      if (key !== null) this.#commands.finish({ person: caller.person, key, body, status: 200, answer, at: this.#o.now() });
      return { status: 200, body: answer };
    } finally { stop(); end(); }
  }

  // Taking an answer back (E15): the same count in flight and the same stored answer for the key as giving one.
  async #takeBack(caller: Caller, escalations: NonNullable<CockpitCommandsOptions["escalations"]>, id: string, seen: string,
    command: Extract<Command, { type: "decision.undo" }>, body: Record<string, unknown>, key: string | null): Promise<Answer> {
    const end = this.#o.begin({ kind: "cockpit", id: command.type });
    const events: FeedEvent[] = [];
    const stop = this.#o.feed.listen(caller.person, frame => {
      if (frame.type === "decision.changed" && frame.decisionId === command.decisionId) events.push(frame);
      if (frame.type === "brief.changed" && events.at(-1)?.type === "decision.changed") events.push(frame);
    });
    try {
      const result = await escalations.takeBack(caller, id, cockpitKey(key, caller.person), seen);
      if (!result.ok) {
        if (result.problem === "step_up") return problem(403, "step_up_required", result.message);
        if (result.problem === "unknown") return problem(404, "notFound", result.message);
        return problem(409, "conflict", result.message);
      }
      const answer = { ok: true, events, receipt: null, laneId: null, message: null } satisfies CommandResult;
      if (key !== null) this.#commands.finish({ person: caller.person, key, body, status: 200, answer, at: this.#o.now() });
      return { status: 200, body: answer };
    } finally { stop(); end(); }
  }

  // The effect on the fleet's session host, counted in flight while it runs. Its answer is stored under the key once it is
  // carried out; one refused (or in doubt) is not, so the key can be tried again.
  async #effect(caller: Caller, body: Record<string, unknown>, key: string | null, print: string, prior: CommandRow | null = null): Promise<Answer> {
    const type = String(body.type);
    const closeId = type === "lane.act" && body.act === "close" && typeof body.laneId === "string" ? body.laneId : null;
    const closed = typeof body.laneId === "string" && this.#work.lanes.closed(body.laneId);
    if (closed && closeId === null) return problem(404, "notFound", "No lane with that id.");
    const module = prior?.placed?.module ?? this.prefs.moduleOf(caller.person);
    let filing: Filing | null = null;
    if (type === "lane.file") {
      const topic = body.toManager !== true && typeof body.topicId === "string" ? body.topicId : null;
      let filingModule = module;
      if (topic !== null) {
        const checked = this.#work.filingTopic(topic, module, prior?.state === "placed");
        if (!checked.ok) return problem(checked.status, checked.status === 404 ? "notFound" : "badRequest", checked.detail);
        filingModule = checked.topic.module;
      }
      const person = owner(this.#o.ownerName());
      let lead: Receipt["lead"] | null = null;
      if (typeof body.leadId === "string" && body.leadId !== OWNER_ID) {
        // A lead is someone who works the topic: a member who has accepted and holds all of it.
        const led = this.#o.store.person(body.leadId);
        if (!led || led.state === "removed") return problem(404, "notFound", "No person with that id.");
        if (topic === null || led.state !== "active" || this.rights.role(led.id, topic) !== "all") return problem(403, "forbidden", "The lead needs full access to the topic.");
        lead = memberActor(led, led.id === caller.person);
      }
      // A terminal lane is led by whoever filed it: the owner's is the owner's, a member's is theirs (H29).
      if (lead === null && body.engine === "pty" && body.leadId !== OWNER_ID && caller.person !== OWNER_ID) {
        const filer = this.#o.store.person(caller.person);
        if (filer && filer.state !== "removed") lead = memberActor(filer, true);
      }
      lead ??= topic !== null && body.leadId === OWNER_ID ? person : leadForEngine(body.engine === "pty" ? "pty" : "claude", person.name);
      filing = { topic, module: filingModule, lead, asked: String(body.text) };
    }
    const sessions = this.#o.sessions;
    if (sessions === null) return problem(400, "badRequest", "This hub has no session host to carry out lane commands.");
    const end = this.#o.begin({ kind: "cockpit", id: `${type} ${key === null ? "-" : createHash("sha256").update(`${caller.person}\u0000${key}`).digest("hex").slice(0, 12)}` });
    let clearPlaced = false;
    const state = key === null ? this.#local() : {
      get: () => prior?.placed ?? undefined,
      set: (placed: Placed) => this.#commands.place({
        person: caller.person, key, body, placed: { ...placed, module: filing?.module ?? module }, at: this.#o.now(),
      }),
      // Keep the create across a process stop or a failed local commit. A successful answer replaces it atomically.
      clear: () => { clearPlaced = true; },
    };
    const lane: { identity: LaneIdentity | null } = { identity: null };
    const closing = closeId === null || closed ? null : this.#o.lane?.(closeId);
    try {
      const fleetKey = cockpitKey(key, caller.person);
      const previousExitAt = type === "lane.act" && typeof body.laneId === "string" && (body.act === "stop" || body.act === "restart")
        ? this.#work.lanes.sessionStateMark(body.laneId, "exited")?.exitAt ?? null : null;
      let outcome: Awaited<ReturnType<SessionCommands["execute"]>>;
      if (closeId !== null) {
        if (closed) outcome = { ok: true, laneId: closeId };
        else if (closing?.node) outcome = await sessions.closeLane({ ...closing.identity, node: closing.node }, fleetKey, caller.person);
        else return problem(404, "notFound", "No lane with that id.");
      } else if (prior?.trimmed) {
        // Past a day the node keeps the answer, and the hub asks for it without sending a fresh create.
        outcome = await sessions.settleTrimmed(prior.node ?? "", fleetKey, id => {
          lane.identity = this.#o.lane?.(cockpitLaneId(id))?.identity ?? { id, name: laneTitle(String(body.text)) };
        });
      } else {
        outcome = await sessions.execute(body, fleetKey, print, state, made => { lane.identity = made; }, caller.person);
      }
      if (!outcome.ok) {
        if (key !== null && clearPlaced) this.#commands.clearPlaced(caller.person, key);
        const { status, code, detail, signIn } = outcome;
        return { status, body: { ...cockpitProblem(status, code, detail), ...(signIn ? { signIn } : {}) } };
      }
      const result = this.#o.store.db.transaction(() => {
        const actor = this.#actor(caller);
        if (lane.identity && outcome.stopRequestedAt !== undefined) {
          this.#work.lanes.noteStopRequest(lane.identity, outcome.stopRequestedAt, previousExitAt);
        }
        const { events, receipt } = closeId !== null
          ? this.#closeResult(closeId, closing, actor)
          : this.#laneResult(actor, body, outcome.laneId, lane.identity, filing);
        const staged = this.#o.feed.stage(events, { actor: caller.person, audience: event => this.rights.audience(event) });
        const heard = staged.entries.filter(entry => entry.to.has(caller.person)).map(entry => entry.frame);
        const bodyResult = { receipt, ok: true, events: heard, laneId: outcome.laneId, message: null } satisfies CommandResult;
        if (key !== null) this.#commands.finish({ person: caller.person, key, body, status: 200, answer: bodyResult, at: this.#o.now() });
        return { staged, body: bodyResult };
      }).immediate();
      this.#o.feed.release(result.staged);
      if (result.staged.frames.some(frame => frame.type === "lane.removed" || frame.type === "lane.changed")) this.#o.laneAvailabilityChanged?.();
      return { status: 200, body: result.body };
    } finally { end(); }
  }

  #closeResult(id: string, lane: { identity: LaneIdentity; placeable: boolean } | null | undefined, actor: RecordInput["actor"]) {
    const events: NewEvent[] = [];
    if (lane) {
      const topicId = this.#work.closeLane(lane.identity, lane.placeable, actor);
      events.push({ type: "lane.removed", laneId: id });
      if (topicId !== null) events.push({ type: "topic.changed", topicId });
    }
    return { events, receipt: null };
  }

  /** A create in doubt, for a command with no key: kept for this one call, since a retry with no key is a new command. */
  #local(): PlacedState {
    let kept: ReturnType<PlacedState["get"]>;
    return { get: () => kept, set: placed => { kept = placed; }, clear: () => { kept = undefined; } };
  }

  #laneResult(actor: RecordInput["actor"], body: Record<string, unknown>, laneId: string | null, lane: LaneIdentity | null, filing: Filing | null) {
    const events: NewEvent[] = [];
    let receipt: Receipt | null = null;
    if (laneId === null) return { events, receipt };
    if (filing) {
      const topicId = lane === null ? null : this.#work.file(lane, { ...filing, actor });
      events.push({ type: "lane.filed", laneId, topicId, chain: false, scheduleId: null, groupId: null });
      if (topicId !== null) events.push({ type: "topic.changed", topicId });
      receipt = {
        actionId: null, text: filing.asked, filedUnder: topicId === null ? { kind: "manager", id: null } : { kind: "topic", id: topicId },
        lead: filing.lead, chain: false, laneId, groupLaneIds: [],
      };
    } else {
      const removed = body.type === "lane.undoFile";
      const act = removed ? "remove" : body.act === "restart" ? "restart" : "stop";
      events.push({ type: removed ? "lane.removed" : "lane.changed", laneId });
      const topicId = lane === null ? null : this.#work.laneAct(lane, act, actor);
      if (topicId !== null) events.push({ type: "topic.changed", topicId });
    }
    return { events, receipt };
  }
}

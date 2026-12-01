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
// - Rights are the owner's alone until the rights module lands (S9): another person's command is refused here, before
//   any lookup.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Command, CommandResult, ErrorCode, FeedEvent, FieldError, ModuleId, Receipt } from "@morndo/cockpit-api";
import { commandErrors, isCommentCommand, type CommentCommand } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import type { Authenticated } from "./access-service.ts";
import { CommandStore, type CommandRow } from "./command-store.ts";
import type { CockpitComments } from "./cockpit-comments.ts";
import type { Staged } from "./cockpit-feed.ts";
import { CockpitPrefs, PREFS_COMMANDS, type PrefsCommand } from "./cockpit-prefs.ts";
import { cockpitKey, laneTitle, type Placed, type PlacedState, type SessionCommands } from "./session-commands.ts";
import { cockpitLaneId, cockpitProblem, leadForEngine, owner, OWNER_ID, timeZoneOf } from "./cockpit.ts";
import type { CockpitFeed, NewEvent } from "./cockpit-feed.ts";
import type { LaneIdentity } from "./lane-records.ts";
import { WorkModel, placementEvents } from "./work-model.ts";

/** Who asks: the device's session, its endpoint, and the person it speaks for (the owner, until members come). */
export type Caller = Authenticated & { person: string };
/** What the route writes: a status and a body (a CommandResult, or an ApiError), and any header the answer carries. */
export type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type LocalEffect = { ok: true; events: NewEvent[]; laneId?: string } | { ok: false; status: number; code: ErrorCode; detail: string };
type Filing = { module: ModuleId; topic: string | null; lead: Receipt["lead"]; asked: string };

// A reader's own view state: a valid session is enough, no fresh passkey (H5).
const VIEW_STATE = new Set(["prefs.set", "pin.add", "pin.remove", "pin.move", "recent.visit", "topic.seen", "since.edit", "module.switch"]);
// The commands the hub carries out: lane commands on the fleet, comments, and (PREFS_COMMANDS) a reader's own preferences,
// pins, recent pages and module. Every other command of the contract is 400 "not yet", and nothing changes.
const SESSION_COMMANDS = new Set(["lane.file", "lane.act", "lane.undoFile"]);
const SWEEP_EVERY_MS = 60_000;

const problem = (status: number, code: ErrorCode, detail: string, errors: FieldError[] = []): Answer => ({ status, body: { ...cockpitProblem(status, code, detail), errors } });
// The longest Idempotency-Key the contract allows (the header's maxLength in cockpit.openapi.json).
const KEY_MAX = 200;
const reused = () => problem(409, "idempotencyKeyReused", "This Idempotency-Key was used for another command.");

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
  lane?: (id: string) => { identity: LaneIdentity; lead: Receipt["lead"]; placeable: boolean } | null;
};

export class CockpitCommands {
  readonly #o: CockpitCommandsOptions;
  readonly #commands: CommandStore;
  readonly #work: WorkModel;
  /** A reader's preferences, pins, recent pages and module (S7). */
  readonly prefs: CockpitPrefs;
  readonly #running = new Map<string, { print: string; answer: Promise<Answer> }>();
  #swept = 0;

  constructor(o: CockpitCommandsOptions) {
    this.#o = o;
    this.#work = o.work ?? new WorkModel(o.store, o.now, () => timeZoneOf(o.store.setting("time_zone")));
    this.#commands = new CommandStore(o.store, person => o.log?.(`a create in doubt for ${person} was dropped after 7 days; its retry is a new command`));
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
    const body = checked.value as Record<string, unknown>;
    const type = checked.value.type;
    if (this.#o.held()) return { ...problem(503, "unavailable", "The hub is updating. Send the same request again in a second."), headers: { "Retry-After": "1" } };
    if (!VIEW_STATE.has(type) && !this.#o.mayAct(caller)) return problem(403, "step_up_required", "This command needs a fresh passkey.");
    const comment = isCommentCommand(type);
    const own = PREFS_COMMANDS.has(type);
    if (!comment && !own && type !== "lane.move" && type !== "topic.seen" && !SESSION_COMMANDS.has(type)) return problem(400, "badRequest", `The hub does not carry out ${type} yet.`);
    const refusal = this.#rights(caller);
    if (refusal) return refusal;
    if (comment) return this.#comment(caller, checked.value as CommentCommand, body, key);
    if (own) return this.#localEffect(caller, body, key, true, () => this.prefs.apply(caller.person, checked.value as PrefsCommand));
    if (checked.value.type === "topic.seen") {
      const { topicId } = checked.value;
      return this.#localEffect(caller, body, key, true, () => this.#work.seen(topicId, caller.person)
        ? { ok: true, events: [{ type: "topic.changed", topicId }, { type: "thread.changed", threadId: `topic:${topicId}` }] }
        : { ok: false, status: 404, code: "notFound", detail: "No topic with that id." });
    }
    if (checked.value.type === "lane.move") {
      const { laneId, topicId } = checked.value;
      return this.#localEffect(caller, body, key, false, () => this.#move(laneId, topicId));
    }
    const given = key === null || key === "" ? null : key;
    const print = this.#commands.fingerprint(body);
    if (given === null) return this.#effect(caller, body, null, print);
    const slot = `${caller.person}\u0000${given}`;
    const seen = this.#seen(caller, given, body);
    if ("answer" in seen) return seen.answer;
    const running = this.#running.get(slot);
    if (running) return running.print === print ? running.answer : reused();
    const answer = this.#effect(caller, body, given, print, seen.row);
    this.#running.set(slot, { print, answer });
    try { return await answer; }
    finally { this.#running.delete(slot); }
  }

  // Rights (H21), owner only until S9: nobody else may run a command, and nothing is looked up for them.
  #rights(caller: Caller): Answer | null {
    return caller.person === OWNER_ID ? null : problem(403, "forbidden", "This command is the owner's.");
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
    if (row.state === "done") return { answer: { status: row.status ?? 200, body: row.answer } };
    return { row };
  }

  // Local writes and the key's answer share a transaction. The frames go out after commit, with the caller-only
  // audience for view state, including topic.seen (H5).
  async #localEffect(
    caller: Caller, body: Record<string, unknown>, key: string | null, onlyCaller: boolean, effect: () => LocalEffect,
  ): Promise<Answer> {
    if (key !== null && key !== "") {
      const running = this.#running.get(`${caller.person}\u0000${key}`);
      if (running) await running.answer.catch(() => undefined);
      const seen = this.#seen(caller, key, body);
      if ("answer" in seen) return seen.answer;
    }
    // The frames are numbered inside the transaction and sent after it commits: a command that fails (the effect, the
    // sealing of the answer, the commit) sends nothing and uses no sequence number. The answer lists the frames it sent.
    const staged: { frames: Staged | null } = { frames: null };
    const answer = this.#o.store.db.transaction((): Answer => {
      const result = effect();
      if (!result.ok) return problem(result.status, result.code, result.detail);
      const frames = this.#o.feed.stage(result.events, { actor: caller.person, audience: [caller.person], private: onlyCaller });
      const answer: Answer = { status: 200, body: { receipt: null, ok: true, events: [...frames.frames], laneId: result.laneId ?? null, message: null } satisfies CommandResult };
      if (key !== null && key !== "") this.#commands.finish({ person: caller.person, key, body, status: 200, answer: answer.body, at: this.#o.now() });
      staged.frames = frames;
      return answer;
    }).immediate();
    if (staged.frames !== null) this.#o.feed.release(staged.frames);
    return answer;
  }

  #move(laneId: string, topicId: string): LocalEffect {
    const lane = this.#o.lane?.(laneId);
    if (!lane) return { ok: false, status: 404, code: "notFound", detail: "No lane with that id." };
    if (!lane.placeable) return { ok: false, status: 400, code: "badRequest", detail: "This lane cannot be placed." };
    const placed = this.#work.place(lane.identity, topicId, owner(this.#o.ownerName()), lane.lead);
    if (!placed.ok) return { ...placed, code: placed.status === 404 ? "notFound" : "badRequest" };
    return { ok: true, laneId, events: placementEvents(laneId, topicId, placed) };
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

  // The effect on the fleet's session host, counted in flight while it runs. Its answer is stored under the key once it is
  // carried out; one refused (or in doubt) is not, so the key can be tried again.
  async #effect(caller: Caller, body: Record<string, unknown>, key: string | null, print: string, prior: CommandRow | null = null): Promise<Answer> {
    const type = String(body.type);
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
      if (topic !== null && typeof body.leadId === "string" && body.leadId !== OWNER_ID) {
        return this.#o.store.person(body.leadId)
          ? problem(403, "forbidden", "The lead needs full access to the topic.")
          : problem(404, "notFound", "No person with that id.");
      }
      const lead = topic !== null && body.leadId === OWNER_ID ? person : leadForEngine(body.engine === "pty" ? "pty" : "claude", person.name);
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
    try {
      const fleetKey = cockpitKey(key, caller.person);
      // Past a day the node keeps the answer, and the hub asks for it without sending a fresh create.
      const outcome = prior?.trimmed
        ? await sessions.settleTrimmed(prior.node ?? "", fleetKey, id => {
          lane.identity = this.#o.lane?.(cockpitLaneId(id))?.identity ?? { id, name: laneTitle(String(body.text)) };
        })
        : await sessions.execute(body, fleetKey, print, state, made => { lane.identity = made; });
      if (!outcome.ok) {
        if (key !== null && clearPlaced) this.#commands.clearPlaced(caller.person, key);
        return problem(outcome.status, outcome.code, outcome.detail);
      }
      const result = this.#o.store.db.transaction(() => {
        const { events, receipt } = this.#laneResult(body, outcome.laneId, lane.identity, filing);
        const staged = this.#o.feed.stage(events, { actor: caller.person, audience: [OWNER_ID] });
        const bodyResult = { receipt, ok: true, events: [...staged.frames], laneId: outcome.laneId, message: null } satisfies CommandResult;
        if (key !== null) this.#commands.finish({ person: caller.person, key, body, status: 200, answer: bodyResult, at: this.#o.now() });
        return { staged, body: bodyResult };
      }).immediate();
      this.#o.feed.release(result.staged);
      return { status: 200, body: result.body };
    } finally { end(); }
  }

  /** A create in doubt, for a command with no key: kept for this one call, since a retry with no key is a new command. */
  #local(): PlacedState {
    let kept: ReturnType<PlacedState["get"]>;
    return { get: () => kept, set: placed => { kept = placed; }, clear: () => { kept = undefined; } };
  }

  #laneResult(body: Record<string, unknown>, laneId: string | null, lane: LaneIdentity | null, filing: Filing | null) {
    const events: NewEvent[] = [];
    let receipt: Receipt | null = null;
    if (laneId === null) return { events, receipt };
    const actor = owner(this.#o.ownerName());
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

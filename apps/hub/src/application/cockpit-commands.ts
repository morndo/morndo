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
import type { Command, CommandResult, ErrorCode, FeedEvent, FieldError, Receipt } from "@morndo/cockpit-api";
import { commandErrors, isCommentCommand, type CommentCommand } from "@morndo/cockpit-api";
import type { Store } from "../adapters/store.ts";
import type { Authenticated } from "./access-service.ts";
import { CommandStore, type CommandRow } from "./command-store.ts";
import type { CockpitComments } from "./cockpit-comments.ts";
import type { Staged } from "./cockpit-feed.ts";
import { CockpitPrefs, PREFS_COMMANDS, type PrefsCommand } from "./cockpit-prefs.ts";
import { cockpitKey, type CommandOutcome, type PlacedState, type SessionCommands } from "./session-commands.ts";
import { cockpitProblem, leadForEngine, OWNER_ID } from "./cockpit.ts";
import type { CockpitFeed, NewEvent } from "./cockpit-feed.ts";

/** Who asks: the device's session, its endpoint, and the person it speaks for (the owner, until members come). */
export type Caller = Authenticated & { person: string };
/** What the route writes: a status and a body (a CommandResult, or an ApiError), and any header the answer carries. */
export type Answer = { status: number; body: unknown; headers?: Record<string, string> };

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
};

export class CockpitCommands {
  readonly #o: CockpitCommandsOptions;
  readonly #commands: CommandStore;
  /** A reader's preferences, pins, recent pages and module (S7). */
  readonly prefs: CockpitPrefs;
  readonly #running = new Map<string, { print: string; answer: Promise<Answer> }>();
  #swept = 0;

  constructor(o: CockpitCommandsOptions) {
    this.#o = o;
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
    if (!comment && !own && !SESSION_COMMANDS.has(type)) return problem(400, "badRequest", `The hub does not carry out ${type} yet.`);
    const refusal = this.#rights(caller);
    if (refusal) return refusal;
    if (comment) return this.#comment(caller, checked.value as CommentCommand, body, key);
    if (own) return this.#reader(caller, checked.value as PrefsCommand, body, key);
    if (this.#o.sessions === null) return problem(400, "badRequest", "This hub has no session host to carry out lane commands.");

    const given = key === null || key === "" ? null : key;
    const print = this.#commands.fingerprint(body);
    if (given === null) return this.#effect(caller, body, null, print);
    const slot = `${caller.person}\u0000${given}`;
    const seen = this.#seen(caller, given, body);
    if ("answer" in seen) return seen.answer;
    const row = seen.row;
    // A create in doubt past its day: the node is asked what became of the fleet key, and nothing is created.
    const trimmed = row !== null && row.trimmed ? row.node ?? "" : null;
    const running = this.#running.get(slot);
    if (running) return running.print === print ? running.answer : reused();
    const answer = this.#effect(caller, body, given, print, trimmed);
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

  // A reader's own state (H5: a valid session is enough). The effect and the key's answer are one transaction and the frames go
  // out after it commits (a failure sends none). The frames are the reader's alone, whatever their type (a brief.changed from their own briefs per day is theirs too).
  async #reader(caller: Caller, command: PrefsCommand, body: Record<string, unknown>, key: string | null): Promise<Answer> {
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
      const result = this.prefs.apply(caller.person, command);
      if (!result.ok) return problem(result.status, result.code, result.detail);
      const frames = this.#o.feed.stage(result.events, { actor: caller.person, audience: [caller.person], private: true });
      const answer: Answer = { status: 200, body: { receipt: null, ok: true, events: [...frames.frames], laneId: null, message: null } satisfies CommandResult };
      if (key !== null && key !== "") this.#commands.finish({ person: caller.person, key, body, status: 200, answer: answer.body, at: this.#o.now() });
      staged.frames = frames;
      return answer;
    }).immediate();
    if (staged.frames !== null) this.#o.feed.release(staged.frames);
    return answer;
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
  async #effect(caller: Caller, body: Record<string, unknown>, key: string | null, print: string, trimmed: string | null = null): Promise<Answer> {
    const sessions = this.#o.sessions;
    if (sessions === null) return problem(400, "badRequest", "This hub has no session host to carry out lane commands.");
    const type = String(body.type);
    const end = this.#o.begin({ kind: "cockpit", id: `${type} ${key === null ? "-" : createHash("sha256").update(`${caller.person}\u0000${key}`).digest("hex").slice(0, 12)}` });
    try {
      const outcome = trimmed !== null && key !== null
        ? await sessions.settleTrimmed(trimmed, cockpitKey(key, caller.person))
        : await sessions.execute(body, cockpitKey(key, caller.person), print, key === null ? this.#local() : this.#placed(caller.person, key, body));
      if (!outcome.ok) return problem(outcome.status, outcome.code, outcome.detail);
      const answer: Answer = { status: 200, body: this.#result(caller, body, outcome) };
      if (key !== null) this.#commands.finish({ person: caller.person, key, body, status: 200, answer: stored(answer.body), at: this.#o.now() });
      return answer;
    } finally {
      end();
    }
  }

  /** A create in doubt, for a command with no key: kept for this one call, since a retry with no key is a new command. */
  #local(): PlacedState {
    let kept: ReturnType<PlacedState["get"]>;
    return { get: () => kept, set: placed => { kept = placed; }, clear: () => { kept = undefined; } };
  }

  /** A create in doubt, kept in the store under the person's key: it outlives a restart. */
  #placed(person: string, key: string, body: Record<string, unknown>): PlacedState {
    return {
      get: () => this.#commands.get(person, key, this.#o.now())?.placed ?? undefined,
      set: placed => this.#commands.place({ person, key, body, placed, at: this.#o.now() }),
      clear: () => this.#commands.clearPlaced(person, key),
    };
  }

  // The CommandResult for a lane command that was carried out: the frames it published (the ones its caller may see) and,
  // for lane.file, the receipt (H4).
  #result(caller: Caller, body: Record<string, unknown>, outcome: Extract<CommandOutcome, { ok: true }>): CommandResult {
    const laneId = outcome.laneId;
    const events: NewEvent[] = [];
    let receipt: Receipt | null = null;
    if (body.type === "lane.file" && laneId !== null) {
      events.push({ type: "lane.filed", laneId, topicId: null, chain: false, scheduleId: null, groupId: null });
      const engine = body.engine === "pty" ? "pty" : "claude";
      receipt = {
        actionId: null, text: String(body.text), filedUnder: { kind: "manager", id: null }, lead: leadForEngine(engine, this.#o.ownerName()),
        chain: false, laneId, groupLaneIds: [],
      };
    } else if (body.type === "lane.act" && laneId !== null) {
      events.push({ type: "lane.changed", laneId });
    } else if (body.type === "lane.undoFile" && laneId !== null) {
      events.push({ type: "lane.removed", laneId });
    }
    // Until rights come (S9) a lane is the owner's alone. The answer carries the frames its caller may see.
    const audience = [OWNER_ID];
    const frames: FeedEvent[] = this.#o.feed.publish(events, { actor: caller.person, audience });
    return { receipt, ok: true, events: audience.includes(caller.person) ? frames : [], laneId, message: null };
  }
}

// What is kept for a key: the answer without a link that lets a person sign in, which is shown once (H3).
function stored(body: unknown): unknown {
  if (typeof body !== "object" || body === null || !("invitation" in body)) return body;
  const { invitation: _gone, ...rest } = body as Record<string, unknown>;
  return rest;
}

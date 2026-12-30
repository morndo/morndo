// The cockpit commands the hub carries out on lanes. Close stops a session or kills a terminal window.
// Undoing a filed lane also removes its session.
// - Each op the fleet keys carries `cockpit:<the client's Idempotency-Key>` (R1a); a person other than the owner has
//   `cockpit:<person>/<key>`. An op that is a step of a command
//   gets its own key under that one, so two ops never share a key the node would read as one op asked twice.
// - Under the cockpit's command pipeline (cockpit-commands.ts) the answer kept for a key, and a create in doubt, are
//   stored per person and key, and `execute` is the effect: this service keeps nothing of a key itself.
// - A lane's title is the first line of its text, cleaned, and unique among the lanes the hub and the fleet know.
// - A lane lane.file opened is a lane at once (round 07): the session lanes take it from session.create's answer, so
//   its page, lane.act and the relay serve it before the node's next inventory lists it.
// - lane.file starts a lane only on a session host: a node the fleet has online now, whose session daemon answers.
// - A lane filed with no account named is given a login on its node (cockpit-views/rotation.ts). A named account is kept.
//   With no login that can work, the create names none, as it did before.
// - When the node refuses the login that choice made (it is gone, or signed out, since the last sweep), the lane is
//   filed once more with no account, under its own key. That refusal does not fail the owner's filing. A name the
//   owner gave is not filed again.
// - A lane.file whose create is in doubt keeps the node it went to and what it asked, for as long as a key's outcome
//   is kept (round 08, R7a). A retry with the same key asks that node again, with the same arguments, so the node
//   answers what became of the first try (its done key settles it), and never another node. With that node gone, the
//   retry answers in doubt. The fleet refuses the title once the first try's lane holds it (name_taken): that lane,
//   on that node, is the answer.
import { createHash, randomUUID } from "node:crypto";
import type { AccountItem, ErrorCode, ModuleId, SignInTarget } from "@morndo/cockpit-api";
import { parseSessionLaneId } from "@morndo/protocol";
import { nextLaneAccount } from "./cockpit-views/rotation.ts";
import { cockpitLaneId, OWNER_ID } from "./cockpit.ts";
import type { LaneIdentity } from "./lane-records.ts";
import type { OpOutcome, SessionLanes } from "./session-lanes.ts";

export type CommandOutcome =
  | { ok: true; laneId: string | null; stopRequestedAt?: number }
  | { ok: false; status: number; code: ErrorCode; detail: string; signIn?: SignInTarget };

// The fleet's key rule (apps/fleet/src/adapters/op-body.ts): a client's namespace, a colon, printable ASCII.
const FLEET_KEY = /^[a-z]{1,16}:[\x21-\x7e]{1,239}$/;
const TITLE_CHARS = 80;
const TITLE_TRIES = 20;
const STOP_WAIT_MS = 20_000;
const CREATE_MS = 30_000;
// How long a retry waits for the node's inventory to list the lane whose title the fleet holds: the fleet reserves a
// title after an answer for that inventory (apps/fleet router.ts), which a node sends every 2 s.
const INVENTORY_WAIT_MS = 4_000;
const ENDED = new Set(["exited", "failed"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const refused = (status: number, code: ErrorCode, detail: string): CommandOutcome => ({ ok: false, status, code, detail });

/**
 * A key of the fleet's form for the client's Idempotency-Key. None given: a fresh one, so a retry is a new command. The
 * owner's keys stay `cockpit:<key>`, so a retry across the upgrade that stored them still dedupes; another person's are
 * `cockpit:<person>/<key>`, hashed when it is too long or not printable.
 */
export function cockpitKey(raw: string | null, person: string = OWNER_ID): string {
  if (raw === null || raw === "") return `cockpit:${randomUUID()}`;
  const own = person === OWNER_ID ? raw : `${person}/${raw}`;
  const plain = `cockpit:${own}`;
  return FLEET_KEY.test(plain) ? plain : `cockpit:h${createHash("sha256").update(own).digest("hex").slice(0, 40)}`;
}

/** A lane's title from its text: the first line with words on it, control characters gone, cut to 80 characters. */
export function laneTitle(text: string): string {
  const line = text.split(/\r\n|\r|\n/).find(l => l.trim().length > 0) ?? "";
  const cleaned = line.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  const cut = Array.from(cleaned).slice(0, TITLE_CHARS).join("").trim();
  return cut.length > 0 ? cut : "New lane";
}

/** The title `n` tries in: the title itself first, then "title 2", "title 3". */
export function numberedTitle(title: string, n: number): string {
  return n <= 1 ? title : `${title} ${n}`;
}

// The same command, whatever the order of its fields: what a repeat of a key is compared by.
export function stableCommand(body: Record<string, unknown>): string {
  const stable = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
    if (isRecord(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
    return JSON.stringify(v) ?? "null";
  };
  return stable(body);
}
export function commandFingerprint(body: Record<string, unknown>): string {
  return createHash("sha256").update(stableCommand(body)).digest("hex");
}

// A refusal the fleet or the session gave, in the cockpit's words.
function failed(out: Extract<OpOutcome, { ok: false }>, what: string): CommandOutcome {
  if (out.executed === "maybe") return refused(409, "conflict", `The session host may have ${what}. Look at the lane before you try again.`);
  if (out.code === "unavailable" || out.code === "node_offline" || out.code === "timeout") return refused(409, "conflict", "No session host is connected.");
  if (out.code === "denied") return refused(403, "forbidden", "This node's policy protects that lane.");
  if (out.code === "bad_args") return refused(400, "badRequest", out.message);
  return refused(409, "conflict", out.message);
}

// The fleet refuses an unadvertised session.stop. The node checks lane.stop against its own policy.
function stopDisabled(out: Extract<OpOutcome, { ok: false }>, op: "lane.stop" | "session.stop"): boolean {
  if (out.executed !== "no") return false;
  if (op === "session.stop") return out.code === "unknown_op" && out.message === 'this node has no op "session.stop"';
  return out.code === "denied" && out.message === "this node's policy does not allow lane.stop";
}

// The node says this of a login it will not start: the name is not one it accepts, or the login is gone.
function accountRefused(out: Extract<OpOutcome, { ok: false }>): boolean {
  return out.executed === "no" && out.code === "bad_args" && out.message === "no such account on this node";
}

// A create in doubt: where it went and what it asked.
export type Placed = { at: number; print: string; node: string; args: Record<string, unknown>; title: string; engine: "claude" | "pty"; module?: ModuleId };

type ResolvedLane = (lane: LaneIdentity) => void;

/** Where a create in doubt is kept for one key: in the command store under the pipeline. */
export type PlacedState = { get(): Placed | undefined; set(placed: Placed): void; clear(): void };

export class SessionCommands {
  #lanes: SessionLanes;
  #now: () => number;
  #accounts: () => readonly AccountItem[];
  #filed = new Map<string, number>();                 // titles this hub filed lately, until the fleet lists them

  constructor(lanes: SessionLanes, now: () => number = Date.now, accounts: () => readonly AccountItem[] = () => []) {
    this.#lanes = lanes;
    this.#now = now;
    this.#accounts = accounts;
  }

  async closeLane(lane: LaneIdentity & { node: string }, key: string, person: string): Promise<CommandOutcome> {
    const protectedLane = () => refused(409, "conflict", "This lane can't be closed from here.");
    if (lane.name === this.#lanes.protectedTitle()) return protectedLane();

    const success = { ok: true, laneId: cockpitLaneId(lane.id) } as const;
    const session = parseSessionLaneId(lane.id);
    if (session && ENDED.has(this.#lanes.stateOf(session.sessionId) ?? "")) return success;
    const out = session
      ? await this.#lanes.op(session.node, "session.stop", { sessionId: session.sessionId, force: true }, { key, person })
      : await this.#lanes.stopWindow(lane.node, lane, key);
    if (out.ok) return success;
    if (session ? out.rpcCode === -32001 || out.rpcCode === -32003 : out.code === "no_pane") return success;
    if (out.code === "node_offline") return refused(409, "conflict", `${lane.node} is offline, so the lane can't be closed now.`);
    if (stopDisabled(out, session ? "session.stop" : "lane.stop")) return refused(409, "conflict", "Stopping is switched off here for now.");
    if (out.code === "denied" || out.code === "not_allowed") return protectedLane();
    if (out.executed === "maybe") return refused(409, "conflict", "The lane may have closed. Try again to check.");
    return refused(409, "conflict", out.message);
  }

  /**
   * The effect of lane.file, lane.act or lane.undoFile under the fleet key `key` (a command already shown to be new, or
   * the retry of one whose create is in doubt in `placed`). It remembers nothing else: the caller keeps the answer. The ops go to
   * the fleet as `person` (default: the owner), so the session runtime names the member who asked (A6).
   */
  async execute(body: Record<string, unknown>, key: string, print: string, placed: PlacedState, resolved?: ResolvedLane, person?: string): Promise<CommandOutcome> {
    if (body.type === "lane.file") return this.#file(body, key, print, placed, resolved, person);
    if (body.type === "lane.act") return this.#act(body, key, resolved, person);
    if (body.type === "lane.undoFile") return this.#undo(body, key, resolved, person);
    return refused(400, "badRequest", "The hub does not carry out that command.");
  }

  /**
   * A create in doubt past its day, whose arguments are gone: the node it went to is asked what became of the fleet key
   * (op.status), and nothing is created. The node's outcome is the answer; a node that only knows it started says the lane may
   * exist; one that does not know it, is gone, or fails leaves the first attempt unconfirmed.
   */
  async settleTrimmed(node: string, key: string, filed?: (id: string) => void): Promise<CommandOutcome> {
    const unconfirmed = refused(409, "conflict", "The first attempt cannot be confirmed. Send it again with a new key.");
    if (!this.#lanes.isHost(node)) return unconfirmed;
    const out = await this.#lanes.op(node, "op.status", { key });
    if (!out.ok) return unconfirmed;
    const status = isRecord(out.result) ? out.result : {};
    if (status.state === "started") {
      const named = typeof status.laneId === "string" && parseSessionLaneId(status.laneId) ? cockpitLaneId(status.laneId) : null;
      return refused(409, "conflict", `The first attempt may have made the lane${named === null ? "" : ` (${named})`}. Look in the lane list before you file it again.`);
    }
    const outcome = status.state === "done" && isRecord(status.outcome) ? status.outcome : null;
    const laneId = outcome !== null && typeof outcome.laneId === "string" && parseSessionLaneId(outcome.laneId) ? outcome.laneId : null;
    if (laneId === null) return unconfirmed;
    filed?.(laneId);
    return { ok: true, laneId: cockpitLaneId(laneId) };
  }

  async #file(body: Record<string, unknown>, key: string, print: string, state: PlacedState, resolved?: ResolvedLane, person?: string): Promise<CommandOutcome> {
    const placed = state.get();
    if (placed) return this.#again(placed, key, state, resolved, person);
    // No engine, or the palette's Auto, is Claude Code (N7).
    const engine = body.engine === undefined || body.engine === null || body.engine === "claude" || body.engine === "auto" ? "claude"
      : body.engine === "pty" ? "pty" : null;
    if (engine === null) return refused(400, "badRequest", "A lane's engine is claude or pty.");
    const text = typeof body.text === "string" ? body.text : "";
    if (text.trim().length === 0) return refused(400, "badRequest", "A new lane needs some text.");
    const node = this.#lanes.nodeForCreate();
    if (node === null) return refused(409, "conflict", "No session host is connected.");
    if (engine === "claude" && this.#lanes.claudeReadiness(node) === "missing") {
      return {
        ok: false, status: 409, code: "signInNeeded", detail: `Claude isn't signed in on ${node}.`,
        signIn: { node, runtime: "claude", account: "main" },
      };
    }
    const base = laneTitle(text);
    const now = this.#now();
    const ownerNamed = typeof body.account === "string" && body.account.length > 0;
    const account = this.#laneAccount(body, engine, node, now);
    for (const [title, at] of this.#filed) if (now - at > 60_000) this.#filed.delete(title);
    const reserved = this.#lanes.protectedTitle?.() ?? "manager";
    const taken = new Set([reserved, ...this.#lanes.titles(), ...(await this.#lanes.registeredNames() ?? []), ...this.#filed.keys()]);
    let tries = 0;
    for (let n = 1; tries < TITLE_TRIES; n++) {
      const title = numberedTitle(base, n);
      if (taken.has(title)) continue;
      tries += 1;
      const args = {
        title, engine, ...(engine === "claude" ? { prompt: text } : {}), ...(account === null ? {} : { account }),
      };
      state.set({ at: this.#now(), print, node, args, title, engine });
      const out = await this.#lanes.op(node, "session.create", args, { key, timeoutMs: CREATE_MS, ...(person === undefined ? {} : { person }) });
      if (!out.ok && out.code === "name_taken") { taken.add(title); continue; }
      if (!out.ok && account !== null && !ownerNamed && accountRefused(out)) {
        state.clear();
        const plain = { title, engine, ...(engine === "claude" ? { prompt: text } : {}) };
        state.set({ at: this.#now(), print, node, args: plain, title, engine });
        const again = await this.#lanes.op(node, "session.create", plain, {
          key: cockpitKey(null, person), timeoutMs: CREATE_MS, ...(person === undefined ? {} : { person }),
        });
        if (!again.ok) {
          if (again.executed === "no") state.clear();
          return failed(again, "opened the lane");
        }
        state.clear();
        return this.#opened(node, again.result, title, engine, resolved);
      }
      if (!out.ok) {
        if (out.executed === "no") state.clear();
        return failed(out, "opened the lane");
      }
      state.clear();
      return this.#opened(node, out.result, title, engine, resolved);
    }
    state.clear();
    return refused(409, "conflict", "Every title for this lane is taken. Name it differently.");
  }

  // The owner's name wins. Otherwise the login on this node that is next, and none when no login there is signed in.
  #laneAccount(body: Record<string, unknown>, engine: "claude" | "pty", node: string, now: number): string | null {
    if (engine !== "claude") return null;
    const named = body.account;
    if (typeof named === "string" && named.length > 0) return named;
    return nextLaneAccount(this.#accounts(), node, now);
  }

  // A retry of a create in doubt (round 08): to the node the first try went to, with its arguments and key, and to no
  // other node. That node's done key settles the first try (apps/node-agent's session.create): the lane it made, or a
  // create now if it made none. Its answer stays in doubt for another retry until one settles it.
  async #again(placed: Placed, key: string, state: PlacedState, resolved?: ResolvedLane, person?: string): Promise<CommandOutcome> {
    if (!this.#lanes.isHost(placed.node)) {
      return refused(409, "conflict", `The first try went to ${placed.node}, which is not connected now. Look at the lane list before you try again.`);
    }
    const out = await this.#lanes.op(placed.node, "session.create", placed.args, { key, timeoutMs: CREATE_MS, ...(person === undefined ? {} : { person }) });
    if (out.ok) {
      state.clear();
      return this.#opened(placed.node, out.result, placed.title, placed.engine, resolved);
    }
    if (out.code === "name_taken") {
      // The fleet holds the title: the first try's lane has it on that node, or the fleet keeps it for the node's next
      // inventory to list that lane. That inventory gets a moment to come.
      let laneId = await this.#lanes.laneNamed(placed.node, placed.title);
      for (const end = Date.now() + INVENTORY_WAIT_MS; laneId === null && Date.now() < end;) {
        await delay(250);
        laneId = await this.#lanes.laneNamed(placed.node, placed.title);
      }
      if (laneId !== null) {
        state.clear();
        this.#filed.set(placed.title, this.#now());
        resolved?.({ id: laneId, name: placed.title });
        return { ok: true, laneId: cockpitLaneId(laneId) };
      }
      return refused(409, "conflict", `The first try on ${placed.node} may still be starting. Look at the lane list before you try again.`);
    }
    return failed(out, "opened the lane");
  }

  #opened(node: string, result: unknown, title: string, engine: "claude" | "pty", resolved?: ResolvedLane): CommandOutcome {
    const laneId = this.#lanes.noteCreated(node, result, { title, engine })
      ?? (isRecord(result) && typeof result.laneId === "string" && parseSessionLaneId(result.laneId) ? result.laneId : null);
    this.#filed.set(title, this.#now());
    if (laneId !== null) resolved?.({ id: laneId, name: title });
    return { ok: true, laneId: laneId === null ? null : cockpitLaneId(laneId) };
  }

  async #act(body: Record<string, unknown>, key: string, resolved?: ResolvedLane, person?: string): Promise<CommandOutcome> {
    const row = typeof body.laneId === "string" ? this.#lanes.byCockpitId(body.laneId) : null;
    if (!row) return refused(404, "notFound", "No session lane with that id.");
    if (body.act === "release") return refused(400, "badRequest", "Releasing a session is the switch command's, on the manager's own machine.");
    const act = body.act === "stop" ? "session.stop" : body.act === "restart" ? "session.restart" : null;
    if (act === null) return refused(400, "badRequest", "That lane action is not carried out.");
    // A restart of an ended session starts a new process. It cannot account for the previous exit.
    const before = act === "session.restart" ? this.#lanes.stateOf(row.sessionId) : null;
    const stopRequestedAt = before === null || !ENDED.has(before) ? this.#now() : undefined;
    const args = { sessionId: row.sessionId };
    const out = await this.#lanes.op(row.node, act, args, { key, ...(person === undefined ? {} : { person }) });
    if (out.ok) {
      resolved?.({ id: row.laneId, name: row.title });
      return { ok: true, laneId: cockpitLaneId(row.laneId), ...(stopRequestedAt === undefined ? {} : { stopRequestedAt }) };
    }
    if (out.rpcCode === -32003) return refused(409, "conflict", "The session is not running.");
    if (out.rpcCode === -32004) return refused(409, "conflict", "The session is running.");
    if (act === "session.stop" && stopDisabled(out, act)) return refused(409, "conflict", "Stopping is switched off here for now.");
    const what = act === "session.stop" ? "stopped the session" : "restarted the session";
    return failed(out, what);
  }

  // R5a: undo stops the session, waits for it to end, then removes it. The folder it ran in stays with the node.
  async #undo(body: Record<string, unknown>, key: string, resolved?: ResolvedLane, person?: string): Promise<CommandOutcome> {
    const row = typeof body.laneId === "string" ? this.#lanes.byCockpitId(body.laneId) : null;
    if (!row) return refused(404, "notFound", "No session lane with that id.");
    const laneId = cockpitLaneId(row.laneId);
    if (!ENDED.has(this.#lanes.stateOf(row.sessionId) ?? "")) {
      const stopped = await this.#lanes.op(row.node, "session.stop", { sessionId: row.sessionId, force: true }, { key: `${key}:stop`, ...(person === undefined ? {} : { person }) });
      if (!stopped.ok && stopped.rpcCode !== -32003) return failed(stopped, "stopped the session");
      if (!(await this.#ended(row.node, row.sessionId, person))) return refused(409, "conflict", "The session did not stop in time. Undo it again.");
    }
    const removed = await this.#lanes.op(row.node, "session.remove", { sessionId: row.sessionId }, { key, ...(person === undefined ? {} : { person }) });
    if (removed.ok || removed.rpcCode === -32001) {
      resolved?.({ id: row.laneId, name: row.title });
      return { ok: true, laneId };
    }
    if (removed.rpcCode === -32004) return refused(409, "conflict", "The session did not stop in time. Undo it again.");
    return failed(removed, "removed the session");
  }

  // Whether the session ended within the wait: the lane's follow says so as soon as it hears it, and the daemon is
  // asked now and then in case the follow does not.
  async #ended(node: string, sessionId: string, person?: string): Promise<boolean> {
    const end = this.#now() + STOP_WAIT_MS;
    let asked = 0;
    while (this.#now() < end) {
      if (ENDED.has(this.#lanes.stateOf(sessionId) ?? "")) return true;
      if (this.#now() - asked >= 500) {
        asked = this.#now();
        const got = await this.#lanes.op(node, "session.get", { sessionId }, person === undefined ? {} : { person });
        if (got.ok && isRecord(got.result) && typeof got.result.state === "string" && ENDED.has(got.result.state)) return true;
        if (!got.ok && got.rpcCode === -32001) return true;
      }
      await delay(100);
    }
    return false;
  }
}

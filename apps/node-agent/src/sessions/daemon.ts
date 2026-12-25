// The node's client of morndo-sessiond (ADR-0046). One JSON-RPC connection per person, plus one named
// `morndo-node` for the agent's own inventory and subscriptions. The socket is the daemon's own default: never a
// flag, and this process never binds it.
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deniedBy, denyConfigFromEnv, denyRoots, resolvedRoots } from "@morndo/node-ops";
import { formatSessionLaneId, LIMITS, OP_RESULTS, parseBody, SESSION_ACCOUNT, SESSION_EVENT_AT, sessionTitle, type AgentMessage, type ClaudeReadiness, type FleetMessage, type Health, type OpArgs, type OpResult, type SessionSummary } from "@morndo/protocol";
import type { Spool } from "../relay/spool.ts";
import { effect, fail, ok, read, type EffectContext, type Failure, type OpTable, type Outcome, type ReadContext, type Settled } from "../ops/executor.ts";

const PROTOCOL = "1.3.0";
const NODE_CLIENT = "morndo-node";
const IDLE_MS = 10 * 60 * 1000;
const MAX_LINKS = 32;
const RETRY_CEILING_MS = 30_000;
const CLAUDE_CHECK_INTERVAL_MS = 60_000;
const CLAUDE_CHECK_MISSING_INTERVAL_MS = 10_000;
// The daemon may read the login shell (up to 10 s) before it runs the auth status (up to 10 s).
const CLAUDE_CHECK_TIMEOUT_MS = 25_000;
// While the socket file is there, a refused dial is the daemon still starting, not a long outage. Try again shortly.
const PRESENT_RETRY_MS = 200;
// A daemon that accepted the connection and stopped answering must not hold the inventory. Every call ends on its own:
// the node's own reads after 1 s. A read a person waits for has longer: a busy machine, or an item of some megabytes, takes
// the daemon more than a second. So has a call that acts, since the daemon answers it once its effect is recorded: once the
// process's keeper has logged the write, and session.restart and session.create once the agent CLI is up (its login
// environment, its start and its handshake, which the daemon waits 30 s for). Each budget ends inside the op's own
// deadline, so the fleet hears the node's answer, and START_CALL_MS ends before the daemon's own 30 s answer.
const DAEMON_CALL_MS = 1000;
const READ_CALL_MS = 15_000;
const ACT_CALL_MS = 15_000;
const START_CALL_MS = 29_000;
const DEADLINE_ROOM_MS = 500;

// The budget of a call made for an op: its own, inside what is left of the op's deadline.
function opBudget(base: number, ctx?: ReadContext): number {
  if (!ctx) return base;
  return Math.max(DAEMON_CALL_MS, Math.min(base, ctx.remainingMs() - DEADLINE_ROOM_MS));
}

// From this protocol on, the acting calls take an idempotency key, and the daemon answers a repeat of one with its
// first outcome and does nothing again.
function keyedProtocol(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return major === 1 && minor !== undefined && minor >= 5;
}

// A daemon call's params with the op's key as its idempotency key. A daemon from before keys reads past it.
function keyed(params: Record<string, unknown>, key: string | undefined): Record<string, unknown> {
  return key === undefined ? params : { ...params, idempotencyKey: key };
}

// The key of a create's first prompt: the create's own, so a create settled later sends the prompt at most once.
function promptKey(key: string | undefined): string | undefined {
  return key === undefined ? undefined : `${key}:prompt`;
}
const UNKNOWN_SESSION = -32001;
const SESSION_READS = ["session.list", "session.get", "session.history", "session.item", "session.action"] as const;
// Inventory sessions stay well inside the 512 KiB frame, with room left for the tmux panes.
const SESSIONS_BUDGET = 200_000;
// The name #freshLaneDir gives a lane folder it makes: 8 random bytes, hex.
const MADE_DIR = /^[0-9a-f]{16}$/;
// Creates whose outcome is in doubt, kept for a repeat of their key to settle; the oldest go past this many.
const CREATING_MAX = 256;

// The session reads are what let a node show sessions. A policy with none of them gets no sessions cap,
// no inventory rows, and no session.sub.
export function sessionsPermitted(ops: readonly string[]): boolean {
  return SESSION_READS.some(op => ops.includes(op));
}

// `unit` is in [0, 1). A socket that is there and refusing waits 200 ms. A missing socket waits from 1 s to 30 s, full jitter.
export function retryDelayMs(present: boolean, fails: number, unit: number): { wait: number; fails: number } {
  if (present) return { wait: PRESENT_RETRY_MS, fails };
  const ceiling = Math.min(RETRY_CEILING_MS, 1000 * 2 ** Math.min(fails, 15));
  const span = Math.max(0, ceiling - 1000);
  const wait = 1000 + Math.floor(unit * (span + (span > 0 ? 1 : 0)));
  return { wait: Math.min(ceiling, wait), fails: Math.min(fails + 1, 15) };
}

// The directory of the /tmp fallback. The daemon creates it mode 0700 and owned by this user. A symlink is not it.
export function runtimeDirPrivate(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) return false;
    return (st.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

// A path the caller named, or one under XDG_RUNTIME_DIR or TMPDIR, is the one they asked for. The /tmp fallback is
// dialed only when that directory is this user's and mode 0700.
export function sessionSocketTrusted(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.MORNDO_SESSIOND_SOCKET) return true;
  if (env.XDG_RUNTIME_DIR) return true;
  if (process.platform === "darwin" && env.TMPDIR) return true;
  return runtimeDirPrivate(dirname(sessionSocketPath(env)));
}

export type SessiondHealth = NonNullable<Health["sessiond"]>;

type Note = (method: string, params: Record<string, unknown>, by: string) => void;

// rpc: the daemon refused. dropped: the connection went with the request on it. unanswered: the request was on the
// socket and no answer came in time. down: the request never left (no daemon, no connection, or not written).
type DaemonErrorKind = "rpc" | "dropped" | "unanswered" | "down" | "bad_args";

class DaemonError extends Error {
  kind: DaemonErrorKind;
  rpcCode?: number;
  constructor(kind: DaemonErrorKind, message: string, rpcCode?: number) {
    super(message);
    this.name = "DaemonError";
    this.kind = kind;
    if (rpcCode !== undefined) this.rpcCode = rpcCode;
  }
}

// One call on the session socket, then the link is closed. The switch command uses it on this machine.
export async function withSession<T>(socketPath: string, run: (call: (method: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<T>): Promise<T> {
  const link = await Link.open(socketPath, "morndo-switch", () => {}, () => {}, () => {});
  try { return await run((method, params) => link.call(method, params)); }
  finally { link.close(); }
}

export function sessionSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.MORNDO_SESSIOND_SOCKET;
  if (named !== undefined && named !== "") return named;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "morndo-sessions", "sessiond.sock");
  if (process.platform === "darwin" && env.TMPDIR) return join(env.TMPDIR, "morndo-sessions", "sessiond.sock");
  return join("/tmp", `morndo-${process.getuid?.() ?? 0}`, "sessiond.sock");
}

function canRun(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

// Installed where the updater puts the link, or at a path this node's own config names. The process PATH is not
// consulted: a service unit does not have one worth trusting.
export function sessiondInstalled(home: string, configured?: string): boolean {
  if (typeof configured === "string" && configured !== "" && canRun(configured)) return true;
  return canRun(join(home, ".local", "bin", "morndo-sessiond"));
}

// One session title must not make the inventory frame fail. Control characters become spaces, and the result is cut
// to the window-name length. A title a create sets is still checked whole, before the session exists.
export function inventoryTitle(title: string): string {
  return sessionTitle(title);
}

function fitWord(value: string, max: number): string | undefined {
  const cleaned = Array.from(value.replace(/\p{Cc}/gu, "").trim()).slice(0, max).join("");
  return cleaned.length > 0 ? cleaned : undefined;
}

function fitLabel(value: string): string | undefined {
  const cut = Array.from(value).slice(0, 200).join("");
  return cut.length > 0 ? cut : undefined;
}

function fitAccount(value: string): string | undefined {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(value) ? value : undefined;
}

function loginShell(): string {
  const shell = process.env.SHELL?.trim();
  return shell && shell.startsWith("/") ? shell : "/bin/sh";
}

function realDir(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

// A lane folder goes with its lane only while it holds nothing: rmdir refuses a folder with anything in it, so the
// person's work is kept (hub relay round 05, ruled on test 40; round 07). This node never deletes a folder
// recursively: every removal is this, of a folder it made.
function dropIfEmpty(dir: string): void {
  try { rmdirSync(dir); } catch { /* not empty, or already gone: kept as it is */ }
}

// `written`: whether the request is on the socket, so the daemon may carry it out whatever becomes of the answer.
type Waiter = { resolve: (v: unknown) => void; reject: (e: DaemonError) => void; written: () => boolean };

// What an acting call that failed answers. The daemon's refusal ran nothing (rejected, executed "no"). A request that
// was on the socket when its connection dropped or its answer did not come may have been carried out: internal, "maybe",
// and the done key stays started. Only a request that never left is unavailable, executed "no".
function actFailed(e: unknown): Failure {
  const err = e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering");
  if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
  if (err.kind === "bad_args") return fail("bad_args", err.message);
  if (err.kind === "dropped" || err.kind === "unanswered") return fail("internal", err.message);
  return fail("unavailable", err.message);
}

// The daemon's create and get results are `{ session: SessionInfo }`. The test daemon returns the session itself.
function sessionRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const body = raw as Record<string, unknown>;
  const nested = body.session;
  if (nested && typeof nested === "object" && typeof (nested as { sessionId?: unknown }).sessionId === "string") return nested as Record<string, unknown>;
  return body;
}

function sessionIdOf(raw: unknown): string {
  const id = sessionRecord(raw).sessionId;
  return typeof id === "string" ? id : "";
}

class Link {
  readonly name: string;
  version = "";
  // The protocol the daemon answered initialize with.
  protocol = "";
  #socket: Socket;
  #raw = Buffer.alloc(0);
  #next = 0;
  #wait = new Map<number, Waiter>();
  #idle: ReturnType<typeof setTimeout> | null = null;
  #intentional = false;
  #alive = true;
  #onNote: Note;
  #onDrop: (link: Link) => void;
  #onIdle: (link: Link) => void;

  private constructor(socket: Socket, name: string, onNote: Note, onDrop: (link: Link) => void, onIdle: (link: Link) => void) {
    this.#socket = socket;
    this.name = name;
    this.#onNote = onNote;
    this.#onDrop = onDrop;
    this.#onIdle = onIdle;
  }

  static open(path: string, name: string, onNote: Note, onDrop: (link: Link) => void, onIdle: (link: Link) => void): Promise<Link> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      let settled = false;
      const failOpen = (message: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new DaemonError("down", message));
      };
      socket.setTimeout(3000, () => failOpen("the session daemon did not answer"));
      socket.on("error", () => failOpen("the session daemon is not answering"));
      socket.on("close", () => failOpen("the session daemon is not answering"));
      const link = new Link(socket, name, onNote, onDrop, onIdle);
      link.#arm();
      socket.on("connect", () => {
        void link.call("initialize", { protocolVersion: PROTOCOL, client: { name, version: "0.0.0" } }).then(result => {
          if (settled) return;
          const major = result && typeof result === "object" && "protocolVersion" in result ? String((result as { protocolVersion?: unknown }).protocolVersion).split(".")[0] : "";
          const version = result && typeof result === "object" && "server" in result ? (result as { server?: { version?: unknown } }).server?.version : undefined;
          if (major !== "1" || typeof version !== "string" || version === "") {
            failOpen("the session daemon speaks another protocol");
            return;
          }
          settled = true;
          socket.setTimeout(0);
          link.version = version;
          link.protocol = String((result as { protocolVersion?: unknown }).protocolVersion);
          link.touch();
          resolve(link);
        }).catch((e: unknown) => failOpen(e instanceof Error ? e.message : "the session daemon is not answering"));
      });
    });
  }

  get alive(): boolean { return this.#alive && !this.#socket.destroyed; }

  touch(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = setTimeout(() => { this.#idle = null; this.#onIdle(this); }, IDLE_MS);
  }

  // A request that is on the socket may be carried out whatever becomes of its answer: a timeout or a lost connection
  // after the write is in doubt ("unanswered", "dropped"), and only a request that never left is "down".
  call(method: string, params: Record<string, unknown>, budgetMs = DAEMON_CALL_MS): Promise<unknown> {
    this.touch();
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      let written = false;
      const timer = setTimeout(() => {
        if (!this.#wait.has(id)) return;
        this.#wait.delete(id);
        reject(written
          ? new DaemonError("unanswered", "the session daemon did not answer in time; the call may have been carried out")
          : new DaemonError("down", "the session daemon accepted the connection and stopped answering"));
      }, budgetMs);
      const finish = (run: () => void) => { clearTimeout(timer); run(); };
      this.#wait.set(id, {
        resolve: value => finish(() => resolve(value)),
        reject: error => finish(() => reject(error)),
        written: () => written,
      });
      try {
        // A write the socket fails before it left takes `written` back: that request never reached the daemon.
        this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, error => { if (error) written = false; });
        written = !this.#socket.destroyed;
      } catch { this.#lost(); }
    });
  }

  close(): void {
    this.#intentional = true;
    if (this.#idle) clearTimeout(this.#idle);
    this.#alive = false;
    this.#socket.destroy();
    this.#lost();
  }

  #arm(): void {
    this.#socket.on("data", (chunk: Buffer) => {
      const data = Buffer.from(chunk);
      this.#raw = this.#raw.length === 0 ? data : Buffer.concat([this.#raw, data]);
      let nl = this.#raw.indexOf(0x0a);
      while (nl >= 0) {
        const line = this.#raw.subarray(0, nl).toString("utf8");
        this.#raw = Buffer.from(this.#raw.subarray(nl + 1));
        if (line.trim()) this.#line(line);
        nl = this.#raw.indexOf(0x0a);
      }
    });
    this.#socket.on("close", () => {
      const intentional = this.#intentional;
      this.#alive = false;
      this.#lost();
      if (!intentional) this.#onDrop(this);
    });
  }

  #line(line: string): void {
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try { msg = JSON.parse(line) as typeof msg; } catch { return; }
    if (typeof msg.method === "string") {
      const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params as Record<string, unknown> : {};
      this.#onNote(msg.method, params, this.name);
    }
    if (typeof msg.id !== "number") return;
    const waiter = this.#wait.get(msg.id);
    if (!waiter) return;
    this.#wait.delete(msg.id);
    if (msg.error) {
      const code = typeof msg.error.code === "number" ? msg.error.code : -32000;
      waiter.reject(new DaemonError("rpc", typeof msg.error.message === "string" ? msg.error.message : "the session daemon refused", code));
      return;
    }
    waiter.resolve(msg.result);
  }

  #lost(): void {
    const waiting = [...this.#wait.values()];
    this.#wait.clear();
    for (const waiter of waiting) {
      waiter.reject(waiter.written()
        ? new DaemonError("dropped", "the session daemon connection dropped")
        : new DaemonError("down", "the session daemon connection dropped before the call was sent"));
    }
  }
}

// `at`: the daemon's time for the event (its envelope's), passed on to the fleet when it reads as one.
type Queued = { seq: number; event: Record<string, unknown>; at: string | undefined; bytes: number };
type LiveSub = {
  subId: string; sessionId: string; credit: number; lastSent: number; active: boolean; queue: Queued[]; queuedBytes: number;
  replaying: boolean; replayReady: boolean; replayUntil: number;
  // The daemon has not said yet where this subscription starts: its events wait in the queue.
  opening: boolean;
};

export type SessionDaemonOptions = {
  node: string; home: string; stateDir: string; sessiond?: string; lanesRoot?: string;
  log: { warn(m: string, e?: unknown): void };
  protected?: readonly string[]; reads?: boolean;
  // Window names listed right now. A protected title is not created while one of them is that name.
  windows?: () => readonly string[];
  claudeCheckIntervalMs?: number;
  claudeCheckMissingIntervalMs?: number;
  claudeCheckTimeoutMs?: number;
};

export class SessionDaemon {
  #node: string;
  #home: string;
  #stateDir: string;
  #sessiond: string | undefined;
  #lanesRoot: string | null;
  #rows: SessionSummary[] = [];
  #log: SessionDaemonOptions["log"];
  #links = new Map<string, Link>();
  #order: string[] = [];
  #opening = new Map<string, Promise<Link>>();
  #state: SessiondHealth = { state: "absent" };
  #claudeReadiness: ClaudeReadiness = "unknown";
  #claudeCheck: AbortController | null = null;
  #claudeWake: AbortController | null = null;
  readonly #claudeCheckIntervalMs: number;
  readonly #claudeCheckMissingIntervalMs: number;
  readonly #claudeCheckTimeoutMs: number;
  #version = "";
  #known = false;
  #watching = false;
  // Set by stop() until the next watch(): a connection that is still opening then is closed, not kept.
  #stopped = false;
  #fails = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #watch: FSWatcher | null = null;
  #subs = new Map<string, LiveSub>();
  // The last seq handed to the lane log, per session. A replay at or below it is the same event.
  #handed = new Map<string, number>();
  #titles = new Map<string, string>();
  #accounts = new Map<string, string>();
  #activeAt = new Map<string, string>();
  #ended = new Set<string>();
  #requests = new Map<string, number>();
  #watched = new Set<string>();
  // A create whose daemon call dropped or went unanswered (hub relay round 07), by its done key: the folder this node
  // made for it and, once the daemon named it, the session. A repeat of the key settles it (#settleCreate). Kept in
  // memory only: after a restart a repeat stays uncertain.
  #creating = new Map<string, { cwd: string; sessionId?: string }>();
  #protected: readonly string[];
  #windows: () => readonly string[];
  #reads: boolean;
  #omitted = 0;
  #spool: Pick<Spool, "append"> | null = null;
  #kick: () => void = () => {};
  #emit: (m: AgentMessage) => void = () => {};
  #pulse: () => void = () => {};
  #now: () => number = () => Date.now();

  constructor(o: SessionDaemonOptions) {
    this.#node = o.node;
    this.#home = o.home;
    this.#stateDir = o.stateDir;
    this.#sessiond = o.sessiond;
    this.#lanesRoot = o.lanesRoot ?? null;
    this.#log = o.log;
    this.#protected = o.protected ?? [];
    this.#windows = o.windows ?? (() => []);
    this.#reads = o.reads ?? true;
    this.#claudeCheckIntervalMs = o.claudeCheckIntervalMs ?? CLAUDE_CHECK_INTERVAL_MS;
    this.#claudeCheckMissingIntervalMs = o.claudeCheckMissingIntervalMs ?? CLAUDE_CHECK_MISSING_INTERVAL_MS;
    this.#claudeCheckTimeoutMs = o.claudeCheckTimeoutMs ?? CLAUDE_CHECK_TIMEOUT_MS;
  }

  sessionsOmitted(): number { return this.#omitted; }

  health(): SessiondHealth | undefined {
    if (!this.#known) return undefined;
    const state = this.#state;
    return state.state === "up" ? { ...state, claude: this.#claudeReadiness } : state;
  }

  refreshClaudeReadiness(): void {
    this.#claudeWake?.abort();
  }

  attach(o: { spool: Pick<Spool, "append">; kick: () => void; emit: (m: AgentMessage) => void; pulse: () => void; now: () => number }): void {
    this.#spool = o.spool;
    this.#kick = o.kick;
    this.#emit = o.emit;
    this.#pulse = o.pulse;
    this.#now = o.now;
  }

  watch(): void {
    this.#stopped = false;
    this.#watching = true;
    this.#armWatch();
    this.#startClaudeChecks();
    void this.#ensure();
  }

  stop(): void {
    this.#stopped = true;
    this.#watching = false;
    this.#stopClaudeChecks();
    if (this.#timer) clearTimeout(this.#timer);
    this.#watch?.close();
    this.#watch = null;
    for (const link of this.#links.values()) link.close();
    this.#links.clear();
    this.#order = [];
  }

  ops(): Pick<OpTable,
    "session.create" | "session.list" | "session.get" | "session.send" | "session.answer" | "session.interrupt" |
    "session.stop" | "session.restart" | "session.remove" | "session.setModel" | "session.setPermissionMode" |
    "session.history" | "session.item" | "session.action" | "session.input" | "session.resize"> {
    const run = async <T>(personId: string, method: string, params: Record<string, unknown>, ctx?: ReadContext): Promise<T> => {
      try {
        const link = await this.#link(personId);
        return await link.call(method, params, opBudget(READ_CALL_MS, ctx)) as T;
      } catch (e) { throw e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering"); }
    };
    const mapped = (e: unknown) => {
      const err = e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering");
      if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
      if (err.kind === "bad_args") return fail("bad_args", err.message);
      if (err.kind === "dropped") return fail("internal", err.message);
      return fail("unavailable", err.message);
    };
    const personOf = (as: { personId: string }) => {
      if (as.personId === NODE_CLIENT) throw new DaemonError("bad_args", "morndo-node is the agent's session link, not a person");
      return as.personId;
    };
    return {
      "session.list": read(async (a, ctx) => {
        try {
          const listed = await run<{ sessions?: Record<string, unknown>[] }>(personOf(a.as), "session.list", {}, ctx);
          return ok<"session.list">({ sessions: (listed.sessions ?? []).map(s => this.#summary(s)) });
        } catch (e) { return mapped(e); }
      }),
      // The inventory's row, and the daemon's SessionInfo whole under `session`: what the session protocol's
      // session.get answers, for the relay (hub relay round 07).
      "session.get": read(async (a, ctx) => {
        try {
          const record = sessionRecord(await run(personOf(a.as), "session.get", { sessionId: a.sessionId }, ctx));
          const whole = typeof record.sessionId === "string" && typeof record.lastSeq === "number" ? { session: { ...record, sessionId: record.sessionId, lastSeq: record.lastSeq } } : {};
          return ok<"session.get">({ ...this.#summary(record), ...whole });
        }
        catch (e) { return mapped(e); }
      }),
      "session.history": read(async (a, ctx) => {
        try {
          const params: Record<string, unknown> = { sessionId: a.sessionId, ...(a.before === undefined ? {} : { before: a.before }), ...(a.limit === undefined ? {} : { limit: a.limit }) };
          const history = await run<{ items?: unknown[]; more?: boolean }>(personOf(a.as), "session.history", params, ctx);
          return ok<"session.history">({ items: history.items ?? [], more: history.more === true });
        } catch (e) { return mapped(e); }
      }),
      "session.item": read(async (a, ctx) => {
        try {
          const raw = await run(personOf(a.as), "session.item", { sessionId: a.sessionId, itemId: a.itemId }, ctx);
          const result = parseBody(OP_RESULTS["session.item"], raw);
          if (!result) return fail("internal", "the session daemon's item does not fit session.item");
          return ok<"session.item">(result);
        } catch (e) { return mapped(e); }
      }),
      "session.input": effect(a => `session:${a.sessionId}`, async (a, ctx) => this.#ok(a.as.personId, "session.input", { sessionId: a.sessionId, data: a.data }, opBudget(ACT_CALL_MS, ctx))),
      "session.resize": effect(a => `session:${a.sessionId}`, async (a, ctx) => this.#ok(a.as.personId, "session.resize", { sessionId: a.sessionId, cols: a.cols, rows: a.rows }, opBudget(ACT_CALL_MS, ctx))),
      "session.create": effect(a => `session:${a.title}`, async (a, ctx) => this.#create(a, ctx), async (a, key) => this.#settleCreate(a, key)),
      // The op's key is the daemon call's idempotency key, and a try in doubt is settled by asking the daemon about it.
      "session.send": effect(
        a => `session:${a.sessionId}`,
        async (a, ctx) => this.#ok(a.as.personId, "session.send", keyed({ sessionId: a.sessionId, text: a.text }, ctx.key), opBudget(ACT_CALL_MS, ctx)),
        async (a, key) => this.#settleKeyed(a.as.personId, "session.send", { sessionId: a.sessionId, text: a.text }, key, ACT_CALL_MS),
      ),
      "session.answer": effect(
        a => `session:${a.sessionId}`,
        async (a, ctx) => this.#ok(a.as.personId, "session.answer", keyed({ sessionId: a.sessionId, actionId: a.actionId, answer: a.answer }, ctx.key), opBudget(ACT_CALL_MS, ctx)),
        async (a, key) => this.#settleKeyed(a.as.personId, "session.answer", { sessionId: a.sessionId, actionId: a.actionId, answer: a.answer }, key, ACT_CALL_MS),
      ),
      "session.interrupt": effect(
        a => `session:${a.sessionId}`,
        async (a, ctx) => this.#ok(a.as.personId, "session.interrupt", keyed({ sessionId: a.sessionId }, ctx.key), opBudget(ACT_CALL_MS, ctx)),
        async (a, key) => this.#settleKeyed(a.as.personId, "session.interrupt", { sessionId: a.sessionId }, key, ACT_CALL_MS),
      ),
      "session.stop": effect(a => `session:${a.sessionId}`, async (a, ctx) => {
        if (this.#held(a.sessionId)) return fail("denied", "this node's policy protects that lane from lane.stop");
        return this.#ok(a.as.personId, "session.stop", { sessionId: a.sessionId, ...(a.force === undefined ? {} : { force: a.force }) }, opBudget(ACT_CALL_MS, ctx));
      }),
      // The daemon answers a restart once the agent CLI is up.
      "session.restart": effect(
        a => `session:${a.sessionId}`,
        async (a, ctx) => this.#ok(a.as.personId, "session.restart", keyed({ sessionId: a.sessionId }, ctx.key), opBudget(START_CALL_MS, ctx)),
        async (a, key) => this.#settleKeyed(a.as.personId, "session.restart", { sessionId: a.sessionId }, key, START_CALL_MS),
      ),
      "session.remove": effect(a => `session:${a.sessionId}`, async (a, ctx) => {
        // The fleet refuses release from every caller. The switch stops and removes on this machine, through
        // the session daemon, and never asks the node for release.
        if (a.release === true) return fail("not_allowed", "releasing a session is the switch command's, on the manager's own machine");
        if (this.#held(a.sessionId)) return fail("denied", "this node's policy protects that lane from lane.stop");
        const folder = await this.#madeFolder(a.sessionId);
        const deadline = Date.now() + Math.max(0, Math.min(ctx.remainingMs() - 200, 15_000));
        let out = await this.#ok(a.as.personId, "session.remove", { sessionId: a.sessionId }, opBudget(ACT_CALL_MS, ctx));
        while (!out.ok && out.error.detail?.rpcCode === -32004 && Date.now() < deadline) {
          await delay(100);
          out = await this.#ok(a.as.personId, "session.remove", { sessionId: a.sessionId }, opBudget(ACT_CALL_MS, ctx));
        }
        if (out.ok) {
          this.#endSession(a.sessionId, "removed");
          if (folder !== null) dropIfEmpty(folder);
        }
        return out;
      }),
      "session.setModel": effect(a => `session:${a.sessionId}`, async (a, ctx) => {
        if (this.#held(a.sessionId)) return fail("denied", "this node's policy protects that lane from lane.stop");
        return this.#ok(a.as.personId, "session.setModel", { sessionId: a.sessionId, model: a.model }, opBudget(ACT_CALL_MS, ctx));
      }),
      "session.setPermissionMode": effect(a => `session:${a.sessionId}`, async (a, ctx) => {
        if (this.#held(a.sessionId)) return fail("denied", "this node's policy protects that lane from lane.stop");
        return this.#ok(a.as.personId, "session.setPermissionMode", { sessionId: a.sessionId, mode: a.mode }, opBudget(ACT_CALL_MS, ctx));
      }),
      "session.action": read(async (a, ctx) => {
        try { return ok<"session.action">(await run<OpResult["session.action"]>(personOf(a.as), "session.action", { sessionId: a.sessionId, actionId: a.actionId }, ctx)); }
        catch (e) { return mapped(e); }
      }),
    };
  }

  // The one live session of this title. None, or more than one, is not a claimant.
  sessionNamed(title: string): { sessionId: string } | null {
    const rows = this.#rows.filter(r => r.title === title && r.sessionId !== "" && r.state !== "exited" && r.state !== "failed" && r.state !== "stuck");
    const one = rows.length === 1 ? rows[0] : undefined;
    return one ? { sessionId: one.sessionId } : null;
  }

  async summaries(): Promise<SessionSummary[]> {
    if (!this.#reads) { this.#omitted = 0; return []; }
    if (this.#state.state === "absent") return [];
    if (this.#state.state === "down") return this.#rows;
    // Only what was followed before the list was asked can be missing from it: a session made meanwhile is not.
    const followed = new Set([...this.#watched, ...[...this.#subs.values()].filter(sub => sub.active).map(sub => sub.sessionId)]);
    try {
      const listed = await (await this.#link(NODE_CLIENT)).call("session.list", {}) as { sessions?: Record<string, unknown>[] };
      const rows = (listed.sessions ?? []).map(s => this.#summary(s)).filter(r => this.#shown(r));
      if (this.#state.state === "stuck") this.#publish({ state: "up", version: this.#version || "0" });
      const isEnded = (r: SessionSummary) => r.state === "exited" || r.state === "failed";
      const ended = rows.filter(isEnded);
      for (const row of ended) { this.#ended.add(row.sessionId); this.#watched.delete(row.sessionId); }
      const live = rows.filter(r => !isEnded(r));
      // A session restarted since it ended: its lane events count again.
      for (const row of live) this.#ended.delete(row.sessionId);
      const newest = (a: SessionSummary, b: SessionSummary) => this.#activity(b).localeCompare(this.#activity(a));
      live.sort(newest);
      ended.sort(newest);
      // Hub relay R5a: live sessions first, newest activity first, then the sessions that ended, most recent first,
      // while they fit. A stopped lane stays a lane, and can restart, until it is removed. An ended session past the
      // frame cap is no longer recent: it is not counted as one left out.
      const kept: SessionSummary[] = [];
      let bytes = 2;
      let keptLive = 0;
      for (const row of [...live, ...ended]) {
        const n = Buffer.byteLength(JSON.stringify(row));
        const extra = kept.length === 0 ? n : n + 1;
        if (kept.length > 0 && bytes + extra > SESSIONS_BUDGET) break;
        kept.push(row);
        bytes += extra;
        if (!isEnded(row)) keptLive += 1;
      }
      this.#omitted = live.length - keptLive;
      this.#rows = kept;
      const ids = new Set(rows.map(r => r.sessionId));
      // A session the daemon no longer has ends its subscriptions, whether the node watched it or a client followed it.
      for (const id of followed) if (id !== "" && !ids.has(id)) this.#endSession(id, "removed");
      for (const row of live) if (!this.#watched.has(row.sessionId)) void this.#watchSession(row.sessionId, row.title);
      return kept;
    } catch (e) {
      // The list was asked and no answer came: the daemon is there and stuck.
      if (e instanceof DaemonError && (e.kind === "unanswered" || (e.kind === "down" && e.message.includes("stopped answering")))) {
        this.#publish({ state: "stuck", reason: e.message });
        // A session that had ended stays ended: only a live one can be stuck behind the daemon.
        this.#rows = this.#rows.map(r => (r.state === "exited" || r.state === "failed" ? r : { ...r, state: "stuck" }));
      }
      return this.#rows;
    }
  }

  // The fleet connection that asked for the session subscriptions ended, or a new one was welcomed (D6): they all end
  // with it, and no frame goes for any of them; a fleet that welcomes this node again subscribes anew. A session no one
  // follows any more is no longer read from the daemon; one whose lane events the node watches is read on.
  endFleetSubscriptions(): void {
    const followed = new Set<string>();
    for (const sub of this.#subs.values()) {
      sub.active = false;
      followed.add(sub.sessionId);
    }
    this.#subs.clear();
    for (const sessionId of followed) {
      if (this.#watched.has(sessionId)) continue;
      void this.#link(NODE_CLIENT).then(link => link.call("session.unsubscribe", { sessionId })).catch(() => { /* already gone */ });
    }
  }

  async onFleet(msg: Extract<FleetMessage, { t: "session.sub" | "session.credit" | "session.unsub" }>): Promise<void> {
    if (!this.#reads) return;
    if (msg.t === "session.sub") {
      for (const [id, old] of [...this.#subs]) {
        if (old.sessionId !== msg.sessionId) continue;
        old.active = false;
        this.#subs.delete(id);
      }
      const sub: LiveSub = {
        subId: msg.subId, sessionId: msg.sessionId, credit: msg.credit, lastSent: (msg.fromSeq ?? 1) - 1, active: true, queue: [], queuedBytes: 0,
        replaying: msg.fromSeq !== undefined, replayReady: msg.fromSeq === undefined, replayUntil: 0,
        opening: true,
      };
      this.#subs.set(msg.subId, sub);
      // The fleet connection that asked may end while the daemon is asked: then nothing more is sent for it.
      const current = () => this.#subs.get(msg.subId) === sub;
      try {
        const link = await this.#link(NODE_CLIENT);
        if (!current()) return;
        if (msg.fromSeq !== undefined) {
          const got = await link.call("session.get", { sessionId: msg.sessionId });
          if (!current()) return;
          const last = sessionRecord(got).lastSeq;
          sub.replayUntil = typeof last === "number" ? last : 0;
          sub.replayReady = true;
        }
        const params: Record<string, unknown> = { sessionId: msg.sessionId, ...(msg.fromSeq === undefined ? {} : { fromSeq: msg.fromSeq }) };
        const result = await link.call("session.subscribe", params) as { mode?: string; snapshot?: unknown };
        if (!current()) return;
        if (result.mode === "snapshot") {
          sub.replaying = false;
          const snap = result.snapshot as { session?: { lastSeq?: unknown; pendingActions?: unknown } } | undefined;
          const floor = typeof snap?.session?.lastSeq === "number" ? snap.session.lastSeq : 0;
          sub.lastSent = floor;
          if (typeof snap?.session?.pendingActions === "number") this.#requests.set(msg.sessionId, snap.session.pendingActions);
          this.#emit({ v: 1, t: "ev.session.snapshot", subId: msg.subId, snapshot: result.snapshot ?? {} });
        }
        // Events read in the same chunk as the answer came before this line: they go on from the start it named.
        sub.opening = false;
        this.#flush(sub);
      } catch (e) {
        if (!current()) return;
        const gone = e instanceof DaemonError && e.kind === "rpc" && e.rpcCode === UNKNOWN_SESSION;
        const reason = gone ? "removed" : e instanceof DaemonError && e.kind === "rpc" ? "resync" : "daemon_restart";
        sub.active = false;
        if (gone) this.#watched.delete(msg.sessionId);
        this.#emit({ v: 1, t: "ev.session.end", subId: msg.subId, reason });
      }
      return;
    }
    if (msg.t === "session.credit") {
      const sub = this.#subs.get(msg.subId);
      if (!sub || !sub.active) return;
      sub.credit += msg.n;
      this.#flush(sub);
      return;
    }
    const sub = this.#subs.get(msg.subId);
    if (!sub) return;
    sub.active = false;
    this.#subs.delete(msg.subId);
    const keep = [...this.#subs.values()].some(s => s.sessionId === sub.sessionId && s.active) || this.#watched.has(sub.sessionId);
    if (!keep) {
      try { await (await this.#link(NODE_CLIENT)).call("session.unsubscribe", { sessionId: sub.sessionId }); } catch { /* already gone */ }
    }
    this.#emit({ v: 1, t: "ev.session.end", subId: msg.subId, reason: "unsubscribed" });
  }

  async #ok<O extends "session.send" | "session.answer" | "session.interrupt" | "session.stop" | "session.restart" | "session.remove" | "session.setModel" | "session.setPermissionMode" | "session.input" | "session.resize">(
    personId: string, method: string, params: Record<string, unknown>, budgetMs: number,
  ): Promise<Outcome<O>> {
    if (personId === NODE_CLIENT) return fail("bad_args", "morndo-node is the agent's session link, not a person");
    try {
      await (await this.#link(personId)).call(method, params, budgetMs);
      return { ok: true, result: { ok: true } } as Outcome<O>;
    } catch (e) {
      return actFailed(e);
    }
  }

  #deny(): string[] {
    return resolvedRoots(denyRoots(this.#home, this.#stateDir, denyConfigFromEnv(process.env)));
  }

  // A folder the caller named. It has to be a real directory this node allows. This never creates one.
  #namedDir(path: string): { cwd: string } | { code: "bad_args" | "denied"; message: string } {
    const cwd = realDir(path);
    if (!cwd) return { code: "bad_args", message: "cwd is not a directory on this node" };
    if (deniedBy(cwd, this.#deny())) return { code: "denied", message: "lanes may not start in that directory" };
    return { cwd };
  }

  // No folder was named. One new directory under the node's lanes root, mode 0700, and the session runs there.
  #freshLaneDir(): { cwd: string; made: true } | { code: "bad_args" | "denied"; message: string } {
    const deny = this.#deny();
    const root = this.#lanesRoot ?? join(this.#home, "Morndo", "lanes");
    if (!root.startsWith("/") || root.includes("\0")) return { code: "bad_args", message: "the lanes root is not a directory on this node" };
    if (deniedBy(root, deny)) return { code: "denied", message: "lanes may not start in that directory" };
    try { mkdirSync(root, { recursive: true }); }
    catch { return { code: "bad_args", message: "the lanes root is not a directory on this node" }; }
    const realRoot = realDir(root);
    if (!realRoot) return { code: "bad_args", message: "the lanes root is not a directory on this node" };
    if (deniedBy(realRoot, deny)) return { code: "denied", message: "lanes may not start in that directory" };
    for (let n = 0; n < 8; n++) {
      const dir = join(realRoot, randomBytes(8).toString("hex"));
      try {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        return { code: "bad_args", message: "the lanes root is not a directory on this node" };
      }
      const cwd = realDir(dir);
      if (!cwd || deniedBy(cwd, deny)) {
        dropIfEmpty(dir);
        return { code: "denied", message: "lanes may not start in that directory" };
      }
      return { cwd, made: true };
    }
    return { code: "bad_args", message: "the lanes root is not a directory on this node" };
  }

  // The folder a session runs in, when this node made it: directly under its lanes root, named as #freshLaneDir names
  // one. Null for a folder the caller named, and when the daemon cannot say.
  async #madeFolder(sessionId: string): Promise<string | null> {
    try {
      const got = await (await this.#link(NODE_CLIENT)).call("session.get", { sessionId });
      const cwd = sessionRecord(got).cwd;
      if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
      const real = realDir(cwd);
      const root = realDir(this.#lanesRoot ?? join(this.#home, "Morndo", "lanes"));
      if (real === null || root === null || dirname(real) !== root || !MADE_DIR.test(basename(real))) return null;
      return real;
    } catch { return null; }
  }

  // A session in a folder this node makes for it, or in the folder the caller named. The daemon's refusal (executed
  // "no") takes the folder it made with it while that folder is empty. A call that dropped or went unanswered may have
  // made the session: the folder stays, the answer is in doubt, and a repeat of the key settles it (#settleCreate).
  async #create(a: OpArgs["session.create"], ctx: EffectContext): Promise<Outcome<"session.create">> {
    if (a.as.personId === NODE_CLIENT) return fail("bad_args", "morndo-node is the agent's session link, not a person");
    const title = sessionTitle(a.title);
    if (this.#protected.includes(title) && this.#windows().includes(title)) {
      return fail("lane_conflict", `a window named ${title} is listed`);
    }
    if (this.#protected.includes(title) && !this.#switchCreate(title, a.resume)) {
      return fail("denied", "a protected title is made only by the switch on this machine");
    }
    const named = a.cwd !== undefined ? this.#namedDir(a.cwd) : null;
    if (named !== null && "code" in named) return fail(named.code, named.message);
    let env: { CLAUDE_CONFIG_DIR: string } | undefined;
    if (a.account !== undefined) {
      if (!SESSION_ACCOUNT.test(a.account)) return fail("bad_args", "no such account on this node");
      if (a.account !== "main") {
        const dir = join(this.#home, ".claude-accounts", a.account);
        if (!realDir(dir)) return fail("bad_args", "no such account on this node");
        env = { CLAUDE_CONFIG_DIR: dir };
      }
    }
    const placed = named ?? this.#freshLaneDir();
    if ("code" in placed) return fail(placed.code, placed.message);
    const cwd = placed.cwd;
    const made = "made" in placed;
    const claude = a.model !== undefined || a.effort !== undefined || a.permissionMode !== undefined || a.resume !== undefined
      ? {
        ...(a.model !== undefined ? { model: a.model } : {}),
        ...(a.effort !== undefined ? { effort: a.effort } : {}),
        ...(a.permissionMode !== undefined ? { permissionMode: a.permissionMode } : {}),
        ...(a.resume !== undefined ? { resume: a.resume } : {}),
      }
      : undefined;
    const params: Record<string, unknown> = {
      engine: a.engine, cwd, title: a.title,
      ...(a.account !== undefined ? { account: a.account } : {}),
      ...(env ? { env } : {}),
      ...(claude ? { claude } : {}),
      ...(a.engine === "pty" ? { pty: { cols: a.cols ?? 80, rows: a.rows ?? 24, command: [loginShell(), "-l"] } } : {}),
    };
    const refused = (out: Outcome<"session.create">) => {
      if (made) dropIfEmpty(cwd);
      return out;
    };
    let link: Link;
    try { link = await this.#link(a.as.personId); }
    catch (e) { return refused(fail("unavailable", e instanceof Error ? e.message : "the session daemon is not answering")); }
    const key = ctx.key;
    if (made && key !== undefined) this.#noteCreating(key, { cwd });
    let created: Record<string, unknown>;
    // The daemon answers a create once the session is made.
    try { created = await link.call("session.create", keyed(params, key), opBudget(START_CALL_MS, ctx)) as Record<string, unknown>; }
    catch (e) {
      const err = e instanceof DaemonError ? e : new DaemonError("dropped", "the session daemon connection dropped");
      if (err.kind === "rpc" || err.kind === "down") {
        // refused, or never sent: nothing was made
        if (key !== undefined) this.#creating.delete(key);
        return refused(err.kind === "rpc"
          ? { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } }
          : fail("unavailable", err.message));
      }
      return fail("internal", `${err.message}: the session may have been made`);
    }
    const sessionId = sessionIdOf(created);
    if (!sessionId) return fail("internal", "the session daemon did not name the session it made");
    // A key the daemon already made a session for answers that session, in the folder its first try had: this try's
    // folder is not used, and goes while it is empty.
    const madeIn = sessionRecord(created).cwd;
    if (made && typeof madeIn === "string" && madeIn !== cwd && realDir(madeIn) !== cwd) {
      dropIfEmpty(cwd);
      return this.#made(a, key, madeIn, sessionId);
    }
    return this.#made(a, key, cwd, sessionId);
  }

  #noteCreating(key: string, noted: { cwd: string; sessionId?: string }): void {
    this.#creating.delete(key);
    this.#creating.set(key, noted);
    while (this.#creating.size > CREATING_MAX) {
      const oldest = this.#creating.keys().next().value;
      if (oldest === undefined) break;
      this.#creating.delete(oldest);
    }
  }

  // A repeat of a create's key whose first try is in doubt: what became of it. The daemon has a session in the folder
  // this node made for that try: it was made, and its first prompt (never sent: the create was not answered) goes now.
  // None there: nothing was made, the empty folder goes, and the repeat creates the lane. A try the daemon answered,
  // whose prompt may or may not have reached it, stays uncertain; so does one this node made no folder for.
  async #settleCreate(a: OpArgs["session.create"], key: string): Promise<Settled<"session.create"> | null> {
    const noted = this.#creating.get(key);
    // No note (this node restarted, or the note was pushed out): a daemon that takes keys answers the create's key with
    // the session it made, so the create can run again under it.
    if (!noted) return (await this.#takesKeys(a.as.personId)) ? { state: "none" } : null;
    // Made, and its first prompt may or may not have gone: the prompt's own key lets it be sent again, once.
    if (noted.sessionId !== undefined) {
      if (a.prompt === undefined || await this.#takesKeys(a.as.personId)) return { state: "made", outcome: await this.#made(a, key, noted.cwd, noted.sessionId) };
      return null;
    }
    let listed: { sessions?: unknown[] };
    try { listed = await (await this.#link(NODE_CLIENT)).call("session.list", {}) as { sessions?: unknown[] }; }
    catch { return null; }
    const found = (listed.sessions ?? []).map(sessionRecord).find(s => typeof s.cwd === "string" && (s.cwd === noted.cwd || realDir(s.cwd) === noted.cwd));
    if (!found) {
      this.#creating.delete(key);
      dropIfEmpty(noted.cwd);
      return { state: "none" };
    }
    const sessionId = sessionIdOf(found);
    if (!sessionId) return null;
    return { state: "made", outcome: await this.#made(a, key, noted.cwd, sessionId) };
  }

  // Whether the person's daemon takes idempotency keys; false when it cannot be asked.
  async #takesKeys(personId: string): Promise<boolean> {
    if (personId === NODE_CLIENT) return false;
    try { return keyedProtocol((await this.#link(personId)).protocol); }
    catch { return false; }
  }

  // The steps after the daemon made the session: its title and account, its first prompt, its follow.
  async #made(a: OpArgs["session.create"], key: string | undefined, cwd: string, sessionId: string): Promise<Outcome<"session.create">> {
    if (key !== undefined) this.#noteCreating(key, { cwd, sessionId });
    const title = inventoryTitle(a.title);
    this.#titles.set(sessionId, title);
    if (a.account !== undefined) this.#accounts.set(sessionId, a.account);
    if (a.prompt !== undefined) {
      try { await (await this.#link(a.as.personId)).call("session.send", keyed({ sessionId, text: a.prompt }, promptKey(key)), ACT_CALL_MS); }
      catch (e) {
        const err = e instanceof DaemonError ? e : new DaemonError("dropped", "the session daemon connection dropped");
        if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "maybe" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
        return fail("internal", err.message);
      }
    }
    await this.#watchSession(sessionId, title);
    if (this.#protected.includes(title)) this.#recordSwitch(sessionId, title);
    if (key !== undefined) this.#creating.delete(key);
    return ok<"session.create">({ sessionId, laneId: formatSessionLaneId(this.#node, sessionId) });
  }

  // The switch's note, written on this machine before the create. A cockpit create does not carry that resume.
  #switchCreate(title: string, resume: string | undefined): boolean {
    if (!resume) return false;
    try {
      const note = sessionRecord(JSON.parse(readFileSync(join(this.#stateDir, "manager-switch.json"), "utf8")) as unknown);
      return note.name === title && note.sessionId === resume && (note.next === "create" || note.next === "start");
    } catch { return false; }
  }

  #recordedSession(): string {
    try {
      const id = sessionRecord(JSON.parse(readFileSync(join(this.#stateDir, "manager-session.json"), "utf8")) as unknown).sessionId;
      return typeof id === "string" ? id : "";
    } catch { return ""; }
  }

  // A protected title is published only for the session the switch made. Any other is not a claimant.
  #shown(row: SessionSummary): boolean {
    if (!this.#protected.includes(row.title)) return true;
    const recorded = this.#recordedSession();
    return recorded !== "" && row.sessionId === recorded;
  }

  #recordSwitch(sessionId: string, title: string): void {
    try {
      mkdirSync(this.#stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.#stateDir, "manager-session.json"), `${JSON.stringify({ sessionId, title })}\n`, { mode: 0o600 });
    } catch { /* name routing then has no session, and waits */ }
  }

  #rememberSocket(): void {
    try {
      mkdirSync(this.#stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(this.#stateDir, "sessiond.socket"), `${sessionSocketPath()}\n`, { mode: 0o600 });
    } catch { /* the command also reads MORNDO_SESSIOND_SOCKET */ }
  }

  // A repeat of a key whose first try is in doubt asks the daemon about that key: the same call again, with the key.
  // The daemon answers the first outcome without acting again, or, when the first try never reached it, acts now, once.
  // A refusal means the first try did nothing either: the op runs again, and is refused as itself. A daemon from before
  // keys would act again, so against one the try stays in doubt; so does one that does not answer.
  async #settleKeyed<O extends "session.send" | "session.answer" | "session.interrupt" | "session.restart">(
    personId: string, method: O, params: Record<string, unknown>, key: string, budgetMs: number,
  ): Promise<Settled<O> | null> {
    if (personId === NODE_CLIENT) return null;
    let link: Link;
    try { link = await this.#link(personId); }
    catch { return null; }
    if (!keyedProtocol(link.protocol)) return null;
    try {
      await link.call(method, { ...params, idempotencyKey: key }, budgetMs);
      return { state: "made", outcome: { ok: true, result: { ok: true } } as Outcome<O> };
    } catch (e) {
      return e instanceof DaemonError && e.kind === "rpc" ? { state: "none" } : null;
    }
  }

  async #watchSession(sessionId: string, title: string): Promise<void> {
    this.#titles.set(sessionId, inventoryTitle(title));
    if (this.#watched.has(sessionId)) return;
    this.#watched.add(sessionId);
    if ([...this.#subs.values()].some(s => s.sessionId === sessionId && s.active)) return;
    try {
      const result = await (await this.#link(NODE_CLIENT)).call("session.subscribe", { sessionId }) as { snapshot?: { session?: { pendingActions?: unknown } } };
      const pending = result.snapshot?.session?.pendingActions;
      if (typeof pending === "number") this.#requests.set(sessionId, pending);
    } catch { this.#watched.delete(sessionId); }
  }

  #summary(raw: unknown): SessionSummary {
    const s = sessionRecord(raw);
    const sessionId = typeof s.sessionId === "string" ? s.sessionId : "";
    const title = inventoryTitle(typeof s.title === "string" ? s.title : "");
    if (sessionId) this.#titles.set(sessionId, title);
    const claude = s.claude && typeof s.claude === "object" ? s.claude as Record<string, unknown> : {};
    const modelRaw = typeof s.model === "string" ? s.model : typeof claude.model === "string" ? claude.model : undefined;
    const model = typeof modelRaw === "string" ? fitWord(modelRaw, 128) : undefined;
    const accountRaw = typeof s.account === "string" ? s.account : typeof claude.account === "string" ? claude.account : (sessionId === "" ? undefined : this.#accounts.get(sessionId));
    const account = typeof accountRaw === "string" ? fitAccount(accountRaw) : undefined;
    const modeRaw = typeof s.permissionMode === "string" ? s.permissionMode : typeof claude.permissionMode === "string" ? claude.permissionMode : undefined;
    const permissionMode = typeof modeRaw === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(modeRaw) ? modeRaw : undefined;
    const waitingRaw = typeof s.waitingSince === "string" ? s.waitingSince : typeof claude.waitingSince === "string" ? claude.waitingSince : undefined;
    const waitingSince = typeof waitingRaw === "string" ? fitLabel(waitingRaw) : undefined;
    const state = fitLabel(typeof s.state === "string" ? s.state : "") ?? "idle";
    const created = fitLabel(typeof s.createdAt === "string" ? s.createdAt : "") ?? new Date(0).toISOString();
    const cwd = typeof s.cwd === "string" && s.cwd.startsWith("/") && !s.cwd.includes("\0") ? s.cwd : "/";
    return {
      sessionId, laneId: sessionId === "" ? "" : formatSessionLaneId(this.#node, sessionId), title,
      engine: s.engine === "pty" ? "pty" : "claude", cwd, state,
      pendingActions: typeof s.pendingActions === "number" && s.pendingActions >= 0 ? s.pendingActions : 0,
      createdAt: created,
      ...(model !== undefined ? { model } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(waitingSince !== undefined ? { waitingSince } : {}),
    };
  }

  async #link(name: string): Promise<Link> {
    const had = this.#links.get(name);
    if (had?.alive) { this.#touch(name); return had; }
    const pending = this.#opening.get(name);
    if (pending) return pending;
    const opening = this.#open(name);
    this.#opening.set(name, opening);
    try { return await opening; } finally { this.#opening.delete(name); }
  }

  async #open(name: string): Promise<Link> {
    if (!sessionSocketTrusted()) throw new DaemonError("down", "the session socket directory is not private");
    while (this.#links.size >= MAX_LINKS) {
      const oldest = this.#order.find(n => n !== name && n !== NODE_CLIENT);
      if (oldest === undefined) break;
      this.#drop(oldest, true);
    }
    const link = await Link.open(sessionSocketPath(), name, (method, params, by) => this.#note(by, method, params), link => this.#dropped(link), link => this.#idle(link));
    if (this.#stopped) { link.close(); throw new DaemonError("down", "the node agent is stopping"); }
    this.#links.set(name, link);
    this.#touch(name);
    this.#version = link.version;
    this.#rememberSocket();
    this.#fails = 0;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    if (name === NODE_CLIENT) this.#publish({ state: "up", version: link.version });
    else if (this.#state.state !== "up") {
      // A person's call got through while the node's own link was still backing off. Say so, and subscribe now.
      this.#publish({ state: "up", version: link.version });
      void this.#ensure();
    }
    return link;
  }

  #touch(name: string): void {
    this.#order = this.#order.filter(n => n !== name);
    this.#order.push(name);
    this.#links.get(name)?.touch();
  }

  #idle(link: Link): void {
    if (link.name === NODE_CLIENT) { link.touch(); return; }
    this.#drop(link.name, true);
  }

  #drop(name: string, intentional: boolean): void {
    const link = this.#links.get(name);
    this.#links.delete(name);
    this.#order = this.#order.filter(n => n !== name);
    if (intentional) link?.close();
  }

  #dropped(link: Link): void {
    if (this.#links.get(link.name) !== link) return;
    this.#links.delete(link.name);
    this.#order = this.#order.filter(n => n !== link.name);
    if (link.name !== NODE_CLIENT) return;
    for (const sub of this.#subs.values()) {
      if (!sub.active) continue;
      sub.active = false;
      this.#emit({ v: 1, t: "ev.session.end", subId: sub.subId, reason: "daemon_restart" });
    }
    this.#watched.clear();
    this.#publish({ state: "down", reason: "the session daemon is not answering" });
    this.#schedule();
  }

  #note(by: string, method: string, params: Record<string, unknown>): void {
    if (by !== NODE_CLIENT) return;
    if (method === "session.resync") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      for (const [id, sub] of [...this.#subs]) {
        if (sub.sessionId !== sessionId) continue;
        sub.active = false;
        this.#subs.delete(id);
        this.#emit({ v: 1, t: "ev.session.end", subId: sub.subId, reason: "resync" });
      }
      this.#watched.delete(sessionId);
      void this.#watchSession(sessionId, this.#titles.get(sessionId) ?? "session");
      return;
    }
    if (method !== "session.event") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const seq = typeof params.seq === "number" ? params.seq : 0;
    if (sessionId) this.#activeAt.set(sessionId, new Date(this.#now()).toISOString());
    const event = params.event && typeof params.event === "object" ? params.event as Record<string, unknown> : {};
    const at = typeof params.at === "string" && params.at.length <= 64 && SESSION_EVENT_AT.test(params.at) ? params.at : undefined;
    if (!this.#replay(sessionId, seq)) this.#lane(sessionId, seq, event);
    for (const sub of this.#subs.values()) {
      if (sub.sessionId !== sessionId || !sub.active || (!sub.opening && seq <= sub.lastSent)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(event));
      if (sub.queue.length >= 2000 || sub.queuedBytes + bytes > LIMITS.eventsBufferBytes) {
        sub.queue = [];
        sub.queuedBytes = 0;
        sub.active = false;
        this.#emit({ v: 1, t: "ev.session.end", subId: sub.subId, reason: "resync" });
        continue;
      }
      sub.queue.push({ seq, event, at, bytes });
      sub.queuedBytes += bytes;
      this.#flush(sub);
    }
  }

  #flush(sub: LiveSub): void {
    if (sub.opening) return;
    sub.queue.sort((a, b) => a.seq - b.seq);
    while (sub.credit > 0 && sub.queue.length > 0) {
      const next = sub.queue[0];
      if (!next || next.seq <= sub.lastSent) {
        const dropped = sub.queue.shift();
        if (dropped) sub.queuedBytes -= dropped.bytes;
        continue;
      }
      if (sub.lastSent > 0 && next.seq !== sub.lastSent + 1) break;
      sub.queue.shift();
      sub.queuedBytes -= next.bytes;
      sub.credit -= 1;
      sub.lastSent = next.seq;
      this.#emit({ v: 1, t: "ev.session", subId: sub.subId, seq: next.seq, event: next.event, ...(next.at === undefined ? {} : { at: next.at }) });
    }
  }

  #replay(sessionId: string, seq: number): boolean {
    let skip = false;
    for (const sub of this.#subs.values()) {
      if (sub.sessionId !== sessionId || !sub.active || !sub.replaying) continue;
      // session.get has not answered yet. A live event is handed once; its seq blocks the replay copy.
      if (!sub.replayReady) continue;
      if (seq <= sub.replayUntil) skip = true;
      else sub.replaying = false;
    }
    return skip;
  }

  #activity(row: SessionSummary): string {
    return this.#activeAt.get(row.sessionId) ?? row.waitingSince ?? row.createdAt;
  }

  #held(sessionId: string): boolean {
    const title = this.#titles.get(sessionId);
    return title !== undefined && this.#protected.includes(title);
  }

  #endSession(sessionId: string, reason: "removed"): void {
    for (const [id, sub] of [...this.#subs]) {
      if (sub.sessionId !== sessionId) continue;
      sub.active = false;
      this.#subs.delete(id);
      this.#emit({ v: 1, t: "ev.session.end", subId: sub.subId, reason });
    }
    this.#watched.delete(sessionId);
    this.#requests.delete(sessionId);
  }

  #lane(sessionId: string, seq: number, event: Record<string, unknown>): void {
    if (this.#ended.has(sessionId)) return;
    const last = this.#handed.get(sessionId) ?? 0;
    if (seq > 0 && seq <= last) return;
    if (seq > 0) this.#handed.set(sessionId, seq);
    const window = this.#titles.get(sessionId) ?? "";
    const type = event.type;
    let path: "/lane" | "/hook/stop" | "/hook/failure" | null = null;
    let body: unknown = {};
    if (type === "action.requested") {
      const n = (this.#requests.get(sessionId) ?? 0) + 1;
      this.#requests.set(sessionId, n);
      if (n !== 1) return;
      path = "/lane";
      body = { event: "needs_input", sessionId };
    } else if (type === "action.resolved") {
      const had = this.#requests.get(sessionId) ?? 0;
      if (had === 0) return;
      const n = had - 1;
      this.#requests.set(sessionId, n);
      if (n !== 0) return;
      path = "/lane";
      body = { event: "answered", sessionId };
    } else if (type === "turn.completed") {
      path = "/hook/stop";
      const result = typeof event.result === "string" ? event.result : "";
      body = { last_assistant_message: result, session_id: sessionId, sessionLane: true };
    }
    else if (type === "state" && event.state === "failed") path = "/hook/failure";
    if (!path || !this.#spool) return;
    const appended = this.#spool.append({ path, at: this.#now(), session: sessionId, window, body });
    if (appended.ok) this.#kick();
  }

  async #ensure(): Promise<void> {
    if (!this.#watching) return;
    try {
      await this.#link(NODE_CLIENT);
    } catch (e) {
      if (!this.#watching) return;                          // stopped meanwhile: there is nobody to report to
      if (!sessiondInstalled(this.#home, this.#sessiond)) {
        // An update may install the runtime after this agent started: look again, on the missing-socket backoff.
        this.#publish({ state: "absent" });
        this.#schedule(true);
        return;
      }
      const reason = e instanceof Error && e.message ? e.message : "the session daemon is not answering";
      this.#publish({ state: "down", reason });
      this.#schedule();
    }
  }

  // The socket appearing is not the daemon answering. Dial now; "up" is published only after initialize.
  #prompt(): void {
    if (!this.#watching || this.#state.state === "up") return;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    void this.#ensure();
  }

  #schedule(absent = false): void {
    if (!this.#watching) return;
    // The socket's folder may exist only now, made by a daemon that started after this agent: watch it from here on.
    if (!this.#watch) this.#armWatch();
    if (this.#timer) clearTimeout(this.#timer);
    // The socket is back: the next dial is soon, not after the outage backoff. A missing socket keeps that backoff, and
    // so does a runtime that is not installed, even with a stale socket file left behind.
    const next = retryDelayMs(!absent && existsSync(sessionSocketPath()), this.#fails, Math.random());
    this.#fails = next.fails;
    const wait = next.wait;
    this.#timer = setTimeout(() => { this.#timer = null; void this.#ensure(); }, wait);
  }

  #publish(next: SessiondHealth): void {
    const same = this.#known && JSON.stringify(this.#state) === JSON.stringify(next);
    this.#known = true;
    this.#state = next;
    if (next.state !== "up") this.#stopClaudeChecks();
    if (!same) this.#pulse();
    if (next.state === "up") this.#startClaudeChecks();
  }

  #startClaudeChecks(): void {
    const link = this.#links.get(NODE_CLIENT);
    if (!this.#watching || this.#state.state !== "up" || this.#claudeCheck || !link?.alive) return;
    const check = new AbortController();
    this.#claudeCheck = check;
    void this.#pollClaude(link, check.signal);
  }

  #stopClaudeChecks(): void {
    this.#claudeCheck?.abort();
    this.#claudeCheck = null;
    this.#claudeWake?.abort();
    this.#claudeWake = null;
    this.#claudeReadiness = "unknown";
  }

  async #pollClaude(link: Link, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const wake = new AbortController();
      this.#claudeWake = wake;
      const started = performance.now();
      const result = await link.call("engine.status", { engine: "claude" }, this.#claudeCheckTimeoutMs).catch(() => null);
      if (signal.aborted) return;
      // The daemon runs one auth check at a time. If sign-in finished during this call, check again as soon as it settles.
      if (wake.signal.aborted) continue;
      const reported = result && typeof result === "object" && "readiness" in result ? result.readiness : undefined;
      const readiness = reported === "ok" || reported === "missing" ? reported : "unknown";
      if (readiness !== this.#claudeReadiness) {
        this.#claudeReadiness = readiness;
        this.#pulse();
      }
      const interval = readiness === "missing" ? this.#claudeCheckMissingIntervalMs : this.#claudeCheckIntervalMs;
      const remaining = interval - (performance.now() - started);
      try { await delay(Math.max(0, remaining), undefined, { signal: wake.signal, ref: false }); }
      catch { /* refresh or shutdown ended the wait */ }
    }
  }

  #armWatch(): void {
    const path = sessionSocketPath();
    const dir = dirname(path);
    if (!existsSync(dir)) return;
    try {
      this.#watch?.close();
      this.#watch = watch(dir, () => {
        if (!existsSync(path)) return;
        this.#prompt();
      });
    } catch (e) { this.#log.warn("could not watch the session daemon socket directory", e); }
  }
}

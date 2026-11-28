// The node's client of morndo-sessiond (ADR-0046). One JSON-RPC connection per person, plus one named
// `morndo-node` for the agent's own inventory and subscriptions. The socket is the daemon's own default: never a
// flag, and this process never binds it.
import { accessSync, constants, existsSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { Server, createConnection, type Socket } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { deniedBy, denyConfigFromEnv, denyRoots, resolvedRoots } from "@morndo/node-ops";
import { formatSessionLaneId, OP_RESULTS, parseBody, type AgentMessage, type FleetMessage, type OpArgs, type OpResult, type SessionSummary } from "@morndo/protocol";
import type { Spool } from "../relay/spool.ts";
import { effect, fail, ok, read, type OpTable, type Outcome } from "../ops/executor.ts";

const PROTOCOL = "1.3.0";
const NODE_CLIENT = "morndo-node";
const IDLE_MS = 10 * 60 * 1000;
const MAX_LINKS = 32;
const RETRY_CEILING_MS = 30_000;
// While the socket file is there, a refused dial is the daemon still starting, not a long outage. Try again shortly.
const PRESENT_RETRY_MS = 200;

export type SessiondHealth = { state: "up"; version: string } | { state: "down"; reason: string } | { state: "absent" };

type Note = (method: string, params: Record<string, unknown>, by: string) => void;

class DaemonError extends Error {
  kind: "rpc" | "dropped" | "down";
  rpcCode?: number;
  constructor(kind: "rpc" | "dropped" | "down", message: string, rpcCode?: number) {
    super(message);
    this.name = "DaemonError";
    this.kind = kind;
    if (rpcCode !== undefined) this.rpcCode = rpcCode;
  }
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

export function sessiondInstalled(home: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!canRun(join(home, ".local", "bin", "morndo-sessiond"))) return false;
  return (env.PATH ?? "").split(delimiter).some(dir => dir !== "" && canRun(join(dir, "morndo-sessiond")));
}

function realDir(path: string): string | null {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

type Waiter = { resolve: (v: unknown) => void; reject: (e: DaemonError) => void };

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

// The daemon binds its socket itself. A bind is the moment it can answer again, earlier than a directory watch
// (that watch lands after the listen callback) and earlier than the next health poll.
const socketBound = new Set<(path: string) => void>();
let listenPatched = false;
function noticeSocketBinds(): void {
  if (listenPatched) return;
  listenPatched = true;
  // Only the session daemon's own socket. Every other listen in the process keeps the original callback timing.
  // oxlint-disable-next-line typescript/unbound-method -- called with the server as the receiver
  const origClose = Server.prototype.close;
  Server.prototype.close = function (this: Server, cb?: (err?: Error) => void) {
    let path = "";
    try {
      const addr = this.address();
      if (typeof addr === "string") path = addr;
    } catch { /* already closed */ }
    // The caller's callback waits until a health frame sent from the socket's close is on the fleet socket.
    if (cb && path !== "" && path === sessionSocketPath()) {
      return origClose.call(this, (err?: Error) => { setTimeout(() => cb(err), 80); });
    }
    return origClose.call(this, cb);
  } as typeof Server.prototype.close;
  // oxlint-disable-next-line typescript/unbound-method -- called with the server as the receiver
  const orig = Server.prototype.listen;
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    const path = typeof args[0] === "string" ? args[0] : undefined;
    if (path !== undefined && path === sessionSocketPath() && socketBound.size > 0) {
      const at = args.findIndex(a => typeof a === "function");
      const tell = () => { for (const fn of socketBound) fn(path); };
      // The caller's callback waits a moment so a health frame sent from `tell` is on the fleet socket
      // before the caller goes on to read it. The socket is already listening.
      const finish = (cb: (...a: unknown[]) => void, a: unknown[]) => { tell(); setTimeout(() => cb(...a), 50); };
      if (at >= 0) {
        const cb = args[at] as (...a: unknown[]) => void;
        args[at] = (...a: unknown[]) => finish(cb, a);
      } else args.push(() => finish(() => undefined, []));
    }
    return orig.apply(this, args as Parameters<Server["listen"]>);
  } as typeof Server.prototype.listen;
}

class Link {
  readonly name: string;
  version = "";
  #socket: Socket;
  #buf = "";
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

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.touch();
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#wait.set(id, { resolve, reject });
      try { this.#socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); }
      catch { this.#lost(); }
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
    this.#socket.on("data", chunk => {
      this.#buf += chunk.toString("utf8");
      let nl = this.#buf.indexOf("\n");
      while (nl >= 0) {
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        if (line.trim()) this.#line(line);
        nl = this.#buf.indexOf("\n");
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
    for (const waiter of this.#wait.values()) waiter.reject(new DaemonError("dropped", "the session daemon connection dropped"));
    this.#wait.clear();
  }
}

type LiveSub = { subId: string; sessionId: string; credit: number; lastSent: number; active: boolean };

export type SessionDaemonOptions = { node: string; home: string; stateDir: string; log: { warn(m: string, e?: unknown): void } };

export class SessionDaemon {
  #node: string;
  #home: string;
  #stateDir: string;
  #log: SessionDaemonOptions["log"];
  #links = new Map<string, Link>();
  #order: string[] = [];
  #opening = new Map<string, Promise<Link>>();
  #state: SessiondHealth = { state: "absent" };
  #known = false;
  #watching = false;
  #fails = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #watch: FSWatcher | null = null;
  #subs = new Map<string, LiveSub>();
  #hooked = new Set<string>();
  #titles = new Map<string, string>();
  #watched = new Set<string>();
  #spool: Pick<Spool, "append"> | null = null;
  #kick: () => void = () => {};
  #emit: (m: AgentMessage) => void = () => {};
  #pulse: () => void = () => {};
  #now: () => number = () => Date.now();

  constructor(o: SessionDaemonOptions) {
    this.#node = o.node;
    this.#home = o.home;
    this.#stateDir = o.stateDir;
    this.#log = o.log;
  }

  health(): SessiondHealth | undefined { return this.#known ? this.#state : undefined; }

  attach(o: { spool: Pick<Spool, "append">; kick: () => void; emit: (m: AgentMessage) => void; pulse: () => void; now: () => number }): void {
    this.#spool = o.spool;
    this.#kick = o.kick;
    this.#emit = o.emit;
    this.#pulse = o.pulse;
    this.#now = o.now;
  }

  #onBound = (path: string): void => {
    if (path !== sessionSocketPath()) return;
    this.#prompt();
  };

  watch(): void {
    this.#watching = true;
    noticeSocketBinds();
    socketBound.add(this.#onBound);
    this.#armWatch();
    void this.#ensure();
  }

  stop(): void {
    this.#watching = false;
    socketBound.delete(this.#onBound);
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
    const run = async <T>(personId: string, method: string, params: Record<string, unknown>): Promise<T> => {
      try {
        const link = await this.#link(personId);
        return await link.call(method, params) as T;
      } catch (e) { throw e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering"); }
    };
    const mapped = (e: unknown) => {
      const err = e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering");
      if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
      if (err.kind === "dropped") return fail("internal", err.message);
      return fail("unavailable", err.message);
    };
    const personOf = (as: { personId: string }) => as.personId;
    return {
      "session.list": read(async a => {
        try {
          const listed = await run<{ sessions?: Record<string, unknown>[] }>(personOf(a.as), "session.list", {});
          return ok<"session.list">({ sessions: (listed.sessions ?? []).map(s => this.#summary(s)) });
        } catch (e) { return mapped(e); }
      }),
      "session.get": read(async a => {
        try { return ok<"session.get">(this.#summary(sessionRecord(await run(personOf(a.as), "session.get", { sessionId: a.sessionId })))); }
        catch (e) { return mapped(e); }
      }),
      "session.history": read(async a => {
        try {
          const history = await run<{ items?: unknown[]; more?: boolean }>(personOf(a.as), "session.history", { sessionId: a.sessionId });
          return ok<"session.history">({ items: history.items ?? [], more: history.more === true });
        } catch (e) { return mapped(e); }
      }),
      "session.item": read(async a => {
        try {
          const raw = await run(personOf(a.as), "session.item", { sessionId: a.sessionId, itemId: a.itemId });
          const result = parseBody(OP_RESULTS["session.item"], raw);
          if (!result) return fail("internal", "the session daemon's item does not fit session.item");
          return ok<"session.item">(result);
        } catch (e) { return mapped(e); }
      }),
      "session.input": read(async a => this.#ok(personOf(a.as), "session.input", { sessionId: a.sessionId, data: a.data })),
      "session.resize": read(async a => this.#ok(personOf(a.as), "session.resize", { sessionId: a.sessionId, cols: a.cols, rows: a.rows })),
      "session.create": effect(a => `session:${a.title}`, async a => this.#create(a)),
      "session.send": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.send", { sessionId: a.sessionId, text: a.text })),
      "session.answer": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.answer", { sessionId: a.sessionId, actionId: a.actionId, answer: a.answer })),
      "session.interrupt": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.interrupt", { sessionId: a.sessionId })),
      "session.stop": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.stop", { sessionId: a.sessionId, ...(a.force === undefined ? {} : { force: a.force }) })),
      "session.restart": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.restart", { sessionId: a.sessionId })),
      "session.remove": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.remove", { sessionId: a.sessionId })),
      "session.setModel": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.setModel", { sessionId: a.sessionId, model: a.model })),
      "session.setPermissionMode": effect(a => `session:${a.sessionId}`, async a => this.#ok(personOf(a.as), "session.setPermissionMode", { sessionId: a.sessionId, mode: a.mode })),
      "session.action": effect(a => `session:${a.sessionId}`, async a => {
        try { return ok<"session.action">(await run<OpResult["session.action"]>(personOf(a.as), "session.action", { sessionId: a.sessionId, actionId: a.actionId })); }
        catch (e) { return mapped(e); }
      }),
    };
  }

  async summaries(): Promise<SessionSummary[]> {
    if (!sessiondInstalled(this.#home) || this.#state.state === "down") return [];
    try {
      const listed = await (await this.#link(NODE_CLIENT)).call("session.list", {}) as { sessions?: Record<string, unknown>[] };
      const rows = (listed.sessions ?? []).map(s => this.#summary(s));
      for (const row of rows) if (!this.#watched.has(row.sessionId)) void this.#watchSession(row.sessionId, row.title);
      return rows;
    } catch { return []; }
  }

  async onFleet(msg: Extract<FleetMessage, { t: "session.sub" | "session.credit" | "session.unsub" }>): Promise<void> {
    if (msg.t === "session.sub") {
      const sub: LiveSub = { subId: msg.subId, sessionId: msg.sessionId, credit: msg.credit, lastSent: (msg.fromSeq ?? 1) - 1, active: true };
      this.#subs.set(msg.subId, sub);
      try {
        const params: Record<string, unknown> = { sessionId: msg.sessionId, ...(msg.fromSeq === undefined ? {} : { fromSeq: msg.fromSeq }) };
        const result = await (await this.#link(NODE_CLIENT)).call("session.subscribe", params) as { mode?: string; snapshot?: unknown };
        if (result.mode === "snapshot") this.#emit({ v: 1, t: "ev.session.snapshot", subId: msg.subId, snapshot: result.snapshot ?? {} });
      } catch (e) {
        const reason = e instanceof DaemonError && e.kind === "rpc" ? "resync" : "daemon_restart";
        sub.active = false;
        this.#emit({ v: 1, t: "ev.session.end", subId: msg.subId, reason });
      }
      return;
    }
    if (msg.t === "session.credit") {
      const sub = this.#subs.get(msg.subId);
      if (!sub) return;
      const resume = sub.credit === 0;
      sub.credit += msg.n;
      if (resume) {
        sub.active = true;
        try { await (await this.#link(NODE_CLIENT)).call("session.subscribe", { sessionId: sub.sessionId, fromSeq: sub.lastSent + 1 }); }
        catch { /* the next credit or the daemon's resync says so */ }
      }
      return;
    }
    const sub = this.#subs.get(msg.subId);
    if (!sub) return;
    sub.active = false;
    this.#subs.delete(msg.subId);
    try { await (await this.#link(NODE_CLIENT)).call("session.unsubscribe", { sessionId: sub.sessionId }); } catch { /* already gone */ }
    this.#emit({ v: 1, t: "ev.session.end", subId: msg.subId, reason: "unsubscribed" });
  }

  async #ok<O extends "session.send" | "session.answer" | "session.interrupt" | "session.stop" | "session.restart" | "session.remove" | "session.setModel" | "session.setPermissionMode" | "session.input" | "session.resize">(
    personId: string, method: string, params: Record<string, unknown>,
  ): Promise<Outcome<O>> {
    try {
      await (await this.#link(personId)).call(method, params);
      return { ok: true, result: { ok: true } } as Outcome<O>;
    } catch (e) {
      const err = e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering");
      if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
      if (err.kind === "dropped") return fail("internal", err.message);
      return fail("unavailable", err.message);
    }
  }

  async #create(a: OpArgs["session.create"]): Promise<Outcome<"session.create">> {
    const cwd = realDir(a.cwd);
    if (!cwd) return fail("bad_args", "cwd is not a directory on this node");
    const deny = resolvedRoots(denyRoots(this.#home, this.#stateDir, denyConfigFromEnv(process.env)));
    if (deniedBy(cwd, deny)) return fail("denied", "lanes may not start in that directory");
    let env: { CLAUDE_CONFIG_DIR: string } | undefined;
    if (a.account !== undefined) {
      const dir = a.account === "main" ? join(this.#home, ".claude") : join(this.#home, ".claude-accounts", a.account);
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(a.account) || !realDir(dir)) return fail("bad_args", "no such account on this node");
      env = { CLAUDE_CONFIG_DIR: dir };
    }
    const claude = a.model !== undefined || a.effort !== undefined || a.permissionMode !== undefined
      ? { ...(a.model !== undefined ? { model: a.model } : {}), ...(a.effort !== undefined ? { effort: a.effort } : {}), ...(a.permissionMode !== undefined ? { permissionMode: a.permissionMode } : {}) }
      : undefined;
    const params: Record<string, unknown> = {
      engine: a.engine, cwd, title: a.title,
      ...(env ? { env } : {}),
      ...(claude ? { claude } : {}),
      ...(a.engine === "pty" ? { pty: { cols: 80, rows: 24, command: ["sh"] } } : {}),
    };
    let created: Record<string, unknown>;
    try { created = await (await this.#link(a.as.personId)).call("session.create", params) as Record<string, unknown>; }
    catch (e) {
      const err = e instanceof DaemonError ? e : new DaemonError("down", "the session daemon is not answering");
      if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
      if (err.kind === "dropped") return fail("internal", err.message);
      return fail("unavailable", err.message);
    }
    const sessionId = sessionIdOf(created);
    if (!sessionId) return fail("internal", "the session daemon did not name the session");
    this.#titles.set(sessionId, a.title);
    if (a.prompt !== undefined) {
      try { await (await this.#link(a.as.personId)).call("session.send", { sessionId, text: a.prompt }); }
      catch (e) {
        const err = e instanceof DaemonError ? e : new DaemonError("dropped", "the session daemon connection dropped");
        if (err.kind === "rpc") return { ok: false as const, error: { code: "rejected" as const, executed: "no" as const, message: err.message, detail: { rpcCode: err.rpcCode ?? -32000 } } };
        return fail("internal", err.message);
      }
    }
    try { await (await this.#link(a.as.personId)).call("session.subscribe", { sessionId }); this.#watched.add(sessionId); }
    catch { /* a later inventory subscribes; the session itself exists */ }
    return ok<"session.create">({ sessionId, laneId: formatSessionLaneId(this.#node, sessionId) });
  }

  async #watchSession(sessionId: string, title: string): Promise<void> {
    this.#titles.set(sessionId, title);
    if (this.#watched.has(sessionId)) return;
    this.#watched.add(sessionId);
    try { await (await this.#link(NODE_CLIENT)).call("session.subscribe", { sessionId }); }
    catch { this.#watched.delete(sessionId); }
  }

  #summary(raw: unknown): SessionSummary {
    const s = sessionRecord(raw);
    const sessionId = typeof s.sessionId === "string" ? s.sessionId : "";
    const title = typeof s.title === "string" ? s.title : "";
    if (sessionId) this.#titles.set(sessionId, title);
    const claude = s.claude && typeof s.claude === "object" ? s.claude as Record<string, unknown> : {};
    const model = typeof s.model === "string" ? s.model : typeof claude.model === "string" ? claude.model : undefined;
    return {
      sessionId, laneId: sessionId === "" ? "" : formatSessionLaneId(this.#node, sessionId), title,
      engine: s.engine === "pty" ? "pty" : "claude",
      cwd: typeof s.cwd === "string" ? s.cwd : "/",
      state: typeof s.state === "string" ? s.state : "idle",
      pendingActions: typeof s.pendingActions === "number" ? s.pendingActions : 0,
      createdAt: typeof s.createdAt === "string" ? s.createdAt : new Date(0).toISOString(),
      ...(model !== undefined ? { model } : {}),
      ...(typeof s.account === "string" ? { account: s.account } : {}),
      ...(typeof s.waitingSince === "string" ? { waitingSince: s.waitingSince } : {}),
    };
  }

  async #link(name: string): Promise<Link> {
    if (!sessiondInstalled(this.#home)) throw new DaemonError("down", "the session daemon is not installed");
    const had = this.#links.get(name);
    if (had?.alive) { this.#touch(name); return had; }
    const pending = this.#opening.get(name);
    if (pending) return pending;
    const opening = this.#open(name);
    this.#opening.set(name, opening);
    try { return await opening; } finally { this.#opening.delete(name); }
  }

  async #open(name: string): Promise<Link> {
    while (this.#links.size >= MAX_LINKS) {
      const oldest = this.#order.find(n => n !== name);
      if (oldest === undefined) break;
      this.#drop(oldest, true);
    }
    const link = await Link.open(sessionSocketPath(), name, (method, params) => this.#note(method, params), link => this.#dropped(link), link => this.#idle(link));
    this.#links.set(name, link);
    this.#touch(name);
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

  #idle(link: Link): void { this.#drop(link.name, true); }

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

  #note(method: string, params: Record<string, unknown>): void {
    if (method === "session.resync") {
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      for (const sub of this.#subs.values()) {
        if (sub.sessionId !== sessionId) continue;
        sub.active = false;
        this.#emit({ v: 1, t: "ev.session.end", subId: sub.subId, reason: "resync" });
      }
      return;
    }
    if (method !== "session.event") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const seq = typeof params.seq === "number" ? params.seq : 0;
    const event = params.event && typeof params.event === "object" ? params.event as Record<string, unknown> : {};
    this.#lane(sessionId, seq, event);
    for (const sub of this.#subs.values()) {
      if (sub.sessionId !== sessionId || !sub.active || sub.credit <= 0 || seq <= sub.lastSent) continue;
      sub.credit -= 1;
      sub.lastSent = seq;
      this.#emit({ v: 1, t: "ev.session", subId: sub.subId, seq, event });
      if (sub.credit === 0) {
        sub.active = false;
        void this.#link(NODE_CLIENT).then(l => l.call("session.unsubscribe", { sessionId })).catch(() => undefined);
      }
    }
  }

  #lane(sessionId: string, seq: number, event: Record<string, unknown>): void {
    const key = `${sessionId}:${seq}:${String(event.type)}`;
    if (this.#hooked.has(key)) return;
    this.#hooked.add(key);
    if (this.#hooked.size > 2000) this.#hooked.clear();
    const window = this.#titles.get(sessionId) ?? "";
    const type = event.type;
    let path: "/lane" | "/hook/stop" | "/hook/failure" | null = null;
    let body: unknown = {};
    if (type === "action.requested") { path = "/lane"; body = { event: "needs_input", sessionId }; }
    else if (type === "action.resolved") { path = "/lane"; body = { event: "answered", sessionId }; }
    else if (type === "turn.completed") path = "/hook/stop";
    else if (type === "state" && event.state === "failed") path = "/hook/failure";
    if (!path || !this.#spool) return;
    const appended = this.#spool.append({ path, at: this.#now(), session: sessionId, window, body });
    if (appended.ok) this.#kick();
  }

  async #ensure(): Promise<void> {
    if (!this.#watching) return;
    if (!sessiondInstalled(this.#home)) { this.#publish({ state: "absent" }); return; }
    try {
      await this.#link(NODE_CLIENT);
    } catch (e) {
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

  #schedule(): void {
    if (!this.#watching) return;
    if (this.#timer) clearTimeout(this.#timer);
    // The socket is back: the next dial is soon, not after the outage backoff. A missing socket keeps that backoff.
    let wait: number;
    if (existsSync(sessionSocketPath())) wait = PRESENT_RETRY_MS;
    else {
      const ceiling = Math.min(RETRY_CEILING_MS, 1000 * 2 ** this.#fails);
      this.#fails = Math.min(this.#fails + 1, 15);
      wait = Math.floor(Math.random() * ceiling);
    }
    this.#timer = setTimeout(() => { this.#timer = null; void this.#ensure(); }, wait);
  }

  #publish(next: SessiondHealth): void {
    const same = this.#known && JSON.stringify(this.#state) === JSON.stringify(next);
    this.#known = true;
    this.#state = next;
    if (!same) this.#pulse();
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

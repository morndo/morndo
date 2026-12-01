// The cockpit API contract, fifth acceptance check: contract 1.4.0, lanes that run in live sessions
// (.keryx/runs/mac-foundation/PLAN.md, slice "relay"; ADR-0046).
//
// A lane led by an agent runs in a session of the session runtime (morndo-sessiond). The lane names its session, and
// the hub relays the session protocol to clients at /api/cockpit/sessions, deciding who may read a session and who may
// answer, type or interrupt in it. This check starts a real session daemon (with scripts/fixtures/fake-claude.mjs as
// the CLI) and the stand-in hub connected to it, and drives both. Assertion ids: P1, L1..L13 (L11 terminal lanes and
// L12 the hub's clock were added with the runtime's round 02, as were session.history and session.item in L3; L13 the
// session host restarting, and the L3..L6 additions, came from the slice's first reviews). Locked.
//
// usage: node scripts/cockpit-contract-v5-check.ts --sessions-bin <dir with morndo-sessiond and morndo-keeper> [--by-id]

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import net from "node:net";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCHEMA = "packages/cockpit-api/schema/cockpit.schema.json";
const OPENAPI = "packages/cockpit-api/schema/cockpit.openapi.json";
const STANDIN = "apps/cockpit-standin/src/main.ts";
const FAKE = resolve("scripts/fixtures/fake-claude.mjs");
const BASE = "/api/cockpit";
// 1.6.0 or a later 1.x minor: a later contract keeps every promise this one checks (amended for 1.7.0, hub-cockpit-s1)
const VERSION_OK = (v: unknown) => typeof v === "string" && /^1\.([6-9]|[1-9]\d+)\.\d+$/.test(v);
const VERSION = "1.6.0 or later";
const IDS = ["P1", "L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L10", "L11", "L12", "L13"];
const OWNER = "mara-lind";

const argv = process.argv.slice(2);
const binIdx = argv.indexOf("--sessions-bin");
const BIN = binIdx >= 0 ? argv[binIdx + 1] : undefined;

let passed = 0, failed = 0;
const counts: Record<string, number> = {};
function ok(cond: unknown, what: string) {
  const id = /^([A-Z]\d+|META)\b/.exec(what)?.[1] ?? "?";
  counts[id] = (counts[id] ?? 0) + 1;
  if (cond) passed++; else { failed++; console.log(`FAIL ${what}`); }
}
function fatal(what: string): never { console.log(`FAIL ${what}`); console.log(`cockpit contract v5: ${passed} passed, ${failed + 1} failed`); process.exit(1); }
const short = (v: unknown) => JSON.stringify(v)?.slice(0, 220);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- schema and OpenAPI
if (!existsSync(SCHEMA)) fatal("P1 no exported schema");
const schema: any = JSON.parse(readFileSync(SCHEMA, "utf8"));
const openapi: any = existsSync(OPENAPI) ? JSON.parse(readFileSync(OPENAPI, "utf8")) : {};
const defs: Record<string, any> = schema.$defs ?? {};
ok(VERSION_OK(schema["x-contract-version"]), `P1 the schema's x-contract-version is ${VERSION} (got ${schema["x-contract-version"]})`);
ok(VERSION_OK(openapi.info?.version), `P1 the OpenAPI info.version is ${VERSION} (got ${openapi.info?.version})`);
const refOf = (s: any): string | undefined => s?.$ref ?? (s?.allOf?.length === 1 ? s.allOf[0]?.$ref : undefined) ?? (s?.anyOf ?? []).map((b: any) => b?.$ref ?? (b?.allOf?.length === 1 ? b.allOf[0]?.$ref : undefined)).find(Boolean);
const nullable = (s: any) => (s?.anyOf ?? s?.oneOf ?? []).some((b: any) => b?.type === "null") || (Array.isArray(s?.type) && s.type.includes("null"));
{
  const lane = defs.LaneView;
  const p = lane?.properties?.session;
  ok(p && nullable(p) && refOf(p) === "#/$defs/LaneSession" && (lane.required ?? []).includes("session"), `L1 LaneView.session is a required, nullable LaneSession (${short(p)})`);
  const ls = defs.LaneSession;
  ok(ls?.properties?.sessionId?.type === "string" && ls?.properties?.host?.type === "string" && refOf(ls?.properties?.engine) === "#/$defs/SessionEngine" && refOf(ls?.properties?.state) === "#/$defs/SessionState",
    `L1 LaneSession has sessionId, host, engine and state (${short(ls?.properties && Object.keys(ls.properties))})`);
  const eng = JSON.stringify(defs.SessionEngine ?? {});
  ok(eng.includes("claude") && eng.includes("pty") && /cockpit-reader/.test(eng), "L1 SessionEngine names claude and pty and has a reader fallback");
  const st = JSON.stringify(defs.SessionState ?? {});
  ok(["starting", "idle", "running", "waiting", "exited", "failed"].every(s => st.includes(`"${s}"`)) && /cockpit-reader/.test(st), "L1 SessionState names the runtime's states and has a reader fallback");
  const file = (schema.$defs?.Command?.oneOf ?? schema.$defs?.Command?.anyOf ?? []).find((b: any) => JSON.stringify(b).includes('"lane.file"'));
  const props = file?.properties ?? {};
  ok(props.engine && !(file?.required ?? []).includes("engine"), `L1 lane.file takes an optional engine (${short(props.engine)})`);
  const route = openapi.paths?.[`${BASE}/sessions`]?.get;
  ok(route && route.responses?.["101"], "L1 the OpenAPI document names the session relay (GET /api/cockpit/sessions, 101 Switching Protocols)");
  ok(typeof route?.description === "string" && /session/i.test(route.description) && /(read|answer)/i.test(route.description), "L1 the relay's description says who may read and who may answer");
  const gen = spawnSync(process.execPath, ["packages/session-api/scripts/generate.ts", "--check"], { encoding: "utf8", timeout: 60000 });
  ok(gen.status === 0 && existsSync("packages/session-api/src/generated.ts"), `L1 the session protocol's TypeScript types are generated from crates/session-api's schema and current (exit ${gen.status}: ${short((gen.stderr || gen.stdout || "").slice(-200))})`);
  const info = `${openapi.info?.description ?? ""}`;
  ok(/\bDate\b/.test(info) && /clock/i.test(info), "L12 the OpenAPI document says the Date header of every response is the hub's clock");
}

// ---- processes
if (!BIN || !existsSync(join(BIN, "morndo-sessiond"))) fatal(`L2 pass --sessions-bin <dir with morndo-sessiond> (got ${BIN})`);
const roots: string[] = [];
const children: ChildProcess[] = [];
const sockets: string[] = [];
// stops every session a daemon runs before the daemon goes (keepers outlive the daemon by design)
async function stopAllSessions(socket: string) {
  await new Promise<void>(done => {
    const sock = net.createConnection(socket);
    let buf = "", id = 0;
    const pending = new Map<number, (m: any) => void>();
    const call = (method: string, params: unknown) => new Promise<any>(res => { const i = ++id; pending.set(i, res); sock.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
    sock.on("data", b => { buf += b; let k; while ((k = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, k); buf = buf.slice(k + 1); try { const m = JSON.parse(l); if (m.id !== undefined) { pending.get(m.id)?.(m); pending.delete(m.id); } } catch { /* partial */ } } });
    sock.on("error", () => done());
    const onConnect = async () => {
      const t = setTimeout(() => { sock.destroy(); done(); }, 8000);
      await call("initialize", { protocolVersion: "1.0", client: { name: "v5-teardown", version: "x" } });
      const list = (await call("session.list", {})).result?.sessions ?? [];
      for (const x of list) if (x.state !== "exited" && x.state !== "failed") await call("session.stop", { sessionId: x.sessionId, force: true });
      await sleep(800);
      clearTimeout(t); sock.destroy(); done();
    };
    sock.on("connect", () => { void onConnect(); });
  });
}
function daemonCall(socket: string, method: string, params: unknown): Promise<any> {
  return new Promise(done => {
    const sock = net.createConnection(socket);
    let buf = "";
    const t = setTimeout(() => { sock.destroy(); done({ error: { code: "timeout" } }); }, 8000);
    sock.on("data", b => { buf += b; let k; while ((k = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, k); buf = buf.slice(k + 1); try { const m = JSON.parse(l); if (m.id === 2) { clearTimeout(t); sock.destroy(); done(m); } } catch { /* partial */ } } });
    sock.on("error", () => { clearTimeout(t); done({ error: { code: "socket" } }); });
    sock.on("connect", () => {
      sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1.0", client: { name: "v5-probe", version: "x" } } }) + "\n");
      sock.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }) + "\n");
    });
  });
}
async function sessiond(root: string) {
  mkdirSync(join(root, "fake"), { recursive: true });
  const start = async () => {
    const child = spawn(join(BIN!, "morndo-sessiond"), ["--data-dir", join(root, "data"), "--run-dir", join(root, "run"), "--claude-bin", FAKE, "--keeper-bin", join(BIN!, "morndo-keeper")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FAKE_CLAUDE_LOG: join(root, "fake") } });
    children.push(child);
    const ready = await new Promise<any>((res, rej) => {
      let out = "";
      const t = setTimeout(() => rej(new Error(`sessiond not ready: ${out.slice(0, 300)}`)), 15000);
      child.stdout!.on("data", (b: Buffer) => { out += b; for (const l of out.split("\n")) { try { const j = JSON.parse(l); if (j.ready) { clearTimeout(t); res(j); } } catch { /* partial */ } } });
      child.on("exit", c => { clearTimeout(t); rej(new Error(`sessiond exited ${c}`)); });
    });
    return { child, ready };
  };
  let current = await start();
  sockets.push(current.ready.socket);
  return {
    socket: current.ready.socket as string, fake: join(root, "fake"),
    /** Stops the daemon and starts a new one on the same folders: sessions live on in their keepers. */
    async restart() {
      const old = current.child;
      const gone = new Promise<void>(r => { old.once("exit", () => r()); });
      old.kill("SIGTERM");
      await Promise.race([gone, sleep(8000)]);
      current = await start();
    },
  };
}
async function standin(extra: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [STANDIN, "--module", "gtm", "--port", "0", ...extra], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  children.push(child);
  const url = await new Promise<string>((res, rej) => {
    let out = "";
    const t = setTimeout(() => rej(new Error(`stand-in not listening: ${out.slice(0, 300)}`)), 15000);
    const read = (b: Buffer) => { out += b; const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out); if (m) { clearTimeout(t); res(m[1]!); } };
    child.stdout!.on("data", read); child.stderr!.on("data", read);
    child.on("exit", c => { clearTimeout(t); rej(new Error(`stand-in exited ${c}: ${out.slice(0, 300)}`)); });
  });
  return { child, url };
}
const asOf = (as?: string) => (as ? `?as=${as}` : "");
async function get(url: string, path: string, as?: string) {
  const r = await fetch(url + BASE + path + asOf(as));
  return { status: r.status, body: (r.headers.get("content-type") ?? "").includes("json") ? await r.json() as any : await r.text() };
}
async function act(url: string, command: unknown, as?: string) {
  const r = await fetch(url + BASE + "/actions" + asOf(as), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
  return { status: r.status, body: await r.json() as any };
}
function feed(url: string, as?: string) {
  const frames: any[] = [];
  const ws = new WebSocket(url.replace("http", "ws") + BASE + "/feed" + asOf(as));
  const opened = new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("feed did not open")); });
  ws.onmessage = m => { try { frames.push(JSON.parse(String(m.data))); } catch { /* not json */ } };
  return { ws, frames, opened };
}
// a JSON-RPC client of the relay
class Relay {
  ws: WebSocket; events: any[] = []; raw: any[] = []; errors: any[] = []; private id = 1; private waiting = new Map<number, (m: any) => void>(); closed = false; closeCode = 0;
  opened: Promise<void>;
  constructor(url: string, as?: string) {
    this.ws = new WebSocket(url.replace("http", "ws") + BASE + "/sessions" + asOf(as));
    this.opened = new Promise<void>((res, rej) => { this.ws.onopen = () => res(); this.ws.onerror = () => rej(new Error("relay did not open")); });
    this.ws.onclose = e => { this.closed = true; this.closeCode = e.code; };
    this.ws.onmessage = m => {
      const j = JSON.parse(String(m.data));
      this.raw.push(j);
      if (j.method === "session.event") this.events.push(j.params);
      else if (j.id !== undefined) { const w = this.waiting.get(j.id); this.waiting.delete(j.id); w?.(j); }
    };
  }
  call(method: string, params: unknown = {}, timeoutMs = 8000): Promise<{ result?: any; error?: any }> {
    const id = this.id++;
    return new Promise(res => {
      const t = setTimeout(() => { this.waiting.delete(id); res({ error: { code: "timeout", message: `${method} timed out` } }); }, timeoutMs);
      this.waiting.set(id, m => { clearTimeout(t); res({ result: m.result, error: m.error }); });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }
  of(sid: string) { return this.events.filter(e => e.sessionId === sid); }
  async waitFor<T>(f: () => T | undefined | false, ms = 10000, what = "condition"): Promise<T> {
    const end = Date.now() + ms;
    for (;;) { const v = f(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
  }
  close() { this.ws.close(); }
}
async function fileLane(url: string, text: string, topicId = "content", as?: string) {
  const r = await act(url, { type: "lane.file", text, topicId, engine: "claude" }, as);
  const laneId = r.body?.laneId;
  ok(r.status === 200 && typeof laneId === "string", `L2 lane.file with an engine files a lane (${r.status} ${short(r.body)})`);
  let lane: any;
  for (let i = 0; i < 100; i++) { lane = (await get(url, `/lanes/${laneId}`)).body; if (lane?.session?.sessionId) break; await sleep(100); }
  return { laneId, lane, sid: lane?.session?.sessionId as string };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "cc5-")); roots.push(root);
  const sd = await sessiond(root);
  const cwd = join(root, "lanes"); mkdirSync(cwd);
  // the person's login shell: a stand-in that says how it was started, then runs /bin/sh
  const shell = join(root, "login-shell.sh");
  writeFileSync(shell, '#!/bin/sh\necho "login-shell:$1"\nexec /bin/sh "$@"\n'); chmodSync(shell, 0o755);
  const hub = await standin(["--sessiond-socket", sd.socket, "--session-cwd", cwd, "--allow-terminal-lanes"], { SHELL: shell });
  const w = await get(hub.url, "/workspace");
  ok(VERSION_OK(w.body?.contractVersion) && VERSION_OK((await fetch(hub.url + BASE + "/workspace")).headers.get("cockpit-contract")), `P1 the stand-in names contract ${VERSION}`);
  const dated = (await fetch(hub.url + BASE + "/workspace")).headers.get("date");
  ok(dated && Number.isFinite(Date.parse(dated)), `L12 every response carries a Date header (${dated})`);

  // L2 a filed lane runs in a live session
  const a = await fileLane(hub.url, "SCENARIO hello");
  ok(a.lane?.session && a.lane.session.engine === "claude" && typeof a.lane.session.host === "string" && a.lane.session.host.length > 0 && /^[0-9a-f-]{36}$/.test(a.sid ?? ""), `L2 the lane names its session (${short(a.lane?.session)})`);
  let firstUser: any;
  for (let i = 0; i < 100 && !firstUser; i++) {
    const f = join(sd.fake, `${a.sid}.stdin.jsonl`);
    if (existsSync(f)) firstUser = readFileSync(f, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).find(m => m.type === "user");
    if (!firstUser) await sleep(100);
  }
  ok(firstUser && JSON.stringify(firstUser.message?.content).includes("SCENARIO hello"), "L2 the ask is the session's first message");
  const runs = existsSync(join(sd.fake, `${a.sid}.runs.jsonl`)) ? readFileSync(join(sd.fake, `${a.sid}.runs.jsonl`), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  ok(runs[0]?.cwd && String(runs[0].cwd).includes("lanes"), `L2 the session runs in a folder under the hub's session folder (${runs[0]?.cwd})`);

  // L3 the relay streams a session to the owner
  const owner = new Relay(hub.url); await owner.opened;
  const init = await owner.call("initialize", { protocolVersion: "1.0", client: { name: "check", version: "v5" } });
  ok(init.result?.protocolVersion?.startsWith("1."), `L3 the relay speaks the session protocol (${short(init)})`);
  const sub = await owner.call("session.subscribe", { sessionId: a.sid, fromSeq: 1 });
  ok(sub.result?.mode === "replay" || sub.result?.mode === "snapshot", `L3 the owner may subscribe to a lane's session (${short(sub)})`);
  const text = await owner.waitFor(() => { const t = owner.of(a.sid).filter(e => e.event.type === "item.delta").map(e => e.event.text).join(""); return t.includes("Hello from the fake") ? t : undefined; }, 10000, "streamed text").catch(() => "");
  ok(text.includes("Hello from the fake"), "L3 the relay streams the session's events");
  await owner.waitFor(() => owner.of(a.sid).find(e => e.event.type === "turn.completed"), 10000, "first turn").catch(() => undefined);
  const hist = await owner.call("session.history", { sessionId: a.sid, limit: 50 });
  const firstItem = hist.result?.items?.[0];
  ok(Array.isArray(hist.result?.items) && typeof hist.result?.more === "boolean" && firstItem?.itemId, `L3 the owner may page a session's history through the relay (${short(hist)})`);
  const one = await owner.call("session.item", { sessionId: a.sid, itemId: firstItem?.itemId });
  ok(one.result?.item?.itemId === firstItem?.itemId, `L3 the owner may fetch one item whole through the relay (${short(one)})`);
  const pipe = new Relay(hub.url); await pipe.opened;
  const [pi, pg] = await Promise.all([pipe.call("initialize", { protocolVersion: "1.0", client: { name: "pipe", version: "x" } }), pipe.call("session.get", { sessionId: a.sid })]);
  ok(pi.result !== undefined && pg.result?.session?.sessionId === a.sid, `L3 a call sent right behind initialize, before its answer, is answered (${short(pg.error ?? "answered")})`);
  pipe.close();
  const mode = await owner.call("session.setPermissionMode", { sessionId: a.sid, mode: "acceptEdits" });
  ok(mode.result !== undefined, `L3 the owner may change a session's permission mode through the relay (${short(mode.error ?? "ok")})`);
  const streamed = (r: Relay, sid: string) => r.of(sid).filter(e => e.event.type === "item.delta").map(e => e.event.text ?? "").join("");
  const big = await fileLane(hub.url, "SCENARIO bigpermission");
  await owner.call("session.subscribe", { sessionId: big.sid, fromSeq: 1 });
  const bigAsk = await owner.waitFor(() => owner.of(big.sid).find(e => e.event.type === "action.requested")?.event.action, 20000, "big action").catch(() => undefined);
  ok(bigAsk && JSON.stringify(bigAsk.input ?? {}).length > 3_000_000 && !owner.closed, `L3 a 3 MB event passes the relay whole and the connection stays open (${JSON.stringify(bigAsk?.input ?? {}).length} bytes)`);
  const wholeBig = await owner.call("session.action", { sessionId: big.sid, actionId: bigAsk?.actionId });
  ok(JSON.stringify(wholeBig.result?.action?.input ?? {}).length > 3_000_000 && wholeBig.result?.action?.inputSha256 === bigAsk?.inputSha256, `L3 the owner fetches a big request whole through the relay (session.action) (${short(wholeBig.error ?? "whole")})`);
  await owner.call("session.answer", { sessionId: big.sid, actionId: bigAsk?.actionId, answer: { kind: "allow", inputSha256: wholeBig.result?.action?.inputSha256 } });
  const intact = await owner.waitFor(() => streamed(owner, big.sid).includes("content intact: true"), 15000, "intact").then(() => true, () => false);
  ok(intact, "L3 an answer through the relay, with the request's fingerprint, hands the CLI its original 3 MB input");

  // L4 a question waits for the owner, shows on the lane, is answered through the relay
  const ownerFeed = feed(hub.url); await ownerFeed.opened;
  const waitCount = async (as?: string) => Number(/(\d+) wait for you/.exec(`${(await get(hub.url, "/manager", as)).body?.summary ?? ""}`)?.[1] ?? 0);
  const waitingBefore = await waitCount();
  const b = await fileLane(hub.url, "SCENARIO question");
  await owner.call("session.subscribe", { sessionId: b.sid, fromSeq: 1 });
  const ask = await owner.waitFor(() => owner.of(b.sid).find(e => e.event.type === "action.requested")?.event.action, 10000, "action").catch(() => undefined);
  ok(ask?.kind === "question", "L4 the session's question reaches the owner through the relay");
  let lb: any;
  for (let i = 0; i < 50; i++) { lb = (await get(hub.url, `/lanes/${b.laneId}`)).body; if (lb?.session?.state === "waiting") break; await sleep(100); }
  ok(lb?.session?.state === "waiting" && /waits for you/i.test(`${lb?.stateWord} ${lb?.standing?.headline}`), `L4 the lane says it waits for you while the question is open (${short([lb?.session?.state, lb?.stateWord, lb?.standing?.headline])})`);
  ok(lb?.waitsFor?.id === OWNER, `L4 the waiting lane names the person it waits for (${short(lb?.waitsFor?.id ?? null)})`);
  ok(await waitCount() === waitingBefore + 1, `L4 the Manager counts the lane among those that wait for you (${waitingBefore} before, ${await waitCount()} now)`);
  ok(ownerFeed.frames.some(f => f.type === "lane.changed" && f.laneId === b.laneId), "L7 the owner's feed hears lane.changed when the session starts waiting");
  const ans = await owner.call("session.answer", { sessionId: b.sid, actionId: ask?.actionId, answer: { kind: "answers", answers: { "Which file name should I use?": "alpha.txt", "Which sections should the file have?": ["Intro"] } } });
  ok(ans.result !== undefined, `L4 the owner answers through the relay (${short(ans)})`);
  const resolved = await owner.waitFor(() => owner.of(b.sid).find(e => e.event.type === "action.resolved")?.event, 8000, "resolved").catch(() => undefined);
  ok(resolved?.by === OWNER, `L4 the answer is credited to the person, not the client (${short(resolved)})`);
  for (let i = 0; i < 50; i++) { lb = (await get(hub.url, `/lanes/${b.laneId}`)).body; if (lb?.session?.state !== "waiting") break; await sleep(100); }
  ok(lb?.session?.state !== "waiting" && !/waits for you/i.test(lb?.stateWord ?? ""), "L4 once answered the lane no longer waits for you");

  // L5 rights: a watcher may not read a session; a worker may read and answer; nobody else may read it
  const c = await fileLane(hub.url, "SCENARIO question");
  const tom = new Relay(hub.url, "tom-ahrens"); await tom.opened;
  await tom.call("initialize", { protocolVersion: "1.0", client: { name: "tom", version: "x" } });
  const tomSub = await tom.call("session.subscribe", { sessionId: c.sid });
  ok(tomSub.error?.code === -32050, `L5 a watcher (status only) may not read a lane's session: -32050 (${short(tomSub)})`);
  await act(hub.url, { type: "access.set", topicId: "content", personId: "lea-brandt", access: { kind: "all", stages: [] } });
  const lea = new Relay(hub.url, "lea-brandt"); await lea.opened;
  await lea.call("initialize", { protocolVersion: "1.0", client: { name: "lea", version: "x" } });
  const leaSub = await lea.call("session.subscribe", { sessionId: c.sid, fromSeq: 1 });
  ok(leaSub.result !== undefined, `L5 a person with full access to the topic may read the session (${short(leaSub)})`);
  const leaAsk = await lea.waitFor(() => lea.of(c.sid).find(e => e.event.type === "action.requested")?.event.action, 10000, "lea action").catch(() => undefined);
  const lc = (await get(hub.url, `/lanes/${c.laneId}`, "lea-brandt")).body;
  ok(lc?.waitsFor?.id === OWNER && !/waits for you/i.test(`${lc?.stateWord}`) && /mara/i.test(`${lc?.stateWord} ${lc?.standing?.headline}`), `L5 a teammate who may answer sees whom the lane waits for, not "Waits for you" (${short([lc?.stateWord, lc?.waitsFor?.id ?? null])})`);
  const leaAns = await lea.call("session.answer", { sessionId: c.sid, actionId: leaAsk?.actionId, answer: { kind: "deny", message: "Not now." } });
  ok(leaAns.result !== undefined, `L5 a person who may work the lane may answer its question (${short(leaAns)})`);
  const r2 = await lea.waitFor(() => lea.of(c.sid).find(e => e.event.type === "action.resolved")?.event, 8000, "lea resolved").catch(() => undefined);
  ok(r2?.by === "lea-brandt", `L5 the answer is credited to Lea (${short(r2)})`);
  const tomSend = await tom.call("session.send", { sessionId: c.sid, text: "hi" });
  ok(tomSend.error?.code === -32050, "L5 a watcher may not write to a session");
  for (const [method, params] of [["session.history", { sessionId: c.sid }], ["session.item", { sessionId: c.sid, itemId: "x" }], ["session.get", { sessionId: c.sid }], ["session.interrupt", { sessionId: c.sid }], ["session.action", { sessionId: c.sid, actionId: "x" }], ["session.setPermissionMode", { sessionId: c.sid, mode: "acceptEdits" }], ["session.setModel", { sessionId: c.sid, model: "sonnet" }]] as const) {
    const r = await tom.call(method, params);
    ok(r.error?.code === -32050, `L5 a watcher gets -32050 for ${method} (${short(r)})`);
  }
  // rights hold for every call and every event: a person whose access is taken away stops hearing the session at once
  await lea.waitFor(() => lea.of(c.sid).find(e => e.event.type === "turn.completed"), 8000, "lea's turn ends").catch(() => undefined);
  await act(hub.url, { type: "access.set", topicId: "content", personId: "lea-brandt", access: { kind: "view", stages: [] } });
  await sleep(200);
  const leaHeard = lea.of(c.sid).length;
  await owner.call("session.subscribe", { sessionId: c.sid });
  await owner.call("session.send", { sessionId: c.sid, text: "SCENARIO hello" });
  const deltas = (r: Relay, sid: string) => r.of(sid).filter(e => e.event.type === "item.delta").map(e => e.event.text ?? "").join("");
  const ownerHeard = await owner.waitFor(() => deltas(owner, c.sid).includes("Hello from the fake"), 10000, "owner hears c").catch(() => false);
  await sleep(300);
  const leaGet = await lea.call("session.get", { sessionId: c.sid });
  const unsubscribed = lea.raw.filter(m => m.method === "session.unsubscribed" && m.params?.sessionId === c.sid);
  ok(unsubscribed.length === 1 && unsubscribed[0].params?.reason === "forbidden", `L5 a person who loses access is told once that the subscription ended (session.unsubscribed, reason forbidden) (${short(unsubscribed.map(m => m.params))})`);
  ok(ownerHeard && lea.of(c.sid).length === leaHeard && leaGet.error?.code === -32050, `L5 once Lea is a watcher she hears nothing more of the session and gets -32050 (${lea.of(c.sid).length - leaHeard} new events, ${short(leaGet.error)})`);

  // L6 the relay passes only what clients may do; lane lifecycle goes through the hub's commands
  for (const method of ["session.create", "session.stop", "session.remove", "session.restart", "session.list"]) {
    const r = await owner.call(method, method === "session.create" ? { engine: "claude", cwd: cwd } : { sessionId: a.sid });
    ok(r.error && (r.error.code === -32601 || r.error.code === -32050), `L6 the relay refuses ${method} (${short(r.error)})`);
  }
  const laneA = (await get(hub.url, `/lanes/${a.laneId}`)).body;
  const stopAct = (laneA?.acts ?? []).find((x: any) => x.id === "stop");
  ok(stopAct, `L6 a lane with a live session offers a Stop act (${short((laneA?.acts ?? []).map((x: any) => x.id))})`);
  const stopped = await act(hub.url, { type: "lane.act", laneId: a.laneId, act: "stop" });
  ok(stopped.status === 200, `L6 lane.act stop is accepted (${stopped.status} ${short(stopped.body)})`);
  let la: any;
  for (let i = 0; i < 80; i++) { la = (await get(hub.url, `/lanes/${a.laneId}`)).body; if (la?.session?.state === "exited") break; await sleep(100); }
  ok(la?.session?.state === "exited", `L6 stopping the lane ends its session (${short(la?.session)})`);
  const sidebarNow = JSON.stringify((await get(hub.url, "/sidebar")).body ?? {});
  ok(sidebarNow.includes(a.laneId) && la?.state !== "done" && (la?.acts ?? []).some((x: any) => x.id === "restart"), `L6 a stopped lane stays in the sidebar, not done, and offers Restart (${short([la?.state, (la?.acts ?? []).map((x: any) => x.id)])})`);

  const rsl = await fileLane(hub.url, "SCENARIO hello");
  for (let i = 0; i < 50; i++) { const l = (await get(hub.url, `/lanes/${rsl.laneId}`)).body; if (l?.session?.state === "idle") break; await sleep(100); }
  await act(hub.url, { type: "lane.act", laneId: rsl.laneId, act: "stop" });
  for (let i = 0; i < 50; i++) { const l = (await get(hub.url, `/lanes/${rsl.laneId}`)).body; if (l?.session?.state === "exited") break; await sleep(100); }
  // in order: the Restart is accepted, then the Stop goes out at once, while the restarted CLI is still starting (two
  // requests sent side by side may reach the hub in either order, and a Stop that came first would rightly be refused)
  const restarted = await act(hub.url, { type: "lane.act", laneId: rsl.laneId, act: "restart" });
  const stoppedAgain = await act(hub.url, { type: "lane.act", laneId: rsl.laneId, act: "stop" });
  let afterBoth: any;
  for (let i = 0; i < 80; i++) { await sleep(100); afterBoth = await daemonCall(sd.socket, "session.get", { sessionId: rsl.sid }); if (["exited", "failed"].includes(afterBoth.result?.session?.state)) break; }
  ok(restarted.status === 200 && stoppedAgain.status === 200 && ["exited", "failed"].includes(afterBoth.result?.session?.state), `L6 a Stop sent right behind a Restart is carried out, not dropped (${restarted.status}/${stoppedAgain.status}, ${short(afterBoth.result?.session?.state ?? afterBoth.error)})`);

  const u = await fileLane(hub.url, "SCENARIO slow");
  const undone = await act(hub.url, { type: "lane.undoFile", laneId: u.laneId });
  let ended: any;
  for (let i = 0; i < 80; i++) { ended = await daemonCall(sd.socket, "session.get", { sessionId: u.sid }); if (ended.error?.code === -32001 || ["exited", "failed"].includes(ended.result?.session?.state)) break; await sleep(100); }
  ok(undone.status === 200 && (ended.error?.code === -32001 || ["exited", "failed"].includes(ended.result?.session?.state)), `L6 undoing a lane ends its session, which nobody could reach afterwards (${undone.status}, ${short(ended.error ?? ended.result?.session?.state)})`);

  // L8 a guessed session id gives nothing to a person who may not read its lane
  const jonas = new Relay(hub.url, "jonas-falk"); await jonas.opened;
  await jonas.call("initialize", { protocolVersion: "1.0", client: { name: "jonas", version: "x" } });
  const guess = await jonas.call("session.subscribe", { sessionId: b.sid, fromSeq: 1 });
  await sleep(500);
  ok(guess.error?.code === -32050 && jonas.of(b.sid).length === 0, "L8 a person without access gets no events for a session whose id they guessed");
  const ghost = await owner.call("session.subscribe", { sessionId: "00000000-0000-4000-8000-000000000000" });
  ok(ghost.error?.code === -32050 || ghost.error?.code === -32001, "L8 a session that belongs to no lane is not served");

  // L9 a client that reconnects replays what it missed, through the relay
  const before = owner.of(b.sid).length;
  owner.close();
  const again = new Relay(hub.url); await again.opened;
  await again.call("initialize", { protocolVersion: "1.0", client: { name: "check", version: "v5" } });
  await again.call("session.subscribe", { sessionId: b.sid, fromSeq: 1 });
  await again.waitFor(() => again.of(b.sid).length >= before, 8000, "replay").catch(() => undefined);
  const seqs = again.of(b.sid).map(e => e.seq);
  ok(seqs.length >= before && seqs.every((s, i) => i === 0 || s === seqs[i - 1]! + 1), "L9 a reconnecting client replays the session from seq 1 without gaps");

  // L11 a terminal lane runs the person's login shell; workers type and resize, watchers may not
  const t = await act(hub.url, { type: "lane.file", text: "Tidy the export folder", topicId: "content", engine: "pty" });
  let tl: any;
  for (let i = 0; i < 100; i++) { tl = t.body?.laneId ? (await get(hub.url, `/lanes/${t.body.laneId}`)).body : undefined; if (tl?.session?.sessionId) break; await sleep(100); }
  const tsid = tl?.session?.sessionId as string;
  ok(t.status === 200 && tl?.session?.engine === "pty", `L11 lane.file with engine pty files a terminal lane (${short(tl?.session)})`);
  const term = new Relay(hub.url); await term.opened;
  await term.call("initialize", { protocolVersion: "1.0", client: { name: "term", version: "x" } });
  await term.call("session.subscribe", { sessionId: tsid, fromSeq: 1 });
  const screen = () => term.of(tsid).filter(e => e.event.type === "output").map(e => Buffer.from(e.event.data, "base64").toString("utf8")).join("");
  const started = await term.waitFor(() => /login-shell:-l/.test(screen()), 8000, "login shell").catch(() => false);
  ok(started, `L11 the terminal runs the person's login shell, $SHELL -l (${short(screen().slice(-120))})`);
  const typed = await term.call("session.input", { sessionId: tsid, data: Buffer.from("printf 't%s\\n' $((40+2))\n").toString("base64") });
  const ran = await term.waitFor(() => /\bt42\b/.test(screen()), 8000, "typed command").catch(() => false);
  ok(typed.result !== undefined && ran, `L11 the owner types in the terminal through the relay and the shell runs it (${short(typed)})`);
  const rs = await term.call("session.resize", { sessionId: tsid, cols: 100, rows: 30 });
  const resized = await term.waitFor(() => term.of(tsid).find(e => e.event.type === "resized" && e.event.cols === 100 && e.event.rows === 30), 5000, "resized").catch(() => undefined);
  ok(rs.result !== undefined && resized, `L11 the owner resizes the terminal through the relay (${short(rs)})`);
  const tomType = await tom.call("session.input", { sessionId: tsid, data: Buffer.from("echo no\n").toString("base64") });
  const tomSize = await tom.call("session.resize", { sessionId: tsid, cols: 80, rows: 24 });
  ok(tomType.error?.code === -32050 && tomSize.error?.code === -32050, "L11 a watcher may neither type in nor resize a terminal lane");
  const tStop = await act(hub.url, { type: "lane.act", laneId: t.body?.laneId, act: "stop" });
  let tl2: any;
  for (let i = 0; i < 80; i++) { tl2 = (await get(hub.url, `/lanes/${t.body?.laneId}`)).body; if (tl2?.session?.state === "exited") break; await sleep(100); }
  ok(tStop.status === 200 && tl2?.session?.state === "exited", `L11 stopping a terminal lane ends its shell (${short(tl2?.session)})`);
  term.close();

  const guarded = await standin(["--sessiond-socket", sd.socket, "--session-cwd", cwd], { SHELL: shell });
  const refused = await act(guarded.url, { type: "lane.file", text: "A shell, please", topicId: "content", engine: "pty" });
  ok(refused.status >= 400 && refused.status < 500 && /terminal/i.test(JSON.stringify(refused.body)), `L11 a stand-in started without --allow-terminal-lanes files no terminal lane (its only identity is ?as=) (${refused.status} ${short(refused.body)})`);

  // L13 the session host restarts under a live relay client: the relay tells its clients (it closes them), a client that
  // reconnects resumes exactly where it was, and the hub keeps following its lanes
  const g = await fileLane(hub.url, "SCENARIO hello");
  const r13 = new Relay(hub.url); await r13.opened;
  await r13.call("initialize", { protocolVersion: "1.0", client: { name: "r13", version: "x" } });
  await r13.call("session.subscribe", { sessionId: g.sid, fromSeq: 1 });
  await r13.waitFor(() => r13.of(g.sid).some(e => e.event.type === "turn.completed"), 10000, "g's first turn").catch(() => undefined);
  const lastG = Math.max(0, ...r13.of(g.sid).map(e => e.seq as number));
  await sd.restart();
  const told = await r13.waitFor(() => r13.closed, 15000, "the relay closes").then(() => true, () => false);
  ok(told, "L13 when the session host restarts, the relay closes its clients' connections so they reconnect, instead of going quiet");
  const r13b = new Relay(hub.url); await r13b.opened;
  await r13b.call("initialize", { protocolVersion: "1.0", client: { name: "r13b", version: "x" } });
  const resumed = await r13b.call("session.subscribe", { sessionId: g.sid, fromSeq: lastG + 1 });
  ok(resumed.result !== undefined, `L13 after the restart a client resumes the session (${short(resumed.error ?? resumed.result?.mode)})`);
  await r13b.call("session.send", { sessionId: g.sid, text: "SCENARIO echo after the restart" });
  const echoed = await r13b.waitFor(() => r13b.of(g.sid).filter(e => e.event.type === "item.delta").map(e => e.event.text ?? "").join("").includes("echo: SCENARIO echo after the restart"), 15000, "echo after restart").then(() => true, () => false);
  const firstNew = r13b.of(g.sid)[0]?.seq;
  ok(echoed && firstNew === lastG + 1, `L13 the lane works after the restart and its stream goes on at seq ${lastG + 1} (first ${short(firstNew ?? null)})`);
  let lg: any;
  for (let i = 0; i < 60; i++) { lg = (await get(hub.url, `/lanes/${g.laneId}`)).body; if (lg?.session?.state === "idle") break; await sleep(250); }
  ok(lg?.session?.state === "idle", `L13 the hub keeps following the lane's session after the host restarted (${short(lg?.session?.state ?? null)})`);
  r13b.close();

  const down = await standin(["--sessiond-socket", join(root, "no-such-daemon.sock"), "--session-cwd", cwd]);
  const downRelay = new Relay(down.url); await downRelay.opened.catch(() => undefined);
  const downInit = downRelay.closed ? { error: { code: `closed ${downRelay.closeCode}` } } : await downRelay.call("initialize", { protocolVersion: "1.0", client: { name: "x", version: "x" } });
  ok(downInit.error?.code === -32051, `L10 with a session host configured but not running, initialize answers -32051 (no host), not a restart close (${short(downInit.error ?? downInit.result)})`);
  downRelay.close();

  // L10 without a session daemon the hub still files the lane, with no session, and says so
  const bare = await standin([]);
  const r = await act(bare.url, { type: "lane.file", text: "Profile three trade fairs", topicId: "content", engine: "claude" });
  const laneB = r.body?.laneId ? (await get(bare.url, `/lanes/${r.body.laneId}`)).body : undefined;
  ok(r.status === 200 && laneB && laneB.session === null && /no agent host|not connected|cannot start/i.test(`${laneB.standing?.headline} ${laneB.standing?.detail}`), `L10 without a session host the lane is filed without a session and says why (${short(laneB && [laneB.session, laneB.standing])})`);
  const bareRelay = new Relay(bare.url); await bareRelay.opened.catch(() => undefined);
  const bareInit = bareRelay.closed ? { error: { code: "closed" } } : await bareRelay.call("initialize", { protocolVersion: "1.0", client: { name: "x", version: "x" } });
  ok(bareInit.error !== undefined || bareRelay.closed, "L10 the relay says it has no session host instead of hanging");

  ownerFeed.ws.close(); tom.close(); lea.close(); jonas.close(); again.close(); bareRelay.close();
}

try { await main(); }
catch (e) { ok(false, `META the check ran to the end (${String((e as Error)?.message ?? e).slice(0, 300)})`); }
finally {
  for (const s of sockets) await stopAllSessions(s);
  for (const c of children) { try { c.kill("SIGTERM"); } catch { /* gone */ } }
  await sleep(300);
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } }
}
const missing = IDS.filter(id => !counts[id]);
ok(missing.length === 0, `META every plan decision has an assertion (missing ${missing.join(", ")})`);
if (argv.includes("--by-id")) console.log(IDS.map(id => `${id} ${counts[id] ?? 0}`).join(", "));
console.log(`cockpit contract v5: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

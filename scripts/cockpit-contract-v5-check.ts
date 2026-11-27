// The cockpit API contract, fifth acceptance check: contract 1.3.0, lanes that run in live sessions
// (.keryx/runs/mac-foundation/PLAN.md, slice "relay"; ADR-0046).
//
// A lane led by an agent runs in a session of the session runtime (morndo-sessiond). The lane names its session, and
// the hub relays the session protocol to clients at /api/cockpit/sessions, deciding who may read a session and who may
// answer, type or interrupt in it. This check starts a real session daemon (with scripts/fixtures/fake-claude.mjs as
// the CLI) and the stand-in hub connected to it, and drives both. Assertion ids: P1, L1..L10. It is locked.
//
// usage: node scripts/cockpit-contract-v5-check.ts --sessions-bin <dir with morndo-sessiond and morndo-keeper> [--by-id]

import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const SCHEMA = "packages/cockpit-api/schema/cockpit.schema.json";
const OPENAPI = "packages/cockpit-api/schema/cockpit.openapi.json";
const STANDIN = "apps/cockpit-standin/src/main.ts";
const FAKE = resolve("scripts/fixtures/fake-claude.mjs");
const BASE = "/api/cockpit";
const VERSION = "1.3.0";
const IDS = ["P1", "L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9", "L10"];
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
ok(schema["x-contract-version"] === VERSION, `P1 the schema's x-contract-version is ${VERSION} (got ${schema["x-contract-version"]})`);
ok(openapi.info?.version === VERSION, `P1 the OpenAPI info.version is ${VERSION} (got ${openapi.info?.version})`);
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
    sock.on("connect", async () => {
      const t = setTimeout(() => { sock.destroy(); done(); }, 8000);
      await call("initialize", { protocolVersion: "1.0", client: { name: "v5-teardown", version: "x" } });
      const list = (await call("session.list", {})).result?.sessions ?? [];
      for (const x of list) if (x.state !== "exited" && x.state !== "failed") await call("session.stop", { sessionId: x.sessionId, force: true });
      await sleep(800);
      clearTimeout(t); sock.destroy(); done();
    });
  });
}
async function sessiond(root: string) {
  mkdirSync(join(root, "fake"), { recursive: true });
  const child = spawn(join(BIN!, "morndo-sessiond"), ["--data-dir", join(root, "data"), "--run-dir", join(root, "run"), "--claude-bin", FAKE, "--keeper-bin", join(BIN!, "morndo-keeper")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FAKE_CLAUDE_LOG: join(root, "fake") } });
  children.push(child);
  const ready = await new Promise<any>((res, rej) => {
    let out = "";
    const t = setTimeout(() => rej(new Error(`sessiond not ready: ${out.slice(0, 300)}`)), 15000);
    child.stdout!.on("data", (b: Buffer) => { out += b; for (const l of out.split("\n")) { try { const j = JSON.parse(l); if (j.ready) { clearTimeout(t); res(j); } } catch { /* partial */ } } });
    child.on("exit", c => { clearTimeout(t); rej(new Error(`sessiond exited ${c}`)); });
  });
  sockets.push(ready.socket);
  return { child, socket: ready.socket as string, fake: join(root, "fake") };
}
async function standin(extra: string[]) {
  const child = spawn(process.execPath, [STANDIN, "--module", "gtm", "--port", "0", ...extra], { stdio: ["ignore", "pipe", "pipe"] });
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
  ws: WebSocket; events: any[] = []; errors: any[] = []; private id = 1; private waiting = new Map<number, (m: any) => void>(); closed = false; closeCode = 0;
  opened: Promise<void>;
  constructor(url: string, as?: string) {
    this.ws = new WebSocket(url.replace("http", "ws") + BASE + "/sessions" + asOf(as));
    this.opened = new Promise<void>((res, rej) => { this.ws.onopen = () => res(); this.ws.onerror = () => rej(new Error("relay did not open")); });
    this.ws.onclose = e => { this.closed = true; this.closeCode = e.code; };
    this.ws.onmessage = m => {
      const j = JSON.parse(String(m.data));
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
  const hub = await standin(["--sessiond-socket", sd.socket, "--session-cwd", cwd]);
  const w = await get(hub.url, "/workspace");
  ok(w.body?.contractVersion === VERSION && (await fetch(hub.url + BASE + "/workspace")).headers.get("cockpit-contract") === VERSION, `P1 the stand-in names contract ${VERSION}`);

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

  // L4 a question waits for the owner, shows on the lane, is answered through the relay
  const ownerFeed = feed(hub.url); await ownerFeed.opened;
  const b = await fileLane(hub.url, "SCENARIO question");
  await owner.call("session.subscribe", { sessionId: b.sid });
  const ask = await owner.waitFor(() => owner.of(b.sid).find(e => e.event.type === "action.requested")?.event.action, 10000, "action").catch(() => undefined);
  ok(ask?.kind === "question", "L4 the session's question reaches the owner through the relay");
  let lb: any;
  for (let i = 0; i < 50; i++) { lb = (await get(hub.url, `/lanes/${b.laneId}`)).body; if (lb?.session?.state === "waiting") break; await sleep(100); }
  ok(lb?.session?.state === "waiting" && /waits for you/i.test(`${lb?.stateWord} ${lb?.standing?.headline}`), `L4 the lane says it waits for you while the question is open (${short([lb?.session?.state, lb?.stateWord, lb?.standing?.headline])})`);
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
  const leaAns = await lea.call("session.answer", { sessionId: c.sid, actionId: leaAsk?.actionId, answer: { kind: "deny", message: "Not now." } });
  ok(leaAns.result !== undefined, `L5 a person who may work the lane may answer its question (${short(leaAns)})`);
  const r2 = await lea.waitFor(() => lea.of(c.sid).find(e => e.event.type === "action.resolved")?.event, 8000, "lea resolved").catch(() => undefined);
  ok(r2?.by === "lea-brandt", `L5 the answer is credited to Lea (${short(r2)})`);
  const tomSend = await tom.call("session.send", { sessionId: c.sid, text: "hi" });
  ok(tomSend.error?.code === -32050, "L5 a watcher may not write to a session");

  // L6 the relay passes only what clients may do; lane lifecycle goes through the hub's commands
  for (const method of ["session.create", "session.stop", "session.remove", "session.restart", "session.list"]) {
    const r = await owner.call(method, method === "session.create" ? { engine: "claude", cwd: cwd } : { sessionId: a.sid });
    ok(r.error && (r.error.code === -32601 || r.error.code === -32050), `L6 the relay refuses ${method} (${short(r.error)})`);
  }
  const laneA = (await get(hub.url, `/lanes/${a.laneId}`)).body;
  const stopAct = (laneA?.acts ?? []).find((x: any) => x.id === "stop");
  ok(stopAct, `L6 a lane with a live session offers a Stop act (${short((laneA?.acts ?? []).map((x: any) => x.id))})`);
  const stopped = await act(hub.url, { type: "lane.act", laneId: a.laneId, actId: "stop" });
  ok(stopped.status === 200, `L6 lane.act stop is accepted (${stopped.status} ${short(stopped.body)})`);
  let la: any;
  for (let i = 0; i < 80; i++) { la = (await get(hub.url, `/lanes/${a.laneId}`)).body; if (la?.session?.state === "exited") break; await sleep(100); }
  ok(la?.session?.state === "exited", `L6 stopping the lane ends its session (${short(la?.session)})`);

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

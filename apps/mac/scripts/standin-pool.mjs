#!/usr/bin/env node
// Starts fresh cockpit stand-ins on demand for the Mac app's UI tests (apps/mac/scripts/ui-test.sh), so no two tests
// share state. Listens on 127.0.0.1:<port> (printed as the only stdout line, {"pool":"http://127.0.0.1:PORT"}):
//   POST /fresh?module=gtm|dev[&sessions=1][&auth=1][&manager=<first message>]  -> {"url":"http://127.0.0.1:N"}   a new stand-in, its own process
//                                            (auth=1: its auth mode, as scripts/standin-auth.mjs runs it; manager=<text>, with
//                                            sessions=1: the Manager is a session lane titled "manager" that starts with that text)
//   POST /stop?url=<url>                     -> {}                               stops one
//   POST /pause?url=<url>&seconds=N          -> {}                               freezes one for N seconds (1..120), as
//                                                                                 a hub does that stops answering
// With sessions=1 the stand-in is connected to a session daemon (morndo-sessiond from $MORNDO_SESSIONS_BIN, started
// once, on first use) whose agent CLI is scripts/fixtures/fake-claude.mjs, and runs its lanes' sessions in a folder of
// its own. Every stand-in, every session and the daemon it started are stopped, and their folders removed, when the
// pool exits. Locked with the UI tests.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";

const STANDIN = resolve(process.argv[2] ?? "apps/cockpit-standin/src/main.ts");
const ROOT = resolve(dirname(STANDIN), "../../..");
const FAKE = join(ROOT, "scripts/fixtures/fake-claude.mjs");
const running = new Map(); // url -> child
const paused = new Set(); // children stopped by /pause
let daemon; // { child, socket, root } once started
let lanes = 0;

function waitLine(child, re, what) {
  return new Promise((ok, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`${what} printed no ready line: ${out.slice(0, 300)}`)), 15000);
    const read = b => { out += b.toString(); const m = re.exec(out); if (m) { clearTimeout(timer); ok(m); } };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", code => { clearTimeout(timer); fail(new Error(`${what} exited ${code}: ${out.slice(0, 300)}`)); });
  });
}

async function sessionDaemon() {
  if (daemon) return daemon;
  const bin = process.env.MORNDO_SESSIONS_BIN;
  if (!bin) throw new Error("sessions=1 needs MORNDO_SESSIONS_BIN (a folder with morndo-sessiond and morndo-keeper)");
  // a short root: Unix socket paths are limited to about 100 bytes
  const root = mkdtempSync("/tmp/mpool-");
  const child = spawn(join(bin, "morndo-sessiond"), ["--data-dir", join(root, "data"), "--run-dir", join(root, "run"),
    "--claude-bin", FAKE, "--keeper-bin", join(bin, "morndo-keeper")], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, FAKE_CLAUDE_LOG: join(root, "fake") } });
  mkdirSync(join(root, "fake"), { recursive: true });
  const m = await waitLine(child, /"ready":true[^\n]*"socket":"([^"]+)"|"socket":"([^"]+)"[^\n]*"ready":true/, "morndo-sessiond");
  daemon = { child, socket: m[1] ?? m[2], root };
  return daemon;
}

async function start(module, sessions, auth, manager, letters) {
  const args = [STANDIN, "--module", module, "--port", "0"];
  // the opt-in auth mode (apps/cockpit-standin/src/auth.ts): the bearer on every cockpit request and socket
  if (auth) args.push("--auth");
  if (letters) args.push("--letters");
  if (sessions) {
    const d = await sessionDaemon();
    const cwd = join(d.root, `lanes-${++lanes}`);
    mkdirSync(cwd, { recursive: true });
    // the stand-in has no sign-in, so terminal lanes need its explicit switch; the pool listens on 127.0.0.1 only
    args.push("--sessiond-socket", d.socket, "--session-cwd", cwd, "--allow-terminal-lanes");
    // the Manager as a session lane, whose first message is this text (apps/cockpit-standin/src/main.ts, --manager-session)
    if (manager) args.push("--manager-session", manager);
  }
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  const m = await waitLine(child, /listening on (http:\/\/127\.0\.0\.1:\d+)/, `stand-in (${module})`);
  running.set(m[1], child);
  child.on("exit", () => { for (const [u, c] of running) if (c === child) running.delete(u); });
  return m[1];
}

// asks the daemon to stop every session that still runs (keepers outlive the daemon by design)
function stopSessions(socket) {
  return new Promise(done => {
    const sock = net.createConnection(socket);
    let buf = "", id = 0;
    const waiting = new Map();
    const call = (method, params) => new Promise(r => { const i = ++id; waiting.set(i, r); sock.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
    const give = setTimeout(() => { sock.destroy(); done(); }, 8000);
    sock.on("data", b => { buf += b; let k; while ((k = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, k); buf = buf.slice(k + 1); try { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); waiting.delete(msg.id); } catch { /* a partial line */ } } });
    sock.on("error", () => { clearTimeout(give); done(); });
    sock.on("connect", () => {
      void (async () => {
        await call("initialize", { protocolVersion: "1.0", client: { name: "standin-pool", version: "1" } });
        const list = (await call("session.list", {})).result?.sessions ?? [];
        for (const s of list) if (s.state !== "exited" && s.state !== "failed") await call("session.stop", { sessionId: s.sessionId, force: true });
        clearTimeout(give); sock.destroy(); done();
      })();
    });
  });
}

let stopping;
function stopAll() {
  stopping ??= (async () => {
    for (const child of running.values()) { try { if (paused.has(child)) child.kill("SIGCONT"); child.kill("SIGTERM"); } catch { /* gone */ } }
    running.clear();
    if (daemon) {
      await new Promise(r => setTimeout(r, 500)); // the stand-ins stop their own sessions first
      await stopSessions(daemon.socket);
      try { daemon.child.kill("SIGTERM"); } catch { /* gone */ }
      await new Promise(r => setTimeout(r, 300));
      try { rmSync(daemon.root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  })();
  return stopping;
}

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://pool");
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === "POST" && url.pathname === "/fresh") {
      const module = url.searchParams.get("module") === "dev" ? "dev" : "gtm";
      reply(200, { url: await start(module, url.searchParams.get("sessions") === "1", url.searchParams.get("auth") === "1", url.searchParams.get("manager") ?? "", url.searchParams.get("letters") === "1") });
    } else if (req.method === "POST" && url.pathname === "/pause") {
      const child = running.get(url.searchParams.get("url") ?? "");
      const seconds = Number(url.searchParams.get("seconds") ?? 0);
      if (!child || !(seconds >= 1 && seconds <= 120)) { reply(400, { error: "pause needs a running stand-in and 1 to 120 seconds" }); return; }
      child.kill("SIGSTOP");
      paused.add(child);
      setTimeout(() => { paused.delete(child); try { child.kill("SIGCONT"); } catch { /* gone */ } }, seconds * 1000);
      reply(200, {});
    } else if (req.method === "POST" && url.pathname === "/stop") {
      const child = running.get(url.searchParams.get("url") ?? "");
      if (child) { child.kill("SIGTERM"); running.delete(url.searchParams.get("url")); }
      reply(200, {});
    } else reply(404, { error: "no such route" });
  } catch (e) { reply(500, { error: String(e?.message ?? e) }); }
}
const server = http.createServer((req, res) => { void handle(req, res); });
server.listen(0, "127.0.0.1", () => { process.stdout.write(JSON.stringify({ pool: `http://127.0.0.1:${server.address().port}` }) + "\n"); });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { void stopAll().then(() => process.exit(0)); });
